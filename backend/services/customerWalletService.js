const { db } = require("../firebase");
const { v4: uuidv4 } = require("uuid");
const { calculateCommercialAllocation } = require("./customerServiceFeeService");
const { normalizePhone } = require("../utils/authUtils");

const CUSTOMER_WALLET_COLLECTION = "customer_wallets";
const WALLET_TRANSACTIONS_COLLECTION = "wallet_transactions";
const DEPOSIT_INTENTS_COLLECTION = "deposit_intents";
const WITHDRAWAL_REQUESTS_COLLECTION = "withdrawal_requests";
const UNRESOLVED_DEPOSIT_RESERVATIONS_COLLECTION = "unresolved_deposit_reservations";
const PACKAGE_LIABILITY_COLLECTION = "package_liability";

function nowIso() {
  return new Date().toISOString();
}

/**
 * Canonical phone number normalisation for Uganda MSISDNs.
 * Single source of truth used by wallet service and wallet routes.
 * Strips non-digits, normalises to E.164 without leading '+' (256XXXXXXXXX).
 */
function normalizeMsisdn(rawPhone) {
  const digitsOnly = String(rawPhone || "").replace(/\D/g, "");
  if (!digitsOnly) return "";
  if (digitsOnly.startsWith("256")) return digitsOnly;
  if (digitsOnly.startsWith("0")) return `256${digitsOnly.slice(1)}`;
  return digitsOnly;
}

/**
 * Canonical authenticated-customer wallet identity.
 * Single source of truth shared by wallet creation, lookup, deposit, purchase
 * and withdrawal-history paths. Returns E.164 with leading '+' (+256XXXXXXXXX),
 * matching authUtils.normalizePhone() used for sessions and user lookups.
 * Throws on invalid input so an unauthenticated or malformed caller cannot
 * resolve to another customer's wallet.
 */
function canonicalCustomerPhone(rawPhone) {
  return normalizePhone(rawPhone);
}

/**
 * Resolve both canonical (+256...) and legacy (256...) identities for a
 * customer phone number. Pure function — no Firestore access.
 * The legacy identity is derived deterministically via normalizeMsisdn().
 */
function resolveCustomerPhone(customerPhone) {
  const canonicalPhone = canonicalCustomerPhone(customerPhone);
  const legacyPhone = normalizeMsisdn(customerPhone);
  return { canonicalPhone, legacyPhone };
}

const WALLET_TXN_TYPES = Object.freeze({
  DEPOSIT: "deposit",
  WITHDRAWAL: "withdrawal",
  PURCHASE: "purchase",
  REFUND: "refund",
  REVERSAL: "reversal",
  ADJUSTMENT: "adjustment",
});

const WALLET_TXN_STATUS = Object.freeze({
  PENDING: "pending",
  COMPLETED: "completed",
  FAILED: "failed",
  REVERSED: "reversed",
  RESERVED: "reserved",
});

const DEPOSIT_STATUS = Object.freeze({
  INITIATED: "initiated",
  PENDING: "pending",
  SUCCESSFUL: "successful",
  FAILED: "failed",
  EXPIRED: "expired",
});

const WITHDRAWAL_STATUS = Object.freeze({
  REQUESTED: "requested",
  RESERVED: "reserved",
  PROCESSING: "processing",
  PROVIDER_PENDING: "provider_pending",
  PROVIDER_CONFIRMED: "provider_confirmed",
  SETTLED: "settled",
  FAILED: "failed",
  REVERSED: "reversed",
});

async function getOrCreateCustomerWallet(customerPhone, txn = null) {
  const { canonicalPhone, legacyPhone } = resolveCustomerPhone(customerPhone);

  // Prefer canonical wallet document when it exists.
  const canonicalRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(canonicalPhone);
  const canonicalSnap = await (txn ? txn.get(canonicalRef) : canonicalRef.get());
  if (canonicalSnap.exists) {
    return { id: canonicalSnap.id, ...canonicalSnap.data() };
  }

  // Fall back to legacy wallet document (read-only, no migration).
  const legacyRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(legacyPhone);
  const legacySnap = await (txn ? txn.get(legacyRef) : legacyRef.get());
  if (legacySnap.exists) {
    return { id: legacySnap.id, ...legacySnap.data() };
  }

  // Neither exists — create at canonical identity.
  const newWallet = {
    customerPhone: canonicalPhone,
    balance: 0,
    reservedBalance: 0,
    currency: "UGX",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    version: 1,
  };

  if (txn) {
    await txn.set(canonicalRef, newWallet);
  } else {
    await canonicalRef.set(newWallet);
  }
  return { id: canonicalPhone, ...newWallet };
}

async function getCustomerWallet(customerPhone) {
  const { canonicalPhone, legacyPhone } = resolveCustomerPhone(customerPhone);

  // Prefer canonical wallet document when it exists.
  const canonicalRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(canonicalPhone);
  const canonicalSnap = await canonicalRef.get();
  if (canonicalSnap.exists) {
    return { id: canonicalSnap.id, ...canonicalSnap.data() };
  }

  // Fall back to legacy wallet document (read-only, no migration).
  const legacyRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(legacyPhone);
  const legacySnap = await legacyRef.get();
  if (legacySnap.exists) {
    return { id: legacySnap.id, ...legacySnap.data() };
  }

  return null;
}

