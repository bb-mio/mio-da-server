const test = require("node:test");
const assert = require("node:assert");
const r = require("./router");

const CUSTOMERS = [{ name: "The Alliance (ManTalks)", names: ["ManTalks", "The Alliance"], domains: ["alliance.mantalks.com"], emails: ["malina@mantalks.com"], v2_hub_hashes: ["YoRnnJ2Ryd"] }];
const route = (ask, extra = {}) => { const d = r.decide({ ask, customers: CUSTOMERS, ...extra }); return d && d.route; };

test("explicit words and links pick the side", () => {
  assert.equal(route("how do I add a coupon in V3?"), "v3");
  assert.equal(route("member sees a blank page on https://hub.member.dev/acme/home"), "v3");
  assert.equal(route("is MIO-5966 out yet?"), "v3");
  assert.equal(route("what's the status of SRCH-7759"), "v2");
  assert.equal(route("customer on legacy can't log in"), "v2");
  assert.equal(route("hub at https://acme.membership.io/home won't load"), "v2");
  assert.equal(route("see https://app.hubspot.com/contacts/123/record/0-5/456 please"), "v2");
});

test("V2 and V3 together, or a comparison, means both", () => {
  assert.equal(route("they used folder auto-sync in V2, what's the V3 version?"), "both");
  assert.equal(route("V2 vs V3 coupons"), "both");
  assert.equal(route("compare drip content in v3 to what they had"), "both");
  // "compare" with no V2/V3 signal is not a parity question
  assert.equal(route("compare monthly and annual pricing for this customer"), null);
});

test("a customer already on V3 routes to V3, and with V2 words to both", () => {
  assert.equal(route("ManTalks can't find their Zoom recordings"), "v3");
  assert.equal(route("member at alliance.mantalks.com can't log in"), "v3");
  assert.equal(route("hub YoRnnJ2Ryd shows the wrong logo"), "v3");
  assert.equal(route("The Alliance had a welcome email in V2, where is it now?"), "both");
  // a V2 link alone stays V2, but a V3 customer beats it
  assert.equal(route("https://alliance.mantalks.com/home is down"), "v3");
});

test("DA commands always go to the V2 assistant; draft follows the thread", () => {
  for (const a of ["jira-audit", "jira", "remember: X is Y", "escalate", "proceed with the build", "investigate deeper", "replicate it"]) {
    assert.equal(route(a, { prior: "v3" }), "v2", a);
  }
  assert.equal(route("jira MIO-6052 status?"), "v3");
  assert.equal(route("draft a reply", { prior: "v3" }), "v3");
  assert.equal(route("draft a reply", { prior: "v2" }), "v2");
  assert.equal(route("draft a reply"), "v2");
});

test("a follow-up keeps the thread's route unless the ask says otherwise", () => {
  assert.equal(route("and what about annual plans?", { prior: "v3" }), "v3");
  assert.equal(route("and in V2?", { prior: "v3" }), "v2");
  // first turn: the thread's own signals count, after the ask's
  const d = r.decide({ ask: "can they do this?", threadText: "card: ticket from https://acme.membership.io", customers: CUSTOMERS });
  assert.equal(d.route, "v2");
  assert.match(d.why, /in the thread/);
  // nothing anywhere: the classifier decides
  assert.equal(r.decide({ ask: "how do refunds work?", customers: CUSTOMERS }), null);
});

test("inferPrior reads who already answered in the thread", () => {
  const specialists = { v2: { userId: "UDA" }, v3: { userId: "UV3" } };
  assert.equal(r.inferPrior([{ user: "U1" }, { user: "UDA" }], specialists), "v2");
  assert.equal(r.inferPrior([{ user: "UV3" }], specialists), "v3");
  assert.equal(r.inferPrior([{ user: "UV3" }, { user: "UDA" }], specialists), "both");
  assert.equal(r.inferPrior([{ user: "U1" }], specialists), null);
});

test("parseClassifier takes the JSON, rejects anything else", () => {
  assert.deepStrictEqual(r.parseClassifier('```json\n{"route":"V3","why":"names hub.member.dev"}\n```'), { route: "v3", why: "names hub.member.dev" });
  assert.equal(r.parseClassifier('{"route":"v4","why":"x"}'), null);
  assert.equal(r.parseClassifier("I think v3"), null);
  assert.equal(r.parseClassifier('{"route":"v2","why":"<@U123> *bold* — dash"}').why, "@U123 bold, dash");
});

test("lastDaTurn returns the newest DA answer", () => {
  const t = "\n\n--- agent: q1\n--- DA: first answer\n\n--- agent: q2\n--- DA: second answer";
  assert.equal(r.lastDaTurn(t), "second answer");
  assert.equal(r.lastDaTurn(""), "");
});

