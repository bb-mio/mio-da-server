const test = require("node:test");
const assert = require("node:assert");
const { createAlertPipeline } = require("./communityAlerts");

const REMSHAR = "351254793", SLACK = "U01J778FHR9";
const MAP = { [REMSHAR]: SLACK, "zYOxlaKjNjO7y": SLACK };

// In-memory stand-in for store.js (same surface the pipeline uses).
function fakeStore() {
  const seen = new Set(), alerts = new Map(), threads = new Map();
  return {
    get: (s, id) => threads.get(`${s}:${id}`),
    set: (s, id, ts) => threads.set(`${s}:${id}`, ts),
    has: (k, id) => seen.has(`${k}:${id}`),
    mark: (k, id) => seen.add(`${k}:${id}`),
    getAlert: (id) => alerts.get(id),
    addAlert: (a) => { if (!alerts.has(a.id)) alerts.set(a.id, { ...a, pinged: 0 }); },
    openAlerts: () => [...alerts.values()].filter((a) => !a.resolvedAt),
    resolveAlert: (id) => { const a = alerts.get(id); if (a) a.resolvedAt = "now"; },
    setAlertPing: (id, s) => { const a = alerts.get(id); if (a) a.pinged = s; },
    pruneAlerts: () => {},
  };
}

function fakeScraper() {
  return {
    fetchDiscussion: async () => ({ hash: "9KP2ayMJO0", title: "Where does Hub welcome email send?", slug: "welcome", authorName: "Ginny Gane", bodyText: "…", url: "https://community.membership.io/discussions/9KP2ayMJO0/welcome" }),
    fetchComments: async () => [],
    // The member's reply: it both answers Remshar's comment and @mentions him.
    fetchReplies: async () => ([{
      id: "wZlQoMZkOj", hash: "wZlQoMZkOj", parentHash: "PARENT1", audienceId: "392583227",
      authorName: "Ginny Gane", bodyText: "Thanks @Remshar Fuentes - that's perfect!",
      createdAt: new Date().toISOString(), isModerator: false,
      mentionedIds: [REMSHAR], mentionedHashes: [],
    }]),
    fetchReactions: async () => [],
  };
}

const build = (sent, extra = {}) => {
  const store = fakeStore();
  const p = createAlertPipeline({
    scraper: fakeScraper(), store, watchMap: MAP, log: () => {},
    slack: { post: async (m) => { sent.push(m.text); return { ts: "T1" }; } },
    mentionGraceMs: 0, ...extra,
  });
  p._store = store; // exposed so tests can assert on REGISTERED alerts
  return p;
};
// Replies are now surfaced by the avatar mirror, not the alert pipeline — so
// dedupe is measured by how many alerts get REGISTERED, not how many post.
const registered = (p) => p._store.openAlerts();

// The reply notification carries only ?comment=<parent>; the mention notification
// carries ?comment=<parent>&reply=<reply>. Different hashes, same event.
const replyNotif = { id: "n-reply", event_type: "reply", created_by: "392583227", created_at: new Date().toISOString(), action_url: "/hub/x/discussions/9KP2ayMJO0/welcome?comment=PARENT1" };
const mentionNotif = { id: "n-mention", event_type: "mention", created_by: "392583227", created_at: new Date().toISOString(), action_url: "/hub/x/discussions/9KP2ayMJO0/welcome?comment=PARENT1&reply=wZlQoMZkOj" };

test("reply + mention on the same comment produce ONE alert, not two", async () => {
  const sent = [];
  const p = build(sent);
  await p.onNotification(replyNotif, REMSHAR);
  await p.onNotification(mentionNotif, REMSHAR);
  // One event = one registered alert, and it's the reply (a reply is mirrored, so
  // it no longer POSTS here — the mention would have, but it's deduped away).
  assert.strictEqual(registered(p).length, 1, `expected 1 alert, got ${registered(p).length}`);
  assert.strictEqual(registered(p)[0].kind, "reply");
  assert.strictEqual(sent.filter((t) => /replied to your comment|mentioned you/.test(t)).length, 0, "reply is mirrored, must not post an alert");
});

test("a reply + its sibling mention still collapse to ONE alert when the mention arrives first", async () => {
  const sent = [];
  const p = build(sent);
  await p.onNotification(mentionNotif, REMSHAR);
  await p.onNotification(replyNotif, REMSHAR);
  // The invariant is one event = one alert (dedupe). Which of the pair wins the
  // shared key depends on ordering + the mention grace; the concurrent test covers
  // the grace path where the reply wins.
  assert.strictEqual(registered(p).length, 1);
});

test("concurrent delivery cannot slip both past the dedupe check", async () => {
  const sent = [];
  const p = build(sent);
  // Fire them together, the way Pusher actually delivers them.
  await Promise.all([p.onNotification(replyNotif, REMSHAR), p.onNotification(mentionNotif, REMSHAR)]);
  assert.strictEqual(registered(p).length, 1, `race produced ${registered(p).length} alerts`);
});