async function createWalletTransaction({
  walletId,
  type,
  amount,
  currency = "UGX",
  status = WALLET_TXN_STATUS.PENDING,
  referenceId,
  description,
  metadata = {},
}) {
  const txnRef = db.collection(WALLET_TRANSACTIONS_COLLECTION).doc();
  // walletId is the actual document ID (canonical or legacy), do not re-canonicalize.
  const transaction = {
    transactionId: txnRef.id,
    walletId: walletId,
    type,
    amount,
    currency,
    status,
    referenceId: referenceId || null,
    description: description || null,
    metadata,
    createdAt: nowIso(),
    completedAt: null,
  };

  await txnRef.set(transaction);
  return { id: txnRef.id, ...transaction };
}

async function updateWalletBalance(walletId, balanceDelta, reservedDelta = 0, version) {
  return db.runTransaction(async (txn) => {
    // Use the supplied wallet document ID when it exists; only fall back to
    // canonical/legacy phone resolution when it does not.
    const exactRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(walletId);
    const exactSnap = await txn.get(exactRef);

    let walletRef = exactRef;
    let walletSnap = exactSnap;

    if (!walletSnap.exists) {
      const { canonicalPhone, legacyPhone } = resolveCustomerPhone(walletId);
      const canonicalRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(canonicalPhone);
      const canonicalSnap = await txn.get(canonicalRef);
      if (canonicalSnap.exists) {
        walletRef = canonicalRef;
        walletSnap = canonicalSnap;
      } else {
        const legacyRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(legacyPhone);
        walletRef = legacyRef;
        walletSnap = await txn.get(legacyRef);
      }
    }

    if (!walletSnap.exists) {
      throw new Error("Wallet not found");
    }

    const wallet = walletSnap.data();
    if (wallet.version !== version) {
      throw new Error("Wallet version mismatch - concurrent modification");
    }

    const newBalance = (wallet.balance || 0) + balanceDelta;
    const newReserved = (wallet.reservedBalance || 0) + reservedDelta;

    if (newBalance < 0) {
      throw new Error("Insufficient wallet balance");
    }
    if (newReserved < 0) {
      throw new Error("Invalid reserved balance");
    }
    if (newBalance - newReserved < 0) {
      throw new Error("Available balance would be negative");
    }

    txn.update(walletRef, {
      balance: newBalance,
      reservedBalance: newReserved,
      version: version + 1,
      updatedAt: nowIso(),
    });

    return { newBalance, newReserved, newVersion: version + 1 };
  });
}

/**
 * Package liability functions - track unallocated package value (P) for roaming packages
 * Each roaming package has its own liability pool per package document
 */

/**
 * Credit the package liability pool (funds roaming settlement obligations for a specific package)
 * @param {string} packageId - The package document ID
 * @param {number} amount - Amount in UGX to credit to liability pool
 * @param {string} reason - Reason for the credit
 * @param {string} referenceId - Reference ID for idempotency
 * @returns {Promise<{newBalance: number, transactionId: string}>}
 */
async function creditPackageLiability(packageId, amount, reason, referenceId) {
  const liabilityRef = db.collection(PACKAGE_LIABILITY_COLLECTION).doc(packageId);

  return db.runTransaction(async (txn) => {
    const liabilitySnap = await txn.get(liabilityRef);
    let currentBalance = 0;
    let version = 1;
    const transactions = [];

    if (liabilitySnap.exists) {
      const data = liabilitySnap.data();
      currentBalance = data.balance || 0;
      version = data.version || 1;
      // Keep last 1000 transactions
      const existingTxns = data.transactions || [];
      transactions.push(...existingTxns.slice(-999));
    }

    const newBalance = currentBalance + amount;

    transactions.push({
      transactionId: uuidv4(),
      amount,
      reason,
      referenceId,
      timestamp: nowIso(),
      balanceAfter: newBalance,
    });

    txn.set(liabilityRef, {
      balance: newBalance,
      version: version + 1,
      transactions: transactions.slice(-1000),
      updatedAt: nowIso(),
    }, { merge: true });

    return { newBalance, transactionId: transactions[transactions.length - 1].transactionId };
  });
}

/**
 * Debit the package liability pool (for roaming settlements)
 * @param {string} packageId - The package document ID
 * @param {number} amount - Amount in UGX to debit from liability pool
 * @param {string} reason - Reason for the debit
 * @param {string} referenceId - Reference ID for idempotency
 * @returns {Promise<{newBalance: number, transactionId: string}>}
 */
