"use strict";
const { spawnSync } = require("child_process");

// Run a command without a shell. Never throws: returns { code, out, err }.
function run(cmd, args, { cwd, timeoutMs = 120000, env } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: env || process.env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return {
    code: r.status === null ? -1 : r.status,
    out: (r.stdout || "").trim(),
    err: (r.stderr || (r.error ? String(r.error.message) : "")).trim(),
  };
}

// Minimal environment for child processes that run repo code (npm, tests), so
// tokens loaded into this process never reach another repo's test run.
function cleanEnv(extra = {}) {
  const env = {};
  for (const k of ["HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL"]) if (process.env[k]) env[k] = process.env[k];
  env.PATH = `${process.env.HOME}/.local/node/bin:${process.env.HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  return { ...env, ...extra };
}

module.exports = { run, cleanEnv };
