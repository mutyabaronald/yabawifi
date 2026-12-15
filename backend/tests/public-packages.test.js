"use strict";

/**
 * Public package discovery tests — MockFirestore-based.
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

const packagesRouter = require("../routes/packages");
const { authenticateOwner } = require("../middleware/authOwner");

const PORT = 5999;
const BASE = `http://127.0.0.1:${PORT}/api/packages`;
let server;

function ownerToken(ownerId) { return "test-raw-token-" + ownerId; }

function createOwnerSession(ownerId, token) {
  const crypto = require("crypto");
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

async function setupOwner(ownerId, overrides = {}) {
  mockDb.collection("owners").doc(ownerId).set({
    ownerName: "Test Owner",
    ownerPhone: "256700000001",
    suspended: false,
    disabled: false,
    deleted: false,
    ...overrides
  });
  mockDb.collection("public_owner_ids").doc("abcdef1234567890abcdef1234567890").set({
    ownerId,
    createdAt: new Date().toISOString()
  });
  return ownerId;
}

async function setupPackages(ownerId, pkgs) {
  for (const pkg of pkgs) {
    mockDb.collection("packages").doc(pkg.id).set({
      ownerId,
      name: pkg.name,
      price: pkg.price,
      status: pkg.status || "launched",
      type: "wifi_package",
      timeLimitMinutes: pkg.timeLimitMinutes || 60,
      dataLimitMB: pkg.dataLimitMB || 100,
      speedLimitMbps: pkg.speedLimitMbps || 10,
      roamingEligible: pkg.roamingEligible || false,
      createdAt: new Date().toISOString()
    });
  }
}

async function main() {
  await start();

  await describe("Public package discovery — /api/packages?publicOwnerId=", async () => {

    await test("valid publicOwnerId returns launched packages with allowlisted fields", async () => {
      resetDb();
      const ownerId = await setupOwner("owner1");
      await setupPackages(ownerId, [
        { id: "pkg1", name: "Daily", price: 2000, status: "launched" },
        { id: "pkg2", name: "Weekly", price: 10000, status: "launched" }
      ]);

      const res = await fetch(`${BASE}?publicOwnerId=abcdef1234567890abcdef1234567890&status=launched`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 2);
      body.forEach(pkg => {
        assert.ok(pkg.hasOwnProperty("id"));
        assert.ok(pkg.hasOwnProperty("name"));
        assert.ok(pkg.hasOwnProperty("packageName"));
        assert.ok(pkg.hasOwnProperty("price"));
        assert.ok(pkg.hasOwnProperty("timeLimitMinutes"));
        assert.ok(pkg.hasOwnProperty("dataLimitMB"));
        assert.ok(pkg.hasOwnProperty("speedLimitMbps"));
        assert.ok(pkg.hasOwnProperty("type"));
        assert.ok(pkg.hasOwnProperty("status"));
        assert.ok(pkg.hasOwnProperty("roamingEligible"));
        assert.ok(!pkg.hasOwnProperty("ownerId"));
        assert.ok(!pkg.hasOwnProperty("createdAt"));
      });
    });

    await test("draft packages are excluded", async () => {
      resetDb();
      const ownerId = await setupOwner("owner2");
      await setupPackages(ownerId, [
        { id: "pkg1", name: "Launched", price: 2000, status: "launched" },
        { id: "pkg2", name: "Draft", price: 5000, status: "draft" }
      ]);

      const res = await fetch(`${BASE}?publicOwnerId=abcdef1234567890abcdef1234567890`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
      assert.strictEqual(body[0].name, "Launched");
    });

    await test("unlaunched packages are excluded", async () => {
      resetDb();
      const ownerId = await setupOwner("owner3");
      await setupPackages(ownerId, [
        { id: "pkg1", name: "Launched", price: 2000, status: "launched" },
        { id: "pkg2", name: "Paused", price: 5000, status: "paused" }
      ]);

      const res = await fetch(`${BASE}?publicOwnerId=abcdef1234567890abcdef1234567890`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
      assert.strictEqual(body[0].name, "Launched");
    });

    await test("unknown publicOwnerId returns safe 404", async () => {
      const res = await fetch(`${BASE}?publicOwnerId=unknown123456789012345678901234`);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.strictEqual(body.error, "Package not found");
    });

    await test("malformed publicOwnerId returns safe 404", async () => {
      const res = await fetch(`${BASE}?publicOwnerId=invalid`);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.strictEqual(body.error, "Package not found");
    });

    await test("suspended owner returns safe 404", async () => {
      resetDb();
      const ownerId = await setupOwner("owner4", { suspended: true });
      await setupPackages(ownerId, [{ id: "pkg1", name: "Test", price: 2000, status: "launched" }]);

      const res = await fetch(`${BASE}?publicOwnerId=abcdef1234567890abcdef1234567890`);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.strictEqual(body.error, "Package not found");
    });

    await test("disabled owner returns safe 404", async () => {
      resetDb();
      const ownerId = await setupOwner("owner5", { disabled: true });
      await setupPackages(ownerId, [{ id: "pkg1", name: "Test", price: 2000, status: "launched" }]);

      const res = await fetch(`${BASE}?publicOwnerId=abcdef1234567890abcdef1234567890`);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.strictEqual(body.error, "Package not found");
    });

    await test("deleted owner returns safe 404", async () => {
      resetDb();
      const ownerId = await setupOwner("owner6", { deleted: true });
      await setupPackages(ownerId, [{ id: "pkg1", name: "Test", price: 2000, status: "launched" }]);

      const res = await fetch(`${BASE}?publicOwnerId=abcdef1234567890abcdef1234567890`);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.strictEqual(body.error, "Package not found");
    });

    await test("missing publicOwnerId without ownerId returns 400", async () => {
      const res = await fetch(`${BASE}`);
      assert.strictEqual(res.status, 400);
      const body = await res.json();
      assert.strictEqual(body.error, "Owner ID or publicOwnerId or hotspotId is required");
    });

    await test("response does not expose internal owner identifiers", async () => {
      resetDb();
      const ownerId = await setupOwner("owner7");
      await setupPackages(ownerId, [{ id: "pkg1", name: "Test", price: 2000, status: "launched" }]);

      const res = await fetch(`${BASE}?publicOwnerId=abcdef1234567890abcdef1234567890`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.ok(!body[0].hasOwnProperty("ownerId"));
      assert.ok(!body[0].hasOwnProperty("createdAt"));
      assert.ok(!body[0].hasOwnProperty("updatedAt"));
    });

    await test("legacy ownerId without auth returns 401", async () => {
      const res = await fetch(`${BASE}?ownerId=owner1`);
      assert.strictEqual(res.status, 401);
      const body = await res.json();
      assert.strictEqual(body.error, "unauthenticated");
    });

    await test("legacy ownerId with valid owner token succeeds", async () => {
      resetDb();
      const ownerId = await setupOwner("owner8");
      await setupPackages(ownerId, [{ id: "pkg1", name: "Test", price: 2000, status: "launched" }]);

      const token = ownerToken(ownerId);
      createOwnerSession(ownerId, token);
      const res = await fetch(`${BASE}?ownerId=${ownerId}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
    });
  });

  await stop();
  report();
}

main().catch(e => { console.error(e); process.exit(1); });