async function debitPackageLiability(packageId, amount, reason, referenceId) {
  const liabilityRef = db.collection(PACKAGE_LIABILITY_COLLECTION).doc(packageId);

  return db.runTransaction(async (txn) => {
    const liabilitySnap = await txn.get(liabilityRef);
    if (!liabilitySnap.exists) {
      throw new Error(`Package liability not found for package ${packageId}`);
    }

    const data = liabilitySnap.data();
    const currentBalance = data.balance || 0;
    const version = data.version || 1;
    const transactions = data.transactions || [];

    if (currentBalance < amount) {
      throw new Error(`Insufficient package liability balance: ${currentBalance} < ${amount}`);
    }

    const newBalance = currentBalance - amount;

    transactions.push({
      transactionId: uuidv4(),
      amount: -amount,
      reason,
      referenceId,
      timestamp: nowIso(),
      balanceAfter: newBalance,
    });

    txn.update(liabilityRef, {
      balance: newBalance,
      version: version + 1,
      transactions: transactions.slice(-1000),
      updatedAt: nowIso(),
    });

    return { newBalance, transactionId: uuidv4() };
  });
}

/**
 * Get current package liability balance
 * @param {string} packageId - The package document ID
 * @returns {Promise<{balance: number, version: number}>}
 */
async function getPackageLiabilityBalance(packageId) {
  const liabilityRef = db.collection(PACKAGE_LIABILITY_COLLECTION).doc(packageId);
  const liabilitySnap = await liabilityRef.get();
  if (!liabilitySnap.exists) {
    return { balance: 0, version: 1 };
  }
  const data = liabilitySnap.data();
  return { balance: data.balance || 0, version: data.version || 1 };
}

async function completeWalletTransaction(transactionId, status = WALLET_TXN_STATUS.COMPLETED) {
  const txnRef = db.collection(WALLET_TRANSACTIONS_COLLECTION).doc(transactionId);
  await txnRef.update({
    status,
    completedAt: nowIso(),
  });
  return { id: transactionId, status };
}

async function reverseWalletTransaction(originalTransactionId, reason) {
  const originalTxnRef = db.collection(WALLET_TRANSACTIONS_COLLECTION).doc(originalTransactionId);
  const originalSnap = await originalTxnRef.get();

  if (!originalSnap.exists) {
    throw new Error("Original transaction not found");
  }

  const original = originalSnap.data();
  if (original.status === WALLET_TXN_STATUS.REVERSED) {
    throw new Error("Transaction already reversed");
  }

  const walletRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(original.walletId);

  return db.runTransaction(async (txn) => {
    // Use the transaction's actual wallet document ID when it exists; only
    // fall back to canonical/legacy phone resolution when it does not.
    const exactRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(original.walletId);
    const exactSnap = await txn.get(exactRef);

    let resolvedWalletRef = exactRef;
    let walletSnap = exactSnap;

    if (!walletSnap.exists) {
      const { canonicalPhone, legacyPhone } = resolveCustomerPhone(original.walletId);
      const canonicalRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(canonicalPhone);
      const canonicalSnap = await txn.get(canonicalRef);
      if (canonicalSnap.exists) {
        resolvedWalletRef = canonicalRef;
        walletSnap = canonicalSnap;
      } else {
        resolvedWalletRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(legacyPhone);
        walletSnap = await txn.get(resolvedWalletRef);
      }
    }

    if (!walletSnap.exists) {
      throw new Error("Wallet not found");
    }

    const wallet = walletSnap.data();
    const amount = original.amount;
    const type = original.type;

    let balanceDelta = 0;
    let reservedDelta = 0;

    if (type === WALLET_TXN_TYPES.DEPOSIT && original.status === WALLET_TXN_STATUS.COMPLETED) {
      balanceDelta = -amount;
    } else if (type === WALLET_TXN_TYPES.WITHDRAWAL && original.status === WALLET_TXN_STATUS.COMPLETED) {
      balanceDelta = amount;
    } else if (type === WALLET_TXN_TYPES.PURCHASE && original.status === WALLET_TXN_STATUS.COMPLETED) {
      balanceDelta = amount;
    } else if (type === WALLET_TXN_TYPES.REFUND && original.status === WALLET_TXN_STATUS.COMPLETED) {
      balanceDelta = -amount;
    } else if (original.status === WALLET_TXN_STATUS.RESERVED) {
      reservedDelta = -amount;
    }

    if (balanceDelta !== 0 || reservedDelta !== 0) {
      const newBalance = (wallet.balance || 0) + balanceDelta;
      const newReserved = (wallet.reservedBalance || 0) + reservedDelta;

      if (newBalance < 0 || newReserved < 0 || newBalance - newReserved < 0) {
        throw new Error("Reversal would result in negative balance");
      }

      txn.update(resolvedWalletRef, {
        balance: newBalance,
        reservedBalance: newReserved,
        version: wallet.version + 1,
        updatedAt: nowIso(),
      });
    }

    const reversalTxnRef = db.collection(WALLET_TRANSACTIONS_COLLECTION).doc();
    txn.set(reversalTxnRef, {
      transactionId: reversalTxnRef.id,
      walletId: original.walletId,
      type: WALLET_TXN_TYPES.REVERSAL,
      amount,
      currency: original.currency,
      status: WALLET_TXN_STATUS.COMPLETED,
      referenceId: original.referenceId,
      description: `Reversal of ${original.transactionId}: ${reason}`,
      metadata: {
        originalTransactionId,
        originalType: original.type,
      },
      createdAt: nowIso(),
      completedAt: nowIso(),
    });

    txn.update(originalTxnRef, { status: WALLET_TXN_STATUS.REVERSED });

    return { reversed: true, reversalTransactionId: reversalTxnRef.id };
  });
}

