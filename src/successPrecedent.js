// successPrecedent — how Karleigh and Paulina (customer success) handled this kind of request before,
// from their own Slack messages (Brandon, 2026-10-27: customer success tasks "should be outsourced into
// slack/past messaging from Karleigh/Paulina"; the DA follows their precedent and suggests outreach).
//
// For a customer success request (requestKind.js), the DA's prompt gets their past messages on the
// topic, newest first with links, before it starts: what they offered, what they asked the customer,
// how they said it. The DA follows that, never invents prices, discounts or offers, and ends with a
// "Suggested outreach" line naming who to loop in (it doesn't tag anyone).
//
// Reads Slack search (SLACK_USER_TOKEN, search:read) for messages FROM the two of them, in channels
// only: DMs and group DMs are dropped. Read-only.
//
//   node src/successPrecedent.js "<topic words>"   their messages on it (for the DA mid-run)
require("./env");

const PEOPLE = [
  { name: "Karleigh", id: process.env.SUCCESS_KARLEIGH_ID || "U044W8RLJ0K" },
  { name: "Paulina", id: process.env.SUCCESS_PAULINA_ID || "U01C2V325TR" },
];
const DAYS = Number(process.env.SUCCESS_PRECEDENT_DAYS || 540);

// Slack's markup → plain text: mentions, links and channel refs readable, whitespace collapsed.
function plain(s) {
  return String(s || "")
    .replace(/<@([A-Z0-9]+)\|([^>]+)>/g, "@$2").replace(/<@([A-Z0-9]+)>/g, "@someone")
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)").replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/<!subteam\^[A-Z0-9]+\|?([^>]*)>/g, "@$1")
    .replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
}

// The thread a match sits in: a reply's permalink carries ?thread_ts=, a root is its own thread.
const threadTsOf = (m) => ((/[?&]thread_ts=([\d.]+)/.exec(m.permalink || "") || [])[1]) || m.ts;

// Pure: search.messages matches → their messages in channels, de-duplicated, newest first.
function pick(matches, { max = 6 } = {}) {
  const who = Object.fromEntries(PEOPLE.map((p) => [p.id, p.name]));
  const seen = new Set();
  return (matches || [])
    .filter((m) => who[m.user] && m.channel && !m.channel.is_im && !m.channel.is_mpim && String(m.text || "").trim().length > 40)
    .filter((m) => { const k = `${m.channel.id}/${m.ts}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => Number(b.ts) - Number(a.ts))
    .slice(0, max)
    .map((m) => ({ who: who[m.user], channelId: m.channel.id, threadTs: threadTsOf(m), channel: m.channel.name ? `#${m.channel.name}` : m.channel.id, date: new Date(Number(m.ts) * 1000).toISOString().slice(0, 10), link: m.permalink, text: plain(m.text).slice(0, 700) }));
}

async function search(query, { token = process.env.SLACK_USER_TOKEN, fetchImpl = fetch, days = DAYS } = {}) {
  if (!token) throw new Error("SLACK_USER_TOKEN not set");
  const after = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const q = `${PEOPLE.map((p) => `from:<@${p.id}>`).join(" ")} ${query} after:${after}`;
  const url = `https://slack.com/api/search.messages?query=${encodeURIComponent(q)}&count=40&sort=score`;
  const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  if (!j.ok) throw new Error(`Slack search: ${j.error}`);
  return (j.messages && j.messages.matches) || [];
}

// Each message's thread title (the root's first line, e.g. "Mio Cancel + Refund request for Mags
// Kirk"), so a precedent from another customer's case is never read as this customer's history
// (Brandon, 2026-10-27: the DA cited Mags Kirk's thread as Karleigh's history with Victoria).
async function threadTitles(msgs, { token = process.env.SLACK_USER_TOKEN, fetchImpl = fetch } = {}) {
  const out = {};
  if (!token) return out;
  await Promise.all([...new Set(msgs.map((m) => `${m.channelId}/${m.threadTs}`))].map(async (key) => {
    const [ch, ts] = key.split("/");
    try {
      const j = await (await fetchImpl(`https://slack.com/api/conversations.replies?channel=${ch}&ts=${ts}&limit=1`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) })).json();
      const root = j.ok && j.messages && j.messages[0];
      if (root) out[key] = plain(String(root.text || "").split("\n").find((l) => l.trim()) || "").replace(/[*_~`]/g, "").trim().slice(0, 100);
    } catch {}
  }));
  return out;
}

// The prompt section for a customer success request; "" for anything else.
async function block(text, { ticketType, searchImpl = search, titlesImpl = searchImpl === search ? threadTitles : async () => ({}), log = () => {} } = {}) {
  const kind = require("./requestKind").kindOf(text, { ticketType });
  if (!kind.success) return "";
  const topics = kind.topics.slice(0, 2);
  let found = [];
  for (const t of topics) {
    try { found = found.concat(await searchImpl(t.query)); } catch (e) { log(`success precedent (${t.query}): ${e.message}`); }
  }
  const msgs = pick(found);
  const titles = msgs.length ? await titlesImpl(msgs).catch(() => ({})) : {};
  const head = `== CUSTOMER SUCCESS: how Karleigh and Paulina handled ${topics.map((t) => t.topic).join(" / ")} before (their own Slack messages, newest first) ==`;
  const rules = "This is customer success work, so follow their precedent: what they offered, what they asked the customer and how they said it, and cite the links you used. These messages are from OTHER customers' cases (the thread each one is in is named): they show how Karleigh and Paulina handle this kind of request, and say nothing about this customer. Never say Karleigh or Paulina is this customer's contact, has handled them before, or has history with them unless this customer's own emails or tickets show it (then cite those, with dates). When you cite a link from this list, call it a similar case and say whose case it was. Never invent prices, discounts or offers that aren't in these messages or the knowledge base. End your answer with a line \"Suggested outreach:\" naming who to loop in (Karleigh or Paulina, whoever handled the closest case) and the link to that similar case, named as someone else's. Don't tag or message anyone.";
  if (!msgs.length) return `\n\n${head}\nNo past messages from them on this were found. Say so, answer from the knowledge base without inventing offers or prices, and end with \"Suggested outreach:\" naming Karleigh or Paulina to loop in.\n`;
  const where = (m) => { const t = titles[`${m.channelId}/${m.threadTs}`]; return t ? `, in the thread "${t}"` : ""; };
  return `\n\n${head}\n${rules}\n${msgs.map((m, i) => `${i + 1}. ${m.who}, ${m.date}, ${m.channel}${where(m)}: ${m.text}\n   ${m.link}`).join("\n")}\n`;
}

module.exports = { block, pick, plain, search, threadTitles, PEOPLE };

if (require.main === module) {
  const q = process.argv.slice(2).join(" ").trim();
  if (!q) { console.error('usage: node src/successPrecedent.js "<topic words>"'); process.exit(2); }
  search(q).then(async (m) => {
    const msgs = pick(m, { max: 8 });
    if (!msgs.length) console.log("No messages from Karleigh or Paulina on that in channels.");
    else console.log("Other customers' cases (the thread is named): precedent for how they handle this, never this customer's history.\n");
    const titles = await threadTitles(msgs).catch(() => ({}));
    for (const x of msgs) { const t = titles[`${x.channelId}/${x.threadTs}`]; console.log(`${x.who}, ${x.date}, ${x.channel}${t ? `, in the thread "${t}"` : ""}: ${x.text}\n  ${x.link}`); }
    process.exit(0);
  }, (e) => { console.error(`successPrecedent: ${e.message}`); process.exit(1); });
}
