const express = require("express");
const router = express.Router();
const { db } = require("../firebase");
const { v4: uuidv4 } = require("uuid");
const registry = require("../services/roamingRegistryService");
const { requireSuperAdmin } = require("../middleware/staffAuth");
const { REGION_COLLECTION, RegionError } = require("../services/regionService");
const { NETWORK_OWNER_REF } = require("../services/networkIdentity");
const AUDIT_COLLECTION = "audit_logs";
const DEVICES_COLLECTION = "devices";
const OWNER_SESSIONS_COLLECTION = "owner_sessions";

/**
 * Authorize the legacy hotspot creation path.
 * Accepts EITHER a valid superadmin staff identity OR an owner session whose
 * ownerId matches the requested ownerId. Never trusts a client-supplied role.
 * Returns { role, ownerId } or null.
 */
async function authorizeLegacyCreate(req, requestedOwnerId) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return null;

  // Superadmin (JWT or staff session) — full authority.
  try {
    const { verifySuperAdminIdentity } = require("../middleware/staffAuth");
    const identity = await verifySuperAdminIdentity(token);
    if (identity) return { role: "superadmin", ownerId: requestedOwnerId };
  } catch {
    // fall through
  }

  // Owner session matching the requested ownerId.
  try {
    const sessionSnap = await db.collection(OWNER_SESSIONS_COLLECTION).doc(token).get();
    if (sessionSnap.exists) {
      const session = sessionSnap.data() || {};
      const expiresAtMs = session.expiresAt ? new Date(session.expiresAt).getTime() : NaN;
      const notExpired = Number.isFinite(expiresAtMs) && expiresAtMs > Date.now();
      if (notExpired && requestedOwnerId && String(session.ownerId) === String(requestedOwnerId)) {
        return { role: "owner", ownerId: requestedOwnerId };
      }
    }
  } catch {
    // fall through
  }
  return null;
}

function publicHotspot(d) {
  const h = d.data() || {};
  return {
    id: d.id,
    hotspotName: h.hotspotName || null,
    ssid: h.ssid || null,
    location: h.location || h.address || null,
    latitude: h.latitude || null,
    longitude: h.longitude || null,
    status: h.status || "online",
  };
}

function ownerHotspotProjection(d) {
  const h = d.data() || {};
  return {
    id: d.id,
    hotspotName: h.hotspotName || null,
    address: h.address || null,
    location: h.address || h.location || null,
    latitude: h.latitude || null,
    longitude: h.longitude || null,
    status: h.status || "online",
    routerType: h.routerType || null,
    routerId: h.routerId || null,
    mac: h.mac || null,
    hotspotType: h.hotspotType || null,
    deviceId: h.deviceId || null,
    deviceName: h.deviceName || null,
    reviewsEnabled: h.reviewsEnabled || false,
    loyalty_program_enabled: h.loyalty_program_enabled !== undefined ? h.loyalty_program_enabled : true,
    createdAt: h.createdAt || null,
  };
}

// GET /api/hotspots
// Lightweight list endpoint (used by some dashboards/health checks)
router.get("/", async (req, res) => {
  try {
    const snap = await db.collection("hotspots").limit(100).get();
    const hotspots = snap.docs.map(publicHotspot);
    res.json({ success: true, hotspots });
  } catch (err) {
    console.error("Hotspots list error:", err?.message || err);
    res.status(500).json({ success: false, hotspots: [] });
  }
});

