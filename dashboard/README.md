# Mio DA — Usage Dashboard

A small **read-only** usage dashboard for the Mio DA Slack bot. Runs as a native
Node service on the Air (launchd `com.mioda.dashboard`), binds to **127.0.0.1:8795
only**, and reads the DA's live `../data/state.db`.

## Reaching it

Bound to the Air's **Tailscale** IP only (`DASH_HOST=100.80.206.78`, tailnet
`tail37d687.ts.net`) — reachable from any device on the tailnet, NOT from the physical
LAN or the internet. No SSH tunnel:

**http://100.80.206.78:8795**  (or `http://membershipio-community-unsubscribe.tail37d687.ts.net:8795`)

**Login:** HTTP Basic Auth — username `brandon`, password in the plist (`DASH_PASS`). The
browser remembers it after the first prompt. Because the tailnet also includes another
user's device (`jamal@` / `desktop-mq82rep`), the password keeps the customer data in
prompts/replies protected even though the port is tailnet-reachable. Traffic is encrypted
by the WireGuard tunnel, so Basic-Auth over plain HTTP is safe here. To change the
password: edit `DASH_PASS` in the plist and reload. To disable auth: remove `DASH_PASS`.

- The Air runs **Tailscale** (machine `membershipio-community-unsubscribe`, `brandon.b@`), NOT NetBird. Devices must be on the same tailnet; `tailscale up` on the client, then it can reach the Air.
- If Tailscale isn't up the address won't bind — the service retries until the interface exists. To change scope, edit `DASH_HOST` in the plist and reload.

## Architecture

- **No new dependencies** — Node's built-in `http` + `better-sqlite3` (reused from the
  parent server's `node_modules`). No Docker, no build step, no npm install.
- The DB is opened `{ readonly: true }`: the connection physically refuses writes, so
  the dashboard can never mutate `state.db`. It reads the same live file the server
  writes (WAL → readers see committed data), so stats are current.
- `Chart.js` is vendored at `public/vendor/chart.umd.js` (fetched once at deploy; no
  runtime CDN).

## What it shows

| Section | Source |
|---|---|
| **Overview** — invocations over time, by action (volume + avg investigation time), top users, mode/model/status | the `usage` table |
| **Requests** — most common requests grouped by prompt; by action/mode | `usage.prompt` |
| **Chat history** — searchable, paginated; click a row for the full request, the DA's reply, and the tools it used | `usage` joined on `thread_ts` to `meta.transcript:*` / `meta.draft:*` |
| **Tool calls** — per-tool frequency + totals | `meta.tools:uid:<id>` (see hook below) |

## Tool-capture hook (in the DA itself)

Tool calls weren't recorded anywhere before this. Added an `onTool` callback to both
runners (`mioVaRunner.js` `spawnMioVaOnce`, `engineerRunner.js` `spawnOnce`) that fires
once per unique `tool_use` (deduped by id). `askWorker.js` and `engineerWorker.js`
accumulate a per-run tally and persist it as `meta` key `tools:uid:<usageId>`. Purely
additive, wrapped so bookkeeping can never break a live request. Backups:
`src/*.bak-toolcap-*`. **History before 2026-08-18 has no tool detail; from then on it's exact.**

## Honest caveats (also shown in the UI)

- Only **Slack-originated** runs are recorded (direct Claude Code sessions are excluded
  by construction in `usage.js`).
- ~40–50% of historical rows predate full `finish()` timing wiring, so investigation-time
  averages are over rows that *have* a duration; the UI states the coverage %.

## Managing the service

```
launchctl list | grep mioda.dashboard          # status (0 = healthy)
launchctl unload ~/Library/LaunchAgents/com.mioda.dashboard.plist   # stop
launchctl load  -w ~/Library/LaunchAgents/com.mioda.dashboard.plist # start
tail -f ~/mio-da-server/dashboard/dashboard.log
```

Port/host are set in the plist (`DASH_PORT=8795`, `DASH_HOST=127.0.0.1`).
