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

const PORT = 5993;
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

  await describe("DELETE /:packageId security", async () => {

    await test("unauthenticated DELETE returns 401", async () => {
      resetDb();
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const res = await fetch(BASE + "/pkg1", { method: "DELETE" });
      assert.strictEqual(res.status, 401);
    });

    await test("cross-owner delete returns 403", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      mockDb.collection("packages").doc("pkgB").set({ ownerId: "ownerB", name: "B's", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkgB", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 403);
    });

    await test("unknown package returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/nonexistent", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 404);
    });

    await test("client-supplied ownerId cannot override", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ ownerId: "ownerB" }) });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1");
      assert.strictEqual(pkgDoc, undefined);
    });

    await test("valid owner deletes own package (hard delete)", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      // Add a related receipt record to verify no cascade
      mockDb.collection("receipts").doc("r1").set({ packageId: "pkg1", amount: 1000 });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
      const pkgDoc = mockDb.docs.get("packages/pkg1");
      assert.strictEqual(pkgDoc, undefined);
      // Receipt remains
      const receiptDoc = mockDb.docs.get("receipts/r1");
      assert.ok(receiptDoc, "receipt should remain");
    });

    await test("repeated deletion returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "P", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      await fetch(BASE + "/pkg1", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      const res = await fetch(BASE + "/pkg1", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 404);
    });

    await test("legacy package without hotspotId can be deleted by owner", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("packages").doc("pkg1").set({ ownerId: "ownerA", name: "Legacy", type: "wifi_package", price: 1000, status: "draft", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), roamingEligible: false });
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "/pkg1", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(mockDb.docs.get("packages/pkg1"), undefined);
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
