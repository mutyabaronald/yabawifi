"use strict";

/**
 * Phase 1B.2 — Region Service.
 *
 * Centralised regional data foundation. Separate from legacy `owners`
 * (merchant) and `staff` collections.
 *
 * Collections:
 *   regions       — region records (doc ID = server-generated regionId)
 *   region_codes  — uniqueness guard (doc ID = NORMALIZED_CODE)
 *   audit_logs    — atomic audit trail (shared with staffService)
 *
 * Region codes are normalized and immutable after creation. Region IDs are
 * server-generated, immutable and never reused. Regions are never physically
 * deleted; deactivation preserves history.
 *
 * All mutations write the region (and code guard, on create) and the audit
 * record in a single Firestore transaction. Audit failure aborts the mutation.
 */

const crypto = require("crypto");
const { db: defaultDb } = require("../firebase");

const REGION_COLLECTION = "regions";
const REGION_CODE_COLLECTION = "region_codes";
const AUDIT_COLLECTION = "audit_logs";

const REGION_STATUS = {
  ACTIVE: "active",
  INACTIVE: "inactive",
};

class RegionError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RegionError";
    this.code = code || "region_error";
  }
}

function normalizeCode(code) {
  return String(code || "").trim().toUpperCase();
}

function validateName(name) {
  if (!name || typeof name !== "string" || name.trim().length === 0) {
    throw new RegionError("name is required", "invalid_input");
  }
  if (name.trim().length > 120) {
    throw new RegionError("name must be at most 120 characters", "invalid_input");
  }
  return name.trim();
}

function validateCode(code) {
  const normalized = normalizeCode(code);
  if (!normalized || !/^[A-Z0-9][A-Z0-9-]{0,31}$/.test(normalized)) {
    throw new RegionError(
      "code must be 1-32 chars of A-Z, 0-9 or hyphen, starting alphanumeric",
      "invalid_input"
    );
  }
  return normalized;
}

function validateStatus(status) {
  if (status !== REGION_STATUS.ACTIVE && status !== REGION_STATUS.INACTIVE) {
    throw new RegionError("status must be 'active' or 'inactive'", "invalid_input");
  }
  return status;
}

function publicRegion(record) {
  return {
    regionId: record.regionId,
    name: record.name,
    code: record.code,
    description: record.description || null,
    status: record.status,
    createdAt: record.createdAt,
    createdBy: record.createdBy || null,
    updatedAt: record.updatedAt,
    updatedBy: record.updatedBy || null,
  };
}

/**
 * Create a region. Superadmin-only (enforced at route layer).
 *
 * Atomically writes:
 *   - regions/{regionId}
 *   - region_codes/{NORMALIZED_CODE}  (uniqueness guard)
 *   - audit_logs/{auditId}
 *
 * An existing code guard aborts the transaction (duplicate).
 */
async function createRegion(input, deps = {}) {
  const firestore = deps.db || defaultDb;
  const { name, code, description, createdBy } = input || {};

  const validName = validateName(name);
  const validCode = validateCode(code);
  if (description !== undefined && description !== null && typeof description !== "string") {
    throw new RegionError("description must be a string", "invalid_input");
  }

  const regionId = deps.regionId || crypto.randomUUID();
  const auditId = deps.auditId || crypto.randomUUID();
  const now = new Date().toISOString();

  const record = {
    regionId,
    name: validName,
    code: validCode,
    description: description || null,
    status: REGION_STATUS.ACTIVE,
    createdAt: now,
    createdBy: createdBy || null,
    updatedAt: now,
    updatedBy: createdBy || null,
  };

  await firestore.runTransaction(async (transaction) => {
    const codeRef = firestore.collection(REGION_CODE_COLLECTION).doc(validCode);
    const existingGuard = await transaction.get(codeRef);
    if (existingGuard.exists) {
      throw new RegionError("region code already exists", "duplicate");
    }
    const regionRef = firestore.collection(REGION_COLLECTION).doc(regionId);
    const auditRef = firestore.collection(AUDIT_COLLECTION).doc(auditId);
    transaction.set(codeRef, { regionId, createdAt: now });
    transaction.set(regionRef, record);
    transaction.set(auditRef, {
      action: "region.create",
      actor: createdBy || null,
      targetId: regionId,
      detail: { code: validCode, name: validName },
      createdAt: now,
    });
  });

  return publicRegion(record);
}

/**
 * Fetch a region by ID.
 */
async function getRegion(regionId, deps = {}) {
  const firestore = deps.db || defaultDb;
  const snap = await firestore.collection(REGION_COLLECTION).doc(regionId).get();
  if (!snap.exists) {
    throw new RegionError("region not found", "not_found");
  }
  return { id: snap.id, ...snap.data() };
}

/**
 * List regions, optionally filtered by status.
 */
