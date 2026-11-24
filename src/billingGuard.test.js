// The DA's billing access is strictly read-only (Brandon, 2026-11-24). These tests pin the shared rule,
// the node preload, the spawn env, and that no DA code writes to a billing system.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { billingVerdict, keyFromAuth, authOf } = require("../egress-proxy/billing-policy");

const basic = (k) => `Basic ${Buffer.from(`${k}:`).toString("base64")}`;
const LIVE_ORG = "sk_org_live_" + "x".repeat(20), LIVE_RK = "rk_live_" + "x".repeat(20), TEST = "sk_test_" + "x".repeat(20);

test("Stripe: reads pass, every live write is blocked, a test-mode key may write", () => {
  assert.equal(billingVerdict({ host: "api.stripe.com", method: "GET", path: "/v1/charges?limit=3" }).allow, true);
  for (const auth of [basic(LIVE_ORG), `Bearer ${LIVE_ORG}`, basic(LIVE_RK), "", "Bearer junk"]) {
    for (const [method, p] of [["POST", "/v1/refunds"], ["DELETE", "/v1/subscriptions/sub_1"], ["POST", "/v1/subscriptions/sub_1"], ["POST", "/v1/payment_links"], ["PATCH", "/v1/customers/cus_1"]]) {
      const v = billingVerdict({ host: "api.stripe.com", method, path: p, auth });
      assert.equal(v.allow, false, `${method} ${p} with ${auth.slice(0, 12)}`);
      assert.equal(v.kind, "stripe-write");
    }
  }
  assert.equal(billingVerdict({ host: "API.STRIPE.COM.", method: "post", path: "/v1/refunds", auth: basic(LIVE_ORG) }).allow, false, "case and trailing dot");
  assert.equal(billingVerdict({ host: "api.stripe.com:443", method: "POST", path: "/v1/refunds", auth: basic(LIVE_ORG) }).allow, false, "port");
  assert.equal(billingVerdict({ host: "api.stripe.com", method: "POST", path: "/v1/payment_links", auth: basic(TEST) }).allow, true);
  assert.equal(billingVerdict({ host: "files.stripe.com", method: "POST", path: "/v1/files", auth: basic(LIVE_RK) }).allow, false);
});

test("Chargebee: reads and PDF links pass, every other write is blocked, on any chargebee host", () => {
  for (const host of ["searchie.chargebee.com", "searchie-test.chargebee.com", "membershipio.chargebee.com"]) {
    assert.equal(billingVerdict({ host, method: "GET", path: "/api/v2/subscriptions?limit=1" }).allow, true);
    assert.equal(billingVerdict({ host, method: "POST", path: "/api/v2/invoices/105041/pdf" }).allow, true);
    assert.equal(billingVerdict({ host, method: "POST", path: "/api/v2/credit_notes/CN-12/pdf" }).allow, true);
    for (const p of ["/api/v2/subscriptions/s1/cancel_for_items", "/api/v2/invoices/105041/refund", "/api/v2/credit_notes", "/api/v2/invoices/1/pdf/../refund", "/api/v2/invoices/../subscriptions/s1/pdf"]) {
      assert.equal(billingVerdict({ host, method: "POST", path: p }).allow, false, p);
    }
  }
});

test("membership.io production: no billing writes; Nova and other paths are left to their own rules", () => {
  for (const p of ["/api/internal/v2/chargebee/checkout/existing-payment-method", "/api/v2/chargebee/subscription/cancel", "/api/internal/v2/hubs/MPjv/billing-options"]) {
    assert.equal(billingVerdict({ host: "app.membership.io", method: "PUT", path: p }).allow, false, p);
  }
  assert.equal(billingVerdict({ host: "app.membership.io", method: "GET", path: "/api/internal/v2/chargebee/team/invoices/1/pdf-link" }), null);
  assert.equal(billingVerdict({ host: "app.membership.io", method: "POST", path: "/api/v2/hubs" }), null);
  assert.equal(billingVerdict({ host: "fkw.membership.dev", method: "PUT", path: "/api/internal/v2/chargebee/checkout/existing-payment-method" }), null, "dev bills a test Chargebee site");
  assert.equal(billingVerdict({ host: "api.hubapi.com", method: "POST", path: "/crm/v3/objects/notes" }), null);
});

