const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { serviceLine, scheduledLine, repoLine, snapshotAgent, renderAgent, renderHash, cut } = require("./status");

const NOW = Date.parse("2026-10-07T15:00:00Z");
const iso = (t) => new Date(t).toISOString();
const running = (pid = 10) => ({ loaded: true, state: "running", pid, lastExit: "0" });
const fresh = (parts) => ({ pid: 1, ts: new Date(NOW - 10e3).toISOString(), parts });
const base = { services: {}, scheduled: {}, hb: null, repos: {}, flagSet: false, toolUptime: {}, host: null, offsite: null, deploy: null };
const tmeRepo = (extra = {}) => ({ head: "aaaaaaa1", headSubject: "old", originMain: "aaaaaaa1", branch: "main", ahead: 0, behind: 0, dirty: 0, problem: null, pending: [], ...extra });
const tmeInput = (extra = {}) => ({
  ...base,
  services: { "com.mioda.sales-advisor": { info: running(), disabled: false, startedAt: NOW - 3600e3 } },
  hb: fresh({ slack: { connected: true } }),
  repos: { "sales-advisor": tmeRepo() },
  ...extra,
});
const actionIds = (r) => (r.blocks.find((b) => b.type === "actions") || { elements: [] }).elements.map((a) => a.action_id);
// A healthy DA, Air host lines included (they're part of the DA's message).
const goodDa = (extra = {}) => {
  const { AGENTS } = require("./repos");
  const services = {};
  for (const l of AGENTS.da.services) services[l] = { info: running(), disabled: false, startedAt: NOW - 3600e3 };
  const scheduled = {};
  for (const l of AGENTS.da.scheduled) scheduled[l] = { info: { loaded: true, lastExit: "0" }, lastRunAt: NOW - 3600e3 };
  const repos = {};
  for (const r of AGENTS.da.repos) repos[r] = tmeRepo({ checkedAt: NOW - 60e3 });
  return { ...base, services, scheduled, repos, host: { bootAt: NOW - 86400e3, freeBytes: 50e9 }, offsite: { at: iso(NOW - 3600e3) }, ...extra };
};
const airPart = (s) => s.lines.slice(s.lines.indexOf("🖥️ *Air*") + 1);

test("status: serviceLine", () => {
  assert.equal(serviceLine("x", running(), { disabled: true, now: NOW }).level, "stopped");
  assert.equal(serviceLine("x", { loaded: false }, { now: NOW }).level, "down");
  assert.equal(serviceLine("x", { loaded: true, state: "not", lastExit: "1" }, { now: NOW }).level, "down");
  const up = serviceLine("x", running(), { now: NOW, startedAt: NOW - 90 * 60e3 });
  assert.equal(up.level, "up");
  assert.match(up.line, /up 1h$/, "whole hours once over an hour");
  assert.match(serviceLine("x", running(), { now: NOW, startedAt: NOW - 59 * 60e3 }).line, /up 59m$/);
  assert.match(serviceLine("x", running(), { now: NOW, startedAt: NOW - (33 * 24 + 4.5) * 3600e3 }).line, /up 33d 4h$/);
});

test("status: scheduledLine flags a failed last run, accepts never-exited", () => {
  assert.equal(scheduledLine("j", { loaded: true, lastExit: "78: EX_CONFIG" }, { lastRunAt: NOW - 60e3, now: NOW }).level, "degraded");
  assert.equal(scheduledLine("j", { loaded: true, lastExit: "(never exited)" }, { lastRunAt: null, now: NOW }).level, "up");
  assert.equal(scheduledLine("j", { loaded: true, lastExit: "0" }, { lastRunAt: NOW - 60e3, now: NOW }).level, "up");
});

test("status: a scheduled job's time says 'ago' when it wasn't today in Toronto", () => {
  // NOW is 11:00 AM in Toronto.
  const ok = { loaded: true, lastExit: "0" };
  assert.equal(scheduledLine("j", ok, { lastRunAt: NOW - 60 * 60e3, now: NOW }).line, "▫️ j last logged 10:00 AM");
  assert.equal(scheduledLine("j", ok, { lastRunAt: NOW - 18 * 3600e3, now: NOW }).line, "▫️ j last logged 5:00 PM (18h ago)");
  assert.equal(scheduledLine("j", ok, { lastRunAt: null, now: NOW }).line, "▫️ j nothing logged yet");
});

