import { API_BASE_URL } from "../config/api";
import React, { useEffect, useState } from "react";
import { formatUGX } from "./currency";
import axios from "axios";
import { useAuth } from "../contexts/AuthContext";

export const useWallet = () => {
  const { user } = useAuth();
  const [wallet, setWallet] = useState({
    balance: 0,
    reservedBalance: 0,
    availableBalance: 0,
    currency: "UGX",
    loading: true,
  });
  const [transactions, setTransactions] = useState([]);
  const [deposits, setDeposits] = useState([]);
  const [withdrawals, setWithdrawals] = useState([]);

  const fetchWallet = async () => {
    try {
      const response = await axios.get(`${API_BASE_URL}/api/wallet/balance`);
      if (response.data) {
        setWallet(prev => ({ ...prev, ...response.data, loading: false }));
      }
    } catch (err) {
      console.error("Failed to fetch wallet:", err);
      setWallet(prev => ({ ...prev, loading: false }));
    }
  };

  const fetchTransactions = async (limit = 50) => {
    try {
      const response = await axios.get(`${API_BASE_URL}/api/wallet/transactions?limit=${limit}`);
      if (response.data?.transactions) {
        setTransactions(response.data.transactions);
      }
    } catch (err) {
      console.error("Failed to fetch transactions:", err);
    }
  };

  const fetchDeposits = async (limit = 20) => {
    try {
      const response = await axios.get(`${API_BASE_URL}/api/wallet/deposit/history?limit=${limit}`);
      if (response.data?.deposits) {
        setDeposits(response.data.deposits);
      }
    } catch (err) {
      console.error("Failed to fetch deposits:", err);
    }
  };

  const fetchWithdrawals = async (limit = 20) => {
    try {
      const response = await axios.get(`${API_BASE_URL}/api/wallet/withdraw/history?limit=${limit}`);
      if (response.data?.withdrawals) {
        setWithdrawals(response.data.withdrawals);
      }
    } catch (err) {
      console.error("Failed to fetch withdrawals:", err);
    }
  };

  const initiateDeposit = async (amount, provider = "mtn", mobileMoneyNumber = null) => {
    try {
      const response = await axios.post(`${API_BASE_URL}/api/wallet/deposit/initiate`, {
        amount,
        provider,
        mobileMoneyNumber,
      });
      return response.data;
    } catch (err) {
      console.error("Deposit initiation error:", err);
      throw err.response?.data || err;
    }
  };

  const initiateWithdrawal = async (amount, mobileMoneyNumber, provider = "mtn") => {
    try {
      const response = await axios.post(`${API_BASE_URL}/api/wallet/withdraw`, {
        amount,
        mobileMoneyNumber,
        provider,
      });
      return response.data;
    } catch (err) {
      console.error("Withdrawal error:", err);
      throw err.response?.data || err;
    }
  };

  const fetchAll = async () => {
    await Promise.all([fetchWallet(), fetchTransactions(), fetchDeposits(), fetchWithdrawals()]);
  };

  useEffect(() => {
    if (user?.phone) {
      fetchAll();
    }
  }, [user?.phone]);

  return {
    wallet,
    transactions,
    deposits,
    withdrawals,
    loading: wallet.loading,
    refetch: fetchAll,
    initiateDeposit,
    initiateWithdrawal,
  };
};

