#!/usr/bin/env node
// Dumb, single-turn claude runner for the weekly draft. Reads a prompt file,
// runs ONE claude turn in its own process (matching draftWorker.js so the heavy
// stream never touches the server event loop), and writes the model's text
// result to an output file. All prompt construction + parsing lives in
// draftWeekly.js — this stays reusable and boring.
//
// Usage: node weeklyDraftWorker.js <promptFile> <outFile>
require("../env");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const promptPath = process.argv[2];
const outPath = process.argv[3];
if (!promptPath || !outPath) { console.error("usage: weeklyDraftWorker.js <promptFile> <outFile>"); process.exit(2); }

const model = process.env.WEEKLY_MODEL || process.env.MIOVA_EXEC_MODEL || "";
const prompt = fs.readFileSync(promptPath, "utf8");
const cwd = path.join(__dirname, "..", "..", "data", "weekly");

function fail(msg, extra = "") {
  fs.writeFileSync(outPath, JSON.stringify({ error: msg, detail: String(extra).slice(0, 2000) }));
  process.exit(1);
}

// Non-stream json envelope → one object with .result (the model's text).
const args = ["-p", "--dangerously-skip-permissions", "--output-format", "json"];
if (model) args.push("--model", model);

const child = spawn("claude", args, { cwd, shell: true, env: require("../billingEnv").scrubBillingEnv({ ...process.env }) }); // no billing keys (2026-11-24)
let out = "", err = "";
const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} fail("timeout after 10m", err); }, 10 * 60 * 1000);
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (err += d));
child.on("error", (e) => { clearTimeout(timer); fail("spawn error", e.message); });
child.on("exit", (code) => {
  clearTimeout(timer);
  if (code !== 0) return fail(`claude exited ${code}`, err);
  let text = out;
  try { const j = JSON.parse(out); if (j && j.result != null) text = j.result; } catch {}
  fs.writeFileSync(outPath, text);
  process.exit(0);
});
child.stdin.write(prompt);
child.stdin.end();