test("comparePrompt carries both answers and the parity map; a missing side is named", () => {
  const p = r.comparePrompt({ ask: "coupons?", v2: "V2 has coupons in Payments", v3: null, parity: "| Coupons | Payments | same | Payments | [v3-facts] |" });
  assert.match(p, /V2 has coupons in Payments/);
  assert.match(p, /missing: no answer came back/);
  assert.match(p, /\| Coupons \|/);
  assert.match(p, /Add no facts of your own/);
});

test("cleanCompare strips fences, mentions and em dashes, and keeps a header", () => {
  const out = r.cleanCompare("```\n- **Coupons**: V2 yes — V3 yes <@U1> <!channel>\n```");
  assert.match(out, /^\*\*⚖️ V2 vs V3\*\*/);
  assert.ok(!out.includes("—") && !out.includes("<@") && !out.includes("<!channel>") && !out.includes("```"));
});

test("statusText names the specialist in plain text, never as an @mention", () => {
  const s = r.statusText({ route: "v3", why: "the link is on member.dev", how: "signal" });
  assert.match(s, /member\.dev Digital Assistant/);
  assert.ok(!s.includes("<@"));
  assert.match(r.statusText({ route: "v2", why: "x", how: "default" }), /ask again with V3/);
});

// ── handleMention with fakes ─────────────────────────────────────────────────────────────
function harness({ classify = async () => '{"route":"v2","why":"guess"}', compare = async () => "**⚖️ V2 vs V3**\n- **X**: same", meta = {}, absent = [], specialists } = {}) {
  const posts = [], updates = [], asked = [], logs = [];
  const store = { m: { ...meta }, getMeta(k) { return this.m[k]; }, setMeta(k, v) { this.m[k] = v; } };
  const client = {
    reactions: { add: async () => ({}) },
    chat: { postMessage: async (a) => { posts.push(a); return { ts: `S${posts.length}` }; }, update: async (a) => { updates.push(a); return {}; } },
    conversations: { replies: async () => ({ messages: [] }) },
  };
  const spec = (k, userId) => ({
    name: k, userId,
    client: { conversations: { history: async () => { if (absent.includes(k)) { const e = new Error("x"); e.data = { error: "not_in_channel" }; throw e; } return { ok: true }; } } },
    ask: async (ev) => { asked.push([k, ev]); },
  });
  const deps = {
    client, store, log: (s) => logs.push(s),
    specialists: specialists || { v2: spec("v2", "UDA"), v3: spec("v3", "UV3") },
    usageRows: () => [], classify, compare, customers: () => CUSTOMERS, parity: () => "| map |",
    ephemeralChannels: ["CGUEST"], now: Date.now, sleep: async () => {}, waitMs: 1000, pollMs: 1,
  };
  return { deps, posts, updates, asked, logs, store };
}
const ev = (text, extra = {}) => ({ type: "app_mention", user: "U1", text: `<@UROUTER> ${text}`, channel: "C1", ts: "100.1", ...extra });

test("a V3 question goes to the V3 assistant only, and the route is stored", async () => {
  r._memberCache.clear();
  const h = harness();
  const out = await r.handleMention({ event: ev("is MIO-5966 live?"), deps: h.deps });
  await new Promise((s) => setImmediate(s));
  assert.equal(out.route, "v3");
  assert.deepStrictEqual(h.asked.map((a) => a[0]), ["v3"]);
  assert.equal(h.store.m["route:100.1"], "v3");
  assert.equal(h.posts[0].text, r.WORKING);
  assert.match(h.updates[0].text, /^🧭 \*V3\*/);
});

test("the specialist gets the event without its subtype (the DA drops subtyped events)", async () => {
  r._memberCache.clear();
  const h = harness();
  await r.handleMention({ event: ev("SRCH-1 screenshot", { subtype: "file_share" }), deps: h.deps });
  await new Promise((s) => setImmediate(s));
  assert.equal(h.asked[0][0], "v2");
  assert.equal(h.asked[0][1].subtype, undefined);
});

test("a message that also @mentions a specialist is left to it", async () => {
  const h = harness();
  const out = await r.handleMention({ event: ev("<@UV3> is this in V3?"), deps: h.deps });
  assert.equal(out.skipped, "direct");
  assert.equal(h.posts.length, 0);
});