async function createDepositIntent({
  customerPhone,
  amount,
  provider = "mtn",
  mobileMoneyNumber,
  metadata = {},
}) {
  // Authenticated account identity — canonical (+256...). The Mobile Money
  // payer number (mobileMoneyNumber) is stored separately and never overrides
  // the authenticated customer's wallet identity.
  const accountPhone = canonicalCustomerPhone(customerPhone);
  const legacyPhone = normalizeMsisdn(customerPhone);

  const depositId = uuidv4();
  const referenceId = `DEP-${Date.now()}-${depositId.slice(0, 8)}`;

  return db.runTransaction(async (txn) => {
    // Dual-format reservation check: reject if either canonical or legacy
    // unresolved reservation exists for this customer. Prevents a new deposit
    // from bypassing a legacy-format reservation.
    const canonicalReservationRef = db.collection(UNRESOLVED_DEPOSIT_RESERVATIONS_COLLECTION).doc(accountPhone);
    const legacyReservationRef = db.collection(UNRESOLVED_DEPOSIT_RESERVATIONS_COLLECTION).doc(legacyPhone);
    const canonicalReservationSnap = await txn.get(canonicalReservationRef);
    const legacyReservationSnap = await txn.get(legacyReservationRef);
    if (canonicalReservationSnap.exists || legacyReservationSnap.exists) {
      throw new Error("Deposit already in progress for this customer");
    }

    const customerWallet = await getOrCreateCustomerWallet(customerPhone, txn);

    const depositRef = db.collection(DEPOSIT_INTENTS_COLLECTION).doc(depositId);
    const providerReference = provider === "mtn" ? depositId : null;
    const externalId = provider === "mtn" ? referenceId : null;
    txn.set(depositRef, {
      depositId,
      referenceId,
      providerReference,
      externalId,
      customerPhone: accountPhone,
      walletId: customerWallet.id,
      amount,
      currency: "UGX",
      provider,
      mobileMoneyNumber,
      status: DEPOSIT_STATUS.INITIATED,
      metadata,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      providerResponse: null,
      reservationRequired: true,
    });

    const walletTxnRef = db.collection(WALLET_TRANSACTIONS_COLLECTION).doc();
    txn.set(walletTxnRef, {
      transactionId: walletTxnRef.id,
      walletId: customerWallet.id,
      type: WALLET_TXN_TYPES.DEPOSIT,
      amount,
      currency: "UGX",
      status: WALLET_TXN_STATUS.PENDING,
      referenceId: referenceId,
      description: `Deposit via ${provider.toUpperCase()}`,
      metadata: { depositId, ...metadata },
      createdAt: nowIso(),
      completedAt: null,
    });

    // Create new reservation only under the canonical key.
    txn.set(canonicalReservationRef, {
      customerPhone: accountPhone,
      depositId,
      referenceId,
      status: "unresolved",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });

    return {
      depositId,
      referenceId,
      providerReference,
      externalId,
      walletTransactionId: walletTxnRef.id,
    };
  });
}

function verifyReservation(reservationSnap, deposit) {
  // Read-only ownership verification. Never stages a deletion.
  // New deposits require a reservation; missing one is an integrity failure.
  if (deposit.reservationRequired === true) {
    if (!reservationSnap.exists) {
      throw new Error("Missing required reservation for deposit");
    }

    const reservation = reservationSnap.data();

    if (reservation.depositId !== deposit.depositId) {
      throw new Error("Reservation deposit ID mismatch — reservation belongs to a different deposit");
    }

    if (reservation.customerPhone !== deposit.customerPhone) {
      throw new Error("Reservation customer identity mismatch");
    }

    return { existed: true, shouldRelease: true };
  }

  // Legacy compatibility: no reservationRequired marker, skip enforcement.
  if (!reservationSnap.exists) {
    return { existed: false, shouldRelease: false };
  }

  const reservation = reservationSnap.data();

  if (reservation.depositId !== deposit.depositId) {
    throw new Error("Reservation deposit ID mismatch — reservation belongs to a different deposit");
  }

  if (reservation.customerPhone !== deposit.customerPhone) {
    throw new Error("Reservation customer identity mismatch");
  }

  return { existed: true, shouldRelease: true };
}

