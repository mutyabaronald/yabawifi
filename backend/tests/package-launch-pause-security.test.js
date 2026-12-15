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

const PORT = 5994;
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

  await describe("Launch and pause security", async () => {

    await test("launch unauthenticated returns 401", async () => {
      resetDb();
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const res = await fetch(BASE + "/pkg1/launch", { method: "PUT" });
      assert.strictEqual(res.status, 401);
    });

    await test("pause unauthenticated returns 401", async () => {
      resetDb();
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const res = await fetch(BASE + "/pkg1/pause", { method: "PUT" });
      assert.strictEqual(res.status, 401);
    });

    await test("launch cross-owner returns 403", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      mockDb.collection("packages").doc("pkgB").set({ ownerId: "ownerB", name: "B's", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkgB/launch", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 403);
    });

    await test("pause cross-owner returns 403", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      mockDb.collection("packages").doc("pkgB").set({ ownerId: "ownerB", name: "B's", type: "wifi_package", price: 1000, status: "launched", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkgB/pause", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 403);
    });

    await test("launch unknown package returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/nonexistent/launch", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 404);
    });

    await test("pause unknown package returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/nonexistent/pause", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 404);
    });

    await test("client-supplied ownerId cannot override on launch", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1/launch", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ ownerId: "ownerB", status: "paused" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
      assert.strictEqual(pkgDoc.status, "launched");
    });

    await test("client-supplied ownerId cannot override on pause", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "launched", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1/pause", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ ownerId: "ownerB", status: "launched" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
      assert.strictEqual(pkgDoc.status, "paused");
    });

    await test("launch only changes status field", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", timeLimitMinutes: 60, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1/launch", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.status, "launched");
      assert.strictEqual(pkgDoc.name, "P");
      assert.strictEqual(pkgDoc.price, 1000);
      assert.strictEqual(pkgDoc.timeLimitMinutes, 60);
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
    });

    await test("pause only changes status field", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "launched", timeLimitMinutes: 60, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1/pause", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.status, "paused");
      assert.strictEqual(pkgDoc.name, "P");
      assert.strictEqual(pkgDoc.price, 1000);
      assert.strictEqual(pkgDoc.timeLimitMinutes, 60);
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
    });

    await test("repeated pause behaves consistently", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "launched", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      await fetch(BASE + "/pkg1/pause", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      const res = await fetch(BASE + "/pkg1/pause", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.status, "paused");
    });

    await test("valid owner can launch own package", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1/launch", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
    });

    await test("valid owner can pause own package", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "launched", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1/pause", { method: "PUT", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
