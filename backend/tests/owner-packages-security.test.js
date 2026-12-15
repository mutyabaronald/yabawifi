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

const PORT = 5999;
const BASE = `http://127.0.0.1:${PORT}/api/packages`;
let server;

function ownerToken(ownerId) { return "test-raw-token-" + ownerId; }

function createOwner(ownerId) {
  mockDb.collection("owners").doc(ownerId).set({
    ownerName: "Test Owner",
    ownerPhone: "256700000001",
    suspended: false,
    disabled: false,
    deleted: false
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
    hotspotName: "Test Hotspot",
    status: "active"
  });
}

function createPackage(ownerId, hotspotId, packageId, data = {}) {
  mockDb.collection("packages").doc(packageId).set({
    ownerId,
    name: data.name || "Test Package",
    price: data.price || 2000,
    status: data.status || "launched",
    type: "wifi_package",
    timeLimitMinutes: 60,
    dataLimitMB: 100,
    speedLimitMbps: 10,
    roamingEligible: false,
    createdAt: new Date().toISOString()
  });
  if (hotspotId) {
    mockDb.collection("owners/" + ownerId + "/hotspots/" + hotspotId + "/packages").doc(packageId).set({
      name: data.name || "Test Package",
      price: data.price || 2000,
      basePrice: data.price || 2000,
      status: data.status || "launched",
      discount: data.discount || null
    });
  }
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

  await describe("Owner package management security", async () => {

    await test("unauthenticated GET /api/packages?hotspotId= returns 401", async () => {
      resetDb();
      const res = await fetch(BASE + "?hotspotId=hotspot1");
      assert.strictEqual(res.status, 401);
    });

    await test("Owner A can read their own hotspot packages", async () => {
      resetDb();
      createOwner("ownerA");
      createHotspot("ownerA", "hotspotA");
      createPackage("ownerA", "hotspotA", "pkg1");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "?hotspotId=hotspotA", { headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
    });

    await test("Unknown hotspot returns 404 for authenticated owner", async () => {
      resetDb();
      createOwner("ownerA");
      const token = ownerToken("ownerA");
      createOwnerSession("ownerA", token);
      const res = await fetch(BASE + "?hotspotId=unknown-hotspot", { headers: { Authorization: "Bearer " + token } });
      assert.strictEqual(res.status, 404);
    });
    await test("publicOwnerId package discovery still works without auth", async () => {
      resetDb();
      createOwner("owner1");
      createPackage("owner1", "hotspot1", "pkg1");
      mockDb.collection("public_owner_ids").doc("abcdef1234567890abcdef1234567890").set({ ownerId: "owner1", createdAt: new Date().toISOString() });
      const res = await fetch(BASE + "?publicOwnerId=abcdef1234567890abcdef1234567890");
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
