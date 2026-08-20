// Tiny worker: read a thread's text on stdin, print a ONE-line problem summary
// for the Support-Spy handoff. Spawned by the va_spy handler so claude never runs
// in the server's event loop.
//
// CRITICAL: mioVaRunner logs its spawn/stall lines via console.log → stdout. This
// worker's stdout IS the summary (the caller captures it), so any log line would
// corrupt the summary. Redirect all console logging to STDERR (→ server.log) so
// stdout carries ONLY the phrase.
console.log = (...a) => process.stderr.write(a.map(String).join(" ") + "\n");
console.error = (...a) => process.stderr.write(a.map(String).join(" ") + "\n");

require("./env");
const { runMioVaAsk } = require("./mioVaRunner");
let ctx = "";
process.stdin.on("data", (d) => (ctx += d));
process.stdin.on("end", async () => {
  let out = "";
  try {
    const s = await runMioVaAsk(ctx, { mode: "spy" });
    out = String(s || "")
      .replace(/^\S*T\d[\d:.Z+-]*\s*\[mioda\][^\n]*\n?/gm, "") // belt-and-suspenders: strip any leaked log line
      .replace(/\s+/g, " ").replace(/^["']|["'.\s]+$/g, "").trim().slice(0, 200);
  } catch { out = ""; }
  process.stdout.write(out);
  process.exit(0);
});
