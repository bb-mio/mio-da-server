// nova-write-guard.js — node --require preload for the DA's spawns. Node's
// fetch/http/https IGNORE HTTPS_PROXY, so the egress proxy can't see node traffic;
// this closes that gap by blocking write verbs (POST/PUT/PATCH/DELETE) to Nova
// (app.membership.io + /nova or /nova-api) at the node HTTP layer, in-process.
// Reads, /api/v2 sandbox writes, impersonation (/api/audience/.../impersonate), and
// every other host are untouched. (Best-effort layer: bypassable by clearing
// NODE_OPTIONS — the definitive block is a root-level broker; see NOVA-GUARDRAILS.)
"use strict";
const WRITE = /^(POST|PUT|PATCH|DELETE)$/i;
const isNovaHostPath = (host, path) =>
  /(^|\.)app\.membership\.io$/i.test(String(host || "")) &&
  /^\/nova(\/|-api(\/|$)|$)/i.test(String(path || ""));
function blockErr(where) {
  const e = new Error(`BLOCKED by nova-write-guard: Nova is READ-ONLY for the DA — write verbs to /nova and /nova-api are refused (${where}). A Nova mutation is an escalation, never a direct write.`);
  e.code = "NOVA_WRITE_BLOCKED";
  return e;
}

// fetch (undici / global)
try {
  if (typeof globalThis.fetch === "function") {
    const orig = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      try {
        const url = typeof input === "string" ? input : (input && (input.url || String(input))) || "";
        const method = (init && init.method) || (input && input.method) || "GET";
        const u = new URL(url, "http://x");
        if (WRITE.test(method) && isNovaHostPath(u.hostname, u.pathname)) return Promise.reject(blockErr("fetch"));
      } catch (e) { if (e && e.code === "NOVA_WRITE_BLOCKED") return Promise.reject(e); }
      return orig.apply(this, arguments);
    };
  }
} catch {}

// http/https request + get
for (const mod of ["http", "https"]) {
  let m; try { m = require(mod); } catch { continue; }
  for (const name of ["request", "get"]) {
    const orig = m[name];
    if (typeof orig !== "function") continue;
    m[name] = function (a, b) {
      try {
        let host, path, method = "GET";
        if (typeof a === "string" || a instanceof URL) {
          const u = new URL(String(a));
          host = u.hostname; path = u.pathname;
          const opts = (b && typeof b === "object") ? b : {};
          method = opts.method || "GET";
        } else if (a && typeof a === "object") {
          host = a.hostname || a.host; path = a.path; method = a.method || "GET";
        }
        if (WRITE.test(method) && isNovaHostPath(host, path)) throw blockErr(mod + "." + name);
      } catch (e) { if (e && e.code === "NOVA_WRITE_BLOCKED") throw e; }
      return orig.apply(this, arguments);
    };
  }
}