export const WalletBalance = ({ wallet, className = "" }) => {
  if (wallet.loading) {
    return (
      <div className={className}>
        <div style={{ color: "#6b7280" }}>Loading wallet...</div>
      </div>
    );
  }

  return (
    <div className={className} style={{ padding: "16px", backgroundColor: "#f3f4f6", borderRadius: "8px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "8px" }}>
        <span style={{ fontSize: "14px", color: "#6b7280" }}>Available Balance</span>
        <span style={{ fontSize: "24px", fontWeight: "bold", color: "#111827" }}>
          {formatUGX(wallet.availableBalance || 0)}
        </span>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", color: "#9ca3af" }}>
        <span>Total: {formatUGX(wallet.balance || 0)}</span>
        <span>Reserved: {formatUGX(wallet.reservedBalance || 0)}</span>
      </div>
    </div>
  );
};

export const WalletTransactions = ({ transactions, className = "" }) => {
  if (transactions.length === 0) {
    return (
      <div className={className} style={{ padding: "16px", textAlign: "center", color: "#9ca3af" }}>
        No transactions yet
      </div>
    );
  }

  const getStatusColor = (status) => {
    switch (status) {
      case "completed": return "#059669";
      case "pending": return "#d97706";
      case "failed": return "#dc2626";
      case "reversed": return "#7c3aed";
      case "reserved": return "#2563eb";
      default: return "#6b7280";
    }
  };

  const getTypeLabel = (type) => {
    switch (type) {
      case "deposit": return "💰 Deposit";
      case "withdrawal": return "💸 Withdrawal";
      case "purchase": return "🛒 Purchase";
      case "refund": return "↩️ Refund";
      case "reversal": return "↩️ Reversal";
      case "adjustment": return "⚙️ Adjustment";
      default: return type;
    }
  };

  return (
    <div className={className}>
      <div style={{ 
        display: "grid", 
        gridTemplateColumns: "1fr 1fr 1fr auto auto", 
        gap: "8px", 
        padding: "12px 16px", 
        backgroundColor: "#f9fafb", 
        fontWeight: "bold", 
        fontSize: "12px",
        borderBottom: "1px solid #e5e7eb"
      }}>
        <span>Type</span>
        <span>Description</span>
        <span>Amount</span>
        <span>Status</span>
        <span>Date</span>
      </div>
      {transactions.map((txn) => (
        <div key={txn.transactionId || txn.id} style={{ 
          display: "grid", 
          gridTemplateColumns: "1fr 1fr 1fr auto auto", 
          gap: "8px", 
          padding: "12px 16px", 
          borderBottom: "1px solid #e5e7eb",
          fontSize: "13px",
        }}>
          <span>{getTypeLabel(txn.type)}</span>
          <span style={{ color: "#6b7280" }}>{txn.description || txn.type}</span>
          <span style={{ 
            color: ["deposit", "refund"].includes(txn.type) ? "#059669" : "#dc2626",
            fontWeight: "500"
          }}>
            {["deposit", "refund"].includes(txn.type) ? "+" : "-"}{formatUGX(txn.amount)}
          </span>
          <span style={{ color: getStatusColor(txn.status), fontWeight: "500", textTransform: "capitalize" }}>
            {txn.status}
          </span>
          <span style={{ color: "#9ca3af" }}>
            {new Date(txn.createdAt).toLocaleDateString()}
          </span>
        </div>
      ))}
    </div>
  );
};

export const DepositForm = ({ onDeposit, onClose, className = "" }) => {
  const [amount, setAmount] = useState("");
  const [provider, setProvider] = useState("mtn");
  const [mobileMoneyNumber, setMobileMoneyNumber] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const result = await onDeposit({
        amount: parseInt(amount),
        provider,
        mobileMoneyNumber: mobileMoneyNumber || undefined,
      });
      setSuccess(true);
      setTimeout(() => {
        if (onClose) onClose();
      }, 2000);
    } catch (err) {
      setError(err.message || "Failed to initiate deposit");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={className} style={{ padding: "20px", maxWidth: "400px", margin: "auto" }}>
      <h3 style={{ marginBottom: "16px" }}>Deposit to Wallet</h3>
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div>
          <label style={{ display: "block", marginBottom: "4px", fontSize: "14px", fontWeight: "500" }}>
            Amount (UGX)
          </label>
          <input
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="Enter amount (e.g., 50000)"
            required
            min="1000"
            max="10000000"
            style={{ padding: "12px", fontSize: "16px", border: "1px solid #d1d5db", borderRadius: "6px", width: "100%", boxSizing: "border-box" }}
          />
        </div>
        
        <div>
          <label style={{ display: "block", marginBottom: "4px", fontSize: "14px", fontWeight: "500" }}>
            Payment Provider
          </label>
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
            style={{ padding: "12px", fontSize: "16px", border: "1px solid #d1d5db", borderRadius: "6px", width: "100%", boxSizing: "border-box" }}
          >
            <option value="mtn">MTN Mobile Money</option>
            <option value="airtel" disabled>Airtel Money (Coming Soon)</option>
          </select>
        </div>
        
        <div>
          <label style={{ display: "block", marginBottom: "4px", fontSize: "14px", fontWeight: "500" }}>
            Mobile Money Number (Optional)
          </label>
          <input
            type="text"
            value={mobileMoneyNumber}
            onChange={(e) => setMobileMoneyNumber(e.target.value)}
            placeholder="2567XXXXXXXX"
            style={{ padding: "12px", fontSize: "16px", border: "1px solid #d1d5db", borderRadius: "6px", width: "100%", boxSizing: "border-box" }}
          />
          <small style={{ color: "#9ca3af" }}>Defaults to your registered phone number</small>
        </div>

        {error && <div style={{ color: "#dc2626", fontSize: "14px", padding: "8px", backgroundColor: "#fef2f2", borderRadius: "6px" }}>{error}</div>}
        {success && <div style={{ color: "#059669", fontSize: "14px", padding: "8px", backgroundColor: "#f0fdf4", borderRadius: "6px" }}>Deposit initiated successfully!</div>}

        <button
          type="submit"
          disabled={loading || !amount}
          style={{
            padding: "14px",
            fontSize: "16px",
            fontWeight: "600",
            backgroundColor: loading ? "#9ca3af" : "#059669",
            color: "#fff",
            border: "none",
            borderRadius: "6px",
            cursor: loading ? "not-allowed" : "pointer",
          }}
        >
          {loading ? "Processing..." : "Initiate Deposit"}
        </button>
      </form>
      {success && (
        <div style={{ marginTop: "16px", padding: "12px", backgroundColor: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px" }}>
          <strong>Deposit initiated!</strong> Complete the payment on your mobile money app.
          <br />
          <small>You will receive a confirmation when the deposit is processed.</small>
        </div>
      )}
    </div>
  );
};

export const WithdrawalForm = ({ onWithdraw, onClose, availableBalance, className = "" }) => {
  const [amount, setAmount] = useState("");
  const [provider, setProvider] = useState("mtn");
  const [mobileMoneyNumber, setMobileMoneyNumber] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    if (parseInt(amount) > availableBalance) {
      setError(`Insufficient balance. Available: ${formatUGX(availableBalance)}`);
      return;
    }
    setLoading(true);
    try {
      const result = await onWithdraw({
        amount: parseInt(amount),
        mobileMoneyNumber,
        provider,
      });
      setSuccess(true);
      setTimeout(() => {
        if (onClose) onClose();
      }, 2000);
    } catch (err) {
      setError(err.message || "Failed to initiate withdrawal");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={className} style={{ padding: "20px", maxWidth: "400px", margin: "auto" }}>
      <h3 style={{ marginBottom: "16px" }}>Withdraw from Wallet</h3>
      <div style={{ marginBottom: "16px", padding: "12px", backgroundColor: "#f3f4f6", borderRadius: "6px" }}>
        <div style={{ fontSize: "14px", color: "#6b7280" }}>Available Balance</div>
        <div style={{ fontSize: "20px", fontWeight: "bold", color: "#111827" }}>{formatUGX(availableBalance)}</div>
      </div>
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div>
          <label style={{ display: "block", marginBottom: "4px", fontSize: "14px", fontWeight: "500" }}>
            Amount (UGX)
          </label>
          <input
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="Enter amount"
            required
            min="1000"
            max={availableBalance}
            style={{ padding: "12px", fontSize: "16px", border: "1px solid #d1d5db", borderRadius: "6px", width: "100%", boxSizing: "border-box" }}
          />
        </div>
        
        <div>
          <label style={{ display: "block", marginBottom: "4px", fontSize: "14px", fontWeight: "500" }}>
            Payment Provider
          </label>
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
            style={{ padding: "12px", fontSize: "16px", border: "1px solid #d1d5db", borderRadius: "6px", width: "100%", boxSizing: "border-box" }}
          >
            <option value="mtn">MTN Mobile Money</option>
            <option value="airtel" disabled>Airtel Money (Coming Soon)</option>
          </select>
        </div>
        
        <div>
          <label style={{ display: "block", marginBottom: "4px", fontSize: "14px", fontWeight: "500" }}>
            Mobile Money Number
          </label>
          <input
            type="text"
            value={mobileMoneyNumber}
            onChange={(e) => setMobileMoneyNumber(e.target.value)}
            placeholder="2567XXXXXXXX"
            required
            style={{ padding: "12px", fontSize: "16px", border: "1px solid #d1d5db", borderRadius: "6px", width: "100%", boxSizing: "border-box" }}
          />
        </div>

        {error && <div style={{ color: "#dc2626", fontSize: "14px", padding: "8px", backgroundColor: "#fef2f2", borderRadius: "6px" }}>{error}</div>}
        {success && <div style={{ color: "#059669", fontSize: "14px", padding: "8px", backgroundColor: "#f0fdf4", borderRadius: "6px" }}>Withdrawal initiated successfully!</div>}

        <button
          type="submit"
          disabled={loading || !amount || parseInt(amount) > availableBalance}
          style={{
            padding: "14px",
            fontSize: "16px",
            fontWeight: "600",
            backgroundColor: loading || parseInt(amount) > availableBalance ? "#9ca3af" : "#059669",
            color: "#fff",
            border: "none",
            borderRadius: "6px",
            cursor: loading ? "not-allowed" : "pointer",
          }}
        >
          {loading ? "Processing..." : "Initiate Withdrawal"}
        </button>
      </form>
      {success && (
        <div style={{ marginTop: "16px", padding: "12px", backgroundColor: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px" }}>
          <strong>Withdrawal initiated!</strong> Funds reserved. Processing payout...
          <br />
          <small>You will receive a confirmation when the withdrawal is processed.</small>
        </div>
      )}
    </div>
  );
};

export const WalletDashboard = () => {
  const { wallet, transactions, loading, refetch, initiateDeposit, initiateWithdrawal } = useWallet();
  const [showDeposit, setShowDeposit] = useState(false);
  const [showWithdrawal, setShowWithdrawal] = useState(false);

  const handleDeposit = async ({ amount, provider, mobileMoneyNumber }) => {
    await initiateDeposit(amount, provider, mobileMoneyNumber);
    await refetch();
  };

  const handleWithdraw = async ({ amount, provider, mobileMoneyNumber }) => {
    await initiateWithdrawal(amount, mobileMoneyNumber, provider);
    await refetch();
  };

  if (loading) {
    return <div style={{ padding: 20, textAlign: "center" }}>Loading wallet...</div>;
  }

  return (
    <div style={{ padding: 20 }}>
      <div style={{ marginBottom: 16 }}>
        <WalletBalance wallet={wallet} />
      </div>

      <div style={{ display: "flex", gap: 12, marginBottom: 16 }}>
        <button
          onClick={() => setShowDeposit(!showDeposit)}
          style={{
            padding: "10px 16px",
            backgroundColor: "#059669",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            cursor: "pointer",
            fontWeight: "600",
          }}
        >
          {showDeposit ? "Cancel Deposit" : "Deposit"}
        </button>
        <button
          onClick={() => setShowWithdrawal(!showWithdrawal)}
          style={{
            padding: "10px 16px",
            backgroundColor: "#dc2626",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            cursor: "pointer",
            fontWeight: "600",
          }}
        >
          {showWithdrawal ? "Cancel Withdrawal" : "Withdraw"}
        </button>
      </div>

      {showDeposit && (
        <DepositForm onDeposit={handleDeposit} onClose={() => setShowDeposit(false)} />
      )}

      {showWithdrawal && (
        <WithdrawalForm
          onWithdraw={handleWithdraw}
          onClose={() => setShowWithdrawal(false)}
          availableBalance={wallet.availableBalance}
        />
      )}

      <div style={{ marginTop: 24 }}>
        <h4 style={{ marginBottom: 12 }}>Recent Transactions</h4>
        <WalletTransactions transactions={transactions} />
      </div>
    </div>
  );
};