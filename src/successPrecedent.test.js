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
