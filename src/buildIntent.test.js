const test = require("node:test");
const assert = require("node:assert");
const { looksLikeBuild, isRerunRequest, wantsBuild } = require("./buildIntent");

test("the thread that was refused three times now routes to the build surface", () => {
  // Brandon's actual follow-ups in thread 1788795662.799399 (2026-09-25).
  assert.equal(wantsBuild("test this theory, copy jerome's hub via template link and apply the css they provided to ensure it is functional"), true);
  assert.equal(wantsBuild("I meant copy the Template URL for the hub. First impersonate, Copy Template URL, exit impersonation, go to the fkw environment or a sandbox environment and open the link from your clipboard. Agree to the prompt, and then apply the CSS."), true);
  assert.equal(wantsBuild("Proceed with the build"), true);
});

test("the same thread's non-build asks stay answers", () => {
  for (const t of [
    "what's customer latest response and needs?",
    "Download the CSS file from their email, and inspect if it contains any pointers to sections. Double check if it's all classes and common HTML tags.",
    "Write a reply.",
    "let me read the css file",
  ]) assert.equal(wantsBuild(t), false, t);
});

test("how-to questions and drafting requests are not builds", () => {
  for (const t of [
    "How do I add a section to my page?",
    "Can they apply custom CSS on the Grow plan?",
    "Does the template copy include the register page?",
    "Is it possible to import a hub template from another account?",
    "Draft a reply telling them to add the CSS to their theme",
    "Can you add the Hook Lab tag to them?", // no build noun (and tag edits are off-limits anyway)
    "Check if the login page is broken",
    "",
  ]) assert.equal(wantsBuild(t), false, t);
});

test("requests phrased politely still count", () => {
  for (const t of [
    "Can you add a FAQ section to the sandbox hub?",
    "please copy the hub template and apply their css",
    "go ahead and build it",
    "Could you duplicate the register page and paste in their stylesheet",
  ]) assert.equal(wantsBuild(t), true, t);
});

test("isRerunRequest: old phrases plus explicit go-aheads", () => {
  for (const t of ["re-run", "build it again", "try again", "Proceed with the build", "go ahead with the build", "run the build"]) assert.equal(isRerunRequest(t), true, t);
  for (const t of ["draft a reply", "go ahead and draft it", "what went wrong?"]) assert.equal(isRerunRequest(t), false, t);
});

test("looksLikeBuild keeps its original first-turn behavior", () => {
  assert.equal(looksLikeBuild("build a FAQ page in the sandbox"), true);
  assert.equal(looksLikeBuild("How do I add a section?"), true); // unchanged on purpose: first turns route as before
  assert.equal(looksLikeBuild("copy the hub via template link and apply the css"), false);
});
