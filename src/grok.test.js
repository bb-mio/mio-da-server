const test = require("node:test");
const assert = require("node:assert");
const { lockedArgs, lockedEnv, parseOutput } = require("./grok");

test("the lockdown: only web search and fetch, strict sandbox, file: fetches denied, never auto-approve", () => {
  const a = lockedArgs({ cwd: "/tmp/x", promptFile: "/tmp/x/prompt.txt" });
  const val = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(val("--tools"), "web_search,web_fetch");
  assert.equal(val("--sandbox"), "strict");
  assert.equal(val("--deny"), "WebFetch(file:*)");
  assert.equal(val("--allow"), "WebFetch(https://*)");
  assert.equal(val("--cwd"), "/tmp/x");
  assert.ok(a.includes("--no-subagents"));
  for (const bad of ["--always-approve", "--permission-mode", "bypassPermissions"]) assert.ok(!a.includes(bad), bad);
  assert.equal(val("--max-turns"), "6");
  assert.equal(val("--output-format"), "json");
});

test("the environment is bare: none of the DA's tokens reach Grok", () => {
  process.env.SLACK_BOT_TOKEN = "xoxb-should-not-pass"; process.env.HUBSPOT_TOKEN = "pat-should-not-pass";
  const env = lockedEnv();
  assert.deepEqual(Object.keys(env).sort(), ["GROK_HOME", "GROK_TELEMETRY_ENABLED", "GROK_TELEMETRY_EVENTS_URL", "GROK_TELEMETRY_MIXPANEL_ENABLED", "GROK_TELEMETRY_TRACE_UPLOAD", "HOME", "LANG", "PATH"]);
  assert.ok(!JSON.stringify(env).includes("should-not-pass"));
  assert.equal(env.GROK_TELEMETRY_TRACE_UPLOAD, "false");
});

test("output: the answer text, a cancelled tool run, and an error line", () => {
  assert.deepEqual(parseOutput('{"text":"Stripe is operational.","stopReason":"end_turn"}'), { text: "Stripe is operational.", stop: "end_turn" });
  assert.match(parseOutput('permission required: Fetch: file:///x was not run, as a headless run cannot ask for approval {"text":"","stopReason":"cancelled"}').error, /^cancelled: permission required/);
  assert.deepEqual(parseOutput("Error: Failed to load config: TOML parse error"), { error: "Error: Failed to load config: TOML parse error" });
});

test("model and reasoning effort are passed through only when set", () => {
  const a = lockedArgs({ cwd: "/tmp/x", promptFile: "/tmp/x/p.txt", effort: "low", model: "grok-4.7" });
  assert.deepEqual(a.slice(a.indexOf("--reasoning-effort"), a.indexOf("--reasoning-effort") + 2), ["--reasoning-effort", "low"]);
  assert.deepEqual(a.slice(a.indexOf("--model"), a.indexOf("--model") + 2), ["--model", "grok-4.7"]);
  const b = lockedArgs({ cwd: "/tmp/x", promptFile: "/tmp/x/p.txt" });
  assert.ok(!b.includes("--reasoning-effort") && !b.includes("--model"));
});
