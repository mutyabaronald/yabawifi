"use strict";

/**
 * Phase 1B.1 — Staff Identity Service.
 *
 * Dedicated staff identity model, separate from legacy `owners` (merchant)
 * and `users` (customer) collections.
 *
 * Collections:
 *   staff          — staff records (doc ID = staffId)
 *   staff_sessions — hashed session tokens (doc ID = sha256(token))
 *
 * Password hashing reuses backend/services/passwordService.js (bcrypt).
 * Session token hashing reuses backend/utils/authUtils.js (sha256).
 *
 * Only an authorised superadmin may provision staff or change roles/scopes.
 * Staff cannot choose or elevate their own role.
 */

const crypto = require("crypto");
const { db: defaultDb } = require("../firebase");
const { hashPassword, verifyUserPassword, isBcryptHash } = require("./passwordService");
const { hashToken } = require("../utils/authUtils");
const { REGION_COLLECTION, REGION_STATUS } = require("./regionService");

const STAFF_COLLECTION = "staff";
const STAFF_SESSION_COLLECTION = "staff_sessions";
const AUDIT_COLLECTION = "audit_logs";

const PERMITTED_ROLES = [
  "superadmin",
  "network_admin",
  "regional_manager",
  "hotspot_manager",
  "field_technician",
];

const STAFF_STATUS = {
  ACTIVE: "active",
  DISABLED: "disabled",
};

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h, matches superadmin JWT

class StaffError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "StaffError";
    this.code = code || "staff_error";
  }
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function validateRole(role) {
  if (!PERMITTED_ROLES.includes(role)) {
    throw new StaffError(
      `Invalid role: ${role}. Permitted roles: ${PERMITTED_ROLES.join(", ")}`,
      "invalid_role"
    );
  }
}

function validateStringArray(value, fieldName) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new StaffError(`${fieldName} must be an array of strings`, "invalid_scope");
  }
  for (const v of value) {
    if (typeof v !== "string" || v.length === 0) {
      throw new StaffError(`${fieldName} must contain non-empty strings`, "invalid_scope");
    }
  }
  return [...value];
}

/**
 * Provision a new staff account. Superadmin-only (enforced at route layer).
 *
 * @param {object} input
 * @param {string} input.name
 * @param {string} input.email
 * @param {string} input.password
 * @param {string} input.role
 * @param {string[]} [input.regionIds]
 * @param {string[]} [input.hotspotIds]
 * @param {string} input.createdBy — superadmin identity performing the action
 * @param {object} [deps]
 */
async function createStaff(input, deps = {}) {
  const firestore = deps.db || defaultDb;
  const {
    name,
    email,
    password,
    role,
    regionIds,
    hotspotIds,
    createdBy,
  } = input || {};

  if (!name || typeof name !== "string") {
    throw new StaffError("name is required", "invalid_input");
  }
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new StaffError("valid email is required", "invalid_input");
  }
  if (!password || typeof password !== "string" || password.length < 8) {
    throw new StaffError("password must be at least 8 characters", "invalid_input");
  }
  validateRole(role);
  const regions = validateStringArray(regionIds, "regionIds");
  if (new Set(regions).size !== regions.length) {
    throw new StaffError("regionIds must not contain duplicates", "invalid_input");
  }
  const hotspots = validateStringArray(hotspotIds, "hotspotIds");

  const staffId = deps.staffId || crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  const now = new Date().toISOString();

  const record = {
    staffId,
    name: String(name).trim(),
    email: normalizedEmail,
    passwordHash,
    role,
    status: STAFF_STATUS.ACTIVE,
    regionIds: regions,
    hotspotIds: hotspots,
    createdAt: now,
    createdBy: createdBy || null,
    updatedAt: now,
    lastLoginAt: null,
  };

  // Atomic: duplicate-email check + region-assignment validation (reads) and
  // staff mutation + required audit record (writes) commit together.
  // All reads occur before any write, per Firestore transaction rules.
  const auditId = deps.auditId || crypto.randomUUID();
  await firestore.runTransaction(async (transaction) => {
    // Reads first.
    const emailQuery = await transaction.get(
      firestore.collection(STAFF_COLLECTION).where("email", "==", normalizedEmail).limit(1)
    );
    if (!emailQuery.empty) {
      throw new StaffError("staff account with this email already exists", "duplicate");
    }
    for (const regionId of regions) {
      const regionSnap = await transaction.get(
        firestore.collection(REGION_COLLECTION).doc(regionId)
      );
      if (!regionSnap.exists) {
        throw new StaffError(`region not found: ${regionId}`, "invalid_region");
      }
      if (regionSnap.data().status !== REGION_STATUS.ACTIVE) {
        throw new StaffError(`region not active: ${regionId}`, "inactive_region");
      }
    }
    // Writes after all reads.
    const staffRef = firestore.collection(STAFF_COLLECTION).doc(staffId);
    const auditRef = firestore.collection(AUDIT_COLLECTION).doc(auditId);
    transaction.set(staffRef, record);
    transaction.set(auditRef, {
      action: "staff.create",
      actor: createdBy || null,
      targetId: staffId,
      detail: { role, regionIds: regions, hotspotIds: hotspots },
      createdAt: now,
    });
  });

  return publicStaff(record);
}

