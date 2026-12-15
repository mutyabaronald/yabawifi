const express = require("express");
const router = express.Router();
const { admin, db } = require("../firebase");
const { authenticateOwner } = require("../middleware/authOwner");

async function verifyHotspotOwnership(db, ownerId, hotspotId) {
  const hotspotDoc = await db.collection("hotspots").doc(hotspotId).get();
  if (!hotspotDoc.exists) return { success: false, status: 404, error: "Hotspot not found" };
  const hotspotData = hotspotDoc.data();
  if (hotspotData.ownerId !== ownerId) return { success: false, status: 403, error: "Unauthorized: hotspot does not belong to owner" };
  if (hotspotData.deleted === true || hotspotData.suspended === true || hotspotData.disabled === true) return { success: false, status: 403, error: "Hotspot unavailable" };
  return { success: true };
}

async function handlePackagesRequest(req, res, ownerId, publicOwnerId, status, type) {
  let resolvedOwnerId = ownerId;
  if (publicOwnerId) {
    if (typeof publicOwnerId !== "string" || !/^[0-9a-f]{32}$/.test(publicOwnerId)) {
      return res.status(404).json({ error: "Package not found" });
    }
    const guard = await db.collection("public_owner_ids").doc(publicOwnerId).get();
    if (!guard.exists) return res.status(404).json({ error: "Package not found" });
    resolvedOwnerId = guard.data().ownerId;
    const ownerSnap = await db.collection("owners").doc(resolvedOwnerId).get();
    if (!ownerSnap.exists) return res.status(404).json({ error: "Package not found" });
    const ownerData = ownerSnap.data() || {};
    if (ownerData.suspended === true || ownerData.disabled === true || ownerData.deleted === true) {
      return res.status(404).json({ error: "Package not found" });
    }
  }
  if (!resolvedOwnerId) return res.status(400).json({ error: "Owner ID or publicOwnerId or hotspotId is required" });

  let query = db.collection("packages").where("ownerId", "==", resolvedOwnerId);
  if (publicOwnerId) query = query.where("status", "==", "launched");
  else if (status) query = query.where("status", "==", status);
  if (type) query = query.where("type", "==", type);

  const snapshot = await query.get();
  const packages = snapshot.docs.map(doc => {
    const data = doc.data();
    let pkg = { id: doc.id, ...data };
    if (publicOwnerId) {
      pkg = {
        id: doc.id,
        name: data.name,
        packageName: data.packageName || data.name,
        price: data.price,
        timeLimitMinutes: data.timeLimitMinutes,
        dataLimitMB: data.dataLimitMB,
        speedLimitMbps: data.speedLimitMbps,
        type: data.type,
        status: data.status,
        roamingEligible: data.roamingEligible,
        discount: data.discount,
        hotspotId: data.hotspotId,
      };
    }
    return pkg;
  });
  res.json(publicOwnerId ? packages : packages);
}

router.get("/", async (req, res) => {
  try {
    const { ownerId, publicOwnerId, hotspotId, status, type } = req.query;
    if (publicOwnerId) return await handlePackagesRequest(req, res, null, publicOwnerId, status, type);

    if (hotspotId) {
      return authenticateOwner(req, res, async () => {
        const authOwnerId = req.owner.ownerId;
        const ownership = await verifyHotspotOwnership(db, authOwnerId, hotspotId);
        if (!ownership.success) return res.status(ownership.status).json({ error: ownership.error });
        const snap = await admin.firestore().collection(`owners/${authOwnerId}/hotspots/${hotspotId}/packages`).get();
        const items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        res.json({ success: true, packages: items });
      });
    }
    if (ownerId) {
      return authenticateOwner(req, res, async () => {
        if (ownerId !== req.owner.ownerId) return res.status(403).json({ error: "Unauthorized" });
        await handlePackagesRequest(req, res, ownerId, null, status, type);
      });
    }
    return res.status(400).json({ error: "Owner ID or publicOwnerId or hotspotId is required" });
  } catch (error) {
    console.error("Error fetching packages:", error);
    res.status(500).json({ error: "Failed to fetch packages" });
  }
});

