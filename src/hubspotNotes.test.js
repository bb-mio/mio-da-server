// src/hubspotNotes.test.js
const test = require("node:test");
const assert = require("node:assert");
const { buildNotePayload, privateUploadForm } = require("./hubspotClient");

test("a note carries its screenshots as attachments", () => {
  const p = buildNotePayload({ body: "<p>x</p>", ticketId: "9", attachmentIds: ["11", "12"] });
  assert.equal(p.properties.hs_attachment_ids, "11;12");
  assert.equal(buildNotePayload({ body: "x", ticketId: "9" }).properties.hs_attachment_ids, undefined);
});

test("screenshots upload as PRIVATE files into one folder", async () => {
  const fd = privateUploadForm({ name: "shot.png", bytes: Buffer.from([1, 2, 3]) });
  assert.equal(fd.get("folderPath"), "/Mio DA screenshots");
  assert.deepEqual(JSON.parse(fd.get("options")), { access: "PRIVATE", overwrite: false });
  assert.equal(fd.get("file").name, "shot.png");
});
