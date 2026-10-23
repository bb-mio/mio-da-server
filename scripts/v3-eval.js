// scripts/v3-eval.js
// Run the V3 answer test set through the real worker logic, without Slack. Writes
// data/v3-eval/<timestamp>.md (question, expected points, answer, time) for Brandon to review.
//   node scripts/v3-eval.js --only 3   -> question #3 only (do this first)
//   node scripts/v3-eval.js            -> all 25. Uses Claude subscription time: ask Brandon first.
require("../src/env");
const fs = require("fs");
const path = require("path");
const { runEval, renderReport } = require("../src/v3Eval");
const { runV3 } = require("../src/v3Worker");
const { buildV3Prompt, V3_DIR } = require("../src/v3Prompt");
const { runMioVaRaw } = require("../src/mioVaRunner");

async function main() {
  const root = path.join(__dirname, "..");
  const questions = JSON.parse(fs.readFileSync(path.join(root, "v3desk", "eval", "questions.json"), "utf8"));
  const i = process.argv.indexOf("--only");
  const only = i >= 0 ? Number(process.argv[i + 1]) : null;
  const results = await runEval({
    questions, only, runV3, buildPrompt: buildV3Prompt, run: runMioVaRaw, knowledgeDir: V3_DIR,
    log: (m) => console.log(m),
  });
  const dir = path.join(root, "data", "v3-eval");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}.md`);
  fs.writeFileSync(file, renderReport(results, Date.now()));
  console.log(`Report: ${file}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
