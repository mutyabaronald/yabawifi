"use strict";

/**
 * Phase 1B.2 — Region RBAC focused tests.
 *
 * Uses MockFirestore (mock-based, NOT a real Firestore emulator).
 * Concurrency (duplicate region code under parallel load) is NOT exercised;
 * that requires the Firebase Emulator.
 */

const assert = require("assert");
const jwt = require("jsonwebtoken");

const { MockFirestore } = require("./helpers/mock-firestore");
const { mockModule, installInterceptor, uninstallInterceptor, clearMocks } = require("./helpers/mock-modules");
const { test, describe, report, skip } = require("./helpers/test-runner");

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
const staffAuth = require("../middleware/staffAuth");

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}
function mockReq(overrides = {}) {
  return { headers: {}, params: {}, body: {}, query: {}, ...overrides };
}
function resetDb() { mockDb.docs.clear(); }
function superToken(sub = "root@yaba.com") {
  return jwt.sign({ sub, role: "superadmin" }, "dev-super-secret", { expiresIn: "1h" });
}

async function main() {
  await describe("Region CRUD", async () => {
    await test("create region", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Central", code: "CEN", createdBy: "root" });
      assert(r.regionId, "regionId generated");
      assert.strictEqual(r.code, "CEN");
      assert.strictEqual(r.status, "active");
    });

    await test("get region", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "North", code: "NOR", createdBy: "root" });
      const got = await regionService.getRegion(r.regionId);
      assert.strictEqual(got.name, "North");
    });

    await test("list regions", async () => {
      resetDb();
      await regionService.createRegion({ name: "A", code: "AAA", createdBy: "root" });
      await regionService.createRegion({ name: "B", code: "BBB", createdBy: "root" });
      const all = await regionService.listRegions();
      assert.strictEqual(all.length, 2);
    });

    await test("update region name/description", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Old", code: "OLD", createdBy: "root" });
      const updated = await regionService.updateRegion(r.regionId, { name: "New", description: "desc" }, { actorId: "root" });
      assert.strictEqual(updated.name, "New");
      assert.strictEqual(updated.description, "desc");
    });

    await test("activate/deactivate region", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "X", code: "XXX", createdBy: "root" });
      await regionService.setRegionStatus(r.regionId, "inactive", { actorId: "root" });
      let inactive = await regionService.getRegion(r.regionId);
      assert.strictEqual(inactive.status, "inactive");
      await regionService.setRegionStatus(r.regionId, "active", { actorId: "root" });
      inactive = await regionService.getRegion(r.regionId);
      assert.strictEqual(inactive.status, "active");
    });
  });

  await describe("Region validation", async () => {
    await test("duplicate region code rejected", async () => {
      resetDb();
      await regionService.createRegion({ name: "One", code: "DUP", createdBy: "root" });
      await assert.rejects(
        () => regionService.createRegion({ name: "Two", code: "dup", createdBy: "root" }),
        (e) => e.code === "duplicate"
      );
    });

    await test("invalid region code rejected", async () => {
      resetDb();
      await assert.rejects(
        () => regionService.createRegion({ name: "Bad", code: "bad code!", createdBy: "root" }),
        (e) => e.code === "invalid_input"
      );
    });

    await test("empty name rejected", async () => {
      resetDb();
      await assert.rejects(
        () => regionService.createRegion({ name: "  ", code: "OK1", createdBy: "root" }),
        (e) => e.code === "invalid_input"
      );
    });

    await test("invalid status rejected", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "S", code: "STS", createdBy: "root" });
      await assert.rejects(
        () => regionService.setRegionStatus(r.regionId, "paused", { actorId: "root" }),
        (e) => e.code === "invalid_input"
      );
    });

    await test("code is immutable on update", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "I", code: "IMM", createdBy: "root" });
      await assert.rejects(
        () => regionService.updateRegion(r.regionId, { code: "NEW" }, { actorId: "root" }),
        (e) => e.code === "immutable_code"
      );
    });

    await test("validateActiveRegion rejects inactive", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "IA", code: "IAC", createdBy: "root" });
      await regionService.setRegionStatus(r.regionId, "inactive", { actorId: "root" });
      await assert.rejects(
        () => regionService.validateActiveRegion(r.regionId),
        (e) => e.code === "inactive"
      );
    });
  });

  await describe("Audit rollback", async () => {
    async function withFailingTransaction(fn) {
      const orig = mockDb.runTransaction;
      mockDb.runTransaction = async () => { throw new Error("simulated audit write failure"); };
      try { await fn(); } finally { mockDb.runTransaction = orig; }
    }

    await test("region create aborts on audit failure", async () => {
      resetDb();
      await assert.rejects(
        () => withFailingTransaction(() => regionService.createRegion({ name: "R", code: "R1", createdBy: "root" })),
        /simulated audit write failure/
      );
      const snap = await mockDb.collection("regions").where("code", "==", "R1").limit(1).get();
      assert.strictEqual(snap.empty, true, "no region persisted");
    });

    await test("region update aborts on audit failure", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "U", code: "U1", createdBy: "root" });
      await assert.rejects(
        () => withFailingTransaction(() => regionService.updateRegion(r.regionId, { name: "U2" }, { actorId: "root" })),
        /simulated audit write failure/
      );
      const after = await regionService.getRegion(r.regionId);
      assert.strictEqual(after.name, "U");
    });

    await test("region status change aborts on audit failure", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "D", code: "D1", createdBy: "root" });
      await assert.rejects(
        () => withFailingTransaction(() => regionService.setRegionStatus(r.regionId, "inactive", { actorId: "root" })),
        /simulated audit write failure/
      );
      const after = await regionService.getRegion(r.regionId);
      assert.strictEqual(after.status, "active");
    });
  });

  await describe("Region administration authorization", async () => {
    await test("unauthenticated region admin rejected", async () => {
      const req = mockReq();
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 401);
    });

    await test("network_admin denied region administration", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Net", email: "net@yaba.com", password: "password123",
        role: "network_admin", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("net@yaba.com", "password123");
      const req = mockReq({ headers: { authorization: `Bearer ${token}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 403);
    });

    await test("superadmin JWT authorized for region admin", async () => {
      const req = mockReq({ headers: { authorization: `Bearer ${superToken()}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(called);
    });

    await test("requireNetworkAdmin allows network_admin, denies superadmin", async () => {
      const reqNet = mockReq({ staff: { role: "network_admin" } });
      let called = false;
      staffAuth.requireNetworkAdmin(reqNet, mockRes(), () => { called = true; });
      assert(called, "network_admin allowed");

      const reqSuper = mockReq({ staff: { role: "superadmin" } });
      let called2 = false;
      staffAuth.requireNetworkAdmin(reqSuper, mockRes(), () => { called2 = true; });
      assert(!called2, "superadmin not network_admin");
    });
  });

  await describe("Staff region assignment validation", async () => {
    await test("assign staff to active region succeeds", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Reg", code: "REG", createdBy: "root" });
      const s = await staffService.createStaff({
        name: "Mgr", email: "mgr@yaba.com", password: "password123",
        role: "regional_manager", regionIds: [r.regionId], createdBy: "root",
      });
      assert.deepStrictEqual(s.regionIds, [r.regionId]);
    });

    await test("nonexistent region assignment rejected", async () => {
      resetDb();
      await assert.rejects(
        () => staffService.createStaff({
          name: "X", email: "x@yaba.com", password: "password123",
          role: "regional_manager", regionIds: ["ghost"], createdBy: "root",
        }),
        (e) => e.code === "invalid_region"
      );
    });

    await test("inactive region assignment rejected", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "In", code: "INA", createdBy: "root" });
      await regionService.setRegionStatus(r.regionId, "inactive", { actorId: "root" });
      await assert.rejects(
        () => staffService.createStaff({
          name: "Y", email: "y@yaba.com", password: "password123",
          role: "regional_manager", regionIds: [r.regionId], createdBy: "root",
        }),
        (e) => e.code === "inactive_region"
      );
    });

    await test("duplicate region id in assignment rejected", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "Dup", code: "DUPR", createdBy: "root" });
      await assert.rejects(
        () => staffService.createStaff({
          name: "Z", email: "z@yaba.com", password: "password123",
          role: "regional_manager", regionIds: [r.regionId, r.regionId], createdBy: "root",
        }),
        (e) => e.code === "invalid_input"
      );
    });

    await test("update to inactive region rejected", async () => {
      resetDb();
      const r1 = await regionService.createRegion({ name: "A1", code: "A1C", createdBy: "root" });
      const r2 = await regionService.createRegion({ name: "A2", code: "A2C", createdBy: "root" });
      const s = await staffService.createStaff({
        name: "U", email: "u@yaba.com", password: "password123",
        role: "regional_manager", regionIds: [r1.regionId], createdBy: "root",
      });
      await regionService.setRegionStatus(r2.regionId, "inactive", { actorId: "root" });
      await assert.rejects(
        () => staffService.updateStaff(s.staffId, { regionIds: [r2.regionId] }, { actorId: "root" }),
        (e) => e.code === "inactive_region"
      );
    });
  });

  await describe("Existing staff behaviour intact", async () => {
    await test("staff login still works after region changes", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "L", code: "LGN", createdBy: "root" });
      await staffService.createStaff({
        name: "Live", email: "live@yaba.com", password: "password123",
        role: "regional_manager", regionIds: [r.regionId], createdBy: "root",
      });
      const res = await staffService.authenticateStaff("live@yaba.com", "password123");
      assert(res.token);
    });

    await test("requireActiveRegion rejects inactive region", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "AR", code: "ARC", createdBy: "root" });
      await regionService.setRegionStatus(r.regionId, "inactive", { actorId: "root" });
      const req = mockReq({ staff: { role: "regional_manager", regionIds: [r.regionId] }, params: { regionId: r.regionId } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireActiveRegion(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 403);
    });

    await test("requireActiveRegion allows active region in scope", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "OK", code: "OKR", createdBy: "root" });
      const req = mockReq({ staff: { role: "regional_manager", regionIds: [r.regionId] }, params: { regionId: r.regionId } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireActiveRegion(req, res, () => { called = true; });
      assert(called);
    });
  });

  await describe("Emulator-only (documented, not run)", async () => {
    skip("concurrent duplicate region code (requires Firebase Emulator)");
    skip("real Firestore transaction isolation (requires Firebase Emulator)");
    skip("security-rule enforcement (requires Firebase Emulator)");
  });

  uninstallInterceptor();
  clearMocks();
  const ok = report();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });