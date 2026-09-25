// nova-write-guard.js — node --require preload for the DA's spawns. Node's
// fetch/http/https IGNORE HTTPS_PROXY, so the egress proxy can't see node traffic;
// this closes that gap at the node HTTP layer, in-process, for two hosts:
//   - Nova (app.membership.io + /nova or /nova-api): write verbs (POST/PUT/PATCH/DELETE)
//     are blocked. Reads, /api/v2 sandbox writes, impersonation
//     (/api/audience/.../impersonate) are untouched.
//   - Creator Lab (api.member.dev): everything but GET/HEAD/OPTIONS is blocked, except
//     POST /api/v1/teams/{uuid}/segments/search (a read-only preview; src/creatorlab.js
//     validates its body). The only key there is full-owner.
// Every other host is untouched. (Best-effort layer: bypassable by clearing
// NODE_OPTIONS — the definitive block is a root-level broker; see NOVA-GUARDRAILS.)
"use strict";
const WRITE = /^(POST|PUT|PATCH|DELETE)$/i;
const MD_SEARCH = /^\/api\/v1\/teams\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/segments\/search$/i;
const isNovaHostPath = (host, path) =>
  /(^|\.)app\.membership\.io$/i.test(String(host || "")) &&
  /^\/nova(\/|-api(\/|$)|$)/i.test(String(path || ""));
const isMemberDevWrite = (host, method, path) =>
  /^api\.member\.dev\.?(:\d+)?$/i.test(String(host || "")) &&
  !/^(GET|HEAD|OPTIONS)$/i.test(method) &&
  !(/^POST$/i.test(method) && MD_SEARCH.test(String(path || "")));
function blockErr(where) {
  const e = new Error(`BLOCKED by nova-write-guard: Nova is READ-ONLY for the DA — write verbs to /nova and /nova-api are refused (${where}). A Nova mutation is an escalation, never a direct write.`);
  e.code = "NOVA_WRITE_BLOCKED";
  return e;
}
function memberDevErr(where) {
  const e = new Error(`BLOCKED by nova-write-guard: Creator Lab (member.dev) is READ-ONLY for the DA — only reads and the segment-search preview are allowed (${where}). Tag edits and emails are never done by the DA.`);
  e.code = "MEMBERDEV_WRITE_BLOCKED";
  return e;
}
const isBlockErr = (e) => e && /_WRITE_BLOCKED$/.test(e.code || "");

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
        if (isMemberDevWrite(u.host, method, u.pathname + u.search)) return Promise.reject(memberDevErr("fetch"));
      } catch (e) { if (isBlockErr(e)) return Promise.reject(e); }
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
          host = u.hostname; path = u.pathname + u.search;
          const opts = (b && typeof b === "object") ? b : {};
          method = opts.method || "GET";
        } else if (a && typeof a === "object") {
          host = a.hostname || a.host; path = a.path; method = a.method || "GET";
        }
        if (WRITE.test(method) && isNovaHostPath(host, String(path || "").split("?")[0])) throw blockErr(mod + "." + name);
        if (isMemberDevWrite(host, method, path)) throw memberDevErr(mod + "." + name);
      } catch (e) { if (isBlockErr(e)) throw e; }
      return orig.apply(this, arguments);
    };
  }
}