async function listRegions(deps = {}, status) {
  const firestore = deps.db || defaultDb;
  let query = firestore.collection(REGION_COLLECTION);
  if (status) {
    validateStatus(status);
    query = query.where("status", "==", status);
  }
  const snap = await query.get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/**
 * Update a region's name and/or description. Code is immutable.
 * Atomic: region patch + audit record.
 */
async function updateRegion(regionId, updates, deps = {}) {
  const firestore = deps.db || defaultDb;
  const actorId = deps.actorId || null;
  const snap = await firestore.collection(REGION_COLLECTION).doc(regionId).get();
  if (!snap.exists) {
    throw new RegionError("region not found", "not_found");
  }
  const current = snap.data();

  if (updates.code !== undefined && normalizeCode(updates.code) !== current.code) {
    throw new RegionError("region code is immutable", "immutable_code");
  }

  const patch = { updatedAt: new Date().toISOString(), updatedBy: actorId };
  if (updates.name !== undefined) patch.name = validateName(updates.name);
  if (updates.description !== undefined) {
    if (updates.description !== null && typeof updates.description !== "string") {
      throw new RegionError("description must be a string", "invalid_input");
    }
    patch.description = updates.description;
  }

  const auditId = deps.auditId || crypto.randomUUID();
  const nowIso = patch.updatedAt;
  await firestore.runTransaction(async (transaction) => {
    const regionRef = firestore.collection(REGION_COLLECTION).doc(regionId);
    const auditRef = firestore.collection(AUDIT_COLLECTION).doc(auditId);
    transaction.set(regionRef, patch, { merge: true });
    transaction.set(auditRef, {
      action: "region.update",
      actor: actorId,
      targetId: regionId,
      detail: { before: { name: current.name, description: current.description || null }, after: { name: patch.name !== undefined ? patch.name : current.name, description: patch.description !== undefined ? patch.description : (current.description || null) } },
      createdAt: nowIso,
    });
  });

  return getRegion(regionId, { db: firestore });
}

/**
 * Activate or deactivate a region. Never deletes.
 * Atomic: status patch + audit record.
 */
async function setRegionStatus(regionId, status, deps = {}) {
  const firestore = deps.db || defaultDb;
  const actorId = deps.actorId || null;
  validateStatus(status);
  const snap = await firestore.collection(REGION_COLLECTION).doc(regionId).get();
  if (!snap.exists) {
    throw new RegionError("region not found", "not_found");
  }
  const auditId = deps.auditId || crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await firestore.runTransaction(async (transaction) => {
    const regionRef = firestore.collection(REGION_COLLECTION).doc(regionId);
    const auditRef = firestore.collection(AUDIT_COLLECTION).doc(auditId);
    transaction.set(regionRef, { status, updatedAt: nowIso, updatedBy: actorId }, { merge: true });
    transaction.set(auditRef, {
      action: "region.status",
      actor: actorId,
      targetId: regionId,
      detail: { status },
      createdAt: nowIso,
    });
  });
  return getRegion(regionId, { db: firestore });
}

/**
 * Validate that a region exists and is active. Throws RegionError otherwise.
 * Used by middleware and staff assignment validation.
 */
async function validateActiveRegion(regionId, deps = {}) {
  const firestore = deps.db || defaultDb;
  if (!regionId || typeof regionId !== "string") {
    throw new RegionError("regionId is required", "invalid_input");
  }
  const snap = await firestore.collection(REGION_COLLECTION).doc(regionId).get();
  if (!snap.exists) {
    throw new RegionError("region not found", "not_found");
  }
  const region = snap.data();
  if (region.status !== REGION_STATUS.ACTIVE) {
    throw new RegionError("region is not active", "inactive");
  }
  return { regionId: snap.id, ...region };
}

/**
 * Validate a set of region assignments: every ID must exist, be active,
 * and contain no duplicates or malformed values. Returns normalized array.
 * Throws RegionError on any problem.
 */
async function validateRegionAssignments(regionIds, deps = {}) {
  const firestore = deps.db || defaultDb;
  if (regionIds === undefined || regionIds === null) return [];
  if (!Array.isArray(regionIds)) {
    throw new RegionError("regionIds must be an array", "invalid_input");
  }
  const seen = new Set();
  const normalized = [];
  for (const id of regionIds) {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new RegionError("regionIds must contain non-empty strings", "invalid_input");
    }
    const trimmed = id.trim();
    if (seen.has(trimmed)) {
      throw new RegionError(`duplicate regionId: ${trimmed}`, "duplicate");
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  for (const id of normalized) {
    await validateActiveRegion(id, { db: firestore });
  }
  return normalized;
}

module.exports = {
  REGION_COLLECTION,
  REGION_CODE_COLLECTION,
  REGION_STATUS,
  RegionError,
  createRegion,
  getRegion,
  listRegions,
  updateRegion,
  setRegionStatus,
  validateActiveRegion,
  validateRegionAssignments,
  publicRegion,
};