async function confirmDeposit(depositId, providerReference, providerResponse, status) {
  const depositRef = db.collection(DEPOSIT_INTENTS_COLLECTION).doc(depositId);
  const walletCollectionRef = db.collection(CUSTOMER_WALLET_COLLECTION);
  const walletTxnCollectionRef = db.collection(WALLET_TRANSACTIONS_COLLECTION);
  const reservationCollectionRef = db.collection(UNRESOLVED_DEPOSIT_RESERVATIONS_COLLECTION);

  return db.runTransaction(async (txn) => {
    // =====================================================================
    // PHASE 1: ALL TRANSACTION READS (no writes may occur yet)
    // =====================================================================

    // 1. Read the deposit document.
    const depositSnap = await txn.get(depositRef);
    if (!depositSnap.exists) {
      throw new Error("Deposit intent not found");
    }

    const deposit = depositSnap.data();

    if (deposit.providerReference && providerReference !== deposit.providerReference) {
      throw new Error("Provider reference does not belong to this deposit");
    }

    // 2. Terminal-state checks (reads only, no writes).
    if (deposit.status === DEPOSIT_STATUS.SUCCESSFUL) {
      return { depositId, status: DEPOSIT_STATUS.SUCCESSFUL, alreadyProcessed: true };
    }

    if (deposit.status === DEPOSIT_STATUS.FAILED) {
      if (status === DEPOSIT_STATUS.FAILED) {
        return { depositId, status: DEPOSIT_STATUS.FAILED, alreadyProcessed: true };
      }
      // FAILED -> SUCCESSFUL: contradictory terminal transition, never credit.
      // FAILED -> PENDING/UNKNOWN: preserve terminal state, never reopen.
      throw new Error("Cannot transition failed deposit to a different state");
    }

    const isSuccessful = status === DEPOSIT_STATUS.SUCCESSFUL;
    const isFailed = status === DEPOSIT_STATUS.FAILED;

    // 3. Read the wallet document (SUCCESSFUL path only).
    // If missing, record the intended initial state in memory; do NOT stage a
    // transaction write yet. The wallet is created only in Phase 2.
    let wallet;
    let walletMissing = false;
    let initialWalletState = null;
    if (isSuccessful) {
      const walletRef = walletCollectionRef.doc(deposit.walletId);
      const walletSnap = await txn.get(walletRef);
      if (!walletSnap.exists) {
        walletMissing = true;
        wallet = {
          customerPhone: deposit.customerPhone,
          balance: 0,
          reservedBalance: 0,
          currency: "UGX",
          createdAt: nowIso(),
          updatedAt: nowIso(),
          version: 1,
        };
        initialWalletState = { ...wallet };
      } else {
        wallet = walletSnap.data();
      }
    }

    // 4. Read the wallet-transaction query (reads only).
    const walletTxnQuery = walletTxnCollectionRef
      .where("walletId", "==", deposit.walletId)
      .where("referenceId", "==", deposit.referenceId)
      .where("type", "==", "deposit")
      .limit(1);
    const walletTxnSnap = await txn.get(walletTxnQuery);
    const existingWalletTxn = walletTxnSnap.empty ? null : walletTxnSnap.docs[0];

    // 5. Read both canonical and legacy reservation documents and verify
    //    ownership (reads only). Deletion is deferred to Phase 2.
    const { canonicalPhone: depositCanonical, legacyPhone: depositLegacy } = resolveCustomerPhone(deposit.customerPhone);
    const canonicalReservationRef = reservationCollectionRef.doc(depositCanonical);
    const legacyReservationRef = reservationCollectionRef.doc(depositLegacy);
    const canonicalReservationSnap = await txn.get(canonicalReservationRef);
    const legacyReservationSnap = await txn.get(legacyReservationRef);

    // Determine which reservation (if any) belongs to this deposit.
    // Prefer canonical; fall back to legacy. Never release a reservation
    // belonging to a different deposit.
    let releaseReservationRef = null;

    if (canonicalReservationSnap.exists) {
      const res = canonicalReservationSnap.data();
      if (res.depositId !== deposit.depositId) {
        throw new Error("Reservation deposit ID mismatch — reservation belongs to a different deposit");
      }
      if (res.customerPhone !== deposit.customerPhone) {
        throw new Error("Reservation customer identity mismatch");
      }
      releaseReservationRef = canonicalReservationRef;
    }

    if (!releaseReservationRef && legacyReservationSnap.exists) {
      const res = legacyReservationSnap.data();
      if (res.depositId !== deposit.depositId) {
        throw new Error("Reservation deposit ID mismatch — reservation belongs to a different deposit");
      }
      if (res.customerPhone !== deposit.customerPhone) {
        throw new Error("Reservation customer identity mismatch");
      }
      releaseReservationRef = legacyReservationRef;
    }

    if (deposit.reservationRequired === true && !releaseReservationRef) {
      throw new Error("Missing required reservation for deposit");
    }

    // =====================================================================
    // PHASE 2: ALL TRANSACTION WRITES (only after every read and integrity
    // check above has succeeded)
    // =====================================================================

    if (isSuccessful) {
      const newBalance = (wallet.balance || 0) + deposit.amount;
      const newVersion = (wallet.version || 1) + 1;

      const walletRef = walletCollectionRef.doc(deposit.walletId);

      // Create the wallet first when it did not exist, then credit it.
      if (walletMissing) {
        txn.set(walletRef, initialWalletState);
      }

      txn.update(walletRef, {
        balance: newBalance,
        version: newVersion,
        updatedAt: nowIso(),
      });

      if (existingWalletTxn) {
        txn.update(existingWalletTxn.ref, {
          status: "completed",
          completedAt: nowIso(),
        });
      }

      txn.update(depositRef, {
        status: DEPOSIT_STATUS.SUCCESSFUL,
        providerReference,
        providerResponse,
        updatedAt: nowIso(),
      });

      // Release the verified reservation last.
      if (releaseReservationRef) {
        txn.delete(releaseReservationRef);
      }

      return { depositId, status: DEPOSIT_STATUS.SUCCESSFUL };
    }

    if (isFailed) {
      if (existingWalletTxn) {
        txn.update(existingWalletTxn.ref, {
          status: "failed",
          completedAt: nowIso(),
        });
      }

      txn.update(depositRef, {
        status: DEPOSIT_STATUS.FAILED,
        providerReference,
        providerResponse,
        updatedAt: nowIso(),
      });

      if (releaseReservationRef) {
        txn.delete(releaseReservationRef);
      }

      return { depositId, status: DEPOSIT_STATUS.FAILED };
    }

    // PENDING or UNKNOWN: keep deposit pending, do not credit or release funds.
    // Reservation is retained.
    txn.update(depositRef, {
      providerResponse,
      updatedAt: nowIso(),
    });

    return { depositId, status: deposit.status };
  });
}

