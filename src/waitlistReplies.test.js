const test = require("node:test");
const assert = require("node:assert");
const wl = require("./waitlistReplies");

// All text below is invented. No customer replies in tests.

test("subject filter: replies to the waitlist email only", () => {
  for (const s of ["Re: You’re in…", "RE: You're in…", "Re: Re: You’re in…", "AW: You’re in", "re:you're in"]) assert.ok(wl.SUBJECT_RE.test(s), s);
  for (const s of ["Re: Your still photography results are in", "You’re in…", "Fwd: You’re in…", "Re: Youre invited"]) assert.ok(!wl.SUBJECT_RE.test(s), s);
});

test("stripQuoted cuts the quoted original, including a wrapped 'On … wrote:' line", () => {
  const t = "Bookkeeping, every month.\r\n\r\nThanks!\r\nAlex\r\n\r\nOn Wed, 14 Oct 2026, 20:53 Andrew Ferraccioli, <team@membership.io>\r\nwrote:\r\n\r\n> See it before anyone else";
  assert.equal(wl.stripQuoted(t), "Bookkeeping, every month.\n\nThanks!\nAlex");
  assert.equal(wl.stripQuoted("Admin\n\nOn Fri, Oct 16, 2026, 3:54 PM Andrew <team@membership.io> wrote:\n\n> hi"), "Admin");
});

test("stripQuoted drops phone/Outlook footers and Outlook quote blocks", () => {
  assert.equal(wl.stripQuoted("Scheduling posts.\n\nSent from Outlook for Android<https://aka.ms/x>"), "Scheduling posts.");
  assert.equal(wl.stripQuoted("Video edits\nSent from my iPhone"), "Video edits");
  assert.equal(wl.stripQuoted("Taxes!\n________________________________\nFrom: Team <team@membership.io>\nSent: Friday"), "Taxes!");
});

test("unwrap joins hard-wrapped lines but keeps short lines and paragraphs", () => {
  const wrapped = "It's probably got to be writing social media posts every week. I tried tools\nto help, but it still takes me most of a day.\n\nThanks!\nSam";
  assert.equal(wl.unwrap(wrapped), "It's probably got to be writing social media posts every week. I tried tools to help, but it still takes me most of a day.\n\nThanks!\nSam");
  assert.equal(wl.unwrap("Email\nAds\nPosting"), "Email\nAds\nPosting");
});

test("names and companies: all-caps names tidied, junk company values dropped", () => {
  assert.equal(wl.tidyName("MERCEDES VAN DER BERG"), "Mercedes Van Der Berg");
  assert.equal(wl.tidyName("Adam G"), "Adam G");
  assert.equal(wl.tidyName("deShawn McKay"), "deShawn McKay");
  assert.equal(wl.joinName("Sandra", "sandra"), "Sandra");
  assert.equal(wl.joinName("Adam", ""), "Adam");
  assert.equal(wl.joinName("Alex", "Rivera"), "Alex Rivera");
  assert.equal(wl.realCompany("1389"), "");
  assert.equal(wl.realCompany("Lumen Ceramics"), "Lumen Ceramics");
  assert.equal(wl.realCompany(null), "");
});

test("summaries never keep an em dash", () => {
  const r = wl.parseAi('{"label":"feedback","reply":"Admin","quote":"Admin","company":"","summary":"Wants replays edited—trimmed and tidy."}', "Admin");
  assert.equal(r.summary, "Wants replays edited, trimmed and tidy.");
});

test("long = over 180 characters or over 2 lines", () => {
  assert.equal(wl.isLong("x".repeat(180)), false);
  assert.equal(wl.isLong("x".repeat(181)), true);
  assert.equal(wl.isLong("one\ntwo"), false);
  assert.equal(wl.isLong("one\ntwo\nthree"), true);
});

test("labels normalise to the three names; a pair takes the more specific colour", () => {
  assert.equal(wl.normalizeLabel("Interested / Feature Request"), "interested / feature request");
  assert.equal(wl.normalizeLabel("feature-request"), "feature request");
  assert.equal(wl.normalizeLabel("praise"), null);
  assert.equal(wl.colourKey("interested / feature request"), "feature");
  assert.equal(wl.colourKey("feedback / interested"), "interested");
  assert.equal(wl.colourKey("feedback"), "feedback");
  assert.equal(wl.colourKey(null), "none");
});

test("parseAi keeps only verbatim reply/quote/company; unknown label becomes feedback", () => {
  const src = "Chasing late invoices.\nIt takes forever.\n\n*Lumen Ceramics*\nwww.lumen.example";
  const ok = wl.parseAi('Here: {"label":"feedback","company":"Lumen Ceramics","reply":"Chasing late invoices. It takes forever.","summary":"Chasing invoices is what they would hand off.","quote":"It takes forever."}', src);
  assert.equal(ok.reply, "Chasing late invoices. It takes forever.");
  assert.equal(ok.quote, "It takes forever.");
  assert.equal(ok.company, "Lumen Ceramics");
  const bad = wl.parseAi('{"label":"praise","company":"Acme Corp","reply":"Chasing overdue payments is hard.","quote":"So hard","summary":"x"}', src);
  assert.equal(bad.label, "feedback");
  assert.equal(bad.reply, null);
  assert.equal(bad.quote, "");
  assert.equal(bad.company, "");
  assert.equal(wl.parseAi("You've hit your weekly limit", src), null);
  assert.equal(wl.parseAi("not json", src), null);
});

const base = { emailId: "e1", ticketId: "4900", name: "Alex Rivera", company: "Lumen Ceramics", label: "feedback", followUp: false, summary: "Chasing invoices is what Alex would hand off.", quote: "", ts: "2026-10-14T19:56:48Z" };

test("short card: header, whole reply as the quote, ticket link + ET time, no summary, no button", () => {
  const c = wl.buildCard({ ...base, reply: "Chasing late invoices." });
  assert.equal(c.color, wl.COLORS.feedback);
  assert.deepEqual(c.blocks.map((b) => b.type), ["section", "section", "context"]);
  assert.equal(c.blocks[0].text.text, "*Alex Rivera* (Lumen Ceramics) — _feedback_");
  assert.equal(c.blocks[1].text.text, '>"Chasing late invoices."');
  assert.equal(c.blocks[2].elements[0].text, "<https://app.hubspot.com/contacts/23365482/record/0-5/4900|Ticket #4900> · Oct 14, 3:56 PM ET");
});

test("long card: summary + excerpt + Show more; falls back to a truncated start when no quote", () => {
  const reply = "Rebuilding the class schedule. ".repeat(10).trim();
  const c = wl.buildCard({ ...base, label: "interested / feature request", quote: "Rebuilding the class schedule.", reply });
  assert.equal(c.color, wl.COLORS.feature);
  assert.deepEqual(c.blocks.map((b) => b.type), ["section", "section", "section", "context", "actions"]);
  assert.equal(c.blocks[0].text.text, "*Alex Rivera* (Lumen Ceramics) — _interested / feature request_");
  assert.equal(c.blocks[1].text.text, "_Chasing invoices is what Alex would hand off._");
  assert.equal(c.blocks[2].text.text, '>"Rebuilding the class schedule."');
  assert.deepEqual(c.blocks[4].elements[0], { type: "button", text: { type: "plain_text", text: "Show more" }, action_id: "waitlist_show_more", value: "e1" });
  const t = wl.buildCard({ ...base, quote: "", reply });
  assert.match(t.blocks[2].text.text, /^>"Rebuilding the class schedule\. .*…"$/);
  const multi = wl.buildCard({ ...base, reply: "Email\nAds" });
  assert.equal(multi.blocks[1].text.text, '>"Email\n>Ads"');
});

test("unlabelled card (model down): grey, no label, no summary; follow-up marked; text escaped", () => {
  const c = wl.buildCard({ ...base, label: null, followUp: true, company: "", name: "Jo <Jo>", reply: "A & B" });
  assert.equal(c.color, wl.COLORS.none);
  assert.equal(c.blocks[0].text.text, "*Jo &lt;Jo&gt;* · _follow-up_");
  assert.equal(c.blocks[1].text.text, '>"A &amp; B"');
  assert.equal(c.blocks.length, 3);
});

test("parent shows the colour key and the tally", () => {
  const b = wl.parentBlocks({ total: 3, feedback: 1, interested: 1, feature: 1, none: 0 }, new Date("2026-10-19T20:12:00Z"));
  assert.deepEqual(b.map((x) => x.type), ["section", "rich_text", "section", "context"]);
  const runs = b[1].elements[0].elements[0];
  assert.equal(runs.text, "Runs from Oct 20, 2026 to Jan 31, 2027:");
  assert.deepEqual(runs.style, { italic: true, underline: true });
  assert.match(b[2].text.text, /^Colour key: :large_blue_square: feedback {3}:large_green_square: interested {3}:large_yellow_square: feature request$/);
  assert.equal(b[3].elements[0].text, "3 replies · 1 feedback · 1 interested · 1 feature request · updated Oct 19, 4:12 PM ET");
});

test("modal shows the full reply and a link button to the ticket", () => {
  const v = wl.modalView({ header: "*Alex*", reply: "Line one\nLine two", ticketId: "4900" });
  assert.equal(v.title.text, "Full reply");
  assert.equal(v.blocks[1].text.text, "Line one\nLine two");
  assert.equal(v.blocks[2].elements[0].url, "https://app.hubspot.com/contacts/23365482/record/0-5/4900");
  assert.match(wl.modalView(null).blocks[0].text.text, /isn't stored/);
});

test("auto-replies are recognised; real answers are not", () => {
  assert.ok(wl.isAutoReply({ text: "I'm currently out of the office until Monday." }));
  assert.ok(!wl.isAutoReply({ text: "Admin. I wish I never had to answer out of office emails again." }));
  assert.ok(!wl.isAutoReply({ text: "Marketing!" }));
});

// ── Poll with fakes ────────────────────────────────────────────────────────────

function memStore() {
  const seen = new Set(), meta = new Map();
  return { has: (k, id) => seen.has(`${k}|${id}`), mark: (k, id) => seen.add(`${k}|${id}`), getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v), meta };
}
function fakeWeb() {
  const posts = [], updates = [];
  let n = 0;
  return { posts, updates, chat: {
    postMessage: async (m) => { posts.push(m); return { ts: `t${++n}`, channel: m.channel.startsWith("U") ? "D123" : m.channel }; },
    update: async (m) => { updates.push(m); },
  } };
}
const email = (id, ts, from, text, subject = "Re: You’re in…") => ({ id, ts, from, text, subject, firstname: "", lastname: "" });
function fakeHs(list) {
  return { calls: [], async searchReplies(since) { this.calls.push(since); return list; },
    async details(id) { return { ticketId: `T${id}`, contact: { id: `c-${list.find((e) => e.id === id).from}`, firstname: "Alex", lastname: id, company: "" } }; } };
}
const llm = async (p) => (p.includes("schedule") ? '{"label":"feature request","reply":"Fix my schedule please","summary":"Wants the schedule fixed.","quote":"Fix my schedule please","company":""}' : '{"label":"feedback","reply":"Admin","summary":"Admin.","quote":"Admin","company":""}');
const deps = (over) => ({ store: memStore(), web: fakeWeb(), llm, channel: "U07EHN238HZ", start: new Date("2026-10-13T00:00:00Z"), end: new Date("2027-02-01T05:00:00Z"), now: () => new Date("2026-10-19T20:00:00Z"), ...over });

