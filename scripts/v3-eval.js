// scripts/v3-eval.js
// Run the V3 answer test set through the real worker logic, without Slack. Writes
// data/v3-eval/<timestamp>.md (question, expected points, answer, time) for Brandon to review.
//   node scripts/v3-eval.js --only 3   -> question #3 only (do this first)
//   node scripts/v3-eval.js            -> all 25. Uses Claude subscription time: ask Brandon first.
//   --set navigation  -> v3desk/eval/navigation.json (admin "where is X / how do I" questions from real
//                        tickets); --parallel 4 runs four at once. A .json of the results sits next to the .md.
require("../src/env");
const fs = require("fs");
const path = require("path");
const { runEval, renderReport } = require("../src/v3Eval");
const { runV3 } = require("../src/v3Worker");
const { buildV3Prompt, V3_DIR } = require("../src/v3Prompt");
const { runMioVaRaw } = require("../src/mioVaRunner");

async function main() {
  const root = path.join(__dirname, "..");
  const arg = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
  const set = arg("--set") || "questions";
  if (!/^[a-z0-9-]+$/.test(set)) throw new Error("--set takes a file name in v3desk/eval, without .json");
  const questions = JSON.parse(fs.readFileSync(path.join(root, "v3desk", "eval", `${set}.json`), "utf8"));
  const only = arg("--only") !== null ? Number(arg("--only")) : null;
  const concurrency = Math.max(1, Math.min(6, Number(arg("--parallel") || 1)));
  const results = await runEval({
    questions, only, runV3, buildPrompt: buildV3Prompt, run: runMioVaRaw, knowledgeDir: V3_DIR,
    log: (m) => console.log(m), concurrency,
  });
  const dir = path.join(root, "data", "v3-eval");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${set}-${Date.now()}.md`);
  fs.writeFileSync(file, renderReport(results, Date.now()));
  fs.writeFileSync(file.replace(/\.md$/, ".json"), JSON.stringify(results, null, 1));
  console.log(`Report: ${file}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
