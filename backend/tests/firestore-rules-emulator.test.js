"use strict";
/**
 * Phase 1D.4C — Firestore Emulator rules tests (backend-only model).
 *
 * These tests validate that firestore.rules denies ALL client access:
 *   - Unauthenticated reads/writes denied
 *   - Firebase-authenticated reads/writes denied
 *   - Reads/writes to wallets, payments, receipts, packages, hotspots,
 *     vouchers, staff, notifications, roaming and audit logs denied
 *   - Unknown collections denied
 *
 * Uses @firebase/rules-unit-testing v6 (assertFails, assertSucceeds,
 * initializeTestEnvironment, authenticatedContext, unauthenticatedContext)
 * with the Firestore client SDK.
 * Admin SDK is NOT used for negative rules tests because it bypasses rules.
 *
 * Prerequisite: Firestore Emulator must be running on 127.0.0.1:8080
 *   (set FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 before running).
 */

const fs = require("fs");
const path = require("path");

const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} = require("@firebase/rules-unit-testing");

const { test, describe, report } = require("./helpers/test-runner");

const PROJECT_ID = "yabalink-rules-test";
const RULES_PATH = path.resolve(__dirname, "../../firestore.rules");
const RULES_SOURCE = fs.readFileSync(RULES_PATH, "utf8");

const COLLECTIONS = [
  "wallets",
  "payments",
  "receipts",
  "packages",
  "hotspots",
  "vouchers",
  "staff",
  "notifications",
  "roaming_partners",
  "roaming_hotspots",
  "roaming_entitlements",
  "roaming_sessions",
  "roaming_auth_tokens",
  "roaming_enforcements",
  "roaming_settlements",
  "audit_logs",
  "owners",
  "owner_sessions",
  "users",
  "user_sessions",
  "regions",
  "branding",
  "routers",
  "settings",
  "deposit_intents",
  "withdrawal_requests",
  "voucher_quotes",
  "unknown_collection_xyz",
  "notification_devices",
];

async function main() {
  // Initialize test environment — connects to Firestore Emulator.
  // Rules are loaded from the actual firestore.rules file.
  const env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: RULES_SOURCE,
    },
  });

  await describe("Firestore rules — backend-only default deny", async () => {

    // ------------------------------------------------------------------
    // Unauthenticated access — every collection must deny reads and writes
    // ------------------------------------------------------------------
    for (const col of COLLECTIONS) {
      await test(`unauthenticated read denied on ${col}`, async () => {
        const unauth = env.unauthenticatedContext();
        const db = unauth.firestore();
        await assertFails(db.collection(col).doc("doc1").get());
        await env.clearFirestore();
      });

      await test(`unauthenticated create denied on ${col}`, async () => {
        const unauth = env.unauthenticatedContext();
        const db = unauth.firestore();
        await assertFails(db.collection(col).doc("doc1").set({ foo: "bar" }));
        await env.clearFirestore();
      });

      await test(`unauthenticated update denied on ${col}`, async () => {
        const unauth = env.unauthenticatedContext();
        const db = unauth.firestore();
        await assertFails(db.collection(col).doc("doc1").update({ foo: "bar" }));
        await env.clearFirestore();
      });

      await test(`unauthenticated delete denied on ${col}`, async () => {
        const unauth = env.unauthenticatedContext();
        const db = unauth.firestore();
        await assertFails(db.collection(col).doc("doc1").delete());
        await env.clearFirestore();
      });
    }

    // ------------------------------------------------------------------
    // Firebase-authenticated access — every collection must deny all access
    // even when the client presents a valid Firebase Auth token.
    // ------------------------------------------------------------------
    const authenticatedAuth = { uid: "user-123", token: { role: "superadmin" } };

    for (const col of COLLECTIONS) {
      await test(`authenticated read denied on ${col}`, async () => {
        const authed = env.authenticatedContext(authenticatedAuth);
        const db = authed.firestore();
        await assertFails(db.collection(col).doc("doc1").get());
        await env.clearFirestore();
      });

      await test(`authenticated create denied on ${col}`, async () => {
        const authed = env.authenticatedContext(authenticatedAuth);
        const db = authed.firestore();
        await assertFails(db.collection(col).doc("doc1").set({ foo: "bar" }));
        await env.clearFirestore();
      });

      await test(`authenticated update denied on ${col}`, async () => {
        const authed = env.authenticatedContext(authenticatedAuth);
        const db = authed.firestore();
        await assertFails(db.collection(col).doc("doc1").update({ foo: "bar" }));
        await env.clearFirestore();
      });

      await test(`authenticated delete denied on ${col}`, async () => {
        const authed = env.authenticatedContext(authenticatedAuth);
        const db = authed.firestore();
        await assertFails(db.collection(col).doc("doc1").delete());
        await env.clearFirestore();
      });
    }

    // ------------------------------------------------------------------
    // Nested subcollection access — must be denied
    // ------------------------------------------------------------------
    await test("unauthenticated nested subcollection read denied", async () => {
      const unauth = env.unauthenticatedContext();
      const db = unauth.firestore();
      await assertFails(
        db.collection("deposit_intents").doc("i1").collection("items").doc("x").get()
      );
      await env.clearFirestore();
    });

    await test("authenticated nested subcollection write denied", async () => {
      const authed = env.authenticatedContext(authenticatedAuth);
      const db = authed.firestore();
      await assertFails(
        db.collection("deposit_intents").doc("i1").collection("items").doc("x").set({})
      );
      await env.clearFirestore();
    });

    // ------------------------------------------------------------------
    // Specific financial and operational collections — explicit denial
    // ------------------------------------------------------------------
    await test("wallet balance modification denied", async () => {
      const authed = env.authenticatedContext({ uid: "owner-1", token: {} });
      const db = authed.firestore();
      await assertFails(db.collection("wallets").doc("w1").set({ balance: 999999 }));
      await env.clearFirestore();
    });

    await test("payment record modification denied", async () => {
      const authed = env.authenticatedContext({ uid: "owner-1", token: {} });
      const db = authed.firestore();
      await assertFails(db.collection("payments").doc("p1").set({ amount: 999999 }));
      await env.clearFirestore();
    });

    await test("receipt record modification denied", async () => {
      const authed = env.authenticatedContext({ uid: "owner-1", token: {} });
      const db = authed.firestore();
      await assertFails(db.collection("receipts").doc("r1").set({ amount: 999999 }));
      await env.clearFirestore();
    });

    await test("audit log modification denied", async () => {
      const authed = env.authenticatedContext({
        uid: "staff-1",
        token: { role: "superadmin" },
      });
      const db = authed.firestore();
      await assertFails(db.collection("audit_logs").doc("a1").set({ action: "tamper" }));
      await env.clearFirestore();
    });

    await test("roaming entitlement modification denied", async () => {
      const authed = env.authenticatedContext({ uid: "owner-1", token: {} });
      const db = authed.firestore();
      await assertFails(
        db.collection("roaming_entitlements").doc("e1").set({ status: "active" })
      );
      await env.clearFirestore();
    });

    await test("notification device registration denied", async () => {
      const authed = env.authenticatedContext({ uid: "user-1", token: {} });
      const db = authed.firestore();
      await assertFails(
        db.collection("notification_devices").doc("d1").set({ token: "abc" })
      );
      await env.clearFirestore();
    });
  });

  await env.cleanup();
  report();
}

main().catch((e) => { console.error(e); process.exit(1); });
