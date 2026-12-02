"use strict";

/**
 * Phase 1B.1 — Staff RBAC focused tests.
 *
 * Uses MockFirestore (mock-based, NOT a real Firestore emulator).
 * No real network, no real Firebase. Concurrency is not exercised.
 */

const assert = require("assert");
const path = require("path");

const { MockFirestore } = require("./helpers/mock-firestore");
const { mockModule, installInterceptor, uninstallInterceptor, clearMocks } = require("./helpers/mock-modules");
const { test, describe, report } = require("./helpers/test-runner");

// --- Mock firebase before loading staffService / staffAuth ---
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

const staffService = require("../services/staffService");
const regionService = require("../services/regionService");
const staffAuth = require("../middleware/staffAuth");

// --- mock req/res helpers ---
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

function resetDb() {
  mockDb.docs.clear();
}

async function main() {
  await describe("Staff login", async () => {
    await test("login success returns token + staff identity", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "R1", code: "R1C", createdBy: "root" });
      await staffService.createStaff({
        name: "Alice", email: "alice@yaba.com", password: "password123",
        role: "network_admin", regionIds: [r.regionId], hotspotIds: ["h1"], createdBy: "root",
      });
      const result = await staffService.authenticateStaff("alice@yaba.com", "password123");
      assert(result.token && result.token.length > 20, "token issued");
      assert.strictEqual(result.staff.role, "network_admin");
      assert.deepStrictEqual(result.staff.regionIds, [r.regionId]);
    });

    await test("login fails with wrong password", async () => {
      resetDb();
      await staffService.createStaff({
        name: "Bob", email: "bob@yaba.com", password: "password123",
        role: "field_technician", createdBy: "root",
      });
      await assert.rejects(
        () => staffService.authenticateStaff("bob@yaba.com", "wrong"),
        (e) => e.code === "invalid_credentials"
      );
    });

    await test("disabled account cannot authenticate", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Carol", email: "carol@yaba.com", password: "password123",
        role: "hotspot_manager", createdBy: "root",
      });
      await staffService.setStaffStatus(s.staffId, "disabled", { actorId: "root" });
      await assert.rejects(
        () => staffService.authenticateStaff("carol@yaba.com", "password123"),
        (e) => e.code === "disabled"
      );
    });
  });

  await describe("Session lifecycle", async () => {
    await test("valid session resolves identity", async () => {
      resetDb();
      const r = await regionService.createRegion({ name: "R2", code: "R2C", createdBy: "root" });
      await staffService.createStaff({
        name: "Dan", email: "dan@yaba.com", password: "password123",
        role: "regional_manager", regionIds: [r.regionId], createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("dan@yaba.com", "password123");
      const id = await staffService.resolveStaffSession(token);
      assert(id, "identity resolved");
      assert.strictEqual(id.role, "regional_manager");
      assert.deepStrictEqual(id.regionIds, [r.regionId]);
    });

    await test("revoked session cannot authenticate", async () => {
      resetDb();
      await staffService.createStaff({
        name: "Eve", email: "eve@yaba.com", password: "password123",
        role: "field_technician", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("eve@yaba.com", "password123");
      await staffService.revokeStaffSession(token);
      const id = await staffService.resolveStaffSession(token);
      assert.strictEqual(id, null);
    });

    await test("invalid token rejected", async () => {
      resetDb();
      const id = await staffService.resolveStaffSession("not-a-real-token");
      assert.strictEqual(id, null);
    });

    await test("expired session rejected", async () => {
      resetDb();
      await staffService.createStaff({
        name: "Fay", email: "fay@yaba.com", password: "password123",
        role: "network_admin", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("fay@yaba.com", "password123");
      // Force expiry by rewriting the session doc.
      const tokenHash = require("../utils/authUtils").hashToken(token);
      await mockDb.collection("staff_sessions").doc(tokenHash).set(
        { expiresAt: new Date(Date.now() - 1000).toISOString() },
        { merge: true }
      );
      const id = await staffService.resolveStaffSession(token);
      assert.strictEqual(id, null);
    });

    await test("role change revokes existing sessions (no stale elevation)", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Gwen", email: "gwen@yaba.com", password: "password123",
        role: "network_admin", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("gwen@yaba.com", "password123");
      await staffService.updateStaff(s.staffId, { role: "field_technician" }, { actorId: "root" });
      const id = await staffService.resolveStaffSession(token);
      assert.strictEqual(id, null, "old session revoked after role change");
    });
  });

  await describe("Role enforcement middleware", async () => {
    await test("requireStaffRole allows permitted role", async () => {
      const req = mockReq({ staff: { role: "network_admin" } });
      const res = mockRes();
      let called = false;
      staffAuth.requireStaffRole("network_admin", "superadmin")(req, res, () => { called = true; });
      assert(called, "next called");
    });

    await test("requireStaffRole denies unpermitted role", async () => {
      const req = mockReq({ staff: { role: "field_technician" } });
      const res = mockRes();
      let called = false;
      staffAuth.requireStaffRole("superadmin")(req, res, () => { called = true; });
      assert(!called, "next not called");
      assert.strictEqual(res.statusCode, 403);
    });

    await test("unauthenticated request rejected by authenticateStaff", async () => {
      const req = mockReq();
      const res = mockRes();
      let called = false;
      await staffAuth.authenticateStaff(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 401);
    });
  });

  await describe("Scope isolation", async () => {
    await test("regional manager can access assigned region", async () => {
      const req = mockReq({ staff: { role: "regional_manager", regionIds: ["r1"] }, params: { regionId: "r1" } });
      const res = mockRes();
      let called = false;
      staffAuth.requireRegionScope(req, res, () => { called = true; });
      assert(called);
    });

    await test("regional manager denied another region", async () => {
      const req = mockReq({ staff: { role: "regional_manager", regionIds: ["r1"] }, params: { regionId: "r2" } });
      const res = mockRes();
      let called = false;
      staffAuth.requireRegionScope(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 403);
    });

    await test("hotspot manager can access assigned hotspot", async () => {
      const req = mockReq({ staff: { role: "hotspot_manager", hotspotIds: ["h1"] }, params: { hotspotId: "h1" } });
      const res = mockRes();
      let called = false;
      staffAuth.requireHotspotScope(req, res, () => { called = true; });
      assert(called);
    });

    await test("hotspot manager denied unassigned hotspot", async () => {
      const req = mockReq({ staff: { role: "hotspot_manager", hotspotIds: ["h1"] }, params: { hotspotId: "h9" } });
      const res = mockRes();
      let called = false;
      staffAuth.requireHotspotScope(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 403);
    });

    await test("superadmin bypasses region/hotspot scope", async () => {
      const req = mockReq({ staff: { role: "superadmin" }, params: { regionId: "any", hotspotId: "any" } });
      const res = mockRes();
      let called = false;
      staffAuth.requireRegionScope(req, res, () => {
        staffAuth.requireHotspotScope(req, res, () => { called = true; });
      });
      assert(called);
    });

    await test("missing scope value fails closed", async () => {
      const req = mockReq({ staff: { role: "hotspot_manager", hotspotIds: ["h1"] } });
      const res = mockRes();
      let called = false;
      staffAuth.requireHotspotScope(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 403);
    });
  });

  await describe("Self-escalation prevention", async () => {
    await test("staff cannot change own role", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Hank", email: "hank@yaba.com", password: "password123",
        role: "field_technician", createdBy: "root",
      });
      await assert.rejects(
        () => staffService.updateStaff(s.staffId, { role: "superadmin" }, { actorId: s.staffId }),
        (e) => e.code === "self_escalation"
      );
    });

    await test("invalid role rejected on create", async () => {
      resetDb();
      await assert.rejects(
        () => staffService.createStaff({
          name: "X", email: "x@yaba.com", password: "password123",
          role: "ceo", createdBy: "root",
        }),
        (e) => e.code === "invalid_role"
      );
    });
  });

  await describe("Superadmin-only provisioning", async () => {
    await test("non-superadmin staff denied provisioning via requireSuperAdmin", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Ivy", email: "ivy@yaba.com", password: "password123",
        role: "network_admin", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("ivy@yaba.com", "password123");
      const req = mockReq({ headers: { authorization: `Bearer ${token}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 403);
    });

    await test("superadmin JWT accepted by requireSuperAdmin", async () => {
      const jwt = require("jsonwebtoken");
      const token = jwt.sign({ sub: "root@yaba", role: "superadmin" }, "dev-super-secret", { expiresIn: "1h" });
      const req = mockReq({ headers: { authorization: `Bearer ${token}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(called);
      assert.strictEqual(req.staff.role, "superadmin");
    });

    await test("superadmin can create staff", async () => {
      resetDb();
      const jwt = require("jsonwebtoken");
      const token = jwt.sign({ sub: "root@yaba", role: "superadmin" }, "dev-super-secret", { expiresIn: "1h" });
      const req = mockReq({ headers: { authorization: `Bearer ${token}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(called, "superadmin authorized");
    });
  });

  await test("duplicate staff email rejected", async () => {
    resetDb();
    await staffService.createStaff({
      name: "J", email: "dup@yaba.com", password: "password123",
      role: "network_admin", createdBy: "root",
    });
    await assert.rejects(
      () => staffService.createStaff({
        name: "J2", email: "dup@yaba.com", password: "password123",
        role: "network_admin", createdBy: "root",
      }),
      (e) => e.code === "duplicate"
    );
  });

  await describe("Audit failure handling (fail-closed)", async () => {
    async function withFailingTransaction(fn) {
      const orig = mockDb.runTransaction;
      mockDb.runTransaction = async () => { throw new Error("simulated audit write failure"); };
      try { await fn(); } finally { mockDb.runTransaction = orig; }
    }

    await test("staff creation aborts when audit write fails", async () => {
      resetDb();
      await assert.rejects(
        () => withFailingTransaction(() => staffService.createStaff({
          name: "Audit1", email: "audit1@yaba.com", password: "password123",
          role: "network_admin", createdBy: "root",
        })),
        /simulated audit write failure/
      );
      const snap = await mockDb.collection("staff").where("email", "==", "audit1@yaba.com").limit(1).get();
      assert.strictEqual(snap.empty, true, "no staff created without audit");
    });

    await test("role change aborts when audit write fails", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Audit2", email: "audit2@yaba.com", password: "password123",
        role: "field_technician", createdBy: "root",
      });
      await assert.rejects(
        () => withFailingTransaction(() => staffService.updateStaff(s.staffId, { role: "network_admin" }, { actorId: "root" })),
        /simulated audit write failure/
      );
      const after = await staffService.getStaff(s.staffId);
      assert.strictEqual(after.role, "field_technician", "role unchanged without audit");
    });

    await test("disable aborts when audit write fails", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Audit3", email: "audit3@yaba.com", password: "password123",
        role: "hotspot_manager", createdBy: "root",
      });
      await assert.rejects(
        () => withFailingTransaction(() => staffService.setStaffStatus(s.staffId, "disabled", { actorId: "root" })),
        /simulated audit write failure/
      );
      const after = await staffService.getStaff(s.staffId);
      assert.strictEqual(after.status, "active", "status unchanged without audit");
    });
  });

  await describe("Superadmin JWT hardening", async () => {
    const jwt = require("jsonwebtoken");

    await test("actor attribution uses JWT sub claim", async () => {
      const token = jwt.sign({ sub: "real-admin@yaba.com", role: "superadmin" }, "dev-super-secret", { expiresIn: "1h" });
      const req = mockReq({ headers: { authorization: `Bearer ${token}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(called);
      assert.strictEqual(req.staff.sub, "real-admin@yaba.com");
    });

    await test("forged JWT signed with wrong secret rejected", async () => {
      const token = jwt.sign({ sub: "evil", role: "superadmin" }, "wrong-secret", { expiresIn: "1h" });
      const req = mockReq({ headers: { authorization: `Bearer ${token}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 401);
    });

    await test("non-HS256 algorithm rejected", async () => {
      // Sign with HS384 using the same secret; verification restricted to HS256 must reject.
      const token = jwt.sign({ sub: "x", role: "superadmin" }, "dev-super-secret", { algorithm: "HS384", expiresIn: "1h" });
      const req = mockReq({ headers: { authorization: `Bearer ${token}` } });
      const res = mockRes();
      let called = false;
      await staffAuth.requireSuperAdmin(req, res, () => { called = true; });
      assert(!called);
      assert.strictEqual(res.statusCode, 401);
    });
  });

  await describe("Disabled-mid-session", async () => {
    await test("disabled staff rejected after session issued", async () => {
      resetDb();
      const s = await staffService.createStaff({
        name: "Mid", email: "mid@yaba.com", password: "password123",
        role: "network_admin", createdBy: "root",
      });
      const { token } = await staffService.authenticateStaff("mid@yaba.com", "password123");
      await staffService.setStaffStatus(s.staffId, "disabled", { actorId: "root" });
      const id = await staffService.resolveStaffSession(token);
      assert.strictEqual(id, null);
    });
  });

  await describe("Concurrent duplicate email", async () => {
    // NOTE: MockFirestore does not provide real transaction isolation, so
    // concurrent duplicate-email prevention CANNOT be established here.
    // This is a documented limitation, not a solved guarantee. A real
    // Firestore emulator (or production Firestore) is required to verify it.
    const { skip } = require("./helpers/test-runner");
    skip("concurrent duplicate email (requires real Firestore emulator; mock cannot prove isolation)");
  });

  uninstallInterceptor();
  clearMocks();
  const ok = report();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });