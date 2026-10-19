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
  assert.deepEqual(b.map((x) => x.type), ["section", "rich_text", "section", "context", "context"]);
  const runs = b[1].elements[0].elements[0];
  assert.equal(runs.text, "Runs from Oct 20, 2026 to Jan 31, 2027:");
  assert.deepEqual(runs.style, { italic: true, underline: true });
  assert.match(b[2].text.text, /^Colour key: :large_blue_square: feedback {3}:large_green_square: interested {3}:large_yellow_square: feature request$/);
  assert.equal(b[4].elements[0].text, "3 replies · 1 feedback · 1 interested · 1 feature request · updated Oct 19, 4:12 PM ET");
  assert.match(b[3].elements[0].text, /^Mention @DA in this thread: `stop` pauses it · `start` resumes it · `tally this up` for the counts/);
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
  return { has: (k, id) => seen.has(`${k}|${id}`), mark: (k, id) => seen.add(`${k}|${id}`), getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v), meta,
    seenIds: (k) => [...seen].filter((x) => x.startsWith(`${k}|`)).map((x) => x.slice(k.length + 1)) };
}
function fakeWeb() {
  const posts = [], updates = [], deletes = [];
  let n = 0;
  return { posts, updates, deletes, auth: { test: async () => ({ user_id: "UBOT" }) }, chat: {
    postMessage: async (m) => { posts.push(m); return { ts: `t${++n}`, channel: m.channel.startsWith("U") ? "D123" : m.channel }; },
    update: async (m) => { updates.push(m); },
    delete: async (m) => { deletes.push(m); },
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
  assert.match(d.web.updates[0].blocks.at(-1).elements[0].text, /^2 replies · 1 feedback · 0 interested · 1 feature request/);
  assert.equal(JSON.parse(d.store.getMeta("waitlist:full:2")).ticketId, "T2");
  assert.deepEqual(await wl.runPass(d), { posted: 0 });
  assert.equal(d.web.posts.length, 3);
  assert.equal(hs.calls[1].toISOString(), "2026-10-13T10:00:00.000Z"); // cursor minus 48h
});

test("parent tally refreshes every 5 cards during a backfill, and once at the end", async () => {
  const list = Array.from({ length: 7 }, (_, i) => email(String(i + 1), `2026-10-14T1${i}:00:00Z`, `p${i}@x.test`, "Admin"));
  const d = deps({ hs: fakeHs(list) });
  await wl.runPass(d);
  assert.deepEqual(d.web.updates.map((u) => u.blocks.at(-1).elements[0].text.split(" ·")[0]), ["5 replies", "7 replies"]);
});

test("model down → grey unlabelled card still posts", async () => {
  const d = deps({ hs: fakeHs([email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin")]), llm: async () => null });
  await wl.runPass(d);
  assert.equal(d.web.posts[1].attachments[0].color, wl.COLORS.none);
  assert.match(d.web.updates[0].blocks.at(-1).elements[0].text, /1 unlabelled/);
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


// ── Thread commands ────────────────────────────────────────────────────────────

test("commands: stop / start / tally / help, everything else is a question", () => {
  assert.deepEqual(wl.parseCommand("STOP"), { cmd: "stop" });
  assert.deepEqual(wl.parseCommand("pause please"), { cmd: "stop" });
  assert.deepEqual(wl.parseCommand("Start!"), { cmd: "start" });
  assert.deepEqual(wl.parseCommand("resume"), { cmd: "start" });
  assert.deepEqual(wl.parseCommand("Tally this up"), { cmd: "tally" });
  assert.deepEqual(wl.parseCommand(""), { cmd: "help" });
  assert.deepEqual(wl.parseCommand("Give us the most common feedback"), { cmd: "ask", question: "Give us the most common feedback" });
  assert.deepEqual(wl.parseCommand("what made people stop using zapier?"), { cmd: "ask", question: "what made people stop using zapier?" });
});

test("parent shows the paused state and the bot's real mention", () => {
  const b = wl.parentBlocks({ total: 1, feedback: 1, interested: 0, feature: 0, none: 0 }, new Date("2026-10-20T14:00:00Z"), { bot: "UBOT", paused: { by: "UAND", at: "2026-10-20T13:00:00Z" } });
  assert.match(b[3].elements[0].text, /^Mention <@UBOT> in this thread/);
  assert.match(b[4].elements[0].text, /^:double_vertical_bar: \*Paused\* by <@UAND> since Oct 20, 9:00 AM ET · 1 reply/);
  const closed = wl.parentBlocks({ total: 1, feedback: 1, interested: 0, feature: 0, none: 0 }, new Date(), { closed: true, bot: "UBOT" });
  assert.match(closed[3].elements[0].text, /^Ask <@UBOT> in this thread for `tally this up`/);
});

async function liveThread(list = [email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin"), email("2", "2026-10-15T10:00:00Z", "b@x.test", "Fix my schedule please")]) {
  const d = deps({ hs: fakeHs(list), channel: "C01KAP77MSN" });
  await wl.runPass(d);
  return d;
}
const mention = (d, text, over = {}) => wl.handleMention({ web: d.web, store: d.store, channel: "C01KAP77MSN", threadTs: "t1", user: "UAND", text, end: d.end, now: d.now, ...over });

test("mentions outside the waitlist thread are left to the normal DA flow", async () => {
  const d = await liveThread();
  assert.equal(await mention(d, "stop", { threadTs: "999.1" }), false);
  assert.equal(await mention(d, "stop", { threadTs: undefined }), false);
  assert.equal(await mention(d, "stop", { channel: "COTHER" }), false);
});

test("@DA stop pauses (poll posts nothing), @DA start resumes and posts the backlog", async () => {
  const d = await liveThread();
  assert.equal(await mention(d, "stop"), true);
  assert.match(d.web.posts.at(-1).text, /^:double_vertical_bar: Paused by <@UAND>\./);
  assert.match(d.web.updates.at(-1).blocks.at(-1).elements[0].text, /\*Paused\* by <@UAND>/);
  await mention(d, "stop");
  assert.match(d.web.posts.at(-1).text, /^Already paused by <@UAND>/);
  d.hs = fakeHs([email("1", "2026-10-14T10:00:00Z", "a@x.test", "Admin"), email("3", "2026-10-16T10:00:00Z", "c@x.test", "Admin")]);
  assert.deepEqual(await wl.runPass(d), { skipped: "paused" });
  await mention(d, "start");
  assert.match(d.web.posts.at(-1).text, /^:arrow_forward: Resumed by <@UAND>\./);
  assert.deepEqual(await wl.runPass(d), { posted: 1 });
  await mention(d, "start");
  assert.match(d.web.posts.at(-1).text, /^It's already running/);
});

test("@DA tally this up answers from the exact counts, no model call", async () => {
  const d = await liveThread();
  await mention(d, "Tally this up", { surveyLlm: async () => { throw new Error("should not be called"); } });
  assert.equal(d.web.posts.at(-1).text, "*Tally: 2 replies*\n:large_blue_square: feedback: 1 (50%)\n:large_green_square: interested: 0 (0%)\n:large_yellow_square: feature request: 1 (50%)");
});

test("@DA <question> surveys every stored reply with the exact totals; status message removed", async () => {
  const d = await liveThread();
  let prompt = "";
  await mention(d, "Give us the most common feedback", { surveyLlm: async (p) => { prompt = p; return "**Admin work** — about 1 reply"; } });
  assert.match(prompt, /A teammate in Slack asked: "Give us the most common feedback"/);
  assert.match(prompt, /total 2, feedback 1, interested 0, feature request 1/);
  assert.match(prompt, /1\. \[feedback\] Alex 1: Admin/);
  assert.match(prompt, /2\. \[feature request\] Alex 2: Fix my schedule please/);
  const last = d.web.posts.at(-1);
  assert.equal(last.blocks[0].text.text, "*Admin work* — about 1 reply\n\n_Based on 2 replies in this thread._");
  assert.match(d.web.posts.at(-2).text, /^:hourglass_flowing_sand: Reading all 2 replies…$/);
  assert.equal(d.web.deletes.length, 1);
});

test("survey falls back to the tally when the model doesn't answer", async () => {
  const d = await liveThread();
  await mention(d, "what do people hate most?", { surveyLlm: async () => null });
  assert.match(d.web.posts.at(-1).blocks[0].text.text, /^\*Tally: 2 replies\*[\s\S]*the model didn't answer/);
});

test("replies posted before records existed are read back from their card header", () => {
  const store = memStore();
  store.mark("waitlist:C1", "9");
  store.setMeta("waitlist:full:9", JSON.stringify({ header: "*Jo &amp; Co* (Lumen) — _interested / feature request_ · _follow-up_", reply: "More please", ticketId: "T9" }));
  store.mark("waitlist:C1", "10"); // an auto-reply: marked seen, never posted
  assert.deepEqual(wl.loadRecords(store, "C1"), [{ id: "9", name: "Jo & Co", company: "Lumen", label: "interested / feature request", reply: "More please", ticketId: "T9" }]);
});

test("the live parent re-renders once after a layout change", async () => {
  const d = await liveThread();
  d.store.setMeta("waitlist:C01KAP77MSN:parentVersion", JSON.stringify("1"));
  const before = d.web.updates.length;
  await wl.runPass(d);
  await wl.runPass(d);
  assert.equal(d.web.updates.length, before + 1);
  assert.equal(JSON.parse(d.store.getMeta("waitlist:C01KAP77MSN:parentVersion")), wl.PARENT_VERSION);
});