router.post("/", authenticateOwner, async (req, res) => {
  try {
    const authOwnerId = req.owner.ownerId;
    const { name, price, timeLimitMinutes, dataLimitMB, speedLimitMbps, type, hotspotId,
      loyaltyPointsPerPackage, loyaltyPointsPer1000UGX, pointsRequired, rewardType,
      rewardValue, rewardDescription, roamingEligible = false } = req.body;
    if (!name || !type) return res.status(400).json({ error: "Name and type are required" });
    if (!hotspotId) return res.status(400).json({ error: "hotspotId is required" });
    const ownership = await verifyHotspotOwnership(db, authOwnerId, hotspotId);
    if (!ownership.success) return res.status(ownership.status).json({ error: ownership.error });
    if (type === "wifi_package" && !price) return res.status(400).json({ error: "Price is required for WiFi packages" });

    const packageData = { name, ownerId: authOwnerId, hotspotId, type, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: Boolean(roamingEligible) };
    if (type === "wifi_package") {
      Object.assign(packageData, { price: Number(price), timeLimitMinutes: timeLimitMinutes ? Number(timeLimitMinutes) : null, dataLimitMB: dataLimitMB ? Number(dataLimitMB) : null, speedLimitMbps: speedLimitMbps ? Number(speedLimitMbps) : null, loyaltyPointsPerPackage: loyaltyPointsPerPackage ? Number(loyaltyPointsPerPackage) : 0, loyaltyPointsPer1000UGX: loyaltyPointsPer1000UGX ? Number(loyaltyPointsPer1000UGX) : 0 });
    } else if (type === "loyalty_reward") {
      if (!pointsRequired || pointsRequired <= 0) return res.status(400).json({ error: "Valid pointsRequired is required" });
      if (!rewardType) return res.status(400).json({ error: "rewardType is required" });
      Object.assign(packageData, { pointsRequired: Number(pointsRequired), rewardType, rewardValue: rewardValue ? Number(rewardValue) : null, rewardDescription: rewardDescription || `${pointsRequired} points for ${rewardType}`, price: 0, timeLimitMinutes: rewardType === "time_access" ? rewardValue : null, dataLimitMB: rewardType === "data_access" ? rewardValue : null, speedLimitMbps: null });
    } else return res.status(400).json({ error: "Invalid package type" });

    const docRef = await db.collection("packages").add(packageData);
    res.json({ success: true, packageId: docRef.id, message: "Package created successfully" });
  } catch (error) {
    console.error("Error creating package:", error);
    res.status(500).json({ error: "Failed to create package" });
  }
});

router.post("/save", authenticateOwner, async (req, res) => {
  try {
    const authOwnerId = req.owner.ownerId;
    const { id, name, price, timeLimitMinutes, dataLimitMB, speedLimitMbps, hotspotId, type, loyaltyPointsPerPackage, loyaltyPointsPer1000UGX, pointsRequired, rewardType, rewardValue, rewardDescription, roamingEligible = false, status = "draft" } = req.body;
    if (!name || !type) return res.status(400).json({ error: "Name and type are required" });
    if (!hotspotId) return res.status(400).json({ error: "hotspotId is required" });
    const ownership = await verifyHotspotOwnership(db, authOwnerId, hotspotId);
    if (!ownership.success) return res.status(ownership.status).json({ success: false, message: ownership.error });

    if (id) {
      const pkgRef = db.collection("packages").doc(id);
      const pkgSnap = await pkgRef.get();
      if (!pkgSnap.exists) return res.status(404).json({ error: "Package not found" });
      if (pkgSnap.data().ownerId !== authOwnerId) return res.status(403).json({ error: "Unauthorized" });
      const existingHotspotId = pkgSnap.data().hotspotId;
      if (existingHotspotId && existingHotspotId !== hotspotId) return res.status(403).json({ error: "Package does not belong to this hotspot" });
      const updateData = { updatedAt: new Date().toISOString() };
      if (name !== undefined) updateData.name = name;
      if (price !== undefined) updateData.price = Number(price);
      if (timeLimitMinutes !== undefined) updateData.timeLimitMinutes = timeLimitMinutes ? Number(timeLimitMinutes) : null;
      if (dataLimitMB !== undefined) updateData.dataLimitMB = dataLimitMB ? Number(dataLimitMB) : null;
      if (speedLimitMbps !== undefined) updateData.speedLimitMbps = speedLimitMbps ? Number(speedLimitMbps) : null;
      if (status !== undefined) updateData.status = status;
      if (roamingEligible !== undefined) updateData.roamingEligible = Boolean(roamingEligible);
      if (!existingHotspotId) updateData.hotspotId = hotspotId;
      await pkgRef.update(updateData);
      res.json({ success: true, message: "Package updated successfully" });
    } else {
      if (type === "wifi_package" && !price) return res.status(400).json({ error: "Price is required for WiFi packages" });
      const packageData = { name, ownerId: authOwnerId, hotspotId, type, status, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: Boolean(roamingEligible) };
      if (type === "wifi_package") Object.assign(packageData, { price: Number(price), timeLimitMinutes: timeLimitMinutes ? Number(timeLimitMinutes) : null, dataLimitMB: dataLimitMB ? Number(dataLimitMB) : null, speedLimitMbps: speedLimitMbps ? Number(speedLimitMbps) : null, loyaltyPointsPerPackage: loyaltyPointsPerPackage ? Number(loyaltyPointsPerPackage) : 0, loyaltyPointsPer1000UGX: loyaltyPointsPer1000UGX ? Number(loyaltyPointsPer1000UGX) : 0 });
      else if (type === "loyalty_reward") {
        if (!pointsRequired || pointsRequired <= 0) return res.status(400).json({ error: "Valid pointsRequired is required" });
        if (!rewardType) return res.status(400).json({ error: "rewardType is required" });
        Object.assign(packageData, { pointsRequired: Number(pointsRequired), rewardType, rewardValue: rewardValue ? Number(rewardValue) : null, rewardDescription: rewardDescription || `${pointsRequired} points for ${rewardType}`, price: 0, timeLimitMinutes: rewardType === "time_access" ? rewardValue : null, dataLimitMB: rewardType === "data_access" ? rewardValue : null, speedLimitMbps: null });
      } else return res.status(400).json({ error: "Invalid package type" });
      const docRef = await db.collection("packages").add(packageData);
      res.json({ success: true, packageId: docRef.id, message: "Package created successfully" });
    }
  } catch (error) {
    console.error("Error saving package:", error);
    res.status(500).json({ error: "Failed to save package" });
  }
});

