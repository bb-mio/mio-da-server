const test = require("node:test");
const assert = require("node:assert");
const { parsePrint, parseDisabled } = require("./launchctl");

const PRINT = `gui/502/com.mioda.server = {
	active count = 1
	path = /Users/brandon/Library/LaunchAgents/com.mioda.server.plist
	type = LaunchAgent
	state = running

	program = /usr/bin/caffeinate
	stdout path = /Users/brandon/mio-da-server/data/server.log
	stderr path = /Users/brandon/mio-da-server/data/server.log
	runs = 3
	pid = 4242
	last exit code = 0
}`;

test("launchctl: parsePrint reads state, pid, last exit and stdout path", () => {
  assert.deepEqual(parsePrint(PRINT), { loaded: true, state: "running", pid: 4242, lastExit: "0", stdoutPath: "/Users/brandon/mio-da-server/data/server.log" });
});

test("launchctl: parsePrint for a scheduled job that's waiting and never exited", () => {
  const p = parsePrint("x = {\n\tstate = not running\n\tlast exit code = (never exited)\n}");
  assert.equal(p.state, "not");
  assert.equal(p.pid, null);
  assert.equal(p.lastExit, "(never exited)");
});

test("launchctl: print says loaded: null when launchctl timed out, false when the job isn't there", () => {
  const { print } = require("./launchctl");
  const timedOut = () => ({ code: -1, out: "", err: "spawnSync /bin/launchctl ETIMEDOUT\nkilled by SIGTERM" });
  assert.deepEqual(print("com.mioda.x", { runner: timedOut }), { loaded: null });
  const missing = () => ({ code: 113, out: "", err: "Could not find service" });
  assert.deepEqual(print("com.mioda.x", { runner: missing }), { loaded: false });
  assert.equal(print("com.mioda.server", { runner: () => ({ code: 0, out: PRINT, err: "" }) }).pid, 4242);
});

test("launchctl: parseDisabled understands both 'disabled' and old 'true'", () => {
  const set = parseDisabled(`disabled services = {\n\t"com.apple.x" => enabled\n\t"com.mioda.sales-advisor" => disabled\n\t"com.old" => true\n}`);
  assert.deepEqual([...set].sort(), ["com.mioda.sales-advisor", "com.old"]);
});
