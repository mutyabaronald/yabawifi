"use strict";

/**
 * Phase 1B.1 — Staff Authorization Middleware.
 *
 * Fail-closed middleware for staff authentication, role checks, and
 * region/hotspot scope enforcement.
 *
 * Never trusts client-supplied role/regionId/hotspotId/ownerId values
 * without server-side authorization. Scope values are read from the
 * request only to be CHECKED against the trusted staff record.
 */

const jwt = require("jsonwebtoken");
const { getProductionSecret } = require("../services/passwordService");
const { resolveStaffSession } = require("../services/staffService");
const { validateActiveRegion, RegionError } = require("../services/regionService");
const { extractBearer } = require("../utils/authUtils");

const SUPERADMIN_JWT_SECRET = getProductionSecret(
  "SUPERADMIN_JWT_SECRET",
  "dev-super-secret",
  "Super admin JWT secret"
);

const WILDCARD = "*";

function unauthorized(res, message) {
  return res.status(401).json({ success: false, error: "unauthenticated", message });
}

function forbidden(res, message) {
  return res.status(403).json({ success: false, error: "forbidden", message });
}

/**
 * Authenticate a staff member via a staff session token.
 * Sets req.staff = { staffId, role, regionIds, hotspotIds, sessionId }.
 * Fails closed on missing/invalid/expired/revoked session or disabled account.
 */
async function authenticateStaff(req, res, next) {
  try {
    const token = extractBearer(req);
    if (!token) return unauthorized(res, "Authentication required");

    const identity = await resolveStaffSession(token);
    if (!identity) return unauthorized(res, "Invalid or expired session");

    req.staff = identity;
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, error: "internal_error", message: "Authentication failed" });
  }
}

/**
 * Require that the authenticated staff member holds one of the given roles.
 * Must be used after authenticateStaff.
 */
function requireStaffRole(...roles) {
  const allowed = roles.flat();
  return function (req, res, next) {
    if (!req.staff || !req.staff.role) return unauthorized(res, "Authentication required");
    if (!allowed.includes(req.staff.role)) return forbidden(res, "Insufficient role");
    return next();
  };
}

/**
 * Require region scope. Reads regionId from params/body/query and checks it
 * against the staff member's assigned regionIds. superadmin bypasses.
 */
function requireRegionScope(req, res, next) {
  if (!req.staff || !req.staff.role) return unauthorized(res, "Authentication required");
  if (req.staff.role === "superadmin") return next();

  const requested = req.params.regionId || req.body.regionId || req.query.regionId;
  if (!requested) return forbidden(res, "regionId required");
  const assigned = req.staff.regionIds || [];
  if (!assigned.includes(WILDCARD) && !assigned.includes(requested)) {
    return forbidden(res, "Region not in assigned scope");
  }
  return next();
}

/**
 * Require hotspot scope. Reads hotspotId from params/body/query and checks it
 * against the staff member's assigned hotspotIds. superadmin bypasses.
 */
function requireHotspotScope(req, res, next) {
  if (!req.staff || !req.staff.role) return unauthorized(res, "Authentication required");
  if (req.staff.role === "superadmin") return next();

  const requested = req.params.hotspotId || req.body.hotspotId || req.query.hotspotId;
  if (!requested) return forbidden(res, "hotspotId required");
  const assigned = req.staff.hotspotIds || [];
  if (!assigned.includes(WILDCARD) && !assigned.includes(requested)) {
    return forbidden(res, "Hotspot not in assigned scope");
  }
  return next();
}

/**
 * Require superadmin authority. Accepts EITHER:
 *   - a valid superadmin JWT (existing adminRoutes login), OR
 *   - a staff session whose live role is "superadmin".
 * Preserves existing superadmin login without modification.
 */