router.put("/:packageId", authenticateOwner, async (req, res) => {
  try {
    const { packageId } = req.params;
    const authOwnerId = req.owner.ownerId;
    const pkgRef = db.collection("packages").doc(packageId);
    const pkgSnap = await pkgRef.get();
    if (!pkgSnap.exists) return res.status(404).json({ error: "Package not found" });
    if (pkgSnap.data().ownerId !== authOwnerId) return res.status(403).json({ error: "Unauthorized" });
    const existingHotspotId = pkgSnap.data().hotspotId;
    if (existingHotspotId) {
      const ownership = await verifyHotspotOwnership(db, authOwnerId, existingHotspotId);
      if (!ownership.success) return res.status(ownership.status).json({ error: ownership.error });
    }
    const { name, price, timeLimitMinutes, dataLimitMB, speedLimitMbps, type, loyaltyPointsPerPackage, loyaltyPointsPer1000UGX, pointsRequired, rewardType, rewardValue, rewardDescription, roamingEligible } = req.body;
    const updateData = { updatedAt: new Date().toISOString() };
    if (name !== undefined) updateData.name = name;
    if (type !== undefined) updateData.type = type;
    if (price !== undefined) updateData.price = Number(price);
    if (timeLimitMinutes !== undefined) updateData.timeLimitMinutes = timeLimitMinutes ? Number(timeLimitMinutes) : null;
    if (dataLimitMB !== undefined) updateData.dataLimitMB = dataLimitMB ? Number(dataLimitMB) : null;
    if (speedLimitMbps !== undefined) updateData.speedLimitMbps = speedLimitMbps ? Number(speedLimitMbps) : null;
    if (roamingEligible !== undefined) updateData.roamingEligible = Boolean(roamingEligible);
    await pkgRef.update(updateData);
    res.json({ success: true, message: "Package updated successfully" });
  } catch (error) {
    console.error("Error updating package:", error);
    res.status(500).json({ error: "Failed to update package" });
  }
});

router.put("/:packageId/launch", authenticateOwner, async (req, res) => {
  try {
    const { packageId } = req.params;
    const authOwnerId = req.owner.ownerId;
    const pkgRef = db.collection("packages").doc(packageId);
    const pkgSnap = await pkgRef.get();
    if (!pkgSnap.exists) return res.status(404).json({ error: "Package not found" });
    if (pkgSnap.data().ownerId !== authOwnerId) return res.status(403).json({ error: "Unauthorized" });
    const existingHotspotId = pkgSnap.data().hotspotId;
    if (existingHotspotId) {
      const ownership = await verifyHotspotOwnership(db, authOwnerId, existingHotspotId);
      if (!ownership.success) return res.status(ownership.status).json({ error: ownership.error });
    }
    await pkgRef.update({ status: "launched", updatedAt: new Date().toISOString() });
    res.json({ success: true, message: "Package launched successfully" });
  } catch (error) {
    console.error("Error launching package:", error);
    res.status(500).json({ error: "Failed to launch package" });
  }
});

