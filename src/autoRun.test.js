// src/autoRun.test.js
const test = require("node:test");
const assert = require("node:assert");
const { isOn, mode } = require("./autoRun");
const at = (iso) => new Date(iso);

test("off Mon-Fri 9-5 Eastern, on otherwise and all weekend, across both DST changes", () => {
  assert.equal(isOn(at("2026-11-05T14:00:00Z")), false);   // Thu 9:00 EST
  assert.equal(isOn(at("2026-11-05T13:59:00Z")), true);    // Thu 8:59 EST
  assert.equal(isOn(at("2026-11-05T21:59:00Z")), false);   // Thu 16:59 EST
  assert.equal(isOn(at("2026-11-05T22:00:00Z")), true);    // Thu 17:00 EST
  assert.equal(isOn(at("2026-11-07T17:00:00Z")), true);    // Sat noon
  assert.equal(isOn(at("2026-11-08T17:00:00Z")), true);    // Sun noon
  assert.equal(isOn(at("2026-10-27T13:30:00Z")), false);   // Tue 9:30 EDT
  assert.equal(isOn(at("2026-10-27T12:30:00Z")), true);    // Tue 8:30 EDT
  assert.equal(isOn(at("2027-03-15T13:30:00Z")), false);   // Mon 9:30 EDT, after the spring change
});

test("AUTO_DA override: on / off / dry / schedule (default)", () => {
  const thuNoon = at("2026-11-05T17:00:00Z");
  assert.equal(mode({}), "schedule");
  assert.equal(isOn(thuNoon, { AUTO_DA: "on" }), true);
  assert.equal(isOn(at("2026-11-07T17:00:00Z"), { AUTO_DA: "off" }), false);
  assert.equal(mode({ AUTO_DA: "dry" }), "dry");
  assert.equal(isOn(thuNoon, { AUTO_DA: "dry" }), false);   // dry follows the schedule
  assert.equal(mode({ AUTO_DA: "nonsense" }), "schedule");
});

const { waitingOnUs, runKey, SUPPORT } = require("./autoRun");
const T = (p) => ({ id: "1", properties: { hs_pipeline: "26983269", hs_pipeline_stage: "61795077", hs_is_closed: "false", createdate: "2026-11-05T22:00:00Z", ...p } });

test("waiting on us: the customer's latest message is newer than our latest reply", () => {
  assert.equal(waitingOnUs(T({ hs_last_message_received_at: "2026-11-05T23:00:00Z", hs_last_message_sent_at: "2026-11-05T22:30:00Z" })), true);
  assert.equal(waitingOnUs(T({ hs_last_message_received_at: "2026-11-05T22:00:00Z", hs_last_message_sent_at: "2026-11-05T22:30:00Z" })), false); // an agent answered
  assert.equal(waitingOnUs(T({ hs_last_message_received_at: "2026-11-05T22:00:00Z" })), true);  // never answered
  assert.equal(waitingOnUs(T({ hs_pipeline_stage: "61795075" })), true);                         // a New ticket with no messages (form)
  assert.equal(waitingOnUs(T({ hs_pipeline_stage: "61795077" })), false);                        // no messages, not New: nothing to answer
  assert.equal(waitingOnUs(T({ hs_is_closed: "true", hs_last_message_received_at: "2026-11-05T23:00:00Z" })), false);
  assert.equal(waitingOnUs(T({ hs_pipeline_stage: SUPPORT.waitingOnDev, hs_last_message_received_at: "2026-11-05T23:00:00Z" })), false);
  assert.equal(waitingOnUs(T({ hs_pipeline: "0", hs_last_message_received_at: "2026-11-05T23:00:00Z" })), false); // TME - Support
});

test("one run per customer message", () => {
  assert.equal(runKey(T({ hs_last_message_received_at: "2026-11-05T23:00:00Z" })), "autorun:1:2026-11-05T23:00:00Z");
  assert.equal(runKey(T({})), "autorun:1:2026-11-05T22:00:00Z"); // no messages: keyed on creation
});

const { logOutcome, summaryText } = require("./autoRun");
const memStore = () => { const m = new Map(); return { getMeta: (k) => m.get(k), setMeta: (k, v) => m.set(k, v) }; };

test("outcomes go in the day log; the 9 AM summary lists them", () => {
  const s = memStore();
  logOutcome(s, { day: "2026-11-05", ticketId: "1", subject: "Login", status: "ok", caution: true, url: "https://hs/1" });
  logOutcome(s, { day: "2026-11-05", ticketId: "2", subject: "Upload", status: "skipped", reason: "an agent answered" });
  logOutcome(s, { day: "2026-11-05", ticketId: "3", subject: "Billing", status: "failed", reason: "HubSpot 500", url: "https://hs/3" });
  const text = summaryText([...JSON.parse(s.getMeta("autorun:log:2026-11-05"))], { label: "Overnight" });
  assert.match(text, /^\*Overnight:\* 1 ticket run, 1 ⚠️ caution, 1 failed, 1 skipped \(an agent answered\)/);
  assert.match(text, /<https:\/\/hs\/1\|Login>/);
  assert.match(text, /failed: <https:\/\/hs\/3\|Billing> \(HubSpot 500\)/);
  assert.equal(summaryText([], { label: "Overnight" }), "*Overnight:* no automatic DA runs.");
});