// This is the path that actually produced the duplicate in #mio-da: the poll
// backstop classifies the same reply twice (once as a reply to the staff comment,
// once as a mention of that same person) and used to emit both.
test("the poll backstop emits ONE alert for a reply that also mentions you", async () => {
  const sent = [];
  const p = build(sent);
  const now = new Date().toISOString();
  await p.pollOnce({
    snapshot: {
      posts: [{ hash: "9KP2ayMJO0", slug: "welcome", categoryId: 170, createdAt: now, authorIsStaff: false, title: "Where does Hub welcome email send?" }],
      comments: { "9KP2ayMJO0": [{ hash: "PARENT1", audienceId: REMSHAR, authorName: "Remshar", isModerator: true, createdAt: now, mentionedIds: [], mentionedHashes: [] }] },
    },
  });
  assert.strictEqual(registered(p).length, 1, `expected 1 alert, got ${registered(p).length}`);
  assert.strictEqual(registered(p)[0].kind, "reply");
  assert.strictEqual(sent.filter((t) => /replied to your comment/.test(t)).length, 0, "reply is mirrored, must not post an alert");
});

test("a mention with no reply alongside it still alerts", async () => {
  const sent = [];
  const p = build(sent);
  await p.onNotification({ ...mentionNotif, action_url: "/hub/x/discussions/9KP2ayMJO0/welcome?comment=OTHER9" }, REMSHAR);
  assert.strictEqual(sent.filter((t) => /mentioned you/.test(t)).length, 1);
});

test("two different members replying to the same comment both register (mirrored, not alerted)", async () => {
  const sent = [];
  const p = build(sent);
  await p.onNotification(replyNotif, REMSHAR);
  await p.onNotification({ ...replyNotif, id: "n-reply-2", created_by: "999888" }, REMSHAR);
  assert.strictEqual(registered(p).length, 2);
  assert.strictEqual(sent.filter((t) => /replied to your comment/.test(t)).length, 0, "replies are mirrored, not alerted");
});

// Resolving an alert has to be VISIBLE — the store knowing is not enough.
test("answering a reply ticks the post card (a reply has no alert message of its own)", async () => {
  const sent = [], reacted = [];
  const now = new Date().toISOString();
  const store = fakeStore();
  const scraper = fakeScraper();
  // Remshar answers after the member's reply -> the loop is closed.
  scraper.fetchReplies = async () => ([
    { id: "wZlQoMZkOj", hash: "wZlQoMZkOj", parentHash: "PARENT1", audienceId: "392583227", authorName: "Ginny Gane", bodyText: "Thanks!", createdAt: now, isModerator: false, mentionedIds: [], mentionedHashes: [] },
    { id: "later", hash: "later", parentHash: "PARENT1", audienceId: REMSHAR, authorName: "Remshar", bodyText: "you're welcome", createdAt: new Date(Date.now() + 60000).toISOString(), isModerator: true, mentionedIds: [], mentionedHashes: [] },
  ]);
  let n = 0;
  const p = createAlertPipeline({
    scraper, store, watchMap: MAP, log: () => {}, mentionGraceMs: 0,
    slack: {
      post: async (m) => { sent.push(m.text); return { ts: `TS${++n}` }; },
      react: async ({ thread_ts, emoji }) => reacted.push(`${thread_ts}:${emoji}`),
    },
  });

  // Alert first (no staff answer yet), so there is something open to resolve.
  scraper.fetchReplies = fakeScraper().fetchReplies;
  await p.onNotification(replyNotif, REMSHAR);
  assert.strictEqual(store.openAlerts().length, 1, "expected one open alert");
  const open = store.openAlerts()[0];
  assert.strictEqual(open.alertTs, null, "a reply is mirrored, so it has no alert message of its own");

  // Now Remshar answers in the community; the next sweep should tick it.
  scraper.fetchReplies = async () => ([
    { id: "later", hash: "later", parentHash: "PARENT1", audienceId: REMSHAR, authorName: "Remshar", bodyText: "you're welcome", createdAt: new Date(Date.now() + 60000).toISOString(), isModerator: true, mentionedIds: [], mentionedHashes: [] },
  ]);
  await p.pollOnce({ snapshot: { posts: [], comments: {} } });

  assert.strictEqual(store.openAlerts().length, 0, "alert should be resolved");
  assert.ok(reacted.some((r) => r.endsWith(":white_check_mark")), `expected a ✅, got ${JSON.stringify(reacted)}`);
  assert.ok(reacted.includes(`${open.threadTs}:white_check_mark`), "the post card should be ticked");
});

