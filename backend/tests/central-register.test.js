"use strict";

/**
 * Phase 1B.3C-C1 — Central registration tests.
 * MockFirestore-based (NOT a real Firestore emulator). No concurrency claims.
 */

const assert = require("assert");
const express = require("express");
const jwt = require("jsonwebtoken");

const { MockFirestore } = require("./helpers/mock-firestore");
const { mockModule, installInterceptor, uninstallInterceptor, clearMocks } = require("./helpers/mock-modules");
const { test, describe, report } = require("./helpers/test-runner");

const mockDb = new MockFirestore();
const firebaseMock = {
  _db: mockDb,
  get db() { return this._db; },
  admin: { firestore: () => mockDb, FieldValue: { serverTimestamp: () => ({ __serverTimestamp: true }) } },
};
mockModule(require.resolve("../firebase.js"), firebaseMock);
installInterceptor();

const regionService = require("../services/regionService");
const staffService = require("../services/staffService");
const { NETWORK_OWNER_REF } = require("../services/networkIdentity");
const hotspotsRouter = require("../routes/hotspots");
const superRoutes = require("../superRoutes");

const PORT = 5998;
const BASE = `http://127.0.0.1:${PORT}/api/hotspots`;
let server;

function superToken(sub = "root@yaba.com") { return jwt.sign({ sub, role: "superadmin" }, "dev-super-secret", { expiresIn: "1h" }); }
async function staffSuperToken() {
  const email = `staffsuper+${Date.now()}@yaba.com`;
  await staffService.createStaff({ name: "StaffSuper", email, password: "password123", role: "superadmin", createdBy: "root" });
  const { token } = await staffService.authenticateStaff(email, "password123");
  return token;
}
function resetDb() { mockDb.docs.clear(); }

async function start() { const app = express(); app.use(express.json()); app.use("/api/hotspots", hotspotsRouter); app.use(superRoutes); await new Promise((r) => { server = app.listen(PORT, r); }); }
function stop() { return new Promise((r) => server.close(r)); }