test("first pass: parent, then cards oldest-first in its thread; tally updated; follow-up marked; second pass posts nothing", async () => {
  const hs = fakeHs([
    email("2", "2026-10-15T10:00:00Z", "a@x.test", "Fix my schedule please"),
    email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin"),
    email("3", "2026-10-15T11:00:00Z", "b@x.test", "Admin", "Re: Your yoga results are in"),
  ]);
  const d = deps({ hs });
  assert.deepEqual(await wl.runPass(d), { posted: 2 });
  const [parent, c1, c2] = d.web.posts;
  assert.equal(parent.channel, "U07EHN238HZ");
  assert.equal(parent.thread_ts, undefined);
  assert.deepEqual([c1.channel, c1.thread_ts, c2.thread_ts], ["D123", "t1", "t1"]); // threaded under the parent, in the DM's channel id
  assert.equal(c1.attachments[0].blocks[0].text.text, "*Alex 1* — _feedback_");
  assert.equal(c1.attachments[0].blocks[1].text.text, '>"Admin"');
  assert.match(c2.attachments[0].blocks[0].text.text, /_feature request_ · _follow-up_$/);
  assert.equal(d.web.updates.length, 1);
  assert.match(d.web.updates[0].blocks[3].elements[0].text, /^2 replies · 1 feedback · 0 interested · 1 feature request/);
  assert.equal(JSON.parse(d.store.getMeta("waitlist:full:2")).ticketId, "T2");
  assert.deepEqual(await wl.runPass(d), { posted: 0 });
  assert.equal(d.web.posts.length, 3);
  assert.equal(hs.calls[1].toISOString(), "2026-10-13T10:00:00.000Z"); // cursor minus 48h
});

test("parent tally refreshes every 5 cards during a backfill, and once at the end", async () => {
  const list = Array.from({ length: 7 }, (_, i) => email(String(i + 1), `2026-10-14T1${i}:00:00Z`, `p${i}@x.test`, "Admin"));
  const d = deps({ hs: fakeHs(list) });
  await wl.runPass(d);
  assert.deepEqual(d.web.updates.map((u) => u.blocks[3].elements[0].text.split(" ·")[0]), ["5 replies", "7 replies"]);
});

test("model down → grey unlabelled card still posts", async () => {
  const d = deps({ hs: fakeHs([email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin")]), llm: async () => null });
  await wl.runPass(d);
  assert.equal(d.web.posts[1].attachments[0].color, wl.COLORS.none);
  assert.match(d.web.updates[0].blocks[3].elements[0].text, /1 unlabelled/);
});

test("a failing email is retried next poll and DMs once after 3 failures", async () => {
  const hs = fakeHs([email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin")]);
  hs.details = async () => { throw new Error("HubSpot 502"); };
  const d = deps({ hs, dmTo: "U07EHN238HZ" });
  for (let i = 0; i < 4; i++) await wl.runPass(d);
  const dms = d.web.posts.filter((p) => /failed 3 polls/.test(p.text || ""));
  assert.equal(dms.length, 1);
  assert.equal(d.store.has("waitlist:U07EHN238HZ", "1"), false);
});

test("state is per channel: switching to the real channel backfills everything again", async () => {
  const hs = fakeHs([email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin")]);
  const d = deps({ hs });
  await wl.runPass(d);
  const live = await wl.runPass({ ...d, channel: "C01KAP77MSN" });
  assert.deepEqual(live, { posted: 1 });
});

test("after WAITLIST_END: one closing note, then idle", async () => {
  const d = deps({ hs: fakeHs([email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin")]) });
  await wl.runPass(d);
  const later = { ...d, now: () => new Date("2027-02-01T05:00:01Z") };
  assert.deepEqual(await wl.runPass(later), { closed: true });
  assert.match(d.web.posts.at(-1).text, /^Thread closed on Jan 31: 1 reply collected\.$/);
  assert.deepEqual(await wl.runPass(later), { skipped: "closed" });
  assert.equal(d.web.posts.filter((p) => /Thread closed/.test(p.text || "")).length, 1);
});

test("overlapping ticks never run two passes at once", async () => {
  let release;
  const hs = { searchReplies: () => new Promise((r) => { release = () => r([]); }), details: async () => ({}) };
  const d = deps({ hs });
  const first = wl.pollWaitlistOnce(d);
  assert.deepEqual(await wl.pollWaitlistOnce(d), { skipped: "running" });
  release();
  assert.deepEqual(await first, { posted: 0 });
});