// POST /api/hotspots/create
router.post("/create", async (req, res) => {
  try {
    const {
      ownerId,
      hotspotName,
      address,
      ssid,
      routerType,
      latitude,
      longitude,
      // Phase 8.5A: binds this hotspot to the router that will enforce it.
      deviceId,
    } = req.body;
    if (!ownerId || !hotspotName || !address || !routerType) {
      return res
        .status(400)
        .json({ success: false, message: "Missing required fields." });
    }

    // Legacy path is no longer unauthenticated: require superadmin OR an owner
    // session matching the requested ownerId. Client-supplied role is ignored.
    const auth = await authorizeLegacyCreate(req, ownerId);
    if (!auth) {
      return res
        .status(401)
        .json({ success: false, message: "Authentication or ownership required." });
    }

    // The reserved central identity must only be created via /api/hotspots/register.
    if (String(ownerId) === NETWORK_OWNER_REF) {
      return res.status(403).json({
        success: false,
        message: "Central network hotspots must be created via /api/hotspots/register.",
      });
    }

    // A hotspot may only be bound to a device owned by the SAME owner. Without
    // this check, any owner could point a hotspot at another owner's router and
    // have YabaLink write HotSpot users onto a device it does not control.
    let resolvedDeviceId = null;
    if (deviceId !== undefined && deviceId !== null && deviceId !== "") {
      const deviceSnap = await db
        .collection("devices")
        .doc(String(deviceId))
        .get();
      if (!deviceSnap.exists) {
        return res
          .status(404)
          .json({ success: false, message: "Device not found." });
      }
      const device = deviceSnap.data() || {};
      if (String(device.ownerId) !== String(ownerId)) {
        return res.status(403).json({
          success: false,
          message: "That device belongs to another owner.",
        });
      }
      resolvedDeviceId = deviceSnap.id;
    }

    const integrationKey = uuidv4();
    // Get owner's reviews setting
    const ownerDoc = await db.collection("owners").doc(ownerId).get();
    const ownerData = ownerDoc.exists ? ownerDoc.data() : {};

    const docRef = await db.collection("hotspots").add({
      ownerId,
      hotspotName,
      address,
      ssid: ssid || null,
      routerType,
      latitude: typeof latitude === "number" ? latitude : null,
      longitude: typeof longitude === "number" ? longitude : null,
      status: "online",
      integrationKey,
      // Phase 8.5A: which router enforces this hotspot. Null for hotspots that
      // are not yet bound to a router. A future router-control adapter resolves
      // enforcement through this field, so a hotspot can never be enforced on a
      // router other than the one its owner registered.
      deviceId: resolvedDeviceId,
      createdAt: new Date().toISOString(),
      loyalty_program_enabled: true,
      reviewsEnabled: ownerData.reviewsEnabled || false,
    });
    const captivePortalUrl = `${process.env.PORTAL_BASE_URL || "http://localhost:5173"}/?hotspotId=${docRef.id}`;
    res.json({ success: true, id: docRef.id, captivePortalUrl });
  } catch (err) {
    console.error("Hotspot create error:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to create hotspot." });
  }
});

// GET /api/hotspots/owner/:ownerId
router.get("/owner/:ownerId", async (req, res) => {
  try {
    const { ownerId } = req.params;

    // Authenticate owner or super-admin
    let auth;
    try {
      auth = await registry.authenticateOwnerOrSuper(req);
    } catch (err) {
      if (err instanceof registry.RegistryError) {
        return res.status(err.status).json({
          success: false,
          error: err.code,
          message: err.message,
        });
      }
      throw err;
    }

    // Owner isolation: owners can only view their own hotspots
    if (auth.kind === "owner") {
      if (auth.ownerId !== ownerId) {
        return res.status(403).json({
          success: false,
          error: "unauthorized_scope",
          message: "You can only view your own hotspots",
        });
      }
    }

    const snap = await db
      .collection("hotspots")
      .where("ownerId", "==", ownerId)
      .get();
    const hotspots = snap.docs.map(ownerHotspotProjection);
    res.json({ hotspots });
  } catch (err) {
    console.error("Hotspots owner list error:", err?.message || err);
    res.status(500).json({ hotspots: [] });
  }
});

// Utility: Haversine distance in km
function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371; // km
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// GET /api/hotspots/nearby?lat=..&lng=..&radiusKm=5
router.get("/nearby", async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    const radiusKm = parseFloat(req.query.radiusKm || "5");
    if (isNaN(lat) || isNaN(lng)) {
      return res
        .status(400)
        .json({ success: false, message: "lat and lng are required" });
    }
    const snap = await db.collection("hotspots").get();
    const hotspots = [];
    for (const doc of snap.docs) {
      const h = doc.data();
      if (typeof h.latitude === "number" && typeof h.longitude === "number") {
        const distanceKm = haversineKm(lat, lng, h.latitude, h.longitude);
        if (distanceKm <= radiusKm) {
          // Fetch packages for this hotspot
          let packages = [];
          try {
            const pSnap = await db
              .collection("packages")
              .where("hotspotId", "==", doc.id)
              .get();
            packages = pSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
          } catch {}
          hotspots.push({
            id: doc.id,
            hotspotName: h.hotspotName,
            latitude: h.latitude,
            longitude: h.longitude,
            status: h.status || "online",
            distanceKm: Number(distanceKm.toFixed(2)),
            packages,
          });
        }
      }
    }
    // Sort by distance
    hotspots.sort((a, b) => a.distanceKm - b.distanceKm);
    res.json({ success: true, hotspots });
  } catch (err) {
    console.error("Nearby hotspots error:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to load nearby hotspots" });
  }
});

