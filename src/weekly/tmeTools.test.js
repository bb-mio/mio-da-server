const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { tmeTools, weekStarts, weeklyLeads, segmentKey, weeksQuery, nicheEmailsQuery, spendQuery, weekStatsQuery, perLead } = require("./tmeTools");

const weekStartMs = Date.parse("2026-11-08T05:00:00Z"); // Sunday Nov 8, 00:00 Eastern

test("week starts: the last 8 Sundays, oldest first, across the daylight-saving change", () => {
  assert.deepEqual(weekStarts(weekStartMs), ["2026-09-20", "2026-09-27", "2026-10-04", "2026-10-11", "2026-10-18", "2026-10-25", "2026-11-01", "2026-11-08"]);
});

test("weekly leads: missing weeks are 0; the Grader starts at its first week with a lead", () => {
  const rows = [["2026-09-27", "644", "0"], ["2026-10-25", 580, 66], ["2026-11-01", 588, 63], ["2026-11-08", 329, 14]];
  const w = weeklyLeads(rows, weekStarts(weekStartMs));
  assert.equal(w.niche.length, 8);
  assert.deepEqual(w.niche.slice(0, 2), [{ from: "2026-09-20", leads: 0 }, { from: "2026-09-27", leads: 644 }]);
  assert.deepEqual(w.grader, [{ from: "2026-10-25", leads: 66 }, { from: "2026-11-01", leads: 63 }, { from: "2026-11-08", leads: 14 }]);
  assert.deepEqual(weeklyLeads([], ["2026-11-08"]).grader, [{ from: "2026-11-08", leads: 0 }], "no Grader leads yet: just this week");
});

test("segment answers map to their row, curly or straight apostrophes; anything else is unanswered", () => {
  assert.equal(segmentKey("I don’t have an idea, email list or audience yet"), "1");
  assert.equal(segmentKey("I'm making money off my idea, but it's not recurring"), "3");
  assert.equal(segmentKey("I have a membership and want to optimize it"), "4");
  assert.equal(segmentKey(null), "none");
});

test("cost per lead: spend over the campaign's leads, unknown when either is missing", () => {
  assert.equal(perLead(910.22, 213), 4.27);
  assert.equal(perLead(null, 213), null);
  assert.equal(perLead(500, 0), null);
  assert.match(spendQuery("2026-11-08", "%listbuilder%"), /toDate\('2026-11-08'\).*ILIKE '%listbuilder%'/s);
  assert.match(weekStatsQuery(123), /fromUnixTimestamp\(123\)/);
});

test("queries: bounded, bots out, staff emails out of Niche Check counts", () => {
  assert.match(weeksQuery(), /timestamp >= now\(\) - INTERVAL \d+ DAY/);
  assert.match(weeksQuery(), /bot_flagged/);
  assert.match(weeksQuery(), /NOT LIKE '%@membership\.io'/);
  assert.match(nicheEmailsQuery(123), /fromUnixTimestamp\(123\)/);
});

test("tmeTools: weeks from PostHog, segments from HubSpot (emails and graded pages), counts only out", async () => {
  const cache = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tme-")), "cache.json");
  const posthog = (args) => {
    if (/toStartOfWeek/.test(args[1])) return { rows: [["2026-11-01", 588, 63], ["2026-11-08", 3, 2]] };
    if (/niche_meta_leads/.test(args[1])) return { rows: [[2, 17, 1]] };
    if (/northresultsmetaads/.test(args[1])) return { rows: [[/listbuilder/.test(args[1]) ? 910.22 : null]] };
    return { rows: [["a@x.com"], ["b@x.com"], ["staff@membership.io"], [""]] };
  };
  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body });
    if (url.endsWith("/contacts/search")) return { ok: true, json: async () => ({ results: [{ id: "1" }, { id: "2" }, { id: "3" }] }) };
    if (body.idProperty === "email") {
      return { ok: true, json: async () => ({ results: [
        { properties: { n50__mechanical___platform___segmentation: "I don’t have an idea, email list or audience yet" } },
        { properties: { n50__mechanical___platform___segmentation: "I have a membership and want to optimize it" } },
      ] }) };
    }
    const hist = (iso) => ({ spa_page_url: [{ value: "https://x", timestamp: iso }] });
    return { ok: true, json: async () => ({ results: [
      { properties: { email: "p@y.com", n50__mechanical___platform___segmentation: "I have a membership and want to optimize it" }, propertiesWithHistory: hist("2026-11-09T15:00:00Z") },
      { properties: { email: "old@y.com", n50__mechanical___platform___segmentation: "I have a membership and want to optimize it" }, propertiesWithHistory: hist("2026-11-02T15:00:00Z") },
      { properties: { email: "me@searchie.io", n50__mechanical___platform___segmentation: "I have a membership and want to optimize it" }, propertiesWithHistory: hist("2026-11-09T15:00:00Z") },
    ] }) };
  };
  const { data, error } = await tmeTools({ weekStartMs, posthog, token: "t", cache, fetchImpl, now: Date.parse("2026-11-11T20:00:00Z") });
  assert.equal(error, undefined);
  assert.deepEqual(data.niche.weeks.slice(-2), [{ from: "2026-11-01", leads: 588 }, { from: "2026-11-08", leads: 3 }]);
  assert.deepEqual(data.grader.weeks, [{ from: "2026-11-01", leads: 63 }, { from: "2026-11-08", leads: 2 }]);
  const emailLookup = seen.find((s) => s.body.idProperty === "email");
  assert.deepEqual(emailLookup.body.inputs.map((i) => i.id), ["a@x.com", "b@x.com"], "staff and blank emails never looked up");
  assert.deepEqual(data.segments.rows.map((r) => [r.key, r.niche, r.grader]), [["1", 1, 0], ["2", 0, 0], ["3", 0, 0], ["4", 1, 1]], "only this week's graded pages, staff out");
  assert.ok(!JSON.stringify(data).includes("@"), "no emails in the totals");
  assert.deepEqual([data.niche.metaSpend, data.niche.metaLeads, data.niche.costPerLead], [910.22, 2, 455.11]);
  assert.deepEqual([data.grader.pagesGraded, data.grader.groupLeads, data.grader.adSpend, data.grader.costPerLead], [17, 1, 0, 0], "no Grader campaign: $0, organic");

  const down = await tmeTools({ weekStartMs, posthog: () => { throw new Error("posthog-ro: 502"); }, token: "t", cache, fetchImpl });
  assert.match(down.error, /502/);
  assert.deepEqual(down.data.segments, data.segments, "the last good result is shown");
});
