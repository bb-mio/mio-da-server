const test = require("node:test");
const assert = require("node:assert");
const { unsubscribe, formatResults, DEFAULT_TARGETS } = require("./unsubscribe");

// Stand-in for the 127.0.0.1 worker. Records what it was asked to do. Its hub list
// (/hubs) is the two classic community hubs unless a test passes its own; /hubs calls
// aren't recorded, so `calls` is only the per-hub /read and /write traffic.
function fakeWorker(handler, hubs = DEFAULT_TARGETS.map((t) => ({ title: t.label, team: t.team, hub: t.hub }))) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (path === "/hubs") {
      if (hubs instanceof Error) throw hubs;
      return { ok: true, json: async () => ({ ok: true, hubs, teams: ["Membership.io Team", "TME Team"] }) };
    }
    calls.push({ path, body });
    const res = handler(body, calls.length);
    return { ok: true, json: async () => res };
  };
  return { calls, fetchImpl };
}

test("both community hubs are targeted, with email AND push turned off", async () => {
  const w = fakeWorker(() => ({ ok: true, member: { email: "a@b.com", name: "A" }, email_enabled: false, mobile_enabled: false }));
  const res = await unsubscribe("a@b.com", { fetchImpl: w.fetchImpl });
  assert.strictEqual(w.calls.length, 2, "one call per community hub");
  assert.deepStrictEqual(w.calls.map((c) => c.body.hub), ["54V7rOaR3m", "KxVbm0OR1P"]);
  for (const c of w.calls) {
    assert.strictEqual(c.path, "/write");
    assert.strictEqual(c.body.email_enabled, false);
    assert.strictEqual(c.body.mobile_enabled, false);
  }
  assert.ok(res.every((r) => r.status === "ok"));
});

test("each hub is sent its OWN team hash", async () => {
  const w = fakeWorker(() => ({ ok: true, member: { email: "a@b.com" }, email_enabled: false, mobile_enabled: false }));
  await unsubscribe("a@b.com", { fetchImpl: w.fetchImpl });
  const byHub = Object.fromEntries(w.calls.map((c) => [c.body.hub, c.body.team]));
  assert.strictEqual(byHub["54V7rOaR3m"], "J5e6kjw", "Membership.io team");
  assert.strictEqual(byHub["KxVbm0OR1P"], "6Mlmnz8", "TME team 3001 — a wrong team hash silently finds no member");
});

test("not being a member of one hub is reported, not treated as an error", async () => {
  const w = fakeWorker((body) => body.hub === "KxVbm0OR1P"
    ? { ok: false, error: "no audience member for a@b.com" }
    : { ok: true, member: { email: "a@b.com" }, email_enabled: false, mobile_enabled: false });
  const res = await unsubscribe("a@b.com", { fetchImpl: w.fetchImpl });
  assert.strictEqual(res[0].status, "ok");
  assert.strictEqual(res[1].status, "not_a_member");
  const text = formatResults("a@b.com", res);
  assert.match(text, /not a member, nothing to change/);
  assert.match(text, /notifications off/);
});

test("a hub the member does not belong to is reported as not-a-member, never as success", async () => {
  // The worker now refuses rather than falling back to the token owner's account.
  const w = fakeWorker((body) => body.hub === "KxVbm0OR1P"
    ? { ok: false, error: "impersonation did not take: asked for a@b.com but the session is admin@membership.io — they are not a member of this hub. Refusing to touch anyone's preferences." }
    : { ok: true, member: { email: "a@b.com" }, email_enabled: false, mobile_enabled: false });
  const res = await unsubscribe("a@b.com", { fetchImpl: w.fetchImpl });
  assert.strictEqual(res[1].status, "not_a_member", "must NOT be reported as an unexplained error");
  const text = formatResults("a@b.com", res);
  assert.match(text, /not a member, nothing to change/);
  // Assert on the TME LINE itself — the Community line legitimately says "✅".
  const tmeLine = text.split("\n").find((l) => /Membership Experience/.test(l));
  assert.ok(tmeLine && !/✅/.test(tmeLine), `must never claim success for that hub, got: ${tmeLine}`);
});

