// clientRegistry — the Enterprise / VIP / Mastermind / High-Value clients, read from the team's
// canvas (F0CBGTX9HB7, "Enterprise/VIP Customers"), so the DA knows who matters and who works for
// whom (Brandon, 2026-10-27: "identifying if the client is a team member/assistant for an existing
// member i.e. Shana is a community manager for Matthias Barker and therefore the ticket is marked as
// with caution high spend").
//
// The bot downloads the canvas (files.info → url_private_download, bot token, files:read) and keeps
// a parsed copy in data/client-registry.json, refreshed every CLIENT_REGISTRY_TTL_H hours (6). If the
// download fails, the last copy is used. Read-only.
//
//   node src/clientRegistry.js refresh            download and parse the canvas now
//   node src/clientRegistry.js who <email>        the client an email is listed under
//   node src/clientRegistry.js mentions "<text>"  clients named in a piece of text (typos allowed)
require("./env");
const fs = require("fs");
const path = require("path");

const CANVAS_ID = process.env.CLIENT_CANVAS_ID || "F0CBGTX9HB7";
const FILE = process.env.CLIENT_REGISTRY_FILE || path.join(__dirname, "..", "data", "client-registry.json");
const TTL_MS = Number(process.env.CLIENT_REGISTRY_TTL_H || 6) * 3600e3;

const TIERS = [[/^enterprise/i, "Enterprise"], [/^vip/i, "VIP"], [/^mastermind/i, "Mastermind"], [/^high-value/i, "High-Value"]];
const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "hotmail.com", "outlook.com", "live.com", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "protonmail.com", "proton.me", "gmx.com", "comcast.net", "att.net", "verizon.net", "shaw.ca", "rogers.com", "sbcglobal.net", "hotmail.co.uk", "yahoo.co.uk", "btinternet.com"]);
const OURS = /(^|\.)(membership\.io|searchie\.io|searchie\.com)$/i;

const decode = (s) => String(s || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const domainOf = (email) => String(email || "").toLowerCase().split("@")[1] || "";
const companyDomain = (d) => (d && !FREE_MAIL.has(d) && !OURS.test(d) ? d : null);

// "Hyper Martial Arts (Roland Osborne, Jordan)" → names a ticket might use for this client. Multi-word
// names match with typos allowed; a single word only when it's distinctive (8+ letters), exactly.
function aliasesOf(name) {
  const out = [];
  const main = name.replace(/\([^)]*\)/g, " ").replace(/^\s*(dr|mr|mrs|ms)\.?\s+/i, "").replace(/\s+/g, " ").trim();
  if (main) out.push(main);
  for (const m of name.matchAll(/\(([^)]*)\)/g)) {
    if (/^[a-z]/.test(m[1].trim())) continue; // "(same business as Shanna)", "(email not found)"
    for (const part of m[1].split(/,\s*/)) out.push(part.replace(/^\s*(dr|mr|mrs|ms)\.?\s+/i, "").trim());
  }
  return [...new Set(out)].filter((a) => {
    const words = tokens(a);
    if (GREETING.test(words[0] || "")) return false; // "Hey Tony": see strictAliasesOf
    return words.length >= 2 || (words.length === 1 && words[0].length >= 8);
  });
}

// A business named like a greeting ("Hey Tony", Matt Diamante's) only matches written exactly,
// mid-sentence and not followed by a comma, so "Hey Tony, quick question" stays a greeting.
const GREETING = /^(hey|hi|hello|dear)$/;
function strictAliasesOf(name) {
  const all = [name.replace(/\([^)]*\)/g, " ").trim(), ...[...name.matchAll(/\(([^)]*)\)/g)].flatMap((m) => m[1].split(/,\s*/))].map((s) => s.trim());
  return [...new Set(all)].filter((a) => GREETING.test(tokens(a)[0] || "") && tokens(a).length >= 2);
}
function strictHit(raw, alias) {
  const re = new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
  for (const m of raw.matchAll(re)) {
    const before = raw.slice(0, m.index).split("\n").pop();
    const after = raw.slice(m.index + alias.length);
    if (/\S/.test(before) && !/^\s*[,!:]/.test(after)) return alias.toLowerCase();
  }
  return null;
}

