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

const PORT = 5997;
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

function createHotspot(ownerId, hotspotId, overrides = {}) {
  mockDb.collection("hotspots").doc(hotspotId).set({
    ownerId,
    hotspotName: "Test Hotspot",
    status: "active",
    deleted: false,
    suspended: false,
    disabled: false,
    ...overrides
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

  await describe("POST / package creation security", async () => {

    await test("unauthenticated POST / returns 401", async () => {
      resetDb();
      const res = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "h1" }) });
      assert.strictEqual(res.status, 401);
    });

    await test("missing hotspotId returns 400", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000 }) });
      assert.strictEqual(res.status, 400);
    });

    await test("unknown hotspot returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "unknown" }) });
      assert.strictEqual(res.status, 404);
    });

    await test("foreign hotspot returns 403", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      createHotspot("ownerB", "hotspotB");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "hotspotB" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("client-supplied ownerId is ignored", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "hotspotA", ownerId: "ownerB" }) });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      const pkgDoc = mockDb.docs.get("packages/" + body.packageId).data;
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
    });

    await test("valid owner creates package with session ownerId and hotspotId", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "hotspotA" }) });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      const pkgDoc = mockDb.docs.get("packages/" + body.packageId).data;
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
      assert.strictEqual(pkgDoc.hotspotId, "hotspotA");
    });
  });

  await describe("POST /save package security", async () => {

    await test("unauthenticated POST /save returns 401", async () => {
      resetDb();
      const res = await fetch(BASE + "/save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "h1" }) });
      assert.strictEqual(res.status, 401);
    });

    await test("missing hotspotId returns 400", async () => {
      resetDb();
      createOwner("ownerA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/save", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000 }) });
      assert.strictEqual(res.status, 400);
    });

    await test("foreign hotspot returns 403", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      createHotspot("ownerB", "hotspotB");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/save", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "hotspotB" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("Owner A cannot update Owner B's package", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      createHotspot("ownerA", "hotspotA");
      createHotspot("ownerB", "hotspotB");
      mockDb.collection("packages").doc("pkgB").set({ ownerId: "ownerB", name: "B's Package", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/save", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ id: "pkgB", name: "Hacked", type: "wifi_package", price: 1000, hotspotId: "hotspotA" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("existing package cannot be reassigned to another hotspot", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      createHotspot("ownerA", "hotspotB");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", hotspotId: "hotspotA", name: "Pkg", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/save", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ id: "pkg1", name: "Pkg", type: "wifi_package", price: 1000, hotspotId: "hotspotB" }) });
      assert.strictEqual(res.status, 403);
    });

    await test("valid owner creates package with session ownerId and hotspotId", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/save", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ name: "Test", type: "wifi_package", price: 1000, hotspotId: "hotspotA" }) });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      const pkgDoc = mockDb.docs.get("packages/" + body.packageId).data;
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
      assert.strictEqual(pkgDoc.hotspotId, "hotspotA");
    });

    await test("valid owner updates allowed fields", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", hotspotId: "hotspotA", name: "Old", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/save", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ id: "pkg1", name: "New", type: "wifi_package", price: 2000, hotspotId: "hotspotA" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1").data;
      assert.strictEqual(pkgDoc.name, "New");
      assert.strictEqual(pkgDoc.price, 2000);
      assert.strictEqual(pkgDoc.ownerId, "ownerA");
      assert.strictEqual(pkgDoc.hotspotId, "hotspotA");
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