/**
 * Fetch a staff record by ID.
 */
async function getStaff(staffId, deps = {}) {
  const firestore = deps.db || defaultDb;
  const snap = await firestore.collection(STAFF_COLLECTION).doc(staffId).get();
  if (!snap.exists) {
    throw new StaffError("staff not found", "not_found");
  }
  return { id: snap.id, ...snap.data() };
}

/**
 * Update a staff member's role and/or scopes. Superadmin-only.
 * Cannot change own role via this path (route layer enforces actor != target
 * for self-escalation; service also blocks self-role change when actorId given).
 */
async function updateStaff(staffId, updates, deps = {}) {
  const firestore = deps.db || defaultDb;
  const actorId = deps.actorId || null;
  const snap = await firestore.collection(STAFF_COLLECTION).doc(staffId).get();
  if (!snap.exists) {
    throw new StaffError("staff not found", "not_found");
  }
  const current = snap.data();

  if (actorId && actorId === staffId && updates.role !== undefined) {
    throw new StaffError("staff cannot change their own role", "self_escalation");
  }

  const patch = { updatedAt: new Date().toISOString() };
  if (updates.role !== undefined) {
    validateRole(updates.role);
    patch.role = updates.role;
  }
  if (updates.regionIds !== undefined) {
    patch.regionIds = validateStringArray(updates.regionIds, "regionIds");
    if (new Set(patch.regionIds).size !== patch.regionIds.length) {
      throw new StaffError("regionIds must not contain duplicates", "invalid_input");
    }
  }
  if (updates.hotspotIds !== undefined) {
    patch.hotspotIds = validateStringArray(updates.hotspotIds, "hotspotIds");
  }
  if (updates.name !== undefined) {
    if (!updates.name || typeof updates.name !== "string") {
      throw new StaffError("name must be a non-empty string", "invalid_input");
    }
    patch.name = String(updates.name).trim();
  }

  const auditId = deps.auditId || crypto.randomUUID();
  const nowIso = new Date().toISOString();
  // Atomic: region-assignment validation (reads) + staff patch + required audit
  // record (writes) commit together. All reads precede writes.
  await firestore.runTransaction(async (transaction) => {
    if (patch.regionIds !== undefined) {
      for (const regionId of patch.regionIds) {
        const regionSnap = await transaction.get(
          firestore.collection(REGION_COLLECTION).doc(regionId)
        );
        if (!regionSnap.exists) {
          throw new StaffError(`region not found: ${regionId}`, "invalid_region");
        }
        if (regionSnap.data().status !== REGION_STATUS.ACTIVE) {
          throw new StaffError(`region not active: ${regionId}`, "inactive_region");
        }
      }
    }
    const staffRef = firestore.collection(STAFF_COLLECTION).doc(staffId);
    const auditRef = firestore.collection(AUDIT_COLLECTION).doc(auditId);
    transaction.set(staffRef, { ...patch, updatedAt: nowIso }, { merge: true });
    transaction.set(auditRef, {
      action: "staff.update",
      actor: actorId,
      targetId: staffId,
      detail: { role: updates.role, regionIds: updates.regionIds, hotspotIds: updates.hotspotIds },
      createdAt: nowIso,
    });
  });

  // Role/scope changes must not leave old sessions with elevated permissions:
  // revoke all existing sessions for this staff member on role/scope change.
  // Done AFTER the atomic commit so a failed audit never leaves sessions revoked
  // without a persisted role change.
  if (updates.role !== undefined || updates.regionIds !== undefined || updates.hotspotIds !== undefined) {
    await revokeAllStaffSessions(staffId, firestore);
  }

  return getStaff(staffId, { db: firestore });
}

/**
 * Disable or reactivate a staff account. Superadmin-only.
 */
async function setStaffStatus(staffId, status, deps = {}) {
  const firestore = deps.db || defaultDb;
  if (status !== STAFF_STATUS.ACTIVE && status !== STAFF_STATUS.DISABLED) {
    throw new StaffError("status must be 'active' or 'disabled'", "invalid_input");
  }
  const snap = await firestore.collection(STAFF_COLLECTION).doc(staffId).get();
  if (!snap.exists) {
    throw new StaffError("staff not found", "not_found");
  }
  const auditId = deps.auditId || crypto.randomUUID();
  const nowIso = new Date().toISOString();
  // Atomic: status patch + required audit record commit together.
  await firestore.runTransaction(async (transaction) => {
    const staffRef = firestore.collection(STAFF_COLLECTION).doc(staffId);
    const auditRef = firestore.collection(AUDIT_COLLECTION).doc(auditId);
    transaction.set(staffRef, { status, updatedAt: nowIso }, { merge: true });
    transaction.set(auditRef, {
      action: "staff.status",
      actor: deps.actorId || null,
      targetId: staffId,
      detail: { status },
      createdAt: nowIso,
    });
  });
  if (status === STAFF_STATUS.DISABLED) {
    await revokeAllStaffSessions(staffId, firestore);
  }
  return getStaff(staffId, { db: firestore });
}

/**
 * Authenticate a staff member by email + password.
 * Returns a session token on success. Throws StaffError on failure.
 */
async function authenticateStaff(email, password, deps = {}) {
  const firestore = deps.db || defaultDb;
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !password) {
    throw new StaffError("email and password are required", "invalid_input");
  }

  const snap = await firestore
    .collection(STAFF_COLLECTION)
    .where("email", "==", normalizedEmail)
    .limit(1)
    .get();
  if (snap.empty) {
    throw new StaffError("invalid credentials", "invalid_credentials");
  }
  const staffDoc = snap.docs[0];
  const staff = staffDoc.data();

  if (staff.status !== STAFF_STATUS.ACTIVE) {
    throw new StaffError("account disabled", "disabled");
  }

  const ok = isBcryptHash(staff.passwordHash)
    ? await verifyUserPassword(staff.passwordHash, password)
    : staff.passwordHash === password;
  if (!ok) {
    throw new StaffError("invalid credentials", "invalid_credentials");
  }

  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

  await firestore.collection(STAFF_SESSION_COLLECTION).doc(tokenHash).set({
    staffId: staffDoc.id,
    createdAt: now.toISOString(),
    expiresAt,
    revokedAt: null,
    lastActivityAt: now.toISOString(),
  });

  await firestore.collection(STAFF_COLLECTION).doc(staffDoc.id).set(
    { lastLoginAt: now.toISOString() },
    { merge: true }
  );

  return {
    token,
    expiresAt,
    staff: publicStaff({ staffId: staffDoc.id, ...staff }),
  };
}

/**
 * Resolve the current staff identity from a session token.
 * Loads the LIVE staff record so role/scope changes and disabling take
 * effect immediately (never trusts a stale session snapshot).
 * Returns null if the session is missing/expired/revoked or staff disabled.
 */
async function resolveStaffSession(token, deps = {}) {
  const firestore = deps.db || defaultDb;
  if (!token) return null;
  const tokenHash = hashToken(token);
  const sessionSnap = await firestore.collection(STAFF_SESSION_COLLECTION).doc(tokenHash).get();
  if (!sessionSnap.exists) return null;

  const session = sessionSnap.data();
  const now = Date.now();
  if (session.revokedAt && new Date(session.revokedAt).getTime() <= now) return null;
  if (session.expiresAt && new Date(session.expiresAt).getTime() < now) {
    await firestore.collection(STAFF_SESSION_COLLECTION).doc(tokenHash).delete().catch(() => {});
    return null;
  }

  const staffSnap = await firestore.collection(STAFF_COLLECTION).doc(session.staffId).get();
  if (!staffSnap.exists) return null;
  const staff = staffSnap.data();
  if (staff.status !== STAFF_STATUS.ACTIVE) return null;

  return {
    staffId: staffSnap.id,
    role: staff.role,
    regionIds: staff.regionIds || [],
    hotspotIds: staff.hotspotIds || [],
    sessionId: tokenHash,
  };
}

/**
 * Revoke a single staff session (logout).
 */
async function revokeStaffSession(token, deps = {}) {
  const firestore = deps.db || defaultDb;
  if (!token) return false;
  const tokenHash = hashToken(token);
  const ref = firestore.collection(STAFF_SESSION_COLLECTION).doc(tokenHash);
  const snap = await ref.get();
  if (!snap.exists) return false;
  await ref.set({ revokedAt: new Date().toISOString() }, { merge: true });
  return true;
}

/**
 * Revoke all sessions for a staff member (used on disable / role change).
 */
async function revokeAllStaffSessions(staffId, firestore) {
  const snap = await firestore
    .collection(STAFF_SESSION_COLLECTION)
    .where("staffId", "==", staffId)
    .get();
  const now = new Date().toISOString();
  for (const doc of snap.docs) {
    await firestore.collection(STAFF_SESSION_COLLECTION).doc(doc.id).set({ revokedAt: now }, { merge: true });
  }
}

async function writeAudit(firestore, entry) {
  // Fail-closed: callers must not swallow audit failures. Sensitive staff
  // administration uses runTransaction for atomic mutation+audit; this helper
  // is retained for any non-transactional audit write and now throws on error.
  await firestore.collection(AUDIT_COLLECTION).add({
    ...entry,
    createdAt: new Date().toISOString(),
  });
}

function publicStaff(record) {
  return {
    staffId: record.staffId,
    name: record.name,
    email: record.email,
    role: record.role,
    status: record.status,
    regionIds: record.regionIds || [],
    hotspotIds: record.hotspotIds || [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastLoginAt: record.lastLoginAt || null,
  };
}

module.exports = {
  STAFF_COLLECTION,
  STAFF_SESSION_COLLECTION,
  PERMITTED_ROLES,
  STAFF_STATUS,
  SESSION_TTL_MS,
  StaffError,
  createStaff,
  getStaff,
  updateStaff,
  setStaffStatus,
  authenticateStaff,
  resolveStaffSession,
  revokeStaffSession,
  revokeAllStaffSessions,
  publicStaff,
};