test("auth parsing: Basic, Bearer, Headers objects, arrays and the auth option", () => {
  assert.equal(keyFromAuth(basic(TEST)), TEST);
  assert.equal(keyFromAuth(`Bearer ${LIVE_ORG}`), LIVE_ORG);
  assert.equal(authOf({ Authorization: "Bearer a" }), "Bearer a");
  assert.equal(authOf(new Headers({ authorization: "Bearer b" })), "Bearer b");
  assert.equal(authOf([["Authorization", "Bearer c"]]), "Bearer c");
  assert.equal(keyFromAuth(authOf(null, `${TEST}:`)), TEST);
});

test("node preload: a live Stripe or Chargebee write never leaves the process; reads go through", async () => {
  const { spawnSync } = require("child_process");
  const guard = path.join(__dirname, "..", "egress-proxy", "nova-write-guard.js");
  const script = `
    const https = require("https");
    const out = [];
    const tryFetch = async (label, url, init) => { try { await fetch(url, init); out.push(label + ":sent"); } catch (e) { out.push(label + ":" + (e.code || (e.cause && e.cause.code) || "neterr")); } };
    (async () => {
      await tryFetch("refund", "https://api.stripe.com/v1/refunds", { method: "POST", headers: { Authorization: "Bearer ${LIVE_ORG}" }, body: "charge=ch_1" });
      await tryFetch("cancel", "https://searchie.chargebee.com/api/v2/subscriptions/s1/cancel_for_items", { method: "POST" });
      await tryFetch("planswitch", "https://app.membership.io/api/internal/v2/chargebee/checkout/existing-payment-method", { method: "PUT" });
      try { https.request({ hostname: "api.stripe.com", path: "/v1/subscriptions/sub_1", method: "DELETE", auth: "${LIVE_RK}:" }); out.push("https:sent"); } catch (e) { out.push("https:" + e.code); }
      try { https.request("https://api.stripe.com/v1/refunds", { method: "POST" }); out.push("https2:sent"); } catch (e) { out.push("https2:" + e.code); }
      console.log(JSON.stringify(out));
    })();`;
  const r = spawnSync(process.execPath, ["--require", guard, "-e", script], { encoding: "utf8", timeout: 30000, env: { ...process.env, BILLING_ALERT: "/usr/bin/true" } });
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepStrictEqual(out, ["refund:BILLING_WRITE_BLOCKED", "cancel:BILLING_WRITE_BLOCKED", "planswitch:BILLING_WRITE_BLOCKED", "https:BILLING_WRITE_BLOCKED", "https2:BILLING_WRITE_BLOCKED"]);
});

test("the DA's Claude runs never get a billing key in their environment", () => {
  const { buildSpawnEnv } = require("./mioVaRunner");
  const base = { PATH: "/usr/bin", HOME: "/x", CREATOR_LAB_STRIPE_KEY: "sk_org_live_x", STRIPE_RK_TME: "rk_live_x", STRIPE_RK_NORTHRESULTS: "rk_live_y", MIO_STRIPE_TEST: "sk_test_x", CHARGEBEE_API_KEY: "live_x", CHARGEBEE_SITE: "searchie.chargebee.com", HUBSPOT_TOKEN: "pat" };
  const e = buildSpawnEnv({ base });
  for (const k of ["CREATOR_LAB_STRIPE_KEY", "STRIPE_RK_TME", "STRIPE_RK_NORTHRESULTS", "MIO_STRIPE_TEST", "CHARGEBEE_API_KEY", "CHARGEBEE_SITE"]) assert.equal(e[k], undefined, k);
  assert.equal(e.HUBSPOT_TOKEN, "pat");
});

