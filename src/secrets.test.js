// Everything sent to the Codex reviewer passes through redactSecrets. DA tool output
// routinely contains bearer tokens, Slack/HubSpot/GitHub keys and Nova cookies.
const test = require("node:test");
const assert = require("node:assert");
const { redactSecrets } = require("./secrets");

test("redacts every credential shape the DA handles", () => {
  const raw = [
    "curl -H 'Authorization: Bearer eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJhdWQiOiIxIiwianRpIjoiYTg4In0.kltt2gdtf7hi4T8RgCoF'",
    "OPENAI sk-proj-TESTfakeKEYnotREAL0TESTfakeKEYnotREAL0T",
    "anthropic sk-ant-oat01-FAKEtestTOKENnotReal0FAKEtes",
    "slack xoxb-1234567890-abcdefghij and xapp-1-A0B1C2D3E4",
    "hubspot pat-na1-11111111-2222-3333-4444-555555555555",
    "github ghp_abcdefghijklmnopqrstuvwxyz0123 and github_pat_11ABCDEFG0123456789_abcdef",
    "stripe sk_live_51abcdefgh and rk_test_51abcdefgh",
    "Cookie: laravel_session=abc123; XSRF-TOKEN=def456",
    "set nova_session=zzz999 later",
    "NOVA_PASS=hunter2hunter2",
    "{\"client_secret\": \"s3cr3tvalue\"}",
  ].join("\n");
  const out = redactSecrets(raw);
  for (const leak of ["eyJhdWQi", "TESTfakeK", "FAKEtestT", "1234567890-abcdefghij", "A0B1C2D3E4", "11111111-2222", "ghp_abcdef", "github_pat_11ABC", "sk_live_51", "rk_test_51", "abc123", "def456", "zzz999", "hunter2", "s3cr3tvalue"]) {
    assert.ok(!out.includes(leak), `leaked ${leak}:\n${out}`);
  }
});

test("leaves ordinary investigation text readable", () => {
  const s = "GET /api/hub/KrplbarR18/policies -> 200, is_custom=false, hub 53911, file 5631238 media_processed";
  assert.strictEqual(redactSecrets(s), s);
});

test("handles null and non-strings", () => {
  assert.strictEqual(redactSecrets(null), "");
  assert.strictEqual(redactSecrets(42), "42");
});
