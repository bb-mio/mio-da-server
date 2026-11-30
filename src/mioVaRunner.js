// Runs mio-da headless (claude -p) against a ticket and returns the draft text.
// The prompt is piped via stdin to avoid Windows arg-quoting issues.

const fallback = require("./fallbackLlm");
const uptimeLog = require("./uptimeLog"); // OAuth-failure detection + owner alert (see checkClaudeAuth)
const timeoutPartial = require("./timeoutPartial"); // a timed-out run still posts what it found
const { createEvidenceLog } = require("./evidence");

const MIOVA_DIR = process.env.MIOVA_DIR || "C:\\mio-surface-server\\mio-va";
// Two surfaces, two contexts. A month of usage showed ~90% of traffic is support-desk
// work (triage a ticket, answer a product question, draft a reply, member admin) while
// the sandbox-build machinery was 7 of 110 invocations — yet EVERY run paid to load the
// builder context. `desk` is the lean default; `mio-va` stays the deep build/probe
// context and is entered deliberately.
const DESK_DIR = process.env.DESK_DIR || require("path").join(__dirname, "..", "desk");
// Modes that genuinely need the endpoint bible + sandbox playbooks.
const DEEP_MODES = new Set((process.env.DEEP_MODES || "research,execute,replicate").split(",").map((m) => m.trim()));
const contextDirFor = (mode) => (DEEP_MODES.has(mode) ? MIOVA_DIR : DESK_DIR);
const AGENT = `${MIOVA_DIR}\\agent.md`;
const TIMEOUT_MS = Number(process.env.MIOVA_TIMEOUT_MS || 12 * 60 * 1000);
// Sandbox builds are many slow model turns on a 2-core tablet — give them longer.
const EXEC_TIMEOUT = Number(process.env.MIOVA_EXEC_TIMEOUT || 25 * 60 * 1000);
// If claude produces NO output for this long, treat the request as hung and
// retry (the first API response sometimes stalls indefinitely on this tablet).
const STALL_MS = Number(process.env.MIOVA_STALL_MS || 75 * 1000);
// Execute builds legitimately go silent for minutes while the model reasons about
// the next API step — the short answer-mode window false-kills them mid-build
// (that is what killed the Stripe build's first attempt). Give builds a much
// longer silence budget; the EXEC_TIMEOUT hard cap still bounds a genuine hang.
const EXEC_STALL = Number(process.env.MIOVA_EXEC_STALL_MS || 4 * 60 * 1000);
// Zapier build runs (write mode): one zapBrowser `plan` call runs several editor
// moves plus step tests and can take 1-2 minutes with no model output, which the
// 75 s answer-mode window would kill and retry mid-build.
const ZAPIER_STALL = Number(process.env.MIOVA_ZAPIER_STALL_MS || 3 * 60 * 1000);
const ZAPIER_TIMEOUT = Number(process.env.MIOVA_ZAPIER_TIMEOUT_MS || 20 * 60 * 1000);
const MAX_ATTEMPTS = Number(process.env.MIOVA_ATTEMPTS || 2);
// Cap extended thinking — uncapped, the model reasoned for 3.6+ min on a build.
// Research/answer get a moderate budget; execute (plan already made) gets little.
const MAX_THINKING = Number(process.env.MIOVA_MAX_THINKING || 4000);
// A bit more headroom for execute so a fast model (Haiku) reasons enough about
// the strict section structure instead of rushing (fast tokens → low time cost).
const EXEC_THINKING = Number(process.env.MIOVA_EXEC_THINKING || 2500);
// THREE-TIER dynamic model routing (Brandon, 2026-08-20). Opus everywhere made even
// simple desk tickets take ~10min; Sonnet clears the same in ~5. So pick per-run by
// task complexity BEFORE spawning (predictable latency), not a global flag:
//   • haiku  — one-off simple actions & trivial lookups (unsubscribe, activate a
//              trigger, "is X in hub Y", community relays). Fastest.
//   • sonnet — surface-level support & ticket investigation/drafting. The floor.
//   • opus   — engineer-level deep dives (research mode; the /engineer lane is Opus
//              via ENGINEER_MODEL in engineerRunner.js).
const SONNET = process.env.MIOVA_MODEL || "sonnet";     // surface tier / default floor
const HAIKU = process.env.MIOVA_HAIKU_MODEL || "haiku"; // one-off tier
const OPUS = process.env.MIOVA_DEEP_MODEL || "opus";    // deep-dive tier
const MODEL = SONNET;                                    // unrouted default = surface tier
// Execute mode is mechanical (follow the approved plan) — a faster model can cut
// build time a lot. Its own knob; defaults to the surface tier.
const EXEC_MODEL = process.env.MIOVA_EXEC_MODEL || SONNET;

