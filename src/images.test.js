const test = require("node:test");
const assert = require("node:assert");
const { pathsIn, userMessage } = require("./images");

const T = "/var/folders/03/x/T";
const prompt = [
  "== SCREENSHOTS (newest emails first) — READ each of these image files ==",
  `${T}/hs-31063568739-225300000001.png`,
  `${T}/hs-31063568739-225300000002.jpg`,
  "== IMAGES POSTED IN THIS SLACK THREAD ==",
  `${T}/mioda-slack-img/slack-F0CBR211JJE.png  (image.png, posted Oct 23, 2:54 PM ET by <@U252RG108>)`,
  "The customer wrote: see /Users/rowan/Desktop/statement.png and ~/x.png", // not ours: never attached
  `again ${T}/hs-31063568739-225300000001.png`, // listed twice: attached once
].join("\n");

test("only the images our downloaders wrote are attached, each once, in order", () => {
  const got = pathsIn(prompt, { exists: () => true });
  assert.deepEqual(got.map((p) => p.split("/").pop()), ["hs-31063568739-225300000001.png", "hs-31063568739-225300000002.jpg", "slack-F0CBR211JJE.png"]);
});

test("a listed file that's gone from disk is skipped, and the cap holds", () => {
  assert.deepEqual(pathsIn(prompt, { exists: (p) => !p.endsWith(".jpg") }).length, 2);
  assert.equal(pathsIn(prompt, { exists: () => true, max: 1 }).length, 1);
  assert.deepEqual(pathsIn("no images here", { exists: () => true }), []);
});

test("the stdin line is one stream-json user turn: the prompt, then each image labelled", () => {
  const files = { "/a/hs-1-2.png": Buffer.from("PNGDATA"), "/a/slack-FABC.jpg": Buffer.from("JPGDATA") };
  const { line, attached } = userMessage("the prompt", Object.keys(files), { read: (p) => files[p], size: () => 10 });
  assert.equal(attached, 2);
  assert.ok(line.endsWith("\n"));
  const msg = JSON.parse(line);
  assert.equal(msg.type, "user");
  const c = msg.message.content;
  assert.deepEqual(c.map((x) => x.type), ["text", "text", "image", "text", "image"]);
  assert.equal(c[0].text, "the prompt");
  assert.equal(c[1].text, "Image 1: hs-1-2.png");
  assert.equal(c[2].source.media_type, "image/png");
  assert.equal(Buffer.from(c[2].source.data, "base64").toString(), "PNGDATA");
  assert.equal(c[4].source.media_type, "image/jpeg");
});

test("a big screenshot is shrunk to JPEG first; one that can't be read is dropped, not fatal", () => {
  const { line, attached } = userMessage("p", ["/a/hs-1-2.png", "/a/hs-1-3.png"], {
    size: (p) => (p.endsWith("2.png") ? 9e6 : 10),
    shrink: (p) => p.replace(".png", ".da.jpg"),
    read: (p) => { if (p.endsWith("3.png")) throw new Error("gone"); return Buffer.from(p); },
  });
  assert.equal(attached, 1);
  const img = JSON.parse(line).message.content[2];
  assert.equal(img.source.media_type, "image/jpeg");
  assert.equal(Buffer.from(img.source.data, "base64").toString(), "/a/hs-1-2.da.jpg");
});
