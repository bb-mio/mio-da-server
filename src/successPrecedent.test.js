const test = require("node:test");
const assert = require("node:assert");
const { pick, plain, block } = require("./successPrecedent");

const K = "U044W8RLJ0K", P = "U01C2V325TR";
const ch = (name, extra = {}) => ({ id: `C${name}`, name, ...extra });
const msg = (user, ts, text, channel = ch("8-mio-success-questions")) => ({ user, ts, text, channel, permalink: `https://northresults.slack.com/archives/${channel.id}/p${ts.replace(".", "")}` });
const long = "To publish your Hub into a mobile app is a one-time fee of $6995 USD, and it takes about 6 weeks.";

test("only Karleigh's and Paulina's channel messages, newest first, once each; DMs and one-liners dropped", () => {
  const out = pick([
    msg(K, "1792006221.018599", long, ch("8-mio-teamjohnson")),
    msg(P, "1791000000.000001", `Paulina here: ${long}`),
    msg("U0OTHER", "1793000000.000001", long),                          // someone else
    msg(K, "1793000000.000002", long, ch("dm", { is_im: true })),       // a DM
    msg(K, "1793000000.000003", "ok thanks!"),                           // too short
    msg(K, "1792006221.018599", long, ch("8-mio-teamjohnson")),          // duplicate
  ]);
  assert.deepStrictEqual(out.map((m) => [m.who, m.channel]), [["Karleigh", "#8-mio-teamjohnson"], ["Paulina", "#8-mio-success-questions"]]);
  assert.strictEqual(out[0].date, "2026-10-14");
  assert.match(out[0].link, /^https:\/\/northresults\.slack\.com\/archives\/C8-mio-teamjohnson\/p1792006221018599$/);
});

test("Slack markup becomes readable text", () => {
  assert.strictEqual(plain("Hey <@U1|Sara Davids>! See <https://x.io/a|the guide> in <#C1|general> &amp; ask <!subteam^S1|support>"), "Hey @Sara Davids! See the guide (https://x.io/a) in #general & ask @support");
});

test("a customer success request gets their precedent and the rules; anything else gets nothing and searches nothing", async () => {
  const searched = [];
  const searchImpl = async (q) => { searched.push(q); return [msg(K, "1792006221.018599", long, ch("8-mio-teamjohnson"))]; };
  const b = await block("How much would it cost to get our hub built as a mobile app?", { searchImpl });
  assert.deepStrictEqual(searched, ["\"mobile app\""]);
  assert.match(b, /== CUSTOMER SUCCESS: how Karleigh and Paulina handled a mobile app build before/);
  assert.match(b, /Never invent prices, discounts or offers/);
  assert.match(b, /"Suggested outreach:" naming who to loop in \(Karleigh or Paulina/);
  assert.match(b, /1\. Karleigh, 2026-10-14, #8-mio-teamjohnson: To publish your Hub into a mobile app is a one-time fee of \$6995 USD/);
  searched.length = 0;
  assert.strictEqual(await block("Is there a way to add existing content to another playlist?", { searchImpl }), "");
  assert.deepStrictEqual(searched, []);
});

test("no precedent found, or Slack down: it says so instead of inventing", async () => {
  const none = await block("She wants to downgrade her plan", { searchImpl: async () => [] });
  assert.match(none, /No past messages from them on this were found\. Say so/);
  const logs = [];
  const down = await block("She wants to downgrade her plan", { searchImpl: async () => { throw new Error("Slack search: ratelimited"); }, log: (m) => logs.push(m) });
  assert.match(down, /No past messages/);
  assert.match(logs[0], /ratelimited/);
});

test("each precedent names whose thread it came from, and the rules say it's another customer's case", async () => {
  const reply = { ...msg(K, "1792596720.430209", "refund and let her know it was her membership account, we really gotta nail down the flow for those cancelling tme+"), permalink: "https://northresults.slack.com/archives/C075KKQHSHW/p1792596720430209?thread_ts=1792593347.032729&cid=C075KKQHSHW" };
  const asked = [];
  const b = await block("She wants to cancel her subscription", { searchImpl: async () => [reply], titlesImpl: async (msgs) => { asked.push(...msgs.map((m) => `${m.channelId}/${m.threadTs}`)); return { "C8-mio-success-questions/1792593347.032729": "Mio Cancel + Refund request for Mags Kirk" }; } });
  assert.deepStrictEqual(asked, ["C8-mio-success-questions/1792593347.032729"]);
  assert.match(b, /1\. Karleigh, 2026-10-\d\d, #8-mio-success-questions, in the thread "Mio Cancel \+ Refund request for Mags Kirk": refund and let her know/);
  assert.match(b, /from OTHER customers' cases/);
  assert.match(b, /Never say Karleigh or Paulina is this customer's contact, has handled them before, or has history with them unless this customer's own emails or tickets show it/);
});

test("only the request is classified: attached earlier emails, lookups and our section headers don't count", async () => {
  const { kindOf } = require("./requestKind");
  const prompt = [
    "--- THREAD ---", "Can you help one of my members access his account? When I try to select a plan ($47), it says I already have an active subscription.", "--- END THREAD ---",
    "--- HUBSPOT TICKET 1: this thread's ticket ---", "== CUSTOMER EMAIL (ticket sender) ==", "vic@x.com",
    "== THIS CONTACT'S EARLIER EMAILS (OTHER threads — a billing/cancellation dispute is not resolved until you've checked here) ==",
    "create a 100% off coupon and apply it to her subscription", "would like to jump on a strategy call we are happy to help",
    "== SCREENSHOTS ==", "/tmp/a.png", "--- END TICKET ---",
    "--- ALREADY LOOKED UP FOR YOU (by the server) ---", "wants to cancel her subscription", "--- END OF WHAT WAS LOOKED UP ---",
  ].join("\n");
  assert.deepStrictEqual(kindOf(prompt).topics, []);
  assert.ok(!kindOf(prompt).success);
  let searched = 0;
  assert.strictEqual(await block(prompt, { searchImpl: async () => { searched++; return []; } }), "");
  assert.strictEqual(searched, 0);
  assert.ok(kindOf("--- THREAD ---\nShe wants to cancel her subscription\n--- END THREAD ---").success);
});
