# DA deeper-investigation capability (Tier 1)

The Digital Assistant's read-only engineering investigation. Replaces the old
"Support Spy" human handoff: clicking **🔎 Investigate deeper** on a DA answer
runs the investigation and replies in the same thread AS the DA (same Slack user,
same voice). No separate Engineer/Spy persona.

## Pieces
- `engineer/CLAUDE.md` — the read-only investigator context (safety header + the
  `/engineer` agent playbook). `claude -p` loads it as CLAUDE.md via `cwd`.
- `src/engineerRunner.js` — spawns `claude -p` against `ENGINEER_DIR`, streams
  progress, returns the findings. Read-only; retries a stalled first response.
- `src/engineerWorker.js` — standalone worker: live Slack status → run → post findings.
- `src/index.js` — `enqueueEngineer()` + the `da_investigate` action (button handler).
- `src/askWorker.js` — the "Investigate deeper" button (only shown when configured).

## To turn it on (server `.env`)
```
ENGINEER_DIR=/Users/brandon/mio-da-server/engineer   # deploy this engineer/ dir there
ENGINEER_MODEL=sonnet                                 # optional (sonnet default)
SENTRY_ORG=<sentry org slug>                          # REQUIRED — engineer builds every Sentry URL from this
GITHUB_TOKEN=<bb-mio PAT, read on searchie-inc>       # REQUIRED for source lookups (gh is not installed on the Air)
```
Already present on the Air: `SENTRY_AUTH_TOKEN`, `HUBSPOT_TOKEN`, `claude` auth, and
the internal-API token (via the mio-va CLAUDE.md).

## Scope (Tier 1)
Reaches: Sentry (issues/traces/stack traces), GitHub source (searchie-inc), HubSpot
tickets, membership.io internal API (read-only), production server logs in Grafana Loki
(read-only via `~/nova-tools/loki-ro.mjs`, since 2026-08-27) and Nova (read-only). Does NOT
run raw SQL on the DB — that needs the VPN (Tier 2), which the Air does not have.

## Deploy
Copy `engineer/` and the new `src/*.js` to `~/mio-da-server`, set the env vars above,
restart `com.mioda.server`. Until `ENGINEER_DIR` is set the button never appears and
the action no-ops, so deploying is safe before configuring.