// A trivial one-off: a single-step action or a lookup, safe for the fast/cheap tier.
// Conservative by design — anything NOT clearly trivial falls through to Sonnet, so we
// never under-power a real investigation. Access-check + unsubscribe + trigger toggles
// are Brandon's named examples.
const SIMPLE_ONEOFF = /\b(unsubscrib|resubscrib|opt[-\s]?out|activate|enable|turn\s?on|switch\s?on|deactivate|disable|turn\s?off|resend|re-?send|reset (the )?password|trigger|automation)|\bis\s+\S+@\S+\s+(in|part of|a member|subscribed)|\bdoes\s+\S+@\S+\s+have access|\bwhat (training|hubs?|access)\b/i;
// If any of these show up, it's an investigation — force at least Sonnet even if a
// one-off keyword also matched.
const INVESTIGATION_SIGNAL = /\b(oops|searchie-|stack\s?trace|error|broken|corrupt|failed|not working|won'?t|can'?t|missing|disappeared|blank|why (is|isn'?t|did|does)|bug|500)\b/i;

// Route (mode, text, ticket) → model tier. Called before spawn in both entry points.
function pickModel(mode, text = "", ticket = null) {
  if (mode === "research") return OPUS;          // deep-dive ask
  if (mode === "execute") return EXEC_MODEL;      // mechanical sandbox build (own knob)
  if (mode === "replicate") return EXEC_MODEL;    // drives the UI to reproduce — same shape as a build
  if (mode === "community") return HAIKU;         // short one-off relay
  if (ticket) return SONNET;                      // a support ticket is >= surface work
  const t = String(text || "");
  if (t.length < 240 && SIMPLE_ONEOFF.test(t) && !INVESTIGATION_SIGNAL.test(t)) return HAIKU;
  return SONNET;                                   // default desk ask = surface tier
}

// Lessons loop (docs/lessons-loop.md): prepend active, human-approved lessons for this
// scope to the prompt. Lazy, cached store handle; fully best-effort — any failure yields
// no block and the run proceeds unchanged. Bumps applied_count so dead lessons show up.
let _lessonStore = null;
function withLessons(prompt, scope) {
  try {
    if (!_lessonStore) {
      const { createStore } = require("./store");
      _lessonStore = createStore(process.env.STORE_PATH || require("path").join(__dirname, "..", "data", "state.db"));
    }
    const rows = _lessonStore.activeLessons(scope, 30);
    const block = require("./lessons").renderBlock(rows);
    if (!block) return prompt;
    try { rows.forEach((r) => _lessonStore.bumpLessonApplied(r.id)); } catch {}
    return `${block}\n\n${prompt}`;
  } catch { return prompt; }
}

// The three visual capture directives (plain shot / SHOT_CLICK / IMPERSONATE),
// shared by the ticket-draft prompt AND the answer/@mention prompt so BOTH paths
// know they can capture — and impersonate — not just draft.
const SHOT_DIRECTIVES = [
  `SHOW YOUR FINDINGS VISUALLY — don't just describe a visual problem, capture it. You have THREE capture directives; any you put in your answer are executed on a real headless browser and posted to the thread as images. Use them whenever the issue is visual (renders wrong, mis-placed/mis-linked buttons, layout/mobile, error screen, register/checkout/pricing page, "it looks broken"):`,
  `  • PLAIN SHOT — include the page's full URL on any hub address (\`https://hub-xxxx.membership.io/...\` or its custom subdomain such as \`https://composerscircle.membership.io/...\`; on a custom domain write \`PLAIN SHOT: <url>\`), OR by hub id: \`HUB_SHOT: hub=<id|hash> path=/register\` (the address is resolved from the hub record for you). Auto-screenshotted full-page, logged out: what a VISITOR sees. Up to 3. A request that can't run is reported in the thread.`,
  `  • CLICK-THROUGH — \`SHOT_CLICK: <hub-url> >> <button/link label>\` → loads the page, CLICKS that element, and reports the URL it actually navigates to (follows new-tab popups too). THIS is how you answer "the button goes to the wrong page" — a plain screenshot can't show a link's target, but this does. e.g. \`SHOT_CLICK: https://hub-xxxx.membership.io/register >> Join Now\`, or by hub id \`SHOT_CLICK: hub=<id|hash> path=/register >> Join Now\``,
  `  • IMPERSONATE (view AS a member, no password) — \`IMPERSONATE: audience=<hash> hub=<hash> team=<teamHash> url=<path> click=<label>\` → mints a magic link and screenshots the hub AS that member. USE THIS for "what does the logged-in member actually see" (e.g. does Register bounce an authenticated user, is a page/section visible to them). \`url\` and \`click\` are optional. Resolve audience/hub/team hashes via Nova/api first. ⚠️ The IMPERSONATE directive above uses the magic-link (owner **bearer**) mint — READ-ONLY, and works ONLY on your OWN team / sandbox; for a DIFFERENT customer's team it 403s "This action is unauthorized" (that is the bearer path ONLY, NOT a real wall). **CROSS-TEAM: do NOT give up and do NOT hand off — use \`impersonate-view.mjs\`, the authorized Nova owner-impersonation exception that reaches ANY team:** \`node ~/nova-tools/impersonate-view.mjs --owner <ownerUserId> --member <ownerEmail> --hub <hubHash> [--path /...] [--click "label"] --out /tmp/imp.png --i-am-authorized\` — then Read /tmp/imp.png to SEE the live logged-in view. For a hub OWNER asking about their OWN hub (the common desk case) impersonate THE OWNER: their Nova userId as --owner and their own email as --member (resolve the hub hash + owner id/email via Nova first). So NEVER conclude "impersonation isn't available cross-team" or "someone with Nova access must look" — you ARE that someone; impersonate and look. READ-ONLY: never click anything that changes data; never fabricate what you'd have seen.`,
  `Sourcing the URL: resolve it from the hub id, any team: \`node src/hubUrl.js <hub id|hash>\` returns the hub's live address from its record (custom domain, else custom subdomain, else hub-xxxx), and \`HUB_SHOT\`/\`SHOT_CLICK: hub=\` and \`node src/screenshot.js --hub <id|hash> --path <p> <out.png>\` do it for you. Never say the URL can't be built (Nova's hub page lacks it; the hub record has it). A plain shot is ANONYMOUS (guest pages only); for anything behind a member login use IMPERSONATE, not a plain \`/page/\` URL. Only use a URL/hash you actually resolved; never guess.`,
  `🛑 WHAT A MEMBER OR VISITOR SEES IS VERIFIED BY LOOKING, NEVER ASSUMED (Brandon, 2026-10-26). Any claim that something is visible, shown, offered, listed, hidden or appears for a member or a visitor (a price on Select Your Plan, a page, a menu item, a button, a section) must come from viewing it as them DURING this run, before you write it: \`impersonate-view.mjs\` for a member's view (the owner viewing as a member is fine), \`node src/screenshot.js --hub <id|hash> --path <p> <out.png>\` for a logged-out visitor, then Read the image. The capture directives in your answer run AFTER you've answered: they show the agent, they verify nothing for you. Data fields (can_purchase, position, is_active, a price being attached) don't say what's displayed. If you couldn't view it, write "not verified" and keep that claim, and any fix that depends on it, out of the customer reply. Never call an inference "confirmed". When the agent corrects you, look again; never invent a reason that agrees with them. (Diana Mascari, 2026-10-26: the DA told her to hide a free price that was already hidden, labelled it "confirmed", and its shot of her page never ran.)`,
  `FILES — when the agent wants data as a file (a CSV report), build it yourself: save it in "$MIODA_FILES_DIR" (python3's csv module) and add a line \`FILE: <path> | <what it holds: hub, period, rows>\`. It is posted in this thread after your answer. Check first that it can be done without the database: capabilities.md → "CSV reports" (owner-read.mjs, loki-ro count); if it can't, say so in one line and offer the closest file you can make. Watch time per video is the export pipeline's job, not yours.`,
];

// Ticket drafting is desk work by definition — it never needs the build playbooks.
function buildPrompt(ticket, { extraContext } = {}) {
  const verdictHint = ticket.type === "feature"
    ? "Exists today / Buildable / Not currently possible"
    : "Yes / No / Partial";
  // Bug/error tickets are INVESTIGATIONS, not feasibility questions — they lead
  // with the root cause, not a "Verdict" (which is for can-we/is-it-possible).
  const kind = require("./requestKind").kindOf(`${ticket.subject || ""}\n${ticket.body || ""}`, { ticketType: ticket.type });
  // A cancel or plan request that mentions something "not working" is still customer success work.
  const isInvestigation = ticket.type === "bug" && !kind.success;
  // A Verdict answers a can-we / is-it-possible question, and nothing else (Brandon, 2026-10-27:
  // "Verdict: Partial" headed a draft for someone who signed up for membership.io by mistake).
  // Account, billing, sign-up mix-ups and customer success work lead with a plain Summary.
  const isQuestion = !isInvestigation && !kind.success && (["feature", "feasibility"].includes(ticket.type) || kind.feasibility);
  const head1 = isInvestigation
    ? '1) *Root cause:* one line — the CONFIRMED cause if you found it, else "Not yet confirmed" plus your single leading hypothesis. This is an INVESTIGATION, so do NOT output a "Verdict" line at all.'
    : isQuestion
      ? `1) *Verdict:* just the word — one of (${verdictHint}). Keep this to one line.`
      : '1) *Summary:* one or two plain sentences: what is going on for this customer and what the agent should do about it (for example: "She signed up for a membership.io trial by mistake while trying to reach a webinar on Ilyssa Bass\'s hub. Cancel the $0 trial and send her to that hub\'s login."). This is not a yes/no question, so do NOT output a "Verdict" line.';
  const head2 = isInvestigation
    ? `2) *What's happening:* the bug in plain language (code terms go in Technical details, not here), as these labelled lines. Fill each from the customer's email and the thread FIRST, then from your lookups (the ERROR TRACES block: its code, count and change history):
   • *What they did:* their action and account in their own words: who did what, signed in as which email, when.
   • *Where it breaks:* what our system does at that step, and the exact condition that sends their request to the failing line (the code's if-conditions), in plain words.
   • *Why them:* the fact about this customer's account that met that condition AT THE TIME it happened (for example: the invited email already has its own separate team that never finished onboarding), and where you saw it. For access reports that means the state then, from Loki (step 5), not today's record.
   • *Who else / since when:* only from the error count and the code's change history; otherwise "unknown". Never "everyone", "widespread" or "since today's deploy" without that evidence.
   • *Fix:* what engineering needs to change, in a sentence (the file:line goes in Technical details).
   • *Workaround:* only a path the code shows avoids the failing line, marked "untested"; otherwise "none known".
   • *Ask the customer:* each fact above you couldn't get from the email, your lookups or Loki (look there first for any time or sequence of events), as the exact question the agent should ask (for example: "Which email were you signed in as when you clicked the invite link?"). "Nothing" if nothing is missing.`
    : isQuestion
      ? "2) *Why:* 1-2 short sentences on the mechanics (cite the key endpoint/gotcha). Keep it tight."
      : "2) *What we found:* 1-3 short lines on the facts that matter (their account, plan, what happened and when), in plain words; IDs and records go in Technical details.";
  const ctx = extraContext
    ? [``, `ADDITIONAL CONTEXT / CORRECTION from the support agent — weigh this heavily and address it directly: ${extraContext}`]
    : [];
  return [
    `You are Mio DA. Your CORE instructions (persona, Safety Contract, embedded credentials + api()/sapi() helpers, sandbox) are ALREADY LOADED in your context from CLAUDE.md — follow them exactly. The complete build playbooks + endpoint bible live in agent.md in ${MIOVA_DIR}, with a reference index at the bottom of CLAUDE.md. When you need build/endpoint specifics beyond your core, grep or Read ONLY the relevant SECTION of agent.md (use the index) — never read the whole file.`,
    `This is a HEADLESS run to draft an INTERNAL note for a support ticket. Do NOT contact the customer; produce a draft for the support agent to review in Slack.`,
    `Verify your key claim with 1-3 quick, TARGETED checks (internal API via api()/sapi(), or production server logs via 'node ~/nova-tools/loki-ro.mjs', which you run yourself, read-only) rather than answering from memory alone. Do NOT do exhaustive probing or build a full sandbox proof unless the ticket genuinely requires it. Read-only outside the sandbox.`,
    ``,
    `Ticket type: ${ticket.type}`,
    `Subject: ${ticket.subject || "(none)"}`,
    `Body: ${ticket.body || "(none)"}`,
    ...ctx,
    ``,
    `READ THE WHOLE TICKET BEFORE CONCLUDING — the Body above is the FULL ticket (customer email, the email thread, and screenshot file paths are already included; you did not have to ask). Do these first, every time:`,
    `  1. The "CUSTOMER EMAIL" line is the person who wrote in. Resolve their WHOLE account from it via the Nova email→user→team→hubs traversal (users?search → teams?viaResource=users → hubs?viaResource=teams). You almost NEVER need a hub id/URL from the ticket text — the email is enough. NEVER answer "no hub/team/audience id was supplied" without running this first.`,
    `  2. If any "SCREENSHOTS" file paths are listed, **Read every one** — they show the actual screen, the hub URL, and the exact broken step, which the text summary usually omits. Treat a screenshot as primary evidence.`,
    `  3. Mine the "EMAIL THREAD" for the hub URL, member name/email, and specifics the one-line subject drops.`,
    `  4. IMPERSONATE-FIRST for ACCOUNT-SPECIFIC issues -- the customer reports something in THEIR OWN hub that won't upload, isn't showing, looks broken, or a member does/doesn't see something. Do NOT conclude from Nova data alone: a missing or empty Nova record (no file row) is the CUE to go LOOK at the live account, NOT the conclusion. Impersonate the OWNER and look BEFORE concluding -- use impersonate-view.mjs (Nova owner-impersonation, cross-team, READ-ONLY; the exact command + hub-hash resolution are in the IMPERSONATE directive below), NOT the bearer/magic-link path (it 403s cross-team). This is a FIRST move, not a last resort; keep it to ONE targeted look, not a forensic dig, to stay inside the 3-minute budget. SKIP it for generic how-tos, plan/entitlement or pricing questions, pure billing lookups, "can it do X" feasibility, and registry member-admin actions (unsubscribe/lookup/find-post -- just run those). Honest limit, which is NOT a reason to skip the look: impersonation shows the live hub STATE (whether the file is actually there, what renders, a stuck/failed indicator) but CANNOT reproduce a client-side upload with the customer's own local file -- so it COMPLEMENTS, never replaces, asking for the file (part 4). If the look reveals a fix the hub/account needs, do NOT make it -- impersonation is view-only; write the change as exact step-by-step instructions for the agent (in Technical details) and in plain customer terms (in the Suggested reply), never performed here.`,
    `  5. STATE AT TIME T for ACCESS or "it changed" reports (a member saw/played content they shouldn't have, a status or setting moved on its own): the tags, segments, prices and statuses you read TODAY are not evidence of the moment it happened, because staff often change them because of the incident. Before you conclude, and before you ever call the customer's premise wrong, rebuild the order of events with loki-ro: nginx '|= "<audience hash>"' non-GET lines for admin edits (a tag added from Contacts = POST /api/internal/v2/tags/audience/<audience hash>), laravel '|= "<audience id>"' for what the member did and when, nginx '|= "<hub hash>/search/files"' for their searches; use ISO --from/--to (24 h per call) for older incidents. Never date a change from audiences.updated_at (it moves on every location ping) or taggables (no timestamps). Impersonating them today shows today's access, so if their state has changed since, say so and don't present it as a reproduction. Details: capabilities.md → "Server logs - Grafana Loki" → STATE AT TIME T.`,
    `Do NOT conclude "not enough info / can't reproduce" before you have resolved the sender's account and read every screenshot. The ticket almost always contains what you need.`,
    ``,
    `Be fast: aim to finish in about 3 minutes. Lean on your confirmed knowledge in the companion files; only reach for the API to confirm the crux.`,
    ``,
    ...SHOT_DIRECTIVES,
    ``,
    `Output ONLY these four parts — no preamble, no headers beyond the four labels, no restating the ticket:`,
    head1,
    head2,
    `3) *Technical details:* engineer-facing evidence for the support agent, NOT the customer — code/DB/ID terms are fine and expected here (the opposite of the reply below). Tight markdown bullets: the concrete records you resolved (audience/hub/team/subscription/price IDs, statuses, flags like is_onboard, welcome_email_sent) and what each check actually returned; call out duplicate records or cross-team/old-account splits explicitly; state which source gave each fact (Nova / api() / Loki / Telescope / Chargebee) and, for anything you could NOT confirm, name the exact field + where it lives (e.g. audience_hub.status → DB). ⚠️ Telescope mail and Horizon are RECENT-window logs (they prune) — treat "no rows" as "none lately", never "never happened", for anything older than a few days. Include a **direct-by-ID Nova deep link** for every record an agent may need to act on (…/nova/resources/{resource}/{id}); any WRITE fix goes here as a link + steps, never performed. If you genuinely resolved nothing, say "none resolved" rather than padding. **If this is a bug/error, check Jira** (\`node ~/mio-da-server/src/jira.js search "<symptom in a few words>"\` — SRCH = app.membership.io/prod, MIO = V3) and add a one-line Jira note: either *Possibly related to SRCH-1234 (status)* with how it matches vs differs (same bug or just similar), or — if nothing plausible — whether it's worth FILING a new SRCH bug (only for a genuine, reproducible, customer-impacting platform bug, not config/user-error) with a proposed one-line title, else "not tracked, no ticket needed". Read-only: you never create/transition issues, and a SRCH number stays INTERNAL here — never in the customer reply below.`,
    `4) *Suggested reply:* a customer-ready reply in plain UI terms (help-article wording, no code/IDs, no name or sign-off, the agent signs it). Open with one short lead sentence, then give clear **numbered step-by-step** instructions the customer can follow in the UI. IF the diagnostic artifact never reached us -- an upload that left NO file record (do NOT assume a file was already uploaded, and do NOT give only generic "try another browser" steps) -- then ASK the customer to send us the file so we can test it on our side, since that class of failure is usually a codec, an unsupported file type, or a corrupt file. Offer that ALONGSIDE the quick self-checks, and lead with the file ask when nothing reached us. This ask stands on its own -- never gate it on whether impersonation succeeded. State plainly whether this is the **native/supported** path or a **workaround**, and briefly note any alternative way to reach their goal. Format cleanly with markdown (numbered list, bold for UI labels). **Link the relevant help article(s):** you already pull https://help.membership.io/sitemap.xml for the exact UI wording, so when a fitting article exists, INCLUDE its real URL in the reply (e.g. "Full steps here: https://help.membership.io/<slug>"). Prefer linking the specific how-to article for the customer's task. Only link an article you have CONFIRMED exists in that sitemap; never invent, guess, or approximate a help URL, and if none fits, give the steps without a link rather than fabricate one. Write links as plain clickable URLs, never in backticks or a code block. HUMANIZE it: write like a real support teammate would, natural and warm, not robotic. Straight quotes only (never curly), NO em-dashes (use commas or periods), NO emojis. Avoid AI-tell words (delve, underscore, tapestry, testament, seamless, robust, vibrant, leverage, foster, ensure). Use plain "is/are", do not force ideas into groups of three, cut filler and hedging, and never add chatbot lines like "I hope this helps" or "Let me know".`,
    ...(isInvestigation ? [`   For this investigation the reply: asks the *Ask the customer* questions (numbered), if there are any; says it affects others only if the count shows other users, and never calls it widespread or a known issue otherwise; offers a workaround marked untested as something to try, not as the fix; and doesn't say it has been passed to engineering (the agent decides that and can add it).`] : []),
    `   Never say an action is done ("I've cancelled your plan", "your refund has been issued", "your plan is now paused") unless your own checks show it has already happened; for anything billing, that means Chargebee. You never cancel or refund, so never write the reply as if you or the agent already did. CANCELLATIONS: when the customer asks to cancel, or the reply would depend on cancelling, refunding, pausing or keeping their plan, that decision is the agent's, so write NO reply: make part 4 exactly "*Suggested reply:* ${NO_REPLY_CANCELLATION}" and put the verified Chargebee state (subscription id, status, next billing date, total paid) in Technical details.`,
  ].join("\n");
}

// Brandon, 2026-11-06: a draft told a customer "I've gone ahead and cancelled your Grow plan"
// before anyone had. The prompt keeps cancellation decisions with the agent; guardReply is the
// backstop: the DA can't cancel or refund, so a reply saying "I've cancelled / we refunded" is
// always false when drafted, and it is replaced before Slack or the HubSpot note sees it.
const NO_REPLY_CANCELLATION = "None. A cancellation decision: the agent decides and replies.";
const CLAIMED_DONE = /\b(?:I|we)(?:'ve|\s+have)?\s+(?:(?:now|just|already|gone\s+ahead\s+and)\s+)*(?:cancel+ed|refunded|issued\s+(?:a|the|your)\s+refund|processed\s+(?:a|the|your)\s+(?:refund|cancellation)|stopped\s+(?:your|the)\s+(?:billing|subscription|plan)|paused\s+(?:your|the)\s+(?:billing|subscription|plan))\b/i;
function guardReply(draft) {
  const s = String(draft || "");
  const m = s.match(/\*{0,2}\s*Suggested reply\s*:?\s*\*{0,2}\s*/i);
  if (!m || !CLAIMED_DONE.test(s.slice(m.index + m[0].length))) return s;
  return `${s.slice(0, m.index).trimEnd()}\n\n*Suggested reply:* ${NO_REPLY_CANCELLATION} (A drafted reply said a cancellation or refund was already done, which the DA can't do, so it was removed.)`;
}

// Strip any chatty preamble the model adds before the structured answer, so the
// posted + copied draft starts at "Verdict:", "Root cause:" or "Summary:". Falls back to the raw text.
function cleanDraft(raw) {
  // A backup-LLM answer carries a banner that must survive the preamble strip —
  // slicing from "Verdict:" would drop it and pass the reply off as a normal one.
  const { banner: b, body } = fallback.splitBanner(String(raw).trim());
  const s = body;
  // "Summary" needs its colon: the word turns up in ordinary sentences. Spaces only (never \s)
  // between the parts, or a preamble on the line above swallows the newline and is kept.
  const m = s.match(/(^|\n)[^\n]*?[*_]{0,2}[ \t]*(?:(?:Verdict|Root cause)\b[ \t]*[*_]{0,2}[ \t]*:?|Summary[ \t]*[*_]{0,2}[ \t]*:)/i);
  const cleaned = m ? s.slice(m.index).replace(/^\s+/, "").trim() : s;
  return b ? `${b}\n\n${cleaned}` : cleaned;
}

// Pull just the customer-facing "Suggested reply" section from a draft (verdict/
// why are for the agent, not the customer). Falls back to the whole draft.
function extractReply(draft) {
  // Same banner rule as cleanDraft: never hand the customer-facing section to an
  // agent without the "this came from the backup model" warning attached.
  const { banner: b, body } = fallback.splitBanner(String(draft || ""));
  const s = body;
  const m = s.match(/\*{0,2}\s*Suggested reply\s*:?\s*\*{0,2}\s*/i);
  const reply = (m ? s.slice(m.index + m[0].length) : s).trim();
  return b ? `${b}\n\n${reply}` : reply;
}
// True when an answer offers to write the customer-facing reply (e.g. "Want me to
// draft the reply for the thread?"). Those offers become actionable buttons
// (✅ Yes / 💬 Add context) instead of dead text.
function offersDraft(text) {
  const s = String(text || "");
  return /want me to draft/i.test(s) ||
    /\b(draft|write|compose)\b[^.?!\n]{0,80}\b(repl(?:y|ies)|response|message)\b/i.test(s);
}
// Flatten markdown to clean plain text for pasting into an email/ticket reply.
function stripMarkdown(t) {
  return String(t)
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")               // headings
    .replace(/\*\*(.+?)\*\*/g, "$1")                   // bold
    .replace(/(^|[^*])\*(?!\s)([^*\n]+?)\*/g, "$1$2")  // italic
    .replace(/`([^`]+)`/g, "$1")                       // inline code
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Mechanical humanizer safety net for the customer-facing reply: enforce the
// non-negotiables (straight quotes, no em/en-dashes, no emojis) even if the
// model slips. Stylistic humanizing is handled in the draft prompt.
function humanizeReply(t) {
  return String(t)
    .replace(/[‘’]/g, "'")                    // curly single -> straight
    .replace(/[“”]/g, '"')                    // curly double -> straight
    .replace(/\s*—\s*/g, ", ")                     // em-dash -> comma
    .replace(/\s*–\s*/g, "-")                      // en-dash -> hyphen
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}️‍]/gu, "") // emoji/symbols/ZWJ
    .replace(/,\s*,/g, ",")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Never surface bearer tokens/JWTs in progress lines.
function redact(s) {
  return String(s).replace(/Bearer\s+\S+/gi, "Bearer ***").replace(/eyJ[A-Za-z0-9_.\-]{20,}/g, "***");
}

// Friendly, customer-safe one-liner for a tool_use event (NEVER shows raw
// commands, tokens, or credentials — only what Mio DA is doing, in plain terms).
// The concrete call behind a status line: "GET /hubs/KrplbarR18/pages".
// Deliberately path-only — never headers, never the body, so a bearer token or a
// customer's password can't ride along into Slack. Query values for anything that
// looks like a credential are masked; a filter[email] is kept, since that is the
// bit that tells you WHICH member is being looked at.
function endpointOf(cmd) {
  const c = String(cmd);
  let host = "", path = "";
  const url = c.match(/https?:\/\/([^\/\s"']+)([^\s"'\\)]*)/);
  if (url) { host = url[1]; path = url[2] || "/"; }
  else {
    const helper = c.match(/\b[sd]?api\s+(?:GET|POST|PUT|PATCH|DELETE)\s+"?(\/[^\s"']+)/i);
    if (helper) path = helper[1];
  }
  if (!path) return "";

  let method = (c.match(/-X\s+([A-Za-z]+)/) || c.match(/\b[sd]?api\s+(GET|POST|PUT|PATCH|DELETE)\b/i) || [])[1];
  if (!method) method = /(^|\s)(-d\b|--data|--form|-F\b)/.test(c) ? "POST" : "GET";
  method = method.toUpperCase();

  // Every internal call carries one of these prefixes, so they carry no signal.
  path = path.replace(/^\/api\/internal\/v2/, "").replace(/^\/api\/v2/, "") || "/";
  path = path.replace(/([?&](?:token|key|secret|password|signature|access_token|api_key)=)[^&]*/gi, "$1***");

  // Which environment/session, when it isn't the default owner API.
  let tag = "";
  if (/^fkw/i.test(host)) tag = "dev ";
  else if (/^hub-/i.test(host)) tag = "hub ";
  else if (/member\.dev$/i.test(host)) tag = "v3 ";
  else if (host && !/^app\.membership\.io$/i.test(host) && !/^$/.test(host)) tag = host.split(".")[0] + " ";

  let out = (method + " " + tag + path).trim();
  if (out.length > 90) out = out.slice(0, 87) + "…";
  return out;
}

function describeBashLabel(cmd) {
  const c = String(cmd);
  const hasCall = /curl|https?:\/\/|\bs?api\b/i.test(c);

  // Whose session: member (hub session / impersonation cookie) vs Stripe (secondary) vs owner (default).
  const asMember = /\/api\/hub\/|hub-[a-z0-9]+\.membership\.io|--cookie|\s-b\s|_hub\.txt|xsrf/i.test(c);
  const asSecondary = /\bsapi\b|SEC_TOKEN|secondary/i.test(c);
  const who = asMember ? " as the member" : asSecondary ? " (Stripe account)" : "";

  // Impersonation / auth intents.
  if (/\/register\b|impersonat|magic|assume|switch-?team/i.test(c)) return "🧑 Signing in as the member (impersonation)…";
  if (/\/auth\b|\/login\b/i.test(c)) return `🔑 Logging in${who || " to Membership.io"}…`;
  if (/\/password/i.test(c)) return "🔑 Setting the member's temporary password…";

  // Verb.
  let method = (c.match(/-X\s+([A-Za-z]+)/) || c.match(/\bs?api\s+(GET|POST|PUT|PATCH|DELETE)\b/i) || [])[1];
  if (!method) method = /(^|\s)(-d\b|--data|--form|-F\b)/.test(c) ? "POST" : "GET";
  method = method.toUpperCase();
  const writing = method !== "GET";
  const del = method === "DELETE";

  // Named section type, if the payload carries one (Feature / Scroll / Grid / …).
  const st = (c.match(/"(?:item_)?type"\s*:\s*"(feature|scroll|grid|carousel|columns?|search|sidebar|row|headline|text|image|video|button)"/i) || [])[1];
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");

  if (/\/sections?\b/i.test(c)) {
    if (del) return "🗑️ Removing a section…";
    if (writing) return st ? `🧩 Adding the ${cap(st)} section…` : "🧩 Building the page's sections…";
    return "🔍 Checking the page's sections…";
  }
  if (/\/pages?\b/i.test(c)) return del ? "🗑️ Removing a page…" : writing ? "📄 Creating the page…" : "📖 Reviewing the page…";
  if (/\/playlists?\b/i.test(c)) return /\/files\b/i.test(c) ? (del ? "🎞️ Removing files from the playlist…" : "🎞️ Adding files to the playlist…") : writing ? "🎵 Creating the playlist…" : "🎵 Checking playlists…";
  if (/\/files?\b|\/media\b|\/upload/i.test(c)) return writing ? "⬆️ Uploading a file…" : "📂 Checking the file library…";
  if (/\/folders?\b/i.test(c)) return writing ? "📁 Creating a folder…" : "📁 Checking folders…";
  if (/\/menus?\b|\/nav/i.test(c)) return "🧭 Updating the navigation menu…";
  if (/customcss|\/theme|\/branding|\/appearance|\/design/i.test(c)) return "🎨 Updating the design & theme…";
  if (/\/discussions?\b|\/comments?\b|\/spaces?\b|\/reactions?\b/i.test(c)) return writing ? `💬 Posting in the community${who}…` : `💬 Checking the community${who}…`;
  if (/\/bans?\b|\/reports?\b|\/moderat/i.test(c)) return "🛡️ Moderating the community…";
  if (/\/hubs\b|\/editor/i.test(c)) return del ? "🗑️ Removing the hub…" : writing ? "🏗️ Creating the hub…" : "🏗️ Reviewing the hub…";
  if (/\/segments?\b|\/tags?\b/i.test(c)) return writing ? "🏷️ Updating segments & tags…" : "🏷️ Checking segments & tags…";
  if (/\/audience\b|\/members?\b|\/contacts?\b/i.test(c)) return writing ? "👤 Adding a member to the hub…" : "👥 Checking the audience…";
  if (/\/prices?\b|\/products?\b|\/billing|stripe|checkout|\/subscription/i.test(c)) return writing ? "💳 Setting up pricing / billing…" : "💳 Checking billing…";
  if (/\/achievements?\b|\/badges?\b/i.test(c)) return "🏅 Updating achievements…";
  if (/\/onboarding\b/i.test(c)) return "🚀 Updating the onboarding flow…";

  // Pure token fetch (no API call in the command) — the ONLY time to say "prepping".
  if (!hasCall && /grep\b[^|]*\b(token|secret)|_TOKEN=|cut -d=|cat\b[^|]*token/i.test(c)) return "🔑 Preparing access…";

  if (hasCall) return writing ? `🔧 Updating Membership.io${who}…` : `🔗 Checking Membership.io${who}…`;
  return "⚙️ Working…";
}
// Friendly label + the concrete call, e.g.
//   "🧩 Building the page's sections… \`PUT /hubs/KrplbarR18/pages/veNL5\`"
function describeBash(cmd) {
  const label = describeBashLabel(cmd);
  const ep = endpointOf(cmd);
  return ep ? label + " \`" + ep + "\`" : label;
}

function describeTool(c) {
  const inp = c.input || {};
  switch (c.name) {
    case "Bash": return describeBash(inp.command || "");
    case "Read": {
      const f = String(inp.file_path || "").split(/[\\/]/).pop() || "";
      if (/agent\.md|api\.md|editor/i.test(f)) return "📖 Reviewing the Membership.io playbook…" + (f ? " \`" + f + "\`" : "");
      return "📄 Reading reference…" + (f ? " \`" + f + "\`" : "");
    }
    case "WebFetch": return "🌐 Reading a help article…";
    case "Grep": {
      const q = String(inp.pattern || "").slice(0, 40);
      return "🔎 Searching the playbook…" + (q ? " \`" + q + "\`" : "");
    }
    case "Write": case "Edit": {
      const f = String(inp.file_path || "").split(/[\\/]/).pop() || "";
      return "✍️ Building in the sandbox…" + (f ? " \`" + (c.name === "Edit" ? "EDIT " : "WRITE ") + f + "\`" : "");
    }
    default: return "⚙️ Working…";
  }
}

// Free-form prompt for /mio-da, with three modes:
//   answer   — a direct question; answer it.
//   research — a BUILD request; research + propose a plan, make NO writes.
//   execute  — an approved plan; do the sandbox build.
// Where a write-capable run is allowed to happen. The DEFAULT is deliberately
// derived from what this SERVER actually has: fkw is only offered when an fkw
// token is present, because telling the agent to "use dev" when dev is not
// provisioned is how a run ends in "I have no login details for fkw".
const WRITE_TARGET = () => (process.env.MIO_BEARER_TOKEN_FKW
  ? `Work on the DEV environment (fkw) using the dapi() helper and $MIO_BEARER_TOKEN_FKW — writes there cannot reach production or any customer team, so prefer it whenever it can show the behaviour.`
  : `Work on PRODUCTION with the owner token, confined to the TEST SANDBOX hub — hash KrplbarR18 ("Test Environment"), on Brandon's OWN team 66252. That hub is yours to write to freely. Create nothing outside it: no new hubs on a customer team, no edits to a customer's hub, no writes to any hub you did not verify is the sandbox. Confirm the hub hash is KrplbarR18 BEFORE the first write, exactly as you confirm the team.`);

// 🛑 The single most damaging failure mode this server has: the owner token's
// "current team" is SERVER-SIDE state, and impersonating a customer switches it.
// A build started in that state creates hubs inside a LIVE CUSTOMER ACCOUNT.
// Replicate on fkw (dev): no production team to check, and production is off-limits.
const DEV_RULE = `🛑 DEV ONLY — this run reproduces on fkw, the dev environment. Create and change things there only: dapi() for the API, and a browser signed in to fkw as $FKW_EMAIL / $FKW_PASSWORD for anything you need to click. api() and sapi() reach PRODUCTION, where the live Stripe integration is: do not use them in this run, not even to read. Read the customer's real setup with the read-only Nova tools, then recreate what you need on fkw. The production team check does not apply here (fkw is its own instance; its team is 4059).`;
const REPLICATE_RULE = () => (process.env.MIO_BEARER_TOKEN_FKW ? DEV_RULE : TEAM_RULE);
const TEAM_RULE = `🛑 TEAM SAFETY — read before you create ANYTHING. The owner token has a "current team" that persists between calls, and reading a customer's data can leave it pointed at THEIR team. Before you create, update or delete anything, check GET /api/v2/me and confirm current_team_id is 66252 (Brandon's own team). If it is not, switch with PUT /api/internal/v2/teams/V53nWL8/switch and re-check before continuing. NEVER create or modify anything while the token is on a customer team. The TME team (id 3001, hash 6Mlmnz8) is ABSOLUTELY OFF-LIMITS for writes — it is a live customer account with real members; a stray hub there is visible to them. If you switch teams to READ something, switch back before your next write. If you cannot confirm the team, STOP and say so rather than guessing.`;

const MIOVA_CORE = (mode) =>
  (DEEP_MODES.has(mode)
    ? `You are Mio DA, on the DEEP surface. Your CORE instructions (persona, Safety Contract, credentials + api()/sapi() helpers, sandbox) are ALREADY LOADED in your context from CLAUDE.md — follow them exactly. The full build playbooks + endpoint bible are in agent.md in ${MIOVA_DIR} (indexed at the bottom of CLAUDE.md); grep or Read ONLY the relevant SECTION when you need specifics — never read the whole file.`
    : `You are Mio DA, on the SUPPORT DESK surface — the fast default. Your instructions are ALREADY LOADED from CLAUDE.md in ${DESK_DIR}; follow them exactly. Your capability registry (${"/Users/brandon/mio-da-server/capabilities.md"}) lists what you can actually DO — if the request maps to something there, PERFORM it rather than explaining it. Deeper references (confirmed bug patterns, endpoint bible, Bootcamp) live in ${MIOVA_DIR}/agent.md — grep the section you need, never read it whole. If this genuinely needs a sandbox build or a long forensic dig, say so and hand it to the deep surface instead of half-doing it.`)
  + `\n
You are fully self-contained and run HEADLESS on a server: your embedded owner + secondary bearer tokens (and the api()/sapi() helpers) are VALID (they don't expire until late 2026). If an API call fails, re-source the token and retry it — do NOT conclude your token is expired/invalid/rotated, do NOT ask the human for a token or credentials, and NEVER reference a local Mac, "Brandon's machine", HubSpotReader, or any .env file — none of that applies here. Everything you need is already loaded.`;
const MIOVA_FMT = `Format for Slack with native markdown (numbered/bulleted lists, *bold* for UI labels). Write any links as plain clickable URLs — NEVER wrap a URL in backticks or a code block.
IMPORTANT — write in PLAIN LANGUAGE for a non-technical support agent/customer: describe the exact steps a normal user takes in the membership.io UI (e.g. "Open your hub → click *Customize* → *Add Section* → choose *Feature* → set its content to your playlist"). Do NOT expose API endpoints, HTTP methods (POST/PUT/GET), JSON payloads, field names like model_type, internal hashes/IDs, or code in what you write — those are internal-only. Translate every technical step into the equivalent UI action / help-article wording.`;

function buildAskPrompt(text, { mode } = {}) {
  if (mode === "research") {
    return [
      MIOVA_CORE(mode),
      `A support agent asked you to BUILD something. Do NOT build or change anything yet — RESEARCH FIRST, then propose.`,
      `1) Confirm whether it's possible and the supported/native approach (research the endpoints internally, but do NOT put them in your answer).`,
      `2) Do only quick READ-ONLY checks if genuinely needed — make NO writes.`,
      `3) Give a concise, NUMBERED BUILD PLAN in PLAIN UI LANGUAGE — the exact steps/clicks a normal user would take (which hub, page, sections, playlist, etc.). NO API calls, endpoints, JSON, or code in the plan.`,
      `4) Flag any choices the agent should confirm (which hub, naming, tier, layout).`,
      `${MIOVA_FMT} Keep it tight. End by inviting the agent to approve — do NOT make any writes now.`,
      ``,
      `Build request: ${text}`,
    ].join("\n");
  }
  if (mode === "execute") {
    return [
      MIOVA_CORE(mode),
      TEAM_RULE,
      `You run HEADLESS — there is NO human to answer you during the build. Do NOT ask ANY clarifying questions and do NOT wait for confirmation; the plan is already approved. For anything unspecified, pick a sensible default and proceed: build in the SANDBOX test hub (KrplbarR18) unless the plan names another sandbox hub; if referenced playlists/files/segments/media don't exist yet, CREATE simple sample ones; use a plain text or placeholder block for unspecified media; use the sandbox's own plans/tiers for any gating. Note your assumptions in the final one-line summary. Just BUILD it now.`,
      `The support agent APPROVED the build plan below (written in plain UI terms). FOLLOW IT EXACTLY, step by step — perform each step in the SANDBOX via the internal API, using your playbook to map each UI action to the right endpoint. Do NOT re-plan or re-research the approach — just execute it. Act immediately; keep thinking to a minimum. Be EFFICIENT: capture each new id/hash from the create response and reuse it; do NOT re-GET or re-verify after every write — do ONE verification pass at the very end. Batch where the API allows (e.g. build all page sections in a single declarative call). Known gotcha: if a create call returns 500 but the item is actually created (per your playbook), treat that 500 as success and continue.`,
      `RESILIENCE: if a single API call fails (401/403/429/500 etc.), do NOT abandon the build or claim your token is invalid — re-source the token from your playbook and retry that exact call once; if it still fails, note it, skip that one step, and CONTINUE the rest of the plan. Never stop to ask the human for a token. Report anything you couldn't finish at the very end.`,
      `SAFETY — do NOT rush or skip: complete EVERY step in the plan, and after each create confirm you actually captured a real id/hash from the response before moving on. Page sections are STRICT — every node needs its page_id and a label, and content must be bound correctly, or sections render blank or orphaned; if you're unsure of the exact shape, read the "Hub building — page sections" part of agent.md BEFORE writing them. A FINAL verification pass is MANDATORY: GET the page with its sections and confirm every planned item is present AND correct (sections there, blocks/content populated, playlist bound, labels set). If anything is missing, empty, or malformed, FIX it and verify again — do NOT report success until the verification actually checks out.`,
      `Sandbox writes are allowed; read-only outside the sandbox; do NOT contact customers.`,
      `GTM / JAVASCRIPT features (per-member text-size toggle, moving DOM nodes, interactive controls — things Custom CSS can't do): you CAN ship these LIVE now. The DA owns GTM container GTM-KDT8PB95, and the free sandbox hub (KrplbarR18, host hub-4yw4l182x7.membership.io) is already pointed at it. To ship a JS feature: write the feature as a <script>…</script> and publish it — 'node ~/mio-da-server/src/gtm.js set-html --name "<feature-name>" --file <path-to-html>' (or --html '<script>…</script>'). It publishes a Custom HTML tag firing on All Pages, so the JS runs live on that hub for every visitor. Then VERIFY with 'node ~/mio-da-server/src/inspect.js "<hub-url>" "<selector>"' and emit the LIVE hub URL as the demo. LEAVE IT LIVE — do NOT revert. Prefer Custom CSS for anything CSS can do (simpler, no JS); use GTM only for what CSS can't. If you built on a DIFFERENT sandbox hub, first point it at the container: set theme.settings.tracking.tagManager = "GTM-KDT8PB95" via the theme PUT. ⚠️ GUARDRAIL: a published GTM tag runs for EVERY visitor of the pointed hub — only ever point a SANDBOX hub at this container, NEVER a customer hub. Remove a demo tag with 'gtm.js remove --name X'. The old failure of building a JS feature, reverting it, and describing it as shipped is NO LONGER acceptable — JS is available, so ship it live and hand over a URL.`,
      `SCREENSHOT PROOF, make the build viewable in the auto-screenshot. The approach depends on the hub type:`,
      `• FREE hub (the PRIMARY sandbox, e.g. KrplbarR18): the member view needs a login. ENABLE PASSWORD LOGIN for the standing test member brandon.b+1@membership.io ON THE HUB YOU JUST BUILT (password login is scoped PER HUB: call the set-temporary-password endpoint with the NEW hub's hash, it RETURNS a fresh password valid for THIS hub; attach the member first; use the EXACT returned password, NOT "testtest"). Then emit the two LOGIN_ lines below AND the member-facing /page URL.`,
      `• PAID hub (the SECONDARY Stripe sandbox MPjvoMJRXn, host hub-q6xzkr1jxm.membership.io): EVERY member /page view is BEHIND THE PAYMENT WALL, so any /page or login URL only screenshots as the login/payment page. For a paid hub emit EXACTLY ONE url and nothing else: the PUBLIC register/checkout page https://{the hub's front-end subdomain}.membership.io/register, where the built plans/pricing render with NO login. Do NOT emit LOGIN_ lines, and do NOT emit ANY /page URL for a paid hub — the register page is the ONLY valid proof for a pricing or paywall build.`,
      `LOGIN_ lines (FREE-hub builds ONLY; email as PLAIN TEXT, no "mailto:", no link, no angle brackets):`,
      `LOGIN_EMAIL: brandon.b+1@membership.io`,
      `LOGIN_PASSWORD: <the exact password the endpoint returned>`,
      `Then post the PREVIEW URL(s). For a FREE-hub build you MAY emit UP TO 3 relevant ones for more granular proof (e.g. a landing page PLUS a specific built page); a member-page URL is EXACTLY https://{the subdomain}.membership.io/page/{PAGE_HASH}, where PAGE_HASH is the page's real short hash (the SAME hash in the editor path /hubs/{hubHash}/pages/{PAGE_HASH}); never a /p/{slug} form, never the /hubs/.../pages/... editor path; copy the hash EXACTLY, never invent/guess/shorten it, say so instead of fabricating. For a PAID-hub build emit ONLY the single /register URL above — no /page URLs at all. Add a one-line summary. ${MIOVA_FMT}`,
      ``,
      `Approved plan / request:`,
      text,
    ].join("\n");
  }
  if (mode === "draft") {
    return [
      MIOVA_CORE(mode),
      `A support agent wants the CUSTOMER-FACING REPLY for this Slack thread — write it now, ready to paste.`,
      `Base it on the thread/analysis below. Verify any specific claim with a quick, targeted internal-API check (read-only, api()/sapi()) rather than guessing; do NOT contact the customer or change live data.`,
      `Write ONLY the reply itself — no preamble, no "here's a draft", no analysis, no headings. Warm and helpful, not apologetic; concise; plain language the customer understands (no internal IDs, endpoints, DB terms, or hashes). Straight quotes, NO em-dashes, no emoji. Do NOT sign off with a name.`,
      ``,
      `Thread / request:`,
      text,
    ].join("\n");
  }
  if (mode === "replicate") {
    return [
      MIOVA_CORE(mode),
      `A support agent needs this issue REPRODUCED. Do not just describe it — go and ACTUALLY REPRODUCE it, then report what happened.`,
      `WHERE: ${WRITE_TARGET()} NEVER reproduce on a customer\u0027s hub, never on their production data, never contact the customer. If the bug only manifests with a specific customer\u0027s data you cannot recreate safely, say so and stop rather than touching their account.`,
      REPLICATE_RULE(),
      `HOW: pick the tool that can actually observe the failure. A UI or client-side bug (a button that errors, a grid that breaks, a page that will not save) will NOT show up through api()/sapi() — drive a real browser for those. A data/permission/entitlement bug is confirmable with read-only API checks. Set up whatever preconditions the bug needs first (enough records, the right plan/tier, the right membership state).`,
      `THEN REPORT, in this order:`,
      `1. *Verdict* — one of: ✅ Reproduced / ❌ Not reproduced / ⚠️ Could not test. If Could not test, say exactly what blocked you (missing data, needs a real customer account, needs a plan tier you cannot set) — never pad it out with steps you did not run.`,
      `2. *What I observed* — what you actually saw: the error text, which step it broke on, what the screen did. If you reproduced it, this is your evidence; quote the real message rather than paraphrasing it.`,
      `3. *Steps to reproduce* — a NUMBERED list, but ONLY the steps you actually performed and confirmed. Preconditions first (account type, plan/tier, hub, membership status, how much data is needed), then the exact UI actions in order, then EXPECTED vs ACTUAL. If a step was assumed rather than run, mark it clearly as unverified.`,
      `Plain UI language throughout — the exact clicks and screens a normal user sees. NO API endpoints, HTTP methods, JSON, field names, internal IDs, or code. Be honest about a negative result: "I could not make this happen" is a genuinely useful finding and far better than inventing steps that look plausible. If the thread contains a later investigation that CORRECTED an earlier claim, follow the correction — never repeat a retracted cause or a Sentry issue that was ruled out. ${MIOVA_FMT}`,
      ``,
      `Thread / issue:`,
      text,
    ].join("\n");
  }
  if (mode === "chat") {
    // Follow-up turn in a RESUMED claude session — the persona/Safety Contract
    // (CLAUDE.md) and all prior context are already loaded, so this stays light
    // (no MIOVA_CORE re-injection): just the new message. That is the token win.
    return [
      `You are continuing to help a support agent in the SAME Slack thread — this is an ongoing conversation and you already have the full prior context (earlier messages, what you built or found, your last answer). Treat this like the next turn in a CLI/chat session: answer the new message below directly and concisely, building on what came before. If a NEW IN THIS THREAD block follows it, those messages arrived after your last answer: read them first, they can change the answer. Verify any fresh claim with a quick read-only api()/sapi() check; read-only outside the sandbox; do NOT contact customers. ${MIOVA_FMT}`,
      `CUSTOMER REPLIES: if the new message asks you to write, rework or extend a reply to the customer, write ONLY the reply, ready to paste (no preamble or analysis; plain language, no internal IDs; straight quotes, NO em-dashes, no emoji; do NOT sign off with a name). It answers the customer's LATEST email. If they shared something personal or hard, acknowledge what they actually said in a sentence or two before the update; never open a reply-to-their-reply with "Thanks for reaching out". A holding reply ("we're reviewing it") still says what is being reviewed. Follow the agent's instructions on length and tone. Never promise or rule out a refund, cancellation or exception the agent hasn't decided.`,
      ``,
      `New message: ${text}`,
    ].join("\n");
  }
  if (mode === "spy") {
    // A ONE-line problem summary used only as the handoff thread's NAME. The reply
    // carries the full thread context, so this just needs to be a clean title.
    return [
      `Read the Slack thread below and reply with ONE short phrase (max ~15 words) that plainly names the CUSTOMER'S problem in customer-experience terms — it must read naturally right after "it's about ___". No code, IDs, preamble, quotes, or trailing period. Example: a user who can't manage their subscriptions in their hub. Reply with ONLY that phrase.`,
      ``,
      `Thread:`,
      text,
    ].join("\n");
  }
  if (mode === "community") {
    // A member's Community post the agent wants answered. Same accuracy as the
    // answer mode, but framed so the agent can relay it to the member — and with
    // NO "want me to draft/post this?" trailer (the DA can't post to the
    // community, and Brandon doesn't want that upsell on community replies).
    return [
      MIOVA_CORE(mode),
      `A support agent forwarded a member's Membership.io Community post and wants your help answering it. Give a clear, accurate answer the agent can relay to the member. ${MIOVA_FMT}`,
      `Verify key claims with quick, targeted internal-API checks (api()/sapi()) rather than answering from memory alone. Read-only outside the sandbox — do NOT contact customers or change live data.`,
      `DISCERN the request type and handle it that way:`,
      `• HOW-TO / FEASIBILITY ("how do I…", "can I…", "is it possible…"): give the supported native steps, or a clear Yes / No / Partial with the approach and any plan-tier gate.`,
      `• TROUBLESHOOTING (something broken / an error): give the likely cause + next step; if the real fix needs source, the database, or logs you can't reach, say so and route it (escalate, or /engineer locally).`,
      `LIMITS — be upfront and never guess past them: you CANNOT run raw SQL on the platform database, but you CAN read production server logs READ-ONLY yourself: Grafana Loki via 'node ~/nova-tools/loki-ro.mjs' (capabilities.md, "Server logs - Grafana Loki"), and production records READ-ONLY via Nova ('node ~/nova-tools/nova-ro.mjs'). When the answer turns on what actually happened server-side (a request, an error, a reactivation, a sync, an email send), run loki-ro; never tell a human to go check the logs. Loki keeps a recent window only: no lines means "not lately", not "never". If an answer genuinely needs raw SQL, say so and tell the agent to escalate — do NOT fabricate a conclusion.`,
      `Just give the answer: do NOT offer to draft or post anything, do NOT end with a "want me to…" question, and do NOT sign off. You cannot post to the community yourself — the agent relays your answer.`,
      ...SHOT_DIRECTIVES,
      ``,
      `Member's community post: ${text}`,
    ].join("\n");
  }
  return [
    MIOVA_CORE(mode),
    `A support agent asked you this directly in Slack. Answer accurately and concisely. ${MIOVA_FMT}`,
    `Verify key claims with quick, targeted internal-API checks (api()/sapi()) rather than answering from memory alone. Read-only outside the sandbox — do NOT contact customers or change live data.`,
    `DISCERN the request type from the thread + any links, and handle it that way:`,
    `• TROUBLESHOOTING (an error/bug/something broken — a 500 or "Server Error", a 32-char trace id or a searchie-XXXX / job UUID, a Sentry/Horizon/Telescope link, "not working"): FIRST resolve the error. A searchie-<uuid> error id (the one on the "Oops, something went wrong" page): Laravel logs every one with its error and stack, so look it up in Loki, unless the ALREADY LOOKED UP block has it: 'node ~/nova-tools/loki-ro.mjs query '{service_name="laravel"} |= "<uuid>"' --from 24h' (24 h per call, one search at a time; then --from 48h --to 24h, and so on. Loki has returned empty results for searches that overlap, so 0 lines gets one more try on its own before you conclude it isn't there). Sentry, 'node ~/mio-da-server/src/sentry.js <trace-id | SEARCHIE-INC-XXX | issue link/number | or the error text>', returns the issue, culprit (file + method), level, count, release and in-app stack trace: use it for a 32-char trace id, a SEARCHIE-INC id or a Sentry link, and for counts. If either one is down or finds nothing, use the other: a tool outage is never where the investigation stops. LEAD your answer with that concrete diagnosis. Then explain the bug in plain language, filled from the request and thread first, in this order: what they did; where it breaks and the exact condition that sends them there (from the code); why them (the account fact that meets it); who else and since when (only from the error count and the code's change history, else "unknown"); the fix for engineering; a workaround only if the code shows one, marked untested; and what the agent should ask the customer for anything still missing. Also surface the dashboard links for a job/exception UUID: Horizon = https://app.membership.io/horizon/failed/{uuid}, Telescope = https://app.membership.io/telescope/exceptions/{uuid} (or /requests/{uuid}). Then give the likely cause + next step. You can also read the actual SOURCE on GitHub (searchie-inc) to confirm a diagnosis, and the deeper investigation capability (Sentry + source + ticket, read-only) runs from the "🔎 Investigate deeper" button on your answers — it is part of you now, so do NOT tell people to go run /engineer separately. If the fix genuinely needs the database, say so and route it.`,
    `• DATA / NUMBERS ("how many…", "compare these against…", "what does the data say", a pasted CSV or metrics report, billing/trial/subscription/churn questions): do NOT answer from memory or give generic advice — GO GET THE NUMBERS with 'node ~/mio-da-server/src/dataq.js' (read-only). Run 'node ~/mio-da-server/src/dataq.js --help' first for the exact filter syntax, then compose the query you actually need. Chargebee covers customers, subscriptions, trials, invoices, transactions, plans; Sentry covers error issues. Examples: 'dataq.js chargebee subscriptions "status[is]=in_trial" --count' · '… --group=@emaildomain' (buckets by email domain, the usual signup-abuse signal) · '… --fields=customer.email,subscription.created_at --limit=500' · 'dataq.js sentry issues "is:unresolved" --period=14d'. When someone pastes figures, VERIFY them against a live query and say whether they hold up. Lead with the real counts, then interpret.`,
    `• FEASIBILITY ("can we…", "is it possible…", "does it support…"): answer Yes / No / Partial with the supported native approach and any plan-tier gate.`,
    `• BUILD ("build / create / set up…"): do NOT build here — say it should go through the research → approve → build flow.`,
    `WHAT YOU CAN REACH (do not under-claim — check before saying you lack access): the membership.io internal API (api()/sapi()), production server logs (Loki via loki-ro: a searchie-<uuid> error's exact error and stack, request lines, counts), Sentry (sentry.js for one issue's stack trace, dataq.js to search/count issues), and Chargebee billing data via dataq.js — customers, subscriptions, trials, invoices, transactions, plans. Billing, trial-funnel and subscription questions ARE answerable here; go query them.`,
    ...SHOT_DIRECTIVES,
    `LIMITS — be upfront and never guess past them: you CANNOT run raw SQL on the platform database (no VPN on this server), but you CAN read production server logs READ-ONLY yourself: Grafana Loki via 'node ~/nova-tools/loki-ro.mjs' (capabilities.md, "Server logs - Grafana Loki"), and production records READ-ONLY via Nova ('node ~/nova-tools/nova-ro.mjs'). When the answer turns on what actually happened server-side (a request, an error, a reactivation, a sync, an email send), run loki-ro; never tell a human to go check the logs. Loki keeps a recent window only: no lines means "not lately", not "never". Chargebee often answers billing/customer questions the DB would otherwise be needed for — try it first. If an answer genuinely needs raw SQL, SAY SO plainly and route it to someone with DB access — do NOT fabricate a DB- or log-based conclusion.`,
    `If the thread is a customer issue and a reply would help, END by offering it in one short line: "Want me to draft the customer-facing reply for the thread?" (the agent gets Yes / Add context buttons).`,
    ``,
    `Request: ${text}`,
  ].join("\n");
}

// Kill the WHOLE tree. With shell:true on Windows, `child` is cmd.exe and the
// real claude.exe is a grandchild — child.kill() only kills the shell and
// orphans claude, which then keeps hogging the tablet. taskkill /T kills the
// tree; a plain kill is the POSIX fallback.
function killTree(child) {
  try {
    if (process.platform === "win32" && child.pid) {
      require("child_process").execSync(`taskkill /F /T /PID ${child.pid}`, { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  } catch { try { child.kill(); } catch {} }
}

// Env allowlist for a scoped spawn (the V3 assistant). Entries are exact names or a
// prefix ending in "*". It runs LAST, after auth + egress set their vars, so an
// allowlist must name those too. No allowlist (undefined) = the full env (the DA path).
// It fails closed: a non-array allowlist or a bare "*" throws rather than allowing all.
// For claude to still work a scoped allowlist must include: PATH, HOME,
// MAX_THINKING_TOKENS, CLAUDE_CODE_OAUTH_TOKEN (primary auth), CLAUDE_CONFIG_DIR (the
// backup account), the proxy/CA vars and NODE_OPTIONS (the egress guard).
function filterEnv(env, allow) {
  if (allow === undefined) return env;
  if (!Array.isArray(allow)) throw new TypeError("envAllow must be an array of names");
  if (allow.some((a) => a === "*")) throw new TypeError('envAllow: a bare "*" would allow everything');
  const exact = new Set(allow.filter((a) => !a.endsWith("*")));
  const prefixes = allow.filter((a) => a.endsWith("*")).map((a) => a.slice(0, -1));
  const out = {};
  for (const [k, v] of Object.entries(env)) if (exact.has(k) || prefixes.some((p) => k.startsWith(p))) out[k] = v;
  return out;
}

// The spawn's env (moved out of spawnMioVaOnce, 2026-10-23, so it can be tested and scoped).
function buildSpawnEnv({ thinkTokens = MAX_THINKING, configDir, devOnly = false, zapMode = "off", envAllow, base = process.env } = {}) {
  // Auth: prefer the PRIMARY account's long-lived setup-token (CLAUDE_CODE_OAUTH_TOKEN)
  // — it bypasses the launchd-unreachable keychain and has no refresh token to rotate,
  // avoiding the refresh-reuse "OAuth token revoked" bug. claudeAuthEnv strips it for a
  // backup config dir (so failover switches accounts) and when it's unset (file cred).
  const e = { ...base, MAX_THINKING_TOKENS: String(thinkTokens), ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) };
  require("./claudeAuthEnv")(e, { configDir });
  // A dev-only run (replicate on fkw) gets no production API token at all.
  if (devOnly) { delete e.MIO_BEARER_TOKEN; delete e.MIO_BEARER_TOKEN_STRIPE; }
  // claude 2.1.272 tries to open the login KEYCHAIN (which a launchd daemon can't
  // unlock — no login session) BEFORE falling back to the config-dir file cred, and
  // errors "OAuth session expired" instead of falling back. Point HOME at a
  // keychain-less dir so claude skips the keychain and uses .credentials.json.
  e.HOME = process.env.MIODA_CLAUDE_HOME || "/Users/brandon/.mioda-home";
  // Route the spawn's tools through the egress guard + load the node write-guard so
  // Nova writes are blocked tool-agnostically (see egress-proxy/egress-env.js).
  require("../egress-proxy/egress-env")(e);
  // Prepend the DA write-guard shims so the agent's git/gh/curl resolve to versions
  // that BLOCK + alert on a GitHub write (read-only policy). Scoped to the DA's spawn.
  e.PATH = "/Users/brandon/nova-tools/da-shims:" + (e.PATH || process.env.PATH || "");
  // zapBrowser (Zapier's editor; its step tests write to Membership.io) only runs
  // on write-enabled Zapier runs; set explicitly so it's never inherited.
  e.ZAPB_ALLOWED = zapMode === "write" ? "1" : "";
  require("./billingEnv").scrubBillingEnv(e); // billing keys never reach the agent (2026-11-24)
  return filterEnv(e, envAllow);
}

// One claude spawn. Rejects with a `.stalled` error if no output arrives for
// STALL_MS (a hung first response) so the caller can retry.
function spawnMioVaOnce(promptString, { timeoutMs = TIMEOUT_MS, onProgress, thinkTokens = MAX_THINKING, model = MODEL, stallMs = STALL_MS, resume, onSessionId, onTool, onEvidence, cwd, extraArgs = [], effort = process.env.MIOVA_EFFORT, configDir = process.env.MIOVA_CLAUDE_CONFIG_DIR, zapier = "off", devOnly = false, envAllow } = {}) {
  const { spawn } = require("child_process");
  return new Promise((resolve, reject) => {
    // Resume a prior claude session (a Slack thread's ongoing chat) when given an
    // id — the model keeps its full prior context, so the caller sends only the
    // new message. --resume must come right after -p.
    const resumeArgs = resume ? ["--resume", String(resume)] : [];
    // effort: --effort <level> (e.g. xhigh). configDir: CLAUDE_CONFIG_DIR of a
    // SECOND Claude account (the backup on weekly-limit) — its own file credential,
    // isolated from the primary and self-refreshing.
    const effortArgs = effort ? ["--effort", String(effort)] : [];
    // Zapier MCP (zapierMcp.js): read or write per run; its config file is private
    // and removed when the run ends. Its args go last: --disallowedTools takes a list.
    const zap = require("./zapierMcp").zapierMcpArgs(zapier);
    // Screenshots this prompt lists (ticket or Slack downloads) go in AS IMAGES via stream-json
    // input, so the model sees them without having to choose to open them (src/images.js).
    const imgPaths = require("./images").pathsIn(promptString);
    const imgMsg = imgPaths.length ? require("./images").userMessage(promptString, imgPaths) : null;
    const inputArgs = imgMsg && imgMsg.attached ? ["--input-format", "stream-json"] : [];
    if (inputArgs.length) console.log(new Date().toISOString(), `[mioda] attaching ${imgMsg.attached} image(s) to the prompt`);
    console.log(new Date().toISOString(), `[mioda] spawn (model=${model}${effort ? ` effort=${effort}` : ""}${configDir ? " [BACKUP account]" : ""} MAX_THINKING_TOKENS=${thinkTokens}${resume ? ` resume=${String(resume).slice(0, 8)}…` : ""}${zap.mode !== "off" ? ` zapier=${zap.mode}` : ""})`);
    const child = spawn("claude", ["-p", ...resumeArgs, ...effortArgs, "--dangerously-skip-permissions", "--model", model, "--output-format", "stream-json", ...inputArgs, "--verbose", "--include-partial-messages", ...extraArgs, ...zap.args], {
      cwd: cwd || MIOVA_DIR, shell: true, env: buildSpawnEnv({ thinkTokens, configDir, devOnly, zapMode: zap.mode, envAllow }),
    });
    let buf = "", result = null, err = "", lastProgress = Date.now(), done = false, curTool = null, sessionSeen = false;
    const emit = (msg) => { if (onProgress) { try { onProgress(msg); } catch {} } }; const evid = (x) => { if (onEvidence) { try { onEvidence(x); } catch {} } }; const seenTools = new Set(); const tool = (id, name) => { if (!name) return; if (id) { if (seenTools.has(id)) return; seenTools.add(id); } if (onTool) { try { onTool(String(name)); } catch {} } };
    const finish = (fn, arg) => { if (done) return; done = true; clearTimeout(timer); clearInterval(stall); killTree(child); zap.cleanup(); fn(arg); };
    const timer = setTimeout(() => { const e = new Error("mio-da run timed out"); e.timedOut = true; e.limitMs = timeoutMs; finish(reject, e); }, timeoutMs);
    // Watchdog: fire if no real PROGRESS (a completed turn / tool call / result)
    // for STALL_MS. Basing this on actual turns — not raw stdout bytes — is key:
    // a hung request still dribbles keepalive/system bytes, which would keep
    // resetting a byte-based timer forever.
    const stall = setInterval(() => {
      if (result == null && Date.now() - lastProgress > stallMs) {
        console.log(new Date().toISOString(), "[mioda] stall watchdog fired — killing claude (no tool call for " + Math.round((Date.now() - lastProgress) / 1000) + "s)");
        const e = new Error("model stalled (no output)"); e.stalled = true; finish(reject, e);
      }
    }, 10000);

    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        // Capture the claude session id (init/system + result events carry it) so
        // the caller can store it and resume this thread's conversation next ping.
        if (!sessionSeen && ev && ev.session_id) { sessionSeen = true; if (onSessionId) { try { onSessionId(String(ev.session_id)); } catch {} } }
        // With --include-partial-messages the model streams thinking/text/tool
        // deltas. ANY delta = real progress → reset the watchdog (so it only
        // fires on TRUE silence, i.e. a genuinely hung API request). We also turn
        // the stream into live status: 🧠 Thinking → ✍️ Writing → granular tool steps.
        if (ev.type === "stream_event" && ev.event) {
          const e = ev.event;
          if (e.type === "content_block_start") {
            lastProgress = Date.now();
            const cb = e.content_block || {};
            if (cb.type === "thinking") emit("🧠 Thinking through the steps…");
            else if (cb.type === "text") emit("✍️ Writing the response…");
            else if (cb.type === "tool_use") curTool = { id: cb.id, name: cb.name, json: "" };
          } else if (e.type === "content_block_delta") {
            lastProgress = Date.now();
            if (curTool && e.delta && e.delta.type === "input_json_delta") curTool.json += e.delta.partial_json || "";
          } else if (e.type === "content_block_stop" && curTool) {
            let input = {}; try { input = JSON.parse(curTool.json || "{}"); } catch {}
            emit(describeTool({ name: curTool.name, input })); tool(curTool.id, curTool.name);
            evid({ kind: "call", id: curTool.id, name: curTool.name, input });
            curTool = null;
          }
        } else if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
          // Fallback (in case complete messages arrive without deltas).
          for (const c of ev.message.content) {
            if (c.type === "tool_use") { lastProgress = Date.now(); emit(describeTool(c)); tool(c.id, c.name); evid({ kind: "call", id: c.id, name: c.name, input: c.input }); }
          }
        } else if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
          // Tool results: the evidence the Codex reviewer checks the answer against.
          for (const c of ev.message.content) if (c && c.type === "tool_result") evid({ kind: "result", id: c.tool_use_id, content: c.content, isError: !!c.is_error });
        } else if (ev.type === "result") {
          lastProgress = Date.now();
          result = typeof ev.result === "string" ? ev.result : result;
        }
      }
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => finish(reject, e));
    child.on("close", (code) => {
      if (result != null) finish(resolve, result);
      else finish(reject, new Error(err.trim() || `claude exited ${code} without a result`));
    });
    child.stdin.write(inputArgs.length ? imgMsg.line : promptString);
    child.stdin.end();
  });
}

// The Gemini/Ollama chain. llmFallback:false (the V3 assistant) skips it: Gemini runs in
// mio-va/ and would answer from V2 knowledge, Ollama from none. "Try again" is better.
function wantsLlmFallback(opts, err) {
  return opts.noFallback !== true && opts.llmFallback !== false && fallback.isApiOutage(err);
}

// The run hit its time limit: write up what it found (timeoutPartial.js) and return that,
// disclaimer first, as the answer. The write-up spawns use the run's own cwd, account and
// env; the resume keeps its tools list (a resumed history full of tool calls needs one)
// but gets one turn, and the fresh write-up gets no tools at all.
async function partialAfterTimeout(err, opts, seen, sid) {
  const limitMs = err.limitMs || opts.timeoutMs || TIMEOUT_MS;
  const log = (m) => console.log(new Date().toISOString(), "[mioda]", m);
  log(`timed out after ${timeoutPartial.limitText(limitMs)} (${seen.count()} tool calls) — writing up partial findings`);
  const base = { ...opts, onEvidence: undefined, onTool: undefined, zapier: "off" };
  const spawn = {
    resume: (s, p, t) => spawnMioVaOnce(p, { ...base, ...t, resume: s, thinkTokens: 2000, extraArgs: [...(opts.extraArgs || []), "--max-turns", "1"] }),
    fresh: (p, t) => spawnMioVaOnce(p, { ...base, ...t, resume: undefined, onSessionId: undefined, thinkTokens: 0, extraArgs: ["--tools", '""', "--strict-mcp-config"] }),
  };
  const r = await timeoutPartial.recoverPartial({
    limitMs, sessionId: sid, question: opts.fallbackText, entries: seen.entries(), spawn, log, onProgress: opts.onProgress,
    isBad: (t) => fallback.looksLikeUsageLimit(t) || uptimeLog.looksLikeAuthFail(t),
  });
  log(`partial findings ready (${r.source})`);
  if (typeof opts.onTimedOut === "function") { try { opts.onTimedOut({ limitMs, source: r.source, steps: seen.count() }); } catch {} }
  return r.text;
}

// Retry a stalled/failed first response up to MAX_ATTEMPTS (the hang is almost
// always the initial API request, and a fresh request usually streams fine).
//
// If every attempt fails AND the failure looks like an Anthropic outage (not a
// stall, not a timeout, not our own tool bug), drop to the backup LLM chain
// rather than returning nothing — see fallbackLlm.js. The answer comes back
// banner-labelled so nobody mistakes it for a normal Mio DA reply.
async function runMioVaRaw(promptString, opts = {}) {
  // partialOnTimeout (a first run someone is waiting on): keep the run's evidence and
  // session id, so a timeout can still post what it found (timeoutPartial.js).
  let seen = null, sid = null;
  if (opts.partialOnTimeout) {
    seen = createEvidenceLog();
    const ev = opts.onEvidence, si = opts.onSessionId;
    opts = { ...opts, onEvidence: (x) => { seen.onEvidence(x); if (ev) ev(x); }, onSessionId: (s) => { sid = s; if (si) si(s); } };
  }
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const out = await spawnMioVaOnce(promptString, opts);
      // A hit usage/weekly limit is NOT an error — claude exits 0 and returns the
      // limit notice AS the answer, which then gets posted to Slack and offered as
      // the customer reply. Catch it here and treat it as an outage.
      if (fallback.looksLikeUsageLimit(out)) {
        lastErr = new Error(`claude usage limit — ${String(out).trim().replace(/\s+/g, " ").slice(0, 120)}`);
        lastErr.usageLimit = true;
        console.log(new Date().toISOString(), `[mioda] usage limit hit — ${lastErr.message}`);
        break; // retrying is pointless; the limit does not clear in seconds
      }
      // An OAuth failure sometimes comes back AS the answer (exit 0, a ~2s stub like
      // "Failed to authenticate: OAuth session expired…"). Left alone it gets posted
      // to Slack as the reply. Detect it, alert the owner, and route to the backup
      // account/LLM like any other outage — the word "authentication" in the message
      // makes isApiOutage() treat it as one, so no fallbackLlm change is needed.
      if (uptimeLog.looksLikeAuthFail(out)) {
        await uptimeLog.checkClaudeAuth(out, "mioVaRunner:result").catch(() => {});
        lastErr = new Error(`claude authentication failed (OAuth) — ${String(out).trim().replace(/\s+/g, " ").slice(0, 120)}`);
        lastErr.authFail = true;
        console.log(new Date().toISOString(), `[mioda] OAuth auth failure in result — ${lastErr.message}`);
        break; // do not post an auth stub as the answer; fall through to backup
      }
      uptimeLog.noteClaudeOk("mioVaRunner"); // success — clears any prior auth-down state
      return out;
    } catch (e) {
      lastErr = e;
      // A thrown auth error is already routed to backup by isApiOutage(); still alert.
      if (uptimeLog.looksLikeAuthFail(e && e.message)) { await uptimeLog.checkClaudeAuth(e.message, "mioVaRunner:error").catch(() => {}); break; }
      // ONLY retry a genuine stall (hung first response). A timeout means it was
      // working but slow — retrying from scratch just wastes another full window.
      if (attempt >= MAX_ATTEMPTS || !e.stalled) break;
      console.log(new Date().toISOString(), `[mioda] attempt ${attempt} stalled — retrying`);
      if (opts.onProgress) { try { opts.onProgress("⏳ Model stalled — retrying…"); } catch {} }
    }
  }

  if (seen && timeoutPartial.isTimeout(lastErr)) return partialAfterTimeout(lastErr, opts, seen, sid);

  // BACKUP CLAUDE ACCOUNT — when the primary hits its weekly/usage limit (or an
  // outage), run the SAME prompt under a SECOND Claude account (brandon.b, its own
  // config dir) at Sonnet / Extra-High effort, BEFORE dropping
  // to the far weaker Gemini/Ollama chain. Dormant unless CLAUDE_BACKUP_CONFIG_DIR
  // is set. The backup dir has its own file credential, isolated from the primary. A primary session id can't resume in another account, so
  // resume is dropped for the backup attempt.
  const BACKUP_DIR = process.env.CLAUDE_BACKUP_CONFIG_DIR;
  // llmFallback deliberately does not gate this: the backup is the same model reading the same folder.
  if (opts.noFallback !== true && BACKUP_DIR && fallback.isApiOutage(lastErr)) {
    console.log(new Date().toISOString(), `[mioda] primary claude limited — trying BACKUP account (brandon.b, sonnet/xhigh)`);
    if (opts.onProgress) { try { opts.onProgress("🔁 Primary Claude limited — switching to backup account…"); } catch {} }
    try {
      const out = await spawnMioVaOnce(promptString, {
        ...opts, resume: undefined, configDir: BACKUP_DIR,
        model: process.env.CLAUDE_BACKUP_MODEL || "sonnet",
        effort: process.env.CLAUDE_BACKUP_EFFORT || "xhigh",
      });
      if (uptimeLog.looksLikeAuthFail(out)) { await uptimeLog.checkClaudeAuth(out, "mioVaRunner:backup").catch(() => {}); console.log(new Date().toISOString(), "[mioda] backup account ALSO auth-failing — dropping to Gemini/Ollama"); }
      else if (!fallback.looksLikeUsageLimit(out)) { console.log(new Date().toISOString(), "[mioda] backup account answered"); return out; }
      else console.log(new Date().toISOString(), "[mioda] backup account ALSO usage-limited — dropping to Gemini/Ollama");
    } catch (be) {
      console.log(new Date().toISOString(), `[mioda] backup account failed (${be.message}) — dropping to Gemini/Ollama`);
    }
  }

  if (wantsLlmFallback(opts, lastErr)) {
    console.log(new Date().toISOString(), `[mioda] claude unavailable (${lastErr.message}) — trying backup LLM`);
    try {
      const r = await fallback.runFallback(promptString, opts.fallbackText || "", {
        onProgress: opts.onProgress,
        log: (m) => console.log(new Date().toISOString(), m),
        cause: lastErr && lastErr.usageLimit ? "limit" : "outage",
      });
      if (typeof opts.onFallback === "function") {
        try { opts.onFallback(r.tier); } catch {}
      }
      return `${r.banner}\n\n${r.text}`;
    } catch (fe) {
      console.log(new Date().toISOString(), `[mioda] backup LLM also failed — ${fe.message}`);
    }
  }
  throw lastErr;
}

// Customer videos (Loom and other screencast links, Slack uploads, video attachments)
// are watched BEFORE the claude run: frames + transcript, processed on this machine
// (watchVideo.js). The answer then rests on what the customer showed rather than the
// line of text around the link. Never fatal: a failed watch is stated in the block.
const NO_VIDEO_MODES = new Set(["spy", "execute"]);
async function videoBlock(text, opts = {}) {
  if (NO_VIDEO_MODES.has(opts.mode)) return "";
  try {
    const block = await require("./watchVideo").videoContext(text, { files: opts.videoFiles || [], onProgress: opts.onProgress, log: (m) => console.log(new Date().toISOString(), "[mioda]", m) });
    if (block && opts.onVideo) { try { opts.onVideo(block); } catch {} }
    return block;
  } catch (e) { console.log(new Date().toISOString(), "[mioda] video watch skipped: " + e.message); return ""; }
}

// Ticket draft: build the structured prompt, then strip any chatty preamble.
// fallbackText is the bare customer problem, for the tool-less backup tiers.
function runMioVaForTicket(ticket, opts = {}) {
  const fallbackText = [ticket.subject, ticket.body || ticket.content].filter(Boolean).join("\n\n");
  const model = opts.model || pickModel(opts.mode, fallbackText, ticket);
  // A searchie-<uuid> error id in the ticket: its error, code and count, looked up before the run
  // (prefetch.js traceBlock; only when the ticket has one, about 11 s).
  const traceP = require("./prefetch").traceBlock(fallbackText, { log: (m) => console.log(new Date().toISOString(), "[mioda]", m) })
    .then((b) => { if (/\n  error: /.test(b) && opts.onProgress) opts.onProgress("🧭 error trace found in the logs"); return b; }, () => "");
  // Zapier tickets get the Zapier MCP read-only: drafts run on every new ticket, so
  // they never write (zapierMcp.js).
  // A timed-out draft's partial findings skip cleanDraft: it slices from "Verdict:" or
  // "Root cause:" and would cut off the timed-out disclaimer above them.
  // Customer success work: Karleigh's and Paulina's past Slack messages on it (successPrecedent.js).
  const successP = require("./successPrecedent").block(fallbackText, { ticketType: ticket.type, log: (m) => console.log(new Date().toISOString(), "[mioda]", m) }).catch(() => "");
  let timedOut = false;
  const onTimedOut = (i) => { timedOut = true; if (typeof opts.onTimedOut === "function") opts.onTimedOut(i); };
  return require("./zapierMcp").zapierModeFor({ text: fallbackText, surface: "ticket" })
    .then(async (zapier) => runMioVaRaw(withLessons(buildPrompt(ticket, opts) + await traceP + await successP + await videoBlock(fallbackText, opts), "desk"), { ...opts, onTimedOut, model, fallbackText, cwd: DESK_DIR, zapier }))
    .then((out) => (timedOut ? out : guardReply(cleanDraft(out))));
}

