const test = require("node:test");
const assert = require("node:assert");
const watch = require("./communityWatch");

// Brandon -> his Slack id; the map is keyed by BOTH audience id and audience hash.
const MAP = { "351632270": "U07EHN238HZ", "2aOkQ8DJNXqAE": "U07EHN238HZ", "347193999": "U018UQCPGPR" };

test("parseActionUrl pulls post, slug and comment/reply hashes", () => {
  const p = watch.parseActionUrl("/hub/54V7rOaR3m/discussions/lBqLMb61N2/help-with-7-day-trial-set-up?comment=w6O4pqKZOY");
  assert.deepStrictEqual(p, { postHash: "lBqLMb61N2", slug: "help-with-7-day-trial-set-up", commentHash: "w6O4pqKZOY", replyHash: null });
  const q = watch.parseActionUrl("/hub/x/discussions/JgPpzE9EN6/using-kit?comment=DpOvgjK8Xz&reply=abc123");
  assert.strictEqual(q.replyHash, "abc123");
  assert.strictEqual(watch.parseActionUrl("/hub/x/files/abc"), null);
});

test("communityUrl builds a deep link to the comment", () => {
  assert.strictEqual(
    watch.communityUrl({ postHash: "lBqLMb61N2", slug: "help", commentHash: "w6O4pqKZOY" }),
    "https://community.membership.io/discussions/lBqLMb61N2/help?comment=w6O4pqKZOY"
  );
});

test("classifyNotification: a reply to a watched member becomes an alert", () => {
  const n = {
    id: "bcb35045", event_type: "reply", created_by: 392583227,
    action_url: "/hub/x/discussions/lBqLMb61N2/help-with-7-day-trial-set-up?comment=w6O4pqKZOY",
    created_at: "2026-08-04T19:34:27.000000Z",
  };
  const a = watch.classifyNotification(n, MAP, "351632270");
  assert.strictEqual(a.kind, "reply");
  assert.strictEqual(a.slackId, "U07EHN238HZ");
  assert.strictEqual(a.postHash, "lBqLMb61N2");
  assert.strictEqual(a.commentHash, "w6O4pqKZOY");
});

test("classifyNotification ignores broadcasts, reactions and unwatched people", () => {
  const base = { id: "1", action_url: "/hub/x/discussions/aa/bb?comment=cc" };
  assert.strictEqual(watch.classifyNotification({ ...base, event_type: "broadcast" }, MAP, "351632270"), null);
  assert.strictEqual(watch.classifyNotification({ ...base, event_type: "reaction" }, MAP, "351632270"), null);
  assert.strictEqual(watch.classifyNotification({ ...base, event_type: "reply" }, MAP, "999"), null);
});

test("classifyReply skips our own follow-up and a teammate's answer", () => {
  const parent = { hash: "w6O4pqKZOY", audienceId: "351632270" };
  const fromMember = { hash: "r1", audienceId: "392583227", authorName: "Lyanne", bodyText: "thanks!", createdAt: "2026-08-04T15:34:27Z" };
  const a = watch.classifyReply(fromMember, parent, MAP);
  assert.strictEqual(a.slackId, "U07EHN238HZ");
  assert.strictEqual(a.replyHash, "r1");
  assert.strictEqual(a.commentHash, "w6O4pqKZOY");
  assert.strictEqual(watch.classifyReply({ ...fromMember, audienceId: "351632270" }, parent, MAP), null); // own follow-up
  assert.strictEqual(watch.classifyReply({ ...fromMember, audienceId: "347193999" }, parent, MAP), null); // Zyra answered
  assert.strictEqual(watch.classifyReply(fromMember, { hash: "x", audienceId: "555" }, MAP), null);        // not our comment
});

test("classifyMention matches on audience hash (top-level comments carry no ids)", () => {
  const c = { hash: "c1", audienceId: "392583227", authorName: "Lyanne", bodyText: "@Brandon B help", createdAt: "2026-08-04T15:00:00Z", mentionedIds: [], mentionedHashes: ["2aOkQ8DJNXqAE"] };
  const a = watch.classifyMention(c, MAP);
  assert.strictEqual(a.kind, "mention");
  assert.strictEqual(a.slackId, "U07EHN238HZ");
  assert.strictEqual(a.commentHash, "c1");
  // and on numeric id, which the reply resource does expose
  assert.strictEqual(watch.classifyMention({ ...c, mentionedHashes: [], mentionedIds: ["351632270"] }, MAP).slackId, "U07EHN238HZ");
  // staff mentioning staff isn't an inbound request
  assert.strictEqual(watch.classifyMention({ ...c, audienceId: "347193999" }, MAP), null);
});

test("slaStage counts covered hours (6am-10pm ET, 7 days)", () => {
  const start = "2026-08-03T09:00:00-04:00"; // Monday 9am ET
  // 12 covered hrs from 9am: 13h left today, so it lands 9pm the SAME day.
  assert.strictEqual(watch.slaStage(start, new Date("2026-08-03T20:00:00-04:00")), 0);
  assert.strictEqual(watch.slaStage(start, new Date("2026-08-03T21:30:00-04:00")), 12);
  // 24 covered hrs: 13h Monday + 11h from Tuesday 6am = Tuesday 5pm.
  assert.strictEqual(watch.slaStage(start, new Date("2026-08-04T18:00:00-04:00")), 24);
});

test("the clock now runs on weekends, but never overnight", () => {
  const friEvening = "2026-08-07T16:30:00-04:00"; // Friday 4:30pm ET
  // 5.5h left Friday + 6.5h from Saturday 6am = Saturday 12:30pm.
  assert.strictEqual(watch.slaStage(friEvening, new Date("2026-08-08T09:00:00-04:00")), 0);
  assert.strictEqual(watch.slaStage(friEvening, new Date("2026-08-08T13:00:00-04:00")), 12);
  // Nothing accrues between 10pm and 6am: a 2am post's 2-hour check waits for 8am.
  const overnight = "2026-08-03T02:00:00-04:00";
  assert.strictEqual(watch.questionStage(overnight, new Date("2026-08-03T04:00:00-04:00")), 0);
  assert.strictEqual(watch.questionStage(overnight, new Date("2026-08-03T09:00:00-04:00")), watch.STAGE_FIRST);
});

test("questionStage: 2 hours, then end of that coverage day, then 24h breach", () => {
  const posted = "2026-08-03T09:30:00-04:00"; // Monday 9:30am ET
  const at = (iso) => watch.questionStage(posted, new Date(iso));
  assert.strictEqual(at("2026-08-03T11:00:00-04:00"), 0);                    // 1.5h in
  assert.strictEqual(at("2026-08-03T11:45:00-04:00"), watch.STAGE_FIRST);    // past 2h
  assert.strictEqual(at("2026-08-03T22:30:00-04:00"), watch.STAGE_EOD);      // after 10pm
  assert.strictEqual(at("2026-08-04T18:00:00-04:00"), watch.STAGE_BREACH);   // 24 covered hrs
});

test("a late-evening post does not hit EOD before its 2-hour check", () => {
  const posted = "2026-08-03T21:00:00-04:00"; // Monday 9pm — only 1h of window left
  // 2h lands Tuesday 7am, so Monday's 10pm close must NOT count as this post's EOD.
  assert.strictEqual(watch.questionStage(posted, new Date("2026-08-03T23:00:00-04:00")), 0);
  assert.strictEqual(watch.questionStage(posted, new Date("2026-08-04T08:00:00-04:00")), watch.STAGE_FIRST);
  assert.strictEqual(watch.questionStage(posted, new Date("2026-08-04T22:30:00-04:00")), watch.STAGE_EOD);
});

test("a Saturday post is chased the same day", () => {
  const posted = "2026-08-08T10:00:00-04:00"; // Saturday 10am
  assert.strictEqual(watch.questionStage(posted, new Date("2026-08-08T11:00:00-04:00")), 0);
  assert.strictEqual(watch.questionStage(posted, new Date("2026-08-08T13:00:00-04:00")), watch.STAGE_FIRST);
});

test("a 0-24 all-days coverage window degenerates to plain wall clock", () => {
  const cov = { startHour: 0, endHour: 24, days: [0, 1, 2, 3, 4, 5, 6] };
  const posted = "2026-08-03T02:00:00-04:00";
  assert.strictEqual(watch.questionStage(posted, new Date("2026-08-03T03:30:00-04:00"), { coverage: cov }), 0);
  assert.strictEqual(watch.questionStage(posted, new Date("2026-08-03T04:30:00-04:00"), { coverage: cov }), watch.STAGE_FIRST);
});

test("unansweredPostText pings the group and escalates wording", () => {
  const post = { title: "Help with 7-day trial set up", url: "https://community.membership.io/discussions/lBqLMb61N2/help" };
  const M = "<!subteam^S07F3LY1659>";
  assert.match(watch.unansweredPostText(post, watch.STAGE_FIRST, M), /<!subteam\^S07F3LY1659>.*2 hours/s);
  assert.match(watch.unansweredPostText(post, watch.STAGE_EOD, M), /end of day/);
  assert.match(watch.unansweredPostText(post, watch.STAGE_BREACH, M), /SLA breach.*24 hours/s);
  assert.match(watch.unansweredPostText(post, watch.STAGE_FIRST, M), /Open in Community/);
});

test("alert and SLA ping text mention the right person and link the comment", () => {
  const alert = { kind: "reply", slackId: "U07EHN238HZ", actorName: "Lyanne Campbell", body: "Thank you, please open a ticket", postHash: "lBqLMb61N2", slug: "help", commentHash: "w6O4pqKZOY", replyHash: "r1" };
  const t = watch.alertText(alert);
  assert.match(t, /<@U07EHN238HZ>/);
  assert.match(t, /Lyanne Campbell\* replied to your comment/);
  assert.match(t, /community\.membership\.io\/discussions\/lBqLMb61N2/);
  assert.match(watch.slaPingText(alert, 12), /12 hours/);
  assert.match(watch.slaPingText(alert, 24), /24 hours/);
});
