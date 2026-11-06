const test = require("node:test");
const assert = require("node:assert");
const { buildPrompt, cleanDraft } = require("./mioVaRunner");

const head = (ticket) => buildPrompt(ticket).split("\n").find((l) => /^1\) /.test(l));

test("a Verdict only answers a can-we / is-it-possible question; bugs lead with the root cause; the rest with a Summary", () => {
  assert.match(head({ type: "feasibility", subject: "Is it possible to hide prices?", body: "" }), /^1\) \*Verdict:\* just the word — one of \(Yes \/ No \/ Partial\)/);
  assert.match(head({ type: "feature", subject: "Feature request", body: "please add dark mode" }), /Exists today \/ Buildable \/ Not currently possible/);
  assert.match(head({ type: "general", subject: "Question", body: "Is there a way to export my members?" }), /^1\) \*Verdict:\*/);
  assert.match(head({ type: "bug", subject: "Upload broken", body: "error on upload" }), /^1\) \*Root cause:\*/);
  // Brandon, 2026-10-27: a mistaken sign-up got "Verdict: Partial".
  const signup = { type: "general", subject: "Created a login by mistake", body: "I created a login trying to get into a webinar and now I have a trial. Please cancel it." };
  assert.match(head(signup), /^1\) \*Summary:\* one or two plain sentences/);
  assert.match(buildPrompt(signup), /2\) \*What we found:\*/);
  assert.doesNotMatch(buildPrompt(signup), /1\) \*Verdict/);
  // Bracha's real ticket: a cancel request that also says "it's not working" (keyword-typed bug).
  assert.match(head({ type: "bug", subject: "Trialling Customer - Can you cancel this?", body: "I tried creating a login so that I can access a webinar that I'm part of but it's not working and I think having this makes that even more confusing" }), /^1\) \*Summary:\*/);
  // Customer success work: a Summary even when phrased as "can I".
  assert.match(head({ type: "general", subject: "Plans", body: "Can I downgrade to the Start plan?" }), /^1\) \*Summary:\*/);
});

test("the cleaner keeps a Summary-led draft from its first label", () => {
  assert.equal(cleanDraft("Sure, here is the draft.\n\n_Summary:_ She signed up by mistake.\n\n*Suggested reply:* Hi"), "_Summary:_ She signed up by mistake.\n\n*Suggested reply:* Hi");
  assert.equal(cleanDraft("ok\n*Verdict:* Yes\n*Why:* x"), "*Verdict:* Yes\n*Why:* x");
  assert.equal(cleanDraft("Root cause: unguarded lookup"), "Root cause: unguarded lookup");
  assert.equal(cleanDraft("Here you go.\nRoot cause (confirmed): no entitlement"), "Root cause (confirmed): no entitlement");
  // "summary" in passing isn't a label.
  assert.equal(cleanDraft("In summary this is fine"), "In summary this is fine");
});

// Brandon, 2026-11-06: a draft told a customer "I've gone ahead and cancelled your Grow plan"
// before anyone had cancelled it. Never say an action is done unless Chargebee shows it, and no
// suggested reply where the reply depends on a cancellation decision.
const { guardReply, NO_REPLY_CANCELLATION } = require("./mioVaRunner");

test("the prompt keeps cancellation decisions with the agent and forbids claiming unverified actions", () => {
  const p = buildPrompt({ type: "general", subject: "Cancel", body: "please cancel my plan" });
  assert.match(p, /Never say an action is done/);
  assert.match(p, /Chargebee/);
  assert.match(p, /CANCELLATIONS:/);
  assert.ok(p.includes(NO_REPLY_CANCELLATION));
});

test("a reply claiming the DA cancelled or refunded is removed; how-tos and drafts without a reply stay", () => {
  const draft = "*Summary:* She wants to cancel.\n\n*Technical details:*\n• sub AzqOrvV2GHgmG2XRT active\n\n*Suggested reply:*\nThanks for confirming, Sheelagh. I've gone ahead and cancelled your Grow plan.\n\n1. No payment has gone through.";
  const g = guardReply(draft);
  assert.match(g, /^\*Summary:\* She wants to cancel\./);
  assert.match(g, /sub AzqOrvV2GHgmG2XRT active/);
  assert.ok(g.includes(NO_REPLY_CANCELLATION));
  assert.doesNotMatch(g, /gone ahead and cancelled/);
  for (const claim of ["We have refunded your last payment.", "I cancelled your subscription today.", "I've now processed your refund.", "We've issued a refund for the charge."]) {
    assert.doesNotMatch(guardReply(`*Summary:* x\n\n*Suggested reply:*\n${claim}`), new RegExp(claim.slice(0, 12)), claim);
  }
  const howTo = "*Summary:* x\n\n*Suggested reply:*\nTo cancel a member's subscription, open Members, pick the member, then Cancel subscription.";
  assert.equal(guardReply(howTo), howTo);
  assert.equal(guardReply("*Root cause:* not yet confirmed"), "*Root cause:* not yet confirmed");
});
