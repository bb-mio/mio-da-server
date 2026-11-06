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
