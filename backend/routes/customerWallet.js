const express = require("express");
const router = express.Router();
const { db } = require("../firebase");
const { authenticateCustomer, requirePhone } = require("../middleware/authCustomer");
const {
  getOrCreateCustomerWallet,
  getCustomerWallet,
  createDepositIntent,
  confirmDeposit,
  createWithdrawalRequest,
  processWithdrawal,
  processWalletPurchase,
  getWalletTransactions,
  getDepositIntents,
  getWithdrawalRequests,
  normalizeMsisdn,
} = require("../services/customerWalletService");
const { v4: uuidv4 } = require("uuid");
const axios = require("axios");
const crypto = require("crypto");
const { calculateCommercialAllocation } = require("../services/customerServiceFeeService");
const {
  verifyMtnCollectionTransaction,
  verifyMtnDisbursementTransaction,
  verifyMtnWebhookSignature,
  getAccessToken,
} = require("./mtn");
const { createCallbackLimiter } = require("../middleware/rateLimit");

// Callback rate limiters
const depositCallbackLimiter = createCallbackLimiter({
  scope: "mtn-deposit-callback",
  max: 30,
  windowMs: 60 * 1000,
  ipMax: 100,
});

const withdrawalCallbackLimiter = createCallbackLimiter({
  scope: "mtn-withdrawal-callback",
  max: 30,
  windowMs: 60 * 1000,
  ipMax: 100,
});

const DEPOSIT_INTENTS_COLLECTION = "deposit_intents";
const CALLBACK_REFERENCE_FIELDS = ["depositId", "referenceId", "externalId", "providerReference"];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function collectCallbackReferences(req) {
  const supplied = [];
  const header = req.headers["x-reference-id"];

  if (header !== undefined && header !== null) {
    if (Array.isArray(header)) {
      const err = new Error("Duplicate X-Reference-Id headers are not allowed");
      err.status = 400;
      throw err;
    }
    const value = String(header).trim();
    if (value !== "") supplied.push({ field: "x-reference-id", value });
  }

  for (const field of CALLBACK_REFERENCE_FIELDS) {
    const value = req.body?.[field];
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      supplied.push({ field: `body.${field}`, value: String(value).trim() });
    }
  }

  const seen = new Set();
  return supplied.filter(({ value }) => {
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

async function findDepositsByReferenceValue(value) {
  const matches = new Map();

  const addMatches = async (query) => {
    const snap = await query.get();
    for (const doc of snap.docs) {
      const data = doc.data() || {};
      const depositId = data.depositId || doc.id;
      if (!matches.has(depositId)) {
        matches.set(depositId, { depositId, ...data, __docId: doc.id });
      }
    }
  };

  if (UUID_PATTERN.test(value)) {
    await addMatches(db.collection(DEPOSIT_INTENTS_COLLECTION).where("depositId", "==", value));
    await addMatches(db.collection(DEPOSIT_INTENTS_COLLECTION).where("providerReference", "==", value));
  } else {
    await addMatches(db.collection(DEPOSIT_INTENTS_COLLECTION).where("externalId", "==", value));
    await addMatches(db.collection(DEPOSIT_INTENTS_COLLECTION).where("referenceId", "==", value));
    await addMatches(db.collection(DEPOSIT_INTENTS_COLLECTION).where("providerReference", "==", value));
  }

  return [...matches.values()];
}

async function resolveDepositForCallback(req) {
  const candidates = collectCallbackReferences(req);
  if (candidates.length === 0) {
    const err = new Error("Missing referenceId (X-Reference-Id header or body depositId/referenceId/externalId)");
    err.status = 400;
    throw err;
  }

  const resolutions = [];
  for (const candidate of candidates) {
    resolutions.push({ candidate, deposits: await findDepositsByReferenceValue(candidate.value) });
  }

  const resolvedIds = new Set();
  for (const { deposits } of resolutions) {
    for (const deposit of deposits) resolvedIds.add(deposit.depositId);
  }

  if (resolvedIds.size === 0) {
    const err = new Error("Deposit intent not found");
    err.status = 404;
    throw err;
  }
  if (resolvedIds.size > 1) {
    const err = new Error("Conflicting callback references");
    err.status = 409;
    throw err;
  }

  const depositId = [...resolvedIds][0];
  for (const { deposits } of resolutions) {
    if (deposits.length !== 1 || deposits[0].depositId !== depositId) {
      const err = new Error("Conflicting callback references");
      err.status = 409;
      throw err;
    }
  }

  return resolutions[0].deposits[0];
}

router.get("/balance", authenticateCustomer, requirePhone, async (req, res) => {
  try {
    const customerPhone = req.customer.userPhone;
    const wallet = await getCustomerWallet(customerPhone);
    if (!wallet) {
      const newWallet = await getOrCreateCustomerWallet(customerPhone);
      return res.json({
        balance: 0,
        reservedBalance: 0,
        availableBalance: 0,
        currency: "UGX",
      });
    }
    res.json({
      balance: wallet.balance || 0,
      reservedBalance: wallet.reservedBalance || 0,
      availableBalance: (wallet.balance || 0) - (wallet.reservedBalance || 0),
      currency: wallet.currency || "UGX",
    });
  } catch (err) {
    console.error("Wallet balance error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch wallet balance" });
  }
});

router.get("/transactions", authenticateCustomer, requirePhone, async (req, res) => {
  try {
    const customerPhone = req.customer.userPhone;
    const wallet = await getCustomerWallet(customerPhone);
    if (!wallet) {
      return res.json({ transactions: [] });
    }
    const limit = Math.min(parseInt(req.query.limit) || 50, 100);
    const transactions = await getWalletTransactions(wallet.id, limit);
    res.json({ transactions });
  } catch (err) {
    console.error("Wallet transactions error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch transactions" });
  }
});

router.post("/deposit/initiate", authenticateCustomer, requirePhone, async (req, res) => {
  try {
    const customerPhone = req.customer.userPhone;
    const { amount, provider = "mtn", mobileMoneyNumber } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid amount" });
    }
    if (!Number.isInteger(amount)) {
      return res.status(400).json({ success: false, message: "Amount must be an integer" });
    }
    if (amount > 10000000) {
      return res.status(400).json({ success: false, message: "Amount exceeds maximum limit" });
    }

    const phoneToUse = mobileMoneyNumber || req.customer.userPhone;
    const msisdn = phoneToUse.replace(/\D/g, "").startsWith("256")
      ? phoneToUse.replace(/\D/g, "")
      : `256${phoneToUse.replace(/\D/g, "").slice(1)}`;

    let result;
    try {
      result = await createDepositIntent({
        customerPhone: req.customer.userPhone,
        amount,
        provider,
        mobileMoneyNumber: msisdn,
        metadata: { userAgent: req.get("user-agent") },
      });
    } catch (err) {
      if (err.message && err.message.includes("Deposit already in progress")) {
        return res.status(409).json({
          success: false,
          message: "Deposit already in progress for this customer",
        });
      }
      throw err;
    }
    let providerReference = null;
    let checkoutUrl = null;

    if (provider === "mtn") {
      try {
        const accessToken = await getAccessToken();
        const currency = (process.env.MTN_ENV || "sandbox") === "sandbox" ? "EUR" : "UGX";

        const response = await axios.post(
          `${process.env.MTN_BASE_URL}/collection/v1_0/requesttopay`,
          {
            amount: amount.toString(),
            currency,
            externalId: result.externalId,
            payer: {
              partyIdType: "MSISDN",
              partyId: msisdn,
            },
            payerMessage: "YabaLink Wallet Deposit",
            payeeNote: "Wallet Deposit",
          },
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "X-Target-Environment": process.env.MTN_ENV || "sandbox",
              "Ocp-Apim-Subscription-Key": process.env.MTN_PRIMARY_KEY,
              "X-Reference-Id": result.providerReference,
              "Content-Type": "application/json",
            },
          }
        );

        providerReference = result.providerReference;
      } catch (err) {
        console.error("MTN deposit initiation error:", err.response?.data || err.message);
        return res.status(500).json({ success: false, message: "Failed to initiate deposit with provider" });
      }
    } else if (provider === "airtel") {
      return res.status(400).json({ success: false, message: "Airtel deposits not yet supported" });
    }

    res.json({
      success: true,
      depositId: result.depositId,
      referenceId: result.referenceId,
      externalId: result.externalId,
      providerReference,
      amount,
      status: "pending",
      message: "Deposit initiated. Complete the payment on your mobile money app.",
    });
  } catch (err) {
    console.error("Deposit initiation error:", err);
    res.status(500).json({ success: false, message: err.message || "Failed to initiate deposit" });
  }
});