async function main() {
  await start();

  await describe("Central registration auth", async () => {
    await test("unauthenticated denied (401)", async () => {
      resetDb();
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      assert.strictEqual(res.status, 401);
    });
    await test("customer token denied (401)", async () => {
      resetDb();
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer customer" }, body: JSON.stringify({}) });
      assert.strictEqual(res.status, 401);
    });
    await test("network_admin denied (403)", async () => {
      resetDb();
      await staffService.createStaff({ name: "N", email: "n@yaba.com", password: "password123", role: "network_admin", createdBy: "root" });
      const { token } = await staffService.authenticateStaff("n@yaba.com", "password123");
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({}) });
      assert.strictEqual(res.status, 403);
    });
  });

  await describe("Central registration success", async () => {
    await test("superadmin register succeeds with central identity + pending", async () => {
      resetDb();
      const token = await staffSuperToken();
      const r = await regionService.createRegion({ name: "C", code: "CEN", createdBy: "root" });
      const res = await fetch(`${BASE}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: r.regionId, ownerId: "evil", approvalStatus: "approved", status: "online" }),
      });
      assert.strictEqual(res.status, 201);
      const body = await res.json();
      const hs = await mockDb.collection("hotspots").doc(body.id).get();
      assert.strictEqual(hs.data().ownerId, NETWORK_OWNER_REF);
      assert.strictEqual(hs.data().networkOwnerRef, NETWORK_OWNER_REF);
      assert.strictEqual(hs.data().approvalStatus, "pending");
      assert.strictEqual(hs.data().status, "pending");
      assert.ok(hs.data().submittedBy);
      assert(hs.data().integrationKey, "integration key generated");
    });

    await test("no owners/yabalink-central document created", async () => {
      resetDb();
      const token = await staffSuperToken();
      const r = await regionService.createRegion({ name: "C", code: "CEN", createdBy: "root" });
      await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: r.regionId }) });
      const owner = await mockDb.collection("owners").doc(NETWORK_OWNER_REF).get();
      assert.strictEqual(owner.exists, false);
    });

    await test("device must belong to central identity", async () => {
      resetDb();
      const token = await staffSuperToken();
      const r = await regionService.createRegion({ name: "C", code: "CEN", createdBy: "root" });
      await mockDb.collection("devices").doc("dev1").set({ ownerId: "other" });
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: r.regionId, deviceId: "dev1" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("nonexistent device rejected (404)", async () => {
      resetDb();
      const token = await staffSuperToken();
      const r = await regionService.createRegion({ name: "C", code: "CEN", createdBy: "root" });
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: r.regionId, deviceId: "ghost" }) });
      assert.strictEqual(res.status, 404);
    });

    await test("central device binding succeeds", async () => {
      resetDb();
      const token = await staffSuperToken();
      const r = await regionService.createRegion({ name: "C", code: "CEN", createdBy: "root" });
      await mockDb.collection("devices").doc("dev2").set({ ownerId: NETWORK_OWNER_REF });
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: r.regionId, deviceId: "dev2" }) });
      assert.strictEqual(res.status, 201);
    });
  });

  await describe("Region validation", async () => {
    await test("nonexistent region rejected (404)", async () => {
      resetDb();
      const token = await staffSuperToken();
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: "ghost" }) });
      assert.strictEqual(res.status, 404);
    });
    await test("inactive region rejected (403)", async () => {
      resetDb();
      const token = await staffSuperToken();
      const r = await regionService.createRegion({ name: "I", code: "INA", createdBy: "root" });
      await regionService.setRegionStatus(r.regionId, "inactive", { actorId: "root" });
      const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: r.regionId }) });
      assert.strictEqual(res.status, 403);
    });
  });

  await describe("Audit rollback", async () => {
    await test("audit failure rolls back registration", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "C", code: "CEN", createdBy: "root" });
      const token = await staffSuperToken();
      const orig = mockDb.runTransaction;
      mockDb.runTransaction = async () => { throw new Error("simulated audit failure"); };
      try {
        const res = await fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ hotspotName: "H", address: "A", routerType: "MikroTik", regionId: r.regionId }) });
        assert.strictEqual(res.status, 500);
      } finally { mockDb.runTransaction = orig; }
      const snap = await mockDb.collection("hotspots").where("hotspotName", "==", "H").limit(1).get();
      assert.strictEqual(snap.empty, true, "no hotspot persisted");
    });
  });

  await describe("Legacy create security", async () => {
    await test("legacy create unauthenticated denied (401)", async () => {
      resetDb();
      const res = await fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ownerId: "o1", hotspotName: "H", address: "A", routerType: "MikroTik" }) });
      assert.strictEqual(res.status, 401);
    });
    await test("legacy create with matching owner session succeeds", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("tok123").set({ ownerId: "o1", expiresAt: new Date(Date.now() + 3600000).toISOString() });
      await mockDb.collection("owners").doc("o1").set({ ownerName: "O", reviewsEnabled: false });
      const res = await fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer tok123" }, body: JSON.stringify({ ownerId: "o1", hotspotName: "H", address: "A", routerType: "MikroTik" }) });
      assert.strictEqual(res.status, 200);
    });
    await test("legacy create mismatched owner session denied (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("tok999").set({ ownerId: "o1" });
      const res = await fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer tok999" }, body: JSON.stringify({ ownerId: "o2", hotspotName: "H", address: "A", routerType: "MikroTik" }) });
      assert.strictEqual(res.status, 401);
    });
  });

  await describe("Central bypass remediation", async () => {
    await test("superadmin cannot create central via legacy create (403)", async () => {
      resetDb();
      const res = await fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` }, body: JSON.stringify({ ownerId: NETWORK_OWNER_REF, hotspotName: "H", address: "A", routerType: "MikroTik" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("owner session cannot create central via legacy create (403)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("tokC").set({ ownerId: NETWORK_OWNER_REF, expiresAt: new Date(Date.now() + 3600000).toISOString() });
      const res = await fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer tokC" }, body: JSON.stringify({ ownerId: NETWORK_OWNER_REF, hotspotName: "H", address: "A", routerType: "MikroTik" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("superadmin can still create legacy merchant hotspot (200)", async () => {
      resetDb();
      await mockDb.collection("owners").doc("m1").set({ ownerName: "M", reviewsEnabled: false });
      const res = await fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` }, body: JSON.stringify({ ownerId: "m1", hotspotName: "H", address: "A", routerType: "MikroTik" }) });
      assert.strictEqual(res.status, 200);
    });

    await test("expired owner session rejected (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("tokExp").set({ ownerId: "o1", expiresAt: new Date(Date.now() - 1000).toISOString() });
      const res = await fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer tokExp" }, body: JSON.stringify({ ownerId: "o1", hotspotName: "H", address: "A", routerType: "MikroTik" }) });
      assert.strictEqual(res.status, 401);
    });

    await test("superadmin cannot create central via super sites (403)", async () => {
      resetDb();
      const res = await fetch(`http://127.0.0.1:${PORT}/api/super/sites/${NETWORK_OWNER_REF}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` }, body: JSON.stringify({ hotspotName: "H", address: "A" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("superadmin can still create legacy site (200)", async () => {
      resetDb();
      const res = await fetch(`http://127.0.0.1:${PORT}/api/super/sites/merchant1`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` }, body: JSON.stringify({ hotspotName: "H", address: "A" }) });
      assert.strictEqual(res.status, 200);
    });
  });

  await describe("Owner session expiry fail-closed", async () => {
    async function postCreate(token, ownerId) {
      return fetch(`${BASE}/create`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ ownerId, hotspotName: "H", address: "A", routerType: "MikroTik" }) });
    }
    await test("valid unexpired session succeeds (200)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("ok").set({ ownerId: "o1", expiresAt: new Date(Date.now() + 3600000).toISOString() });
      assert.strictEqual((await postCreate("ok", "o1")).status, 200);
    });
    await test("missing expiresAt rejected (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("m").set({ ownerId: "o1" });
      assert.strictEqual((await postCreate("m", "o1")).status, 401);
    });
    await test("null expiresAt rejected (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("n").set({ ownerId: "o1", expiresAt: null });
      assert.strictEqual((await postCreate("n", "o1")).status, 401);
    });
    await test("empty expiresAt rejected (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("e").set({ ownerId: "o1", expiresAt: "" });
      assert.strictEqual((await postCreate("e", "o1")).status, 401);
    });
    await test("malformed expiresAt rejected (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("x").set({ ownerId: "o1", expiresAt: "not-a-date" });
      assert.strictEqual((await postCreate("x", "o1")).status, 401);
    });
    await test("expiry equal to now rejected (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("eq").set({ ownerId: "o1", expiresAt: new Date().toISOString() });
      assert.strictEqual((await postCreate("eq", "o1")).status, 401);
    });
    await test("other owner session rejected (401)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("other").set({ ownerId: "o1", expiresAt: new Date(Date.now() + 3600000).toISOString() });
      assert.strictEqual((await postCreate("other", "o2")).status, 401);
    });
    await test("central ownerId still rejected (403)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("c").set({ ownerId: NETWORK_OWNER_REF, expiresAt: new Date(Date.now() + 3600000).toISOString() });
      assert.strictEqual((await postCreate("c", NETWORK_OWNER_REF)).status, 403);
    });
    await test("legitimate legacy merchant creation works (200)", async () => {
      resetDb();
      await mockDb.collection("owner_sessions").doc("legit").set({ ownerId: "m1", expiresAt: new Date(Date.now() + 3600000).toISOString() });
      await mockDb.collection("owners").doc("m1").set({ ownerName: "M" });
      assert.strictEqual((await postCreate("legit", "m1")).status, 200);
    });
  });

  await stop();
  uninstallInterceptor();
  clearMocks();
  const ok = report();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });