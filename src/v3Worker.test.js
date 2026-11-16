// src/v3Worker.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runV3 } = require("./v3Worker");
// The Air's .env sets V3_API_KEY (loaded by ./env); these tests check the default, no-key args.
delete process.env.V3_API_KEY;

function fakes(t, { answers = ["*Account → Integrations.*"], fresh = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3w-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (fresh) {
    fs.mkdirSync(path.join(dir, "generated"));
    fs.writeFileSync(path.join(dir, "generated", "REFRESHED_AT"), new Date().toISOString());
  }
  const posts = [], updates = [], meta = {}, finished = [], runs = [];
  return {
    posts, updates, meta, finished, runs,
    deps: {
      knowledgeDir: dir,
      slack: { post: async (m) => { posts.push(m); return { ts: "9.0" }; }, update: async (m) => { updates.push(m); } },
      store: { setMeta: (k, v) => { meta[k] = v; }, getMeta: (k) => meta[k] },
      usage: { finish: (id, p) => finished.push([id, p]) },
      usageId: 7,
      run: async (prompt, opts) => {
        runs.push({ prompt, opts });
        const a = answers.shift();
        if (a instanceof Error) throw a;
        if (opts.onSessionId) opts.onSessionId("sess-1");
        return a;
      },
    },
  };
}

test("posts the answer with feedback buttons, stores the session, closes usage ok", async (t) => {
  const f = fakes(t);
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", statusTs: "2.0", deps: f.deps });
  assert.equal(r.ok, true);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].thread_ts, "1.0");
  assert.equal(f.posts[0].blocks[0].type, "markdown");
  assert.match(f.posts[0].blocks[0].text, /Account → Integrations/);
  assert.deepStrictEqual(f.posts[0].blocks[1].elements.map((e) => e.action_id), ["v3_helpful", "v3_wrong"]);
  assert.equal(f.meta["v3session:1.0"], "sess-1");
  assert.match(f.updates.at(-1).text, /^✅ Answered in \d+s$/);
  assert.equal(f.finished[0][0], 7);
  assert.equal(f.finished[0][1].status, "ok");
});

test("runs claude scoped to V3: its folder, read-only tools, no MCP, allowlisted env, no Gemini", async (t) => {
  const f = fakes(t);
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  const o = f.runs[0].opts;
  assert.equal(o.cwd, f.deps.knowledgeDir);
  assert.deepStrictEqual(o.extraArgs, ["--tools", "Read,Grep,Glob", "--strict-mcp-config"]);
  assert.ok(Array.isArray(o.envAllow) && !o.envAllow.includes("MIO_BEARER_TOKEN"));
  assert.equal(o.llmFallback, false);
});

test("a lost session: clears it and answers in a fresh one", async (t) => {
  const f = fakes(t, { answers: [new Error("No conversation found with session ID"), "fresh answer"] });
  f.meta["v3session:1.0"] = "old";
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "and podcasts?", resume: "old", deps: f.deps });
  assert.equal(r.ok, true);
  assert.equal(f.runs[0].opts.resume, "old");
  assert.equal(f.runs[1].opts.resume, undefined);
  assert.equal(f.meta["v3session:1.0"], "sess-1");
});

test("a failure says so on the status line and records the error", async (t) => {
  const f = fakes(t, { answers: [new Error("claude exited 1")] });
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", statusTs: "2.0", deps: f.deps });
  assert.equal(r.ok, false);
  assert.match(f.updates.at(-1).text, /^⚠️ I couldn't answer that right now/);
  assert.equal(f.finished[0][1].status, "error");
  assert.equal(f.posts.length, 0);
});

test("missing knowledge adds a warning line above the answer", async (t) => {
  const f = fakes(t, { fresh: false });
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  assert.match(f.posts[0].blocks[0].text, /^_⚠️ My generated V3 notes are missing/);
});

test("a timeout on resume does not retry fresh", async (t) => {
  const f = fakes(t, { answers: [new Error("claude timed out after 360s"), "never"] });
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", resume: "old", deps: f.deps });
  assert.equal(r.ok, false);
  assert.equal(f.runs.length, 1);
});

test("an auth failure on resume does not retry fresh", async (t) => {
  const e = Object.assign(new Error("OAuth session expired"), { authFail: true });
  const f = fakes(t, { answers: [e, "never"] });
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", resume: "old", deps: f.deps });
  assert.equal(r.ok, false);
  assert.equal(f.runs.length, 1);
});

test("a lost session clears the key before the fresh retry", async (t) => {
  const f = fakes(t, { answers: [new Error("No conversation found with session ID"), "fresh"] });
  const calls = [];
  f.deps.store.setMeta = (k, v) => { calls.push(["set", k, v]); f.meta[k] = v; };
  const inner = f.deps.run;
  f.deps.run = async (p, o) => { calls.push(["run", o.resume]); return inner(p, o); };
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", resume: "old", deps: f.deps });
  assert.deepStrictEqual(calls.slice(0, 3), [["run", "old"], ["set", "v3session:1.0", ""], ["run", undefined]]);
});

test("heartbeat is stopped before the final status update (success and failure)", async (t) => {
  for (const answers of [["ok"], [new Error("boom")]]) {
    const f = fakes(t, { answers });
    const order = [];
    f.deps.every = () => () => order.push("stop");
    f.deps.slack.update = async (m) => { order.push("update:" + m.text.slice(0, 1)); };
    await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", statusTs: "2.0", deps: f.deps });
    assert.equal(order[0], "stop");
    assert.equal(order.filter((x) => x === "stop").length, 1);
    assert.ok(order.length >= 2);
  }
});

test("a store failure does not turn a good answer into an error", async (t) => {
  const f = fakes(t);
  f.deps.store.setMeta = () => { throw new Error("db locked"); };
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  assert.equal(r.ok, true);
  assert.equal(f.finished[0][1].status, "ok");
});

test("failure without a statusTs posts the warning in-thread", async (t) => {
  const f = fakes(t, { answers: [new Error("claude exited 1")] });
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  assert.equal(r.ok, false);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].thread_ts, "1.0");
  assert.match(f.posts[0].text, /^⚠️ I couldn't answer that right now/);
});

test("a slack.post failure after a good run closes usage exactly once, as error", async (t) => {
  const f = fakes(t);
  f.deps.slack.post = async () => { throw new Error("slack down"); };
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  assert.equal(r.ok, false);
  assert.equal(f.finished.length, 1);
  assert.equal(f.finished[0][1].status, "error");
});

test("leaves the answer (or the failure) for the Coordinator's V2 vs V3 comparison", async (t) => {
  const ok = fakes(t);
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: ok.deps });
  const a = JSON.parse(ok.meta["v3answer:1.0"]);
  assert.equal(a.ok, true);
  assert.match(a.text, /Account → Integrations/);
  assert.ok(Number(a.at) > 0);
  const bad = fakes(t, { answers: [new Error("boom")] });
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: bad.deps });
  assert.deepStrictEqual(JSON.parse(bad.meta["v3answer:1.0"]).ok, false);
});

test("drops the model's narration before the bold answer line, and nothing else", () => {
  const { stripPreamble } = require("./v3Worker");
  assert.equal(stripPreamble("Pulled what I need, composing the answer now.\n\n**Use Price options.**\nThen…"), "**Use Price options.**\nThen…");
  assert.equal(stripPreamble("Jira is current. No caveat needed.\n**✅ Live in prod: Account → Developer tools.**"), "**✅ Live in prod: Account → Developer tools.**");
  assert.equal(stripPreamble("✅ **Live.** Steps"), "✅ **Live.** Steps");
  // no bold line near the top, or real content before it: unchanged
  const plain = "There is no admin screen for this.\nAsk support.";
  assert.equal(stripPreamble(plain), plain);
  const list = "- step one\n**Note:** x";
  assert.equal(stripPreamble(list), list);
  const far = "a\nb\nc\nd\n**late bold**";
  assert.equal(stripPreamble(far), far);
});

test("the posted answer has the narration stripped", async (t) => {
  const f = fakes(t, { answers: ["Found the exact answer in admin-guide.md line 159.\n\n**Content → Content → ••• → Add to playlist.**"] });
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  assert.match(f.posts[0].blocks[0].text, /^\*\*Content → Content/m);
  assert.ok(!f.posts[0].blocks[0].text.includes("Found the exact answer"));
});
