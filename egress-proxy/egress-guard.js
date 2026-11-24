// egress-guard — local forward proxy for the DA's claude spawns. It MITM-inspects these
// hosts, tool-agnostically (curl, python, anything honoring HTTPS_PROXY; node is
// covered by the nova-write-guard preload):
//   - app.membership.io: BLOCKS write verbs (POST/PUT/PATCH/DELETE) to /nova and
//     /nova-api. Nova is the DA's cross-team read DB; a Nova mutation is always an
//     escalation, never a direct write. Also blocks billing writes (billing-policy.js).
//   - api.member.dev (Creator Lab): BLOCKS everything but GET/HEAD/OPTIONS, except
//     POST /api/v1/teams/{uuid}/segments/search (a read-only preview). The only key
//     there is full-owner, so the DA is read-only by construction.
//   - Billing: api.stripe.com, files.stripe.com and *.chargebee.com are STRICTLY
//     READ-ONLY (billing-policy.js; Brandon, 2026-11-24: "Heavy, heavy guardrails,
//     strictly read only"). Leaf cert certs/billing.crt.
// Every OTHER host is a blind TCP tunnel (no interception, no cert needed).
const net = require("net");
const http = require("http");
const https = require("https");
const fs = require("fs");
const { execFile } = require("child_process");
const { billingVerdict } = require("./billing-policy");

const D = __dirname + "/certs";
const PORT = Number(process.env.EGRESS_PORT || 8899);
const ALERT = process.env.EGRESS_ALERT || "/Users/brandon/nova-tools/da-shims/_alert.sh";
const WRITE = /^(POST|PUT|PATCH|DELETE)$/i;
const NOVA_PATH = /^\/nova(\/|-api(\/|$)|$)/i; // /nova, /nova/*, /nova-api, /nova-api/*
const MD_SEARCH = /^\/api\/v1\/teams\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/segments\/search$/i;
const NOVA_REASON = "Nova is READ-ONLY. Write verbs to /nova and /nova-api are blocked at the network layer. A Nova mutation is an escalation, never a direct write.";
const MD_REASON = "Creator Lab (member.dev) is READ-ONLY for the DA. Only reads and the segment-search preview are allowed. Tag edits and emails are never done by the DA.";

// verdict(host, method, path, headers) → null (pass) or { kind, reason } (block).
const bill = (host, method, path, headers) => {
  const v = billingVerdict({ host, method, path, auth: headers && headers.authorization });
  return v && !v.allow ? { kind: v.kind, reason: v.reason } : null;
};
const RULES = {
  mio: {
    leaf: { key: fs.readFileSync(D + "/leaf.key"), cert: fs.readFileSync(D + "/leaf.crt") },
    verdict: (host, method, path, headers) => (WRITE.test(method || "") && NOVA_PATH.test(String(path || "").split("?")[0]) ? { kind: "nova-write", reason: NOVA_REASON } : bill(host, method, path, headers)),
  },
  memberdev: {
    leaf: { key: fs.readFileSync(D + "/memberdev.key"), cert: fs.readFileSync(D + "/memberdev.crt") },
    // The raw request path must match exactly: no query, no dot segments.
    verdict: (host, method, path) => (!/^(GET|HEAD|OPTIONS)$/i.test(method || "") && !(/^POST$/i.test(method || "") && MD_SEARCH.test(path || "")) ? { kind: "memberdev-write", reason: MD_REASON } : null),
  },
  billing: {
    leaf: { key: fs.readFileSync(D + "/billing.key"), cert: fs.readFileSync(D + "/billing.crt") },
    verdict: bill,
  },
};
const hostOf = (h) => String(h || "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
function ruleFor(host) {
  const h = hostOf(host);
  if (h === "app.membership.io") return "mio";
  if (h === "api.member.dev") return "memberdev";
  if (h === "api.stripe.com" || h === "files.stripe.com" || h === "chargebee.com" || h.endsWith(".chargebee.com")) return "billing";
  return null;
}

const log = (s) => process.stdout.write(new Date().toISOString() + " " + s + "\n");
function block(res, v, via) {
  try { execFile(ALERT, ["write", `egress(${v.kind}:${via})`], () => {}); } catch {}
  res.writeHead(403, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "blocked_by_egress_guard", reason: v.reason }));
}

