"use strict";
/**
 * Phase 1D.3P — Legacy notification route security tests.
 *
 * Tests that backend/routes/notifications.js and backend/routes/ownerNotifications.js
 * require authentication and enforce recipient isolation.
 *
 * Uses MockFirestore (mock-based, NOT a real Firestore emulator).
 * No real network, no real Firebase. Concurrency is not exercised.
 */

const assert = require("assert");
const express = require("express");
const crypto = require("crypto");
const { MockFirestore } = require("./helpers/mock-firestore");
const { mockModule, installInterceptor } = require("./helpers/mock-modules");
const { test, describe, report } = require("./helpers/test-runner");

// --- Mock firebase before loading route modules ---
const mockDb = new MockFirestore();

// Patch MockFirestore.getDoc so MockDocumentSnapshot.ref.update works
// (MockFirestore creates snapshots with a plain-object ref lacking update).
const origGetDoc = mockDb.getDoc.bind(mockDb);
mockDb.getDoc = async function (path) {
  const snap = await origGetDoc(path);
  if (snap.exists && snap.ref && typeof snap.ref.update !== "function") {
    snap.ref.update = async (data) => {
      await mockDb.updateDoc(path, data);
      return { writeTime: new Date().toISOString() };
    };
  }
  return snap;
};

const firebaseMock = {
  _db: mockDb,
  get db() { return this._db; },
  admin: {
    firestore: () => mockDb,
    FieldValue: { serverTimestamp: () => ({ __serverTimestamp: true }) },
  },
};
mockModule(require.resolve("../firebase.js"), firebaseMock);
installInterceptor();

// --- Helpers ---
function hashToken(token) { return crypto.createHash("sha256").update(token).digest("hex"); }

function resetDb() { mockDb.docs.clear(); }

