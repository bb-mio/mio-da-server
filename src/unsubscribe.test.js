const test = require("node:test");
const assert = require("node:assert");
const { unsubscribe, formatResults, DEFAULT_TARGETS } = require("./unsubscribe");

// Stand-in for the 127.0.0.1 worker. Records what it was asked to do.
function fakeWorker(handler) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ path: url.replace(/^https?:\/\/[^/]+/, ""), body });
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
