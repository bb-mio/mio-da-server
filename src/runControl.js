// runControl — the Cancel button on a DA run (Brandon, 2026-10-26: "a 'Cancel' button to
// interrupt current runs. I.e. I accidentally click Run DA and cant stop it").
//
// Every queued DA run (ticket draft, ask/@mention/button, deeper investigation) gets an id and a
// "⏹ Cancel" button on its messages: the request's own message while it waits, and its status
// message while it works. The server adds the button when it registers the run and on every queue
// update; the worker re-adds it on every status update (slackClient.update, via MIODA_RUN_ID and
// MIODA_STATUS_TS); the server takes it off when the run ends. Clicking it drops a waiting run, or
// stops a working one with its whole process tree (src/procTree.js).
const BLOCK_ID = "da_run_controls";
const ACTION_ID = "run_cancel";

function controlsBlock(runId) {
  return { type: "actions", block_id: BLOCK_ID, elements: [{ type: "button", action_id: ACTION_ID, style: "danger", text: { type: "plain_text", text: "⏹ Cancel", emoji: true }, value: String(runId) }] };
}

// A status message's blocks with the Cancel button under them. A plain-text status becomes a
// section block (a message with blocks shows the blocks, not its text).
function withControls({ text, blocks } = {}, runId) {
  const body = blocks && blocks.length
    ? blocks.filter((b) => b.block_id !== BLOCK_ID)
    : [{ type: "section", text: { type: "mrkdwn", text: String(text || " ").slice(0, 2900) } }];
  return [...body, controlsBlock(runId)];
}

// The same message without the button. null when nothing else is left (the message was plain
// text plus the button): update it with its text alone.
function withoutControls(blocks) {
  const rest = (blocks || []).filter((b) => b.block_id !== BLOCK_ID);
  return rest.length ? rest : null;
}

const hasControls = (blocks) => (blocks || []).some((b) => b.block_id === BLOCK_ID);

let seq = 0;
const newId = (now = Date.now()) => `r${now.toString(36)}${(++seq).toString(36)}`;

// The server's live runs. A run: { id, kind, state: "queued"|"running", channel, threadTs,
// statusTs (the message the worker edits), noteTs/noteBase (a separate request message, e.g.
// "✍️ drafting the customer reply…"), child, queuedAt, startedAt, cancelledBy, usageId }.
function createRegistry({ now = Date.now } = {}) {
  const runs = new Map();
  return {
    add(info = {}) {
      const run = { id: newId(now()), state: "queued", queuedAt: now(), ...info };
      runs.set(run.id, run);
      return run;
    },
    get: (id) => runs.get(String(id)),
    started(id, child) { const r = runs.get(id); if (r) { r.state = "running"; r.child = child; r.startedAt = now(); } return r; },
    setStatus(id, ts) { const r = runs.get(id); if (r && ts) r.statusTs = String(ts); return r; },
    end(id) { const r = runs.get(id); runs.delete(id); return r; },
    list: () => [...runs.values()],
  };
}

const ago = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };
// What the status message says once a run is cancelled.
function cancelledText(run, by, now = Date.now()) {
  return run.state === "running" && run.startedAt != null
    ? `⏹️ *Cancelled* by <@${by}> after ${ago(now - run.startedAt)}. The run was stopped; anything it posted above stays.`
    : `⏹️ *Cancelled* by <@${by}> before it started.`;
}

// In a worker (MIODA_RUN_ID set): stop cleanly on the Cancel button's SIGTERM, so the exit
// handlers (screenshot and file folders) still run, and don't let the IPC channel to the server
// keep the process alive after its work is done.
function workerInit() {
  if (!process.env.MIODA_RUN_ID) return;
  process.on("SIGTERM", () => process.exit(143));
  if (process.channel && process.channel.unref) process.channel.unref();
}

// In a worker: the message this run's status lives on, when the worker posted it itself (no
// pre-posted "Requesting…" message). The button rides on it; the server takes it off at the end.
function reportStatus(ts) {
  if (!ts || !process.env.MIODA_RUN_ID) return;
  process.env.MIODA_STATUS_TS = String(ts);
  if (process.send) { try { process.send({ type: "run-status", ts: String(ts) }); } catch {} }
}

module.exports = { BLOCK_ID, ACTION_ID, controlsBlock, withControls, withoutControls, hasControls, createRegistry, cancelledText, workerInit, reportStatus, newId };
