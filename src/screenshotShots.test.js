const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shots-"));
process.env.MIODA_SHOT_DIR = path.join(dir, "mioda-shots");
const S = require("./screenshot");

test("SHOT: only existing images inside the shot folder; captions kept; lines stripped from the text", () => {
  S.ensureShotDir();
  const real = fs.realpathSync(process.env.MIODA_SHOT_DIR);
  fs.writeFileSync(path.join(real, "a.png"), "x");
  fs.writeFileSync(path.join(real, "b.jpg"), "x");
  fs.writeFileSync(path.join(dir, "outside.png"), "x");
  fs.symlinkSync(path.join(dir, "outside.png"), path.join(real, "link.png"));
  fs.writeFileSync(path.join(real, "notes.txt"), "x");
  const text = [
    "Here's what Andy sees.",
    `SHOT: ${process.env.MIODA_SHOT_DIR}/a.png | Lesson 13 as Andy: *12 views*`,
    `SHOT: ${process.env.MIODA_SHOT_DIR}/b.jpg`,
    `SHOT: ${process.env.MIODA_SHOT_DIR}/a.png | again`,            // duplicate
    `SHOT: ${process.env.MIODA_SHOT_DIR}/missing.png | gone`,        // no file
    `SHOT: ${process.env.MIODA_SHOT_DIR}/../outside.png | escape`,   // outside the folder
    `SHOT: ${process.env.MIODA_SHOT_DIR}/link.png | via link`,       // link pointing outside
    `SHOT: ${process.env.MIODA_SHOT_DIR}/notes.txt | not an image`,
    "Done.",
  ].join("\n");
  assert.deepEqual(S.extractShots(text), [
    { path: path.join(real, "a.png"), caption: "Lesson 13 as Andy: 12 views" },
    { path: path.join(real, "b.jpg"), caption: "Screenshot" },
  ]);
  assert.equal(S.stripShots(text), "Here's what Andy sees.\nDone.");
  assert.deepEqual(S.extractShots("no directives here"), []);
});
