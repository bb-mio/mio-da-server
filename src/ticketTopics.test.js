const test = require("node:test");
const assert = require("node:assert");
const T = require("./ticketTopics");

const DAY = 864e5;
const now = Date.parse("2026-10-05T12:00:00Z");
const at = (d) => new Date(now - d * DAY).toISOString();
const t = (d, topic, ask = "", brand = "Mio") => ({ createdate: at(d), topic, ask, brand });

const tickets = [
  t(1, "Imports & integrations", "Zoom recordings not importing"),
  t(2, "Imports & integrations", "Zoom recordings not importing"),
  t(3, "Imports & integrations", "Zoom recordings not importing"),
  t(2, "Login & member access", "can't log in to hub"),
  t(4, "Login & member access", "can't log in to hub", "TME"),
  t(5, "Cancellations & refunds", "cancel subscription"),
  t(1, T.NOT_SUPPORT), t(2, T.NOT_SUPPORT),
  { createdate: at(1), topic: T.BROADCAST, subject: "Re: the November 2 workshop is cancelled", brand: "TME" },
  { createdate: at(1), topic: T.BROADCAST, subject: "RE: Re: the November 2 workshop is cancelled", brand: "TME" },
  { createdate: at(1), topic: T.BROADCAST, subject: "1 please, thanks. Re: the November 2 workshop is cancelled", brand: "TME" },
  t(1, undefined),
  t(8, "Imports & integrations", "Zoom recordings not importing"),
  t(9, "Login & member access", "magic link not arriving"),
  t(10, "Login & member access", "can't log in to hub"),
  t(11, "Login & member access", "can't log in to hub"),
];

test("tally: last 7 days by topic and ask; spam and unlabelled kept out of the counts", () => {
  const cur = T.tally(tickets, now - 7 * DAY, now);
  assert.deepEqual([cur.total, cur.noise, cur.unlabelled], [6, 2, 1]);
  assert.deepEqual([...cur.broadcasts], [["the November 2 workshop is cancelled", 3]]);
  assert.equal(cur.topics.get("Imports & integrations"), 3);
  assert.equal(cur.asks.get("Zoom recordings not importing"), 3);
  assert.deepEqual([...cur.brands], [["Mio", 5], ["TME", 1]]);
});

test("render: ranked topics with the change from the week before, and the most requested asks", () => {
  const cur = T.tally(tickets, now - 7 * DAY, now), prev = T.tally(tickets, now - 14 * DAY, now - 7 * DAY);
  const out = T.renderTopics(cur, prev);
  assert.equal(out.split("\n")[0], "*Tickets, last 7 days:* 6 support requests (Mio 5, TME 1), plus 2 spam or marketing not counted. The week before: 4.");
  assert.match(out, /\n1\. Imports & integrations: 3 \(↑ from 1\)\n2\. Login & member access: 2 \(↓ from 3\)\n3\. Cancellations & refunds: 1 \(↑ from 0\)/);
  assert.match(out, /\*Most requested:\* Zoom recordings not importing \(3\) · can't log in to hub \(2\)\n\*Replies to broadcast emails \(not counted above\):\* 3 to "the November 2 workshop is cancelled"$/);
  assert.match(T.renderTopics(T.tally([], 0, 1), T.tally([], 0, 1)), /none labelled yet/);
});

test("labels: only known topics survive; spam gets no ask", () => {
  const m = T.parseLabels({ items: [
    { id: 1, topic: "Imports & integrations", ask: "  Zoom recordings   not importing " },
    { id: 2, topic: "Something invented", ask: "x" },
    { id: 3, topic: T.NOT_SUPPORT, ask: "buy followers" },
    { id: 4, topic: T.BROADCAST, ask: "option 1" },
    { topic: "Hub emails" },
  ] });
  assert.deepEqual([...m], [["1", { topic: "Imports & integrations", ask: "Zoom recordings not importing" }], ["2", { topic: "Other support", ask: "x" }], ["3", { topic: T.NOT_SUPPORT, ask: "" }], ["4", { topic: T.BROADCAST, ask: "" }]]);
  assert.deepEqual(T.parseLabels(null), new Map());
});

test("prompt: the fixed topic list, the spam bucket, and recent asks to reuse", () => {
  const p = T.buildPrompt([{ id: "9", subject: "Zoom Integration Issue", content: "recordings not showing" }], ["Zoom recordings not importing"]);
  assert.match(p, /- Login & member access\n/);
  assert.match(p, /- Not a support request \(spam, phishing/);
  assert.match(p, /Reuse wording from this recent list whenever it fits: "Zoom recordings not importing"/);
  assert.match(p, /\{"id":"9","subject":"Zoom Integration Issue","text":"recordings not showing"\}/);
});
