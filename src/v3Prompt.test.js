// src/v3Prompt.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const p = require("./v3Prompt");

test("first-turn prompt carries the ask, the thread and the screenshots", () => {
  const s = p.buildV3Prompt({ ask: "where do I connect Zoom?", threadText: "<@U1>: customer asks about Zoom", imagePaths: ["/tmp/a.png"] });
  assert.match(s, /asked about Mio V3: "where do I connect Zoom\?"/);
  assert.match(s, /--- THREAD ---\n<@U1>: customer asks about Zoom\n--- END THREAD ---/);
  assert.match(s, /Screenshots attached[^\n]*\n- \/tmp\/a\.png/);
  assert.match(s, /rules in your CLAUDE\.md/);
});

test("a follow-up sends only the new message", () => {
  const s = p.buildV3Prompt({ ask: "and for podcasts?", followUp: true, threadText: "ignored" });
  assert.match(s, /^Follow-up in the same thread: "and for podcasts\?"/);
  assert.doesNotMatch(s, /THREAD/);
});

test("an empty mention still asks for help with the thread", () => {
  assert.match(p.buildV3Prompt({ ask: "" }), /mentioned you in this thread/);
});

test("knowledge age comes from generated/REFRESHED_AT; missing = Infinity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3p-"));
  assert.equal(p.knowledgeAgeDays(dir, Date.now()), Infinity);
  fs.mkdirSync(path.join(dir, "generated"));
  fs.writeFileSync(path.join(dir, "generated", "REFRESHED_AT"), "2026-10-20T03:30:00.000Z\n");
  assert.equal(Math.round(p.knowledgeAgeDays(dir, Date.parse("2026-10-23T03:30:00.000Z"))), 3);
});

test("staleNote: silent when fresh, warns when old or missing", () => {
  assert.equal(p.staleNote(0.5), "");
  assert.match(p.staleNote(3.2), /3 days old/);
  assert.match(p.staleNote(Infinity), /missing/);
});

test("the V3 allowlist never lets a V2 credential through", () => {
  const { filterEnv } = require("./mioVaRunner");
  const out = filterEnv({
    PATH: "/bin", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "x", CHARGEBEE_API_KEY: "x", GITHUB_TOKEN: "x",
    JIRA_TOKEN: "x", SLACK_BOT_TOKEN: "x", SLACK_V3_BOT_TOKEN: "x", NOVA_PASSWORD: "x", SENTRY_AUTH_TOKEN: "x",
  }, p.V3_ENV_ALLOW);
  assert.deepStrictEqual(Object.keys(out), ["PATH"]);
});

test("tools are read-only", () => {
  assert.equal(p.V3_TOOLS, "Read,Grep,Glob");
});

test("the V3 allowlist keeps what claude needs (auth, backup account, home, egress)", () => {
  const { buildSpawnEnv } = require("./mioVaRunner");
  for (const k of ["PATH", "HOME", "MAX_THINKING_TOKENS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS"]) {
    assert.ok(p.V3_ENV_ALLOW.includes(k), `${k} must be allowlisted`);
  }
  const saved = process.env.EGRESS_DISABLE;
  delete process.env.EGRESS_DISABLE;
  try {
    const e = buildSpawnEnv({ thinkTokens: 1000, configDir: "/tmp/backup-cfg", base: { PATH: "/bin", MIO_BEARER_TOKEN: "x" }, envAllow: p.V3_ENV_ALLOW });
    assert.equal(e.MIO_BEARER_TOKEN, undefined);
    assert.equal(e.CLAUDE_CONFIG_DIR, "/tmp/backup-cfg");
    assert.ok(e.PATH && e.HOME && e.HTTPS_PROXY && e.NODE_OPTIONS && e.MAX_THINKING_TOKENS);
  } finally {
    if (saved === undefined) delete process.env.EGRESS_DISABLE; else process.env.EGRESS_DISABLE = saved;
  }
});
