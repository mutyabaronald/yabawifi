import React from "react";
import { Link } from "react-router-dom";

const LegalFooter = () => {
  const currentYear = new Date().getFullYear();

  return (
    <footer style={styles.footer} role="contentinfo">
      <nav style={styles.nav} aria-label="Legal and policy links">
        <Link to="/legal/terms" style={styles.link}>Terms of Use</Link>
        <span style={styles.separator} aria-hidden="true">·</span>
        <Link to="/legal/privacy" style={styles.link}>Privacy Policy</Link>
        <span style={styles.separator} aria-hidden="true">·</span>
        <Link to="/legal/acceptable-use" style={styles.link}>Acceptable Use Policy</Link>
        <span style={styles.separator} aria-hidden="true">·</span>
        <Link to="/legal/refunds" style={styles.link}>Refund and Cancellation Policy</Link>
        <span style={styles.separator} aria-hidden="true">·</span>
        <Link to="/legal/contact" style={styles.link}>Contact Support</Link>
      </nav>
      <p style={styles.copyright}>
        © {currentYear} YabaLink. All rights reserved.
      </p>
      <p style={styles.note}>
        These policies are initial operational drafts and are subject to legal review.
      </p>
    </footer>
  );
};

const styles = {
  footer: {
    padding: "24px 16px",
    textAlign: "center",
    backgroundColor: "var(--n13, #0b1220)",
    color: "var(--n2, #e5e7eb)",
    borderTop: "1px solid var(--stroke, #1f2937)",
    marginTop: "auto",
  },
  nav: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: "8px 16px",
    marginBottom: "12px",
    fontSize: "13px",
  },
  link: {
    color: "var(--accent, #2563eb)",
    textDecoration: "none",
    fontWeight: 500,
    transition: "color 0.2s",
  },
  separator: {
    color: "var(--n8, #6b7280)",
    userSelect: "none",
  },
  copyright: {
    margin: "8px 0 4px",
    fontSize: "12px",
    color: "var(--n8, #6b7280)",
  },
  note: {
    margin: 0,
    fontSize: "11px",
    color: "var(--n8, #6b7280)",
    opacity: 0.8,
  },
};

export default LegalFooter;