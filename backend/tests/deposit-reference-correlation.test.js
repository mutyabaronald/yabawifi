"use strict";
/**
 * Phase 1D.5W — MTN Deposit Reference Correlation Tests.
 *
 * Traces initiation through callback using the real customerWalletService and
 * the real /api/wallet/deposit/callback route, with only the HTTP provider
 * boundary mocked.
 */

const assert = require("assert");
const express = require("express");
const crypto = require("crypto");
const { test, describe, report } = require("./helpers/test-runner");
const { MockFirestore } = require("./helpers/mock-firestore");
const axios = require("axios");

const TEST_SECRET = "test_mtn_webhook_secret_32chars!!";
const CUSTOMER_A = "+256700000101";
const CUSTOMER_B = "+256700000102";
const PAYER_A = "+256700000103";

process.env.NODE_ENV = "test";
process.env.MTN_WEBHOOK_SECRET = TEST_SECRET;
process.env.MTN_ENV = "sandbox";

const mockFirestore = new MockFirestore();
require.cache[require.resolve("../firebase")] = {
  exports: { db: mockFirestore },
};

const capturedInitiations = [];
const statusOverrides = new Map();
let failInitiation = false;
let failStatusLookup = false;

function reset() {
  mockFirestore.clear();
  capturedInitiations.length = 0;
  statusOverrides.clear();
  failInitiation = false;
  failStatusLookup = false;
}

function signBody(body) {
  return crypto.createHmac("sha256", TEST_SECRET).update(JSON.stringify(body)).digest("hex");
}

async function makeRequest(app, method, path, body, headers = {}) {
  const rawBody = JSON.stringify(body || {});
  const signature = crypto.createHmac("sha256", TEST_SECRET).update(rawBody).digest("hex");
  const allHeaders = {
    "Content-Type": "application/json",
    "x-webhook-signature": signature,
    ...headers,
  };
  return new Promise((resolve, reject) => {
    const server = app.listen(0, async () => {
      const port = server.address().port;
      const opts = { method, headers: allHeaders, body: rawBody };
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, opts);
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        server.close(() => resolve({ status: res.status, json }));
      } catch (e) {
        try { server.close(); } catch (_) {}
        reject(e);
      }
    });
    server.on("error", reject);
  });
}

function mockAxios() {
  const originalPost = axios.post;
  const originalGet = axios.get;

  axios.post = async (url, data, config) => {
    if (String(url).includes("/token/")) {
      return { data: { access_token: "mock_access_token" } };
    }
    if (String(url).includes("/requesttopay")) {
      if (failInitiation) throw new Error("provider timeout");
      capturedInitiations.push({
        url,
        data,
        headers: config && config.headers,
      });
      return { data: { status: "PENDING", amount: data.amount, currency: data.currency } };
    }
    return { data: {} };
  };

  axios.get = async (url) => {
    if (String(url).includes("/requesttopay/")) {
      if (failStatusLookup) throw new Error("provider status lookup failed");
      const ref = String(url).split("/").pop();
      if (statusOverrides.has(ref)) {
        return { data: statusOverrides.get(ref) };
      }
      return { data: { status: "SUCCESSFUL", amount: "10000", currency: "UGX" } };
    }
    return { data: {} };
  };

  return () => {
    axios.post = originalPost;
    axios.get = originalGet;
  };
}

function clearRouteCache() {
  delete require.cache[require.resolve("../routes/customerWallet.js")];
  delete require.cache[require.resolve("../routes/mtn.js")];
  delete require.cache[require.resolve("../middleware/rateLimit.js")];
  delete require.cache[require.resolve("../middleware/authCustomer.js")];
}

function createCallbackApp() {
  clearRouteCache();
  // eslint-disable-next-line global-require
  const customerWalletRoutes = require("../routes/customerWallet.js");
  const app = express();
  app.use(express.json());
  app.use("/api/wallet", customerWalletRoutes);
  return app;
}