test("status: repoLine", () => {
  assert.match(repoLine("r", tmeRepo()).line, /backed up/);
  assert.match(repoLine("r", tmeRepo({ behind: 2 })).line, /2 commit\(s\) on GitHub not deployed/);
  assert.equal(repoLine("r", tmeRepo({ problem: "push to GitHub failed: x" })).level, "degraded");
  assert.equal(repoLine("r", undefined).level, "degraded");
});

test("status: TME up, Deploy button only when GitHub is ahead", () => {
  const idle = renderAgent(snapshotAgent("tme", tmeInput(), NOW));
  assert.deepEqual(actionIds(idle), ["ops_restart"]);
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ behind: 1, originMain: "bbbbbbb2", pending: [{ sha: "bbbbbbb", subject: "fix pitch", author: "Rashid" }] }) } }), NOW);
  assert.equal(s.level, "up");
  const r = renderAgent(s);
  assert.deepEqual(actionIds(r), ["ops_restart", "ops_deploy"]);
  const dep = r.blocks.find((b) => b.type === "actions").elements[1];
  assert.deepEqual(JSON.parse(dep.value), { agent: "tme", targets: { "sales-advisor": "bbbbbbb2" } });
  assert.match(dep.confirm.text.text, /fix pitch/);
});

test("status: a stale heartbeat is down, with a reason", () => {
  const s = snapshotAgent("tme", tmeInput({ hb: { pid: 1, ts: new Date(NOW - 10 * 60e3).toISOString(), parts: {} } }), NOW);
  assert.equal(s.level, "down");
  assert.match(s.reason, /heartbeat/);
});

test("status: a TME stopped over SSH shows stopped, with no buttons, and isn't down", () => {
  const s = snapshotAgent("tme", tmeInput({ services: { "com.mioda.sales-advisor": { info: { loaded: false }, disabled: true } } }), NOW);
  assert.equal(s.level, "stopped");
  const r = renderAgent(s);
  assert.deepEqual(actionIds(r), [], "a stopped app can't answer its buttons");
  assert.ok(!r.blocks.some((b) => b.type === "actions"));
  assert.match(r.blocks[0].text.text, /^⏸️ \*TME Support Assistant\*\n⏸️ sales-advisor stopped/);
});

test("status: no Stop or Start button anywhere", () => {
  const { AGENTS } = require("./repos");
  for (const [key, a] of Object.entries(AGENTS)) {
    assert.ok(!a.buttons.includes("stop"), key);
    assert.ok(!(a.control && a.control.stop), key);
  }
});

test("status: Success is stopped by its flag, down when the DA server isn't running", () => {
  const server = (info, disabled = false) => ({ "com.mioda.server": { info, disabled } });
  assert.equal(snapshotAgent("success", { ...base, flagSet: true, services: server(running()) }, NOW).level, "stopped");
  assert.equal(snapshotAgent("success", { ...base, services: server({ loaded: false }) }, NOW).level, "down");
  const ok = snapshotAgent("success", { ...base, services: server(running()), hb: fresh({ success: { connected: true }, successPoll: { ok: true, at: new Date(NOW - 60e3).toISOString() } }) }, NOW);
  assert.equal(ok.level, "up");
});

test("status: the Deploy confirm text stays inside Slack's 300 characters", () => {
  const pending = Array.from({ length: 8 }, (_, i) => ({ sha: `abc000${i}`, subject: "a long commit subject that goes on and on ".repeat(2), author: "x" }));
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ behind: 8, originMain: "c".repeat(40), pending }) } }), NOW);
  const dep = renderAgent(s).blocks.find((b) => b.type === "actions").elements.find((e) => e.action_id === "ops_deploy");
  assert.ok(dep.confirm.text.text.length <= 300);
});

