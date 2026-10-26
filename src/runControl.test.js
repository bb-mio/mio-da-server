const test = require("node:test");
const assert = require("node:assert");
const rc = require("./runControl");
const { descendants, killTree } = require("./procTree");

test("a status message keeps its text and gets the Cancel button under it", () => {
  const b = rc.withControls({ text: "🔎 *Mio DA is working…* _(12s)_" }, "r1");
  assert.deepEqual(b[0], { type: "section", text: { type: "mrkdwn", text: "🔎 *Mio DA is working…* _(12s)_" } });
  assert.equal(b[1].block_id, rc.BLOCK_ID);
  assert.deepEqual(b[1].elements[0], { type: "button", action_id: "run_cancel", style: "danger", text: { type: "plain_text", text: "⏹ Cancel", emoji: true }, value: "r1" });
  // given blocks are kept, and an old button is never doubled
  const twice = rc.withControls({ blocks: b }, "r1");
  assert.equal(twice.filter((x) => x.block_id === rc.BLOCK_ID).length, 1);
  assert.equal(twice.length, 2);
});

test("the button comes off again; nothing left means plain text", () => {
  const b = rc.withControls({ text: "✅ *Mio DA finished* — 238s" }, "r1");
  assert.ok(rc.hasControls(b));
  assert.deepEqual(rc.withoutControls(b), [b[0]]);
  assert.equal(rc.withoutControls([rc.controlsBlock("r1")]), null);
  assert.ok(!rc.hasControls(undefined));
});

test("the registry follows a run from queued to running to gone", () => {
  let t = 1000;
  const runs = rc.createRegistry({ now: () => t });
  const run = runs.add({ kind: "ask answer", channel: "C1", statusTs: "1.1" });
  assert.equal(run.state, "queued");
  assert.equal(runs.get(run.id), run);
  t = 5000;
  runs.started(run.id, { pid: 42 });
  assert.equal(run.state, "running");
  assert.equal(run.startedAt, 5000);
  runs.setStatus(run.id, "2.2");
  assert.equal(run.statusTs, "2.2");
  assert.equal(runs.end(run.id), run);
  assert.equal(runs.get(run.id), undefined);
});

test("the cancelled note says who and when", () => {
  assert.equal(rc.cancelledText({ state: "queued" }, "U07EHN238HZ"), "⏹️ *Cancelled* by <@U07EHN238HZ> before it started.");
  assert.match(rc.cancelledText({ state: "running", startedAt: 0 }, "U1", 75000), /^⏹️ \*Cancelled\* by <@U1> after 1m 15s\./);
  assert.match(rc.cancelledText({ state: "running", startedAt: 0 }, "U1", 9000), /after 9s\./);
});

test("killTree signals the whole tree, deepest first, root last, then SIGKILLs survivors", () => {
  // 10 → 11 → 12, and 10 → 13
  const kids = { 10: [11, 13], 11: [12], 12: [], 13: [] };
  const exec = (cmd, args) => { const c = kids[Number(args[1])] || []; if (!c.length) throw new Error("none"); return c.join("\n"); };
  assert.deepEqual(descendants(10, { exec }), [11, 12, 13]);
  const sent = [];
  let later = null;
  const alive = new Set([10, 11, 12, 13]);
  const kill = (pid, sig) => { if (sig === 0) { if (!alive.has(pid)) throw new Error("ESRCH"); return true; } sent.push([pid, sig]); if (sig === "SIGTERM" && pid !== 12) alive.delete(pid); if (sig === "SIGKILL") alive.delete(pid); return true; };
  const pids = killTree(10, { exec, kill, later: (fn) => { later = fn; return null; } });
  assert.deepEqual(pids, [13, 12, 11, 10]);
  assert.deepEqual(sent, [[13, "SIGTERM"], [12, "SIGTERM"], [11, "SIGTERM"], [10, "SIGTERM"]]);
  later(); // 12 ignored SIGTERM
  assert.deepEqual(sent.slice(4), [[12, "SIGKILL"]]);
});

test("killTree on a real process tree leaves nothing running", async () => {
  const { spawn } = require("child_process");
  // a parent that starts a child that sleeps: the shape of worker → claude → tool
  const parent = spawn(process.execPath, ["-e", "require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); setInterval(()=>{},1000)"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 600));
  const kids = descendants(parent.pid);
  assert.equal(kids.length, 1, "the grandchild is found");
  const exited = new Promise((r) => parent.on("exit", r));
  killTree(parent.pid, { graceMs: 500 });
  await exited;
  await new Promise((r) => setTimeout(r, 700));
  assert.throws(() => process.kill(kids[0], 0), /ESRCH/, "the grandchild is gone too");
});
