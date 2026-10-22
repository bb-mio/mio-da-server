const test = require("node:test");
const assert = require("node:assert");
const { decide } = require("./ticketWatch");

const MON_0900 = "2026-09-28T13:00:00Z"; // Mon 09:00 EDT
const at = (iso) => new Date(iso);
const ticket = (over = {}) => ({ id: "1", stageName: "Waiting on us", stageId: "s-us", pipelineId: "p1", priority: "MEDIUM", ...over });
const res = (status) => ({ status, priority: "P3", tier: "grow", deadlineEst: 0, overdueMinutes: 30 });
const ours = { id: "e1", inbound: false }, theirs = { id: "e2", inbound: true };
const types = (d) => d.actions.map((a) => a.type + (a.level ? ":" + a.level : ""));

test("escalation found in Slack: one note, then silence (no SLA pings)", () => {
  const esc = { source: "slack", where: "<#C069EHJBV8W>", link: "p" };
  const d1 = decide({ ticket: ticket(), state: {}, now: at(MON_0900), escalation: esc, slaRes: res("breached") });
  assert.deepEqual(types(d1), ["escalated"]);
  const d2 = decide({ ticket: ticket(), state: d1.state, now: at(MON_0900), escalation: esc, slaRes: res("breached") });
  assert.deepEqual(types(d2), []);
});

test("stage or the DA's own Escalate line: pings pause silently (already visible, dry run said 20 noise posts)", () => {
  for (const source of ["stage", "da-escalate"]) {
    const d = decide({ ticket: ticket(), state: {}, now: at(MON_0900), escalation: { source, where: "x", link: null }, slaRes: res("breached") });
    assert.deepEqual(types(d), [], source);
    assert.equal(d.state.escalated, "x");
  }
});

test("thank-you after our reply: shadow by default, close when on, never twice for the same email", () => {
  const base = { ticket: ticket(), state: {}, now: at(MON_0900), escalation: null, emails: [ours, theirs], thankYou: { match: true, text: "thanks!" }, slaRes: res("breached") };
  assert.deepEqual(types(decide(base)), ["shadow-close"]);
  const on = decide({ ...base, autoclose: "on" });
  assert.deepEqual(types(on), ["close"]);
  assert.equal(on.actions[0].fromStage, "s-us");
  assert.deepEqual(types(decide({ ...base, autoclose: "on", state: on.state })), ["sla:breached"]); // same email: no re-close
  assert.deepEqual(types(decide({ ...base, autoclose: "off" })), ["sla:breached"]);
});

test("thank-you with nothing of ours before it is not a reopen", () => {
  const d = decide({ ticket: ticket(), state: {}, now: at(MON_0900), emails: [{ id: "a", inbound: true }, theirs], thankYou: { match: true, text: "thanks" }, slaRes: res("ok"), autoclose: "on" });
  assert.deepEqual(types(d), []);
});

test("SLA: warning once, breach once, re-ping every 4 business hours", () => {
  const w = decide({ ticket: ticket(), state: {}, now: at(MON_0900), slaRes: res("warning") });
  assert.deepEqual(types(w), ["sla:warning"]);
  assert.deepEqual(types(decide({ ticket: ticket(), state: w.state, now: at(MON_0900), slaRes: res("warning") })), []);
  const b = decide({ ticket: ticket(), state: w.state, now: at(MON_0900), slaRes: res("breached") });
  assert.deepEqual(types(b), ["sla:breached"]);
  assert.deepEqual(types(decide({ ticket: ticket(), state: b.state, now: at("2026-09-28T16:59:00Z"), slaRes: res("breached") })), []); // 12:59
  const r = decide({ ticket: ticket(), state: b.state, now: at("2026-09-28T17:00:00Z"), slaRes: res("breached") });            // 13:00
  assert.deepEqual(types(r), ["sla:reping"]);
  assert.equal(r.state.lastPingAt, "2026-09-28T17:00:00.000Z");
});

test("customer replies (ok) or ball leaves our court → state resets", () => {
  const st = { sla: "breached", lastPingAt: MON_0900 };
  assert.equal(decide({ ticket: ticket(), state: st, now: at(MON_0900), slaRes: res("ok") }).state.sla, "");
  assert.equal(decide({ ticket: ticket({ stageName: "Waiting on contact" }), state: st, now: at(MON_0900), slaRes: null }).state.sla, "");
});

const { messageFor, mentionFor } = require("./ticketWatch");

test("messages: owner mention in text (that's what notifies), Reopen button on a real close", () => {
  const t = ticket({ ownerEmail: "Remshar@searchie.io" });
  const mention = mentionFor(t, { "remshar@searchie.io": "U123" });
  assert.equal(mention, "<@U123>");
  assert.equal(mentionFor(ticket({ ownerEmail: "kat.b@membership.io" }), { "remshar@searchie.io": "U123" }), "");

  const close = messageFor({ type: "close", quote: "Ok all done, thanks!", fromStage: "s-us" }, { ticket: t, mention });
  assert.match(close.text, /Closed as resolved.*<@U123>/);
  assert.match(close.text, /> Ok all done, thanks!/);
  const btn = close.blocks.at(-1).elements[0];
  assert.equal(btn.action_id, "ticket_reopen");
  assert.equal(btn.value, "1|s-us");

  assert.match(messageFor({ type: "shadow-close", quote: "thanks!" }, { ticket: t, mention }).text, /Would close as resolved/);
  assert.match(messageFor({ type: "escalated", where: "<#C1>", link: "https://p" }, { ticket: t, mention }).text, /Escalated.*<#C1>.*SLA pings are paused/);
  // Over a weekend: 4,200 wall-clock minutes (70h) but only 360 business minutes.
  const rp = messageFor({ type: "sla", level: "reping", res: { priority: "P3", tier: "grow", deadlineEst: Date.UTC(2026, 9, 2, 12), overdueMinutes: 4200, overdueBusinessMinutes: 360 } }, { ticket: t, mention });
  assert.match(rp.text, /Still past SLA.*<@U123>.*\(overdue by 6 business hours\)\./);
  assert.doesNotMatch(rp.text, /70h/);
});

const { runTicketWatch } = require("./ticketWatch");

function world({ tickets, emails = {}, threads = {} }) {
  const meta = new Map(), posts = [], stages = [];
  const store = { get: (s, id) => threads[id], getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v), set: (s, id, ts) => { threads[id] = ts; } };
  return {
    meta, posts, stages, store,
    hubspot: { fetchOpenTickets: async () => tickets, fetchTierAcv: async () => null },
    hsTickets: { emails: async (id) => emails[id] || [], closedStageFor: async () => "closed-1", setStage: async (id, s) => stages.push([id, s]) },
    slack: { post: async (m) => { posts.push(m); return { ts: "9.9" }; } },
  };
}
const OLD = "2026-09-20T12:00:00Z"; // a week before: breached by Monday

test("run: only mapped owners, outside hours does nothing, state saved after posting", async () => {
  const w = world({
    tickets: [
      { id: "1", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD, priority: "MEDIUM" },
      { id: "2", stageName: "Waiting on us", ownerEmail: "kat.b@membership.io", createdAt: OLD, priority: "MEDIUM" },
    ],
    threads: { 1: "1.1", 2: "2.2" },
  });
  const deps = { ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900) };
  assert.deepEqual(await runTicketWatch({ ...deps, canPost: () => false }), { skipped: "outside hours", posts: 0 });
  const r = await runTicketWatch({ ...deps, canPost: () => true });
  assert.equal(r.posts, 1);
  assert.equal(w.posts[0].thread_ts, "1.1");
  assert.match(w.posts[0].text, /SLA breach.*<@UZ>/);
  assert.equal(JSON.parse(w.meta.get("watch:1")).sla, "breached");
  assert.equal(w.meta.get("watch:2"), undefined); // kat.b is not one of the six
  assert.equal((await runTicketWatch({ ...deps, canPost: () => true })).posts, 0); // no double ping
});

test("run: live close moves the HubSpot stage BEFORE posting; a failed stage change posts nothing", async () => {
  const tickets = [{ id: "5", stageName: "Waiting on us", stageId: "s-us", pipelineId: "p1", ownerEmail: "zyra@membership.io", createdAt: OLD }];
  const emails = { 5: [{ id: "e1", inbound: false, text: "Here's the fix" }, { id: "e2", inbound: true, text: "Ok all done, thanks!" }] };
  const w = world({ tickets, emails, threads: { 5: "5.5" } });
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, autoclose: "on" });
  assert.deepEqual(w.stages, [["5", "closed-1"]]);
  assert.match(w.posts[0].text, /Closed as resolved/);

  const w2 = world({ tickets, emails, threads: { 5: "5.5" } });
  w2.hsTickets.setStage = async () => { throw new Error("403"); };
  await runTicketWatch({ ...w2, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, autoclose: "on", log: () => {} });
  assert.equal(w2.posts.length, 0);
  assert.equal(w2.meta.get("watch:5"), undefined); // retried next poll
});