test("status: the Air's lines sit under a sub-header in the DA's message", () => {
  const s = snapshotAgent("da", goodDa(), NOW);
  assert.equal(s.level, "up", s.lines.join("\n"));
  assert.deepEqual(airPart(s), ["▫️ up 24h", "💾 50 GB free", "🗄️ last copy to the Mac 10:00 AM (1h ago)"]);
  const text = renderAgent(s).blocks[0].text.text;
  assert.match(text, /^🟢 \*Mio DA\*\n/);
  assert.match(text, /\n🖥️ \*Air\*\n▫️ up 24h\n/);
});

test("status: the Air's low disk and an old Mac copy make the DA yellow, never down", () => {
  const s = snapshotAgent("da", goodDa({ host: { bootAt: NOW - 86400e3, freeBytes: 5e9 }, offsite: { at: new Date(NOW - 72 * 3600e3).toISOString() } }), NOW);
  assert.equal(s.level, "degraded");
  assert.equal(s.reason, null);
  assert.deepEqual(airPart(s).slice(1), ["🟡 5 GB free", "🟡 last copy to the Mac 11:00 AM (3d 0h ago)"]);
});

test("status: the DA isn't marked down for a heartbeat it doesn't write yet", () => {
  const s = snapshotAgent("da", goodDa(), NOW);
  assert.equal(s.level, "up", s.lines.join("\n"));
});

test("status: renderHash ignores the checked line", () => {
  const s = snapshotAgent("tme", tmeInput(), NOW);
  assert.equal(renderHash(renderAgent({ ...s, checkedAt: NOW })), renderHash(renderAgent({ ...s, checkedAt: NOW + 60e3 })));
});

// ---- Amendments from earlier reviews ----

test("status: the DA's Air lines flag a backup job that stopped running, or never wrote its state", () => {
  const ok = snapshotAgent("da", goodDa(), NOW);
  assert.equal(ok.level, "up", ok.lines.join("\n"));
  assert.ok(!ok.lines.some((l) => /backup job/.test(l)), "no backup line while it's running");

  const repos = goodDa().repos;
  for (const r of Object.keys(repos)) repos[r] = { ...repos[r], checkedAt: NOW - 25 * 60e3 };
  repos["nova-tools"].checkedAt = NOW - 11 * 60e3;
  const stale = snapshotAgent("da", goodDa({ repos }), NOW);
  assert.equal(stale.level, "degraded");
  assert.ok(airPart(stale).some((l) => /^🟡 backup job last ran 11m ago/.test(l)), stale.lines.join("\n"));

  for (const r of [null, {}]) {
    const none = snapshotAgent("da", goodDa({ repos: r }), NOW);
    assert.equal(none.level, "degraded");
    assert.ok(airPart(none).some((l) => /^🟡 backup job/.test(l)), none.lines.join("\n"));
  }
});

test("status: a Slack drop within the grace period is reconnecting (yellow), after it down (red), with the reason", () => {
  const hb = (part) => ({ pid: 1, startedAt: iso(NOW - 3600e3), ts: iso(NOW - 5e3), parts: { slack: part } });
  const brief = snapshotAgent("tme", tmeInput({ hb: hb({ connected: false, reason: "socket closed", at: iso(NOW - 4e3) }) }), NOW);
  assert.equal(brief.level, "degraded");
  assert.ok(brief.lines.some((l) => /^🟡 TME reconnecting to Slack \(4s\): socket closed$/.test(l)), brief.lines.join("\n"));

  const long = snapshotAgent("tme", tmeInput({ hb: hb({ connected: false, reason: "heartbeat timeout", at: iso(NOW - 120e3) }) }), NOW);
  assert.equal(long.level, "down");
  assert.match(long.reason, /^TME Slack connection down: heartbeat timeout$/);
});

