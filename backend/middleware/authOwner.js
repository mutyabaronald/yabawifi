const { db } = require("../firebase");
const crypto = require("crypto");
const { extractBearer, extractSessionCookie, hashToken } = require("../utils/authUtils");

async function authenticateOwner(req, res, next) {
  try {
    const rawToken = extractSessionCookie(req) || extractBearer(req);
    if (!rawToken) {
      return res.status(401).json({
        success: false,
        error: "unauthenticated",
        message: "Authentication required"
      });
    }

    const tokenHash = hashToken(rawToken);
    const sessionDoc = await db.collection("owner_sessions").doc(tokenHash).get();

    if (!sessionDoc.exists) {
      return res.status(401).json({
        success: false,
        error: "invalid_session",
        message: "Invalid or expired session"
      });
    }

    const session = sessionDoc.data();
    const now = Date.now();
    const expires = session.expiresAt ? new Date(session.expiresAt).getTime() : 0;
    if (expires < now) {
      return res.status(401).json({
        success: false,
        error: "expired",
        message: "Session expired"
      });
    }

    if (session.revokedAt) {
      return res.status(401).json({
        success: false,
        error: "revoked",
        message: "Session revoked: " + (session.revokedReason || "unknown")
      });
    }

    const ownerDoc = await db.collection("owners").doc(session.ownerId).get();
    if (!ownerDoc.exists) {
      return res.status(401).json({
        success: false,
        error: "owner_missing",
        message: "Owner account not found"
      });
    }
    const ownerData = ownerDoc.data() || {};
    if (ownerData.deleted === true || ownerData.suspended === true || ownerData.disabled === true) {
      return res.status(403).json({
        success: false,
        error: "owner_unavailable",
        message: "Owner account unavailable"
      });
    }

    req.owner = {
      ownerId: session.ownerId,
      sessionId: tokenHash
    };

    next();
  } catch (err) {
    console.error("Owner auth error:", err);
    return res.status(500).json({
      success: false,
      error: "internal_error",
      message: "Authentication failed"
    });
  }
}

module.exports = { authenticateOwner };
