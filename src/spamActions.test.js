const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createStore } = require("./store");
const { markSpam, undoSpam, notSpam, cardAfter, register } = require("./spamActions");
const { detectSpam, _resetCorpusCache } = require("./spam");

function freshStore(tickets = {}) {
  const s = createStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "spamact-")), "state.db"));
  for (const [id, m] of Object.entries(tickets)) {
    if (m.sender) s.setMeta(`sender:${id}`, m.sender);
    s.setMeta(`subject:${id}`, m.subject || "subject");
    s.setMeta(`body:${id}`, m.body || "body text");
  }
  return s;
}

test("one click trains sender + business domain + wording; undo takes back exactly that", () => {
  const s = freshStore({ 1: { sender: "Tali@SemanticLabs.com", subject: "Collab?", body: "We'd love to collaborate on sponsored content with your brand." } });
  const r = markSpam(s, "1", { by: "U1" });
  assert.deepEqual([r.email, r.domain], ["tali@semanticlabs.com", "semanticlabs.com"]);
  assert.equal(s.spamKnown("sender", "tali@semanticlabs.com"), 1);
  assert.equal(s.spamKnown("domain", "semanticlabs.com"), 1);
  assert.equal(s.getSpamMark("1").marked_by, "U1");
  assert.equal(s.has("ticket", "1"), true);
  assert.equal(s.spamMarks().length, 1); // wording is in the corpus
  assert.equal(markSpam(s, "1", { by: "U2" }).already, true); // double click: no double count
  assert.equal(s.spamKnown("sender", "tali@semanticlabs.com"), 1);

  const u = undoSpam(s, "1");
  assert.equal(u.email, "tali@semanticlabs.com");
  assert.equal(s.spamKnown("sender", "tali@semanticlabs.com"), 0);
  assert.equal(s.spamKnown("domain", "semanticlabs.com"), 0);
  assert.equal(s.getSpamMark("1"), null);
  assert.equal(undoSpam(s, "1").none, true);
});

test("free mail hosts are never trained, and undo of an old form-mark leaves them alone", () => {
  const s = freshStore({ 2: { sender: "burner@gmail.com" }, 3: { sender: "other@gmail.com" } });
  const r = markSpam(s, "2", { by: "U1" });
  assert.equal(r.domain, null);
  assert.equal(r.freeDomain, "gmail.com");
  assert.equal(s.spamKnown("domain", "gmail.com"), 0);
  // An old modal mark stored the free domain in the row without training it.
  s.addSpamMark({ ticket_id: "3", sender: "other@gmail.com", domain: "gmail.com", marked_by: "U1" });
  s.addSpamSignal("sender", "other@gmail.com");
  undoSpam(s, "3");
  assert.equal(s.spamKnown("sender", "other@gmail.com"), 0);
  assert.equal(s.spamKnown("domain", "gmail.com"), 0);
});

test("Not spam clears a mark and whitelists the sender; marking spam again overrides it", () => {
  const s = freshStore({ 4: { sender: "member@coachco.com", subject: "Expert In Authentic Reviews" } });
  markSpam(s, "4", { by: "U1" });
  const n = notSpam(s, "4");
  assert.equal(n.undone.email, "member@coachco.com");
  assert.equal(s.getSpamMark("4"), null);
  assert.equal(s.spamKnown("ham_sender", "member@coachco.com"), 1);
  _resetCorpusCache();
  assert.equal(detectSpam({ subject: "Expert In Authentic Reviews", body: "", senderEmail: "member@coachco.com" }, { store: s }).spam, false);
  notSpam(s, "4"); // idempotent
  assert.equal(s.spamKnown("ham_sender", "member@coachco.com"), 1);
  markSpam(s, "4", { by: "U1" });
  assert.equal(s.spamKnown("ham_sender", "member@coachco.com"), 0);
});

const card = () => ({
  id: 1, color: "16A34A", fallback: "x",
  blocks: [
    { type: "context", elements: [{ type: "mrkdwn", text: "🚫 *POSSIBLE SPAM* — marketing/solicitation language" }] },
    { type: "header", text: { type: "plain_text", text: "Subject" } },
    { type: "context", elements: [{ type: "mrkdwn", text: "*Mio* · New   ·   📅 Sep 28" }] },
    { type: "actions", elements: [
      { type: "button", action_id: "run_va", value: "9" },
      { type: "button", action_id: "mark_spam", value: "9" },
      { type: "button", action_id: "not_spam", value: "9" },
      { type: "button", action_id: "unsub_email", value: "9" },
    ] },
  ],
});
const ids = (a) => a.blocks.find((b) => b.type === "actions").elements.map((e) => e.action_id);
const banners = (a) => a.blocks.filter((b) => b.type === "context").map((b) => b.elements[0].text);

test("the card updates in place: red + banner + Undo; undo restores the category color", () => {
  const spam = cardAfter(card(), "spam", { by: "U1", ticketId: "9", note: "now flagging sender `a@b.co`" });
  assert.equal(spam.color, "#DC2626");
  assert.equal(spam.id, undefined);
  assert.match(banners(spam)[0], /^🚫 \*MARKED AS SPAM\* by <@U1> — now flagging/);
  assert.equal(banners(spam).filter((b) => /POSSIBLE SPAM/.test(b)).length, 0);
  assert.deepEqual(ids(spam), ["run_va", "undo_spam", "unsub_email"]);

  const back = cardAfter(spam, "undone", { by: "U1", ticketId: "9" });
  assert.equal(back.color, "#16A34A"); // "*Mio*" → green
  assert.match(banners(back)[0], /Spam mark undone/);
  assert.deepEqual(ids(back), ["run_va", "mark_spam", "unsub_email"]);

  const ham = cardAfter(card(), "ham", { by: "U2", ticketId: "9" });
  assert.equal(ham.color, "#16A34A");
  assert.match(banners(ham)[0], /NOT SPAM/);
  assert.deepEqual(ids(ham), ["run_va", "mark_spam", "unsub_email"]);
});

test("clicking Mark as Spam: one click, trains, and rewrites the card", async () => {
  const s = freshStore({ 9: { sender: "pitch@agency.biz" } });
  const handlers = {};
  register({ action: (id, fn) => { handlers[id] = fn; } }, { store: s });
  assert.deepEqual(Object.keys(handlers).sort(), ["mark_spam", "not_spam", "undo_spam"]);
  const updates = [];
  const client = { chat: { update: async (m) => { updates.push(m); return { ok: true }; }, postEphemeral: async () => ({}) } };
  const body = (action) => ({ actions: [{ action_id: action, value: "9" }], user: { id: "U7", name: "b" }, channel: { id: "C1" }, message: { ts: "1.2", text: "ticket", attachments: [card()] } });
  await handlers.mark_spam({ ack: async () => {}, body: body("mark_spam"), client });
  assert.equal(s.spamKnown("sender", "pitch@agency.biz"), 1);
  assert.equal(updates[0].ts, "1.2");
  assert.equal(updates[0].attachments[0].color, "#DC2626");
  assert.match(banners(updates[0].attachments[0])[0], /sender `pitch@agency.biz`, domain `agency.biz`, similar wording/);
  await handlers.undo_spam({ ack: async () => {}, body: body("undo_spam"), client });
  assert.equal(s.spamKnown("sender", "pitch@agency.biz"), 0);
});

test("Not spam lifts the poller's spam flag, so the after-hours DA can run the ticket", () => {
  const { isSpam } = require("./autoRun");
  const s = freshStore({ 5: { sender: "member@coachco.com" } });
  s.setMeta("spam:5", "1"); // the poller flagged it
  assert.equal(isSpam(s, "5"), true);
  notSpam(s, "5");
  assert.equal(isSpam(s, "5"), false);
});