test("status: a missing Slack part is 'not connected yet' for 90 s after start, down after", () => {
  const hb = (startedAgo) => ({ pid: 1, startedAt: iso(NOW - startedAgo), ts: iso(NOW - 5e3), parts: {} });
  const starting = snapshotAgent("tme", tmeInput({ hb: hb(30e3) }), NOW);
  assert.equal(starting.level, "degraded");
  assert.ok(starting.lines.some((l) => /^🟡 TME not connected to Slack yet/.test(l)), starting.lines.join("\n"));

  const never = snapshotAgent("tme", tmeInput({ hb: hb(5 * 60e3) }), NOW);
  assert.equal(never.level, "down");
  assert.match(never.reason, /hasn't connected to Slack/);
});

test("status: the last disconnect reason is ignored once connected again", () => {
  const s = snapshotAgent("tme", tmeInput({ hb: fresh({ slack: { connected: true, reason: "socket closed", at: iso(NOW - 60e3) } }) }), NOW);
  assert.equal(s.level, "up");
  assert.ok(!s.lines.some((l) => /socket closed/.test(l)), s.lines.join("\n"));
  assert.ok(s.lines.includes("🟢 TME Slack connected"));
});

test("status: a missing or unreadable heartbeat file is down (stale), never a crash", () => {
  const { readHeartbeat } = require("./heartbeat");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-status-hb-"));
  const bad = path.join(dir, "heartbeat.json");
  fs.writeFileSync(bad, '{"pid":1,"ts":"2026-');
  for (const hb of [readHeartbeat(path.join(dir, "missing.json")), readHeartbeat(bad), 5, [], { ts: "nonsense", parts: "x" }]) {
    const s = snapshotAgent("tme", tmeInput({ hb }), NOW);
    assert.equal(s.level, "down", JSON.stringify(hb));
    assert.match(s.reason, /heartbeat/);
  }
});

test("status: the last deploy line says the commit's author for a live-branch deploy", () => {
  const sha = "aaaaaaa1".padEnd(40, "0");
  const live = snapshotAgent("tme", tmeInput({ deploy: { sha, by: "Brandon", via: "live branch", at: iso(NOW - 600e3) } }), NOW);
  assert.ok(live.lines.some((l) => /^🚀 last deploy `aaaaaaa` \(live branch\), author Brandon /.test(l)), live.lines.join("\n"));
  const manual = snapshotAgent("tme", tmeInput({ deploy: { sha, by: "brandon", via: "manual", at: iso(NOW - 600e3) } }), NOW);
  assert.ok(manual.lines.some((l) => /^🚀 last deploy `aaaaaaa` \(manual\), by brandon /.test(l)), manual.lines.join("\n"));
});

test("status: the DA's last deploy names the repo it went to", () => {
  const { AGENTS } = require("./repos");
  const repos = {};
  for (const r of AGENTS.da.repos) repos[r] = tmeRepo({ head: `${r.slice(0, 4)}`.padEnd(40, "1") });
  const s = snapshotAgent("da", { ...base, repos, deploy: { sha: repos["nova-tools"].head, by: "brandon", via: "manual", at: iso(NOW - 60e3) } }, NOW);
  assert.ok(s.lines.some((l) => /^🚀 last deploy nova-tools `nova111` \(manual\), by brandon/.test(l)), s.lines.join("\n"));
});

test("status: a live deploy that keeps getting refused shows up; one that went out doesn't", () => {
  const live = "bbbbbbb2".padEnd(40, "0");
  const waiting = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ live, deployRequested: live, liveRefused: { sha: live, count: 4 } }) } }), NOW);
  assert.equal(waiting.level, "degraded");
  assert.ok(waiting.lines.some((l) => /live deploy of `bbbbbbb` is waiting/.test(l)), waiting.lines.join("\n"));
  // Deployed by hand since: liveNotRun is left over in the state, but live is running.
  const done = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ head: live, live, liveNotRun: { sha: live, count: 3 } }) } }), NOW);
  assert.equal(done.level, "up", done.lines.join("\n"));
  // One refusal is a retry in progress, not a problem yet.
  const once = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ live, deployRequested: live, liveRefused: { sha: live, count: 1 } }) } }), NOW);
  assert.equal(once.level, "up", once.lines.join("\n"));
});

test("status: no Deploy button for a repo the deploy would refuse (uncommitted files, not on main)", () => {
  const behind = { behind: 2, originMain: "bbbbbbb2", pending: [{ sha: "bbbbbbb", subject: "x", author: "y" }] };
  for (const extra of [{ dirty: 3 }, { branch: "wip" }, { branch: null }]) {
    const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ ...behind, ...extra }) } }), NOW);
    assert.deepEqual(actionIds(renderAgent(s)), ["ops_restart"], JSON.stringify(extra));
    assert.ok(s.lines.some((l) => /deploy waits/.test(l)), s.lines.join("\n"));
  }
});