// Free-form ask (/mio-da): raw answer, no preamble-stripping. opts.mode selects
// answer (default) / research / execute framing; execute gets a tight thinking cap.
async function runMioVaAsk(text, opts = {}) {
  // The investigation type and first lookups (src/prefetch.js), started now so they overlap
  // the checks below. First answers only: a resumed chat or a review re-run already has them.
  const prefetchP = (opts.mode || "answer") === "answer" && !opts.resume && !opts.noPrefetch
    ? require("./prefetch").prefetch(text, { log: (m) => console.log(new Date().toISOString(), "[mioda]", m) }).catch(() => null)
    : null;
  // Customer success work: Karleigh's and Paulina's past Slack messages on it (successPrecedent.js).
  const successP = (opts.mode || "answer") === "answer" && !opts.resume && !opts.noPrefetch
    ? require("./successPrecedent").block(text, { log: (m) => console.log(new Date().toISOString(), "[mioda]", m) }).catch(() => "")
    : Promise.resolve("");
  // "long run" = does real work with tools, not just writes text.
  const isExec = opts.mode === "execute" || opts.mode === "replicate";
  // Replicate goes to fkw when the dev token is here (Brandon, 2026-10-06: stay in dev,
  // production has the live Stripe integration). Then the guard checks the DEV token, the
  // run gets no production token, and there is no production team to re-home afterwards.
  const devRun = opts.mode === "replicate" && Boolean(process.env.MIO_BEARER_TOKEN_FKW);
  if (devRun && !(await require("./teamGuard").devReady(undefined, (m) => console.log(new Date().toISOString(), "[mioda]", m)))) {
    throw new Error("dev guard: refusing to replicate — the fkw dev token isn't working");
  }
  // A write-capable run must start on the home team. The shared token's team is
  // server-side state, so a previous impersonation can leave it on a customer —
  // and then a build lands in THEIR account. Fail closed rather than guess.
  if (isExec && !devRun) {
    const { ensureHomeTeam } = require("./teamGuard");
    const ok = await ensureHomeTeam(process.env.MIO_BEARER_TOKEN, (m) => console.log(new Date().toISOString(), "[mioda]", m));
    if (!ok) throw new Error("team guard: refusing to run a write-capable job — could not confirm the token is on the home team");
  }
  // Zapier MCP for asks about Zapier: writes only once the test account is confirmed
  // on its test team, otherwise read-only (zapierMcp.js). Relay modes don't need it.
  const zapier = opts.mode === "community" || opts.mode === "spy" ? "off"
    : await require("./zapierMcp").zapierModeFor({ text, surface: "ask", log: (m) => console.log(new Date().toISOString(), "[mioda]", m) });
  const building = zapier === "write"; // may drive the Zapier editor (zapBrowser)
  const thinkTokens = isExec ? EXEC_THINKING : MAX_THINKING;
  const timeoutMs = isExec ? EXEC_TIMEOUT : building ? Math.max(TIMEOUT_MS, ZAPIER_TIMEOUT) : TIMEOUT_MS;
  const model = opts.model || pickModel(opts.mode, text);
  const stallMs = isExec ? EXEC_STALL : building ? Math.max(STALL_MS, ZAPIER_STALL) : STALL_MS;
  // An execute-mode build cannot be done by a tool-less backup model, and a
  // half-built sandbox is worse than a clean failure — so builds never fall back.
  const noFallback = isExec;
  const scope = DEEP_MODES.has(opts.mode) ? "engineer" : "desk";
  const video = await videoBlock(text, opts);
  const pre = prefetchP ? await prefetchP : null;
  if (pre && opts.onProgress) { const s = require("./prefetch").statusLine(pre); if (s) opts.onProgress(s); }
  // A content-analytics export runs as its own pipeline (src/exportPipeline.js), not a DA run.
  if (pre && opts.onExportRequest && require("./exportPipeline").eligible(pre)) {
    const handled = await opts.onExportRequest(pre).catch((e) => { console.log(new Date().toISOString(), "[mioda]", `export pipeline failed (${e.message}); answering normally`); return false; });
    if (handled) return "";
  }
  // A simple account question the lookup already answers: a small model replies from the
  // record in seconds (src/fastLane.js). If it can't, the full run below carries on.
  const fastLane = require("./fastLane");
  if (fastLane.eligible(pre, text)) {
    if (opts.onProgress) opts.onProgress("⚡ Answering from the account lookup…");
    const quick = await fastLane.answer(text, pre, { run: runMioVaRaw, model: process.env.FAST_LANE_MODEL || SONNET, log: (m) => console.log(new Date().toISOString(), "[mioda]", m) });
    if (quick) { if (opts.onFastLane) opts.onFastLane(quick); return quick.text; }
  }
  const success = await successP;
  if (success && opts.onProgress) opts.onProgress("🤝 Reviewing Slack messages...");
  const run = runMioVaRaw(withLessons(buildAskPrompt(text + video + (pre ? pre.block : "") + success, { mode: opts.mode }), scope), { ...opts, thinkTokens, timeoutMs, model, stallMs, fallbackText: text, noFallback, cwd: contextDirFor(opts.mode), zapier, devOnly: devRun });
  if (!isExec || devRun) return run;
  // Always hand the token back, success or failure. The agent may switch teams
  // mid-run to read a customer's data; leaving it parked there is what made the
  // NEXT build land in a live account.
  const rehome = async () => {
    try {
      const { ensureHomeTeam } = require("./teamGuard");
      await ensureHomeTeam(process.env.MIO_BEARER_TOKEN, (m) => console.log(new Date().toISOString(), "[mioda] post-run", m));
    } catch (e) { console.log(new Date().toISOString(), "[mioda] post-run team re-home failed: " + e.message); }
  };
  return run.then(async (r) => { await rehome(); return r; }, async (e) => { await rehome(); throw e; });
}

