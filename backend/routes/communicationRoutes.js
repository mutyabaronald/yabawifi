"use strict";
const express = require("express");
const router = express.Router();
const { authenticateStaff } = require("../middleware/staffAuth");
const { limiter } = require("../middleware/rateLimit");
const comm = require("../services/communicationService");

// Rate limits (per authenticated staff identity, per minute):
//   SMS enqueue:        10/min  (SMS is costly and abuse-prone)
//   Broadcast create:   20/min  (broadcasts reach many users)
//   Broadcast list:     60/min  (read-only, lower risk)
//   SMS job lookup:     60/min  (read-only, lower risk)

router.post("/sms", authenticateStaff, limiter("sms-enqueue", 10, 60000), async (req, res) => {
  try {
    const { recipients, message, idempotencyKey } = req.body || {};
    const result = await comm.enqueueSms({ actor: req.staff, recipients, message, idempotencyKey });
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (err) {
    const map = { unauthenticated: 401, forbidden: 403, recipient_unavailable: 503, invalid_message: 400, invalid_recipients: 400, invalid_recipient: 400, invalid_idempotency_key: 400, conflict: 409 };
    return res.status(map[err.message] || 500).json({ success: false, error: err.message || "internal_error" });
  }
});

router.get("/sms/:jobId", authenticateStaff, limiter("sms-job-lookup", 60, 60000), async (req, res) => {
  try {
    const job = await comm.getSmsJob({ actor: req.staff, jobId: req.params.jobId });
    return res.json({ success: true, job });
  } catch (err) {
    const map = { unauthenticated: 401, forbidden: 403, not_found: 404 };
    return res.status(map[err.message] || 500).json({ success: false, error: err.message || "internal_error" });
  }
});

router.post("/broadcasts", authenticateStaff, limiter("broadcast-create", 20, 60000), async (req, res) => {
  try {
    const { title, body, scope } = req.body || {};
    const result = await comm.createBroadcast({ actor: req.staff, title, body, scope });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    const map = { unauthenticated: 401, forbidden: 403, unsupported_scope: 400, invalid_title: 400, invalid_body: 400 };
    return res.status(map[err.message] || 500).json({ success: false, error: err.message || "internal_error" });
  }
});

router.get("/broadcasts", authenticateStaff, limiter("broadcast-list", 60, 60000), async (req, res) => {
  try {
    const broadcasts = await comm.listBroadcasts({ actor: req.staff });
    return res.json({ success: true, broadcasts });
  } catch (err) {
    const map = { unauthenticated: 401, forbidden: 403 };
    return res.status(map[err.message] || 500).json({ success: false, error: err.message || "internal_error" });
  }
});

module.exports = router;