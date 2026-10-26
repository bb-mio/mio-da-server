// hubUrl — a hub's live address from its id or hash (Brandon, 2026-10-26: "That should always
// persist because you can resolve the hub's URL with the Hub ID").
//
// Why: the DA told a customer (Diana Mascari, hub 62576) to hide a free price it had never looked
// at, and the screenshot it asked for to check was silently dropped: her page lives on her custom
// subdomain (composerscircle.membership.io) and the screenshot code only knew hub-xxxx hosts. Its
// own instructions even said a cross-team hub's public URL "likely can't" be built. It can.
//
// Source: the hub record from the internal API, read as the hub's owner (owner-read.mjs, GET only):
//   domain (a custom domain, if set) · custom_subdomain_url · subdomain_url (hub-xxxx.membership.io).
// All three serve the hub; the first one set is the address members actually use.
//
// CLI: node src/hubUrl.js <hub id|hash>   → { id, hash, title, url, addresses }
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const OWNER_READ = process.env.OWNER_READ || "/Users/brandon/nova-tools/owner-read.mjs";

// Pure: a hub record's addresses, the one members use first, de-duplicated, no trailing slash.
function addressesOf(hub) {
  const out = [];
  const add = (u) => {
    if (!u) return;
    let s = String(u).trim();
    if (!s) return;
    if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
    s = s.replace(/\/+$/, "");
    if (!out.includes(s)) out.push(s);
  };
  add(hub && hub.domain);
  add(hub && hub.custom_subdomain_url);
  add(hub && hub.subdomain_url);
  return out;
}

// One page of a hub: its address plus a path (or the address alone).
function pageUrl(base, p) {
  if (!p || p === "/") return base;
  return base + (String(p).startsWith("/") ? p : `/${p}`);
}

function runOwnerRead(hub) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "huburl-"));
    execFile(process.execPath, ["--network-family-autoselection-attempt-timeout=5000", OWNER_READ, "--hub", String(hub), "--get", "hubs/{hub}", "--out", dir, "--i-am-authorized"],
      { timeout: 90000, cwd: path.dirname(OWNER_READ), maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        try {
          if (err) throw new Error(`owner-read failed: ${String(stderr || err.message).trim().split("\n").pop().slice(0, 200)}`);
          const line = String(stdout).trim().split("\n").filter((l) => l.trim().startsWith("{")).pop();
          const sum = JSON.parse(line || "{}");
          const file = sum.reads && sum.reads[0] && sum.reads[0].file;
          if (!file) throw new Error(`owner-read returned no hub record${sum.error ? `: ${sum.error}` : ""}`);
          const j = JSON.parse(fs.readFileSync(file, "utf8"));
          resolve(j.data || j);
        } catch (e) { reject(e); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      });
  });
}

const cache = new Map();
// → { id, hash, title, url, addresses, hosts }. Cached per process (a run asks for the same hub often).
async function resolve(hub, { read = runOwnerRead } = {}) {
  const key = String(hub || "").trim();
  if (!key) throw new Error("no hub id or hash given");
  if (cache.has(key)) return cache.get(key);
  const rec = await read(key);
  const addresses = addressesOf(rec);
  if (!addresses.length) throw new Error(`hub ${key}: the hub record has no address`);
  const r = { id: rec.id, hash: rec.hash, title: rec.title, url: addresses[0], addresses, hosts: addresses.map((a) => new URL(a).host) };
  for (const k of [key, r.id, r.hash]) if (k != null) cache.set(String(k), r);
  return r;
}

module.exports = { resolve, addressesOf, pageUrl };

if (require.main === module) {
  const hub = process.argv[2];
  if (!hub) { console.error("usage: node src/hubUrl.js <hub id|hash>"); process.exit(2); }
  resolve(hub)
    .then((r) => { console.log(JSON.stringify({ id: r.id, hash: r.hash, title: r.title, url: r.url, addresses: r.addresses })); process.exit(0); })
    .catch((e) => { console.error(`hubUrl: ${e.message}`); process.exit(1); });
}