// Get hotspot details by ID (for captive portal)
router.get("/:hotspotId", async (req, res) => {
  const { hotspotId } = req.params;
  try {
    const doc = await db.collection("hotspots").doc(hotspotId).get();
    if (!doc.exists)
      return res.status(404).json({ error: "Hotspot not found" });

    const h = doc.data() || {};
    res.json({
      success: true,
      hotspot: {
        id: doc.id,
        hotspotName: h.hotspotName || null,
        address: h.address || null,
        location: h.address || h.location || null,
        latitude: h.latitude || null,
        longitude: h.longitude || null,
        status: h.status || "online",
        reviewsEnabled: h.reviewsEnabled || false,
      },
    });
  } catch (err) {
    console.error("Hotspot fetch error:", err?.message || err);
    res.status(500).json({ error: "Failed to fetch hotspot" });
  }
});
// POST /api/hotspots/register
// Secure central registration. Superadmin-only. Server-derived central identity.
// New hotspots start pending (approval + technical), never online.
router.post("/register", requireSuperAdmin, async (req, res) => {
  try {
    const {
      hotspotName,
      address,
      routerType,
      latitude,
      longitude,
      regionId,
      deviceId,
    } = req.body || {};

    if (!hotspotName || !address || !routerType) {
      return res.status(400).json({ success: false, error: "invalid_input", message: "hotspotName, address and routerType are required" });
    }
    if (typeof regionId !== "string" || regionId.trim().length === 0) {
      return res.status(400).json({ success: false, error: "invalid_input", message: "regionId is required" });
    }
    const normalizedRegionId = regionId.trim();

    const actor = req.staff?.viaSuperAdminJwt ? (req.staff.sub || "superadmin-jwt") : req.staff?.staffId;
    const auditId = require("crypto").randomUUID();
    const now = new Date().toISOString();
    const integrationKey = uuidv4();

    const result = await db.runTransaction(async (transaction) => {
      // Reads first.
      const regionRef = db.collection(REGION_COLLECTION).doc(normalizedRegionId);
      const regionSnap = await transaction.get(regionRef);
      if (!regionSnap.exists) {
        return { error: "region_not_found", message: "Region not found" };
      }
      if (regionSnap.data().status !== "active") {
        return { error: "region_inactive", message: "Region is not active" };
      }

      let resolvedDeviceId = null;
      if (deviceId !== undefined && deviceId !== null && deviceId !== "") {
        const deviceRef = db.collection(DEVICES_COLLECTION).doc(String(deviceId));
        const deviceSnap = await transaction.get(deviceRef);
        if (!deviceSnap.exists) {
          return { error: "device_not_found", message: "Device not found" };
        }
        if (String(deviceSnap.data().ownerId) !== NETWORK_OWNER_REF) {
          return { error: "device_owner_mismatch", message: "Device does not belong to the central network" };
        }
        resolvedDeviceId = deviceSnap.id;
      }

      // Writes after all reads.
      const hotspotRef = db.collection("hotspots").doc();
      const auditRef = db.collection(AUDIT_COLLECTION).doc(auditId);
      transaction.set(hotspotRef, {
        ownerId: NETWORK_OWNER_REF,
        networkOwnerRef: NETWORK_OWNER_REF,
        regionId: normalizedRegionId,
        hotspotName,
        address,
        ssid: req.body.ssid || null,
        routerType,
        latitude: typeof latitude === "number" ? latitude : null,
        longitude: typeof longitude === "number" ? longitude : null,
        status: "pending",
        approvalStatus: "pending",
        integrationKey,
        deviceId: resolvedDeviceId,
        submittedBy: actor || null,
        submittedAt: now,
        createdAt: now,
        updatedAt: now,
        loyalty_program_enabled: true,
        reviewsEnabled: false,
      });
      transaction.set(auditRef, {
        action: "hotspot.register",
        actor: actor || null,
        targetId: hotspotRef.id,
        detail: { regionId: normalizedRegionId, approvalStatus: "pending" },
        createdAt: now,
      });
      return { success: true, id: hotspotRef.id, regionId: normalizedRegionId, approvalStatus: "pending", status: "pending" };
    });

    if (result.error) {
      const status = result.error === "region_not_found" ? 404
        : result.error === "region_inactive" ? 403
        : result.error === "device_not_found" ? 404
        : result.error === "device_owner_mismatch" ? 403
        : 400;
      return res.status(status).json({ success: false, error: result.error, message: result.message });
    }
    const captivePortalUrl = `${process.env.PORTAL_BASE_URL || "http://localhost:5173"}/?hotspotId=${result.id}`;
    return res.status(201).json({ success: true, ...result, captivePortalUrl });
  } catch (err) {
    if (err && err.name === "RegionError") {
      return res.status(400).json({ success: false, error: err.code, message: err.message });
    }
    console.error("Hotspot register error:", err);
    return res.status(500).json({ success: false, error: "internal_error", message: "Failed to register hotspot" });
  }
});

