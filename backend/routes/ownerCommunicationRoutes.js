"use strict";
function createOwnerCommunicationRoutes(db) {
  const express = require("express");
  const router = express.Router();
  const { extractBearer, hashToken } = require("../utils/authUtils");
  const { limiter } = require("../middleware/rateLimit");

  // Rate limits (per authenticated owner identity, per minute):
  //   Message creation:     30/min  (mutation, moderate risk)
  //   Settings update:      20/min  (mutation, moderate risk)
  //   Conversation read:    30/min  (mutation, moderate risk)
  //   Notification read:    30/min  (mutation, moderate risk)
  //   Message list:         60/min  (read-only, lower risk)
  //   Conversation list:    60/min  (read-only, lower risk)
  //   Conversation detail:  60/min  (read-only, lower risk)
  //   Settings get:         60/min  (read-only, lower risk)
  //   Notification list:    60/min  (read-only, lower risk)

  async function authenticateOwner(req, res, next) {
    try {
      const rawToken = extractBearer(req);
      if (!rawToken) return res.status(401).json({ success:false, error:"unauthenticated" });
      const tokenHash = hashToken(rawToken);
      const snap = await db.collection("owner_sessions").doc(tokenHash).get();
      if (!snap.exists) return res.status(401).json({ success:false, error:"invalid_session" });
      const session = snap.data();
      const now = Date.now();
      const expires = session.expiresAt ? new Date(session.expiresAt).getTime() : 0;
      if (expires < now) return res.status(401).json({ success:false, error:"expired" });
      if (session.revokedAt) return res.status(401).json({ success:false, error:"revoked" });
      const owner = await db.collection("owners").doc(session.ownerId).get();
      if (!owner.exists || owner.data().deleted || owner.data().suspended || owner.data().disabled) {
        return res.status(403).json({ success:false, error:"forbidden" });
      }
      req.owner = { ownerId: session.ownerId, sessionId: tokenHash };
      next();
    } catch (e) { return res.status(500).json({ success:false, error:"internal_error" }); }
  }

  router.get("/messages", authenticateOwner, limiter("owner-message-list", 60, 60000), async (req,res)=>{
    const snap = await db.collection("messages").where("ownerId","==",req.owner.ownerId).limit(50).get();
    res.json({success:true,messages:snap.docs.map(d=>({id:d.id,...d.data()}))});
  });
  router.get("/conversations", authenticateOwner, limiter("owner-conversation-list", 60, 60000), async (req,res)=>{
    const snap = await db.collection("conversations").where("ownerId","==",req.owner.ownerId).limit(50).get();
    res.json({success:true,conversations:snap.docs.map(d=>({id:d.id,...d.data()}))});
  });
  router.get("/conversations/:id", authenticateOwner, limiter("owner-conversation-detail", 60, 60000), async (req,res)=>{
    const snap = await db.collection("conversations").doc(req.params.id).get();
    if (!snap.exists || snap.data().ownerId !== req.owner.ownerId) return res.status(404).json({success:false,error:"not_found"});
    res.json({success:true,conversation:{id:snap.id,...snap.data()}});
  });
  router.patch("/conversations/:id/read", authenticateOwner, limiter("owner-conversation-read", 30, 60000), async (req,res)=>{
    const ref = db.collection("conversations").doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().ownerId !== req.owner.ownerId) return res.status(404).json({success:false,error:"not_found"});
    await ref.update({ lastReadAt: new Date().toISOString() });
    res.json({success:true});
  });
  router.get("/settings", authenticateOwner, limiter("owner-settings-get", 60, 60000), async (req,res)=>{
    const snap = await db.collection("owner_comm_settings").doc(req.owner.ownerId).get();
    res.json({success:true,settings:snap.exists?snap.data():{}});
  });
  router.patch("/settings", authenticateOwner, limiter("owner-settings-update", 20, 60000), async (req,res)=>{
    const allowed = ["autoReplyEnabled","autoReplyText"];
    const patch = {};
    for (const k of allowed) if (Object.prototype.hasOwnProperty.call(req.body||{},k)) patch[k]=req.body[k];
    const svc = require("../services/ownerCommunicationService").createOwnerCommunicationService(db);
    await svc.updateSettings(req.owner.ownerId, patch);
    res.json({success:true});
  });
  router.get("/notifications", authenticateOwner, limiter("owner-notification-list", 60, 60000), async (req,res)=>{
    const snap = await db.collection("notifications").where("recipientType","==","owner").where("recipientId","==",req.owner.ownerId).limit(50).get();
    res.json({success:true,notifications:snap.docs.map(d=>({id:d.id,...d.data()}))});
  });
  router.patch("/notifications/:id/read", authenticateOwner, limiter("owner-notification-read", 30, 60000), async (req,res)=>{
    const ref=db.collection("notifications").doc(req.params.id);
    const snap=await ref.get();
    if (!snap.exists || snap.data().recipientType!=="owner" || snap.data().recipientId!==req.owner.ownerId) return res.status(404).json({success:false,error:"not_found"});
    await ref.update({status:"read",readAt:new Date().toISOString()});
    res.json({success:true});
  });

  router.post("/messages", authenticateOwner, limiter("owner-message-create", 30, 60000), async (req,res)=>{
    const { conversationId, body } = req.body || {};
    if (typeof conversationId !== "string" || !conversationId.trim()) return res.status(400).json({success:false,error:"invalid_conversation"});
    if (typeof body !== "string" || !body.trim()) return res.status(400).json({success:false,error:"invalid_body"});
    const conv = await db.collection("conversations").doc(conversationId).get();
    if (!conv.exists || conv.data().ownerId !== req.owner.ownerId) return res.status(404).json({success:false,error:"not_found"});
    const now = new Date().toISOString();
    const ref = await db.collection("messages").add({ conversationId, ownerId: req.owner.ownerId, body: body.trim(), from:"owner", createdAt: now });
    await db.collection("conversations").doc(conversationId).update({ lastMessage: body.trim(), lastMessageAt: now, lastSender: "owner" });
    res.status(201).json({success:true,id:ref.id});
  });

  return router;
}

module.exports = { createOwnerCommunicationRoutes };
