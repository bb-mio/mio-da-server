// The billing key vault (vault/vault.js) and the DA's calls through it (Brandon, 2026-11-24: "Lets use the
// key vault"). The real vault runs in-process against a fake Stripe / Chargebee that records every request.
const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const KEYS = { CREATOR_LAB_STRIPE_KEY: "sk_org_live_ORGKEY000", STRIPE_RK_TME: "rk_live_TMEKEY000", STRIPE_RK_NORTHRESULTS: "rk_live_NRKEY000", CHARGEBEE_API_KEY: "live_CBKEY000000000000000", CHARGEBEE_SITE: "searchie.chargebee.com" };
const secrets = Object.entries(KEYS).filter(([k]) => k !== "CHARGEBEE_SITE").map(([, v]) => v);
let upstream, seen, vault, VAULT, dir;

const listen = (srv) => new Promise((res) => srv.listen(0, "127.0.0.1", () => res(srv.address().port)));
// Raw http (fetch would normalise "..", and these tests must send the exact path).
async function call(method, p, { headers = {}, body } = {}) {
  const u = new URL(VAULT);
  const r = await new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path: p, headers }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
  for (const s of secrets) assert.ok(!r.text.includes(s), `a key leaked in the response to ${method} ${p}`);
  return { ...r, json: (() => { try { return JSON.parse(r.text); } catch { return null; } })() };
}