// POST /api/hotspots/:hotspotId/region
// Staff-only (superadmin) additive region assignment.
// Legacy hotspots without regionId remain untouched and fully functional.
router.post(
  "/:hotspotId/region",
  requireSuperAdmin,
  async (req, res) => {
    try {
      const { hotspotId } = req.params;
      const { regionId } = req.body || {};

      if (typeof regionId !== "string" || regionId.trim().length === 0) {
        return res.status(400).json({ success: false, error: "invalid_input", message: "regionId is required" });
      }
      const normalizedRegionId = regionId.trim();

      const actor = req.staff?.viaSuperAdminJwt ? (req.staff.sub || "superadmin-jwt") : req.staff?.staffId;
      const auditId = require("crypto").randomUUID();
      const now = new Date().toISOString();

      // Authoritative region existence + active status are checked INSIDE the
      // transaction (no external pre-check / TOCTOU window). All reads precede
      // writes. Assignment + audit commit atomically.
      const result = await db.runTransaction(async (transaction) => {
        // Reads first.
        const hotspotRef = db.collection("hotspots").doc(hotspotId);
        const hotspotSnap = await transaction.get(hotspotRef);
        if (!hotspotSnap.exists) {
          return { error: "not_found", message: "Hotspot not found" };
        }
        const regionRef = db.collection(REGION_COLLECTION).doc(normalizedRegionId);
        const regionSnap = await transaction.get(regionRef);
        if (!regionSnap.exists) {
          return { error: "region_not_found", message: "Region not found" };
        }
        if (regionSnap.data().status !== "active") {
          return { error: "region_inactive", message: "Region is not active" };
        }

        const hotspot = hotspotSnap.data() || {};
        const oldRegionId = hotspot.regionId || null;

        // Same-region reassignment: no write, no audit event.
        if (oldRegionId === normalizedRegionId) {
          return { success: true, noop: true, hotspotId, regionId: normalizedRegionId, oldRegionId };
        }

        // Writes after all reads.
        const auditRef = db.collection(AUDIT_COLLECTION).doc(auditId);
        transaction.set(hotspotRef, { regionId: normalizedRegionId, updatedAt: now }, { merge: true });
        transaction.set(auditRef, {
          action: "hotspot.region.assign",
          actor: actor || null,
          targetId: hotspotId,
          detail: { oldRegionId, newRegionId: normalizedRegionId },
          createdAt: now,
        });
        return { success: true, noop: false, hotspotId, regionId: normalizedRegionId, oldRegionId };
      });

      if (result.error) {
        const status = result.error === "not_found" ? 404
          : result.error === "region_not_found" ? 404
          : result.error === "region_inactive" ? 403
          : 400;
        return res.status(status).json({ success: false, error: result.error, message: result.message });
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      if (err && err.name === "RegionError") {
        return res.status(400).json({ success: false, error: err.code, message: err.message });
      }
      console.error("Hotspot region assign error:", err);
      return res.status(500).json({ success: false, error: "internal_error", message: "Failed to assign region" });
    }
  }
);

module.exports = router;
