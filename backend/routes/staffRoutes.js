"use strict";

/**
 * Phase 1B.1 — Staff Routes.
 *
 * Additive staff identity + RBAC endpoints.
 *
 * Public:
 *   POST /api/staff/login   — staff email + password login
 *   POST /api/staff/logout  — revoke current session
 *   GET  /api/staff/me      — current staff identity (authenticated)
 *
 * Superadmin-only provisioning (existing superadmin JWT OR staff superadmin):
 *   POST   /api/staff              — create staff account
 *   PATCH  /api/staff/:staffId     — change role / scopes / name
 *   POST   /api/staff/:staffId/disable
 *   POST   /api/staff/:staffId/enable
 *
 * No public registration. No client-supplied role escalation.
 */

const express = require("express");
const router = express.Router();

const staffService = require("../services/staffService");
const {
  authenticateStaff,
  requireSuperAdmin,
} = require("../middleware/staffAuth");
const { extractBearer } = require("../utils/authUtils");

function handleError(res, err) {
  if (err && err.name === "StaffError") {
    const status = err.code === "invalid_credentials" ? 401
      : err.code === "duplicate" ? 409
      : err.code === "not_found" ? 404
      : err.code === "self_escalation" ? 403
      : 400;
    return res.status(status).json({ success: false, error: err.code, message: err.message });
  }
  console.error("Staff route error:", err);
  return res.status(500).json({ success: false, error: "internal_error", message: "Server error" });
}

// --- Public staff login ---
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const result = await staffService.authenticateStaff(email, password);
    return res.json({
      success: true,
      token: result.token,
      expiresAt: result.expiresAt,
      staff: result.staff,
    });
  } catch (err) {
    return handleError(res, err);
  }
});

// --- Logout (revoke current session) ---
router.post("/logout", async (req, res) => {
  try {
    const token = extractBearer(req);
    await staffService.revokeStaffSession(token);
    return res.json({ success: true });
  } catch (err) {
    return handleError(res, err);
  }
});

// --- Current staff identity ---
router.get("/me", authenticateStaff, async (req, res) => {
  try {
    const staff = await staffService.getStaff(req.staff.staffId);
    return res.json({ success: true, staff: staffService.publicStaff(staff) });
  } catch (err) {
    return handleError(res, err);
  }
});

// --- Superadmin-only provisioning ---

router.post("/", requireSuperAdmin, async (req, res) => {
  try {
    const { name, email, password, role, regionIds, hotspotIds } = req.body || {};
    const actor = req.staff?.viaSuperAdminJwt ? (req.staff.sub || "superadmin-jwt") : req.staff?.staffId;
    const staff = await staffService.createStaff(
      { name, email, password, role, regionIds, hotspotIds, createdBy: actor },
      { actorId: actor }
    );
    return res.status(201).json({ success: true, staff });
  } catch (err) {
    return handleError(res, err);
  }
});

router.patch("/:staffId", requireSuperAdmin, async (req, res) => {
  try {
    const { name, role, regionIds, hotspotIds } = req.body || {};
    const actor = req.staff?.viaSuperAdminJwt ? (req.staff.sub || "superadmin-jwt") : req.staff?.staffId;
    const staff = await staffService.updateStaff(
      req.params.staffId,
      { name, role, regionIds, hotspotIds },
      { actorId: actor }
    );
    return res.json({ success: true, staff });
  } catch (err) {
    return handleError(res, err);
  }
});

router.post("/:staffId/disable", requireSuperAdmin, async (req, res) => {
  try {
    const actor = req.staff?.viaSuperAdminJwt ? (req.staff.sub || "superadmin-jwt") : req.staff?.staffId;
    const staff = await staffService.setStaffStatus(req.params.staffId, "disabled", { actorId: actor });
    return res.json({ success: true, staff });
  } catch (err) {
    return handleError(res, err);
  }
});

router.post("/:staffId/enable", requireSuperAdmin, async (req, res) => {
  try {
    const actor = req.staff?.viaSuperAdminJwt ? (req.staff.sub || "superadmin-jwt") : req.staff?.staffId;
    const staff = await staffService.setStaffStatus(req.params.staffId, "active", { actorId: actor });
    return res.json({ success: true, staff });
  } catch (err) {
    return handleError(res, err);
  }
});

module.exports = router;
