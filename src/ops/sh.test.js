const test = require("node:test");
const assert = require("node:assert");
const os = require("os");
const { run, cleanEnv } = require("./sh");

test("sh: run returns code and trimmed output, never throws", () => {
  assert.deepEqual(run("/bin/echo", ["hi"]), { code: 0, out: "hi", err: "" });
  const missing = run("/no/such/binary", []);
  assert.equal(missing.code, -1);
  assert.match(missing.err, /ENOENT/);
});

test("sh: a timeout is reported even when the command wrote to stderr", () => {
  const r = run("/bin/sh", ["-c", "echo oops >&2; exec sleep 5"], { timeoutMs: 300 });
  assert.equal(r.code, -1);
  assert.match(r.err, /oops/);
  assert.match(r.err, /ETIMEDOUT/);
  assert.match(r.err, /SIGTERM/);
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

test("sh: cleanEnv falls back to the OS home dir when HOME is unset", () => {
  const prev = process.env.HOME;
  delete process.env.HOME;
  try {
    const env = cleanEnv();
    assert.equal(env.HOME, os.homedir());
    assert.ok(env.PATH.startsWith(`${os.homedir()}/.local/node/bin:`), env.PATH);
  } finally {
    process.env.HOME = prev;
  }
});