async function verifySuperAdminIdentity(token) {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, SUPERADMIN_JWT_SECRET, { algorithms: ["HS256"] });
    if (payload && payload.role === "superadmin") {
      return {
        staffId: null,
        role: "superadmin",
        regionIds: [WILDCARD],
        hotspotIds: [WILDCARD],
        sessionId: null,
        viaSuperAdminJwt: true,
        sub: payload.sub || null,
      };
    }
  } catch {
    // Not a superadmin JWT — fall through to staff session check.
  }
  const identity = await resolveStaffSession(token);
  if (identity && identity.role === "superadmin") return identity;
  return null;
}

async function requireSuperAdmin(req, res, next) {
  try {
    const token = extractBearer(req);
    if (!token) return unauthorized(res, "Authentication required");

    const identity = await verifySuperAdminIdentity(token);
    if (!identity) {
      // Distinguish no-identity (401) from non-superadmin staff (403).
      const staffIdentity = await resolveStaffSession(token);
      if (!staffIdentity) return unauthorized(res, "Invalid or expired session");
      return forbidden(res, "Superadmin authority required");
    }
    req.staff = identity;
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, error: "internal_error", message: "Authorization failed" });
  }
}

/**
 * Require network_admin authority (distinct from superadmin).
 * network_admin may manage network operations but NOT region administration.
 */
function requireNetworkAdmin(req, res, next) {
  if (!req.staff || !req.staff.role) return unauthorized(res, "Authentication required");
  if (req.staff.role !== "network_admin") return forbidden(res, "Network admin authority required");
  return next();
}

/**
 * Require that the target region exists and is active.
 * Resolves the region from Firestore (never trusts client-supplied status).
 * superadmin bypasses the staff-scope check but the region must still exist
 * and be active. Fails closed on missing/inactive region.
 */
async function requireActiveRegion(req, res, next) {
  try {
    if (!req.staff || !req.staff.role) return unauthorized(res, "Authentication required");

    const requested = req.params.regionId || req.body.regionId || req.query.regionId;
    if (!requested) return forbidden(res, "regionId required");

    // Scope check first (superadmin bypasses).
    if (req.staff.role !== "superadmin") {
      const assigned = req.staff.regionIds || [];
      if (!assigned.includes(WILDCARD) && !assigned.includes(requested)) {
        return forbidden(res, "Region not in assigned scope");
      }
    }

    // Live region existence + active status.
    try {
      await validateActiveRegion(requested);
    } catch (err) {
      if (err instanceof RegionError) {
        const status = err.code === "not_found" ? 404 : 403;
        return res.status(status).json({ success: false, error: err.code, message: err.message });
      }
      throw err;
    }
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, error: "internal_error", message: "Authorization failed" });
  }
}

/**
 * Require superadmin authority via a staff session ONLY.
 * Rejects JWT-only Super Admin authentication.
 * Used by central hotspot approval and registration.
 */
async function requireStaffSessionSuperAdmin(req, res, next) {
  try {
    const token = extractBearer(req);
    if (!token) return unauthorized(res, "Authentication required");

    // Reject JWT-only superadmin tokens explicitly.
    try {
      const payload = jwt.verify(token, SUPERADMIN_JWT_SECRET, { algorithms: ["HS256"] });
      if (payload && payload.role === "superadmin") {
        return forbidden(res, "Staff session required");
      }
    } catch {
      // Not a JWT; continue to staff session resolution.
    }

    const identity = await resolveStaffSession(token);
    if (!identity) return unauthorized(res, "Invalid or expired session");
    if (identity.role !== "superadmin") return forbidden(res, "Superadmin authority required");
    req.staff = identity;
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, error: "internal_error", message: "Authorization failed" });
  }
}

module.exports = {
  WILDCARD,
  authenticateStaff,
  requireStaffRole,
  requireRegionScope,
  requireHotspotScope,
  requireSuperAdmin,
  verifySuperAdminIdentity,
  requireStaffSessionSuperAdmin,
  requireNetworkAdmin,
  requireActiveRegion,
};