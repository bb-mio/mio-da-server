const test = require("node:test");
const assert = require("node:assert");
const { pickThreads, DEPLOY_NOTE } = require("./escalationThreads");

const ESC = new Set(["C069EHJBV8W"]); // #8-mio-engineer-support
const ch = (id, name, extra = {}) => ({ id, name, is_ext_shared: false, is_mpim: false, ...extra });
const m = (channel, user, ts, text, thread) => ({ channel, user, ts, text, permalink: `https://x.slack.com/archives/${channel.id}/p${ts.replace(".", "")}${thread ? `?thread_ts=${thread}&cid=${channel.id}` : ""}` });

// Shaped on the real "SRCH-7693" hits (2026-09-30 / 10-01).
const hits = [
  m(ch("C069EHJBV8W", "8-mio-engineer-support"), "U07EHN238HZ", "1790778848.000100", "Can we get this escalated - Wayne Stiles request, asking since February SRCH-7693"),
  m(ch("C08FMEK8UTW", "8-mio-development", { is_private: true }), "U07AHJU4W7R", "1790800000.000200", "We have this request from enterprise client: SRCH-7693", "1790799000.000100"),
  m(ch("CVD2S9188", "8-searchie-jenkins"), "U06BL7K6UJV", "1790866250.782879", "searchie prod - #961 Changes: SRCH-7693"),
  m(ch("C0C0G02JUVD", "mpdm-adam--jamal--rashid--brandon.b", { is_mpim: true }), "U07EHN238HZ", "1790700000.000300", "Two known bugs SRCH-7693 and SRCH-7691"),
  m(ch("C0WAYNE", "8-mio-wayne", { is_ext_shared: true }), "UWAYNE", "1790600000.000400", "any update on SRCH-7693?", "1790500000.000100"),
  m(ch("C069EHJBV8W", "8-mio-engineer-support"), "UCLAUDIU", "1790900000.000500", "please see below tickets that were pushed in production today: SRCH-7693", "1790899000.000100"),
  m(ch("C069EHJBV8W", "8-mio-engineer-support"), "U0AV0N4KMJR", "1790650000.000600", "Brandon - 4 tickets SRCH-7693"), // the DA's own bug report
  m(ch("C069EHJBV8W", "8-mio-engineer-support"), "UJAYR", "1790779000.000700", "SRCH-7693 is mine", "1790778848.000100"), // later reply in the same thread
];
const isPerson = (u) => u !== "U0AV0N4KMJR" && u !== "U06BL7K6UJV";

test("threads: escalation channel, group DM and client channel kept; dev, bots, deploy round-ups dropped", () => {
  const t = pickThreads(hits, { escalationChannels: ESC, isPerson });
  assert.deepEqual(t.map((x) => [x.kind, x.channel, x.rootTs]), [
    ["client", "C0WAYNE", "1790500000.000100"],
    ["group", "C0C0G02JUVD", "1790700000.000300"],
    ["escalation", "C069EHJBV8W", "1790778848.000100"],
  ]);
  assert.equal(t[2].mentioner, "U07EHN238HZ"); // the escalation itself, not the later reply
  assert.equal(t[2].url, "https://northresults.slack.com/archives/C069EHJBV8W/p1790778848000100");
});

test("threads: capped, and nothing found means nothing", () => {
  assert.equal(pickThreads(hits, { escalationChannels: ESC, isPerson, max: 1 }).length, 1);
  assert.deepEqual(pickThreads([], { escalationChannels: ESC }), []);
});

test("deploy round-ups are recognised, escalations are not", () => {
  for (const s of ["please see below tickets that were pushed in production today:", "these two tickets have been fixed and pushed to production", "Live on production: release v2", "SRCH-7642 deployed to production"]) assert.ok(DEPLOY_NOTE.test(s), s);
  for (const s of ["Can we get this escalated - Wayne Stiles request", "this breaks production for the client", "any update on SRCH-7693?"]) assert.ok(!DEPLOY_NOTE.test(s), s);
});
