"use strict";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Restart one launchd job and wait until a NEW pid has stayed up for stableMs.
// A stopped (disabled) job is left alone; one launchd hasn't loaded is reported
// at once (notLoaded) rather than waited for. When launchctl timed out
// (print says loaded: null) nothing is known: that's `unknown`, not "not loaded".
// Async with an injectable sleep, so waiting never blocks the caller's event loop.
async function restartAndWait(label, { lc, waitMs = 60000, sleep = delay, stableMs = 5000 } = {}) {
  if (lc.isDisabled(label)) return { label, ok: true, skipped: "stopped" };
  const before = lc.print(label).pid || null;
  const t0 = Date.now();
  const unknown = (p) => (p && p.loaded === null ? { unknown: true } : {});
  if (!lc.kickstart(label)) {
    const p = lc.print(label);
    return { label, ok: false, notLoaded: p.loaded === false, ...unknown(p) };
  }
  let last = null;
  while (Date.now() - t0 < waitMs) {
    await sleep(1000);
    const a = (last = lc.print(label));
    if (a.state === "running" && a.pid && a.pid !== before) {
      await sleep(stableMs);
      const b = (last = lc.print(label));
      if (b.state === "running" && b.pid === a.pid) return { label, ok: true, secs: Math.max(1, Math.round((Date.now() - t0) / 1000)) };
    }
  }
  return { label, ok: false, ...unknown(last) };
}

module.exports = { restartAndWait, delay };