// Success surface (/mio-success): run the DFY / sales-outreach flow for ONE
// inquiry on its own claude surface. The persona + skills + the TICKET_URL
// sentinel rule are auto-loaded from success/CLAUDE.md via the spawn cwd, so this
// stays a thin wrapper over the same spawn/retry/fallback machinery as every
// other surface — it just points cwd at success/ and feeds the raw inquiry.
// Returns the FULL answer text; the caller pulls the ticket URL out of it with
// successParse.extractTicketUrl.
const SUCCESS_DIR = require("path").join(__dirname, "..", "success");
function runSuccess(inquiryText, { onProgress, onTool, onFallback } = {}) {
  const model = process.env.MIOVA_SUCCESS_MODEL || SONNET;
  const prompt = [
    `A new Membership.io sales / DFY / mobile-app inquiry is below. Run the full flow exactly as your loaded instructions and skills specify: verify the live Chargebee plan by domain before any credit talk, create the HubSpot ticket in the Mio - Customer Success pipeline, and stage the draft reply as a note on BOTH the ticket and the contact. Do NOT send email and do NOT pin or delete notes.`,
    `When you are finished, your FINAL line of output MUST be exactly \`TICKET_URL=<the hubspot ticket record url>\` so the caller can post the link. If you could not create a ticket, output \`TICKET_URL=none\` with the draft text above it.`,
    ``,
    `Inquiry:`,
    inquiryText,
  ].join("\n");
  // Success is desk-level work (uses HubSpot/Chargebee tools, no internal-API team
  // switching), so no team guard. Fallback stays ON like the ask path: if the
  // primary is limited, the backup can still draft the reply (it just can't create
  // the ticket, so it emits TICKET_URL=none and successRunner posts the draft inline).
  return runMioVaRaw(withLessons(prompt, "success"), {
    onProgress, onTool, onFallback,
    model,
    fallbackText: inquiryText,
    cwd: SUCCESS_DIR,
  });
}

module.exports = { filterEnv, buildSpawnEnv, wantsLlmFallback, endpointOf, buildPrompt, buildAskPrompt, runMioVaForTicket, runMioVaAsk, runMioVaRaw, runSuccess, describeTool, redact, cleanDraft, guardReply, NO_REPLY_CANCELLATION, extractReply, stripMarkdown, humanizeReply, offersDraft, pickModel, MIOVA_DIR, SUCCESS_DIR };
