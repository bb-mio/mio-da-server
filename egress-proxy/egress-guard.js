// egress-guard — local forward proxy for the DA's claude spawns. It MITM-inspects
// ONLY app.membership.io and BLOCKS write verbs (POST/PUT/PATCH/DELETE) to /nova and
// /nova-api — tool-agnostically (curl, node fetch, python, anything honoring HTTPS_PROXY),
// closing the node/fetch bypass the curl shim can't see. Every OTHER host is a blind
// TCP tunnel (no interception, no cert needed). Nova is the DA's cross-team read DB;
// a Nova mutation is always an escalation, never a direct write.
const net = require("net");
const http = require("http");
const https = require("https");
const fs = require("fs");
const { execFile } = require("child_process");

const D = __dirname + "/certs";
const LEAF = { key: fs.readFileSync(D + "/leaf.key"), cert: fs.readFileSync(D + "/leaf.crt") };
const PORT = Number(process.env.EGRESS_PORT || 8899);
const ALERT = process.env.EGRESS_ALERT || "/Users/brandon/nova-tools/da-shims/_alert.sh";
const MITM_HOST = "app.membership.io";
const WRITE = /^(POST|PUT|PATCH|DELETE)$/i;
const NOVA_PATH = /^\/nova(\/|-api(\/|$)|$)/i; // /nova, /nova/*, /nova-api, /nova-api/*

const log = (s) => process.stdout.write(new Date().toISOString() + " " + s + "\n");
const isNovaWrite = (method, path) => WRITE.test(method || "") && NOVA_PATH.test(path || "");
function block(res, kind) {
  try { execFile(ALERT, ["write", `egress(nova-write:${kind})`], () => {}); } catch {}
  res.writeHead(403, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "blocked_by_egress_guard", reason: "Nova is READ-ONLY. Write verbs to /nova and /nova-api are blocked at the network layer. A Nova mutation is an escalation, never a direct write." }));
}

// HTTPS inspector: terminates TLS for app.membership.io (leaf cert), inspects each
// request, blocks Nova writes, forwards the rest to the real origin.
const inspector = https.createServer({ key: LEAF.key, cert: LEAF.cert }, (req, res) => {
  const method = req.method, path = req.url;
  if (isNovaWrite(method, path)) { log(`BLOCK ${method} https://${MITM_HOST}${path}`); return block(res, "https"); }
  const up = https.request({ host: MITM_HOST, port: 443, method, path, headers: { ...req.headers }, servername: MITM_HOST }, (ur) => {
    res.writeHead(ur.statusCode, ur.headers); ur.pipe(res);
  });
  up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end("egress upstream error: " + e.message); });
  req.pipe(up);
});
inspector.on("clientError", (_e, sock) => { try { sock.destroy(); } catch {} });
inspector.listen(0, "127.0.0.1");

// Plain-HTTP proxying (absolute-form URLs). Rare; inspect nova, forward the rest.
const proxy = http.createServer((req, res) => {
  let u; try { u = new URL(req.url); } catch { res.writeHead(400); return res.end("bad request"); }
  if (u.hostname === MITM_HOST && isNovaWrite(req.method, u.pathname)) { log(`BLOCK ${req.method} ${req.url}`); return block(res, "http"); }
  const lib = u.protocol === "https:" ? https : http;
  const up = lib.request(u, { method: req.method, headers: req.headers }, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
  up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end("err " + e.message); });
  req.pipe(up);
});

// HTTPS via CONNECT: MITM app.membership.io (pipe into the local inspector), blind-tunnel the rest.
proxy.on("connect", (req, clientSocket, head) => {
  const [host, portStr] = req.url.split(":");
  const port = Number(portStr) || 443;
  clientSocket.on("error", () => {});
  if (host === MITM_HOST) {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const a = inspector.address();
    const toIns = net.connect(a.port, "127.0.0.1", () => {
      if (head && head.length) toIns.write(head);
      clientSocket.pipe(toIns); toIns.pipe(clientSocket);
    });
    toIns.on("error", () => { try { clientSocket.destroy(); } catch {} });
  } else {
    const up = net.connect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) up.write(head);
      up.pipe(clientSocket); clientSocket.pipe(up);
    });
    up.on("error", () => { try { clientSocket.destroy(); } catch {} });
  }
});

proxy.listen(PORT, "127.0.0.1", () => log(`egress-guard on 127.0.0.1:${PORT} — MITM ${MITM_HOST}, BLOCK write verbs to /nova*, tunnel everything else`));