test("status: the Deploy button counts every commit behind, not just the listed ones", () => {
  const pending = Array.from({ length: 10 }, (_, i) => ({ sha: `abc000${i}`, subject: `c${i}`, author: "x" }));
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ behind: 14, originMain: "c".repeat(40), pending }) } }), NOW);
  const dep = renderAgent(s).blocks.find((b) => b.type === "actions").elements.find((e) => e.action_id === "ops_deploy");
  assert.equal(dep.text.text, "Deploy latest (14)");
  assert.match(dep.confirm.text.text, /and 9 more$/);
});

test("status: text from commits and logs is escaped for Slack mrkdwn", () => {
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ headSubject: "ping <!channel> & <@U1>" }) } }), NOW);
  const text = renderAgent(s).blocks[0].text.text;
  assert.match(text, /ping &lt;!channel&gt; &amp; &lt;@U1&gt;/);
  assert.ok(!text.includes("<!channel>"));
});

// ---- Collectors (Task 25) ----

test("status: gather reads launchd, the ops files and the host", (t) => {
  const { gather } = require("./status");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-status-gather-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "mio-da-server", "data"), { recursive: true });
  fs.writeFileSync(path.join(home, "mio-da-server", "data", "tool-uptime-state.json"), JSON.stringify({ nova: { status: "down" } }));
  const ops = path.join(dir, "ops");
  fs.mkdirSync(ops);
  const log = path.join(dir, "job.log");
  fs.writeFileSync(log, "ran\n");
  const old = { OPS_HOME: process.env.OPS_HOME, HOME: process.env.HOME };
  t.after(() => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  process.env.OPS_HOME = ops;
  process.env.HOME = home;
  const lc = {
    disabledSet: () => new Set(["com.mioda.dashboard"]),
    print: (l) => (l === "com.mioda.weekly-draft" ? { loaded: false } : { loaded: true, state: "running", pid: process.pid, lastExit: "0", stdoutPath: log }),
  };

  // No ops files yet: repos is null (the DA's Air lines say so), nothing throws.
  const empty = gather("da", { lc });
  assert.equal(empty.repos, null);
  assert.equal(empty.offsite, null);
  assert.equal(empty.deploy, null);
  assert.ok(empty.host.bootAt > 0 && empty.host.bootAt < Date.now(), JSON.stringify(empty.host));
  assert.ok(empty.host.freeBytes > 0, JSON.stringify(empty.host));
  assert.ok(airPart(snapshotAgent("da", empty)).includes("🟡 backup job state missing or unreadable (repos-state.json)"));

  fs.writeFileSync(path.join(ops, "repos-state.json"), JSON.stringify({ "mio-da-server": tmeRepo({ checkedAt: Date.now() }) }));
  fs.writeFileSync(path.join(ops, "deploys.json"), JSON.stringify({ da: { sha: "abc", by: "brandon", via: "manual", at: iso(Date.now()) } }));
  fs.writeFileSync(path.join(ops, "offsite.json"), JSON.stringify({ at: iso(Date.now()), bytes: 1 }));
  const da = gather("da", { lc });
  const server = da.services["com.mioda.server"];
  assert.equal(server.info.state, "running");
  assert.equal(da.services["com.mioda.dashboard"].disabled, true);
  // ps lstart, parsed: this process's start time, to the second.
  assert.ok(Math.abs(server.startedAt - (Date.now() - process.uptime() * 1000)) < 3000, `startedAt ${server.startedAt}`);
  assert.equal(da.scheduled["com.mioda.authwatch"].lastRunAt, fs.statSync(log).mtimeMs);
  assert.equal(da.scheduled["com.mioda.weekly-draft"].lastRunAt, null);
  assert.equal(da.repos["mio-da-server"].head, "aaaaaaa1");
  assert.equal(da.deploy.by, "brandon");
  assert.deepEqual(da.toolUptime, { nova: { status: "down" } });
  assert.equal(da.offsite.bytes, 1);
  const s = snapshotAgent("da", da);
  assert.ok(s.lines.includes("🟡 Nova session logged out"), s.lines.join("\n"));
  const tme = gather("tme", { lc });
  assert.equal(tme.deploy, null);
  assert.equal(tme.host, null, "host lines are the DA's");
  assert.equal(tme.offsite, null);
});

