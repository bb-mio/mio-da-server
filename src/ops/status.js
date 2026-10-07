"use strict";
// Status messages for #mio-agent-logs: snapshot each agent from launchd,
// heartbeats and the backup job's repo state, then render Block Kit.
const crypto = require("crypto");
const { ageMs } = require("./heartbeat");
const { AGENTS } = require("./repos");

const HB_STALE_MS = 2 * 60 * 1000;
// A routine Slack recycle shows connected: false for about a second; only a
// drop that lasts longer than this is "down". Judged from the part's `at`.
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 90 * 1000;
// A heartbeat has no Slack part until the first connect: fine this soon after start.
const STARTUP_GRACE_MS = 90 * 1000;
// The backup job runs every 2 minutes and stamps every repo's checkedAt.
const BACKUP_STALE_MS = 10 * 60 * 1000;
const SUCCESS_POLL_STALE_MS = 3 * Number(process.env.SUCCESS_POLL_INTERVAL_MS || 120000);
const RANK = { up: 0, degraded: 1, down: 2 };
const worst = (a, b) => (RANK[b] > RANK[a] ? b : a);
const short = (s) => String(s || "").slice(0, 7);
const nameOf = (label) => label.replace(/^com\.mioda\./, "");
// Slack mrkdwn: escape &, < and > in text we didn't write (commit subjects,
// problem text, reasons), or a subject like "<!channel>" would ping everyone.
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function dur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const hhmm = (t) => new Date(t).toLocaleTimeString("en-US", { timeZone: "America/Toronto", hour: "numeric", minute: "2-digit" });
// A time of day, plus how long ago when it isn't today (in Toronto), where the
// time alone reads as later today.
const day = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
const when = (t, now) => `${hhmm(t)}${day(t) !== day(now) ? ` (${dur(now - t)} ago)` : ""}`;
const secs = (ms) => `${Math.max(0, Math.round(ms / 1000))}s`;

function serviceLine(name, info, { disabled, now, startedAt } = {}) {
  if (disabled) return { level: "stopped", line: `⏸️ ${name} stopped` };
  if (!info || !info.loaded) return { level: "down", line: `🔴 ${name} not loaded` };
  if (info.state !== "running") return { level: "down", line: `🔴 ${name} not running (last exit ${info.lastExit || "?"})` };
  return { level: "up", line: `🟢 ${name} up${startedAt ? ` ${dur(now - startedAt)}` : ""}` };
}

// lastRunAt is the job's log file's mtime: the last run that wrote something.
// launchd keeps no last-run time, and quiet runs (deploy-watch every 5 minutes)
// write nothing, so the line says "logged", not "ran".
function scheduledLine(name, info, { lastRunAt, now }) {
  const ran = lastRunAt ? `last logged ${when(lastRunAt, now)}` : "nothing logged yet";
  if (!info || !info.loaded) return { level: "degraded", line: `🟡 ${name} not loaded` };
  const code = String(info.lastExit || "").trim();
  if (code && !/^0\b/.test(code) && !/never/.test(code)) return { level: "degraded", line: `🟡 ${name} last run failed (exit ${code}), ${ran}` };
  return { level: "up", line: `▫️ ${name} ${ran}` };
}

// deploy.js refuses a repo that isn't on main or has uncommitted changes, so
// a Deploy button for it could only fail.
const deployable = (r) => !r.dirty && (!r.branch || r.branch === "main");

function repoLine(name, r) {
  if (!r) return { level: "degraded", line: `🟡 ${name}: not checked yet` };
  if (r.problem) return { level: "degraded", line: `⚠️ ${name}: ${esc(r.problem)}` };
  const bits = [];
  if (r.ahead) bits.push(`${r.ahead} commit(s) waiting to push`);
  if (r.behind) bits.push(`${r.behind} commit(s) on GitHub not deployed${deployable(r) ? "" : " (deploy waits for a clean main)"}`);
  if (r.dirty) bits.push(`${r.dirty} uncommitted file(s)`);
  if (r.branch && r.branch !== "main") bits.push(`on branch ${esc(r.branch)}`);
  return { level: "up", line: `${bits.length ? "📦" : "✅"} ${name} \`${short(r.head)}\` ${bits.length ? bits.join(", ") : "backed up"}` };
}