async function createWithdrawalRequest({
  customerPhone,
  amount,
  mobileMoneyNumber,
  provider = "mtn",
  metadata = {},
}) {
  const wallet = await getCustomerWallet(customerPhone);
  if (!wallet) {
    throw new Error("Customer wallet not found");
  }

  const accountPhone = wallet.id;

  const availableBalance = wallet.balance - wallet.reservedBalance;
  if (amount > availableBalance) {
    throw new Error("Insufficient available balance");
  }

  const withdrawalId = uuidv4();
  const referenceId = `WTH-${Date.now()}-${withdrawalId.slice(0, 8)}`;

  const withdrawalRef = db.collection(WITHDRAWAL_REQUESTS_COLLECTION).doc(withdrawalId);
  const withdrawal = {
    withdrawalId,
    referenceId,
    customerPhone: accountPhone,
    walletId: wallet.id,
    amount,
    currency: "UGX",
    provider,
    mobileMoneyNumber,
    status: WITHDRAWAL_STATUS.REQUESTED,
    metadata,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    providerReference: null,
    providerResponse: null,
    reservedTransactionId: null,
  };

  await withdrawalRef.set(withdrawal);

  await updateWalletBalance(wallet.id, 0, amount, wallet.version);

  const reservedTxn = await createWalletTransaction({
    walletId: wallet.id,
    type: WALLET_TXN_TYPES.WITHDRAWAL,
    amount,
    currency: "UGX",
    status: WALLET_TXN_STATUS.RESERVED,
    referenceId,
    description: `Withdrawal reservation via ${provider.toUpperCase()}`,
    metadata: { withdrawalId, ...metadata },
  });

  await withdrawalRef.update({ reservedTransactionId: reservedTxn.id });

  return { withdrawalId, referenceId, walletTransactionId: reservedTxn.id };
}

