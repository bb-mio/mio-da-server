// src/v3Worker.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runV3 } = require("./v3Worker");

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