async function makeOwner(ownerId, phone) {
  await mockDb.collection("owners").doc(ownerId).set({
    ownerName: "Test Owner", ownerPhone: phone, businessName: "Biz",
    suspended: false, disabled: false, deleted: false,
  });
  const rawToken = "owner-token-" + ownerId + "-" + Date.now();
  const tokenHash = hashToken(rawToken);
  await mockDb.collection("owner_sessions").doc(tokenHash).set({
    ownerId, phone,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  return { ownerId, token: rawToken };
}

async function makeSuperAdmin(staffId) {
  await mockDb.collection("staff").doc(staffId).set({
    staffId, name: "Super Admin", email: "sa@yaba.com", passwordHash: "x",
    role: "superadmin", status: "active", regionIds: ["*"], hotspotIds: ["*"],
    createdAt: new Date().toISOString(),
  });
  const rawToken = "staff-token-" + staffId + "-" + Date.now();
  const tokenHash = hashToken(rawToken);
  await mockDb.collection("staff_sessions").doc(tokenHash).set({
    staffId, role: "superadmin", regionIds: ["*"], hotspotIds: ["*"],
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  return { staffId, token: rawToken };
}

async function makeNetworkAdmin(staffId) {
  await mockDb.collection("staff").doc(staffId).set({
    staffId, name: "Net Admin", email: "na@yaba.com", passwordHash: "x",
    role: "network_admin", status: "active", regionIds: ["*"], hotspotIds: ["*"],
    createdAt: new Date().toISOString(),
  });
  const rawToken = "staff-token-" + staffId + "-" + Date.now();
  const tokenHash = hashToken(rawToken);
  await mockDb.collection("staff_sessions").doc(tokenHash).set({
    staffId, role: "network_admin", regionIds: ["*"], hotspotIds: ["*"],
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  return { staffId, token: rawToken };
}

async function makeCustomer(userPhone) {
  const rawToken = "customer-token-" + userPhone + "-" + Date.now();
  const tokenHash = hashToken(rawToken);
  const expires = new Date(Date.now() + 86400000);
  await mockDb.collection("user_sessions").doc(tokenHash).set({
    userPhone,
    createdAt: { toMillis: () => Date.now() },
    expiresAt: { toMillis: () => expires.getTime() },
  });
  return { userPhone, token: rawToken };
}

// ============================================================
// notifications.js — mounted at /api/notifications
// ============================================================
const notificationsRoutes = require("../routes/notifications");
const PORT1 = 5998;
let server1;
async function start1() {
  const app = express();
  app.use(express.json());
  app.use("/api/notifications", notificationsRoutes);
  await new Promise((r) => { server1 = app.listen(PORT1, r); });
}
function stop1() { return new Promise((r) => server1.close(r)); }
const BASE1 = `http://127.0.0.1:${PORT1}/api/notifications`;

async function main() {
  await start1();

  await describe("notifications.js — admin endpoints (superadmin staff)", async () => {
    await test("unauthenticated GET /admin/:ownerId returns 401", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/admin/ownerA`);
      assert.strictEqual(res.status, 401);
    });
    await test("non-superadmin staff GET /admin/:ownerId returns 403", async () => {
      resetDb();
      const na = await makeNetworkAdmin("na1");
      const res = await fetch(`${BASE1}/admin/ownerA`, {
        headers: { Authorization: "Bearer " + na.token },
      });
      assert.strictEqual(res.status, 403);
    });
    await test("superadmin GET /admin/:ownerId returns 200", async () => {
      resetDb();
      const sa = await makeSuperAdmin("sa1");
      await mockDb.collection("admin_notifications").doc("n1").set({
        ownerId: "ownerA", title: "T", body: "B", isRead: false, createdAt: new Date().toISOString(),
      });
      const res = await fetch(`${BASE1}/admin/ownerA`, {
        headers: { Authorization: "Bearer " + sa.token },
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.notifications.length, 1);
    });
    await test("superadmin cannot be bypassed by URL ownerId (still needs auth)", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/admin/ownerB`);
      assert.strictEqual(res.status, 401);
    });
    await test("PUT /admin/:notificationId/read unauthenticated returns 401", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/admin/n1/read`, { method: "PUT" });
      assert.strictEqual(res.status, 401);
    });
    await test("PUT /admin/:notificationId/read non-superadmin returns 403", async () => {
      resetDb();
      const na = await makeNetworkAdmin("na2");
      await mockDb.collection("admin_notifications").doc("n1").set({
        ownerId: "ownerA", title: "T", body: "B", isRead: false,
      });
      const res = await fetch(`${BASE1}/admin/n1/read`, {
        method: "PUT", headers: { Authorization: "Bearer " + na.token },
      });
      assert.strictEqual(res.status, 403);
    });
    await test("PUT /admin/:notificationId/read superadmin returns 200", async () => {
      resetDb();
      const sa = await makeSuperAdmin("sa2");
      await mockDb.collection("admin_notifications").doc("n1").set({
        ownerId: "ownerA", title: "T", body: "B", isRead: false,
      });
      const res = await fetch(`${BASE1}/admin/n1/read`, {
        method: "PUT", headers: { Authorization: "Bearer " + sa.token },
      });
      assert.strictEqual(res.status, 200);
    });
    await test("DELETE /admin/:notificationId unauthenticated returns 401", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/admin/n1`, { method: "DELETE" });
      assert.strictEqual(res.status, 401);
    });
    await test("DELETE /admin/:notificationId non-superadmin returns 403", async () => {
      resetDb();
      const na = await makeNetworkAdmin("na3");
      await mockDb.collection("admin_notifications").doc("n1").set({
        ownerId: "ownerA", title: "T", body: "B", isRead: false,
      });
      const res = await fetch(`${BASE1}/admin/n1`, {
        method: "DELETE", headers: { Authorization: "Bearer " + na.token },
      });
      assert.strictEqual(res.status, 403);
    });
  });

  await describe("notifications.js — user endpoints (customer auth)", async () => {
    await test("unauthenticated GET /user/:userPhone returns 401", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/user/+256700000001`);
      assert.strictEqual(res.status, 401);
    });
    await test("authenticated customer GET /user/:userPhone returns own notifications", async () => {
      resetDb();
      const c = await makeCustomer("+256700000001");
      await mockDb.collection("user_notifications").doc("un1").set({
        userPhone: "+256700000001", title: "T", body: "B", isRead: false, createdAt: new Date().toISOString(),
      });
      await mockDb.collection("user_notifications").doc("un2").set({
        userPhone: "+256700000002", title: "Other", body: "B", isRead: false, createdAt: new Date().toISOString(),
      });
      // URL param says ownerB but session is ownerA — session identity wins
      const res = await fetch(`${BASE1}/user/+256700000002`, {
        headers: { Authorization: "Bearer " + c.token },
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.notifications.length, 1);
      assert.strictEqual(body.notifications[0].userPhone, "+256700000001");
    });
    await test("PUT /user/:notificationId/read enforces ownership", async () => {
      resetDb();
      const c = await makeCustomer("+256700000001");
      await mockDb.collection("user_notifications").doc("un1").set({
        userPhone: "+256700000001", title: "T", body: "B", isRead: false,
      });
      await mockDb.collection("user_notifications").doc("un2").set({
        userPhone: "+256700000002", title: "Other", body: "B", isRead: false,
      });
      // Try to read customer B's notification with customer A's token
      const res = await fetch(`${BASE1}/user/un2/read`, {
        method: "PUT", headers: { Authorization: "Bearer " + c.token },
      });
      assert.strictEqual(res.status, 403);
    });
    await test("PUT /user/:notificationId/read own notification returns 200", async () => {
      resetDb();
      const c = await makeCustomer("+256700000001");
      await mockDb.collection("user_notifications").doc("un1").set({
        userPhone: "+256700000001", title: "T", body: "B", isRead: false,
      });
      const res = await fetch(`${BASE1}/user/un1/read`, {
        method: "PUT", headers: { Authorization: "Bearer " + c.token },
      });
      assert.strictEqual(res.status, 200);
    });
    await test("DELETE /user/:notificationId enforces ownership", async () => {
      resetDb();
      const c = await makeCustomer("+256700000001");
      await mockDb.collection("user_notifications").doc("un1").set({
        userPhone: "+256700000002", title: "Other", body: "B", isRead: false,
      });
      const res = await fetch(`${BASE1}/user/un1`, {
        method: "DELETE", headers: { Authorization: "Bearer " + c.token },
      });
      assert.strictEqual(res.status, 403);
    });
  });

  await describe("notifications.js — counts endpoint", async () => {
    await test("GET /counts/:userId type=admin unauthenticated returns 401", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/counts/ownerA?type=admin`);
      assert.strictEqual(res.status, 401);
    });
    await test("GET /counts/:userId type=admin non-superadmin returns 401", async () => {
      resetDb();
      const na = await makeNetworkAdmin("na4");
      const res = await fetch(`${BASE1}/counts/ownerA?type=admin`, {
        headers: { Authorization: "Bearer " + na.token },
      });
      assert.strictEqual(res.status, 401);
    });
    await test("GET /counts/:userId type=admin superadmin returns 200", async () => {
      resetDb();
      const sa = await makeSuperAdmin("sa3");
      await mockDb.collection("admin_notifications").doc("n1").set({
        ownerId: "ownerA", title: "T", body: "B", isRead: false,
      });
      const res = await fetch(`${BASE1}/counts/ownerA?type=admin`, {
        headers: { Authorization: "Bearer " + sa.token },
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.unreadCount, 1);
    });
    await test("GET /counts/:userId type=user unauthenticated returns 401", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/counts/+256700000001?type=user`);
      assert.strictEqual(res.status, 401);
    });
    await test("GET /counts/:userId type=user authenticated returns own count", async () => {
      resetDb();
      const c = await makeCustomer("+256700000001");
      await mockDb.collection("user_notifications").doc("un1").set({
        userPhone: "+256700000001", title: "T", body: "B", isRead: false,
      });
      await mockDb.collection("user_notifications").doc("un2").set({
        userPhone: "+256700000002", title: "Other", body: "B", isRead: false,
      });
      // URL says +256700000002 but session is +256700000001 — session identity wins
      const res = await fetch(`${BASE1}/counts/+256700000002?type=user`, {
        headers: { Authorization: "Bearer " + c.token },
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.unreadCount, 1);
    });
    await test("GET /counts/:userId missing type returns 400", async () => {
      resetDb();
      const res = await fetch(`${BASE1}/counts/ownerA`);
      assert.strictEqual(res.status, 400);
    });
  });

  await stop1();

  // ============================================================
  // ownerNotifications.js — mounted at /api/owner
  // ============================================================
  const ownerRoutes = require("../routes/ownerNotifications");
  const PORT2 = 5999;
  let server2;
  async function start2() {
    const app = express();
    app.use(express.json());
    app.use("/api/owner", ownerRoutes);
    await new Promise((r) => { server2 = app.listen(PORT2, r); });
  }
  function stop2() { return new Promise((r) => server2.close(r)); }
  const BASE2 = `http://127.0.0.1:${PORT2}/api/owner`;

  await start2();

  await describe("ownerNotifications.js — owner notifications", async () => {
    await test("unauthenticated GET /notifications returns 401", async () => {
      resetDb();
      const res = await fetch(`${BASE2}/notifications?ownerId=ownerA`);
      assert.strictEqual(res.status, 401);
    });
    await test("authenticated owner GET /notifications returns own data", async () => {
      resetDb();
      const o = await makeOwner("ownerA", "+256700000001");
      await mockDb.collection("owners").doc("ownerA").set({ balance: 5000 }, { merge: true });
      await mockDb.collection("vouchers").doc("v1").set({
        ownerId: "ownerA", code: "VOUCHER1", status: "active",
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      });
      const res = await fetch(`${BASE2}/notifications?ownerId=ownerB`, {
        headers: { Authorization: "Bearer " + o.token },
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.notifications));
      // Session ownerId (ownerA) used, not query param (ownerB)
      const lowBalance = body.notifications.find((n) => n.type === "low_balance");
      assert.ok(lowBalance);
      assert.strictEqual(lowBalance.message.includes("5000"), true);
    });
    await test("owner isolation via session ownerId", async () => {
      resetDb();
      const a = await makeOwner("ownerA", "+256700000001");
      const b = await makeOwner("ownerB", "+256700000002");
      await mockDb.collection("owners").doc("ownerA").set({ balance: 5000 }, { merge: true });
      await mockDb.collection("owners").doc("ownerB").set({ balance: 100 }, { merge: true });
      // Owner A's session, but query asks for ownerB — session identity wins (ownerA's data)
      const res = await fetch(`${BASE2}/notifications?ownerId=ownerB`, {
        headers: { Authorization: "Bearer " + a.token },
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      const lowBalance = body.notifications.find((n) => n.type === "low_balance");
      assert.ok(lowBalance);
      assert.strictEqual(lowBalance.message.includes("5000"), true); // ownerA's balance
      assert.strictEqual(lowBalance.message.includes("100"), false); // NOT ownerB's balance
    });
  });

  await stop2();
  report();
}

main().catch((e) => { console.error(e); process.exit(1); });
