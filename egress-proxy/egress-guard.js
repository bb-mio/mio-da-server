// egress-guard — local forward proxy for the DA's claude spawns. It MITM-inspects two
// hosts, tool-agnostically (curl, python, anything honoring HTTPS_PROXY; node is
// covered by the nova-write-guard preload):
//   - app.membership.io: BLOCKS write verbs (POST/PUT/PATCH/DELETE) to /nova and
//     /nova-api. Nova is the DA's cross-team read DB; a Nova mutation is always an
//     escalation, never a direct write.
//   - api.member.dev (Creator Lab): BLOCKS everything but GET/HEAD/OPTIONS, except
//     POST /api/v1/teams/{uuid}/segments/search (a read-only preview). The only key
//     there is full-owner, so the DA is read-only by construction.
// Every OTHER host is a blind TCP tunnel (no interception, no cert needed).
const net = require("net");
const http = require("http");
const https = require("https");
const fs = require("fs");
const { execFile } = require("child_process");

const D = __dirname + "/certs";
const PORT = Number(process.env.EGRESS_PORT || 8899);
const ALERT = process.env.EGRESS_ALERT || "/Users/brandon/nova-tools/da-shims/_alert.sh";
const WRITE = /^(POST|PUT|PATCH|DELETE)$/i;
const NOVA_PATH = /^\/nova(\/|-api(\/|$)|$)/i; // /nova, /nova/*, /nova-api, /nova-api/*
const MD_SEARCH = /^\/api\/v1\/teams\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/segments\/search$/i;

const HOSTS = {
  "app.membership.io": {
    leaf: { key: fs.readFileSync(D + "/leaf.key"), cert: fs.readFileSync(D + "/leaf.crt") },
    blocked: (method, path) => WRITE.test(method || "") && NOVA_PATH.test(path || ""),
    kind: "nova-write",
    reason: "Nova is READ-ONLY. Write verbs to /nova and /nova-api are blocked at the network layer. A Nova mutation is an escalation, never a direct write.",
  },
  "api.member.dev": {
    leaf: { key: fs.readFileSync(D + "/memberdev.key"), cert: fs.readFileSync(D + "/memberdev.crt") },
    // The raw request path must match exactly: no query, no dot segments.
    blocked: (method, path) => !/^(GET|HEAD|OPTIONS)$/i.test(method || "") && !(/^POST$/i.test(method || "") && MD_SEARCH.test(path || "")),
    kind: "memberdev-write",
    reason: "Creator Lab (member.dev) is READ-ONLY for the DA. Only reads and the segment-search preview are allowed. Tag edits and emails are never done by the DA.",
  },
};
const hostOf = (h) => String(h || "").toLowerCase().replace(/\.$/, "");

const log = (s) => process.stdout.write(new Date().toISOString() + " " + s + "\n");
function block(res, rule, via) {
  try { execFile(ALERT, ["write", `egress(${rule.kind}:${via})`], () => {}); } catch {}
  res.writeHead(403, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "blocked_by_egress_guard", reason: rule.reason }));
}

// HTTPS inspectors: one per MITM host. Each terminates TLS with its own leaf cert,
// inspects each request, blocks per the host's rule, forwards the rest to the origin.
const inspectors = {};
for (const [host, rule] of Object.entries(HOSTS)) {
  const ins = https.createServer({ key: rule.leaf.key, cert: rule.leaf.cert }, (req, res) => {
    const method = req.method, path = req.url;
    if (rule.blocked(method, path)) { log(`BLOCK ${method} https://${host}${path}`); return block(res, rule, "https"); }
    const up = https.request({ host, port: 443, method, path, headers: { ...req.headers }, servername: host }, (ur) => {
      res.writeHead(ur.statusCode, ur.headers); ur.pipe(res);
    });
    up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end("egress upstream error: " + e.message); });
    req.pipe(up);
  });
  ins.on("clientError", (_e, sock) => { try { sock.destroy(); } catch {} });
  ins.listen(0, "127.0.0.1");
  inspectors[host] = ins;
}

// Plain-HTTP proxying (absolute-form URLs). Rare; inspect the MITM hosts, forward the rest.
const proxy = http.createServer((req, res) => {
  let u; try { u = new URL(req.url); } catch { res.writeHead(400); return res.end("bad request"); }
  const rule = HOSTS[hostOf(u.hostname)];
  if (rule && rule.blocked(req.method, rule === HOSTS["api.member.dev"] ? u.pathname + u.search : u.pathname)) { log(`BLOCK ${req.method} ${u.origin}${u.pathname}`); return block(res, rule, "http"); }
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
  if (inspectors[host]) {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const a = inspectors[host].address();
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

proxy.listen(PORT, "127.0.0.1", () => log(`egress-guard on 127.0.0.1:${PORT} — MITM ${Object.keys(HOSTS).join(" + ")} (Nova writes + member.dev writes blocked), tunnel everything else`));