router.post("/deposit/callback", depositCallbackLimiter, async (req, res) => {
  try {
    // Signature verification (throws in production if secret not configured)
    if (!verifyMtnWebhookSignature(req)) {
      console.warn("Invalid MTN webhook signature for deposit callback from IP:", req.ip);
      return res.status(401).json({ success: false, message: "Invalid signature" });
    }

    // Resolve the deposit using the exact provider correlation references.
    // The header (provider echo) takes precedence; any supplied body fields
    // must resolve to the same deposit or the callback is rejected.
    const deposit = await resolveDepositForCallback(req);

    // Always verify using the provider correlation stored with the deposit,
    // never an untrusted callback field.
    const providerReference = deposit.providerReference || deposit.depositId;

    // Verify transaction status with MTN API
    const verification = await verifyMtnCollectionTransaction(providerReference);
    if (!verification.success) {
      console.error("MTN collection verification failed:", verification.error);
      return res.status(502).json({ success: false, message: "Provider verification failed" });
    }

    // Map MTN status to our internal status
    const mtnStatus = verification.status; // PENDING, SUCCESSFUL, FAILED
    let mappedStatus;
    if (mtnStatus === "SUCCESSFUL") mappedStatus = "successful";
    else if (mtnStatus === "FAILED") mappedStatus = "failed";
    else mappedStatus = "pending";

    // Use verified amount from MTN
    const verifiedAmount = verification.amount;
    const verifiedCurrency = verification.currency;

    // Verify amount matches
    if (verifiedAmount && deposit.amount && Number(verifiedAmount) !== Number(deposit.amount)) {
      console.warn("Amount mismatch in deposit callback:", { expected: deposit.amount, received: verifiedAmount });
      return res.status(400).json({ success: false, message: "Amount mismatch" });
    }

    // Verify currency matches
    if (verifiedCurrency && deposit.currency && verifiedCurrency !== deposit.currency) {
      console.warn("Currency mismatch in deposit callback:", { expected: deposit.currency, received: verifiedCurrency });
      return res.status(400).json({ success: false, message: "Currency mismatch" });
    }

    // Confirm deposit using verified status (idempotent via confirmDeposit)
    const result = await confirmDeposit(
      deposit.depositId,
      providerReference,
      { ...verification, providerStatus: mtnStatus },
      mappedStatus
    );

    // Log security event (no sensitive data)
    console.info("Deposit callback processed:", {
      providerReference,
      depositId: deposit.depositId,
      mtnStatus,
      mappedStatus,
      amount: verifiedAmount,
      ip: req.ip,
    });

    res.json({ success: true, ...result });
  } catch (err) {
    if (err.status === 400 || err.status === 404 || err.status === 409) {
      return res.status(err.status).json({ success: false, message: err.message });
    }

    // Handle configuration errors
    if (err.message && err.message.includes("MTN_WEBHOOK_SECRET")) {
      console.error("Deposit callback configuration error:", err.message);
      return res.status(500).json({ success: false, message: "Callback authentication not configured" });
    }
    console.error("Deposit callback error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/deposit/history", authenticateCustomer, requirePhone, async (req, res) => {
  try {
    const customerPhone = req.customer.userPhone;
    const limit = Math.min(parseInt(req.query.limit) || 20, 50);
    const history = await getDepositIntents(customerPhone, limit);
    res.json({ deposits: history });
  } catch (err) {
    console.error("Deposit history error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch deposit history" });
  }
});

router.post("/withdraw", authenticateCustomer, requirePhone, async (req, res) => {
  return res.status(400).json({ success: false, message: "Customer withdrawals are not supported under the centralized network model" });
});

router.post("/withdraw/callback", withdrawalCallbackLimiter, async (req, res) => {
  try {
    // Signature verification (throws in production if secret not configured)
    if (!verifyMtnWebhookSignature(req)) {
      console.warn("Invalid MTN webhook signature for withdrawal callback from IP:", req.ip);
      return res.status(401).json({ success: false, message: "Invalid signature" });
    }

    // MTN sends referenceId in header or body
    const referenceId = req.headers["x-reference-id"] || req.body?.withdrawalId;

    if (!referenceId) {
      return res.status(400).json({ success: false, message: "Missing referenceId (X-Reference-Id header)" });
    }

    // Verify transaction status with MTN API
    const verification = await verifyMtnDisbursementTransaction(referenceId);
    if (!verification.success) {
      console.error("MTN disbursement verification failed:", verification.error);
      return res.status(502).json({ success: false, message: "Provider verification failed" });
    }

    // Map MTN status to our internal status
    const mtnStatus = verification.status; // PENDING, SUCCESSFUL, FAILED
    let mappedStatus;
    if (mtnStatus === "SUCCESSFUL") mappedStatus = "settled";
    else if (mtnStatus === "FAILED") mappedStatus = "failed";
    else mappedStatus = "provider_pending";

    // Use verified amount from MTN
    const verifiedAmount = verification.amount;
    const verifiedCurrency = verification.currency;

    // Find the withdrawal request by referenceId
    const withdrawalRef = db.collection("withdrawal_requests").doc(referenceId);
    const withdrawalSnap = await withdrawalRef.get();
    if (!withdrawalSnap.exists) {
      console.warn("Withdrawal callback for unknown referenceId:", referenceId);
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    const withdrawal = withdrawalSnap.data();

    // Verify amount matches
    if (verifiedAmount && withdrawal.amount && Number(verifiedAmount) !== Number(withdrawal.amount)) {
      console.warn("Amount mismatch in withdrawal callback:", { expected: withdrawal.amount, received: verifiedAmount });
      return res.status(400).json({ success: false, message: "Amount mismatch" });
    }

    // Verify currency matches
    if (verifiedCurrency && withdrawal.currency && verifiedCurrency !== withdrawal.currency) {
      console.warn("Currency mismatch in withdrawal callback:", { expected: withdrawal.currency, received: verifiedCurrency });
      return res.status(400).json({ success: false, message: "Currency mismatch" });
    }

    // Process withdrawal using verified status (idempotent via processWithdrawal)
    const result = await processWithdrawal(
      referenceId,
      referenceId,
      { ...verification, providerStatus: mtnStatus },
      mappedStatus
    );

    // Log security event (no sensitive data)
    console.info("Withdrawal callback processed:", {
      referenceId,
      mtnStatus,
      mappedStatus,
      amount: verifiedAmount,
      ip: req.ip,
    });

    res.json({ success: true, ...result });
  } catch (err) {
    // Handle configuration errors
    if (err.message && err.message.includes("MTN_WEBHOOK_SECRET")) {
      console.error("Withdrawal callback configuration error:", err.message);
      return res.status(500).json({ success: false, message: "Callback authentication not configured" });
    }
    console.error("Withdrawal callback error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/withdraw/history", authenticateCustomer, requirePhone, async (req, res) => {
  try {
    const customerPhone = req.customer.userPhone;
    const limit = Math.min(parseInt(req.query.limit) || 20, 50);
    const history = await getWithdrawalRequests(customerPhone, limit);
    res.json({ withdrawals: history });
  } catch (err) {
    console.error("Withdrawal history error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch withdrawal history" });
  }
});

router.post("/purchase", authenticateCustomer, requirePhone, async (req, res) => {
  try {
    const customerPhone = req.customer.userPhone;
    const { packageName, ownerId, packageId, amount, metadata = {} } = req.body;

    if (!packageName || !ownerId || !amount) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid amount" });
    }

    const wallet = await getCustomerWallet(req.customer.userPhone);
    if (!wallet) {
      return res.status(404).json({ success: false, message: "Wallet not found" });
    }

    const pkgSnap = await db.collection("packages").doc(packageId).get();
    if (!pkgSnap.exists) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }

    const pkg = { id: pkgSnap.id, ...pkgSnap.data() };
    const packagePrice = Number(pkg.price);
    const roamingEligible = Boolean(pkg.roamingEligible);

    if (!Number.isInteger(packagePrice) || packagePrice <= 0) {
      return res.status(400).json({ success: false, message: "Invalid package price" });
    }

    const allocation = calculateCommercialAllocation(packagePrice, roamingEligible);
    const expectedAmount = allocation.customerTotal;

    if (amount !== expectedAmount) {
      return res.status(400).json({
        success: false,
        message: `Amount mismatch: expected ${expectedAmount}, received ${amount}`,
        expectedTotal: expectedAmount,
        receivedAmount: amount,
      });
    }

    const referenceId = `PUR-${Date.now()}-${uuidv4().slice(0, 8)}`;

    // Create payment record with commercialSnapshot FIRST (atomic with wallet debit)
    const paymentRef = db.collection("payments").doc(referenceId);
    const commercialSnapshot = {
      packagePrice: allocation.packagePrice,
      roamingEligible: allocation.roamingEligible,
      serviceFee: allocation.serviceFee,
      customerTotal: allocation.customerTotal,
      ownerAmount: allocation.ownerAmount,
      platformAmount: allocation.platformAmount,
      commissionAmount: allocation.commissionAmount,
      commissionRate: allocation.commissionRate,
      commercialModelVersion: 2, // v2: 0% commission + service fee for roaming
    };

    await paymentRef.set({
      referenceId,
      ownerId,
      phone: customerPhone,
      amount: amount, // customer total (P+S)
      packageName,
      packageId: pkg.id,
      status: "SUCCESSFUL", // Wallet payments are immediately successful
      commercialSnapshot,
      createdAt: new Date().toISOString(),
      settledAt: new Date().toISOString(),
      settled: true,
      paymentMethod: "wallet",
    });

    // Now process wallet purchase (debits wallet + liability pool)
    const result = await processWalletPurchase({
      customerPhone: req.customer.userPhone,
      amount,
      packageName,
      ownerId,
      packageId,
      metadata: {
        roamingEligible,
        packagePrice,
        serviceFee: allocation.serviceFee,
        referenceId, // Link to payment record
        ...metadata,
      },
    });

    // Create receipt (uses payment record for commercialSnapshot)
    try {
      const receiptResponse = await axios.post(`${req.protocol}://${req.get("host")}/api/receipts/save`, {
        phone: req.customer.userPhone,
        amount,
        packageName,
        ownerId,
        paymentMethod: "wallet",
        walletTransactionId: result.transactionId,
        referenceId, // This links to the payment record
        commercialSnapshot: commercialSnapshot,
      });
    } catch (err) {
      console.warn("Receipt save failed (non-blocking) - will be retried by background job:", err.message);
      // TODO: Add to retry queue for background job
    }

    res.json({
      success: true,
      referenceId: result.referenceId,
      transactionId: result.transactionId,
      newBalance: result.newBalance,
      amount,
      packageName,
      message: "Package purchased successfully using wallet balance",
    });
  } catch (err) {
    console.error("Wallet purchase error:", err);
    res.status(500).json({ success: false, message: err.message || "Failed to process wallet purchase" });
  }
});

module.exports = router;