async function processWithdrawal(withdrawalId, providerReference, providerResponse, status) {
  const withdrawalRef = db.collection(WITHDRAWAL_REQUESTS_COLLECTION).doc(withdrawalId);

  return db.runTransaction(async (txn) => {
    const withdrawalSnap = await txn.get(withdrawalRef);
    if (!withdrawalSnap.exists) {
      throw new Error("Withdrawal request not found");
    }

    const withdrawal = withdrawalSnap.data();

    const isSuccessful = status === WITHDRAWAL_STATUS.SETTLED;
    const isFailed = [WITHDRAWAL_STATUS.FAILED, WITHDRAWAL_STATUS.REVERSED].includes(status);
    const isIncomingTerminal = isSuccessful || isFailed;
    const isCurrentTerminal = [WITHDRAWAL_STATUS.SETTLED, WITHDRAWAL_STATUS.FAILED, WITHDRAWAL_STATUS.REVERSED].includes(withdrawal.status);

    // Idempotency guard: already settled withdrawals must not be re-processed.
    if (withdrawal.status === WITHDRAWAL_STATUS.SETTLED) {
      return { withdrawalId, status: WITHDRAWAL_STATUS.SETTLED, alreadyProcessed: true };
    }

    // Repeated terminal status on an already-terminal withdrawal → already processed, no side effects.
    if (isCurrentTerminal && withdrawal.status === status) {
      return { withdrawalId, status: withdrawal.status, alreadyProcessed: true };
    }

    // Reject any transition from one terminal state to a different terminal state.
    if (isCurrentTerminal && isIncomingTerminal && withdrawal.status !== status) {
      throw new Error("Cannot transition terminal withdrawal to a different terminal state");
    }

    // Reject attempts to downgrade a terminal withdrawal to a non-terminal state.
    if (isCurrentTerminal && !isIncomingTerminal) {
      throw new Error("Cannot downgrade a terminal withdrawal to a non-terminal state");
    }

    const walletRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(withdrawal.walletId);
    const walletSnap = await txn.get(walletRef);
    if (!walletSnap.exists) {
      throw new Error("Wallet not found");
    }

    const wallet = walletSnap.data();

    // Read-before-write: verify the reserved wallet transaction belongs to
    // exactly this withdrawal before releasing or consuming the reservation.
    // This guarantees the reservation is released at most once and only for
    // the withdrawal being processed (rules B7 and C). All reads complete
    // before any write in this transaction.
    const reservedTxnRef = withdrawal.reservedTransactionId
      ? db.collection(WALLET_TRANSACTIONS_COLLECTION).doc(withdrawal.reservedTransactionId)
      : null;
    if (!reservedTxnRef) {
      throw new Error("Withdrawal has no reserved transaction");
    }
    const reservedTxnSnap = await txn.get(reservedTxnRef);
    if (!reservedTxnSnap.exists) {
      throw new Error("Withdrawal reservation transaction not found");
    }
    const reservedTxn = reservedTxnSnap.data();
    if (
      reservedTxn.type !== WALLET_TXN_TYPES.WITHDRAWAL ||
      reservedTxn.amount !== withdrawal.amount ||
      reservedTxn.status !== WALLET_TXN_STATUS.RESERVED ||
      reservedTxn.metadata?.withdrawalId !== withdrawalId
    ) {
      throw new Error("Withdrawal reservation does not belong to this withdrawal");
    }

    const terminalTxnStatus = isSuccessful
      ? WALLET_TXN_STATUS.COMPLETED
      : status === WITHDRAWAL_STATUS.REVERSED
        ? WALLET_TXN_STATUS.REVERSED
        : WALLET_TXN_STATUS.FAILED;

    if (isSuccessful || isFailed) {
      // Settlement debits available balance AND consumes the reservation.
      // Failure/reversal releases the reservation back to available balance;
      // available (unreserved) balance is untouched because the money never
      // left the wallet.
      const newBalance = wallet.balance - (isSuccessful ? withdrawal.amount : 0);
      const newReserved = wallet.reservedBalance - withdrawal.amount;
      const newVersion = wallet.version + 1;

      if (newBalance < 0 || newReserved < 0) {
        throw new Error("Withdrawal would result in negative balance");
      }

      txn.update(walletRef, {
        balance: newBalance,
        reservedBalance: newReserved,
        version: newVersion,
        updatedAt: new Date().toISOString(),
      });

      txn.update(reservedTxnRef, {
        status: terminalTxnStatus,
        completedAt: nowIso(),
      });
    }

    // Non-terminal provider states (PROVIDER_PENDING, PROCESSING, UNKNOWN):
    // retain the reservation, record the provider's current view, do not
    // debit or credit the wallet.
    if (status === WITHDRAWAL_STATUS.PROVIDER_PENDING
      || status === WITHDRAWAL_STATUS.PROCESSING
      || status === "unknown") {
      txn.update(withdrawalRef, {
        status,
        providerReference,
        providerResponse,
        updatedAt: new Date().toISOString(),
      });
      return { withdrawalId, status, alreadyProcessed: false };
    }

    // Terminal transitions: SETTLED / FAILED / REVERSED.
    txn.update(withdrawalRef, {
      status: isSuccessful ? WITHDRAWAL_STATUS.SETTLED : status,
      providerReference,
      providerResponse,
      updatedAt: new Date().toISOString(),
    });

    return {
      withdrawalId,
      status: isSuccessful ? WITHDRAWAL_STATUS.SETTLED : status,
      alreadyProcessed: false,
    };
  });
}

