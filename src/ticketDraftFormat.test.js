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
