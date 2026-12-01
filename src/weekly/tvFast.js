// Every minute (launchd com.mioda.tv-fast, 2026-11-16): the TV numbers that are instant to read,
// Black Friday (Chargebee + HubSpot), Connect Mastermind (HubSpot), the Release Train station
// (github-ro + Jira search; the queue itself every 5 minutes) and, since 2026-11-23, the station's
// concourse upstairs (open PRs every 5 minutes, Jira Review / In QA every minute) and the Creator Lab slides
// (Stripe every 15 minutes, the hub's workshop dates every 30), to Redis as tv:fast.
// The sales page's countdown deadline is re-read every 10 minutes, not every minute. Read-only on every
// source; a failed source keeps its last good numbers (each module's own cache).
require("../env");
require("net").setDefaultAutoSelectFamilyAttemptTimeout?.(5000);
const { readConfig, encrypt } = require("./activeUsersSnapshot");
const { bfSales } = require("./bfSales");
const { connectSales } = require("./connectSales");
const { trainStation, lastGood } = require("./trainStation");
const { concourse, lastGoodConcourse } = require("./concourse");
const { creatorLab, lastGoodCreatorLab } = require("./creatorLab");
const { KEYS, redisSet, withTestSales, withTestTrain } = require("./tvLive");

// GitHub, Jira and Stripe can be slow. The sale numbers wait this long for the station, the concourse and Creator Lab at most;
// past it they go out with the late one's last good data, and the fresh data follows in a second write.
// A normal run takes about 2 s and a queue or open-PR refresh (every 5 minutes) about 5 s, so 8 s only trips on trouble.
const TRAIN_WAIT_MS = 8000;

async function main() {
  const t0 = Date.now();
  const cfg = readConfig();
  // The station, the concourse and Creator Lab can never break the sale numbers: a throw becomes their last good data and an error.
  const trainRun = trainStation({ queueMaxAgeMs: 5 * 60e3 }).catch((e) => ({ data: lastGood(), error: e.message }));
  const concourseRun = concourse({ listMaxAgeMs: 5 * 60e3 }).catch((e) => ({ data: lastGoodConcourse(), error: e.message }));
  const labRun = creatorLab({ stripeMaxAgeMs: 15 * 60e3, hubMaxAgeMs: 30 * 60e3 }).catch((e) => ({ data: lastGoodCreatorLab(), error: e.message }));
  const [bf, connect] = await Promise.all([bfSales({ deadlineMaxAgeMs: 10 * 60e3 }), connectSales()]);
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(null), TRAIN_WAIT_MS); });
  let [train, upstairs, lab] = await Promise.all([Promise.race([trainRun, deadline]), Promise.race([concourseRun, deadline]), Promise.race([labRun, deadline])]);
  clearTimeout(timer);
  // Plus any test toasts, test train or test tickets that haven't expired (data/tv-test-*.json; see tvLive.js).
  const publish = (station, upper, cl) => {
    const fast = { v: 1, generatedAt: new Date().toISOString(), bf: withTestSales(bf.data), connect: connect.data, train: withTestTrain(station), concourse: upper, creatorLab: cl };
    return redisSet(cfg, KEYS.fast, encrypt(JSON.stringify(fast), cfg.DASHBOARD_DATA_KEY));
  };
  const late = [!train && "train", !upstairs && "concourse", !lab && "creatorLab"].filter(Boolean);
  await publish(train ? train.data : lastGood(), upstairs ? upstairs.data : lastGoodConcourse(), lab ? lab.data : lastGoodCreatorLab());
  if (late.length) { [train, upstairs, lab] = await Promise.all([trainRun, concourseRun, labRun]); await publish(train.data, upstairs.data, lab.data); }
  const errors = [bf.error && `bf: ${bf.error}`, connect.error && `connect: ${connect.error}`, train.error && `train: ${train.error}`, upstairs.error && `concourse: ${upstairs.error}`, lab.error && `creatorLab: ${lab.error}`].filter(Boolean);
  const c = upstairs.data, l = lab.data;
  console.log(`${new Date().toISOString()} tv:fast bf new ${bf.data?.newCustomers?.total ?? "-"} / upgrades ${bf.data?.upgrades?.total ?? "-"}, connect ${connect.data ? "ok" : "none"}, train q ${train.data?.queue?.length ?? "-"}, concourse ${c ? `prs ${c.openPrs} hall ${c.hall.length} review ${c.review.length} qa ${c.qa.length} events ${c.events.length}` : "none"}, creatorLab ${l ? `mrr ${l.mrr ?? "-"} subs ${l.subscribers?.total ?? "-"} labs ${l.labs.length} next ${l.next.length}` : "none"}${late.length ? ` (late: ${late.join(", ")})` : ""}${errors.length ? ` (${errors.join("; ")})` : ""} in ${Date.now() - t0}ms`);
}

main().catch((e) => { console.error(`${new Date().toISOString()} tv:fast failed:`, e.message); process.exitCode = 1; });
