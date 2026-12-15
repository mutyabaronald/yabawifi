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

const PORT = 5992;
const BASE = `http://127.0.0.1:${PORT}/api/packages`;
let server;

function resetDb() { mockDb.docs.clear(); }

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

async function start() {
  const app = express();
  app.use(express.json());
  app.use("/api/packages", packagesRouter);
  await new Promise((r) => { server = app.listen(PORT, r); });
}

function stop() { return new Promise((r) => server.close(r)); }

async function main() {
  await start();

  await describe("Public price lookup security", async () => {

    await test("valid public request works without token", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("public_owner_ids").doc("a".repeat(32)).set({ ownerId: "ownerA", createdAt: new Date().toISOString() });
      mockDb.collection("owners/ownerA/hotspots/hotspotA/packages").doc("pkg1").set({ name: "P", basePrice: 1000, price: 1000, discount: null });
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=hotspotA&packageId=pkg1");
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.basePrice, 1000);
      assert.strictEqual(body.finalPrice, 1000);
    });

    await test("missing publicOwnerId returns 400", async () => {
      resetDb();
      const res = await fetch(BASE + "/public/price?hotspotId=h&packageId=p");
      assert.strictEqual(res.status, 400);
    });

    await test("missing hotspotId returns 400", async () => {
      resetDb();
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&packageId=p");
      assert.strictEqual(res.status, 400);
    });

    await test("missing packageId returns 400", async () => {
      resetDb();
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=h");
      assert.strictEqual(res.status, 400);
    });

    await test("malformed publicOwnerId returns 404", async () => {
      resetDb();
      const res = await fetch(BASE + "/public/price?publicOwnerId=short&hotspotId=h&packageId=p");
      assert.strictEqual(res.status, 404);
    });

    await test("unknown publicOwnerId returns 404", async () => {
      resetDb();
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "b".repeat(32) + "&hotspotId=h&packageId=p");
      assert.strictEqual(res.status, 404);
    });

    await test("unknown hotspot returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      mockDb.collection("public_owner_ids").doc("a".repeat(32)).set({ ownerId: "ownerA", createdAt: new Date().toISOString() });
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=unknown&packageId=pkg1");
      assert.strictEqual(res.status, 404);
    });

    await test("unknown package returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("public_owner_ids").doc("a".repeat(32)).set({ ownerId: "ownerA", createdAt: new Date().toISOString() });
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=hotspotA&packageId=unknown");
      assert.strictEqual(res.status, 404);
    });

    await test("suspended owner returns 404", async () => {
      resetDb();
      createOwner("ownerA", { suspended: true });
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("public_owner_ids").doc("a".repeat(32)).set({ ownerId: "ownerA", createdAt: new Date().toISOString() });
      mockDb.collection("owners/ownerA/hotspots/hotspotA/packages").doc("pkg1").set({ name: "P", basePrice: 1000, price: 1000 });
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=hotspotA&packageId=pkg1");
      assert.strictEqual(res.status, 404);
    });

    await test("foreign hotspot returns 404", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      createHotspot("ownerB", "hotspotB");
      mockDb.collection("public_owner_ids").doc("a".repeat(32)).set({ ownerId: "ownerA", createdAt: new Date().toISOString() });
      mockDb.collection("owners/ownerB/hotspots/hotspotB/packages").doc("pkg1").set({ name: "P", basePrice: 1000, price: 1000 });
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=hotspotB&packageId=pkg1");
      assert.strictEqual(res.status, 404);
    });

    await test("response only contains basePrice, finalPrice, discount", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("public_owner_ids").doc("a".repeat(32)).set({ ownerId: "ownerA", createdAt: new Date().toISOString() });
      mockDb.collection("owners/ownerA/hotspots/hotspotA/packages").doc("pkg1").set({ name: "P", basePrice: 1000, price: 1000, ownerId: "ownerA", discount: null });
      const res = await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=hotspotA&packageId=pkg1");
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      const keys = Object.keys(body).sort();
      assert.deepStrictEqual(keys, ["basePrice", "discount", "finalPrice"]);
    });

    await test("price request does not mutate package", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("public_owner_ids").doc("a".repeat(32)).set({ ownerId: "ownerA", createdAt: new Date().toISOString() });
      mockDb.collection("owners/ownerA/hotspots/hotspotA/packages").doc("pkg1").set({ name: "P", basePrice: 1000, price: 1000, discount: null });
      const before = JSON.stringify(mockDb.docs.get("owners/ownerA/hotspots/hotspotA/packages/pkg1").data);
      await fetch(BASE + "/public/price?publicOwnerId=" + "a".repeat(32) + "&hotspotId=hotspotA&packageId=pkg1");
      const after = JSON.stringify(mockDb.docs.get("owners/ownerA/hotspots/hotspotA/packages/pkg1").data);
      assert.strictEqual(before, after);
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