test("status: the CLI prints every agent without Slack", () => {
  const { run } = require("./sh");
  const ops = fs.mkdtempSync(path.join(os.tmpdir(), "ops-status-cli-"));
  const r = run(process.execPath, [path.join(__dirname, "status.js")], { env: { ...process.env, OPS_HOME: ops }, timeoutMs: 60000 });
  assert.equal(r.code, 0, r.err);
  for (const title of ["*Mio DA*", "🖥️ *Air*", "*TME Support Assistant*"]) assert.ok(r.out.includes(title), r.out);
  assert.equal((r.out.match(/^ {2}buttons: /gm) || []).length, 2, r.out);
  assert.ok(!/ops_stop|ops_start/.test(r.out), r.out);
});

// ---- Fix round ----

test("status: a manual deploy past live clears the stuck-live line, even with counters left over", () => {
  const live = "bbbbbbb2".padEnd(40, "0");
  const past = "ccccccc3".padEnd(40, "0"); // a descendant of live, deployed by hand
  // The backup job no longer asks for a deploy (live is inside head), so deployRequested
  // is gone, but liveNotRun / liveRefused from before still name live.
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ head: past, originMain: past, live, liveNotRun: { sha: live, count: 3 }, liveRefused: { sha: live, count: 2 } }) } }), NOW);
  assert.equal(s.level, "up", s.lines.join("\n"));
  assert.ok(!s.lines.some((l) => /live deploy/.test(l)), s.lines.join("\n"));
  // Still pending and still asked for: shown.
  const notRun = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ live, deployRequested: live, liveNotRun: { sha: live, count: 2 } }) } }), NOW);
  assert.ok(notRun.lines.some((l) => /live deploy of `bbbbbbb` couldn't run/.test(l)), notRun.lines.join("\n"));
});

test("status: a detached HEAD says so and gets no Deploy button", () => {
  const r = tmeRepo({ branch: null, behind: 1, originMain: "bbbbbbb2", pending: [{ sha: "bbbbbbb", subject: "x", author: "y" }] });
  assert.match(repoLine("sales-advisor", r).line, /detached HEAD/);
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": r } }), NOW);
  assert.deepEqual(s.targets, {});
});

test("status: a sustained Slack outage turns red after the grace, though every reconnect refreshes at", () => {
  const hb = (part) => ({ pid: 1, startedAt: iso(NOW - 3600e3), ts: iso(NOW - 5e3), parts: { slack: part } });
  // A reconnect loop rewrote the part 20 s ago; the drop began 10 minutes ago.
  const long = snapshotAgent("tme", tmeInput({ hb: hb({ connected: false, reason: "reconnect threw", since: iso(NOW - 600e3), at: iso(NOW - 20e3) }) }), NOW);
  assert.equal(long.level, "down");
  assert.match(long.reason, /^TME Slack connection down since 10:50 AM: reconnect threw$/);
  // A fresh drop with since is still reconnecting.
  const brief = snapshotAgent("tme", tmeInput({ hb: hb({ connected: false, since: iso(NOW - 3e3), at: iso(NOW - 3e3) }) }), NOW);
  assert.equal(brief.level, "degraded");
  // An older writer without since: judged from at, as before.
  const old = snapshotAgent("tme", tmeInput({ hb: hb({ connected: false, at: iso(NOW - 20e3) }) }), NOW);
  assert.equal(old.level, "degraded");
});

