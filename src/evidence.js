// Evidence log — a bounded, secret-redacted transcript of what a DA run actually
// looked at (tool calls + result excerpts), captured from the claude stream.
//
// The reviewer gets this alongside the answer so it can check claims against the
// evidence, not just judge the conclusion. That is the blind spot in agentUniverse's
// PEER pattern: its reviewer only ever sees the final text, so it can say "sounds
// plausible" but never "the evidence doesn't show that".
const { redactSecrets } = require("./secrets");

function describeInput(input) {
  const i = input || {};
  if (i.command) return String(i.command);
  if (i.file_path) return String(i.file_path);
  if (i.pattern) return `${i.pattern}${i.path ? " in " + i.path : ""}`;
  if (i.url) return String(i.url);
  if (i.query) return String(i.query);
  try { return JSON.stringify(i); } catch { return ""; }
}

// A tool_result's content is either a string or an array of {type:"text", text} blocks.
function resultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join("\n");
  return "";
}

function createEvidenceLog({ maxBytes = 24000, maxResultChars = 1500, maxCallChars = 400 } = {}) {
  const order = [];        // tool_use ids, in call order
  const calls = new Map(); // id -> { name, input, result, isError }

  const ensure = (id, name, input) => {
    if (!calls.has(id)) { calls.set(id, { name: name || "tool", input: input || {}, result: null, isError: false }); order.push(id); }
    return calls.get(id);
  };

  return {
    // ev: { kind: "call", id, name, input } | { kind: "result", id, content, isError }
    onEvidence(ev) {
      if (!ev || !ev.id) return;
      if (ev.kind === "call") ensure(ev.id, ev.name, ev.input);
      else if (ev.kind === "result") {
        const c = ensure(ev.id);
        c.result = resultText(ev.content);
        c.isError = !!ev.isError;
      }
    },
    count() { return order.length; },
    render() {
      const parts = [];
      let bytes = 0, omitted = 0;
      order.forEach((id, n) => {
        const c = calls.get(id);
        const call = redactSecrets(describeInput(c.input)).slice(0, maxCallChars);
        let res = c.result == null ? "(no result captured)" : redactSecrets(c.result).trim();
        if (res.length > maxResultChars) res = res.slice(0, maxResultChars) + ` ...[+${res.length - maxResultChars} chars]`;
        const block = `[${n + 1}] ${c.name}: ${call}\n${c.isError ? "(ERROR) " : ""}${res}`;
        if (bytes + block.length > maxBytes) { omitted++; return; }
        parts.push(block);
        bytes += block.length;
      });
      if (omitted) parts.push(`(${omitted} more tool call(s) omitted for length)`);
      return parts.join("\n\n");
    },
    // Every call in order, redacted, for a timed-out run's write-up (timeoutPartial.js).
    // render() keeps the EARLIEST calls within its budget; a cut-off run needs the latest.
    entries() {
      return order.map((id, n) => {
        const c = calls.get(id);
        const i = c.input || {};
        return {
          n: n + 1,
          name: c.name,
          description: i.description ? redactSecrets(String(i.description)) : "",
          call: redactSecrets(describeInput(i)).slice(0, maxCallChars),
          result: c.result == null ? null : redactSecrets(c.result).trim(),
          isError: c.isError,
        };
      });
    },
  };
}

module.exports = { createEvidenceLog, describeInput, resultText };