async function processWalletPurchase({
  customerPhone,
  amount,
  packageName,
  ownerId,
  packageId,
  metadata = {},
}) {
  const wallet = await getCustomerWallet(customerPhone);
  if (!wallet) {
    throw new Error("Customer wallet not found");
  }

  const availableBalance = wallet.balance - wallet.reservedBalance;
  if (amount > availableBalance) {
    throw new Error("Insufficient wallet balance");
  }

  const referenceId = `PUR-${Date.now()}-${uuidv4().slice(0, 8)}`;

  // Fetch package to determine roaming eligibility and package price
  const pkgSnap = await db.collection("packages").doc(packageId).get();
  if (!pkgSnap.exists) {
    throw new Error("Package not found");
  }
  const pkg = pkgSnap.data();
  const packagePrice = Number(pkg.price);
  const roamingEligible = Boolean(pkg.roamingEligible);

  // Validate amount matches expected total
  const allocation = calculateCommercialAllocation(packagePrice, roamingEligible);
  const expectedAmount = allocation.customerTotal;
  if (amount !== expectedAmount) {
    throw new Error(`Amount mismatch: expected ${expectedAmount}, received ${amount}`);
  }

  return db.runTransaction(async (txn) => {
    const walletRef = db.collection(CUSTOMER_WALLET_COLLECTION).doc(wallet.id);
    const walletSnap = await txn.get(walletRef);
    if (!walletSnap.exists) {
      throw new Error("Wallet not found");
    }

    const currentWallet = walletSnap.data();
    const newBalance = currentWallet.balance - amount;
    const newReserved = currentWallet.reservedBalance;
    const newVersion = currentWallet.version + 1;

    if (newBalance < 0) {
      throw new Error("Insufficient wallet balance");
    }

    // For roaming packages, credit the package liability pool with the package price P
    // This represents the unallocated package value that will be distributed via roaming settlements
    if (roamingEligible) {
      const packageLiabilityRef = db.collection(PACKAGE_LIABILITY_COLLECTION).doc(packageId);
      const liabilitySnap = await txn.get(packageLiabilityRef);
      let currentLiability = 0;
      let liabilityVersion = 1;
      let liabilityTransactions = [];

      if (liabilitySnap.exists) {
        const data = liabilitySnap.data();
        currentLiability = data.balance || 0;
        liabilityVersion = data.version || 1;
        const existingTxns = data.transactions || [];
        liabilityTransactions.push(...existingTxns.slice(-999));
      }

      const newLiabilityBalance = currentLiability - packagePrice;

      liabilityTransactions.push({
        transactionId: uuidv4(),
        amount: packagePrice,
        reason: "wallet_purchase_roaming",
        referenceId: referenceId,
        timestamp: nowIso(),
        balanceAfter: newLiabilityBalance,
        metadata: { packageName, ownerId, packageId, packagePrice, ...metadata },
      });

      txn.set(packageLiabilityRef, {
        balance: newLiabilityBalance,
        version: liabilityVersion + 1,
        transactions: liabilityTransactions.slice(-1000),
        updatedAt: nowIso(),
      }, { merge: true });
    }

    txn.update(walletRef, {
        balance: newBalance,
        reservedBalance: newReserved,
        version: newVersion,
        updatedAt: nowIso(),
      });

    const purchaseTxnRef = db.collection(WALLET_TRANSACTIONS_COLLECTION).doc();
    txn.set(purchaseTxnRef, {
      transactionId: purchaseTxnRef.id,
      walletId: wallet.id,
      type: "purchase",
      amount,
      currency: "UGX",
      status: "completed",
      referenceId: referenceId,
      description: `Package purchase: ${packageName}`,
      metadata: { packageName, ownerId, packageId, roamingEligible, packagePrice, ...metadata },
      createdAt: nowIso(),
      completedAt: nowIso(),
    });

    return { referenceId, newBalance, transactionId: purchaseTxnRef.id };
  });
}

async function getWalletTransactions(walletId, limit = 50) {
  // Resolve walletId to the actual document ID (canonical or legacy).
  const wallet = await getCustomerWallet(walletId);
  const resolvedWalletId = wallet ? wallet.id : walletId;

  // Also query the alternate format for backward compatibility with
  // pre-1D.5V transactions stored under the legacy walletId.
  const { canonicalPhone, legacyPhone } = resolveCustomerPhone(walletId);
  const alternateId = resolvedWalletId === canonicalPhone ? legacyPhone : canonicalPhone;

  const [primarySnap, alternateSnap] = await Promise.all([
    db.collection(WALLET_TRANSACTIONS_COLLECTION)
      .where("walletId", "==", resolvedWalletId)
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get(),
    db.collection(WALLET_TRANSACTIONS_COLLECTION)
      .where("walletId", "==", alternateId)
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get(),
  ]);

  const merged = [...primarySnap.docs, ...alternateSnap.docs]
    .sort((a, b) => {
      const av = a.data().createdAt;
      const bv = b.data().createdAt;
      if (av === bv) return 0;
      return av < bv ? 1 : -1;
    })
    .slice(0, limit);

  return merged.map(d => ({ id: d.id, ...d.data() }));
}

async function getDepositIntents(customerPhone, limit = 20) {
  const wallet = await getCustomerWallet(customerPhone);
  if (!wallet) return [];

  const ref = db.collection(DEPOSIT_INTENTS_COLLECTION)
    .where("walletId", "==", wallet.id)
    .orderBy("createdAt", "desc")
    .limit(limit);

  const snap = await ref.get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

async function getWithdrawalRequests(customerPhone, limit = 20) {
  const wallet = await getCustomerWallet(customerPhone);
  if (!wallet) return [];

  const ref = db.collection(WITHDRAWAL_REQUESTS_COLLECTION)
    .where("walletId", "==", wallet.id)
    .orderBy("createdAt", "desc")
    .limit(limit);

  const snap = await ref.get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

module.exports = {
  CUSTOMER_WALLET_COLLECTION,
  WALLET_TRANSACTIONS_COLLECTION,
  DEPOSIT_INTENTS_COLLECTION,
  WITHDRAWAL_REQUESTS_COLLECTION,
  PACKAGE_LIABILITY_COLLECTION,
  WALLET_TXN_TYPES,
  WALLET_TXN_STATUS,
  DEPOSIT_STATUS,
  WITHDRAWAL_STATUS,
  getOrCreateCustomerWallet,
  getCustomerWallet,
  createWalletTransaction,
  updateWalletBalance,
  completeWalletTransaction,
  reverseWalletTransaction,
  createDepositIntent,
  confirmDeposit,
  createWithdrawalRequest,
  processWithdrawal,
  processWalletPurchase,
  getWalletTransactions,
  getDepositIntents,
  getWithdrawalRequests,
  creditPackageLiability,
  debitPackageLiability,
  getPackageLiabilityBalance,
  normalizeMsisdn,
  canonicalCustomerPhone,
  resolveCustomerPhone,
};