test("one hub failing does not prevent the other from being unsubscribed", async () => {
  const w = fakeWorker((body) => {
    if (body.hub === "54V7rOaR3m") throw new Error("worker exploded");
    return { ok: true, member: { email: "a@b.com" }, email_enabled: false, mobile_enabled: false };
  });
  const res = await unsubscribe("a@b.com", { fetchImpl: w.fetchImpl });
  assert.strictEqual(res[0].status, "error");
  assert.strictEqual(res[1].status, "ok", "the second hub must still be attempted");
});

test("a write that did not actually take is flagged, not reported as success", async () => {
  const w = fakeWorker(() => ({ ok: true, member: { email: "a@b.com" }, email_enabled: true, mobile_enabled: false }));
  const res = await unsubscribe("a@b.com", { fetchImpl: w.fetchImpl });
  assert.match(formatResults("a@b.com", res), /⚠️ still email=true/);
});

test("dry run reads and mutates nothing", async () => {
  const w = fakeWorker(() => ({ ok: true, member: { email: "a@b.com" }, email_enabled: true, mobile_enabled: true }));
  await unsubscribe("a@b.com", { dryRun: true, fetchImpl: w.fetchImpl });
  for (const c of w.calls) {
    assert.strictEqual(c.path, "/read");
    assert.strictEqual(c.body.email_enabled, undefined, "a dry run must not send preference changes");
  }
});

test("the default targets are the two community hubs", () => {
  assert.strictEqual(DEFAULT_TARGETS.length, 2);
  assert.match(DEFAULT_TARGETS[1].label, /Membership Experience/);
});

test("toggle message: a failed check says so, it is not 'not a member'", () => {
  const { formatToggle } = require("./unsubscribe");
  const failed = formatToggle("e@x.com", { member: false, enabled: null, results: [
    { label: "Membership.io Community", status: "error", error: "team switch 401" },
    { label: "The Membership Experience™", status: "not_a_member" },
  ] });
  assert.match(failed, /Couldn't check community notifications/);
  assert.match(failed, /Membership\.io Community — ❌ team switch 401/);
  assert.doesNotMatch(failed, /isn't a member/);
  const none = formatToggle("e@x.com", { member: false, enabled: null, results: [{ label: "A", status: "not_a_member" }] });
  assert.match(none, /isn't a member of the community hubs/);
});

test("all hubs: every hub the worker finds is unsubscribed, each with its own team", async () => {
  const hubs = [
    { title: "The Membership Experience™ 2024", team: "6Mlmnz8", hub: "oORq3L8pYg" },
    { title: "List Building Lab", team: "6Mlmnz8", hub: "8AVo2QXRrX" },
    { title: "Membership.io Community", team: "J5e6kjw", hub: "54V7rOaR3m" },
  ];
  const w = fakeWorker(() => ({ ok: true, member: { email: "d@m.com" }, email_enabled: false, mobile_enabled: false }), hubs);
  const res = await unsubscribe("d@m.com", { fetchImpl: w.fetchImpl });
  assert.deepStrictEqual(w.calls.map((c) => [c.body.team, c.body.hub, c.path]), hubs.map((h) => [h.team, h.hub, "/write"]));
  assert.deepStrictEqual(res.map((r) => r.label), hubs.map((h) => h.title));
  assert.match(formatResults("d@m.com", res), /List Building Lab — ✅ notifications off/);
});

test("all hubs: a member of none of our hubs is told plainly, and nothing is written", async () => {
  const w = fakeWorker(() => { throw new Error("should not be called"); }, []);
  const res = await unsubscribe("x@y.com", { fetchImpl: w.fetchImpl });
  assert.strictEqual(w.calls.length, 0);
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].status, "not_a_member");
  assert.match(formatResults("x@y.com", res), /Any of our hubs \(Membership\.io Team, TME Team\) — ➖ not a member[\s\S]*Nothing was changed/);
});

test("all hubs: if the hub list fails, the two main hubs are still done and the failure is shown", async () => {
  const w = fakeWorker(() => ({ ok: true, member: { email: "a@b.com" }, email_enabled: false, mobile_enabled: false }), new Error("worker /hubs returned 404"));
  const res = await unsubscribe("a@b.com", { fetchImpl: w.fetchImpl });
  assert.deepStrictEqual(w.calls.map((c) => c.body.hub), ["54V7rOaR3m", "KxVbm0OR1P"]);
  assert.strictEqual(res[0].status, "error");
  assert.match(res[0].error, /404; checked the two main community hubs instead/);
});
