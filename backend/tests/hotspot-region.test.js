"use strict";

/**
 * Phase 1B.3B — Hotspot-to-Region assignment tests.
 *
 * Uses MockFirestore (mock-based, NOT a real Firestore emulator).
 * Concurrency is not exercised; real Firestore transaction isolation is not
 * proven here.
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
  admin: {
    firestore: () => mockDb,
    FieldValue: { serverTimestamp: () => ({ __serverTimestamp: true }) },
  },
};
mockModule(require.resolve("../firebase.js"), firebaseMock);
installInterceptor();

const regionService = require("../services/regionService");
const staffService = require("../services/staffService");
const hotspotsRouter = require("../routes/hotspots");

const PORT = 5999;
const BASE = `http://127.0.0.1:${PORT}/api/hotspots`;
let server;

function superToken(sub = "root@yaba.com") {
  return jwt.sign({ sub, role: "superadmin" }, "dev-super-secret", { expiresIn: "1h" });
}
function resetDb() { mockDb.docs.clear(); }

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use("/api/hotspots", hotspotsRouter);
  await new Promise((resolve) => { server = app.listen(PORT, resolve); });
}
function stopServer() {
  return new Promise((resolve) => server.close(resolve));
}

async function main() {
  await startServer();

  await describe("Region assignment", async () => {
    await test("valid active-region assignment succeeds", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Central", code: "CEN", createdBy: "root" });
      await mockDb.collection("hotspots").doc("hs1").set({ ownerId: "o1", hotspotName: "H1", status: "online" });
      const res = await fetch(`${BASE}/hs1/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
        body: JSON.stringify({ regionId: r.regionId }),
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
      const hs = await mockDb.collection("hotspots").doc("hs1").get();
      assert.strictEqual(hs.data().regionId, r.regionId);
      assert.strictEqual(hs.data().ownerId, "o1", "ownerId preserved");
    });

    await test("nonexistent region rejected (404)", async () => {
      resetDb();
      await mockDb.collection("hotspots").doc("hs2").set({ ownerId: "o1", status: "online" });
      const res = await fetch(`${BASE}/hs2/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
        body: JSON.stringify({ regionId: "ghost" }),
      });
      assert.strictEqual(res.status, 404);
    });

    await test("inactive region rejected (403)", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Inactive", code: "INA", createdBy: "root" });
      await regionService.setRegionStatus(r.regionId, "inactive", { actorId: "root" });
      await mockDb.collection("hotspots").doc("hs3").set({ ownerId: "o1", status: "online" });
      const res = await fetch(`${BASE}/hs3/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
        body: JSON.stringify({ regionId: r.regionId }),
      });
      assert.strictEqual(res.status, 403);
    });

    await test("blank regionId rejected (400)", async () => {
      resetDb();
      await mockDb.collection("hotspots").doc("hs4").set({ ownerId: "o1", status: "online" });
      const res = await fetch(`${BASE}/hs4/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
        body: JSON.stringify({ regionId: "   " }),
      });
      assert.strictEqual(res.status, 400);
    });

    await test("unauthenticated assignment denied (401)", async () => {
      resetDb();
      const res = await fetch(`${BASE}/hs5/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ regionId: "x" }),
      });
      assert.strictEqual(res.status, 401);
    });

    await test("customer (non-staff) token denied (401)", async () => {
      resetDb();
      const res = await fetch(`${BASE}/hs6/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer customer-token" },
        body: JSON.stringify({ regionId: "x" }),
      });
      assert.strictEqual(res.status, 401);
    });

    await test("regional manager cannot reassign regions (403)", async () => {
      resetDb();
      await staffService.createStaff({
        name: "Mgr", email: "mgr@yaba.com", password: "password123",
        role: "regional_manager", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("mgr@yaba.com", "password123");
      await mockDb.collection("hotspots").doc("hs7").set({ ownerId: "o1", status: "online" });
      const res = await fetch(`${BASE}/hs7/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ regionId: "x" }),
      });
      assert.strictEqual(res.status, 403);
    });

    await test("field technician cannot reassign regions (403)", async () => {
      resetDb();
      await staffService.createStaff({
        name: "Tech", email: "tech@yaba.com", password: "password123",
        role: "field_technician", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("tech@yaba.com", "password123");
      await mockDb.collection("hotspots").doc("hs8").set({ ownerId: "o1", status: "online" });
      const res = await fetch(`${BASE}/hs8/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ regionId: "x" }),
      });
      assert.strictEqual(res.status, 403);
    });
  });

  await describe("Same-region no-op", async () => {
    await test("same-region reassignment creates no audit record", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Same", code: "SAME", createdBy: "root" });
      await mockDb.collection("hotspots").doc("hs-same").set({ ownerId: "o1", hotspotName: "S", status: "online", regionId: r.regionId });
      const res = await fetch(`${BASE}/hs-same/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
        body: JSON.stringify({ regionId: r.regionId }),
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.noop, true);
      const audit = await mockDb.collection("audit_logs").where("targetId", "==", "hs-same").limit(1).get();
      assert.strictEqual(audit.empty, true, "no audit event for no-op");
    });

    await test("existing hotspot fields unchanged after assignment", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Keep", code: "KEEP", createdBy: "root" });
      await mockDb.collection("hotspots").doc("hs-keep").set({ ownerId: "o1", hotspotName: "Original", address: "Addr", status: "online" });
      await fetch(`${BASE}/hs-keep/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
        body: JSON.stringify({ regionId: r.regionId }),
      });
      const hs = await mockDb.collection("hotspots").doc("hs-keep").get();
      assert.strictEqual(hs.data().hotspotName, "Original");
      assert.strictEqual(hs.data().address, "Addr");
      assert.strictEqual(hs.data().ownerId, "o1");
    });
  });

  await describe("Legacy compatibility", async () => {
    await test("legacy hotspot without regionId remains readable", async () => {
      resetDb();
      await mockDb.collection("hotspots").doc("legacy1").set({ ownerId: "o1", hotspotName: "Legacy", status: "online" });
      const res = await fetch(`${BASE}/legacy1`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.hotspot.hotspotName, "Legacy");
      assert.strictEqual(body.hotspot.status, "online");
      assert.strictEqual(body.hotspot.ownerId, undefined, "ownerId not exposed publicly");
    });

    await test("legacy list endpoint works", async () => {
      resetDb();
      await mockDb.collection("hotspots").doc("legacy2").set({ ownerId: "o1", hotspotName: "L2", status: "online" });
      const res = await fetch(`${BASE}/`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert(body.hotspots.length >= 1);
    });

    await test("assignment preserves hotspot ID and ownerId", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "R", code: "RID", createdBy: "root" });
      await mockDb.collection("hotspots").doc("keep1").set({ ownerId: "owner-xyz", hotspotName: "Keep", status: "online" });
      await fetch(`${BASE}/keep1/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
        body: JSON.stringify({ regionId: r.regionId }),
      });
      const hs = await mockDb.collection("hotspots").doc("keep1").get();
      assert.strictEqual(hs.id, "keep1");
      assert.strictEqual(hs.data().ownerId, "owner-xyz");
    });
  });

  await describe("Audit", async () => {
    await test("audit record has actor and old/new region", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Aud", code: "AUD", createdBy: "root" });
      await mockDb.collection("hotspots").doc("hs9").set({ ownerId: "o1", status: "online", regionId: "old-region" });
      await fetch(`${BASE}/hs9/region`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken("admin@yaba.com")}` },
        body: JSON.stringify({ regionId: r.regionId }),
      });
      const snap = await mockDb.collection("audit_logs").where("targetId", "==", "hs9").limit(1).get();
      assert.strictEqual(snap.empty, false, "audit written");
      const entry = snap.docs[0].data();
      assert.strictEqual(entry.action, "hotspot.region.assign");
      assert.strictEqual(entry.actor, "admin@yaba.com");
      assert.strictEqual(entry.detail.oldRegionId, "old-region");
      assert.strictEqual(entry.detail.newRegionId, r.regionId);
    });

    await test("failed audit write prevents mutation", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Fail", code: "FAIL", createdBy: "root" });
      await mockDb.collection("hotspots").doc("hs10").set({ ownerId: "o1", status: "online" });
      const orig = mockDb.runTransaction;
      mockDb.runTransaction = async () => { throw new Error("simulated audit write failure"); };
      try {
        const res = await fetch(`${BASE}/hs10/region`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${superToken()}` },
          body: JSON.stringify({ regionId: r.regionId }),
        });
        assert.strictEqual(res.status, 500);
      } finally {
        mockDb.runTransaction = orig;
      }
      const hs = await mockDb.collection("hotspots").doc("hs10").get();
      assert.strictEqual(hs.data().regionId, undefined, "regionId not set without audit");
    });
  });

  await stopServer();
  uninstallInterceptor();
  clearMocks();
  const ok = report();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });