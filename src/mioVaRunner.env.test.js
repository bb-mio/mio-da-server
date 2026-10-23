const test = require("node:test");
const assert = require("node:assert");
const { filterEnv, buildSpawnEnv, wantsLlmFallback } = require("./mioVaRunner");

test("filterEnv: no allowlist returns the env untouched", () => {
  const e = { A: "1", MIO_BEARER_TOKEN: "x" };
  assert.strictEqual(filterEnv(e, undefined), e);
});

test("filterEnv: keeps exact names and * prefixes, drops the rest", () => {
  const out = filterEnv({ PATH: "/bin", LC_ALL: "C", LC_CTYPE: "UTF-8", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "y" }, ["PATH", "LC_*"]);
  assert.deepStrictEqual(out, { PATH: "/bin", LC_ALL: "C", LC_CTYPE: "UTF-8" });
});

// The egress guard is a no-op when EGRESS_DISABLE=1; pin it off so tests ignore the ambient env.
function withEgressOn(fn) {
  const saved = process.env.EGRESS_DISABLE;
  delete process.env.EGRESS_DISABLE;
  try { return fn(); } finally { if (saved === undefined) delete process.env.EGRESS_DISABLE; else process.env.EGRESS_DISABLE = saved; }
}

test("buildSpawnEnv without envAllow keeps every credential (the DA path is unchanged)", () => withEgressOn(() => {
  const e = buildSpawnEnv({ thinkTokens: 1000, base: { PATH: "/bin", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "y" } });
  assert.equal(e.MIO_BEARER_TOKEN, "x");
  assert.equal(e.HUBSPOT_TOKEN, "y");
  assert.equal(e.MAX_THINKING_TOKENS, "1000");
  assert.match(e.PATH, /da-shims/);
  assert.ok(e.HTTPS_PROXY, "egress proxy still applied");
}));

test("buildSpawnEnv with an allowlist drops V2 credentials, keeps CLI + egress vars", () => withEgressOn(() => {
  const e = buildSpawnEnv({
    thinkTokens: 1000,
    base: { PATH: "/bin", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "y" },
    envAllow: ["PATH", "HOME", "MAX_THINKING_TOKENS", "HTTPS_PROXY", "NODE_OPTIONS"],
  });
  assert.equal(e.MIO_BEARER_TOKEN, undefined);
  assert.equal(e.HUBSPOT_TOKEN, undefined);
  assert.ok(e.PATH && e.HOME && e.HTTPS_PROXY && e.NODE_OPTIONS);
  assert.equal(e.MAX_THINKING_TOKENS, "1000");
}));

test("filterEnv fails closed: non-array allowlist or bare * throws", () => {
  const env = { PATH: "/bin", MIO_BEARER_TOKEN: "x" };
  assert.throws(() => filterEnv(env, "PATH"), TypeError);
  assert.throws(() => filterEnv(env, null), TypeError);
  assert.throws(() => filterEnv(env, ["*"]), TypeError);
});

test("wantsLlmFallback: llmFallback:false skips Gemini/Ollama; default keeps it", () => {
  const outage = Object.assign(new Error("limit"), { usageLimit: true });
  assert.equal(wantsLlmFallback({}, outage), true);
  assert.equal(wantsLlmFallback({ llmFallback: false }, outage), false);
  assert.equal(wantsLlmFallback({ noFallback: true }, outage), false);
  assert.equal(wantsLlmFallback({}, new Error("some unrelated bug")), false);
});