test("status: only the DA's critical services make it down; the others are yellow", () => {
  const { AGENTS } = require("./repos");
  const input = (downLabel) => {
    const services = {};
    for (const l of AGENTS.da.services) services[l] = { info: l === downLabel ? { loaded: true, state: "not", lastExit: "1" } : running(), disabled: false, startedAt: NOW - 3600e3 };
    const scheduled = {};
    for (const l of AGENTS.da.scheduled) scheduled[l] = { info: { loaded: true, lastExit: "0" }, lastRunAt: NOW - 3600e3 };
    const repos = {};
    for (const r of AGENTS.da.repos) repos[r] = tmeRepo();
    return { ...base, services, scheduled, repos };
  };
  for (const l of ["com.mioda.server", "com.mioda.egress", "com.mioda.unsub-receiver"]) {
    const s = snapshotAgent("da", input(l), NOW);
    assert.equal(s.level, "down", l);
    assert.match(s.reason, new RegExp(`^${l.replace("com.mioda.", "")} not running`));
  }
  for (const l of ["com.mioda.dashboard", "com.mioda.ollama", "com.mioda.unsub-worker"]) {
    const s = snapshotAgent("da", input(l), NOW);
    assert.equal(s.level, "degraded", l);
    assert.equal(s.reason, null, l);
    const name = l.replace("com.mioda.", "");
    assert.ok(s.lines.includes(`🟡 ${name} not running (last exit 1)`), s.lines.join("\n"));
  }
});

test("status: an idle status message doesn't change within the hour", () => {
  const { AGENTS } = require("./repos");
  const daAt = (t) => {
    const services = {};
    for (const l of AGENTS.da.services) services[l] = { info: running(), disabled: false, startedAt: NOW - 22.2 * 3600e3 };
    const scheduled = {};
    for (const l of AGENTS.da.scheduled) scheduled[l] = { info: { loaded: true, lastExit: "0" }, lastRunAt: NOW - 3600e3 };
    const repos = {};
    for (const r of AGENTS.da.repos) repos[r] = tmeRepo({ checkedAt: t - 60e3 });
    return { ...base, services, scheduled, repos, deploy: { sha: "x", by: "brandon", via: "manual", at: iso(NOW - 2 * 3600e3) } };
  };
  const daWithAir = (t) => ({ ...daAt(t), host: { bootAt: NOW - 33 * 864e5, freeBytes: 202e9 }, offsite: { at: iso(NOW - 3.2 * 3600e3) } });
  const later = NOW + 40 * 60e3;
  for (const [key, at] of [["da", daAt], ["da", daWithAir]]) {
    const a = renderAgent(snapshotAgent(key, at(NOW), NOW));
    const b = renderAgent(snapshotAgent(key, at(later), later));
    assert.equal(renderHash(a), renderHash(b), `${key}:\n${a.blocks[0].text.text}\n---\n${b.blocks[0].text.text}`);
  }
});

test("status: Slack limits cut by characters, never through an emoji or an escape", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert.equal(cut("short", 10), "short");
  const emoji = `${"a".repeat(8)}🟢🟢🟢`;
  const c = cut(emoji, 10);
  assert.equal(c, `${"a".repeat(8)}🟢…`);
  assert.ok(!lone.test(c));
  assert.equal(cut(`${"a".repeat(6)}&amp;bc`, 10), `${"a".repeat(6)}…`, "a cut inside &amp; drops the partial escape");
  assert.equal(cut(`${"a".repeat(3)}&amp;bcdef`, 10), `${"a".repeat(3)}&amp;b…`, "a whole escape stays");
  assert.equal(cut(`${"a".repeat(5)}&amp;bcdef`, 10), `${"a".repeat(5)}…`, "a cut right after &amp (before its ;) drops it");
  assert.equal(cut(`${"a".repeat(5)}&lt;bcdef`, 9), `${"a".repeat(5)}…`, "&lt cut before its ;");

  // The section text: 2900 characters (margin under Slack's 3000 if it counts
  // UTF-16 units), with emoji lines across the boundary.
  const s = snapshotAgent("tme", tmeInput(), NOW);
  const big = renderAgent({ ...s, lines: Array.from({ length: 400 }, () => "🟢 ok & 🔴") });
  const text = big.blocks[0].text.text;
  assert.ok(Array.from(text).length <= 2900, String(Array.from(text).length));
  assert.ok(text.length <= 2950, `UTF-16 length ${text.length}`);
  // Mostly plain text: the 2900 code point limit is the one that cuts.
  const plain = renderAgent({ ...s, lines: Array.from({ length: 400 }, () => "a plain status line of some length") }).blocks[0].text.text;
  assert.equal(Array.from(plain).length, 2900);
  assert.ok(text.endsWith("…"));
  assert.ok(!lone.test(text));

  // The Deploy confirm: 300 characters, emoji and escapes in the subjects, tail kept.
  const pending = Array.from({ length: 12 }, (_, i) => ({ sha: `abc00${i}`, subject: `🚀 ship <it> & more ${"🟢".repeat(20)}`, author: "x" }));
  const d = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ behind: 12, originMain: "c".repeat(40), pending }) } }), NOW);
  const dep = renderAgent(d).blocks.find((b) => b.type === "actions").elements.find((e) => e.action_id === "ops_deploy");
  const ct = dep.confirm.text.text;
  assert.ok(Array.from(ct).length <= 300, String(Array.from(ct).length));
  assert.ok(!lone.test(ct));
  assert.ok(!/&[a-z]{0,3}(?![a-z;])/.test(ct.replace(/&(amp|lt|gt);/g, "")), ct);
  assert.match(ct, /\n…and 7 more$/);
});

