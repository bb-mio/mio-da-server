// billing-guard — blocks every billing WRITE from any DA node process (Brandon, 2026-11-24: "We cannot allow
// refunds to occur remotely under no circumstances"). src/env.js loads it first, so the server, its workers,
// the TV feed and every scheduled job are covered, not only the AI runs (those also get nova-write-guard.js).
// Why it matters: the Stripe org key and the TME / North Results keys can CREATE REFUNDS (probe-verified
// 2026-11-24), the org key even on the creators' connected accounts. Until those keys are changed in Stripe,
// this is what stops a refund. The rule is billing-policy.js: Stripe reads only (a test-mode key may write),
// Chargebee reads plus the invoice / credit-note PDF link, no membership.io billing writes on production.
"use strict";
(function install() {
  if (globalThis.__mioBillingGuard) return;
  globalThis.__mioBillingGuard = true;
  const policy = require("./billing-policy");
  const ALERT = () => process.env.BILLING_ALERT || "/Users/brandon/nova-tools/da-shims/_alert.sh";
  function check(host, method, path, auth, where) {
    const v = policy.billingVerdict({ host, method, path, auth });
    if (!v || v.allow) return null;
    try { require("child_process").execFile(ALERT(), ["write", `process(${v.kind}:${where}) ${String(method).toUpperCase()} ${host}${String(path || "").split("?")[0]} [${process.argv[1] || "node"}]`], () => {}); } catch {}
    const e = new Error(`BLOCKED by billing-guard: ${v.reason} (${where})`);
    e.code = "BILLING_WRITE_BLOCKED";
    return e;
  }
  const userinfo = (u) => (u.username ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` : null);

  if (typeof globalThis.fetch === "function") {
    const orig = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      try {
        const url = typeof input === "string" ? input : (input && (input.url || String(input))) || "";
        const method = (init && init.method) || (input && input.method) || "GET";
        const u = new URL(url, "http://x");
        const e = check(u.hostname, method, u.pathname, policy.authOf((init && init.headers) || (input && input.headers), userinfo(u)), "fetch");
        if (e) return Promise.reject(e);
      } catch (err) { if (err && err.code === "BILLING_WRITE_BLOCKED") return Promise.reject(err); }
      return orig.apply(this, arguments);
    };
  }

  for (const mod of ["http", "https"]) {
    let m; try { m = require(mod); } catch { continue; }
    for (const name of ["request", "get"]) {
      const orig = m[name];
      if (typeof orig !== "function") continue;
      m[name] = function (a, b) {
        try {
          let host, path, method = "GET", headers = null, authOpt = null;
          if (typeof a === "string" || a instanceof URL) {
            const u = new URL(String(a));
            const opts = b && typeof b === "object" ? b : {};
            host = u.hostname; path = u.pathname + u.search; method = opts.method || "GET"; headers = opts.headers || null; authOpt = opts.auth || userinfo(u);
          } else if (a && typeof a === "object") {
            host = a.hostname || a.host; path = a.path; method = a.method || "GET"; headers = a.headers || null; authOpt = a.auth || null;
          }
          const e = check(host, method, path, policy.authOf(headers, authOpt), `${mod}.${name}`);
          if (e) throw e;
        } catch (err) { if (err && err.code === "BILLING_WRITE_BLOCKED") throw err; }
        return orig.apply(this, arguments);
      };
    }
  }
})();
