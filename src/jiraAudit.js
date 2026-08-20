// src/jiraAudit.js — server-side SRCH ticket audit for the DA Slack app.
// Deterministic desk-triage (jira-audit/scripts/jira_pull.py) → Block Kit summary with
// colored per-category "See full list" buttons → full list + "Check Tickets"/"Close
// Tickets" → checkbox modal. Check = GitHub fix-history verify + live reproduction of the
// tickets git can't confirm fixed. Close = transition the selected tickets to Closed in
// Jira (real write; human-selected). No sandbox build.

const { spawn } = require("child_process");
const https = require("https");
const path = require("path");
const fs = require("fs");
const os = require("os");

const MIOVA_DIR = process.env.MIOVA_DIR || path.join(os.homedir(), "mio-da-server", "mio-va");
const SKILL_DIR = path.join(MIOVA_DIR, "jira-audit");
const PY = process.env.JIRA_AUDIT_PY || "python3";
const REPO_DIR = process.env.JIRA_AUDIT_REPO || path.join(os.homedir(), "mio-da-server", "data", "srch_repo");

const BUCKETS = ["CLOSE", "KEEP", "NEEDS-REPRO", "NEEDS-HUMAN"];
// Slack buttons only support style primary (green) / danger (red) / none — no yellow —
// so yellow buckets get a 🟡 dot + no style. Dots make the color explicit everywhere.
const BUCKET_STYLE = { CLOSE: "primary", KEEP: "danger", "NEEDS-REPRO": null, "NEEDS-HUMAN": null };
const BUCKET_DOT = { CLOSE: "🟢", KEEP: "🔴", "NEEDS-REPRO": "🟡", "NEEDS-HUMAN": "🟡" };

function bucketOf(verdict) {
  const v = String(verdict || "").toUpperCase();
  if (v.startsWith("CLOSE")) return "CLOSE";
  if (v.startsWith("KEEP")) return "KEEP";
  if (v.startsWith("NEEDS-REPRO")) return "NEEDS-REPRO";
  return "NEEDS-HUMAN";
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, opts);
    let out = "", err = "";
    p.stdout.on("data", d => (out += d));
    p.stderr.on("data", d => (err += d));
    p.on("error", reject);
    p.on("close", code => resolve({ code, out, err }));
  });
}

// ── Jira write helper (transitions) ───────────────────────────────────────────
function jiraReq(method, apiPath, body) {
  const base = (process.env.JIRA_BASE_URL || "northresults.atlassian.net").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const email = process.env.JIRA_EMAIL;
  const token = process.env.JIRA_TOKEN || process.env.JIRA_API_TOKEN;
  const auth = "Basic " + Buffer.from(`${email}:${token}`).toString("base64");
  const data = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = https.request({ host: base, path: apiPath, method,
      headers: { Authorization: auth, Accept: "application/json", "Content-Type": "application/json",
        ...(data ? { "Content-Length": Buffer.byteLength(data) } : {}) } },
      res => { let b = ""; res.on("data", d => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function closeOne(key) {
  try {
    const t = await jiraReq("GET", `/rest/api/3/issue/${key}/transitions`);
    if (t.status >= 300) return { key, ok: false, msg: `transitions HTTP ${t.status}` };
    const trs = (JSON.parse(t.body).transitions) || [];
    const pick = trs.find(x => /^closed$/i.test(x.name)) || trs.find(x => /^closed$/i.test(x.to?.name))
      || trs.find(x => x.to?.statusCategory?.key === "done" && /clos|done/i.test(x.name));
    if (!pick) return { key, ok: false, msg: "no Closed transition available" };
    const r = await jiraReq("POST", `/rest/api/3/issue/${key}/transitions`, { transition: { id: pick.id } });
    if (r.status === 204) return { key, ok: true, msg: `→ ${pick.to?.name || "Closed"}` };
    return { key, ok: false, msg: `transition HTTP ${r.status} ${r.body.slice(0, 80)}` };
  } catch (e) { return { key, ok: false, msg: e.message }; }
}
async function runJiraClose(keys) {
  const out = [];
  for (const k of keys) out.push(await closeOne(k)); // sequential — gentle on Jira
  return out;
}
function closeResultBlocks(results, cat) {
  const lines = results.map(r => `${r.ok ? "✅" : "⚠️"} *${r.key}* — ${r.ok ? "Closed " + r.msg : "NOT closed (" + r.msg + ")"}`);
  const ok = results.filter(r => r.ok).length;
  const blocks = [{ type: "header", text: { type: "plain_text", text: `Close results — ${cat} (${ok}/${results.length} closed)` } }];
  for (const c of chunkByLen(lines, 2800)) blocks.push({ type: "section", text: { type: "mrkdwn", text: c } });
  return blocks;
}

// ── Triage ────────────────────────────────────────────────────────────────────
async function runTriage() {
  const stamp = Date.now();
  const jsonPath = path.join(os.tmpdir(), `srch_triage_${stamp}.json`);
  const csvPath = path.join(os.tmpdir(), `srch_triage_${stamp}.csv`);
  const script = path.join(SKILL_DIR, "scripts", "jira_pull.py");
  const { code, err } = await run(PY, [script, "--out", csvPath, "--json", jsonPath], { env: process.env });
  if (!fs.existsSync(jsonPath)) throw new Error("triage failed: " + (err || `exit ${code}`).slice(0, 300));
  const rows = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  try { fs.unlinkSync(jsonPath); fs.unlinkSync(csvPath); } catch {}
  return rows;
}

function counts(rows) {
  const c = { CLOSE: 0, KEEP: 0, "NEEDS-REPRO": 0, "NEEDS-HUMAN": 0 };
  for (const r of rows) c[bucketOf(r.verdict)]++;
  return c;
}

function summaryBlocks(rows, auditId) {
  const c = counts(rows);
  const buttons = BUCKETS.filter(b => c[b] > 0).map(b => {
    const btn = { type: "button", text: { type: "plain_text", text: `${BUCKET_DOT[b]} ${b} (${c[b]})`, emoji: true },
      action_id: `ja_list_${b}`, value: `${auditId}|${b}` };
    if (BUCKET_STYLE[b]) btn.style = BUCKET_STYLE[b];
    return btn;
  });
  return [
    { type: "header", text: { type: "plain_text", text: `SRCH audit — ${rows.length} open tickets` } },
    { type: "section", text: { type: "mrkdwn", text:
      `🟢 *CLOSE* ${c.CLOSE}   ·   🔴 *KEEP* ${c.KEEP}   ·   🟡 *NEEDS-REPRO* ${c["NEEDS-REPRO"]}   ·   🟡 *NEEDS-HUMAN* ${c["NEEDS-HUMAN"]}\n_Provisional desk triage — verify before closing. Open a category, then Check (git + live repro) or Close._` } },
    { type: "actions", elements: buttons },
  ];
}

function listBlocks(rows, cat, auditId) {
  const items = rows.filter(r => bucketOf(r.verdict) === cat);
  const lines = items.map(r => `• *${r.key}* — ${trunc(r.summary, 70)}  _(${r.verdict}; ${r.pri}, ${r.age}d)_`);
  const blocks = [{ type: "header", text: { type: "plain_text", text: `${BUCKET_DOT[cat]} ${cat} — ${items.length} tickets` } }];
  for (const c of chunkByLen(lines, 2800)) blocks.push({ type: "section", text: { type: "mrkdwn", text: c } });
  blocks.push({ type: "actions", elements: [
    { type: "button", style: "primary", text: { type: "plain_text", text: `Check Tickets (${cat})` }, action_id: "ja_check", value: `${auditId}|${cat}` },
    { type: "button", style: "danger", text: { type: "plain_text", text: `Close Tickets (${cat})` }, action_id: "ja_close", value: `${auditId}|${cat}` },
  ] });
  return blocks;
}

// mode: "check" (GitHub verify + live repro) | "close" (transition to Closed in Jira)
function ticketModal(rows, cat, auditId, mode) {
  const items = rows.filter(r => bucketOf(r.verdict) === cat);
  const close = mode === "close";
  const intro = close
    ? `⚠️ Select *${cat}* tickets to *Close in Jira* (northresults). This is a real status change.`
    : `Select *${cat}* tickets to verify — GitHub fix-history check, then live reproduction of the ones git can't confirm fixed.`;
  const blocks = [{ type: "section", text: { type: "mrkdwn", text: intro } }];
  chunk(items, 10).forEach((g, i) => {
    blocks.push({
      type: "input", block_id: `chk${i}`, optional: true,
      label: { type: "plain_text", text: i === 0 ? "Tickets" : "​" },
      element: { type: "checkboxes", action_id: "sel", options: g.map(r => ({
        text: { type: "plain_text", text: trunc(`${r.key} · ${r.summary}`, 74) }, value: r.key })) },
    });
  });
  return {
    type: "modal", callback_id: close ? "ja_close_submit" : "ja_check_submit", private_metadata: `${auditId}|${cat}`,
    title: { type: "plain_text", text: close ? "Close Tickets" : "Check Tickets" },
    submit: { type: "plain_text", text: close ? "Close in Jira" : "Run checks" },
    close: { type: "plain_text", text: "Cancel" }, blocks,
  };
}

function selectedKeys(view) {
  const keys = [];
  const vals = (view.state && view.state.values) || {};
  for (const bid of Object.keys(vals)) {
    const el = vals[bid].sel;
    if (el && el.selected_options) for (const o of el.selected_options) keys.push(o.value);
  }
  return keys;
}

// ── GitHub fix-history check ───────────────────────────────────────────────────
async function runGithubChecks(keys) {
  const script = path.join(SKILL_DIR, "scripts", "verify_github.sh");
  const { out, err } = await run("bash", [script, ...keys], { env: { ...process.env, REPO_DIR } });
  return parseVerify((out || "") + "\n" + (err || ""), keys);
}
function parseVerify(text, keys) {
  const res = {};
  for (const k of keys) res[k] = { onMain: false, anyBranch: false, unmergedBranch: false };
  let cur = null;
  for (const line of String(text).split("\n")) {
    const m = line.match(/=+\s*(SRCH-\d+)\s*=+/);
    if (m) { cur = m[1]; continue; }
    if (!cur || !res[cur]) continue;
    if (/ON-MAIN:/.test(line)) res[cur].onMain = true;
    else if (/ALL:/.test(line)) res[cur].anyBranch = true;
    else if (/BRANCH/.test(line)) res[cur].unmergedBranch = true;
  }
  return keys.map(k => {
    const r = res[k];
    if (r.onMain) return { key: k, emoji: "✅", verdict: "fixed", status: "fix merged to master" };
    if (r.unmergedBranch) return { key: k, emoji: "🟡", verdict: "unconfirmed", status: "ticket branch exists, NOT merged" };
    if (r.anyBranch) return { key: k, emoji: "🟡", verdict: "unconfirmed", status: "mentioned on a branch, not on master" };
    return { key: k, emoji: "⬜", verdict: "unconfirmed", status: "no git match (needs live repro)" };
  });
}
function checkResultBlocks(results, cat, reproKeys) {
  const lines = results.map(r => `${r.emoji} *${r.key}* — ${r.status}`);
  const blocks = [{ type: "header", text: { type: "plain_text", text: `GitHub check — ${cat} (${results.length})` } }];
  for (const c of chunkByLen(lines, 2800)) blocks.push({ type: "section", text: { type: "mrkdwn", text: c } });
  const note = reproKeys && reproKeys.length
    ? `⚠️ A git match proves a fix; no match is *not* proof it's unfixed (fixes ship under other keys). 🔬 Live-reproducing the ${reproKeys.length} unconfirmed ticket(s): ${reproKeys.join(", ")}`
    : `⚠️ A git match proves a fix; no match is *not* proof it's unfixed. All selected tickets are git-confirmed fixed — no live repro needed.`;
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: note }] });
  return blocks;
}

// keys git couldn't confirm fixed → the ones worth live-reproducing
function reproTargets(results) { return results.filter(r => r.verdict !== "fixed").map(r => r.key); }

// Prompt for the DA agent to live-reproduce (Stage 3 of the skill).
function reproPrompt(keys) {
  return [
    `JIRA-AUDIT live reproduction. For each of these SRCH tickets, actually REPRODUCE the issue to determine if it still persists TODAY (do not trust old comments or a code read): ${keys.join(", ")}.`,
    `Follow ${MIOVA_DIR}/jira-audit/SKILL.md Stage 3 and your Mio DA tooling: read the ticket's repro steps, drive the real flow in a sandbox / hit the member-facing API, and observe. Prioritize bugs with clear, sandbox-safe repro steps; work through as many as you can in your time budget.`,
    `Report a short table: ticket | STILL BROKEN / FIXED / COULD-NOT-REPRODUCE | one-line evidence. Never transition Jira tickets. Clean up any throwaway sandbox artifacts.`,
  ].join("\n");
}

function trunc(s, n) { s = String(s || ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
function chunk(a, n) { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; }
function chunkByLen(lines, max) { const o = []; let cur = ""; for (const l of lines) { if ((cur + "\n" + l).length > max) { o.push(cur); cur = l; } else cur = cur ? cur + "\n" + l : l; } if (cur) o.push(cur); return o; }

module.exports = { runTriage, summaryBlocks, listBlocks, ticketModal, selectedKeys, runGithubChecks, checkResultBlocks, reproTargets, reproPrompt, runJiraClose, closeResultBlocks, counts, bucketOf, parseVerify };