test("run: the thank-you close needs Jev to agree, asked once per reply; its share shows on the note", async () => {
  const tickets = [{ id: "6", stageName: "Waiting on us", stageId: "s-us", pipelineId: "p1", ownerEmail: "zyra@membership.io", createdAt: OLD }];
  const emails = { 6: [{ id: "e1", inbound: false, text: "Here's the fix" }, { id: "e2", inbound: true, text: "Ok all done, thanks!" }] };
  const run = (w, secondOpinion) => runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, secondOpinion, log: () => {} });
  const w = world({ tickets, emails, threads: { 6: "6.6" } });
  const asked = [];
  const agree = async (ty, text, o) => (asked.push(o.emailId), { ...ty, second: 0.97 });
  await run(w, agree);
  assert.match(w.posts[0].text, /Would close as resolved.*Jev agrees \(97%\)/);
  await run(w, agree);
  assert.deepEqual(asked, ["e2"]); // handled reply: not asked again

  const w2 = world({ tickets, emails, threads: { 6: "6.6" } });
  await run(w2, async (ty) => ({ match: false, reason: "second opinion: only 20% a thank-you", second: 0.2 }));
  assert.ok(w2.posts.every((p) => !/close as resolved/i.test(p.text)));
  assert.equal(JSON.parse(w2.meta.get("watch:6")).closedEmailId, undefined);
});

test("run: Slack search only when about to ping; a hit becomes an escalation note instead", async () => {
  const w = world({ tickets: [{ id: "7", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD }], threads: { 7: "7.7" } });
  let searches = 0;
  const searchSlack = async () => { searches++; return [{ channelId: "C069EHJBV8W", permalink: "p", text: "ticket 7" }]; };
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, searchSlack, ownChannel: "C0BER0XHD2S" });
  assert.equal(searches, 1);
  assert.match(w.posts[0].text, /Escalated.*<#C069EHJBV8W>/);
});

test("run: legacy sla:<id> state is honored (no re-ping storm on rollout)", async () => {
  const w = world({ tickets: [{ id: "8", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD }], threads: { 8: "8.8" } });
  w.meta.set("sla:8", "breached");
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true });
  assert.equal(w.posts.length, 0);
});

const { register } = require("./ticketWatch");

test("Reopen: restores the stage, replaces the button with who reopened", async () => {
  let handler; const stages = [], updates = [];
  register({ action: (id, fn) => { assert.equal(id, "ticket_reopen"); handler = fn; } }, { hsTickets: { setStage: async (id, s) => stages.push([id, s]) }, log: () => {} });
  const client = { chat: { update: async (m) => updates.push(m), postEphemeral: async () => {} } };
  await handler({ ack: async () => {}, client, body: {
    actions: [{ value: "5|s-us" }], user: { id: "U1" }, channel: { id: "C1" },
    message: { ts: "5.6", text: "✅ Closed", blocks: [{ type: "section", text: { type: "mrkdwn", text: "✅ Closed" } }, { type: "actions", elements: [] }] },
  } });
  assert.deepEqual(stages, [["5", "s-us"]]);
  assert.equal(updates[0].blocks.some((b) => b.type === "actions"), false);
  assert.match(updates[0].blocks.at(-1).elements[0].text, /Reopened by <@U1>/);
});

test("run: a hit only in a bot feed (not an escalation channel) still gets the SLA ping", async () => {
  const w = world({ tickets: [{ id: "9", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD }], threads: { 9: "9.9" } });
  const searchSlack = async () => [{ channelId: "C0BE9TWUAFK", permalink: "p", text: "ticket 9" }];
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, searchSlack, escalationChannels: new Set(["C069EHJBV8W"]) });
  assert.match(w.posts[0].text, /SLA breach/);
});

test("run: every post turns link previews off (a Slack permalink preview renders as 'Part of this message can't be shown here')", async () => {
  const w = world({ tickets: [{ id: "10", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD }], threads: { 10: "10.1" } });
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true });
  assert.equal(w.posts.length, 1);
  assert.equal(w.posts[0].unfurl, false);
});

const FRI_0900 = Date.parse("2026-09-25T13:00:00Z"); // a full business day before MON_0900

