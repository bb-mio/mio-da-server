"use strict";
// Stand-in for src/ops/launchctl.js in tests. Every kickstart starts a new pid.
// up: true/false, or a function (label) => boolean checked on every print.
// notLoaded: labels launchd doesn't know (kickstart fails, print says not loaded).
// unknown: labels whose launchctl calls time out (kickstart fails, print says loaded: null).
function fakeLc({ up = true, disabled = [], notLoaded = [], unknown = [], seq = null } = {}) {
  let pid = 100;
  const calls = [];
  const isUp = (l) => (typeof up === "function" ? up(l) : up);
  return {
    calls,
    isDisabled: (l) => disabled.includes(l),
    disabledSet: () => new Set(disabled),
    print: (l) => (notLoaded.includes(l) ? { loaded: false } : unknown.includes(l) ? { loaded: null }
      : isUp(l) ? { loaded: true, state: "running", pid, lastExit: "0" } : { loaded: true, state: "not", pid: null }),
    kickstart: (l) => { calls.push(["kickstart", l]); if (seq) seq.push(l); if (notLoaded.includes(l) || unknown.includes(l)) return false; pid += 1; return true; },
  };
}
module.exports = { fakeLc };