test("a Like on the reply also counts as handled", async () => {
  const reacted = [];
  const store = fakeStore();
  const scraper = fakeScraper();
  const p = createAlertPipeline({
    scraper, store, watchMap: MAP, log: () => {}, mentionGraceMs: 0,
    slack: { post: async () => ({ ts: "T1" }), react: async ({ thread_ts, emoji }) => reacted.push(`${thread_ts}:${emoji}`) },
  });
  await p.onNotification(replyNotif, REMSHAR);
  assert.strictEqual(store.openAlerts().length, 1);
  // No staff reply — but a staff Like on the member's reply.
  scraper.fetchReactions = async () => ([{ audienceId: REMSHAR, name: "Remshar", isModerator: true }]);
  await p.pollOnce({ snapshot: { posts: [], comments: {} } });
  assert.strictEqual(store.openAlerts().length, 0, "a Like should close the loop");
  assert.ok(reacted.length > 0, "and should tick it in Slack");
});

// The SLA sweep runs on a 5-minute poll, so a reply can land moments before a
// deadline. Resolution must be re-checked against the LIVE API at ping time, not
// inferred from whatever was true at the previous poll.
test("a reply 4 minutes before the deadline suppresses the ping", async () => {
  const createdAt = new Date(Date.now() - 3600e3).toISOString();   // inside the 48h guard
  const now = new Date(Date.now() + 72 * 3600e3);                  // well past the 24h stage
  const sent = [], reacted = [];
  const store = fakeStore();
  const scraper = fakeScraper();
  const p = createAlertPipeline({
    scraper, store, watchMap: MAP, log: () => {}, mentionGraceMs: 0,
    slack: { post: async (m) => { sent.push(m.text); return { ts: `TS${sent.length}` }; }, react: async ({ thread_ts }) => reacted.push(thread_ts) },
  });
  await p.onNotification({ ...replyNotif, created_at: createdAt }, REMSHAR);
  assert.strictEqual(store.openAlerts().length, 1);

  // Remshar answers 4 minutes before the sweep fires.
  scraper.fetchReplies = async () => ([{ id: "x", hash: "x", parentHash: "PARENT1", audienceId: REMSHAR, authorName: "Remshar", bodyText: "on it", createdAt: new Date(now.getTime() - 4 * 60e3).toISOString(), isModerator: true, mentionedIds: [], mentionedHashes: [] }]);
  await p.pollOnce({ snapshot: { posts: [], comments: {} }, now });

  assert.ok(!sent.some((t) => /business hours|unanswered after|heads up/.test(String(t))), `no SLA ping expected, got: ${sent.join(" | ")}`);
  assert.strictEqual(store.openAlerts().length, 0, "should be resolved");
  assert.ok(reacted.length >= 1, "and ticked");
});

// Control: without that reply the same setup MUST ping — otherwise the test above
// would pass for the wrong reason.
test("…but with nobody answering, that same deadline does ping", async () => {
  const createdAt = new Date(Date.now() - 3600e3).toISOString();
  const now = new Date(Date.now() + 72 * 3600e3);
  const sent = [];
  const p = createAlertPipeline({
    scraper: fakeScraper(), store: fakeStore(), watchMap: MAP, log: () => {}, mentionGraceMs: 0,
    slack: { post: async (m) => { sent.push(m.text); return { ts: "T" }; }, react: async () => {} },
  });
  await p.onNotification({ ...replyNotif, created_at: createdAt }, REMSHAR);
  await p.pollOnce({ snapshot: { posts: [], comments: {} }, now });
  assert.ok(sent.some((t) => /unanswered after \*24 hours\*/.test(String(t))), `expected a breach ping, got: ${sent.join(" | ")}`);
});

test("answering with a new top-level comment also counts (not just a threaded reply)", async () => {
  const createdAt = new Date(Date.now() - 3600e3).toISOString();
  const now = new Date(Date.now() + 72 * 3600e3);
  const sent = [], reacted = [];
  const store = fakeStore();
  const scraper = fakeScraper();
  const p = createAlertPipeline({
    scraper, store, watchMap: MAP, log: () => {}, mentionGraceMs: 0,
    slack: { post: async (m) => { sent.push(m.text); return { ts: `TS${sent.length}` }; }, react: async ({ thread_ts }) => reacted.push(thread_ts) },
  });
  await p.onNotification({ ...replyNotif, created_at: createdAt }, REMSHAR);
  // No new threaded reply — the answer is a fresh top-level comment on the post.
  scraper.fetchReplies = async () => [];
  scraper.fetchComments = async () => ([{ hash: "newtop", audienceId: REMSHAR, authorName: "Remshar", isModerator: true, createdAt: new Date(now.getTime() - 60e3).toISOString(), mentionedIds: [], mentionedHashes: [] }]);
  await p.pollOnce({ snapshot: { posts: [], comments: {} }, now });
  assert.ok(!sent.some((t) => /unanswered after/.test(String(t))), `should not chase an answered post: ${sent.join(" | ")}`);
  assert.strictEqual(store.openAlerts().length, 0);
});
