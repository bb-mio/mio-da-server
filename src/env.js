// Loads .env from the project root into process.env (without overriding existing
// values). Required for its side effect by index.js and draftWorker.js.
// Billing writes are blocked in EVERY process that loads .env (Brandon, 2026-11-24: "We cannot allow refunds
// to occur remotely under no circumstances"). Loaded first and without a try: no guard, no DA.
require("../egress-proxy/billing-guard");
const fs = require("fs");
const path = require("path");

try {
  const envPath = path.join(__dirname, "..", ".env");
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const key = m[1];
    const val = m[2].replace(/^["']|["']$/g, "");
    if (process.env[key] === undefined) process.env[key] = val;
  }
} catch {
  /* no .env — rely on the real environment */
}

// Slow network on the Air: Node gives each address only 250ms to connect ("happy eyeballs"), so on
// a congested LAN every attempt times out and fetch/axios fail with an empty-message ETIMEDOUT while
// curl works (2026-09-25, and Rashid's Run DA click on 2026-11-16). Allow 2.5s per address, here and
// in every child process (workers and the DA's own node scripts inherit NODE_OPTIONS).
const ATTEMPT_MS = 2500;
const net = require("net");
if (net.setDefaultAutoSelectFamilyAttemptTimeout && net.getDefaultAutoSelectFamilyAttemptTimeout() < ATTEMPT_MS) net.setDefaultAutoSelectFamilyAttemptTimeout(ATTEMPT_MS);
if (!/network-family-autoselection-attempt-timeout/.test(process.env.NODE_OPTIONS || "")) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--network-family-autoselection-attempt-timeout=${ATTEMPT_MS}`].filter(Boolean).join(" ");
}

module.exports = {};