test("bots and edits are ignored", async () => {
  const h = harness();
  assert.equal((await r.handleMention({ event: ev("v3?", { bot_id: "B1" }), deps: h.deps })).skipped, "not a person's mention");
  assert.equal((await r.handleMention({ event: ev("v3?", { subtype: "message_changed" }), deps: h.deps })).skipped, "not a person's mention");
});

test("guest channels hand straight to the DA and post nothing", async () => {
  const h = harness();
  const out = await r.handleMention({ event: ev("v3 question", { channel: "CGUEST" }), deps: h.deps });
  assert.equal(out.how, "guest channel");
  assert.deepStrictEqual(h.asked.map((a) => a[0]), ["v2"]);
  assert.equal(h.posts.length, 0);
});

test("no signal: the classifier decides; a failing classifier falls back to V2 with a note", async () => {
  r._memberCache.clear();
  let h = harness({ classify: async () => '{"route":"v3","why":"asks about member.dev menus"}' });
  let out = await r.handleMention({ event: ev("where are the email settings?"), deps: h.deps });
  assert.equal(out.route, "v3");
  assert.equal(out.how, "classifier");
  h = harness({ classify: async () => { throw new Error("timed out"); } });
  out = await r.handleMention({ event: ev("where are the email settings?"), deps: h.deps });
  assert.equal(out.route, "v2");
  assert.equal(out.how, "default");
  assert.match(h.updates[0].text, /ask again with V3/);
});

test("a specialist that isn't in the channel: ask for an invite, hand nothing over", async () => {
  r._memberCache.clear();
  const h = harness({ absent: ["v3"] });
  const out = await r.handleMention({ event: ev("v3 coupons?"), deps: h.deps });
  assert.deepStrictEqual(out.absent, ["v3"]);
  assert.equal(h.asked.length, 0);
  assert.match(h.updates[0].text, /member\.dev Digital Assistant_ isn't in this channel/);
  assert.equal(h.store.m["route:100.1"], undefined);
});

test("a specialist that isn't running is reported, not silently dropped", async () => {
  const h = harness({ specialists: { v2: null, v3: null } });
  h.deps.specialists = {};
  const out = await r.handleMention({ event: ev("SRCH-5 status"), deps: h.deps });
  assert.deepStrictEqual(out.missing, ["v2"]);
  assert.match(h.updates[0].text, /isn't running/);
});

test("both: asks both, waits for both answers, then posts the comparison", async () => {
  r._memberCache.clear();
  let prompt = "";
  const h = harness({ compare: async (p) => { prompt = p; return "- **Coupons**: V2 in Payments. V3 in Payments (same)."; } });
  // The specialists answer while the router waits.
  h.deps.specialists.v2.ask = async () => { h.store.m["transcript:100.1"] = "\n\n--- agent: q\n--- DA: V2 answer text"; };
  h.deps.specialists.v3.ask = async () => { h.store.m["v3answer:100.1"] = JSON.stringify({ at: Date.now() + 5, ok: true, text: "V3 answer text" }); };
  const out = await r.handleMention({ event: ev("coupons in V2 vs V3?"), deps: h.deps });
  assert.equal(out.compared, true);
  assert.match(prompt, /V2 answer text/);
  assert.match(prompt, /V3 answer text/);
  assert.match(prompt, /\| map \|/);
  const last = h.posts[h.posts.length - 1];
  assert.match(last.blocks[0].text, /^\*\*⚖️ V2 vs V3\*\*/);
  assert.ok(!last.text.includes("**"));
});

test("both: when neither answer arrives in time, say so instead of comparing nothing", async () => {
  r._memberCache.clear();
  let compared = false;
  const h = harness({ compare: async () => { compared = true; return "x"; } });
  let t = 0;
  h.deps.now = () => (t += 600);
  const out = await r.handleMention({ event: ev("V2 vs V3 drip?"), deps: h.deps });
  assert.equal(out.compared, true);
  assert.equal(compared, false);
  assert.match(h.posts[h.posts.length - 1].text, /Neither answer came back/);
});

test("waitForAnswers: a finished DA run with no transcript turn stops the wait", async () => {
  let polls = 0;
  const store = { getMeta: (k) => (k.startsWith("v3answer:") ? JSON.stringify({ at: 10, ok: true, text: "v3" }) : "") };
  const out = await r.waitForAnswers({
    rootTs: "1.1", since: 5, daBefore: "",
    deps: { store, now: () => 6, sleep: async () => { polls++; }, waitMs: 1e9, pollMs: 1, usageRows: () => [{ thread_ts: "1.1", source: "mention", status: "error" }] },
  });
  assert.equal(out.v2Done, true);
  assert.equal(out.v2, null);
  assert.equal(out.v3, "v3");
  assert.equal(polls, 1);
});
