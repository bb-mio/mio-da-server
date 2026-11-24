// vault.js: the DA's billing key vault (Brandon, 2026-11-24: "Lets use the key vault").
//
// Why: the Stripe keys can CREATE REFUNDS and Brandon can't change their scope, and the DA's AI runs as the
// same macOS user as the DA, so anything in its .env is one `cat` away from a prompt-injected run. Here the
// keys live in a file only the hidden user _miovault can read (/usr/local/miovault/keys.env, 400), this code
// and its node binary are root-owned, and the service is a root-installed LaunchDaemon. Reaching the keys, or
// changing what this code allows, needs the admin password.
//
// What it does: billing READS, nothing else, by its own code (not by trusting the caller):
//   GET|HEAD /stripe/<mio|tme|nr>/v1/...  → api.stripe.com with that account's key (mio = the org key, pinned
//                                           to the Membership.io account acct_1F7REYBNy8nQkqEa)
//   GET|HEAD /chargebee/api/v2/...         → the Chargebee site with its key
//   POST /chargebee/api/v2/(invoices|credit_notes)/<id>/pdf   (a download link; no body is forwarded)
//   GET /health                            → which accounts have a key (never the keys)
// Everything else is refused before a key is touched. The caller's own headers and bodies are never
// forwarded, apart from a validated Stripe-Version and (for mio) a Stripe-Context inside the platform.
// Listens on 127.0.0.1 only. Logs method, path (no query), status and time.
"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");

const PORT = Number(process.env.VAULT_PORT || 8897);
const KEYS_FILE = process.env.VAULT_KEYS || "/usr/local/miovault/keys.env";
const MIO_ACCT = "acct_1F7REYBNy8nQkqEa";

function loadKeys(file) {
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}
const K = loadKeys(KEYS_FILE);
const CB_SITE = (() => { const s = K.CHARGEBEE_SITE || "searchie.chargebee.com"; return s.includes(".") ? s : `${s}.chargebee.com`; })();
// Upstreams are fixed here; the overrides exist for the tests and can only be set by root (the daemon's plist).
const STRIPE_BASE = process.env.VAULT_STRIPE_BASE || "https://api.stripe.com";
const CB_BASE = process.env.VAULT_CB_BASE || `https://${CB_SITE}`;

const STRIPE = {
  mio: { key: K.CREATOR_LAB_STRIPE_KEY, version: "2025-09-30.clover", context: MIO_ACCT, contextOk: /^acct_1F7REYBNy8nQkqEa(\/acct_[A-Za-z0-9]{6,40})?$/ },
  tme: { key: K.STRIPE_RK_TME, version: "2024-06-20" },
  nr: { key: K.STRIPE_RK_NORTHRESULTS, version: "2024-06-20" },
};
const CB_KEY = K.CHARGEBEE_API_KEY;

const READ = new Set(["GET", "HEAD"]);
const CB_PDF = /^\/api\/v2\/(invoices|credit_notes)\/[A-Za-z0-9_-]+\/pdf$/;
const BAD_PATH = /\.\.|\/\/|%2e|%2f|%5c|\\|%00/i;
const VERSION_OK = /^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/;

const log = (s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);
function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
const refuse = (res, status, reason) => send(res, status, { error: "refused_by_billing_vault", reason });

function forward(req, res, url, headers, method, done) {
  const u = new URL(url);
  const lib = u.protocol === "https:" ? https : http;
  const up = lib.request(u, { method, headers: { ...headers, "user-agent": "mio-billing-vault" }, timeout: 60000 }, (ur) => {
    const h = {};
    for (const k of ["content-type", "content-length", "request-id", "stripe-version"]) if (ur.headers[k]) h[k] = ur.headers[k];
    res.writeHead(ur.statusCode, h);
    ur.pipe(res);
    ur.on("end", () => done(ur.statusCode));
  });
  up.on("timeout", () => up.destroy(new Error("upstream timeout")));
  up.on("error", (e) => { if (!res.headersSent) refuse(res, 502, `upstream error: ${e.code || e.message}`); done(502); });
  up.end(); // no request body is ever forwarded
}

function handle(req, res) {
  const t0 = Date.now();
  const raw = String(req.url || "/").split("?")[0];
  const search = String(req.url || "").includes("?") ? `?${String(req.url).split("?").slice(1).join("?")}` : "";
  const method = String(req.method || "").toUpperCase();
  const done = (status) => log(`${method} ${raw} ${status} ${Date.now() - t0}ms`);
  req.resume(); // a request body is read and dropped, never forwarded

  if (BAD_PATH.test(raw)) { refuse(res, 400, "bad path"); return done(400); }
  if (raw === "/health") {
    send(res, 200, { ok: true, readOnly: true, stripe: Object.keys(STRIPE).filter((a) => STRIPE[a].key), chargebee: Boolean(CB_KEY) });
    return done(200);
  }
  let m = raw.match(/^\/stripe\/(mio|tme|nr)(\/v1\/[A-Za-z0-9_\/.-]*)$/);
  if (m) {
    if (!READ.has(method)) { refuse(res, 405, "Billing is READ-ONLY: the vault only sends Stripe GET requests. Refunds, cancellations and any other change are done by a person in the Stripe dashboard."); return done(405); }
    const a = STRIPE[m[1]];
    if (!a.key) { refuse(res, 503, `no Stripe key for ${m[1]} in the vault`); return done(503); }
    const headers = { authorization: `Bearer ${a.key}` };
    const v = req.headers["stripe-version"];
    headers["stripe-version"] = v && VERSION_OK.test(v) ? v : a.version;
    if (a.context) {
      const c = req.headers["stripe-context"];
      if (c && !a.contextOk.test(c)) { refuse(res, 400, "Stripe-Context must be the Membership.io account or one of its connected accounts"); return done(400); }
      headers["stripe-context"] = c || a.context;
    }
    return forward(req, res, `${STRIPE_BASE}${m[2]}${search}`, headers, method, done);
  }
  m = raw.match(/^\/chargebee(\/api\/v2\/[A-Za-z0-9_\/.-]*)$/);
  if (m) {
    const pdf = method === "POST" && CB_PDF.test(m[1]);
    if (!READ.has(method) && !pdf) { refuse(res, 405, "Billing is READ-ONLY: the vault only sends Chargebee GET requests (and the invoice / credit-note PDF link). Refunds, cancellations and any other change are done by a person in Chargebee."); return done(405); }
    if (!CB_KEY) { refuse(res, 503, "no Chargebee key in the vault"); return done(503); }
    const headers = { authorization: `Basic ${Buffer.from(`${CB_KEY}:`).toString("base64")}`, ...(pdf ? { "content-length": "0" } : {}) };
    return forward(req, res, `${CB_BASE}${m[1]}${pdf ? "" : search}`, headers, pdf ? "POST" : method, done);
  }
  refuse(res, 404, "unknown route: use /stripe/<mio|tme|nr>/v1/... or /chargebee/api/v2/...");
  return done(404);
}

if (require.main === module) {
  const server = http.createServer(handle);
  server.on("clientError", (_e, sock) => { try { sock.destroy(); } catch {} });
  server.listen(PORT, "127.0.0.1", () => log(`billing vault on 127.0.0.1:${PORT}: READ-ONLY; stripe ${Object.keys(STRIPE).filter((a) => STRIPE[a].key).join(", ") || "none"}; chargebee ${CB_KEY ? "yes" : "no"}`));
}

module.exports = { handle, loadKeys };
