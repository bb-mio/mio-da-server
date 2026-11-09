const test = require("node:test");
const assert = require("node:assert");
const { highValueOf, messageFor, mode } = require("./escalationWatch");

const assess = (self, links = []) => ({ email: "shana@beengaging.com", self, links, caution: true });

test("high value: very high / high / current Mastermind / works for a canvas client; DFY or medium alone isn't", () => {
  assert.equal(highValueOf(assess({ found: true, level: "very_high", name: "Seth Perler" })).high, true);
  assert.equal(highValueOf(assess({ found: true, level: "medium", mastermind: { state: "current" } })).high, true);
  assert.equal(highValueOf(assess({ found: true, level: "low", dfy: "DFY app" })).high, false);
  assert.equal(highValueOf(assess({ found: true, level: "medium" })).high, false);
  const shana = highValueOf(assess({ found: true, level: "medium", name: "Shana" }, [{ caution: true, kinds: ["works-for"], client: { name: "Matthias Barker", tier: "VIP" } }]));
  assert.deepEqual([shana.high, shana.label], [true, "Shana, for Matthias Barker (VIP)"]);
  assert.equal(highValueOf(assess({ found: true, level: "high", name: "x" }, [{ caution: true, kinds: ["account"], client: { name: "CG Pro", tier: "Enterprise" } }])).label, "CG Pro (Enterprise)");
  assert.equal(highValueOf(null), null);
});

