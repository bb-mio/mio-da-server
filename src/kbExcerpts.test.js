// The reviewer has no tools, so it only knows the platform facts we hand it. The
// selector must surface the right confirmed-facts section, e.g. Hub Policies for a
// terms-and-conditions question, which is what would have caught the T&C denial.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { selectKnowledge, keywords } = require("./kbExcerpts");

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-"));
  fs.mkdirSync(path.join(root, "mio-va"));
  fs.mkdirSync(path.join(root, "desk"));
  fs.mkdirSync(path.join(root, "engineer"));
  fs.writeFileSync(path.join(root, "mio-va/agent.md"), [
    "# Agent",
    "## Uploads & media",
    "Direct upload goes through TUS. media_failed on status_upload means it broke at ingest.",
    "### Hub Policies — native Terms of Service + Privacy Policy WITH member acceptance",
    "Every hub has a customizable Terms of Service and Privacy Policy. New members accept during registration; existing members get a modal after login requiring acceptance.",
    "## Chargebee billing",
    "Plans are resolved from Chargebee subscriptions and invoices.",
  ].join("\n"));
  fs.writeFileSync(path.join(root, "desk/CLAUDE.md"), "# Desk\n## Voice\nSign as Brandon.\n");
  fs.writeFileSync(path.join(root, "capabilities.md"), "# Capabilities\n## Unsubscribe\nRun the unsubscribe tool.\n");
  fs.writeFileSync(path.join(root, "engineer/CLAUDE.md"), "# Engineer\n## Sentry\nFetch the issue.\n");
  return root;
}

test("a terms-and-conditions question surfaces the Hub Policies section first", () => {
  const root = fixtureRoot();
  const out = selectKnowledge(
    "Customer wants a terms and conditions contract members must accept during registration",
    "There is no native acceptance checkbox on the registration page.",
    { root },
  );
  assert.ok(out.startsWith("## Hub Policies"), out.slice(0, 200));
  assert.ok(!out.includes("Chargebee billing"));
});

test("an upload question surfaces the uploads section", () => {
  const root = fixtureRoot();
  const out = selectKnowledge("My video upload failed at ingest", "status_upload shows media_failed", { root });
  assert.ok(out.includes("## Uploads & media"));
});

test("respects the byte budget and returns nothing for no keywords", () => {
  const root = fixtureRoot();
  assert.ok(selectKnowledge("terms conditions acceptance registration", "", { root, maxBytes: 50 }).length <= 50);
  assert.strictEqual(selectKnowledge("hi", "ok", { root }), "");
});

test("keywords drop short words and corpus-wide noise", () => {
  const k = keywords("Please help, the member cannot upload their video file");
  assert.ok(k.includes("upload") && k.includes("video") && k.includes("cannot"));
  assert.ok(!k.includes("please") && !k.includes("member") && !k.includes("the"));
});