router.put("/:packageId/pause", authenticateOwner, async (req, res) => {
  try {
    const { packageId } = req.params;
    const authOwnerId = req.owner.ownerId;
    const pkgRef = db.collection("packages").doc(packageId);
    const pkgSnap = await pkgRef.get();
    if (!pkgSnap.exists) return res.status(404).json({ error: "Package not found" });
    if (pkgSnap.data().ownerId !== authOwnerId) return res.status(403).json({ error: "Unauthorized" });
    const existingHotspotId = pkgSnap.data().hotspotId;
    if (existingHotspotId) {
      const ownership = await verifyHotspotOwnership(db, authOwnerId, existingHotspotId);
      if (!ownership.success) return res.status(ownership.status).json({ error: ownership.error });
    }
    await pkgRef.update({ status: "paused", updatedAt: new Date().toISOString() });
    res.json({ success: true, message: "Package paused successfully" });
  } catch (error) {
    console.error("Error pausing package:", error);
    res.status(500).json({ error: "Failed to pause package" });
  }
});

router.delete("/:packageId", authenticateOwner, async (req, res) => {
  try {
    const { packageId } = req.params;
    const authOwnerId = req.owner.ownerId;
    const pkgRef = db.collection("packages").doc(packageId);
    const pkgSnap = await pkgRef.get();
    if (!pkgSnap.exists) return res.status(404).json({ error: "Package not found" });
    if (pkgSnap.data().ownerId !== authOwnerId) return res.status(403).json({ error: "Unauthorized" });
    const existingHotspotId = pkgSnap.data().hotspotId;
    if (existingHotspotId) {
      const ownership = await verifyHotspotOwnership(db, authOwnerId, existingHotspotId);
      if (!ownership.success) return res.status(ownership.status).json({ error: ownership.error });
    }
    await pkgRef.delete();
    res.json({ success: true, message: "Package deleted successfully" });
  } catch (error) {
    console.error("Error deleting package:", error);
    res.status(500).json({ error: "Failed to delete package" });
  }
});

// Public customer price lookup via publicOwnerId — MUST be before /:ownerId/:hotspotId
router.get('/public/price', async (req, res) => {
  try {
    const { publicOwnerId, hotspotId, packageId } = req.query;
    if (!publicOwnerId || !hotspotId || !packageId) return res.status(400).json({ error: "Missing parameters" });
    if (!/^[0-9a-f]{32}$/.test(publicOwnerId)) return res.status(404).json({ error: "Not found" });
    const guard = await db.collection("public_owner_ids").doc(publicOwnerId).get();
    if (!guard.exists) return res.status(404).json({ error: "Not found" });
    const ownerId = guard.data().ownerId;
    const ownerSnap = await db.collection("owners").doc(ownerId).get();
    if (!ownerSnap.exists) return res.status(404).json({ error: "Not found" });
    const ownerData = ownerSnap.data() || {};
    if (ownerData.suspended || ownerData.disabled || ownerData.deleted) return res.status(404).json({ error: "Not found" });
    const ownership = await verifyHotspotOwnership(db, ownerId, hotspotId);
    if (!ownership.success) return res.status(404).json({ error: "Not found" });
    const ref = admin.firestore().doc(`owners/${ownerId}/hotspots/${hotspotId}/packages/${packageId}`);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "Not found" });
    const data = snap.data();
    const basePrice = Number(data.basePrice || data.price || 0);
    let finalPrice = basePrice;
    const d = data.discount;
    if (d && d.active) {
      const now = new Date();
      const expiry = d.validUntil ? new Date(d.validUntil) : null;
      if (!expiry || expiry > now) {
        if (d.type === 'percentage') finalPrice = Math.max(0, Math.round(basePrice - (basePrice * Number(d.value || 0) / 100)));
        else if (d.type === 'fixed') finalPrice = Math.max(0, Math.round(basePrice - Number(d.value || 0)));
      }
    }
    res.json({ basePrice, finalPrice, discount: d || null });
  } catch (e) {
    console.error('Public price error:', e);
    res.status(500).json({ error: "Failed to compute price" });
  }
});

router.get("/loyalty-rewards/:hotspotId", async (req, res) => {
  try {
    const { hotspotId } = req.params;
    const hotspotDoc = await db.collection("hotspots").doc(hotspotId).get();
    if (!hotspotDoc.exists) return res.status(404).json({ error: "Hotspot not found" });
    const ownerId = hotspotDoc.data().ownerId;
    const rewardsSnap = await db.collection("packages").where("ownerId", "==", ownerId).where("type", "==", "loyalty_reward").where("status", "==", "launched").get();
    const loyaltyRewards = rewardsSnap.docs.map(doc => {
      const d = doc.data();
      return { id: doc.id, name: d.name, price: d.price, pointsRequired: d.pointsRequired, rewardType: d.rewardType, rewardValue: d.rewardValue, rewardDescription: d.rewardDescription, timeLimitMinutes: d.timeLimitMinutes, dataLimitMB: d.dataLimitMB };
    });
    res.json(loyaltyRewards);
  } catch (error) {
    console.error("Error fetching loyalty rewards:", error);
    res.status(500).json({ error: "Failed to fetch loyalty rewards" });
  }
});

router.get('/:ownerId/:hotspotId', authenticateOwner, async (req, res) => {
  try {
    const { ownerId, hotspotId } = req.params;
    const authOwnerId = req.owner.ownerId;
    if (ownerId !== authOwnerId) return res.status(403).json({ success: false, message: 'Unauthorized' });
    const ownership = await verifyHotspotOwnership(db, authOwnerId, hotspotId);
    if (!ownership.success) return res.status(ownership.status).json({ success: false, message: ownership.error });
    const snap = await admin.firestore().collection(`owners/${authOwnerId}/hotspots/${hotspotId}/packages`).get();
    const items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json({ success: true, packages: items });
  } catch (e) {
    console.error('List hotspot packages error:', e);
    res.status(500).json({ success: false, message: 'Failed to list packages' });
  }
});

router.put('/:ownerId/:hotspotId/:packageId/discount', authenticateOwner, async (req, res) => {
  try {
    const { ownerId, hotspotId, packageId } = req.params;
    const authOwnerId = req.owner.ownerId;
    if (ownerId !== authOwnerId) return res.status(403).json({ success: false, message: 'Unauthorized' });
    const ownership = await verifyHotspotOwnership(db, authOwnerId, hotspotId);
    if (!ownership.success) return res.status(ownership.status).json({ success: false, message: ownership.error });
    const { basePrice, name, validity, deviceLimit, discount } = req.body || {};
    const ref = admin.firestore().doc(`owners/${authOwnerId}/hotspots/${hotspotId}/packages/${packageId}`);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, message: 'Package not found' });
    const toMerge = {};
    if (basePrice !== undefined) toMerge.basePrice = Number(basePrice);
    if (name !== undefined) toMerge.name = name;
    if (validity !== undefined) toMerge.validity = validity;
    if (deviceLimit !== undefined) toMerge.deviceLimit = Number(deviceLimit);
    if (discount !== undefined) toMerge.discount = discount;
    await ref.set({ ...toMerge, updatedAt: new Date().toISOString() }, { merge: true });
    const updated = await ref.get();
    res.json({ success: true, package: { id: packageId, ...updated.data() } });
  } catch (e) {
    console.error('Upsert discount error:', e);
    res.status(500).json({ success: false, message: 'Failed to update discount' });
  }
});


router.get('/:ownerId/:hotspotId/:packageId/price', authenticateOwner, async (req, res) => {
  try {
    const { ownerId, hotspotId, packageId } = req.params;
    const authOwnerId = req.owner.ownerId;
    if (ownerId !== authOwnerId) return res.status(403).json({ error: 'Unauthorized' });
    const ownership = await verifyHotspotOwnership(db, authOwnerId, hotspotId);
    if (!ownership.success) return res.status(ownership.status).json({ error: ownership.error });
    const ref = admin.firestore().doc(`owners/${authOwnerId}/hotspots/${hotspotId}/packages/${packageId}`);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Package not found' });
    const data = snap.data();
    const basePrice = Number(data.basePrice || data.price || 0);
    let finalPrice = basePrice;
    const d = data.discount;
    if (d && d.active) {
      const now = new Date();
      const expiry = d.validUntil ? new Date(d.validUntil) : null;
      const notExpired = !expiry || expiry > now;
      if (notExpired) {
        if (d.type === 'percentage') finalPrice = Math.max(0, Math.round(basePrice - (basePrice * Number(d.value || 0) / 100)));
        else if (d.type === 'fixed') finalPrice = Math.max(0, Math.round(basePrice - Number(d.value || 0)));
      }
    }
    res.json({ basePrice, finalPrice, discount: d || null });
  } catch (e) {
    console.error('Price endpoint error:', e);
    res.status(500).json({ error: 'Failed to compute price' });
  }
});

module.exports = router;
