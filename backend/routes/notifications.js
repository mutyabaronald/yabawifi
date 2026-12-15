const express = require("express");
const router = express.Router();
const { db } = require("../firebase");
const { authenticateStaff } = require("../middleware/staffAuth");
const { authenticateCustomer } = require("../middleware/authCustomer");
const { resolveStaffSession } = require("../services/staffService");
const { extractBearer, extractSessionCookie, hashToken } = require("../utils/authUtils");

function requireSuperAdminStaff(req) {
  return req.staff && req.staff.role === "superadmin";
}

async function resolveCustomerSession(req) {
  const rawToken = extractSessionCookie(req) || extractBearer(req);
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const sessionDoc = await db.collection("user_sessions").doc(tokenHash).get();
  if (!sessionDoc.exists) return null;
  const session = sessionDoc.data();
  const now = Date.now();
  if (session.revokedAt && new Date(session.revokedAt).getTime() <= now) return null;
  if (session.expiresAt && new Date(session.expiresAt).getTime() < now) return null;
  return { userPhone: session.userPhone || null, sessionId: tokenHash };
}

// ─────────────────────────────────────────────────────────
// Admin notification endpoints — require superadmin staff
// URL ownerId is a filter key only; identity comes from session.
// ─────────────────────────────────────────────────────────

router.get("/admin/:ownerId", authenticateStaff, async (req, res) => {
  try {
    if (!requireSuperAdminStaff(req)) {
      return res.status(403).json({ success: false, error: "forbidden", message: "Superadmin authority required" });
    }
    const { ownerId } = req.params;
    const { limit = 50 } = req.query;
    const notificationsSnapshot = await db
      .collection("admin_notifications")
      .where("ownerId", "==", ownerId)
      .orderBy("createdAt", "desc")
      .limit(parseInt(limit))
      .get();
    const notifications = [];
    notificationsSnapshot.forEach(doc => {
      notifications.push({ id: doc.id, ...doc.data() });
    });
    res.json({ success: true, notifications });
  } catch (error) {
    console.error("Error fetching admin notifications:", error);
    res.status(500).json({ success: false, message: "Failed to fetch notifications" });
  }
});

router.put("/admin/:notificationId/read", authenticateStaff, async (req, res) => {
  try {
    if (!requireSuperAdminStaff(req)) {
      return res.status(403).json({ success: false, error: "forbidden", message: "Superadmin authority required" });
    }
    const { notificationId } = req.params;
    const notificationRef = db.collection("admin_notifications").doc(notificationId);
    const notificationDoc = await notificationRef.get();
    if (!notificationDoc.exists) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }
    await notificationRef.update({ isRead: true, readAt: new Date().toISOString() });
    res.json({ success: true, message: "Notification marked as read" });
  } catch (error) {
    console.error("Error marking admin notification as read:", error);
    res.status(500).json({ success: false, message: "Failed to mark notification as read" });
  }
});

router.put("/admin/:ownerId/read-all", authenticateStaff, async (req, res) => {
  try {
    if (!requireSuperAdminStaff(req)) {
      return res.status(403).json({ success: false, error: "forbidden", message: "Superadmin authority required" });
    }
    const { ownerId } = req.params;
    const notificationsSnapshot = await db
      .collection("admin_notifications")
      .where("ownerId", "==", ownerId)
      .where("isRead", "==", false)
      .get();
    const batch = db.batch();
    notificationsSnapshot.forEach(doc => {
      batch.update(doc.ref, { isRead: true, readAt: new Date().toISOString() });
    });
    await batch.commit();
    res.json({ success: true, message: `Marked ${notificationsSnapshot.size} notifications as read` });
  } catch (error) {
    console.error("Error marking all admin notifications as read:", error);
    res.status(500).json({ success: false, message: "Failed to mark notifications as read" });
  }
});

router.delete("/admin/:notificationId", authenticateStaff, async (req, res) => {
  try {
    if (!requireSuperAdminStaff(req)) {
      return res.status(403).json({ success: false, error: "forbidden", message: "Superadmin authority required" });
    }
    const { notificationId } = req.params;
    const notificationRef = db.collection("admin_notifications").doc(notificationId);
    const notificationDoc = await notificationRef.get();
    if (!notificationDoc.exists) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }
    await notificationRef.delete();
    res.json({ success: true, message: "Notification deleted successfully" });
  } catch (error) {
    console.error("Error deleting admin notification:", error);
    res.status(500).json({ success: false, message: "Failed to delete notification" });
  }
});

// ─────────────────────────────────────────────────────────
// User notification endpoints — require customer authentication
// Identity derived from session; URL userPhone is ignored.
// ─────────────────────────────────────────────────────────

router.get("/user/:userPhone", authenticateCustomer, async (req, res) => {
  try {
    const userPhone = req.customer.userPhone;
    if (!userPhone) {
      return res.status(403).json({ success: false, error: "phone_required", message: "Phone number required" });
    }
    const { limit = 50 } = req.query;
    const notificationsSnapshot = await db
      .collection("user_notifications")
      .where("userPhone", "==", userPhone)
      .orderBy("createdAt", "desc")
      .limit(parseInt(limit))
      .get();
    const notifications = [];
    notificationsSnapshot.forEach(doc => {
      notifications.push({ id: doc.id, ...doc.data() });
    });
    res.json({ success: true, notifications });
  } catch (error) {
    console.error("Error fetching user notifications:", error);
    res.status(500).json({ success: false, message: "Failed to fetch notifications" });
  }
});

router.put("/user/:notificationId/read", authenticateCustomer, async (req, res) => {
  try {
    const userPhone = req.customer.userPhone;
    if (!userPhone) {
      return res.status(403).json({ success: false, error: "phone_required", message: "Phone number required" });
    }
    const { notificationId } = req.params;
    const notificationRef = db.collection("user_notifications").doc(notificationId);
    const notificationDoc = await notificationRef.get();
    if (!notificationDoc.exists) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }
    const notificationData = notificationDoc.data();
    if (notificationData.userPhone !== userPhone) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }
    await notificationRef.update({ isRead: true, readAt: new Date().toISOString() });
    res.json({ success: true, message: "Notification marked as read" });
  } catch (error) {
    console.error("Error marking user notification as read:", error);
    res.status(500).json({ success: false, message: "Failed to mark notification as read" });
  }
});

router.put("/user/:userPhone/read-all", authenticateCustomer, async (req, res) => {
  try {
    const userPhone = req.customer.userPhone;
    if (!userPhone) {
      return res.status(403).json({ success: false, error: "phone_required", message: "Phone number required" });
    }
    const notificationsSnapshot = await db
      .collection("user_notifications")
      .where("userPhone", "==", userPhone)
      .where("isRead", "==", false)
      .get();
    const batch = db.batch();
    notificationsSnapshot.forEach(doc => {
      batch.update(doc.ref, { isRead: true, readAt: new Date().toISOString() });
    });
    await batch.commit();
    res.json({ success: true, message: `Marked ${notificationsSnapshot.size} notifications as read` });
  } catch (error) {
    console.error("Error marking all user notifications as read:", error);
    res.status(500).json({ success: false, message: "Failed to mark notifications as read" });
  }
});

router.delete("/user/:notificationId", authenticateCustomer, async (req, res) => {
  try {
    const userPhone = req.customer.userPhone;
    if (!userPhone) {
      return res.status(403).json({ success: false, error: "phone_required", message: "Phone number required" });
    }
    const { notificationId } = req.params;
    const notificationRef = db.collection("user_notifications").doc(notificationId);
    const notificationDoc = await notificationRef.get();
    if (!notificationDoc.exists) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }
    const notificationData = notificationDoc.data();
    if (notificationData.userPhone !== userPhone) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }
    await notificationRef.delete();
    res.json({ success: true, message: "Notification deleted successfully" });
  } catch (error) {
    console.error("Error deleting user notification:", error);
    res.status(500).json({ success: false, message: "Failed to delete notification" });
  }
});

// ─────────────────────────────────────────────────────────
// Unread notification counts — type=admin requires superadmin staff;
// type=user requires customer authentication.
// ─────────────────────────────────────────────────────────

router.get("/counts/:userId", async (req, res) => {
  try {
    const { type } = req.query;
    const { userId } = req.params;

    let collectionName, fieldName, effectiveId;

    if (type === "admin") {
      const token = extractBearer(req);
      if (!token) {
        return res.status(401).json({ success: false, error: "unauthenticated", message: "Authentication required" });
      }
      const identity = await resolveStaffSession(token);
      if (!identity || identity.role !== "superadmin") {
        return res.status(401).json({ success: false, error: "unauthenticated", message: "Invalid or expired session" });
      }
      collectionName = "admin_notifications";
      fieldName = "ownerId";
      effectiveId = userId;
    } else if (type === "user") {
      const customer = await resolveCustomerSession(req);
      if (!customer || !customer.userPhone) {
        return res.status(401).json({ success: false, error: "unauthenticated", message: "Authentication required" });
      }
      collectionName = "user_notifications";
      fieldName = "userPhone";
      effectiveId = customer.userPhone;
    } else {
      return res.status(400).json({ success: false, error: "invalid_type", message: "type must be 'admin' or 'user'" });
    }

    const unreadSnapshot = await db
      .collection(collectionName)
      .where(fieldName, "==", effectiveId)
      .where("isRead", "==", false)
      .get();
    res.json({ success: true, unreadCount: unreadSnapshot.size });
  } catch (error) {
    console.error("Error fetching notification counts:", error);
    res.status(500).json({ success: false, message: "Failed to fetch notification counts" });
  }
});

module.exports = router;