function createInitiateApp(customerPhone = CUSTOMER_B) {
  clearRouteCache();
  // eslint-disable-next-line global-require
  const authCustomer = require("../middleware/authCustomer.js");
  authCustomer.authenticateCustomer = async (req, res, next) => {
    req.customer = { userPhone: customerPhone, firebaseUid: "test-uid", authMethod: "phone", sessionId: "test" };
    next();
  };
  authCustomer.requirePhone = (req, res, next) => next();
  // eslint-disable-next-line global-require
  const customerWalletRoutes = require("../routes/customerWallet.js");
  const app = express();
  app.use(express.json());
  app.use("/api/wallet", customerWalletRoutes);
  return app;
}

async function initiateViaRoute(customerPhone = CUSTOMER_B, amount = 10000, payer = CUSTOMER_B) {
  const app = createInitiateApp(customerPhone);
  const res = await makeRequest(app, "POST", "/api/wallet/deposit/initiate", {
    amount,
    provider: "mtn",
    mobileMoneyNumber: payer,
  });
  assert.strictEqual(res.status, 200, `initiate failed: ${JSON.stringify(res.json)}`);
  return res.json;
}

async function callback(app, headers, body) {
  return makeRequest(app, "POST", "/api/wallet/deposit/callback", body, headers);
}

