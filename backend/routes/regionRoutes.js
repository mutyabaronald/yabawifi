"use strict";

/**
 * Phase 1B.2 — Region Routes.
 *
 * Superadmin-only region administration. No public registration.
 * Uses the existing staff authentication architecture (requireSuperAdmin).
 */

const express = require("express");
const router = express.Router();

const regionService = require("../services/regionService");
const { requireSuperAdmin } = require("../middleware/staffAuth");

function handleError(res, err) {
  if (err && err.name === "RegionError") {
    const status = err.code === "duplicate" ? 409
      : err.code === "not_found" ? 404
      : err.code === "immutable_code" ? 400
      : 400;
    return res.status(status).json({ success: false, error: err.code, message: err.message });
  }
  console.error("Region route error:", err);
  return res.status(500).json({ success: false, error: "internal_error", message: "Server error" });
}

function actorOf(req) {
  return req.staff?.viaSuperAdminJwt ? (req.staff.sub || "superadmin-jwt") : req.staff?.staffId;
}

// List regions (optional ?status=active|inactive)
router.get("/", requireSuperAdmin, async (req, res) => {
  try {
    const regions = await regionService.listRegions({}, req.query.status || undefined);
    return res.json({ success: true, regions: regions.map(regionService.publicRegion) });
  } catch (err) {
    return handleError(res, err);
  }
});

// Get one region
router.get("/:regionId", requireSuperAdmin, async (req, res) => {
  try {
    const region = await regionService.getRegion(req.params.regionId);
    return res.json({ success: true, region: regionService.publicRegion(region) });
  } catch (err) {
    return handleError(res, err);
  }
});

// Create a region
router.post("/", requireSuperAdmin, async (req, res) => {
  try {
    const { name, code, description } = req.body || {};
    const region = await regionService.createRegion(
      { name, code, description, createdBy: actorOf(req) },
      {}
    );
    return res.status(201).json({ success: true, region });
  } catch (err) {
    return handleError(res, err);
  }
});

// Update region name/description (code immutable)
router.patch("/:regionId", requireSuperAdmin, async (req, res) => {
  try {
    const { name, description } = req.body || {};
    const region = await regionService.updateRegion(
      req.params.regionId,
      { name, description },
      { actorId: actorOf(req) }
    );
    return res.json({ success: true, region });
  } catch (err) {
    return handleError(res, err);
  }
});

// Activate / deactivate
router.post("/:regionId/activate", requireSuperAdmin, async (req, res) => {
  try {
    const region = await regionService.setRegionStatus(req.params.regionId, "active", { actorId: actorOf(req) });
    return res.json({ success: true, region });
  } catch (err) {
    return handleError(res, err);
  }
});

router.post("/:regionId/deactivate", requireSuperAdmin, async (req, res) => {
  try {
    const region = await regionService.setRegionStatus(req.params.regionId, "inactive", { actorId: actorOf(req) });
    return res.json({ success: true, region });
  } catch (err) {
    return handleError(res, err);
  }
});

module.exports = router;