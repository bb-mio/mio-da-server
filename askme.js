require("./src/env");
const { runMioVaAsk } = require("./src/mioVaRunner");
const q = `Rick posted in Slack: "New trial subscriptions for last week - 554. Gave Claude the underlying data csv, about 25% legit / real leads. This week: of 441 actual trials, about 56 are likely legitimate (12.7%, call it 13%). Practical range 10-20% legit, so plan as though 80-90% is junk or abuse. How can we mitigate this?"

Check whether those numbers hold up against our actual data, then answer.`;
runMioVaAsk(q, { mode: "answer", onProgress: (m) => console.error("  · " + m) })
  .then((r) => { console.log("\n===== DA ANSWER =====\n" + r); process.exit(0); })
  .catch((e) => { console.error("FAILED: " + e.message); process.exit(1); });