async function createLegacyDeposit(depositId, referenceId, customerPhone, amount) {
  const walletId = customerPhone;
  const walletSnap = await mockFirestore.doc(`customer_wallets/${walletId}`).get();
  if (!walletSnap.exists) {
    await mockFirestore.doc(`customer_wallets/${walletId}`).set({
      customerPhone,
      balance: 0,
      reservedBalance: 0,
      currency: "UGX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      version: 1,
    });
  }

  await mockFirestore.doc(`deposit_intents/${depositId}`).set({
    depositId,
    referenceId,
    customerPhone,
    walletId,
    amount,
    currency: "UGX",
    provider: "mtn",
    mobileMoneyNumber: customerPhone,
    status: "initiated",
    metadata: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    providerReference: null,
    providerResponse: null,
    reservationRequired: true,
  });

  await mockFirestore.doc(`unresolved_deposit_reservations/${customerPhone}`).set({
    customerPhone,
    depositId,
    referenceId,
    status: "unresolved",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  await mockFirestore.doc(`wallet_transactions/txn-${depositId}`).set({
    transactionId: `txn-${depositId}`,
    walletId,
    type: "deposit",
    amount,
    currency: "UGX",
    status: "pending",
    referenceId,
    description: "Deposit via MTN",
    metadata: { depositId },
    createdAt: new Date().toISOString(),
    completedAt: null,
  });

  return { depositId, referenceId, walletId };
}

async function main() {
  const restoreAxios = mockAxios();

  await describe("Phase 1D.5W — MTN deposit reference correlation", async () => {
    await test("initiation persists provider correlation and sends it to MTN", async () => {
      reset();
      const app = createInitiateApp(CUSTOMER_B);

      const res = await makeRequest(app, "POST", "/api/wallet/deposit/initiate", {
        amount: 10000,
        provider: "mtn",
        mobileMoneyNumber: CUSTOMER_B,
      });
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));

      const body = capturedInitiations[0].data;
      const headers = capturedInitiations[0].headers;
      const depositId = res.json.depositId;
      const referenceId = res.json.referenceId;

      assert.strictEqual(headers["X-Reference-Id"], depositId);
      assert.strictEqual(body.externalId, referenceId);
      assert.notStrictEqual(body.externalId, `DEP-${referenceId}`, "externalId must not be double-prefixed");

      const deposit = (await mockFirestore.doc(`deposit_intents/${depositId}`).get()).data();
      assert.strictEqual(deposit.providerReference, depositId);
      assert.strictEqual(deposit.externalId, referenceId);
      assert.strictEqual(deposit.referenceId, referenceId);
      assert.strictEqual(deposit.customerPhone, CUSTOMER_B);

      assert.strictEqual(res.json.providerReference, depositId);
      assert.strictEqual(res.json.externalId, referenceId);
    });

    await test("callback with provider-echoed X-Reference-Id resolves and credits exactly once", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);

      const app = createCallbackApp();
      const first = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(first.status, 200, JSON.stringify(first.json));
      assert.strictEqual(first.json.success, true);
      assert.strictEqual(first.json.alreadyProcessed, undefined);

      const wallet = (await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data();
      assert.strictEqual(wallet.balance, 10000);

      const deposit = (await mockFirestore.doc(`deposit_intents/${initiated.depositId}`).get()).data();
      assert.strictEqual(deposit.status, "successful");
      assert.strictEqual(deposit.providerReference, initiated.depositId);
      assert.strictEqual(
        (await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get()).exists,
        false,
        "reservation released"
      );

      const duplicate = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(duplicate.status, 200);
      assert.strictEqual(duplicate.json.alreadyProcessed, true);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 10000);
    });

    await test("callback using externalId header and consistent body depositId resolves the same deposit", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": initiated.externalId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.strictEqual(res.json.success, true);

      const wallet = (await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data();
      assert.strictEqual(wallet.balance, 10000);

      const deposit = (await mockFirestore.doc(`deposit_intents/${initiated.depositId}`).get()).data();
      assert.strictEqual(deposit.status, "successful");
      assert.strictEqual(deposit.providerReference, initiated.depositId, "stored provider correlation unchanged");
    });

    await test("callback with externalId only resolves the deposit without body depositId", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);

      const app = createCallbackApp();
      const res = await callback(app, { "x-reference-id": initiated.externalId }, {});
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.strictEqual(res.json.success, true);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 10000);
    });

    await test("conflicting header and body deposit references are rejected without credit", async () => {
      reset();
      const depositA = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      const depositB = await initiateViaRoute(CUSTOMER_A, 20000, CUSTOMER_A);

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": depositA.depositId },
        { depositId: depositB.depositId }
      );
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.json.success, false);

      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_A}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${depositA.depositId}`).get()).data().status, "initiated");
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${depositB.depositId}`).get()).data().status, "initiated");
    });

    await test("conflicting external and deposit references for different deposits are rejected", async () => {
      reset();
      const depositA = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      const depositB = await initiateViaRoute(CUSTOMER_A, 20000, CUSTOMER_A);

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": depositA.depositId },
        { externalId: depositB.externalId }
      );
      assert.strictEqual(res.status, 409);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_A}`).get()).data().balance, 0);
    });

    await test("reference belonging to another deposit cannot confirm the current deposit", async () => {
      reset();
      const depositA = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      const depositB = await initiateViaRoute(CUSTOMER_A, 20000, CUSTOMER_A);
      statusOverrides.set(depositB.depositId, { status: "SUCCESSFUL", amount: "20000", currency: "UGX" });

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": depositB.depositId },
        { depositId: depositB.depositId }
      );
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));

      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_A}`).get()).data().balance, 20000);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${depositB.depositId}`).get()).data().status, "successful");
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${depositA.depositId}`).get()).data().status, "initiated");
    });

    await test("unknown reference returns controlled 404", async () => {
      reset();
      const app = createCallbackApp();
      const res = await callback(app, { "x-reference-id": "does-not-exist" }, {});
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.json.success, false);
      assert.strictEqual(res.json.message, "Deposit intent not found");
    });

    await test("ambiguous reference matching multiple deposits is rejected with 409", async () => {
      reset();
      await mockFirestore.doc("deposit_intents/dep-ambiguous-a").set({
        depositId: "dep-ambiguous-a",
        referenceId: "DEP-SHARED",
        externalId: "DEP-SHARED",
        customerPhone: CUSTOMER_A,
        walletId: CUSTOMER_A,
        amount: 1000,
        currency: "UGX",
        provider: "mtn",
        status: "initiated",
        providerReference: null,
        reservationRequired: false,
      });
      await mockFirestore.doc("deposit_intents/dep-ambiguous-b").set({
        depositId: "dep-ambiguous-b",
        referenceId: "DEP-SHARED",
        externalId: "DEP-SHARED",
        customerPhone: CUSTOMER_B,
        walletId: CUSTOMER_B,
        amount: 2000,
        currency: "UGX",
        provider: "mtn",
        status: "initiated",
        providerReference: null,
        reservationRequired: false,
      });

      const app = createCallbackApp();
      const res = await callback(app, { "x-reference-id": "DEP-SHARED" }, {});
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.json.success, false);
      assert.strictEqual(res.json.message, "Conflicting callback references");
    });

    await test("failed callback does not credit and preserves terminal state", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      statusOverrides.set(initiated.depositId, { status: "FAILED", amount: "10000", currency: "UGX" });

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.strictEqual(res.json.status, "failed");
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${initiated.depositId}`).get()).data().status, "failed");
      assert.strictEqual(
        (await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get()).exists,
        false,
        "reservation released on failure"
      );

      statusOverrides.set(initiated.depositId, { status: "SUCCESSFUL", amount: "10000", currency: "UGX" });
      const late = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(late.status, 500, "late success after failure must be rejected");
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${initiated.depositId}`).get()).data().status, "failed");
    });

    await test("pending callback retains reservation and can later settle once", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      statusOverrides.set(initiated.depositId, { status: "PENDING", amount: "10000", currency: "UGX" });

      const app = createCallbackApp();
      const pending = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(pending.status, 200, JSON.stringify(pending.json));
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get()).exists, true);

      statusOverrides.set(initiated.depositId, { status: "SUCCESSFUL", amount: "10000", currency: "UGX" });
      const success = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(success.status, 200, JSON.stringify(success.json));
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 10000);
      assert.strictEqual((await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get()).exists, false);
    });

    await test("amount mismatch returns 400 and retains reservation", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      statusOverrides.set(initiated.depositId, { status: "SUCCESSFUL", amount: "9999", currency: "UGX" });

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.json.message, "Amount mismatch");
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get()).exists, true);
    });

    await test("currency mismatch returns 400 and retains reservation", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      statusOverrides.set(initiated.depositId, { status: "SUCCESSFUL", amount: "10000", currency: "EUR" });

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.json.message, "Currency mismatch");
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get()).exists, true);
    });

    await test("callback cannot redirect credit using a supplied payer or customer phone", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, PAYER_A);

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId, customerPhone: PAYER_A, mobileMoneyNumber: PAYER_A }
      );
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 10000);
      const payerSnap = await mockFirestore.doc(`customer_wallets/${PAYER_A}`).get();
      assert.strictEqual(payerSnap.exists ? payerSnap.data().balance : 0, 0);
    });

    await test("missing reservation prevents credit and leaves deposit initiated", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).delete();

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(res.status, 500);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${initiated.depositId}`).get()).data().status, "initiated");
    });

    await test("provider timeout on initiation does not create a second collection", async () => {
      reset();
      failInitiation = true;
      const app = createInitiateApp();

      const first = await makeRequest(app, "POST", "/api/wallet/deposit/initiate", {
        amount: 10000,
        provider: "mtn",
        mobileMoneyNumber: CUSTOMER_B,
      });
      assert.strictEqual(first.status, 500);
      assert.strictEqual(capturedInitiations.length, 0, "no collection request was recorded before failure");

      const depositSnap = await mockFirestore.collection("deposit_intents").get();
      assert.strictEqual(depositSnap.size, 1, "one deposit intent exists after provider timeout");

      const reservationSnap = await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get();
      assert.strictEqual(reservationSnap.exists, true, "reservation blocks a second collection");

      failInitiation = false;
      const second = await makeRequest(app, "POST", "/api/wallet/deposit/initiate", {
        amount: 10000,
        provider: "mtn",
        mobileMoneyNumber: CUSTOMER_B,
      });
      assert.strictEqual(second.status, 409);
      assert.strictEqual(capturedInitiations.length, 0, "no second collection request");
      assert.strictEqual((await mockFirestore.collection("deposit_intents").get()).size, 1);
    });

    await test("provider verification failure returns 502 and retains reservation", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      failStatusLookup = true;

      const app = createCallbackApp();
      const res = await callback(
        app,
        { "x-reference-id": initiated.depositId },
        { depositId: initiated.depositId }
      );
      assert.strictEqual(res.status, 502);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`deposit_intents/${initiated.depositId}`).get()).data().status, "initiated");
      assert.strictEqual((await mockFirestore.doc(`unresolved_deposit_reservations/${CUSTOMER_B}`).get()).exists, true);
    });

    await test("legacy DEP-only deposit resolves via referenceId and verifies by depositId", async () => {
      reset();
      const legacy = await createLegacyDeposit("legacy-deposit-123", "DEP-LEGACY-REF", "256700000200", 10000);
      statusOverrides.set(legacy.depositId, { status: "SUCCESSFUL", amount: "10000", currency: "UGX" });

      const app = createCallbackApp();
      const res = await callback(app, { "x-reference-id": legacy.referenceId }, { referenceId: legacy.referenceId });
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.strictEqual(res.json.success, true);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/256700000200`).get()).data().balance, 10000);

      const deposit = (await mockFirestore.doc(`deposit_intents/${legacy.depositId}`).get()).data();
      assert.strictEqual(deposit.status, "successful");
      assert.strictEqual(deposit.providerReference, legacy.depositId, "legacy provider correlation stored on confirmation");
    });

    await test("missing reference fields return 400", async () => {
      reset();
      const app = createCallbackApp();
      const res = await callback(app, {}, {});
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.json.success, false);
    });

    await test("body-only callback resolves and credits", async () => {
      reset();
      const initiated = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);

      const app = createCallbackApp();
      const res = await callback(app, {}, { depositId: initiated.depositId });
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.strictEqual(res.json.success, true);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 10000);
    });

    await test("conflicting body deposit and reference fields are rejected", async () => {
      reset();
      const depositA = await initiateViaRoute(CUSTOMER_B, 10000, CUSTOMER_B);
      const depositB = await initiateViaRoute(CUSTOMER_A, 20000, CUSTOMER_A);

      const app = createCallbackApp();
      const res = await callback(app, {}, { depositId: depositA.depositId, referenceId: depositB.referenceId });
      assert.strictEqual(res.status, 409);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_B}`).get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc(`customer_wallets/${CUSTOMER_A}`).get()).data().balance, 0);
    });
  await test("wallet updates target the exact legacy wallet document when it exists", async () => {
      reset();
      const { createWalletTransaction, reverseWalletTransaction, updateWalletBalance } = require("../services/customerWalletService.js");

      await mockFirestore.doc("customer_wallets/+256700000300").set({
        customerPhone: "+256700000300",
        balance: 100,
        reservedBalance: 0,
        currency: "UGX",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 1,
      });
      await mockFirestore.doc("customer_wallets/256700000300").set({
        customerPhone: "256700000300",
        balance: 50000,
        reservedBalance: 0,
        currency: "UGX",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 1,
      });

      const depositTxn = await createWalletTransaction({
        walletId: "256700000300",
        type: "deposit",
        amount: 50000,
        status: "completed",
        referenceId: "DEP-EXACT-1",
      });

      const reversed = await reverseWalletTransaction(depositTxn.transactionId, "test");
      assert.strictEqual(reversed.reversed, true);
      assert.strictEqual((await mockFirestore.doc("customer_wallets/256700000300").get()).data().balance, 0);
      assert.strictEqual((await mockFirestore.doc("customer_wallets/+256700000300").get()).data().balance, 100);

      const afterReverse = (await mockFirestore.doc("customer_wallets/256700000300").get()).data();
      await updateWalletBalance("256700000300", 2500, 0, afterReverse.version);
      assert.strictEqual((await mockFirestore.doc("customer_wallets/256700000300").get()).data().balance, 2500);
      assert.strictEqual((await mockFirestore.doc("customer_wallets/+256700000300").get()).data().balance, 100);
    });
  });

  restoreAxios();
  process.exitCode = report() ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});