const test = require("node:test");
const assert = require("node:assert");
const { run, cleanEnv } = require("./sh");

test("sh: run returns code and trimmed output, never throws", () => {
  assert.deepEqual(run("/bin/echo", ["hi"]), { code: 0, out: "hi", err: "" });
  const missing = run("/no/such/binary", []);
  assert.equal(missing.code, -1);
  assert.match(missing.err, /ENOENT/);
});

test("sh: cleanEnv keeps HOME/PATH and drops tokens", () => {
  process.env.FAKE_SECRET_FOR_TEST = "x";
  const env = cleanEnv({ EXTRA: "1" });
  assert.equal(env.HOME, process.env.HOME);
  assert.match(env.PATH, /\.local\/node\/bin/);
  assert.equal(env.EXTRA, "1");
  assert.equal(env.FAKE_SECRET_FOR_TEST, undefined);
  delete process.env.FAKE_SECRET_FOR_TEST;
});