test("status: gatherAll reads launchd's disabled list once for every agent", (t) => {
  const { gatherAll } = require("./status");
  const ops = fs.mkdtempSync(path.join(os.tmpdir(), "ops-status-all-"));
  const old = process.env.OPS_HOME;
  t.after(() => { if (old === undefined) delete process.env.OPS_HOME; else process.env.OPS_HOME = old; });
  process.env.OPS_HOME = ops;
  let reads = 0;
  const lc = {
    disabledSet: () => { reads += 1; return new Set(["com.mioda.sales-advisor"]); },
    print: () => ({ loaded: true, state: "running", pid: process.pid, lastExit: "0" }),
  };
  const all = gatherAll({ lc });
  assert.equal(reads, 1);
  assert.deepEqual(Object.keys(all), ["da", "tme"]);
  assert.equal(all.tme.services["com.mioda.sales-advisor"].disabled, true);
  assert.equal(snapshotAgent("tme", all.tme).level, "stopped");
  assert.ok(all.da.host && all.da.host.freeBytes > 0, "the DA carries the Air's host lines");
  // One batched ps call still finds each service's start time.
  assert.ok(Math.abs(all.da.services["com.mioda.egress"].startedAt - (Date.now() - process.uptime() * 1000)) < 3000);
});

// ---- Batch G2 (per-app monitors) ----

test("status: a launchctl that timed out is 'status unknown', yellow, never down", () => {
  const unknown = serviceLine("x", { loaded: null }, { now: NOW });
  assert.deepEqual(unknown, { level: "degraded", line: "🟡 x status unknown (launchctl timed out)" });
  assert.equal(scheduledLine("j", { loaded: null }, { lastRunAt: NOW - 60e3, now: NOW }).line, "🟡 j status unknown (launchctl timed out)");
  const tme = snapshotAgent("tme", tmeInput({ services: { "com.mioda.sales-advisor": { info: { loaded: null }, disabled: false } } }), NOW);
  assert.equal(tme.level, "degraded");
  assert.equal(tme.reason, null);
  const services = goodDa().services;
  services["com.mioda.server"] = { info: { loaded: null }, disabled: false };
  const da = snapshotAgent("da", goodDa({ services }), NOW);
  assert.equal(da.level, "degraded", "even a critical service");
  assert.ok(da.lines.includes("🟡 server status unknown (launchctl timed out)"), da.lines.join("\n"));
});

test("status: the DA's Restart confirm says what's cut off", () => {
  const r = renderAgent(snapshotAgent("da", goodDa(), NOW));
  const restart = r.blocks.find((b) => b.type === "actions").elements[0];
  assert.equal(restart.action_id, "ops_restart");
  assert.deepEqual(JSON.parse(restart.value), { agent: "da" });
  assert.match(restart.confirm.text.text, /cut off/);
});

test("status: gatherAll leaves out an agent whose gather throws, when asked to", () => {
  const { gatherAll } = require("./status");
  const errors = [];
  const lc = { disabledSet: () => new Set(), print: () => { throw new Error("boom"); } };
  const all = gatherAll({ lc, onError: (key, e) => errors.push([key, e.message]) });
  assert.deepEqual(Object.keys(all), []);
  assert.deepEqual(errors, [["da", "boom"], ["tme", "boom"]]);
  assert.throws(() => gatherAll({ lc }), /boom/);
});