test("customer waiting on us: one ping per unanswered stretch (first message after our last reply)", () => {
  const out = { id: "o1", inbound: false }, in1 = { id: "i1", inbound: true, text: "Still broken", ts: FRI_0900 }, in2 = { id: "i2", inbound: true, text: "Also tried Edge", ts: FRI_0900 };
  const base = { ticket: ticket(), now: at(MON_0900), slaRes: res("ok") };
  const d1 = decide({ ...base, state: {}, emails: [out, in1] });
  assert.deepEqual(types(d1), ["waiting"]);
  assert.equal(d1.actions[0].first.id, "i1");
  assert.deepEqual(types(decide({ ...base, state: d1.state, emails: [out, in1] })), []); // same stretch
  assert.deepEqual(types(decide({ ...base, state: d1.state, emails: [out, in1, in2] })), []); // they wrote again before we replied
  const out2 = { id: "o2", inbound: false }, in3 = { id: "i3", inbound: true, text: "One more question", ts: FRI_0900 };
  assert.deepEqual(types(decide({ ...base, state: d1.state, emails: [out, in1, in2, out2, in3] })), ["waiting"]); // we replied, then they wrote
  assert.deepEqual(types(decide({ ...base, state: {}, emails: [out] })), []); // ball is with them
});

test("waiting ping: not for a thank-you, not escalated, not outside our court; an SLA ping in the same pass covers it", () => {
  const e = [{ id: "o1", inbound: false }, { id: "i1", inbound: true, text: "x", ts: FRI_0900 }];
  assert.deepEqual(types(decide({ ticket: ticket(), state: {}, now: at(MON_0900), emails: e, thankYou: { match: true, text: "thanks" }, slaRes: res("ok"), autoclose: "off" })), []);
  assert.deepEqual(types(decide({ ticket: ticket(), state: {}, now: at(MON_0900), emails: e, escalation: { source: "stage", where: "x" }, slaRes: res("ok") })), []);
  assert.deepEqual(types(decide({ ticket: ticket({ stageName: "Waiting on contact" }), state: {}, now: at(MON_0900), emails: e, slaRes: null })), []);
  const w = decide({ ticket: ticket(), state: {}, now: at(MON_0900), emails: e, slaRes: res("warning") });
  assert.deepEqual(types(w), ["sla:warning"]);
  assert.deepEqual(types(decide({ ticket: ticket(), state: w.state, now: at(MON_0900), emails: e, slaRes: res("warning") })), []); // no late duplicate
});

test("waiting message: owner mention, when they wrote (ET), SLA due, their latest message without the quoted history", () => {
  const sla = require("./sla");
  const action = { type: "waiting", count: 2, first: { ts: Date.parse("2026-09-29T22:28:00Z") },
    latest: { text: "I tried Edge too, same thing.\n\nOn Fri, Sep 25, 2026 at 2:11 PM Erika <help@membership.io> wrote:\n> Hi Mandy" },
    res: { status: "ok", deadlineEst: sla.toEst(new Date("2026-10-02T21:00:00Z")) } };
  assert.equal(messageFor(action, { ticket: ticket(), mention: "<@UE>" }).text,
    "💬 *Customer waiting* <@UE>: 2 messages, the first from Tue, Sep 29, 6:28 PM ET, are waiting for a reply. SLA due *Oct 2, 5:00 PM EST*.\n> I tried Edge too, same thing.");
  assert.match(messageFor({ ...action, count: 1 }, { ticket: ticket(), mention: "<@UE>" }).text, /<@UE>: a message from Tue, Sep 29, 6:28 PM ET is waiting for a reply\./);
});

test("run: a customer waiting on us gets the owner pinged once, even with auto-close off", async () => {
  const tickets = [{ id: "7", stageName: "Waiting on us", ownerEmail: "erika@membership.io", createdAt: MON_0900, lastCustomerResponseAt: MON_0900, priority: null }];
  const emails = { 7: [{ id: "o", inbound: false, text: "Here you go", ts: 1 }, { id: "i", inbound: true, text: "Still not working", ts: Date.parse(MON_0900) }] };
  const w = world({ tickets, emails, threads: { 7: "7.7" } });
  const deps = { ...w, mapping: { "erika@membership.io": "UE" }, now: at("2026-09-28T14:00:00Z"), canPost: () => true, autoclose: "off" };
  assert.equal((await runTicketWatch(deps)).posts, 1);
  assert.equal(w.posts[0].thread_ts, "7.7");
  assert.match(w.posts[0].text, /^💬 \*Customer waiting\* <@UE>: a message from Mon, Sep 28, 9:00 AM ET/);
  assert.equal((await runTicketWatch(deps)).posts, 0);
});