// Pure: canvas HTML → clients. Each h1 starts a tier; each table row under it is a client.
function parseCanvasHtml(html) {
  const clients = [];
  const parts = String(html || "").split(/<h1[^>]*>/i).slice(1);
  for (const part of parts) {
    const title = decode(part.slice(0, part.indexOf("</h1>")));
    const tier = (TIERS.find(([re]) => re.test(title)) || [])[1];
    if (!tier) continue;
    for (const table of part.match(/<table[\s\S]*?<\/table>/gi) || []) {
      const rows = (table.match(/<tr[\s\S]*?<\/tr>/gi) || []).map((tr) => (tr.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || []).map(decode));
      if (rows.length < 2) continue;
      const head = rows[0];
      const emailCol = head.findIndex((h) => /email/i.test(h));
      const chanCol = head.findIndex((h) => /slack/i.test(h));
      for (const cells of rows.slice(1)) {
        const name = cells[0];
        if (!name) continue;
        const emails = [];
        for (const m of String(cells[emailCol] || "").matchAll(/([\w.+'-]+@[\w-]+(?:\.[\w-]+)+)(?:\s*\(([^)]+)\))?/g)) emails.push({ email: m[1].toLowerCase(), role: m[2] ? m[2].trim() : null });
        // An assistant's own domain ("shana@beengaging.com (VA)") is their agency's, not the client's.
        const domains = [...new Set(emails.filter((e) => !e.role || /owner/i.test(e.role)).map((e) => companyDomain(domainOf(e.email))).filter(Boolean))];
        const note = head.map((h, i) => (i && i !== emailCol && cells[i] ? `${h}: ${cells[i]}` : null)).filter(Boolean).join(" · ");
        const slackChannel = chanCol >= 0 ? (String(cells[chanCol] || "").match(/\bC[A-Z0-9]{8,}\b/) || [])[0] || null : null;
        clients.push({ name, tier, aliases: aliasesOf(name), strictAliases: strictAliasesOf(name), emails, domains, slackChannel, note: note.slice(0, 400) });
      }
    }
  }
  return clients;
}

async function download({ token = process.env.SLACK_BOT_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) throw new Error("SLACK_BOT_TOKEN not set");
  const auth = { Authorization: `Bearer ${token}` };
  const info = await (await fetchImpl(`https://slack.com/api/files.info?file=${CANVAS_ID}`, { headers: auth, signal: AbortSignal.timeout(15000) })).json();
  if (!info.ok) throw new Error(`canvas files.info: ${info.error}`);
  const r = await fetchImpl(info.file.url_private_download, { headers: auth, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`canvas download: HTTP ${r.status}`);
  return r.text();
}

let cache = null;
function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { cache = { fetchedAt: 0, clients: [] }; }
  return cache;
}

// Refresh when stale; a failed download keeps the last copy (and says so in .error).
async function ensureFresh({ force = false, now = Date.now(), downloadImpl = download, log = () => {} } = {}) {
  const cur = load();
  if (!force && cur.clients.length && now - cur.fetchedAt < TTL_MS) return cur;
  try {
    const clients = parseCanvasHtml(await downloadImpl());
    if (!clients.length) throw new Error("no client rows found on the canvas");
    cache = { fetchedAt: now, canvas: CANVAS_ID, clients };
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(cache, null, 1));
  } catch (e) {
    log(`client registry refresh failed (${e.message}); using the copy from ${cur.fetchedAt ? new Date(cur.fetchedAt).toISOString() : "never"}`);
    cache = { ...cur, error: e.message };
  }
  return cache;
}

// The client an email is listed under (and the role written next to it, e.g. "VA").
function byEmail(email, reg = load()) {
  const e = String(email || "").toLowerCase();
  for (const c of reg.clients) {
    const hit = c.emails.find((x) => x.email === e);
    if (hit) return { client: c, role: hit.role };
  }
  return null;
}

// Clients whose company email domain matches (gmail and the like never match).
function byDomain(email, reg = load()) {
  const d = companyDomain(domainOf(email));
  return d ? reg.clients.filter((c) => c.domains.includes(d)) : [];
}

// ---- name matching with typos ("Matthais Barker" is Matthias Barker) ----
function tokens(s) {
  return String(s || "").toLowerCase().replace(/[’']s\b/g, "").replace(/[^a-z0-9@.\s-]/g, " ").replace(/[.-]/g, " ").split(/\s+/).filter(Boolean);
}
// Optimal string alignment distance (a swap of two neighbouring letters counts as one edit).
function osa(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
const wordMatch = (want, got) => want === got || (want.length >= 5 && got.length >= 5 && osa(want, got) <= 1);

// Pure: clients named in a text, by name (typos allowed on longer words), company domain, or listed
// email. Returns [{ client, matched, snippet }].
function mentions(text, reg = load()) {
  const raw = String(text || "");
  const words = tokens(raw);
  const lower = raw.toLowerCase();
  const out = [];
  for (const c of reg.clients) {
    let matched = null;
    for (const alias of c.aliases) {
      const a = tokens(alias);
      for (let i = 0; i + a.length <= words.length && !matched; i++) {
        if (a.length === 1 ? words[i] === a[0] : a.every((w, k) => wordMatch(w, words[i + k]))) matched = words.slice(i, i + a.length).join(" ");
      }
      if (matched) break;
    }
    for (const a of c.strictAliases || []) if (!matched) matched = strictHit(raw, a);
    if (!matched) matched = c.domains.find((d) => new RegExp(`(^|[^a-z0-9-])${d.replace(/\./g, "\\.")}($|[^a-z0-9-])`).test(lower)) || null;
    if (!matched) matched = (c.emails.find((e) => lower.includes(e.email)) || {}).email || null;
    if (!matched) continue;
    const at = Math.max(0, lower.indexOf(matched.split(" ")[0]));
    out.push({ client: c, matched, snippet: raw.slice(Math.max(0, at - 50), at + 90).replace(/\s+/g, " ").trim() });
  }
  return out;
}

// A client's Slack Connect channel id (the canvas's "Slack channel" column; older saved copies only
// have it in the note).
const channelOf = (c) => c.slackChannel || (String(c.note || "").match(/Slack channel: #?(C[A-Z0-9]{8,})/) || [])[1] || null;
// The Enterprise clients' channels, for src/enterpriseWatch.js.
function enterpriseChannels(reg = load()) {
  return reg.clients.filter((c) => c.tier === "Enterprise" && channelOf(c)).map((c) => ({ channel: channelOf(c), client: c }));
}
// Every client channel on the canvas, any tier: none of these may ever be written to.
function clientChannelIds(reg = load()) {
  return [...new Set(reg.clients.map(channelOf).filter(Boolean))];
}

module.exports = { parseCanvasHtml, aliasesOf, ensureFresh, load, byEmail, byDomain, mentions, osa, tokens, companyDomain, domainOf, enterpriseChannels, clientChannelIds, FREE_MAIL, CANVAS_ID };

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = rest.join(" ");
  (async () => {
    const reg = await ensureFresh({ force: cmd === "refresh", log: console.error });
    if (cmd === "refresh") {
      const n = {};
      for (const c of reg.clients) n[c.tier] = (n[c.tier] || 0) + 1;
      console.log(`${reg.clients.length} clients from canvas ${CANVAS_ID}: ${Object.entries(n).map(([k, v]) => `${v} ${k}`).join(", ")}${reg.error ? ` (⚠️ ${reg.error}; old copy kept)` : ""}`);
    } else if (cmd === "who") {
      const hit = byEmail(arg, reg);
      const dom = byDomain(arg, reg);
      if (hit) console.log(`${arg} is listed under ${hit.client.name} (${hit.client.tier})${hit.role ? `, as ${hit.role}` : ""}`);
      else if (dom.length) console.log(`${arg} isn't listed, but shares a company domain with ${dom.map((c) => `${c.name} (${c.tier})`).join(", ")}`);
      else console.log(`${arg} isn't on the canvas.`);
    } else if (cmd === "mentions") {
      const m = mentions(arg, reg);
      console.log(m.length ? m.map((x) => `${x.client.name} (${x.client.tier}) via "${x.matched}"`).join("\n") : "No client named.");
    } else {
      console.log('usage: node src/clientRegistry.js refresh | who <email> | mentions "<text>"');
      process.exit(2);
    }
    process.exit(0);
  })().catch((e) => { console.error(`clientRegistry: ${e.message}`); process.exit(1); });
}
