const test = require("node:test");
const assert = require("node:assert");
const { decide } = require("./ticketWatch");

const MON_0900 = "2026-09-28T13:00:00Z"; // Mon 09:00 EDT
const at = (iso) => new Date(iso);
const ticket = (over = {}) => ({ id: "1", stageName: "Waiting on us", stageId: "s-us", pipelineId: "p1", priority: "MEDIUM", ...over });
const res = (status) => ({ status, priority: "P3", tier: "grow", deadlineEst: 0, overdueMinutes: 30 });
const ours = { id: "e1", inbound: false }, theirs = { id: "e2", inbound: true };
const types = (d) => d.actions.map((a) => a.type + (a.level ? ":" + a.level : ""));

test("escalation: one note, then silence (no SLA pings)", () => {
  const esc = { source: "stage", where: "HubSpot", link: null };
  const d1 = decide({ ticket: ticket(), state: {}, now: at(MON_0900), escalation: esc, slaRes: res("breached") });
  assert.deepEqual(types(d1), ["escalated"]);
  const d2 = decide({ ticket: ticket(), state: d1.state, now: at(MON_0900), escalation: esc, slaRes: res("breached") });
  assert.deepEqual(types(d2), []);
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
  const rp = messageFor({ type: "sla", level: "reping", res: { priority: "P3", tier: "grow", deadlineEst: Date.UTC(2026, 8, 28, 17), overdueMinutes: 245 } }, { ticket: t, mention });
  assert.match(rp.text, /Still past SLA.*<@U123>.*4h 5m overdue/);
});