// HTTPS inspectors: one per rule, each terminating TLS with its own leaf cert. The upstream host is
// the request's Host header (one inspector serves every chargebee subdomain), checked against the rule.
const inspectors = {};
for (const [name, rule] of Object.entries(RULES)) {
  const ins = https.createServer({ key: rule.leaf.key, cert: rule.leaf.cert }, (req, res) => {
    const host = hostOf(req.headers.host);
    if (ruleFor(host) !== name) { res.writeHead(421); return res.end("misdirected request"); }
    const method = req.method, path = req.url;
    const v = rule.verdict(host, method, path, req.headers);
    if (v) { log(`BLOCK ${method} https://${host}${String(path).split("?")[0]} (${v.kind})`); return block(res, v, "https"); }
    const up = https.request({ host, port: 443, method, path, headers: { ...req.headers }, servername: host }, (ur) => {
      res.writeHead(ur.statusCode, ur.headers); ur.pipe(res);
    });
    up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end("egress upstream error: " + e.message); });
    req.pipe(up);
  });
  ins.on("clientError", (_e, sock) => { try { sock.destroy(); } catch {} });
  ins.listen(0, "127.0.0.1");
  inspectors[name] = ins;
}

// Plain-HTTP proxying (absolute-form URLs). Rare; inspect the MITM hosts, forward the rest.
const proxy = http.createServer((req, res) => {
  let u; try { u = new URL(req.url); } catch { res.writeHead(400); return res.end("bad request"); }
  const name = ruleFor(u.hostname);
  if (name) {
    const v = RULES[name].verdict(hostOf(u.hostname), req.method, name === "memberdev" ? u.pathname + u.search : u.pathname, req.headers);
    if (v) { log(`BLOCK ${req.method} ${u.origin}${u.pathname} (${v.kind})`); return block(res, v, "http"); }
  }
  const lib = u.protocol === "https:" ? https : http;
  const up = lib.request(u, { method: req.method, headers: req.headers }, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
  up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end("err " + e.message); });
  req.pipe(up);
});

// Tie two sockets together: when either closes, errors or sits idle, close both. Without this the
// proxy leaked one socket per finished tunnel (pipe() doesn't close the other side on an error or a
// half-close): by 2026-10-28 it held 10,241 open files after 15 days and refused EVERY tunnel at once
// ("Proxy CONNECT aborted"), so DA runs lost Chargebee, HubSpot and every other curl/axios read.
const IDLE_MS = Number(process.env.EGRESS_IDLE_MS || 5 * 60 * 1000);
function link(a, b) {
  const end = () => { try { a.destroy(); } catch {} try { b.destroy(); } catch {} };
  for (const s of [a, b]) { s.on("close", end); s.on("error", end); s.setTimeout(IDLE_MS, end); }
}
let tunnelErrors = 0;

// HTTPS via CONNECT: MITM the inspected hosts (pipe into their local inspector), blind-tunnel the rest.
proxy.on("connect", (req, clientSocket, head) => {
  const [rawHost, portStr] = req.url.split(":");
  const host = hostOf(rawHost);
  const port = Number(portStr) || 443;
  clientSocket.on("error", () => {});
  const name = ruleFor(host);
  if (name) {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const a = inspectors[name].address();
    const toIns = net.connect(a.port, "127.0.0.1", () => {
      if (head && head.length) toIns.write(head);
      clientSocket.pipe(toIns); toIns.pipe(clientSocket);
    });
    link(clientSocket, toIns);
  } else {
    const up = net.connect(port, rawHost, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) up.write(head);
      up.pipe(clientSocket); clientSocket.pipe(up);
    });
    // Say why a tunnel failed (the first few, then every 100th), so the next outage shows in the log.
    up.on("error", (e) => { tunnelErrors++; if (tunnelErrors <= 5 || tunnelErrors % 100 === 0) log(`TUNNEL ERROR ${rawHost}:${port} ${e.code || e.message} (#${tunnelErrors})`); });
    link(clientSocket, up);
  }
});

// Hourly health line: open sockets. A steady climb is a leak; the file limit refuses every tunnel.
setInterval(() => proxy.getConnections((e, n) => { if (!e) log(`health: ${n} open client connections, ${tunnelErrors} tunnel errors so far`); }), 3600 * 1000).unref();

proxy.listen(PORT, "127.0.0.1", () => log(`egress-guard on 127.0.0.1:${PORT}: MITM app.membership.io + api.member.dev + Stripe + Chargebee (Nova, member.dev and billing writes blocked), tunnel everything else`));
