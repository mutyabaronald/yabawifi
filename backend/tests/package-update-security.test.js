"use strict";

const assert = require("assert");
const express = require("express");
const crypto = require("crypto");

const { MockFirestore } = require("./helpers/mock-firestore");
const { mockModule, installInterceptor } = require("./helpers/mock-modules");
const { test, describe, report } = require("./helpers/test-runner");

const mockDb = new MockFirestore();
const firebaseMock = {
  _db: mockDb,
  get db() { return this._db; },
  admin: { firestore: () => mockDb, FieldValue: { serverTimestamp: () => ({ __serverTimestamp: true }) } },
};
mockModule(require.resolve("../firebase.js"), firebaseMock);
installInterceptor();

const packagesRouter = require("../routes/packages");

const PORT = 5995;
const BASE = `http://127.0.0.1:${PORT}/api/packages`;
let server;

function ownerToken(ownerId) { return "test-raw-token-" + ownerId; }

function createOwner(ownerId, overrides = {}) {
  mockDb.collection("owners").doc(ownerId).set({
    ownerName: "Test Owner",
    ownerPhone: "256700000001",
    suspended: false,
    disabled: false,
    deleted: false,
    ...overrides
  });
}

function createOwnerSession(ownerId, token) {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  mockDb.collection("owner_sessions").doc(tokenHash).set({
    ownerId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  });
}

function createHotspot(ownerId, hotspotId) {
  mockDb.collection("hotspots").doc(hotspotId).set({
    ownerId,
    hotspotName: "Test",
    status: "active",
    deleted: false,
    suspended: false,
    disabled: false
  });
}

function resetDb() { mockDb.docs.clear(); }

async function start() {
  const app = express();
  app.use(express.json());
  app.use("/api/packages", packagesRouter);
  await new Promise((r) => { server = app.listen(PORT, r); });
}

function stop() { return new Promise((r) => server.close(r)); }

async function main() {
  await start();

  await describe("PUT /:packageId security", async () => {

    await test("unauthenticated PUT returns 401", async () => {
      resetDb();
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const res = await fetch(BASE + "/pkg1", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "X" }) });
      assert.strictEqual(res.status, 401);
    });

    await test("cross-owner update returns 403", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      mockDb.collection("packages").doc("pkgB").set({ ownerId: "ownerB", name: "B's", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkgB", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Hacked" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("unknown package returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/nonexistent", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "X" }) });
      assert.strictEqual(res.status, 404);
    });

    await test("client-supplied ownerId cannot change ownership", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "X", ownerId: "ownerB" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
    });

    await test("hotspotId cannot be changed via ordinary update", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", hotspotId: "hotspotA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "X", hotspotId: "hotspotB" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.hotspotId, "hotspotA");
    });

    await test("protected fields cannot be overwritten", async () => {
      resetDb();
      createOwner("ownerA");
      const origCreatedAt = "2020-01-01T00:00:00.000Z";
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: origCreatedAt, updatedAt: new Date().toISOString(), roamingEligible: false, publicOwnerId: "abc", createdBy: "admin" });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "X", createdAt: "2099-01-01T00:00:00.000Z", publicOwnerId: "zzz", createdBy: "hacker" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.publicOwnerId, "abc");
      assert.strictEqual(pkgDoc.createdBy, "admin");
    });

    await test("valid owner updates allowed field", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "Old", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "New", price: 2000 }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.name, "New");
      assert.strictEqual(pkgDoc.price, 2000);
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
    });

    await test("legacy package without hotspotId can be updated by owner", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "Legacy", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Updated" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.name, "Updated");
      assert.strictEqual(pkgDoc.hotspotId, undefined);
    });

    await test("unrelated fields remain unchanged", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", timeLimitMinutes: 60, dataLimitMB: 100, speedLimitMbps: 10, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "NewName" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.name, "NewName");
      assert.strictEqual(pkgDoc.price, 1000);
      assert.strictEqual(pkgDoc.timeLimitMinutes, 60);
      assert.strictEqual(pkgDoc.dataLimitMB, 100);
      assert.strictEqual(pkgDoc.speedLimitMbps, 10);
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