// A regression net: DA code may only READ billing systems. A new write (axios.post/put/patch/delete or a
// fetch/request with a write method) on a line that names a billing host or key fails this test.
test("no DA code writes to Stripe or Chargebee (except the invoice PDF link)", () => {
  const root = path.join(__dirname);
  const files = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.(c?js|mjs)$/.test(f.name) && !/\.test\.js$/.test(f.name)) files.push(p); } };
  walk(root);
  const BILLING = /api\.stripe\.com|chargebee|CB_SITE|CHARGEBEE_|STRIPE_|stripeApi|stripeGet/i;
  const WRITE = /axios\.(post|put|patch|delete)\s*\(|method\s*:\s*["'`](POST|PUT|PATCH|DELETE)["'`]/;
  const ALLOWED = [/invoices\/\$\{encodeURIComponent\(id\)\}\/pdf/];
  const hits = [];
  for (const f of files) {
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (BILLING.test(line) && WRITE.test(line) && !ALLOWED.some((a) => a.test(line))) hits.push(`${path.relative(root, f)}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepStrictEqual(hits, []);
});

// Every place the DA starts an AI CLI (claude, gemini) must scrub billing keys from its env; grok and codex
// must keep their allowlisted env. A new spawn site without either fails here.
test("every AI CLI spawn scrubs billing keys", () => {
  const root = path.join(__dirname);
  const files = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.js$/.test(f.name) && !/\.test\.js$/.test(f.name)) files.push(p); } };
  walk(root);
  const SPAWN = /spawn(Sync)?\(\s*["'](claude|gemini)["']/;
  const missing = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    if (!SPAWN.test(src)) continue;
    if (!/scrubBillingEnv|buildSpawnEnv\(|envAllow/.test(src)) missing.push(path.relative(root, f));
  }
  assert.deepStrictEqual(missing, []);
  assert.match(fs.readFileSync(path.join(root, "grok.js"), "utf8"), /env: lockedEnv\(\)/);
  assert.match(fs.readFileSync(path.join(root, "codexReviewer.js"), "utf8"), /function cliEnv\(cfg\) \{\n  return \{ PATH: CLI_PATH, HOME/);
});

// Every DA process that loads .env (server, workers, TV feed, scheduled jobs) is guarded, not only AI runs:
// the Stripe keys can create refunds (probe-verified 2026-11-24), so this guard is what stops one.
test("loading src/env.js blocks refunds and every billing write in any DA process (fetch, https, axios)", () => {
  const { spawnSync } = require("child_process");
  const script = `
    require("./src/env");
    const https = require("https"), axios = require("axios");
    const out = [];
    const code = (e) => e.code || (e.cause && e.cause.code) || e.message;
    (async () => {
      try { await fetch("https://api.stripe.com/v1/refunds", { method: "POST", headers: { Authorization: "Bearer sk_org_live_fake" }, body: "charge=ch_1" }); out.push("fetch:sent"); } catch (e) { out.push("fetch:" + code(e)); }
      try { https.request({ hostname: "api.stripe.com", path: "/v1/charges/ch_1/refund", method: "POST" }); out.push("https:sent"); } catch (e) { out.push("https:" + code(e)); }
      try { await axios.post("https://api.stripe.com/v1/refunds", "charge=ch_1", { headers: { Authorization: "Bearer rk_live_fake" } }); out.push("axios:sent"); } catch (e) { out.push("axios:" + code(e)); }
      try { await axios.post("https://searchie.chargebee.com/api/v2/invoices/1/refund", ""); out.push("cb:sent"); } catch (e) { out.push("cb:" + code(e)); }
      console.log(JSON.stringify(out));
    })();`;
  const r = spawnSync(process.execPath, ["-e", script], { cwd: path.join(__dirname, ".."), encoding: "utf8", timeout: 30000, env: { ...process.env, BILLING_ALERT: "/usr/bin/true" } });
  assert.deepStrictEqual(JSON.parse(r.stdout.trim().split("\n").pop()), ["fetch:BILLING_WRITE_BLOCKED", "https:BILLING_WRITE_BLOCKED", "axios:BILLING_WRITE_BLOCKED", "cb:BILLING_WRITE_BLOCKED"]);
});