// A live-branch deploy the backup job keeps retrying (gitSync's liveRefused /
// liveNotRun), while `live` still isn't what's running. The second miss is when
// the backup job alerts in the thread, so one miss is still just a retry.
function liveLine(name, r) {
  if (!r || !r.live || r.live === r.head) return null;
  const stuck = (x) => isObj(x) && x.sha === r.live && x.count >= 2;
  if (stuck(r.liveRefused)) return { level: "degraded", line: `🟡 ${name}: live deploy of \`${short(r.live)}\` is waiting (see the thread)` };
  if (stuck(r.liveNotRun)) return { level: "degraded", line: `🟡 ${name}: live deploy of \`${short(r.live)}\` couldn't run (see the thread)` };
  return null;
}

// deploys.json is keyed by agent, so the DA (three repos) shows only its most
// recent deploy; the repo is found by matching the deployed sha to a repo's head.
// `by` is the commit's author for a live-branch deploy (the backup job passes
// git's %an), and whoever ran it for any other deploy.
function deployLine(d, repoNames, repos, now) {
  if (!isObj(d) || !d.sha) return null;
  const at = Date.parse(d.at);
  const repo = repoNames.length > 1 ? repoNames.find((n) => repos[n] && repos[n].head === d.sha) : null;
  const who = d.via === "live branch" ? `author ${esc(d.by)}` : `by ${esc(d.by)}`;
  const back = d.rolledBackFrom ? `, rolled back from \`${short(d.rolledBackFrom)}\`` : "";
  return `🚀 last deploy ${repo ? `${repo} ` : ""}\`${short(d.sha)}\` (${esc(d.via)}), ${who}${back}${Number.isFinite(at) ? ` ${when(at, now)}` : ""}`;
}

// Freshness and Slack connection for one heartbeat part. `fresh` says the
// process is writing its heartbeat, so its other parts can be trusted.
// readHeartbeat returns null for a missing or unparseable file: both are stale.
function heartbeatLine(hb, part, label, now) {
  if (!isObj(hb)) return { level: "down", fresh: false, line: `🔴 ${label} heartbeat missing or unreadable (hung?)` };
  const age = ageMs(hb.ts, now);
  if (age > HB_STALE_MS) return { level: "down", fresh: false, line: `🔴 ${label} heartbeat stale${Number.isFinite(age) ? ` (${dur(age)} old)` : ""} (hung?)` };
  const p = isObj(hb.parts) ? hb.parts[part] : null;
  if (!isObj(p)) {
    const up = ageMs(hb.startedAt, now);
    if (up < STARTUP_GRACE_MS) return { level: "degraded", fresh: true, line: `🟡 ${label} not connected to Slack yet (started ${secs(up)} ago)` };
    return { level: "down", fresh: true, line: `🔴 ${label} hasn't connected to Slack${Number.isFinite(up) ? ` (started ${dur(up)} ago)` : ""}` };
  }
  if (p.connected === false) {
    // reason is only meaningful while disconnected: a reconnect leaves the last one in place.
    const why = p.reason ? `: ${esc(p.reason)}` : "";
    const down = ageMs(p.at, now);
    if (down <= RECONNECT_GRACE_MS) return { level: "degraded", fresh: true, line: `🟡 ${label} reconnecting to Slack (${secs(down)})${why}` };
    return { level: "down", fresh: true, line: `🔴 ${label} Slack connection down${why}` };
  }
  if (p.connected === true) return { level: "up", fresh: true, line: `🟢 ${label} Slack connected` };
  return { level: "up", fresh: true, line: `▫️ ${label} Slack connection not tracked` };
}

function snapshotAgent(key, input, now = Date.now()) {
  const a = AGENTS[key];
  const repos = isObj(input.repos) ? input.repos : {};
  const lines = [];
  let level = "up";
  let reason = null;
  const add = (l) => {
    if (!l) return;
    lines.push(l.line);
    if (l.level === "down" && !reason) reason = l.line.replace(/^\S+\s/, "");
    if (l.level !== "stopped") level = worst(level, l.level);
  };
  const svc = (label) => input.services[label] || { info: { loaded: false } };
  const isRunning = (label) => !svc(label).disabled && svc(label).info && svc(label).info.state === "running";
  let stopped = false;

  if (key === "air") {
    const h = input.host || {};
    add({ level: "up", line: `🖥️ up ${h.bootAt ? dur(now - h.bootAt) : "?"}` });
    const gb = (h.freeBytes || 0) / 1e9;
    add({ level: gb < 10 ? "degraded" : "up", line: `${gb < 10 ? "🟡" : "💾"} ${gb.toFixed(0)} GB free` });
    const off = input.offsite && Date.parse(input.offsite.at);
    if (!off) add({ level: "degraded", line: "🟡 no copy to the Mac yet" });
    else {
      const old = now - off > 48 * 3600e3;
      add({ level: old ? "degraded" : "up", line: `${old ? "🟡" : "🗄️"} last copy to the Mac ${hhmm(off)} (${dur(now - off)} ago)` });
    }
    // Nothing else alerts if launchd stops running com.mioda.git-backup.
    const last = Math.max(...Object.values(repos).map((r) => (isObj(r) ? r.checkedAt : null)).filter(Number.isFinite));
    if (!isObj(input.repos)) add({ level: "degraded", line: "🟡 backup job state missing or unreadable (repos-state.json)" });
    else if (!Number.isFinite(last)) add({ level: "degraded", line: "🟡 backup job hasn't checked any repo yet" });
    else if (now - last > BACKUP_STALE_MS) add({ level: "degraded", line: `🟡 backup job last ran ${dur(now - last)} ago` });
  } else if (key === "da") {
    for (const label of a.services) add(serviceLine(nameOf(label), svc(label).info, { disabled: svc(label).disabled, now, startedAt: svc(label).startedAt }));
    if (a.heartbeat && isRunning("com.mioda.server")) add(heartbeatLine(input.hb, "da", "DA", now));
    const tu = input.toolUptime || {};
    if (tu.claude_oauth && tu.claude_oauth.status === "down") add({ level: "degraded", line: "🟡 Claude auth failing (DA is on the backup)" });
    if (tu.nova && tu.nova.status === "down") add({ level: "degraded", line: "🟡 Nova session logged out" });
    for (const label of a.scheduled) {
      const s = input.scheduled[label] || { info: { loaded: false } };
      add(scheduledLine(nameOf(label), s.info, { lastRunAt: s.lastRunAt, now }));
    }
    for (const name of a.repos) { add(repoLine(name, repos[name])); add(liveLine(name, repos[name])); }
    const dl = deployLine(input.deploy, a.repos, repos, now);
    if (dl) lines.push(dl);
    stopped = !!svc("com.mioda.server").disabled;
  } else if (key === "success") {
    if (input.flagSet) { stopped = true; lines.push("⏸️ Success app and poller are off (the DA keeps running)"); }
    else if (!isRunning("com.mioda.server")) add({ level: "down", line: "🔴 the DA server isn't running" });
    else {
      const hbl = heartbeatLine(input.hb, "success", "Success", now);
      add(hbl);
      if (hbl.fresh) {
        const poll = isObj(input.hb.parts) ? input.hb.parts.successPoll : null;
        const age = isObj(poll) ? ageMs(poll.at, now) : Infinity;
        if (age > SUCCESS_POLL_STALE_MS) add({ level: "degraded", line: `🟡 last HubSpot poll ${Number.isFinite(age) ? `${dur(age)} ago` : "never"}` });
        else add({ level: "up", line: `🟢 last HubSpot poll ${hhmm(Date.parse(poll.at))}` });
        if (isObj(poll) && poll.ok === false) add({ level: "degraded", line: `🟡 last poll failed: ${esc(poll.error)}` });
      }
    }
  } else if (key === "tme") {
    const label = "com.mioda.sales-advisor";
    add(serviceLine("sales-advisor", svc(label).info, { disabled: svc(label).disabled, now, startedAt: svc(label).startedAt }));
    if (isRunning(label)) add(heartbeatLine(input.hb, "slack", "TME", now));
    const r = repos["sales-advisor"];
    if (r && r.head) lines.push(`📌 running \`${short(r.head)}\`${r.headSubject ? ` ${esc(r.headSubject)}` : ""}`);
    const dl = deployLine(input.deploy, a.repos, repos, now);
    if (dl) lines.push(dl);
    add(repoLine("sales-advisor", r));
    add(liveLine("sales-advisor", r));
    stopped = !!svc(label).disabled;
  }

  const targets = {};
  const pending = [];
  let behind = 0;
  for (const name of a.repos || []) {
    const r = repos[name];
    if (r && r.behind > 0 && r.originMain && !r.problem && deployable(r)) {
      targets[name] = r.originMain;
      behind += r.behind;
      for (const c of r.pending || []) pending.push({ repo: name, ...c });
    }
  }
  return {
    key, title: a.title, level: stopped ? "stopped" : level, reason, lines, targets, pending, behind,
    stoppedBy: input.stopped || null, buttons: a.buttons, checkedAt: now,
  };
}

