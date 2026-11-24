// billingEnv: billing keys never reach an AI run (Brandon, 2026-11-24: "Heavy, heavy guardrails, strictly
// read only"). Every claude / gemini spawn passes its env through scrubBillingEnv; grok and codex already get
// an allowlisted env. The DA's own billing reads (clientValue, lookup, dataq, dispute) run in node code that
// loads the keys itself, and every write is blocked by egress-proxy/billing-policy.js. The hard boundary is
// read-only keys.
"use strict";
const BILLING_ENV = /STRIPE|CHARGEBEE/i;
function scrubBillingEnv(env) {
  for (const k of Object.keys(env || {})) if (BILLING_ENV.test(k)) delete env[k];
  return env;
}
module.exports = { scrubBillingEnv, BILLING_ENV };
