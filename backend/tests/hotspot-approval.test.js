"use strict";
const assert = require("assert");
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

const staffService = require("../services/staffService");
const regionService = require("../services/regionService");
const { NETWORK_OWNER_REF } = require("../services/networkIdentity");
const approvalService = require("../services/approvalService");
const staffAuth = require("../middleware/staffAuth");

function resetDb() { mockDb.docs.clear(); }

async function setupSuperAdmin() {
  resetDb();
  const r = await regionService.createRegion({ name: "R1", code: "R1C", createdBy: "root" });
  const s = await staffService.createStaff({
    name: "Super", email: "super@yaba.com", password: "password123",
    role: "superadmin", regionIds: [r.regionId], hotspotIds: ["*"], createdBy: "root",
  });
  const { token } = await staffService.authenticateStaff("super@yaba.com", "password123");
  const identity = await staffService.resolveStaffSession(token);
  return { region: r, staff: s, token, identity };
}

async function main() {
  await describe("Approval service identity", async () => {
    await test("consistent central identity allowed", async () => {
      assert.strictEqual(approvalService.isCentralConsistent({ ownerId: NETWORK_OWNER_REF, networkOwnerRef: NETWORK_OWNER_REF }), true);
    });
    await test("missing ownerId fails", async () => {
      assert.strictEqual(approvalService.isCentralConsistent({ networkOwnerRef: NETWORK_OWNER_REF }), false);
    });
    await test("conflicting identity fails", async () => {
      assert.strictEqual(approvalService.isCentralConsistent({ ownerId: NETWORK_OWNER_REF, networkOwnerRef: "other" }), false);
    });
  });

  await describe("Transitions", async () => {
    await test("pending->approved valid", async () => assert.strictEqual(approvalService.validateTransition("pending","approved"), true));
    await test("pending->rejected valid", async () => assert.strictEqual(approvalService.validateTransition("pending","rejected"), true));
    await test("approved->suspended valid", async () => assert.strictEqual(approvalService.validateTransition("approved","suspended"), true));
    await test("suspended->approved valid", async () => assert.strictEqual(approvalService.validateTransition("suspended","approved"), true));
    await test("suspended->rejected valid", async () => assert.strictEqual(approvalService.validateTransition("suspended","rejected"), true));
    await test("rejected->pending via resubmit", async () => assert.strictEqual(approvalService.validateTransition("rejected","pending", true), true));
    await test("rejected->pending without resubmit invalid", async () => assert.strictEqual(approvalService.validateTransition("rejected","pending", false), false));
    await test("pending->suspended invalid", async () => assert.strictEqual(approvalService.validateTransition("pending","suspended"), false));
  });

  await describe("Reasons", async () => {
    await test("empty reason rejected", async () => { assert.throws(() => approvalService.normalizeReason(""), /reason_required/); });
    await test("whitespace rejected", async () => { assert.throws(() => approvalService.normalizeReason("   "), /reason_required/); });
    await test("trimmed", async () => { assert.strictEqual(approvalService.normalizeReason("  hi  "), "hi"); });
    await test("too long rejected", async () => { assert.throws(() => approvalService.normalizeReason("a".repeat(501)), /reason_too_long/); });
  });

  await describe("Legacy classification", async () => {
    await test("valid active owner", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ suspended: false, deleted: false }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), true);
    });
    await test("central never legacy", async () => {
      const h = { ownerId: NETWORK_OWNER_REF, networkOwnerRef: NETWORK_OWNER_REF };
      const snap = { exists: true, data: () => ({ suspended: false, deleted: false }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("missing owner fails", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: false, data: () => ({}) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("deleted owner fails", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ suspended: false, deleted: true }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("suspended owner fails", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ suspended: true, deleted: false }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("missing suspended fails closed", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ deleted: false }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("missing deleted fails closed", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ suspended: false }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("null suspended fails closed", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ suspended: null, deleted: false }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("null deleted fails closed", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ suspended: false, deleted: null }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
    await test("deleted owner fails", async () => {
      const h = { ownerId: "owner1", networkOwnerRef: "owner1" };
      const snap = { exists: true, data: () => ({ suspended: false, deleted: true }) };
      assert.strictEqual(approvalService.isLegacyHotspot(h, snap), false);
    });
  });

  await describe("Self-approval via approveHotspot", async () => {
    await test("same staffId cannot approve own", async () => {
      const { identity } = await setupSuperAdmin();
      const db = mockDb;
      // create hotspot doc
      const col = db.collection("hotspots");
      const ref = col.doc("h1");
      await ref.set({
        ownerId: NETWORK_OWNER_REF, networkOwnerRef: NETWORK_OWNER_REF,
        approvalStatus: "pending", submittedBy: identity.staffId,
      });
      await assert.rejects(
        () => approvalService.approveHotspot({ hotspotId: "h1", reviewer: identity }),
        (e) => e.message === "self_approval_not_allowed"
      );
    });
    await test("different staff can approve", async () => {
      const { identity } = await setupSuperAdmin();
      // second staff
      const s2 = await staffService.createStaff({
        name: "Super2", email: "super2@yaba.com", password: "password123",
        role: "superadmin", createdBy: "root",
      });
      const { token: t2 } = await staffService.authenticateStaff("super2@yaba.com", "password123");
      const id2 = await staffService.resolveStaffSession(t2);
      const db = mockDb;
      const ref = db.collection("hotspots").doc("h2");
      await ref.set({
        ownerId: NETWORK_OWNER_REF, networkOwnerRef: NETWORK_OWNER_REF,
        approvalStatus: "pending", submittedBy: identity.staffId,
      });
      const res = await approvalService.approveHotspot({ hotspotId: "h2", reviewer: id2 });
      assert.strictEqual(res.newState, "approved");
      const snap = await db.collection("hotspots").doc("h2").get();
      assert.strictEqual(snap.data().approvalStatus, "approved");
      assert.strictEqual(snap.data().submittedBy, identity.staffId);
    });
  });

  await describe("Middleware guard", async () => {
    await test("valid staff session superadmin succeeds", async () => {
      const { token, identity } = await setupSuperAdmin();
      const req = { headers: { authorization: `Bearer ${token}` }, params: {}, body: {}, query: {} };
      const res = { statusCode: 200, body: null, status(c){this.statusCode=c;return this;}, json(p){this.body=p;return this;} };
      let nextCalled = false;
      await staffAuth.requireStaffSessionSuperAdmin(req, res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(req.staff.role, "superadmin");
    });
  });

  report();
}

main().catch((e) => { console.error(e); process.exit(1); });
