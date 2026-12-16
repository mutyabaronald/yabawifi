"use strict";
const express = require("express");
const router = express.Router();
const { authenticateCustomer } = require("../middleware/authCustomer");
const { resolveStaffSession } = require("../services/staffService");
const { extractBearer } = require("../utils/authUtils");
const { limiter } = require("../middleware/rateLimit");
const svc = require("../services/notificationService");

// Rate limits (per authenticated identity, per minute):
//   Notification list:   60/min  (read-only, lower risk)
//   Unread count:        60/min  (read-only, lower risk)
//   Mark read:           30/min  (mutation, moderate risk)
//   Mark all read:       10/min  (bulk mutation, higher risk)

async function auth(req, res, next) {
  const token = extractBearer(req);
  if (token) {
    const staff = await resolveStaffSession(token).catch(() => null);
    if (staff) { req.staff = staff; return next(); }
  }
  return authenticateCustomer(req, res, next);
}
function resolve(req) { return svc.recipientFor(req); }

router.get("/", auth, limiter("notification-list", 60, 60000), async (req, res) => {
  try { const r = resolve(req); if (!r) return res.status(401).json({ success:false, error:"unauthenticated" }); return res.json({ success:true, notifications: await svc.listNotifications({ recipient:r, limit:req.query.limit, cursor:req.query.cursor }) }); }
  catch (e) { return res.status(500).json({ success:false, error:"internal_error" }); }
});
router.get("/unread-count", auth, limiter("unread-count", 60, 60000), async (req, res) => {
  try { const r = resolve(req); if (!r) return res.status(401).json({ success:false, error:"unauthenticated" }); return res.json({ success:true, count: await svc.unreadCount({ recipient:r }) }); }
  catch (e) { return res.status(500).json({ success:false, error:"internal_error" }); }
});
router.patch("/:notificationId/read", auth, limiter("mark-read", 30, 60000), async (req, res) => {
  try { const r = resolve(req); if (!r) return res.status(401).json({ success:false, error:"unauthenticated" }); const ok = await svc.markRead({ recipient:r, notificationId:req.params.notificationId }); return res.json({ success:true, updated:ok }); }
  catch (e) { return res.status(500).json({ success:false, error:"internal_error" }); }
});
router.patch("/read-all", auth, limiter("mark-all-read", 10, 60000), async (req, res) => {
  try { const r = resolve(req); if (!r) return res.status(401).json({ success:false, error:"unauthenticated" }); return res.json({ success:true, updated: await svc.markAllRead({ recipient:r }) }); }
  catch (e) { return res.status(500).json({ success:false, error:"internal_error" }); }
});

module.exports = router;