test.before(async () => {
  seen = [];
  upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, path: req.url })); });
  });
  const up = await listen(upstream);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-"));
  fs.writeFileSync(path.join(dir, "keys.env"), Object.entries(KEYS).map(([k, v]) => `${k}='${v}'`).join("\n") + "\n");
  process.env.VAULT_KEYS = path.join(dir, "keys.env");
  process.env.VAULT_STRIPE_BASE = `http://127.0.0.1:${up}`;
  process.env.VAULT_CB_BASE = `http://127.0.0.1:${up}/cb`;
  const { handle } = require("../vault/vault.js");
  vault = http.createServer(handle);
  VAULT = `http://127.0.0.1:${await listen(vault)}`;
});
test.after(() => { upstream.close(); vault.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const last = () => seen[seen.length - 1];

test("Stripe reads go through with the account's key; the caller's own key is never forwarded", async () => {
  const before = seen.length;
  const r = await call("GET", "/stripe/mio/v1/customers/search?query=email%3A%27a%40b.com%27&limit=1", { headers: { Authorization: "Bearer attacker_key", "Stripe-Version": "2025-09-30.clover" } });
  assert.equal(r.status, 200);
  assert.equal(seen.length, before + 1);
  assert.equal(last().method, "GET");
  assert.equal(last().url, "/v1/customers/search?query=email%3A%27a%40b.com%27&limit=1");
  assert.equal(last().headers.authorization, `Bearer ${KEYS.CREATOR_LAB_STRIPE_KEY}`);
  assert.equal(last().headers["stripe-context"], "acct_1F7REYBNy8nQkqEa");
  await call("GET", "/stripe/tme/v1/charges?limit=3", { headers: { "Stripe-Version": "not a version" } });
  assert.equal(last().headers.authorization, `Bearer ${KEYS.STRIPE_RK_TME}`);
  assert.equal(last().headers["stripe-version"], "2024-06-20", "an invalid version falls back to the account's");
  assert.equal(last().headers["stripe-context"], undefined);
  await call("GET", "/stripe/nr/v1/subscriptions?status=all");
  assert.equal(last().headers.authorization, `Bearer ${KEYS.STRIPE_RK_NORTHRESULTS}`);
});

test("every Stripe write is refused before it reaches Stripe: refunds above all", async () => {
  const before = seen.length;
  for (const [m, p] of [["POST", "/stripe/mio/v1/refunds"], ["POST", "/stripe/tme/v1/charges/ch_1/refund"], ["DELETE", "/stripe/nr/v1/subscriptions/sub_1"], ["PUT", "/stripe/mio/v1/customers/cus_1"], ["PATCH", "/stripe/mio/v1/prices/price_1"]]) {
    const r = await call(m, p, { body: m === "DELETE" ? undefined : "charge=ch_1" });
    assert.equal(r.status, 405, `${m} ${p}`);
    assert.match(r.json.reason, /READ-ONLY/);
  }
  assert.equal(seen.length, before, "nothing reached Stripe");
});

test("Stripe-Context is limited to the Membership.io account and its connected accounts", async () => {
  await call("GET", "/stripe/mio/v1/charges?limit=1", { headers: { "Stripe-Context": "acct_1F7REYBNy8nQkqEa/acct_1ABCDEFabcdef" } });
  assert.equal(last().headers["stripe-context"], "acct_1F7REYBNy8nQkqEa/acct_1ABCDEFabcdef");
  const before = seen.length;
  assert.equal((await call("GET", "/stripe/mio/v1/charges", { headers: { "Stripe-Context": "acct_SOMEOTHER" } })).status, 400);
  assert.equal(seen.length, before);
});

test("Chargebee: reads and the invoice PDF link go through; every other write is refused", async () => {
  await call("GET", "/chargebee/api/v2/customers?email%5Bis%5D=a%40b.com&limit=10");
  assert.equal(last().method, "GET");
  assert.equal(last().url, "/cb/api/v2/customers?email%5Bis%5D=a%40b.com&limit=10");
  assert.equal(last().headers.authorization, `Basic ${Buffer.from(`${KEYS.CHARGEBEE_API_KEY}:`).toString("base64")}`);
  const r = await call("POST", "/chargebee/api/v2/invoices/105041/pdf", { body: "anything=1" });
  assert.equal(r.status, 200);
  assert.deepStrictEqual([last().method, last().url, last().body], ["POST", "/cb/api/v2/invoices/105041/pdf", ""], "the caller's body is dropped");
  const before = seen.length;
  for (const [m, p] of [["POST", "/chargebee/api/v2/invoices/105041/refund"], ["POST", "/chargebee/api/v2/subscriptions/s1/cancel_for_items"], ["DELETE", "/chargebee/api/v2/customers/c1"], ["POST", "/chargebee/api/v2/credit_notes"]]) {
    assert.equal((await call(m, p)).status, 405, `${m} ${p}`);
  }
  assert.equal(seen.length, before);
});

test("odd paths and unknown routes are refused; health shows no keys", async () => {
  const before = seen.length;
  for (const p of ["/stripe/mio/v1/../v1/refunds", "/stripe/mio//v1/charges", "/stripe/mio/v1/%2e%2e/refunds", "/chargebee/api/v2/invoices/1/pdf/..%2frefund", "/stripe/other/v1/charges", "/elsewhere"]) {
    const r = await call("GET", p);
    assert.ok([400, 404].includes(r.status), `${p} → ${r.status}`);
  }
  assert.equal(seen.length, before);
  const h = await call("GET", "/health");
  assert.deepStrictEqual(h.json, { ok: true, readOnly: true, stripe: ["mio", "tme", "nr"], chargebee: true });
});

test("the DA's calls go through the vault when BILLING_VAULT_URL is set, with no key of their own", async () => {
  const saved = { url: process.env.BILLING_VAULT_URL, cb: process.env.CHARGEBEE_API_KEY };
  process.env.BILLING_VAULT_URL = VAULT;
  delete process.env.CHARGEBEE_API_KEY;
  try {
    const bv = require("./billingVault");
    assert.equal(bv.stripeUrl("tme", "/v1/customers?limit=1"), `${VAULT}/stripe/tme/v1/customers?limit=1`);
    assert.equal(bv.hasChargebee(), true);
    // Chargebee client
    const cb = require("./chargebeeClient").createChargebeeClient();
    await cb.findCustomersByEmail("a@b.com");
    assert.equal(last().url, "/cb/api/v2/customers?email%5Bis%5D=a%40b.com&limit=10");
    assert.equal(last().headers.authorization, `Basic ${Buffer.from(`${KEYS.CHARGEBEE_API_KEY}:`).toString("base64")}`, "the vault added the key");
    // Stripe spend
    const ss = require("./stripeSpend");
    const accts = ss.accountsFrom({ BILLING_VAULT_URL: VAULT });
    assert.deepStrictEqual(accts.map((a) => [a.key, a.vault]), [["tme", VAULT], ["nr", VAULT]]);
    await ss.makeApi()(accts[0], "charges?limit=1");
    assert.deepStrictEqual([last().url, last().headers.authorization], ["/v1/charges?limit=1", `Bearer ${KEYS.STRIPE_RK_TME}`]);
    // without the vault: the old direct calls, only with a key
    assert.deepStrictEqual(ss.accountsFrom({ STRIPE_RK_TME: "rk_x" }).map((a) => a.key), ["tme"]);
  } finally {
    if (saved.url === undefined) delete process.env.BILLING_VAULT_URL; else process.env.BILLING_VAULT_URL = saved.url;
    if (saved.cb !== undefined) process.env.CHARGEBEE_API_KEY = saved.cb;
  }
});
