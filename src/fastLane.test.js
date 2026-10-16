const test = require("node:test");
const assert = require("node:assert");
process.env.FAST_LANE_DIR = require("path").join(require("os").tmpdir(), "mioda-fastlane-test");
const { eligible, buildPrompt, answer, facts, NEED, MARK } = require("./fastLane");

const pre = { fastLane: true, accountText: "Account lookup for jo@studio.com: subscription S1: active · scale-USD-Monthly ($219)", ms: 3000 };

test("eligible: needs the prefetch's go-ahead and the record; a thread already answered quickly goes deep", () => {
  assert.equal(eligible(pre, "is jo@studio.com on Scale?"), true);
  assert.equal(eligible({ ...pre, fastLane: false }, "x"), false);
  assert.equal(eligible({ ...pre, accountText: null }, "x"), false);
  assert.equal(eligible(null, "x"), false);
  assert.equal(eligible(pre, `--- THREAD ---\nbot: *Yes* _⚡ ${MARK} (Nova + Chargebee) in 9s._\nme: dig deeper`), false);
  process.env.FAST_LANE = "0";
  try { assert.equal(eligible(pre, "x"), false); } finally { delete process.env.FAST_LANE; }
});

test("the prompt carries the request, the record and the way out", () => {
  const p = buildPrompt("is jo@studio.com on Scale?", pre);
  assert.match(p, /Request:\nis jo@studio\.com on Scale\?/);
  assert.match(p, /Full account record:\nAccount lookup for jo@studio\.com/);
  assert.match(p, /KEY FACTS:/);
  assert.match(p, /never call those their plan/i);
  assert.match(p, new RegExp(`reply with exactly ${NEED}`));
});

test("answer: no tools, no thinking, no fallback; adds the footer", async () => {
  let opts;
  const r = await answer("is jo@studio.com on Scale?", pre, { model: "haiku", run: async (prompt, o) => { opts = o; return "*Yes, Scale (monthly, $219).*\nActive, next billing Nov 14."; } });
  assert.equal(opts.model, "haiku");
  assert.equal(opts.thinkTokens, 0);
  assert.equal(opts.noFallback, true);
  assert.deepEqual(opts.extraArgs, ["--tools", '""', "--strict-mcp-config"]);
  assert.match(r.text, /^\*Yes, Scale \(monthly, \$219\)\.\*\nActive, next billing Nov 14\.\n\n_⚡ Quick answer from the account lookup \(Nova \+ Chargebee\) in \d+s\. For anything more, @mention me with "dig deeper"/);
});

test("answer: NEED_FULL_RUN, an empty reply or a failure hands back to the full run", async () => {
  assert.equal(await answer("why was she charged?", pre, { run: async () => NEED }), null);
  assert.equal(await answer("x", pre, { run: async () => "  " }), null);
  assert.equal(await answer("x", pre, { run: async () => { throw new Error("stalled"); } }), null);
});

test("facts: the plan comes from Chargebee, owned hubs and memberships are kept apart", () => {
  const a = {
    billing: { kind: "one", customer: { id: "cus_1" }, subscription: { id: "S1", status: "active", plan: { name: "basic-USD-Monthly", amount: 39 }, addons: [{ name: "50-additional-hours-USD-Monthly" }], nextBillingAt: 1794700000, count: 1 } },
    teamHubs: [{ team: { id: 14279, f: { name: "Dana" } }, hubs: [{ id: 31460, f: { title: "Sara Gallagher Bloom online", "prices": "CA$111" } }] }],
    memberships: [{ audience: { id: 1 }, hubs: [{ id: 30051, f: { title: "Membership.io Community", team: { label: "Membership.io Team", id: 65314 } } }] }],
  };
  const f = facts(a);
  assert.match(f, /^- Their membership\.io plan \(Chargebee subscription S1\): basic-USD-Monthly \(\$39\) \+ add-ons: 50-additional-hours-USD-Monthly · status active · next billing 2026-11-\d\d$/m);
  assert.match(f, /^- Owns \(Nova owner account\): team 14279 "Dana" with hubs "Sara Gallagher Bloom online"$/m);
  assert.match(f, /^- Member of \(audience records\): "Membership\.io Community" \(team Membership\.io Team\)$/m);
  assert.match(facts({ billing: { kind: "notfound" }, teamHubs: [], memberships: [] }), /no Chargebee customer with this email.*\n- Owns \(Nova owner account\): nothing.*\n- Member of \(audience records\): no hubs/s);
  assert.equal(facts(null), "");
});
