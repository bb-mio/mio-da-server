// billingVault: where the DA's billing reads go (Brandon, 2026-11-24: "Lets use the key vault").
// With BILLING_VAULT_URL set (the cutover), every Stripe and Chargebee call goes to the key vault on
// 127.0.0.1 (vault/vault.js): it holds the keys in a file the DA's user can't read and only does reads, so no
// key is in the DA's .env any more. Without it, the old direct calls with keys from .env.
"use strict";
const url = (env = process.env) => String(env.BILLING_VAULT_URL || "").replace(/\/+$/, "");
const on = (env = process.env) => Boolean(url(env));
// Stripe through the vault: account "mio" (Membership.io, the org key), "tme" or "nr". path: "customers/…?…".
function stripeUrl(acct, path, env = process.env) {
  const p = String(path || "").replace(/^\/+/, "").replace(/^v1\//, "");
  return `${url(env)}/stripe/${acct}/v1/${p}`;
}
const chargebeeBase = (env = process.env) => `${url(env)}/chargebee/api/v2`;
const hasChargebee = (env = process.env) => on(env) || Boolean(env.CHARGEBEE_API_KEY);
module.exports = { on, url, stripeUrl, chargebeeBase, hasChargebee };
