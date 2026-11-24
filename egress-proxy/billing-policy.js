// billing-policy — the DA's billing access is STRICTLY READ-ONLY (Brandon, 2026-11-24: "Heavy,
// heavy guardrails, strictly read only"). One rule, shared by the egress proxy (egress-guard.js) and
// the node preload (nova-write-guard.js); the curl shim mirrors it in bash.
//   - Stripe (api.stripe.com, files.stripe.com): only GET/HEAD/OPTIONS. The one exception is a TEST-mode
//     key (sk_test_/rk_test_, Basic or Bearer auth): test mode never moves real money (the sandbox
//     payment-link builds in mio-va/agent.md). A live key, the org key included, can never write.
//   - Chargebee (*.chargebee.com): only GET/HEAD/OPTIONS, plus POST /api/v2/invoices/{id}/pdf and
//     /api/v2/credit_notes/{id}/pdf (they only return a download link; src/dispute.js).
//   - membership.io production (app.membership.io): no write verb to /api/{internal/}v*/chargebee/*
//     (a plan switch charges the account's card at once) or to a hub's /billing-options.
// Refunds, cancellations, plan changes and payment links on live money are escalations to a person.
"use strict";

const READ = /^(GET|HEAD|OPTIONS)$/i;
const STRIPE_HOSTS = new Set(["api.stripe.com", "files.stripe.com"]);
const CB_PDF = /^\/api\/v2\/(invoices|credit_notes)\/[\w.-]+\/pdf$/;
const MIO_BILLING = /^\/api\/(internal\/)?v\d+\/chargebee(\/|$)|\/billing-options(\/|$)/i;

const REASON = {
  stripe: "Billing is READ-ONLY for the DA: Stripe writes with a live key are blocked (refunds, cancellations, subscription or payment-link changes). Hand a person the steps; a test-mode key may build sandbox links.",
  chargebee: "Billing is READ-ONLY for the DA: Chargebee writes are blocked (refunds, cancellations, plan or invoice changes). Only reads and invoice / credit-note PDF links are allowed. Hand a person the steps.",
  mio: "Billing is READ-ONLY for the DA: membership.io billing writes on production are blocked (plan switches charge the account's card; hub billing options). Hand a person the steps.",
};

const cleanHost = (h) => String(h || "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

// The API key in an Authorization header ("Bearer <key>" or "Basic base64(<key>:)"), or "".
function keyFromAuth(auth) {
  const a = String(auth || "").trim();
  let m = a.match(/^Bearer\s+(\S+)/i);
  if (m) return m[1];
  m = a.match(/^Basic\s+(\S+)/i);
  if (m) { try { return Buffer.from(m[1], "base64").toString("utf8").split(":")[0]; } catch { return ""; } }
  return "";
}
const isTestKey = (k) => /^(sk|rk)_test_/.test(String(k || ""));

// null = not a billing request (other rules may apply); else { allow, kind, reason }.
function billingVerdict({ host, method = "GET", path = "/", auth = "" }) {
  const h = cleanHost(host);
  const p = String(path || "/").split("?")[0].split("#")[0];
  const m = String(method || "GET").toUpperCase();
  if (STRIPE_HOSTS.has(h)) {
    if (READ.test(m)) return { allow: true, kind: "stripe-read" };
    if (isTestKey(keyFromAuth(auth))) return { allow: true, kind: "stripe-test-write" };
    return { allow: false, kind: "stripe-write", reason: REASON.stripe };
  }
  if (h === "chargebee.com" || h.endsWith(".chargebee.com")) {
    if (READ.test(m)) return { allow: true, kind: "chargebee-read" };
    if (m === "POST" && CB_PDF.test(p) && !/\/\.\.?\//.test(p)) return { allow: true, kind: "chargebee-pdf" };
    return { allow: false, kind: "chargebee-write", reason: REASON.chargebee };
  }
  if (h === "app.membership.io" && !READ.test(m) && MIO_BILLING.test(p)) return { allow: false, kind: "mio-billing-write", reason: REASON.mio };
  return null;
}

// The Authorization header of a node request, wherever it was put (headers object, Headers, auth option).
function authOf(headers, authOpt) {
  if (authOpt) return `Basic ${Buffer.from(String(authOpt)).toString("base64")}`;
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get("authorization") || "";
  if (Array.isArray(headers)) { const kv = headers.find((x) => Array.isArray(x) && /^authorization$/i.test(x[0])); return kv ? String(kv[1]) : ""; }
  for (const [k, v] of Object.entries(headers)) if (/^authorization$/i.test(k)) return String(v);
  return "";
}

module.exports = { billingVerdict, keyFromAuth, isTestKey, authOf, REASON };
