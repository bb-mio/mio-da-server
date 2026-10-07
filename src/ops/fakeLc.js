"use strict";
// Stand-in for src/ops/launchctl.js in tests. Every kickstart starts a new pid.
function fakeLc({ up = true, disabled = [], seq = null } = {}) {
  let pid = 100;
  const calls = [];
  return {
    calls,
    isDisabled: (l) => disabled.includes(l),
    disabledSet: () => new Set(disabled),
    print: () => (up ? { loaded: true, state: "running", pid, lastExit: "0" } : { loaded: true, state: "not", pid: null }),
    kickstart: (l) => { calls.push(["kickstart", l]); if (seq) seq.push(l); pid += 1; return true; },
    stop: (l) => { calls.push(["stop", l]); return true; },
    start: (l) => { calls.push(["start", l]); return true; },
  };
}
module.exports = { fakeLc };