test("waiting message: no quote line when the email has no text (HTML-only mail)", () => {
  const action = { type: "waiting", count: 1, first: { ts: Date.parse("2026-09-30T07:48:00Z") }, latest: { text: "" }, res: { status: "ok", deadlineEst: 0 } };
  assert.doesNotMatch(messageFor(action, { ticket: ticket(), mention: "<@UZ>" }).text, /\n/);
});

test("run: a ticket marked as spam gets no 'customer waiting' ping; the SLA pings still go out as the safety net", async () => {
  const tickets = [
    { id: "8", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: MON_0900, lastCustomerResponseAt: MON_0900, priority: null },
    { id: "9", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD, priority: "MEDIUM" },
  ];
  const e = [{ id: "o", inbound: false, text: "hi", ts: 1 }, { id: "i", inbound: true, text: "Paid collaboration?", ts: Date.parse(MON_0900) }];
  const w = world({ tickets, emails: { 8: e, 9: e }, threads: { 8: "8.8", 9: "9.9" } });
  const deps = { ...w, mapping: { "zyra@membership.io": "UZ" }, now: at("2026-09-28T14:00:00Z"), canPost: () => true, isSpam: async () => true };
  assert.equal((await runTicketWatch(deps)).posts, 1);
  assert.equal(w.posts[0].thread_ts, "9.9");
  assert.match(w.posts[0].text, /SLA breach/);
  assert.equal(JSON.parse(w.meta.get("watch:8")).waitingFor, "i"); // recorded: not re-checked every pass
});

test("waiting ping waits for 1 business hour (Karen Monroe was pinged 4 minutes after writing, 2026-09-30)", () => {
  const e = (iso) => [{ id: "o1", inbound: false }, { id: "i1", inbound: true, text: "x", ts: Date.parse(iso) }];
  const now = at("2026-09-30T14:37:00Z"); // Wed 10:37 ET
  const soon = decide({ ticket: ticket(), state: {}, now, emails: e("2026-09-30T14:33:00Z"), slaRes: res("ok") }); // 10:33, 4 min ago
  assert.deepEqual(types(soon), []);
  assert.equal(soon.state.waitingFor, undefined); // not recorded: it pings once the hour is up
  assert.deepEqual(types(decide({ ticket: ticket(), state: {}, now: at("2026-09-30T15:33:00Z"), emails: e("2026-09-30T14:33:00Z"), slaRes: res("ok") })), ["waiting"]); // 11:33
  // An after-hours email: the hour counts from 9 AM, so Tue 6:28 PM pings Wed 10:00.
  assert.deepEqual(types(decide({ ticket: ticket(), state: {}, now: at("2026-09-30T13:59:00Z"), emails: e("2026-09-29T22:28:00Z"), slaRes: res("ok") })), []);
  assert.deepEqual(types(decide({ ticket: ticket(), state: {}, now: at("2026-09-30T14:00:00Z"), emails: e("2026-09-29T22:28:00Z"), slaRes: res("ok") })), ["waiting"]);
});

// ---------- "Customer replied" posts (Brandon, 2026-10-22) ----------
const { replyActions } = require("./ticketWatch");
const T0 = Date.parse("2026-10-22T14:00:00Z"), T1 = Date.parse("2026-10-22T15:00:00Z");
const tk = (lastAt) => ({ id: "9", lastCustomerResponseAt: lastAt ? new Date(lastAt).toISOString() : null });
const mail = (id, ts, inbound, text = "It still shows a blank screen after I sign in.") => ({ id, ts, inbound, text, from: inbound ? "jess@example.com" : "brandon.b@membership.io", attachments: 0 });

test("replies: the first pass only records where the ticket stands (no backlog posted at rollout)", () => {
  const r = replyActions({ ticket: tk(T0 - 864e5), state: {}, now: new Date(T0) });
  assert.deepEqual(r.actions, []);
  assert.equal(r.state.replySeenAt, T0);
  assert.equal(r.state.replyCheckedAt, T0 - 864e5);
  const none = replyActions({ ticket: tk(null), state: {}, now: new Date(T0) });
  assert.equal(none.state.replySeenAt, T0, "a ticket with no reply time yet is seen up to now, so its older emails never post");
});

