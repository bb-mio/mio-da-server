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

const { tick, isSpam } = require("./autoRun");
const ticket = (id, p) => ({ id, properties: { hs_pipeline: "26983269", hs_pipeline_stage: "61795077", hs_is_closed: "false", createdate: "2026-11-05T22:00:00Z", subject: `t${id}`, ...p } });

test("off shift: queue each waiting ticket once, skip thank-yous, respect the cap; on shift: drop queued runs", async () => {
  const store = memStore(); const queued = []; const dropped = [];
  const deps = {
    store, env: {}, now: new Date("2026-11-06T03:00:00Z"), log: () => {},
    hubspot: { searchOpenSupport: async () => [
      ticket("1", { hs_last_message_received_at: "2026-11-06T02:00:00Z" }),
      ticket("2", { hs_last_message_received_at: "2026-11-06T01:00:00Z", hs_last_message_sent_at: "2026-11-06T01:30:00Z" }), // answered
      ticket("3", { hs_last_message_received_at: "2026-11-06T02:30:00Z" }),
    ], getTicketEmails: async (id) => [{ direction: "INCOMING_EMAIL", text: id === "3" ? "Thanks so much, all sorted!" : "Still can't log in" }] },
    enqueue: (t, trigger) => queued.push([t.id, trigger]),
    dropQueued: () => dropped.push(1),
  };
  await tick(deps);
  assert.deepEqual(queued.map((q) => q[0]), ["1"]);
  assert.match(queued[0][1], /^after the customer's message on/);
  await tick(deps);
  assert.equal(queued.length, 1, "never twice for the same customer message");
  await tick({ ...deps, now: new Date("2026-11-06T15:00:00Z") }); // Fri 10 AM
  assert.equal(dropped.length, 1);
  const capped = memStore();
  await tick({ ...deps, store: capped, env: { AUTO_DA_MAX_PER_DAY: "0" } });
  assert.equal(queued.length, 1, "cap 0 queues nothing");
});

test("dry mode logs what it would run, once per customer message, and queues nothing", async () => {
  const queued = [], logs = [];
  const deps = { store: memStore(), env: { AUTO_DA: "dry" }, now: new Date("2026-11-07T17:00:00Z"), log: (m) => logs.push(m),
    hubspot: { searchOpenSupport: async () => [ticket("1", { hs_last_message_received_at: "2026-11-07T16:00:00Z" })], getTicketEmails: async () => [{ direction: "INCOMING_EMAIL", text: "help" }] },
    enqueue: () => queued.push(1), dropQueued: () => {} };
  await tick(deps);
  await tick(deps);
  assert.equal(queued.length, 0);
  assert.equal(logs.filter((l) => /\[dry\] would run ticket 1/.test(l)).length, 1);
});

test("spam is never auto-run: flagged by the poller (until Not spam) or marked by an agent", async () => {
  const store = memStore(); const queued = [];
  store.setMeta("spam:1", "1");
  store.getSpamMark = (id) => (String(id) === "3" ? { ticket_id: "3" } : null);
  const waiting = { hs_last_message_received_at: "2026-11-06T02:00:00Z" };
  await tick({ store, env: {}, now: new Date("2026-11-06T03:00:00Z"), log: () => {},
    hubspot: { searchOpenSupport: async () => [ticket("1", waiting), ticket("3", waiting), ticket("4", waiting)], getTicketEmails: async () => [{ direction: "INCOMING_EMAIL", text: "help" }] },
    enqueue: (t) => queued.push(t.id), dropQueued: () => 0 });
  assert.deepEqual(queued, ["4"]);
  assert.equal(isSpam(store, "1"), true);
  store.setMeta("spam:1", "0"); // the Not spam button
  assert.equal(isSpam(store, "1"), false);
});

test("a ticket without its Slack card yet waits for the next tick, unmarked", async () => {
  const store = memStore(); const queued = [];
  const cards = new Map([["4", "1793900000.1"]]);
  store.get = (kind, id) => (kind === "ticket" ? cards.get(String(id)) : undefined);
  const waiting = { hs_last_message_received_at: "2026-11-06T02:00:00Z" };
  const deps = { store, env: {}, now: new Date("2026-11-06T03:00:00Z"), log: () => {},
    hubspot: { searchOpenSupport: async () => [ticket("1", waiting), ticket("4", waiting)], getTicketEmails: async () => [{ direction: "INCOMING_EMAIL", text: "help" }] },
    enqueue: (t) => queued.push(t.id), dropQueued: () => 0 };
  await tick(deps);
  assert.deepEqual(queued, ["4"]);
  cards.set("1", "1793900000.2"); // the poller posted its card
  await tick(deps);
  assert.deepEqual(queued, ["4", "1"]);
});

const { covered } = require("./autoRun");

test("a message a DA run already covered (Run DA, the poller's draft) isn't run again", async () => {
  const store = memStore(); const queued = [];
  store.setMeta("autorun:ran:1", "2026-11-06T02:30:00Z"); // a run started after the customer's 02:00 message
  store.setMeta("autorun:ran:4", "2026-11-06T01:30:00Z"); // a run before it: the new message still needs one
  const waiting = { hs_last_message_received_at: "2026-11-06T02:00:00Z" };
  await tick({ store, env: {}, now: new Date("2026-11-06T03:00:00Z"), log: () => {},
    hubspot: { searchOpenSupport: async () => [ticket("1", waiting), ticket("4", waiting)], getTicketEmails: async () => [{ direction: "INCOMING_EMAIL", text: "help" }] },
    enqueue: (t) => queued.push(t.id), dropQueued: () => 0 });
  assert.deepEqual(queued, ["4"]);
  assert.equal(covered(store, ticket("1", waiting)), true);
  assert.equal(covered(store, ticket("1", {})), true, "no messages: a form ticket run after it was created");
  assert.equal(covered(store, ticket("9", waiting)), false, "never run");
});
