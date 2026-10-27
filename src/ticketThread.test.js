const test = require("node:test");
const assert = require("node:assert");
const { format, block } = require("./ticketThread");

const D = (iso) => Date.parse(iso);
const thread = [
  { ts: D("2026-10-08T14:00:00Z"), direction: "INCOMING_EMAIL", from: "jess@example.com", subject: "Weekly digest links", text: "My member can't open the links in the weekly digest." },
  { ts: D("2026-10-09T15:30:00Z"), direction: "EMAIL", from: "brandon.b@membership.io", text: "Please try turning off Safari's link tracking protection." },
  { ts: D("2026-10-13T17:07:00Z"), direction: "INCOMING_EMAIL", from: "jess@example.com", text: "Thank you! I will share this and circle back if needed." },
  { ts: D("2026-10-22T13:00:00Z"), direction: "INCOMING_EMAIL", from: "jess@example.com", attachments: 2,
    text: "Hi - Lindsey is still having trouble. I can access the login page but as soon as I sign in I get this blank screen.\n\nOn Tue, Oct 13, 2026 at 1:07 PM Brandon wrote:\n> Please try turning off..." },
];

test("the whole conversation: oldest first, numbered, dated in ET, customer or us, the last one marked LATEST", () => {
  const out = format(thread);
  const heads = out.split("\n").filter((l) => l.startsWith("[#"));
  assert.deepEqual(heads, [
    "[#1 of 4 · Oct 8, 2026, 10:00 AM ET · CUSTOMER · jess@example.com] Subject: Weekly digest links",
    "[#2 of 4 · Oct 9, 2026, 11:30 AM ET · US · brandon.b@membership.io]",
    "[#3 of 4 · Oct 13, 2026, 1:07 PM ET · CUSTOMER · jess@example.com]",
    "[#4 of 4 · LATEST · Oct 22, 2026, 9:00 AM ET · CUSTOMER · jess@example.com · 📎 2 attachments]",
  ]);
  assert.match(out, /LATEST[^\n]*\nHi - Lindsey is still having trouble\. I can access the login page but as soon as I sign in I get this blank screen\.$/);
  assert.doesNotMatch(out, /On Tue, Oct 13/, "the quoted history under each reply is trimmed");
});

test("a long ticket keeps its newest emails whole and shortens the older ones to fit", () => {
  const long = Array.from({ length: 30 }, (_, i) => ({ ts: D("2026-09-01T12:00:00Z") + i * 864e5, direction: i % 2 ? "EMAIL" : "INCOMING_EMAIL", from: "x@example.com", text: `${i} `.repeat(900) }));
  const out = format(long, { cap: 12000 });
  assert.ok(out.length <= 14000);
  assert.equal(out.split("\n").filter((l) => l.startsWith("[#")).length, 30, "every email is still listed");
  assert.ok(out.includes("[#30 of 30 · LATEST"), "the latest is marked");
  assert.ok(out.includes("29 ".repeat(900).trim()), "the latest email is whole");
  assert.ok(!out.includes("0 ".repeat(900).trim()), "the oldest one is shortened");
  assert.match(out, /\[#1 of 30[^\n]*\]\n[^\n]*… \(cut\)/);
});

test("the prompt block names the ticket and says which email is the latest", () => {
  const b = block("49296570410", { senderEmail: "jess@example.com", thread, screenshots: ["/tmp/hs-1.png"], attachments: [] });
  assert.match(b, /== CUSTOMER EMAIL \(ticket sender\) ==\njess@example\.com/);
  assert.match(b, /== THE WHOLE TICKET CONVERSATION \(HubSpot ticket 49296570410\): all 4 emails, oldest first\. The LAST one is the latest/);
  assert.match(b, /== SCREENSHOTS \(newest emails first\) — READ each of these image files[^\n]*\n\/tmp\/hs-1\.png/);
});

test("fetchTicketExtras reads every email (not the last 6), sorted by its real time, newest screenshots first", async () => {
  const calls = [];
  const fake = {
    get: async (url) => {
      calls.push(url);
      if (/associations\/contacts/.test(url)) return { data: { results: [] } };
      if (/associations\/emails/.test(url)) return { data: { results: Array.from({ length: 9 }, (_, i) => ({ toObjectId: 100 + i })) } };
      if (/signed-url/.test(url)) return { data: { url: `https://f/${url.match(/files\/(\d+)/)[1]}`, extension: "png", type: "IMG" } };
      return { data: Buffer.from("png") };
    },
    post: async (url, body) => ({ data: { results: body.inputs.map(({ id }) => ({ id, properties: {
      hs_timestamp: new Date(D("2026-10-01T12:00:00Z") + (Number(id) % 3) * 864e5 + Number(id)).toISOString(), // not in id order
      hs_email_direction: "INCOMING_EMAIL", hs_email_text: `email ${id}`, hs_email_from_email: "jess@example.com",
      hs_attachment_ids: id === "108" ? "908" : id === "100" ? "900" : "" } })) } }),
  };
  require.cache[require.resolve("axios")] = { exports: fake, loaded: true, id: require.resolve("axios") };
  const { createHubspotClient } = require("./hubspotClient");
  const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "tt-"));
  const x = await createHubspotClient({ token: "t" }).fetchTicketExtras("77", { downloadDir: dir });
  assert.equal(x.thread.length, 9, "all nine");
  const ts = x.thread.map((m) => m.ts);
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b), "oldest first, by hs_timestamp");
  assert.ok(x.thread.every((m) => m.ts > 0));
  // email 100 is a day newer than email 108 (see hs_timestamp above), so its file comes first
  assert.deepEqual(x.screenshots.map((p) => require("path").basename(p)), ["hs-77-900.png", "hs-77-908.png"]);
  require("fs").rmSync(dir, { recursive: true, force: true });
  delete require.cache[require.resolve("axios")];
});

