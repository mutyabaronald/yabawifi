"use strict";

const { db } = require("../firebase");
const { NETWORK_OWNER_REF } = require("./networkIdentity");

const HOTSPOTS_COLLECTION = "hotspots";
const OWNERS_COLLECTION = "owners";
const AUDIT_COLLECTION = "audit_logs";
const MAX_REASON_LENGTH = 500;

const TRANSITIONS = {
  pending: new Set(["approved", "rejected"]),
  approved: new Set(["suspended"]),
  suspended: new Set(["approved", "rejected"]),
  rejected: new Set([]), // resubmission handled separately
};

function normalizeReason(reason) {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== "string") throw new Error("invalid_reason");
  const trimmed = reason.trim();
  if (trimmed.length === 0) throw new Error("reason_required");
  if (trimmed.length > MAX_REASON_LENGTH) throw new Error("reason_too_long");
  return trimmed;
}

function isCentralConsistent(hotspot) {
  if (!hotspot || typeof hotspot !== "object") return false;
  if (hotspot.ownerId !== NETWORK_OWNER_REF) return false;
  if (hotspot.networkOwnerRef !== NETWORK_OWNER_REF) return false;
  return true;
}

function isLegacyHotspot(hotspot, ownerDoc) {
  if (!hotspot || typeof hotspot !== "object") return false;
  if (hotspot.ownerId === NETWORK_OWNER_REF) return false;
  if (hotspot.networkOwnerRef === NETWORK_OWNER_REF) return false;
  // conflicting identity: networkOwnerRef present and not matching ownerId
  if (hotspot.networkOwnerRef !== undefined && hotspot.networkOwnerRef !== null && hotspot.networkOwnerRef !== hotspot.ownerId) {
    return false;
  }
  if (!hotspot.ownerId || typeof hotspot.ownerId !== "string") return false;
  if (!ownerDoc || !ownerDoc.exists) return false;
  const data = ownerDoc.data() || {};
  if (data.suspended !== false) return false;
  if (data.deleted !== false) return false;
  return true;
}

function validateTransition(from, to, viaResubmit = false) {
  if (from === "rejected" && to === "pending" && viaResubmit) return true;
  const allowed = TRANSITIONS[from];
  if (!allowed) return false;
  return allowed.has(to);
}

async function approveHotspot({ hotspotId, reviewer, reason }) {
  return transitionHotspot({ hotspotId, reviewer, newState: "approved", reason: null, viaResubmit: false });
}

async function rejectHotspot({ hotspotId, reviewer, reason }) {
  const r = normalizeReason(reason);
  if (!r) throw new Error("reason_required");
  return transitionHotspot({ hotspotId, reviewer, newState: "rejected", reason: r, viaResubmit: false });
}

async function suspendHotspot({ hotspotId, reviewer, reason }) {
  const r = normalizeReason(reason);
  if (!r) throw new Error("reason_required");
  return transitionHotspot({ hotspotId, reviewer, newState: "suspended", reason: r, viaResubmit: false });
}

async function reactivateHotspot({ hotspotId, reviewer }) {
  return transitionHotspot({ hotspotId, reviewer, newState: "approved", reason: null, viaResubmit: false });
}

async function resubmitHotspot({ hotspotId, reviewer }) {
  return transitionHotspot({ hotspotId, reviewer, newState: "pending", reason: null, viaResubmit: true });
}

async function transitionHotspot({ hotspotId, reviewer, newState, reason, viaResubmit }) {
  if (!reviewer || !reviewer.staffId) throw new Error("reviewer_required");
  if (reviewer.role !== "superadmin") throw new Error("forbidden");
  const firestore = db;
  const result = await firestore.runTransaction(async (transaction) => {
    const hotspotRef = firestore.collection(HOTSPOTS_COLLECTION).doc(hotspotId);
    const hotspotSnap = await transaction.get(hotspotRef);
    if (!hotspotSnap.exists) throw new Error("not_found");
    const hotspot = hotspotSnap.data() || {};
    if (!isCentralConsistent(hotspot)) throw new Error("not_central");

    const current = hotspot.approvalStatus;
    if (!validateTransition(current, newState, viaResubmit)) throw new Error("invalid_transition");

    const submittedBy = hotspot.submittedBy;
    if (!submittedBy || typeof submittedBy !== "string") throw new Error("missing_submitter");
    if (submittedBy === reviewer.staffId) throw new Error("self_approval_not_allowed");

    // owner doc read if needed for classification not required for central
    const now = new Date().toISOString();
    const auditId = require("crypto").randomUUID();
    const auditRef = firestore.collection(AUDIT_COLLECTION).doc(auditId);

    const updates = {
      approvalStatus: newState,
      updatedAt: now,
      reviewedBy: reviewer.staffId,
      reviewedAt: now,
    };
    if (reason !== null && reason !== undefined) updates.reviewReason = reason;

    transaction.update(hotspotRef, updates);
    transaction.set(auditRef, {
      action: `hotspot.${newState}`,
      actor: reviewer.staffId,
      actorRole: reviewer.role,
      targetId: hotspotId,
      previousState: current,
      newState,
      reason: reason || null,
      createdAt: now,
    });
    return { success: true, previousState: current, newState };
  });
  return result;
}

module.exports = {
  approveHotspot,
  rejectHotspot,
  suspendHotspot,
  reactivateHotspot,
  resubmitHotspot,
  isLegacyHotspot,
  validateTransition,
  isCentralConsistent,
  normalizeReason,
  MAX_REASON_LENGTH,
};
