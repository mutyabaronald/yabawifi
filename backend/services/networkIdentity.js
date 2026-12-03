"use strict";

/**
 * Phase 1B.3C-C1 — Central Network Identity.
 *
 * Single server-side constant for YabaLink's centrally owned network.
 * Never client-configurable. Never creates an owners document, owner login,
 * owner wallet or payout account.
 */

const NETWORK_OWNER_REF = "yabalink-central";

module.exports = { NETWORK_OWNER_REF };