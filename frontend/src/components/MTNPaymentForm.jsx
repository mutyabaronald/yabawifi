import { API_BASE_URL } from "../config/api";
import { formatUGX } from "./currency";
import React, { useMemo, useState, useEffect } from "react";
import axios from "axios";
import { useNavigate } from "react-router-dom";

const MTNPaymentForm = ({ ownerId, packages = [], ownerPhone = "", ownerWhatsapp = "" }) => {
  const navigate = useNavigate();
  const [phone, setPhone] = useState("");
  const [amount, setAmount] = useState("");
  const [packageName, setPackageName] = useState("");
  const [message, setMessage] = useState("");
  const [referralCode, setReferralCode] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("mtn"); // "mtn" or "wallet"
  const [walletBalance, setWalletBalance] = useState(null);
  const [walletLoading, setWalletLoading] = useState(true);

  const packageOptions = useMemo(
    () =>
      packages.map((p) => {
        // Use customerTotal for roaming-enabled packages, price for non-roaming
        const displayPrice = p.customerTotal !== undefined ? p.customerTotal : p.price;
        const isRoaming = p.roamingEligible === true;
        const serviceFee = p.serviceFee || 0;
        const packagePrice = p.packagePrice || p.price;

        let label = `${p.packageName}`;
        if (isRoaming && serviceFee > 0) {
          label += ` - ${formatUGX(packagePrice)} + ${formatUGX(serviceFee)} fee = ${formatUGX(displayPrice)}`;
        } else {
          label += ` - ${formatUGX(displayPrice)}`;
        }

        return {
          label,
          value: p.packageName,
          price: displayPrice, // Use customerTotal for payment
          packagePrice,
          serviceFee,
          isRoaming,
        };
      }),
    [packages]
  );

  const onSelectPackage = (name) => {
    setPackageName(name);
    const pkg = packageOptions.find((p) => p.value === name);
    if (pkg) setAmount(String(pkg.price)); // Use customerTotal
  };

  // Fetch wallet balance
  useEffect(() => {
    const fetchWalletBalance = async () => {
      try {
        const response = await axios.get(`${API_BASE_URL}/api/wallet/balance`);
        if (response.data) {
          setWalletBalance({
            balance: response.data.balance || 0,
            reservedBalance: response.data.reservedBalance || 0,
            availableBalance: response.data.availableBalance || 0,
            currency: response.data.currency || "UGX",
          });
        }
      } catch (err) {
        console.warn("Failed to fetch wallet balance:", err.message);
        setWalletBalance({ balance: 0, reservedBalance: 0, availableBalance: 0, currency: "UGX" });
      } finally {
        setWalletLoading(false);
      }
    };
    fetchWalletBalance();
  }, []);

  const handlePayment = async (e) => {
    e.preventDefault();
    setMessage("Processing...");

    if (paymentMethod === "wallet") {
      // Wallet payment
      if (!packageName) {
        setMessage("⚠️ Please select a package");
        return;
      }
      if (!walletBalance) {
        setMessage("⚠️ Unable to verify wallet balance");
        return;
      }
      if ((walletBalance.availableBalance || 0) < Number(amount)) {
        setMessage(`⚠️ Insufficient wallet balance. Available: ${walletBalance.availableBalance?.toLocaleString()} UGX`);
        return;
      }

      try {
        const pkg = packageOptions.find((p) => p.value === packageName);
        if (!pkg) {
          setMessage("⚠️ Package not found");
          return;
        }

        const response = await axios.post(`${API_BASE_URL}/api/wallet/purchase`, {
          packageName,
          ownerId,
          packageId: pkg.id, // This would need to be passed from package options
          amount: Number(amount),
          metadata: {
            roamingEligible: pkg.isRoaming,
            packagePrice: pkg.packagePrice,
            serviceFee: pkg.serviceFee,
          },
        });

        if (response.data.success) {
          setMessage(`✅ Purchase successful! Ref: ${response.data.referenceId}. Redirecting to dashboard...`);

          // Refresh wallet balance
          const walletResponse = await axios.get(`${API_BASE_URL}/api/wallet/balance`);
          if (walletResponse.data) {
            setWalletBalance({
              balance: walletResponse.data.balance || 0,
              reservedBalance: walletResponse.data.reservedBalance || 0,
              availableBalance: walletResponse.data.availableBalance || 0,
              currency: walletResponse.data.currency || "UGX",
            });
          }

          localStorage.setItem("phone", phone);
          setTimeout(() => {
            navigate("/dashboard");
          }, 2000);
        } else {
          setMessage("⚠️ Purchase failed.");
        }
      } catch (err) {
        console.error("❌ Wallet Purchase Error:\n", err.response?.data || err.message);
        setMessage("❌ Purchase failed. Check console.");
      }
    } else {
      // MTN payment (existing logic)
      if (!phone) {
        setMessage("⚠️ Please enter your mobile number");
        return;
      }
      if (!packageName) {
        setMessage("⚠️ Please select a package");
        return;
      }

      try {
        const response = await axios.post(`${API_BASE_URL}/api/pay/mtn`, {
          phone,
          amount,
          packageName,
          ownerId,
          referralCode,
          hotspotId: ownerId,
        });

        if (response.data.success) {
          setMessage(`✅ Payment initiated! Ref: ${response.data.referenceId}. Redirecting to dashboard...`);

          // Save receipt
          try {
            await axios.post(`${API_BASE_URL}/api/receipts/save`, {
              phone,
              amount: Number(amount),
              packageName,
              ownerId,
              referralCode,
            });
          } catch (err) {
            console.warn("Receipt save failed (non-blocking)", err.message);
          }

          // Automatically log in the user after successful payment
          localStorage.setItem("phone", phone);

          // Show success message briefly then redirect to dashboard
          setTimeout(() => {
            navigate("/dashboard");
          }, 2000);
        } else {
          setMessage("⚠️ Payment failed.");
        }
      } catch (err) {
        console.error("❌ Payment Error:\n", err.response?.data || err.message);
        setMessage("❌ Payment failed. Check console.");
      }
    }
  };

  return (
    <div style={styles.container}>
      <h2>Pay for WiFi</h2>

      {/* Payment Method Selector */}
      <div style={styles.paymentMethodSelector}>
        <label style={styles.paymentMethodLabel}>Payment Method</label>
        <div style={styles.paymentMethodOptions}>
          <button
            type="button"
            onClick={() => setPaymentMethod("mtn")}
            style={{
              ...styles.paymentMethodOption,
              backgroundColor: paymentMethod === "mtn" ? "#0066cc" : "#f3f4f6",
              color: paymentMethod === "mtn" ? "#fff" : "#374151",
              borderColor: paymentMethod === "mtn" ? "#0066cc" : "#d1d5db",
            }}
          >
            📱 MTN Mobile Money
          </button>
          <button
            type="button"
            onClick={() => setPaymentMethod("wallet")}
            style={{
              ...styles.paymentMethodOption,
              backgroundColor: paymentMethod === "wallet" ? "#059669" : "#f3f4f6",
              color: paymentMethod === "wallet" ? "#fff" : "#374151",
              borderColor: paymentMethod === "wallet" ? "#059669" : "#d1d5db",
            }}
            disabled={walletLoading}
          >
            💰 YabaLink Wallet
            {!walletLoading && walletBalance !== null && (
              <span style={{ marginLeft: "8px", fontSize: "12px", opacity: 0.8 }}>
                ({formatUGX(walletBalance?.availableBalance || 0)} available)
              </span>
            )}
          </button>
        </div>
      </div>

      <form onSubmit={handlePayment} style={styles.form}>
        {packageOptions.length > 0 && (
          <select
            value={packageName}
            onChange={(e) => onSelectPackage(e.target.value)}
            style={styles.input}
            required
          >
            <option value="">Select Package</option>
            {packageOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        )}

        {paymentMethod === "mtn" && (
          <input
            type="text"
            placeholder="Enter mobile number (e.g. 25677...)"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            required
            style={styles.input}
          />
        )}

        <div style={styles.amountDisplay}>
          <label style={styles.amountLabel}>Amount (UGX)</label>
          <input
            type="text"
            value={amount}
            readOnly
            style={{ ...styles.input, backgroundColor: '#f9fafb', fontWeight: 'bold' }}
          />
        </div>
        
        {/* Referral Code Input */}
        <input
          type="text"
          placeholder="Referral Code (Optional)"
          value={referralCode}
          onChange={(e) => setReferralCode(e.target.value)}
          style={styles.input}
        />
        
        <button type="submit" style={styles.button} disabled={walletLoading}>
          {paymentMethod === "wallet" ? "Pay with Wallet" : "Pay with MTN"}
        </button>
      </form>
      {message && <p style={styles.message}>{message}</p>}
      
      {/* Support Contact Section */}
      {(ownerPhone || ownerWhatsapp) && (
        <div style={styles.supportSection}>
          <p style={styles.supportTitle}>Having payment issues? Contact Owner:</p>
          <div style={styles.supportButtons}>
            {ownerPhone && (
              <button 
                onClick={() => window.open(`tel:${ownerPhone}`)}
                style={styles.supportBtn}
              >
                📞 Call
              </button>
            )}
            {ownerWhatsapp && (
              <button 
                onClick={() => window.open(`https://wa.me/${ownerWhatsapp.replace(/[^0-9]/g, '')}`)}
                style={styles.supportBtn}
              >
                💬 WhatsApp
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

const styles = {
  container: {
    padding: 20,
    maxWidth: 400,
    margin: "auto",
    textAlign: "center",
  },
  form: { display: "flex", flexDirection: "column", gap: 10 },
  input: { padding: 10, fontSize: 16 },
  amountDisplay: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 4,
    textAlign: "left",
  },
  amountLabel: {
    fontSize: 14,
    fontWeight: 600,
    color: "#374151",
    width: "100%",
  },
  button: {
    padding: 12,
    fontSize: 18,
    background: "#0066cc",
    color: "#fff",
    border: "none",
  },
  message: { marginTop: 10, fontWeight: "bold" },
  supportSection: {
    marginTop: "20px",
    padding: "15px",
    backgroundColor: "#f8fafc",
    borderRadius: "8px",
    border: "1px solid #e2e8f0",
  },
  supportTitle: {
    fontSize: "14px",
    fontWeight: "600",
    color: "#64748b",
    margin: "0 0 10px 0",
    textAlign: "center",
  },
  supportButtons: {
    display: "flex",
    gap: "10px",
    justifyContent: "center",
  },
  supportBtn: {
    padding: "8px 16px",
    fontSize: "14px",
    fontWeight: "500",
    border: "1px solid #e2e8f0",
    borderRadius: "6px",
    backgroundColor: "var(--surface)",
    color: "#374151",
    cursor: "pointer",
    transition: "all 0.2s",
  },
  paymentMethodSelector: {
    marginBottom: "16px",
    textAlign: "left",
  },
  paymentMethodLabel: {
    display: "block",
    fontSize: "14px",
    fontWeight: "600",
    color: "#374151",
    marginBottom: "8px",
  },
  paymentMethodOptions: {
    display: "flex",
    gap: "8px",
  },
  paymentMethodOption: {
    flex: 1,
    padding: "12px",
    fontSize: "14px",
    fontWeight: "500",
    border: "2px solid",
    borderRadius: "8px",
    cursor: "pointer",
    transition: "all 0.2s",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "8px",
  },
};

export default MTNPaymentForm;