const DOT = { up: "🟢", degraded: "🟡", down: "🔴", stopped: "⏸️" };
const confirm = (title, text, ok) => ({
  title: { type: "plain_text", text: title.slice(0, 100) },
  text: { type: "mrkdwn", text: text.slice(0, 300) },
  confirm: { type: "plain_text", text: ok.slice(0, 30) },
  deny: { type: "plain_text", text: "Cancel" },
});

function buttonsFor(s) {
  const out = [];
  const value = (extra = {}) => JSON.stringify({ agent: s.key, ...extra });
  if (s.buttons.includes("restart")) {
    out.push({
      type: "button", action_id: "ops_restart", text: { type: "plain_text", text: "Restart" }, value: value(),
      confirm: confirm(`Restart ${s.title}?`, s.key === "success"
        ? "This restarts the whole Mio DA server (the Success Assistant runs inside it). Anything the DA is doing right now is cut off."
        : `${s.title} goes offline for a few seconds.`, "Restart"),
    });
  }
  if (s.buttons.includes("deploy") && Object.keys(s.targets).length) {
    // gitSync lists at most 10 pending commits per repo; behind is the real count.
    const total = Math.max(s.behind || 0, s.pending.length);
    const shown = s.pending.slice(0, 5);
    const list = shown.map((c) => `• ${s.key === "da" ? `${c.repo} ` : ""}\`${c.sha}\` ${esc(c.subject)}`).join("\n");
    const more = total > shown.length ? `\n…and ${total - shown.length} more` : "";
    // The tail ("…and N more") is kept when the list has to be cut to fit.
    const text = `${list.slice(0, 300 - more.length)}${more}`;
    out.push({
      type: "button", action_id: "ops_deploy", style: "primary", text: { type: "plain_text", text: `Deploy latest (${total})` },
      value: value({ targets: s.targets }),
      confirm: confirm(`Deploy to ${s.title}?`, text, "Deploy"),
    });
  }
  if (s.buttons.includes("stop")) {
    out.push(s.level === "stopped"
      ? { type: "button", action_id: "ops_start", style: "primary", text: { type: "plain_text", text: "Start" }, value: value() }
      : { type: "button", action_id: "ops_stop", style: "danger", text: { type: "plain_text", text: "Stop" }, value: value(),
          confirm: confirm(`Stop ${s.title}?`, "It stays off, even after a reboot, until someone presses Start.", "Stop") });
  }
  return out;
}

function renderAgent(s) {
  const head = `${DOT[s.level]} *${s.title}*${s.level === "stopped" && s.stoppedBy ? ` · stopped by ${esc(s.stoppedBy.by)} ${when(s.stoppedBy.at, s.checkedAt)}` : ""}`;
  const blocks = [{ type: "section", text: { type: "mrkdwn", text: [head, ...s.lines].join("\n").slice(0, 3000) } }];
  const actions = buttonsFor(s);
  if (actions.length) blocks.push({ type: "actions", block_id: `ops_${s.key}`, elements: actions });
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `checked ${hhmm(s.checkedAt)}` }] });
  return { text: `${DOT[s.level]} ${s.title}`, blocks };
}

// Hash without the "checked" line, so a clock tick alone doesn't force an edit.
const renderHash = (r) => crypto.createHash("sha1").update(JSON.stringify(r.blocks.slice(0, -1))).digest("hex");

const fs = require("fs");
const os = require("os");
const path = require("path");
const { run } = require("./sh");
const lcReal = require("./launchctl");
const { readHeartbeat } = require("./heartbeat");
const { paths, readJson } = require("./paths");

// LC_ALL=C: ps formats lstart by locale, and Date.parse only reads English.
function procStart(pid) {
  const t = Date.parse(run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } }).out);
  return Number.isFinite(t) ? t : null;
}
function mtime(p) { try { return p ? fs.statSync(p).mtimeMs : null; } catch { return null; } }
function hostInfo() {
  const boot = run("/usr/sbin/sysctl", ["-n", "kern.boottime"]).out.match(/sec = (\d+)/);
  const row = (run("/bin/df", ["-k", "/System/Volumes/Data"]).out.split("\n")[1] || "").trim().split(/\s+/);
  return { bootAt: boot ? Number(boot[1]) * 1000 : null, freeBytes: Number(row[3] || 0) * 1024 };
}

// Everything snapshotAgent needs for one agent, read from the live Air.
function gather(key, { stopped, lc = lcReal } = {}) {
  const a = AGENTS[key];
  const home = process.env.HOME || os.homedir();
  const disabled = lc.disabledSet();
  const labels = new Set([...(a.services || []), ...((a.control && a.control.restart) || []), ...((a.control && a.control.stop) || [])]);
  const services = {};
  for (const l of labels) {
    const info = lc.print(l);
    services[l] = { info, disabled: disabled.has(l), startedAt: info.pid ? procStart(info.pid) : null };
  }
  const scheduled = {};
  for (const l of a.scheduled || []) {
    const info = lc.print(l);
    scheduled[l] = { info, lastRunAt: mtime(info.stdoutPath) };
  }
  return {
    services, scheduled,
    hb: a.heartbeat ? readHeartbeat(a.heartbeat.file) : null,
    repos: readJson(paths().REPOS_STATE, null), // null = missing or unreadable (the Air reports it)
    flagSet: !!(a.control && a.control.flag && fs.existsSync(a.control.flag)),
    stopped,
    toolUptime: key === "da" ? readJson(path.join(home, "mio-da-server", "data", "tool-uptime-state.json"), {}) : {},
    host: key === "air" ? hostInfo() : null,
    offsite: key === "air" ? readJson(paths().OFFSITE, null) : null,
    deploy: (readJson(paths().DEPLOYS, null) || {})[key] || null,
  };
}

module.exports = { dur, hhmm, serviceLine, scheduledLine, repoLine, snapshotAgent, renderAgent, renderHash, buttonsFor, gather };

// node src/ops/status.js   -> prints every status message as text (no Slack)
if (require.main === module) {
  for (const key of require("./repos").ORDER) {
    const s = snapshotAgent(key, gather(key));
    console.log(`\n${renderAgent(s).blocks[0].text.text}\n  buttons: ${buttonsFor(s).map((b) => b.action_id).join(", ") || "none"}`);
  }
}
