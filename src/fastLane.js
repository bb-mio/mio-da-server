// fastLane — a quick answer to a simple account question (Brandon, 2026-10-16: "simple
// lookups ('Is this user on the Scale Plan?') or yes/no questions take minutes, while manual
// lookups can take under 10 seconds").
//
// When Jev says the account record alone answers the request and the server already has
// that record (src/prefetch.js), a small model answers from it with no tools, no thinking and
// no Codex review: seconds, not minutes. If the record doesn't answer it after all, the model
// says NEED_FULL_RUN and the normal run carries on, having lost only those seconds. A
// follow-up in the thread ("dig deeper") always gets the full run.
const fs = require("fs");

const NEED = "NEED_FULL_RUN";
const MARK = "Quick answer from the account lookup";
// No CLAUDE.md above this folder and no git repo, so the model loads nothing but the prompt.
const CWD = process.env.FAST_LANE_DIR || "/tmp/mioda-fastlane";

function eligible(pre, text = "") {
  if (process.env.FAST_LANE === "0" || !pre || !pre.fastLane || !pre.accountText) return false;
  return !String(text).includes(MARK); // already answered quickly in this thread: go deep
}

// Pure: the facts that answer most quick questions, computed from the lookup itself so the
// model doesn't have to dig them out of the record. A model reading the raw record once took a
// hub's member prices for the customer's own plan (2026-10-16).
const day = (sec) => new Date(Number(sec) * 1000).toISOString().slice(0, 10);
function facts(a) {
  if (!a) return "";
  const L = [];
  const b = a.billing || {};
  if (b.kind === "one") {
    const s = b.subscription;
    if (!s) L.push(`- Their membership.io plan: none. Chargebee customer ${b.customer.id} has no subscription.`);
    else {
      const addons = (s.addons || []).map((x) => x.name).join(", ");
      L.push(`- Their membership.io plan (Chargebee subscription ${s.id}): ${s.plan ? `${s.plan.name} ($${s.plan.amount})` : "no plan item"}${addons ? ` + add-ons: ${addons}` : ""} · status ${s.status}${s.nextBillingAt ? ` · next billing ${day(s.nextBillingAt)}` : ""}${s.count > 1 ? ` · ${s.count} subscriptions on file, latest shown` : ""}`);
    }
  } else if (b.kind === "many") L.push(`- Their membership.io plan: ${b.customers.length} Chargebee customers share this email (${b.customers.map((c) => c.id).join(", ")}); the record doesn't say which is current.`);
  else if (b.kind === "notfound") L.push("- Their membership.io plan: no Chargebee customer with this email, so no membership.io subscription under it.");
  else L.push(`- Their membership.io plan: unknown (Chargebee unavailable: ${b.error || "?"}).`);
  const owned = (a.teamHubs || []).map((t) => `team ${t.team.id} "${t.team.f.name || "?"}" with ${Array.isArray(t.hubs) && t.hubs.length ? `hubs ${t.hubs.map((h) => `"${h.f.title || h.id}"`).join(", ")}` : "no hubs"}`);
  L.push(`- Owns (Nova owner account): ${owned.length ? owned.join("; ") : "nothing: no owner account with this email"}`);
  const member = (a.memberships || []).flatMap((m) => (Array.isArray(m.hubs) ? m.hubs.map((h) => `"${h.f.title || h.id}"${h.f.team && h.f.team.label ? ` (team ${h.f.team.label})` : ""}`) : []));
  L.push(`- Member of (audience records): ${member.length ? member.join(", ") : "no hubs"}`);
  return L.join("\n");
}

function buildPrompt(text, pre) {
  return [
    "You answer one quick question for a membership.io support agent, using ONLY the account record below. It was looked up live from our admin database (Nova) and our billing system (Chargebee) seconds ago. You have no tools.",
    "",
    "Read the KEY FACTS first: they are computed from the record and are correct.",
    "- \"Their plan\" always means their membership.io subscription: the Chargebee line in KEY FACTS. Chargebee is our billing system; its site is called searchie because Searchie is membership.io's old name, not a different product.",
    "- \"prices:\" under a hub in the record are what THEY charge THEIR members on that hub. Never call those their plan.",
    "",
    "Rules:",
    "- Start with a short direct answer in bold, using double asterisks (the reply is shown as Markdown), e.g. **Yes, Scale (monthly, $219).** Then at most 3 short lines with the supporting values: plan, status, next billing date, hub names, team. No other bold.",
    "- Chargebee plan ids: scale-… = Scale, grow-… = Grow, start-… = Start, basic-/pro-/business-… = legacy plans, summit-… = Summit, creator-… = Creator (free). -USD-Monthly / -Yearly is the billing period. Add-ons are listed after the plan.",
    "- Owner accounts (Nova users, teams, their hubs) and member records (audience, the hubs they belong to) are different things: say which one answers the question.",
    "- If the record shows several customers or accounts for that email, say so and list them.",
    `- Use only what the record shows. If it doesn't answer the question (it needs something else: a reason, history, a check, a change, or how the product works), reply with exactly ${NEED} and nothing else.`,
    "- No preamble, no offers, no sign-off, no links unless they are in the record.",
    "",
    "Request:",
    String(text || "").slice(0, 2500),
    "",
    "KEY FACTS:",
    facts(pre.account),
    "",
    "Full account record:",
    pre.accountText,
  ].join("\n");
}

// run: mioVaRunner's runMioVaRaw (same auth, egress guard and shims as every DA run).
async function answer(text, pre, { run, model, log = () => {} } = {}) {
  const started = Date.now();
  try {
    fs.mkdirSync(CWD, { recursive: true });
    const out = String(await run(buildPrompt(text, pre), {
      model, thinkTokens: 0, timeoutMs: 45000, stallMs: 30000, noFallback: true, zapier: "off", cwd: CWD,
      extraArgs: ["--tools", '""', "--strict-mcp-config"],
    }) || "").trim();
    const secs = ((Date.now() - started + (pre.ms || 0)) / 1000).toFixed(0);
    if (!out || out.includes(NEED)) { log(`fast lane: the record didn't answer it (${secs}s), running the full investigation`); return null; }
    log(`fast lane: answered in ${secs}s`);
    return { text: `${out}\n\n_⚡ ${MARK} (Nova + Chargebee) in ${secs}s. For anything more, @mention me with "dig deeper" for a full investigation._`, ms: Date.now() - started };
  } catch (e) { log(`fast lane failed (${e.message}), running the full investigation`); return null; }
}

module.exports = { eligible, buildPrompt, answer, facts, NEED, MARK };
