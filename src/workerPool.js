// workerPool — the DA's bounded worker pool (moved out of index.js, 2026-10-13), now with
// a queue line on the request's own Slack message while it waits:
//   "⏳ Requesting Mio DA… (Queue: 3/3, currently 4th)"   (Brandon, 2026-10-13)
// Positions update as the queue moves. When the request starts, its message gets its
// plain text back before the worker takes it over, so a stale queue line never lingers.
//
// At most `max` workers run at once; builds (writes) also run one at a time.

const ordinal = (n) => {
  const v = n % 100;
  const suffix = v >= 11 && v <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" })[n % 10] || "th";
  return `${n}${suffix}`;
};

// note({ channel, ts, base }, text) edits the request's message; log(line) for the server log.
function createPool({ max = 3, note = async () => {}, log = () => {} } = {}) {
  let active = 0, builds = 0;
  const queue = []; // { isBuild, start(done), note, shown }

  const queueLine = (job, i) => (job.isBuild && builds >= 1 && active < max
    ? `${job.note.base} (Queue: waiting for the build in progress)`
    : `${job.note.base} (Queue: ${active}/${max}, currently ${ordinal(active + i + 1)})`);

  const send = (job, text) => Promise.resolve().then(() => note(job.note, text)).catch((e) => log(`queue note failed: ${e.message}`));

  // Show or update the queue line on every waiting request whose position changed.
  function refresh() {
    queue.forEach((job, i) => {
      if (!job.note) return;
      const text = queueLine(job, i);
      if (text === job.shown) return;
      job.shown = text;
      send(job, text);
    });
  }

  function pump() {
    // People first: a background (automatic) job starts only when no foreground job is waiting,
    // and only while it leaves one slot free (after-hours auto DA, 2026-11-05).
    const fgWaiting = () => queue.some((j) => !j.background);
    for (let i = 0; i < queue.length && active < max; i++) {
      const j = queue[i];
      if (j.isBuild && builds >= 1) continue;
      if (j.background && (fgWaiting() || active >= max - 1)) continue;
      const job = queue.splice(i, 1)[0]; i--;
      active++; if (job.isBuild) builds++;
      const finish = () => { active--; if (job.isBuild) builds--; pump(); };
      if (job.shown) {
        job.shown = null;
        send(job, job.note.base).finally(() => job.start(finish));
      } else {
        job.start(finish);
      }
    }
    refresh();
  }

  // note: { channel, ts, base } for the request's message, or null when there is none
  // (automatic drafts, ephemeral replies). key: the run's id, so a queued run can be cancelled.
  // background: an after-hours automatic run, which waits behind people's runs (see pump).
  function schedule(isBuild, start, noteRef = null, key = null, { background = false } = {}) {
    return new Promise((resolve) => {
      const job = { isBuild, background, note: noteRef && noteRef.channel && noteRef.ts && noteRef.base ? noteRef : null, shown: null, key, resolve };
      job.start = (done) => start(() => { done(); resolve(); });
      queue.push(job);
      pump();
      const at = queue.indexOf(job);
      if (at >= 0) log(`queue: waiting, ${active}/${max} busy, ${ordinal(active + at + 1)} in line`);
    });
  }

  // Drop a run that is still WAITING (the Cancel button, 2026-10-26): it never starts, its
  // schedule() promise resolves, and everyone behind it moves up. false = not queued (running or gone).
  function cancel(key) {
    const i = key == null ? -1 : queue.findIndex((j) => j.key === key);
    if (i < 0) return false;
    const [job] = queue.splice(i, 1);
    job.resolve();
    refresh();
    return true;
  }

  // Drop every WAITING background job (shift start). Returns how many were dropped.
  function dropBackground() {
    let n = 0;
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].background) { queue.splice(i, 1)[0].resolve(); n++; }
    if (n) refresh();
    return n;
  }

  // Resolve once nothing is running or queued (shutdown drain).
  const drain = () => new Promise((resolve) => {
    (function check() { return active === 0 && queue.length === 0 ? resolve() : setTimeout(check, 200); })();
  });

  const stats = () => ({ active, queued: queue.length, max });
  return { schedule, cancel, dropBackground, drain, stats };
}

module.exports = { createPool, ordinal };
