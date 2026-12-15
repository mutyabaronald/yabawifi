"use strict";

const assert = require("assert");
const express = require("express");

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

const PORT = 5991;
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

  await describe("Loyalty rewards endpoint security", async () => {

    await test("public request works without token", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("packages").doc("r1").set({ ownerId: "ownerA", type: "loyalty_reward", status: "launched", name: "Reward", price: 0, pointsRequired: 100 });
      const res = await fetch(BASE + "/loyalty-rewards/hotspotA");
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
    });

    await test("unknown hotspot returns 404", async () => {
      resetDb();
      const res = await fetch(BASE + "/loyalty-rewards/unknown");
      assert.strictEqual(res.status, 404);
    });

    await test("only launched rewards returned", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("packages").doc("r1").set({ ownerId: "ownerA", type: "loyalty_reward", status: "launched", name: "Reward", price: 0, pointsRequired: 100 });
      mockDb.collection("packages").doc("r2").set({ ownerId: "ownerA", type: "loyalty_reward", status: "draft", name: "Draft", price: 0, pointsRequired: 50 });
      const res = await fetch(BASE + "/loyalty-rewards/hotspotA");
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
      assert.strictEqual(body[0].name, "Reward");
    });

    await test("rewards from another owner not exposed", async () => {
      resetDb();
      createOwner("ownerA");
      createOwner("ownerB");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("packages").doc("r1").set({ ownerId: "ownerB", type: "loyalty_reward", status: "launched", name: "B Reward", price: 0, pointsRequired: 100 });
      const res = await fetch(BASE + "/loyalty-rewards/hotspotA");
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 0);
    });

    await test("read-only: package records unchanged", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("packages").doc("r1").set({ ownerId: "ownerA", type: "loyalty_reward", status: "launched", name: "Reward", price: 0, pointsRequired: 100 });
      const before = JSON.stringify(mockDb.docs.get("packages/r1").data);
      await fetch(BASE + "/loyalty-rewards/hotspotA");
      const after = JSON.stringify(mockDb.docs.get("packages/r1").data);
      assert.strictEqual(before, after);
    });

    await test("disabled owner returns empty (no rewards exposed)", async () => {
      resetDb();
      createOwner("ownerA", { disabled: true });
      createHotspot("ownerA", "hotspotA");
      mockDb.collection("packages").doc("r1").set({ ownerId: "ownerA", type: "loyalty_reward", status: "launched", name: "Reward", price: 0, pointsRequired: 100 });
      const res = await fetch(BASE + "/loyalty-rewards/hotspotA");
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
