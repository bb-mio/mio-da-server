// Loads .env from the project root into process.env (without overriding existing
// values). Required for its side effect by index.js and draftWorker.js.
const fs = require("fs");
const path = require("path");

try {
  const envPath = path.join(__dirname, "..", ".env");
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const key = m[1];
    const val = m[2].replace(/^["']|["']$/g, "");
    if (process.env[key] === undefined) process.env[key] = val;
  }
} catch {
  /* no .env — rely on the real environment */
}

module.exports = {};