test("replies: a new customer email posts once; ours and thank-yous don't; an email not readable yet is retried, then given up", () => {
  const seeded = { replySeenAt: T0, replyCheckedAt: T0 - 864e5 };
  const emails = [mail("a", T0 - 3600e3, true), mail("b", T0 - 1800e3, false), mail("c", T1, true)];
  const r = replyActions({ ticket: tk(T1), state: seeded, emails, fetched: true });
  assert.deepEqual(r.actions.map((a) => [a.type, a.emails.map((e) => e.id), a.count]), [["replied", ["c"], 1]]);
  assert.deepEqual([r.state.replySeenAt, r.state.replyCheckedAt, r.state.replyRetries], [T1, T1, 0]);
  assert.deepEqual(replyActions({ ticket: tk(T1), state: r.state, emails, fetched: true }).actions, [], "never twice");
  const thanks = replyActions({ ticket: tk(T1), state: seeded, emails: [mail("d", T1, true, "Thank you so much!")], fetched: true });
  assert.deepEqual(thanks.actions, [], "a thank-you is the close note's job");
  let s = seeded;
  for (let i = 1; i <= 5; i++) {
    const w = replyActions({ ticket: tk(T1), state: s, emails: [mail("a", T0 - 3600e3, true)], fetched: true });
    assert.equal(w.state.replyCheckedAt, seeded.replyCheckedAt, `pass ${i}: HubSpot's time moved but the email isn't there yet: check again`);
    s = w.state;
  }
  assert.equal(replyActions({ ticket: tk(T1), state: s, emails: [], fetched: true }).state.replyCheckedAt, T1, "after 6 passes it moves on");
  assert.deepEqual(replyActions({ ticket: tk(T1), state: seeded, emails, fetched: false }).actions, [], "nothing without the emails");
});

test("replies: the post mentions the owner in the text, quotes the reply without its history, and has Run DA + HubSpot", () => {
  const m = messageFor({ type: "replied", count: 1, emails: [{ ...mail("c", T1, true, "I can reach the login page but get a blank screen after signing in.\n\nOn Tue, Oct 13, 2026 at 1:07 PM Brandon wrote:\n> try clearing your cache"), attachments: 2 }] },
    { ticket: { id: "49296570410" }, mention: "<@UB>" });
  assert.match(m.text, /^💬 \*Customer replied\* <@UB>\n\*Thu, Oct 22, 11:00 AM ET\* · jess@example\.com · 📎 2 attachments\n> I can reach the login page but get a blank screen after signing in\.$/);
  assert.doesNotMatch(m.text, /clearing your cache/);
  const [run, open] = m.blocks[1].elements;
  assert.deepEqual([run.action_id, run.value], ["run_va", "49296570410"]);
  assert.equal(open.url, "https://app.hubspot.com/contacts/23365482/record/0-5/49296570410");
});

test("run: a customer reply posts in the ticket's thread in any stage; the rollout pass posts nothing; spam gets none", async () => {
  const t = { id: "1", stageName: "Waiting on contact", ownerEmail: "brandon.b@membership.io", createdAt: OLD, priority: "MEDIUM", lastCustomerResponseAt: new Date(T0 - 864e5).toISOString() };
  const w = world({ tickets: [t], threads: { 1: "1.1" }, emails: { 1: [mail("c", T1, true)] } });
  const deps = { ...w, mapping: { "brandon.b@membership.io": "UB" }, canPost: () => true };
  assert.equal((await runTicketWatch({ ...deps, now: new Date(T0) })).posts, 0, "rollout pass");
  t.lastCustomerResponseAt = new Date(T1).toISOString();
  assert.equal((await runTicketWatch({ ...deps, now: new Date(T1 + 300e3) })).posts, 1);
  assert.equal(w.posts[0].thread_ts, "1.1");
  assert.match(w.posts[0].text, /^💬 \*Customer replied\* <@UB>/);
  assert.equal((await runTicketWatch({ ...deps, now: new Date(T1 + 600e3) })).posts, 0, "not again");
  const s = world({ tickets: [{ ...t, lastCustomerResponseAt: new Date(T0 - 864e5).toISOString() }], threads: { 1: "1.1" }, emails: { 1: [mail("c", T1, true)] } });
  const sdeps = { ...s, mapping: { "brandon.b@membership.io": "UB" }, canPost: () => true, isSpam: async () => true };
  await runTicketWatch({ ...sdeps, now: new Date(T0) });
  s.hubspot.fetchOpenTickets = async () => [{ ...t, lastCustomerResponseAt: new Date(T1).toISOString() }];
  assert.equal((await runTicketWatch({ ...sdeps, now: new Date(T1 + 300e3) })).posts, 0, "a ticket marked spam gets no reply post");
});