test("a forwarded email keeps what it forwarded; a later reply's quoted history is still trimmed (Victoria Westcott, 2026-10-27)", () => {
  const sig = "Vic\n810 Humboldt Street\n[image: 🥇]\"Best Cleaning Company Victoria\" 2026\n\n";
  const fwdText = `Hi team! Can you help one of my members access his account? See our emails below... Thanks so much!\n${sig}---------- Forwarded message ---------\nFrom: David Glowacz <daviduso@yahoo.com>\nDate: Mon, Oct 26, 2026 at 3:32 PM\nSubject: Re: A cleaner called us furious.\nTo: Victoria W <hello@cleaningcompanyblueprint.com>\n\nNo, it didn't.\nI tried to log in today, but unsuccessfully.\n\nOn Sat, Oct 24, 2026 at 8:50 AM David Glowacz <daviduso@yahoo.com> wrote:\n> I can't log in to my account. When I try to select a plan ($47), it says that I already have an active subscription for that plan.`;
  const t = [
    { ts: D("2026-10-26T22:38:00Z"), direction: "INCOMING_EMAIL", from: "hello@cleaningcompanyblueprint.com", subject: "Fwd: A cleaner called us furious", text: fwdText },
    { ts: D("2026-10-27T14:00:00Z"), direction: "EMAIL", from: "brandon.b@membership.io", subject: "Re: Fwd: A cleaner called us furious", text: "Thanks Vic, looking into it.\n\nOn Mon, Oct 26, 2026 at 6:38 PM Vic <hello@x.com> wrote:\n> Hi team! Can you help\n> ---------- Forwarded message ---------\n> From: David Glowacz <daviduso@yahoo.com>\n> No, it didn't." },
    { ts: D("2026-10-27T15:00:00Z"), direction: "INCOMING_EMAIL", from: "hello@cleaningcompanyblueprint.com", text: "Any update?\n\nOn Tue, Oct 27, 2026 at 10:00 AM Brandon wrote:\n> Thanks Vic, looking into it." },
  ];
  const out = format(t);
  assert.match(out, /Thanks so much! Vic 810 Humboldt Street \[image: 🥇\]"Best Cleaning Company Victoria" 2026\n⤷ FORWARDED IN THIS EMAIL[^\n]*\n---------- Forwarded message ---------\nFrom: David Glowacz/);
  assert.match(out, /I tried to log in today, but unsuccessfully\./);
  assert.match(out, /I can't log in to my account\. When I try to select a plan \(\$47\), it says that I already have an active subscription/);
  assert.doesNotMatch(out.slice(out.indexOf("⤷ FORWARDED")), /\[image:/, "image placeholders are dropped from the forwarded part");
  assert.equal(out.split("⤷ FORWARDED").length - 1, 1, "only the forwarding email carries the forward");
  const latest = out.slice(out.indexOf("LATEST"));
  assert.match(latest, /\nAny update\?$/, "a plain reply still drops the quoted history");
  assert.doesNotMatch(out.slice(out.indexOf("[#2 of 3"), out.indexOf("[#3 of 3")), /Hi team! Can you help/);
});

test("the first email keeps a short part of the email it quoted; HubSpot's 'Fwd:' subject alone marks a forward", () => {
  const first = format([{ ts: D("2026-10-27T13:00:00Z"), direction: "INCOMING_EMAIL", from: "a@x.com", subject: "Re: 2 B's that turn posts into sales", text: "Yes please, how do I start?\n\nOn Mon, Oct 26, 2026 at 9:00 AM Stu <stu@x.com> wrote:\n> " + "Here are the 2 B's. ".repeat(200) }]);
  assert.match(first, /⤷ The email they quoted \(earlier history, for context\):\nOn Mon, Oct 26/);
  assert.match(first, /… \(cut\)$/);
  const fw = format([{ ts: 1, direction: "INCOMING_EMAIL", from: "a@x.com", subject: "Fwd: invoice", text: "See below\n\nFrom: Billing <b@x.com>\nSent: Monday\nYour invoice failed." }]);
  assert.match(fw, /⤷ FORWARDED IN THIS EMAIL[^\n]*\nFrom: Billing <b@x\.com>\nSent: Monday\nYour invoice failed\./);
});

test("'Thanks!' on top of a forwarded email is never a thank-you to close on", () => {
  const { isThankYouOnly } = require("./thankYou");
  assert.equal(isThankYouOnly("Thanks!\n\n---------- Forwarded message ---------\nFrom: Member <m@x.com>\nI can't get in.").match, false);
  assert.equal(isThankYouOnly("Thanks so much, all sorted!").match, true);
});