test("suggestion: mention, value, quote ≤ 400, Escalate button and the Why not needed? dropdown", () => {
  const m = messageFor({ kind: "suggest", who: { label: "Matthias Barker (VIP)", valueBit: "🔴 very high value" }, quote: "still broken ".repeat(60), episodeId: "e1" }, { mention: "<@U1>", threadTs: "171.1", ref: "t:42" });
  assert.match(m.text, /^🚨 \*Escalation suggested\* <@U1>: \*Matthias Barker \(VIP\)\*, 🔴 very high value\. We've replied twice/);
  assert.ok(m.text.split("\n> ")[1].length <= 402);
  const [btn, sel] = m.blocks[1].elements;
  assert.deepEqual([btn.action_id, btn.value], ["escalate", "171.1"]);
  assert.equal(sel.action_id, "esc_why");
  assert.deepEqual(sel.options.map((o) => o.value.split("|")[0]), ["already", "satisfied", "new_topic", "auto_reply", "handled", "other"]);
  assert.equal(sel.options[0].value, "already|t:42|e1");
  assert.ok(sel.options.every((o) => o.value.length <= 150 && o.text.text.length <= 75));
});

test("unassigned: no mention; a failed search says so; the reminder names the place and asks to close", () => {
  const s = messageFor({ kind: "suggest", who: { label: "X", valueBit: "" }, quote: "q", episodeId: "e", unchecked: true }, { threadTs: "1", ref: "t:1" });
  assert.match(s.text, /^🚨 \*Escalation suggested\*: \*X\*\. /);
  assert.match(s.text, /couldn't check for an existing escalation/);
  const r = messageFor({ kind: "reminder", who: { label: "Matthias Barker (VIP)" }, escalation: { where: "<#C069EHJBV8W>", link: "https://p" } }, { mention: "<@U1>" });
  assert.equal(r.text, "📌 <@U1>: *Matthias Barker (VIP)* wrote a third time on a ticket that's already escalated in <#C069EHJBV8W> (<https://p|view>). Check that thread for updates, or close the ticket if it's resolved.");
  assert.match(messageFor({ kind: "reminder", who: { label: "CG Pro (Enterprise)" }, escalation: { where: "<#C1>" } }, { ticket: false }).text, /on a conversation that's already escalated in <#C1>\. Check that thread for updates\.$/);
});

test("ESCALATION_WATCH: off unless dry or on", () => {
  assert.equal(mode({}), "off");
  assert.equal(mode({ ESCALATION_WATCH: "DRY" }), "dry");
  assert.equal(mode({ ESCALATION_WATCH: "yes" }), "off");
});

const { decide } = require("./escalationWatch");
const H = 3600e3;
const msgs = (spec) => spec.map(([side, text], i) => ({ id: `m${i}`, ts: (i + 1) * H, side, text }));
const conv = msgs([["client", "Videos won't play on iPhone"], ["us", "Try clearing the cache"], ["client", "Still nothing"], ["us", "Can you send a screen recording?"], ["client", "Here, it still fails. This is the third time."]]);
const deps = (over = {}) => ({
  valueOf: async () => ({ high: true, label: "Matthias Barker (VIP)", valueBit: "🔴 very high value" }),
  read: async () => ({ label: "unresolved", why: "still fails" }),
  findEscalation: async () => null, ...over,
});

test("turn 3, high value, unresolved, not escalated → suggestion; once per episode", async () => {
  const d1 = await decide({ messages: conv, deps: deps() });
  assert.equal(d1.action.kind, "suggest");
  assert.equal(d1.action.episodeId, "m0");
  assert.match(d1.action.quote, /third time/);
  assert.equal(d1.state.escWarnedFor, "m0");
  assert.deepEqual(d1.state.escLastTurn, { id: "m4", msgIds: ["m4"] });
  const d2 = await decide({ messages: [...conv, { id: "m5", ts: 6 * H, side: "client", text: "Hello??" }], state: d1.state, deps: deps() });
  assert.deepEqual([d2.action, d2.why], [null, "already handled this episode"]);
});

test("already escalated → reminder; the search gets the episode start and any linked escalation", async () => {
  let got;
  const d = await decide({ messages: conv, state: { escalation: { where: "<#C1>", link: "p" } }, deps: deps({ findEscalation: async (o) => { got = o; return { source: "linked", where: "<#C1>", link: "p" }; } }) });
  assert.equal(d.action.kind, "reminder");
  assert.deepEqual(got, { since: H, linked: { where: "<#C1>", link: "p" } });
});

test("no warning: before turn 3, a thank-you (no AI call), not high value, resolved or will_try", async () => {
  assert.equal((await decide({ messages: conv.slice(0, 3), deps: deps() })).action, null);
  let reads = 0;
  const thanks = [...conv.slice(0, 4), { id: "m4", ts: 5 * H, side: "client", text: "That worked, thank you!" }];
  const d = await decide({ messages: thanks, deps: deps({ read: async () => { reads++; return { label: "unresolved" }; } }) });
  assert.deepEqual([d.action, d.why, reads], [null, "thank-you", 0]);
  assert.equal((await decide({ messages: conv, deps: deps({ valueOf: async () => ({ high: false }) }) })).why, "not high value");
  for (const label of ["resolved", "will_try"]) assert.equal((await decide({ messages: conv, deps: deps({ read: async () => ({ label }) }) })).action, null);
});

test("new topic restarts the count at that turn; an auto-reply is skipped and recounted", async () => {
  const d = await decide({ messages: conv, deps: deps({ read: async () => ({ label: "new_topic" }) }) });
  assert.deepEqual(d.state.escRestart, ["m4"]);
  assert.equal((await decide({ messages: conv, state: d.state, deps: deps() })).why, "client turn 1");
  const a = await decide({ messages: conv, deps: deps({ read: async () => ({ label: "auto_reply" }) }) });
  assert.deepEqual(a.state.escSkip, ["m4"]);
  assert.equal((await decide({ messages: conv, state: a.state, deps: deps() })).why, "client turn 2, answered");
});

test("failures: value or AI failing → no warning, retried at most 3 times a turn; a failed search still suggests, and says so", async () => {
  let s = {};
  for (let i = 1; i <= 3; i++) {
    const d = await decide({ messages: conv, state: s, deps: deps({ read: async () => null }) });
    assert.equal(d.action, null);
    assert.equal(d.retry, i < 3);
    s = d.state;
  }
  assert.equal((await decide({ messages: conv, state: s, deps: deps() })).why, "already read: failed");
  assert.equal((await decide({ messages: conv, deps: deps({ valueOf: async () => { throw new Error("HubSpot 500"); } }) })).retry, true);
  const u = await decide({ messages: conv, deps: deps({ findEscalation: async () => { throw new Error("ratelimited"); } }) });
  assert.deepEqual([u.action.kind, u.action.unchecked], ["suggest", true]);
});

test("a person's dropdown pick for this episode silences it", async () => {
  assert.equal((await decide({ messages: conv, state: { escQuiet: "m0" }, deps: deps() })).why, "already handled this episode");
});

const { ticketPass } = require("./escalationWatch");
const memStore = (init = {}) => { const m = new Map(Object.entries(init)); return { getMeta: (k) => m.get(k), setMeta: (k, v) => m.set(k, v), get: (s, id) => m.get(`${s}:${id}`), set: (s, id, v) => m.set(`${s}:${id}`, v) }; };
const at0 = Date.parse("2026-11-02T14:00:00Z");
const email = (id, dir, text, hrs, from = "matt@client.com") => ({ id, direction: dir, inbound: dir === "INCOMING_EMAIL", text, from, subject: "Videos", ts: at0 + hrs * H });
const THREAD = [email("e1", "INCOMING_EMAIL", "Videos won't play", 0), email("e2", "EMAIL", "Try clearing cache", 1, "erika@membership.io"), email("e3", "INCOMING_EMAIL", "Still nothing", 2), email("e4", "EMAIL", "Send a recording?", 3, "erika@membership.io"), email("e5", "INCOMING_EMAIL", "Here. Still broken.", 4)];
const T = (over = {}) => ({ id: "42", pipelineId: "26983269", ownerId: "7", ownerEmail: "erika@membership.io", stageName: "Waiting on us", lastCustomerResponseAt: "2026-11-02T18:00:00Z", url: "https://hs/42", ...over });
const pass = (over = {}) => {
  const posts = [];
  const args = {
    open: [T()], mapping: { "erika@membership.io": "U_ERIKA" }, mentionFor: require("./ticketWatch").mentionFor,
    store: memStore({ "ticket:42": "171.5", "watch:42": JSON.stringify({ escCheckedAt: 0, sla: "" }) }),
    slack: { post: async (m) => { posts.push(m); return { ts: "p" }; } }, readThread: async () => [], postCard: null,
    hsTickets: { emails: async () => THREAD, closeTimes: async () => [] },
    valueOf: async () => ({ email: "matt@client.com", self: { found: true, level: "very_high", name: "Matt Client" }, links: [] }),
    read: async () => ({ label: "unresolved", why: "x" }), findEscalation: async () => null,
    env: { ESCALATION_WATCH: "on" }, log: () => {}, ...over,
  };
  return { posts, args };
};

test("off: nothing is read or posted", async () => {
  let reads = 0;
  const p = pass({ env: {}, hsTickets: { emails: async () => { reads++; return THREAD; }, closeTimes: async () => [] } });
  assert.equal(await ticketPass(p.args), 0);
  assert.equal(reads, 0);
});

test("on: a mapped owner's ticket at turn 3 gets the suggestion in its thread with the mention; the rest of the state is kept", async () => {
  const p = pass();
  assert.equal(await ticketPass(p.args), 1);
  assert.equal(p.posts[0].thread_ts, "171.5");
  assert.match(p.posts[0].text, /^🚨 \*Escalation suggested\* <@U_ERIKA>: \*Matt Client\*, 🔴 very high value\./);
  const st = JSON.parse(p.args.store.getMeta("watch:42"));
  assert.equal(st.sla, "");
  assert.equal(st.escWarnedFor, "e1");
  assert.equal(st.escCheckedAt, Date.parse("2026-11-02T18:00:00Z"));
  assert.equal(await ticketPass(p.args), 0, "nothing new: not read again");
});

test("unassigned Support tickets are warned with no mention; other owners' tickets and other pipelines are skipped", async () => {
  const p = pass({ open: [T({ ownerId: null, ownerEmail: null }), T({ id: "43", ownerEmail: "someone@membership.io" }), T({ id: "44", pipelineId: "0" })] });
  p.args.store.setMeta("watch:43", JSON.stringify({ escCheckedAt: 0 }));
  p.args.store.setMeta("watch:44", JSON.stringify({ escCheckedAt: 0 }));
  assert.equal(await ticketPass(p.args), 1);
  assert.match(p.posts[0].text, /^🚨 \*Escalation suggested\*: \*Matt Client\*/);
});

test("the first pass records where each ticket stands; dry mode logs and posts nothing", async () => {
  const p = pass();
  p.args.store.setMeta("watch:42", "{}");
  assert.equal(await ticketPass(p.args), 0);
  assert.equal(JSON.parse(p.args.store.getMeta("watch:42")).escCheckedAt, Date.parse("2026-11-02T18:00:00Z"));
  const logs = [];
  const d = pass({ env: { ESCALATION_WATCH: "dry" }, log: (s) => logs.push(s) });
  assert.equal(await ticketPass(d.args), 0);
  assert.equal(d.posts.length, 0);
  assert.ok(logs.some((l) => /^\[dry\] escalation suggest on ticket 42 \(Matt Client\)/.test(l)), logs.join("\n"));
});

test("a failed AI read leaves the ticket due for the next pass", async () => {
  const p = pass({ read: async () => null });
  await ticketPass(p.args);
  assert.equal(JSON.parse(p.args.store.getMeta("watch:42")).escCheckedAt, 0);
});

const { register } = require("./escalationWatch");
const fakeApp = () => ({ actions: {}, views: {}, action(id, fn) { this.actions[id] = fn; }, view(id, fn) { this.views[id] = fn; } });
const fakeClient = () => { const c = { posts: [], updates: [], opens: [] }; c.chat = { postMessage: async (p) => { c.posts.push(p); return { ts: "r1" }; }, update: async (p) => { c.updates.push(p); } }; c.views = { open: async (p) => { c.opens.push(p); } }; return c; };
const DA = "C0BER0XHD2S";
const pick = (value, channel = DA) => ({ ack: async () => {}, client: fakeClient(), body: {
  channel: { id: channel }, user: { id: "U1" }, trigger_id: "trig",
  message: { ts: "w1", thread_ts: "171.5", text: "🚨 *Escalation suggested*…", blocks: [{ type: "section", text: { type: "mrkdwn", text: "🚨 *Escalation suggested*…" } }, { type: "actions", elements: [] }] },
  actions: [{ selected_option: { value } }] } });
const setup = (st = {}, findLinked = async () => null) => {
  const store = memStore({ "watch:42": JSON.stringify({ escWarnedFor: "e1", escLastTurn: { id: "e5", msgIds: ["e5", "e6"] }, ...st }) });
  const app = fakeApp();
  register(app, { store, daChannel: DA, findLinked });
  return { store, app, state: () => JSON.parse(store.getMeta("watch:42")) };
};

test("Client satisfied: quiet for the episode, logged, the warning shows the pick without controls, a close nudge with the link", async () => {
  const s = setup(); const a = pick("satisfied|t:42|e1");
  await s.app.actions.esc_why(a);
  assert.equal(s.state().escQuiet, "e1");
  assert.deepEqual(JSON.parse(s.store.getMeta("escalation:feedback")).map((f) => [f.ref, f.reason, f.by]), [["t:42", "satisfied", "U1"]]);
  const u = a.client.updates[0];
  assert.equal(u.channel, DA); assert.equal(u.ts, "w1");
  assert.ok(!u.blocks.some((b) => b.type === "actions"));
  assert.match(JSON.stringify(u.blocks), /Marked \*Client satisfied\* by <@U1>/);
  assert.match(a.client.posts[0].text, /^Noted\. If it's resolved, close the ticket in HubSpot \(<https:\/\/app\.hubspot\.com\/contacts\/\d+\/record\/0-5\/42\|open it>\)\.$/);
  assert.equal(a.client.posts[0].thread_ts, "171.5");
});

test("New topic and Auto-reply change the count; a pick from another channel is ignored", async () => {
  const s = setup();
  await s.app.actions.esc_why(pick("new_topic|t:42|e1"));
  assert.deepEqual(s.state().escRestart, ["e5"]);
  await s.app.actions.esc_why(pick("auto_reply|t:42|e1"));
  assert.deepEqual(s.state().escSkip, ["e5", "e6"]);
  const o = setup(); const a = pick("satisfied|t:42|e1", "C080TT2SHJ4");
  await o.app.actions.esc_why(a);
  assert.equal(o.state().escQuiet, undefined);
  assert.equal(a.client.posts.length + a.client.updates.length, 0);
});

test("Escalated already: found → linked and saved; not found → a pop-up asks for the link, and the link is saved", async () => {
  const f = setup({}, async () => ({ where: "<#C069EHJBV8W>", link: "https://northresults.slack.com/archives/C069EHJBV8W/p1" }));
  const a = pick("already|t:42|e1");
  await f.app.actions.esc_why(a);
  assert.deepEqual(f.state().escalation, { where: "<#C069EHJBV8W>", link: "https://northresults.slack.com/archives/C069EHJBV8W/p1", by: "U1" });
  assert.match(a.client.posts[0].text, /^🔗 Linked to the escalation in <#C069EHJBV8W> \(<https:\/\/northresults\.slack\.com\/archives\/C069EHJBV8W\/p1\|view>\)\./);

  const n = setup();
  const b = pick("already|t:42|e1");
  await n.app.actions.esc_why(b);
  assert.equal(b.client.opens[0].view.callback_id, "esc_link_submit");
  const meta = b.client.opens[0].view.private_metadata;
  const client = fakeClient();
  await n.app.views.esc_link_submit({ ack: async () => {}, client, body: { user: { id: "U1" } }, view: { private_metadata: meta,
    state: { values: { esc_link: { url: { value: "https://northresults.slack.com/archives/C01HZ86F0D6/p1762300000000100" } } } } } });
  assert.deepEqual(n.state().escalation, { where: "<#C01HZ86F0D6>", link: "https://northresults.slack.com/archives/C01HZ86F0D6/p1762300000000100", by: "U1" });
  assert.ok(client.posts.every((p) => p.channel === DA) && client.updates.every((p) => p.channel === DA));
  assert.match(JSON.stringify(client.updates[0].blocks), /Escalation suggested/, "the warning keeps its text after the pop-up");
});

test("Enterprise threads keep their state under ent:<channel>:<ts>", async () => {
  const store = memStore({ "ent:C080TT2SHJ4:2100.000001": JSON.stringify({ escWarnedFor: "2100.000001" }) });
  const app = fakeApp(); register(app, { store, daChannel: DA, findLinked: async () => null });
  const a = pick("handled|s:C080TT2SHJ4:2100.000001|2100.000001");
  await app.actions.esc_why(a);
  assert.equal(JSON.parse(store.getMeta("ent:C080TT2SHJ4:2100.000001")).escQuiet, "2100.000001");
  assert.equal(a.client.posts.length, 0, "no reply needed for Handled another way");
});

const { thanksOnly } = require("./escalationWatch");
test("thanksOnly: a thank-you with nothing to answer, Slack mentions and emoji aside", () => {
  assert.equal(thanksOnly("<@U07AHJU4W7R123> thank you!"), true);
  assert.equal(thanksOnly("You guys rock ! Thank you! :raised_hands:"), true);
  assert.equal(thanksOnly("Thanks! Will that also fix the mobile app?"), false);
  assert.equal(thanksOnly("Thanks, but it's still broken"), false);
});

test("unresolved turns warn once (Brandon, 2026-11-09): a 4th turn warns after a quiet turn 3, and nothing after that", async () => {
  const c4 = [...conv, { id: "m5", ts: 6 * H, side: "us", text: "Try this setting" }, { id: "m6", ts: 7 * H, side: "client", text: "Still broken, nothing works" }];
  const t3 = await decide({ messages: conv, deps: deps({ read: async () => ({ label: "progress" }) }) });
  assert.deepEqual([t3.action, t3.why], [null, "progress"]);
  let input;
  const t4 = await decide({ messages: c4, state: t3.state, deps: deps({ read: async (i) => { input = i; return { label: "unresolved" }; } }) });
  assert.equal(t4.action.kind, "suggest");
  assert.equal(t4.action.clientTurn, 4);
  assert.equal(input.turn, 4);
  assert.match(messageFor(t4.action, { threadTs: "1", ref: "t:1" }).text, /We've replied 3 times and they've written a fourth time without saying it's resolved/);
  assert.match(messageFor({ ...t4.action, kind: "reminder", escalation: { where: "<#C1>" } }, {}).text, /wrote a fourth time on a ticket/);
  const c6 = [...c4, { id: "m7", ts: 8 * H, side: "us", text: "x" }, { id: "m8", ts: 9 * H, side: "client", text: "Still broken" }];
  assert.equal((await decide({ messages: c6, state: t4.state, deps: deps() })).why, "already handled this episode");
});

test("test mode (Brandon, 2026-11-09: 'send all pings to my DMs'): the ticket warning goes to the DM, no @-mention, no Escalate button, own state", async () => {
  const dmPosts = [];
  let cards = 0;
  const p = pass({ env: { ESCALATION_WATCH: "test" }, dm: { post: async (m) => { dmPosts.push(m); return { ts: "d1" }; } }, postCard: async () => { cards++; } });
  p.args.store.setMeta("esctest:42", JSON.stringify({ escCheckedAt: 0 }));
  assert.equal(await ticketPass(p.args), 1);
  assert.equal(p.posts.length, 0, "nothing in the DA channel");
  assert.equal(cards, 0, "no ticket card posted for a test");
  const m = dmPosts[0];
  assert.match(m.text, /^🧪 _Test: would post in the DA thread of <https:\/\/hs\/42\|ticket 42>/);
  assert.doesNotMatch(m.text, /<@/);
  assert.match(m.text, /🚨 \*Escalation suggested\* @erika: /);
  const els = m.blocks.find((b) => b.type === "actions").elements;
  assert.deepEqual(els.map((e) => e.action_id), ["esc_why"]);
  assert.equal(els[0].options[0].value, "already|tt:42|e1");
  assert.equal(JSON.parse(p.args.store.getMeta("esctest:42")).escWarnedFor, "e1");
  assert.equal(JSON.parse(p.args.store.getMeta("watch:42")).escWarnedFor, undefined, "the real state is untouched");
});

test("test mode, first pass: records under esctest without reading", async () => {
  let reads = 0;
  const p = pass({ env: { ESCALATION_WATCH: "test" }, dm: { post: async () => ({ ts: "d" }) }, hsTickets: { emails: async () => { reads++; return THREAD; }, closeTimes: async () => [] } });
  assert.equal(await ticketPass(p.args), 0);
  assert.equal(reads, 0);
  assert.equal(JSON.parse(p.args.store.getMeta("esctest:42")).escCheckedAt, Date.parse("2026-11-02T18:00:00Z"));
});

test("dropdown in the test DM: honored, state under esctest/enttest, replies stay in that DM", async () => {
  const DM = "D0TESTDM01";
  const store = memStore({ "esctest:42": JSON.stringify({ escWarnedFor: "e1" }), "enttest:C080TT2SHJ4:2100.000001": JSON.stringify({ escWarnedFor: "2100.000001" }) });
  const app = fakeApp(); register(app, { store, daChannel: DA, channels: [DA, DM], findLinked: async () => null });
  const a = pick("satisfied|tt:42|e1", DM);
  await app.actions.esc_why(a);
  assert.equal(JSON.parse(store.getMeta("esctest:42")).escQuiet, "e1");
  assert.ok([...a.client.posts, ...a.client.updates].every((x) => x.channel === DM));
  assert.match(a.client.posts[0].text, /record\/0-5\/42/);
  const b = pick("handled|st:C080TT2SHJ4:2100.000001|2100.000001", DM);
  await app.actions.esc_why(b);
  assert.equal(JSON.parse(store.getMeta("enttest:C080TT2SHJ4:2100.000001")).escQuiet, "2100.000001");
  const c = pick("satisfied|tt:42|e1", "C0SOMEWHERE");
  await app.actions.esc_why(c);
  assert.equal(c.client.posts.length + c.client.updates.length, 0, "any other channel is ignored");
});

test("ESCALATION_WATCH accepts test", () => {
  assert.equal(mode({ ESCALATION_WATCH: "test" }), "test");
});

const { createTestDm, findForRef } = require("./escalationWatch");
test("the test DM poster: posts only to the DM channel it was given, links unfurled off", async () => {
  const calls = [];
  class FakeWeb { constructor() { this.chat = { postMessage: async (p) => { calls.push(p); return { ts: "9.9" }; } }; } }
  const dm = createTestDm({ channel: "D0TESTDM01", WebClient: FakeWeb });
  assert.deepEqual(await dm.post({ text: "hi", channel: "C080TT2SHJ4", thread_ts: "1.1" }), { ts: "9.9" });
  assert.deepEqual([calls[0].channel, calls[0].thread_ts, calls[0].unfurl_links], ["D0TESTDM01", "1.1", false], "a channel in the message can't redirect it");
  await assert.rejects(createTestDm({ channel: "", WebClient: FakeWeb }).post({ text: "x" }), /ESCALATION_TEST_DM/);
  await assert.rejects(createTestDm({ channel: "C0BER0XHD2S", WebClient: FakeWeb }).post({ text: "x" }), /not a DM/);
});

test("findForRef: a ticket searches by its id, DA thread and customer email; an Enterprise thread by the client's emails and names", async () => {
  const got = [];
  const search = async (o) => { got.push(o); return { where: "<#C1>", link: "p" }; };
  const r = await findForRef("tt:42", {}, { search, fetchTicket: async (id) => ({ id, stageName: "Waiting on us" }), customerEmail: async () => "matt@client.com", readDaThread: async () => [{ text: "x" }] });
  assert.deepEqual(r, { where: "<#C1>", link: "p" });
  assert.deepEqual([got[0].ticket.id, got[0].customer.emails, got[0].threadMessages.length], ["42", ["matt@client.com"], 1]);
  const reg = { clients: [{ name: "CG Pro", tier: "Enterprise", slackChannel: "C080TT2SHJ4", emails: [{ email: "a@becomecgpro.com" }], aliases: ["CG Pro"] }] };
  await findForRef("s:C080TT2SHJ4:2100.000001", {}, { search, reg });
  assert.deepEqual(got[1].customer, { emails: ["a@becomecgpro.com"], names: ["CG Pro"] });
  assert.equal(await findForRef("st:C0UNKNOWN1:1.1", {}, { search, reg }), null);
});
