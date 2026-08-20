---
name: "Jira Audit"
description: "Audit membership.io V2 Jira (SRCH-) tickets to recommend keep-open vs close, with hard evidence. Use when asked to triage/audit/clean up the SRCH backlog, decide open-vs-close, find stale tickets, or verify whether a ticket's bug is actually fixed. Runs a 3-stage pipeline: desk-triage scoring (age, reporters, customer value, workaround comments, likelihood, repro-ability), GitHub fix-history verification against the searchie repo, and live replication of ambiguous bugs via Mio DA. Produces a scored report; humans do the actual Jira transitions. Triggers: jira audit, SRCH backlog, close vs open, stale tickets, ticket triage, is this bug fixed, verify ticket."
---

# Jira Audit

Recommend which membership.io **SRCH** (V2 Jira) tickets should stay open vs be closed, backed by evidence, not comments. Built from a real audit of the 155-open SRCH backlog. The engine is: **desk-triage to shortlist, GitHub to verify a claimed fix, live replication to break ties.** You produce a report; a human does the Jira transitions.

## Non-negotiable rules (these are why the audit is trustworthy)

1. **A Jira comment is never proof.** The SRCH backlog is full of `mio-smith` / "Asim G" bot comments that read "✅ Analysis / fix plan / resolved" but are **AI analyses, not merged fixes**. And human comments go stale (a "still happening" note can be 3 months old). Verify every close against git history, and re-replicate anything ambiguous.
2. **A code read is not proof either.** The front-end can *look* fixed (e.g. a `[Deleted member]` fallback exists) while the bug is live because the API sends `null` and the fallback never fires. When in doubt, **replicate it live**.
3. **Fixes land under a DIFFERENT ticket key.** SRCH-6389's fix shipped under SRCH-7365. Grepping `git log --grep=SRCH-XXXX` alone will wrongly keep fixed tickets open. Always **also match by feature/description**.
4. **The DA recommends; humans close.** No Jira writes. Output a report with evidence.
5. **"Exists in V3, close in V2" is not a blanket rule.** V2 (SRCH) is still live prod. Flag V3-superseded as its own bucket for a human, do not auto-close.

## Data sources & auth

| Source | How | Notes |
|---|---|---|
| **Jira** | `JiraReader/.env` → `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | Use `/rest/api/3/search/jql` (paginate via `nextPageToken`) and `/rest/api/3/search/approximate-count`. The old `/search` is **410 GONE**. Load `.env` with `dotenv_values("JiraReader/.env")` (bare `load_dotenv()` can assert-fail in this env). |
| **GitHub** | `gh` CLI (account `bb-mio`), org `searchie-inc`, main repo `searchie` (PHP/Laravel + Vue monolith) | `gh search` indexing is **unreliable** here (repo was migrated from Bitbucket, ticket keys live in branch names). Use a **blobless clone + `git log --all --grep`** instead. |
| **Live repro** | The **`/mio-da`** skill (membership.io internal API, impersonation, sandboxes) | For actually reproducing a bug. Reuse its tokens/sandboxes and tooling gotchas. |
| **Customer value** | HubSpot API (`HubSpotReader/.env`; key also in `~/.claude/CLAUDE.md`) | Only ~12% of SRCH tickets name a customer; look them up only for those. |

## The scoring rubric (Adam's criteria)

Weight each ticket by: **age** (>1 month is typically cut), **how many report it** (duplicate/linked issues + watchers, usually low), **reporter is a high-value customer**, **a proven fix/workaround in comments**, **likelihood the issue happens**, and **does it still reproduce**. 

⚠️ **Tune to the data.** In the real SRCH backlog, ~85% of tickets are filed by **internal QA** (Jake Arabski, Claudiu Nicula, Will McArthur, Jamal Naqvi, Milan, Marcus Cohoon), so "reporter count" and "customer value" are weak/absent for most. The load-bearing signals are **age**, **comment-mined resolution**, and **live repro**.

## Pipeline

### Stage 1 — Pull + desk-triage (fast, all tickets)
`scripts/jira_pull.py` pulls all open SRCH tickets (`project = SRCH AND statusCategory != Done`), enriches each with age, status, type, priority, watcher/link/comment counts, extracted customer emails, and workaround-keyword hits, then writes a scored CSV. Provisional buckets:
- **CLOSE** — comment shows resolved/can't-repro/duplicate, OR stale + low-priority + ≤1 watcher + no named customer.
- **KEEP** — In Progress/Review/Design, high-priority, or active recent work.
- **NEEDS-REPRO** — a bug with no resolution on file → Stage 3.
- **NEEDS-HUMAN** — names a customer (value lookup) or ambiguous.

### Stage 2 — GitHub fix-history verification (cheap, decisive)
For every CLOSE-candidate and every "resolved"-comment ticket, confirm a **real merged fix**:
```bash
# once: blobless clone (history only, ~seconds, ~1000 branches)
git clone --filter=blob:none --no-checkout https://github.com/searchie-inc/searchie.git srch_repo
cd srch_repo
git log --all  --oneline --grep="SRCH-XXXX"   # any branch mentions it?
git log origin/master --oneline --grep="SRCH-XXXX"  # merged to master?
git branch -r | grep -i SRCH-XXXX               # unmerged ticket branch = work started, not shipped
```
Then **also match by feature** (the fix may be under another key): grep master for the feature/root-cause terms (`git log origin/master -i --grep="magic.link"`), and read the actual component/service on master with `git show origin/master:path` (tree names are free in a blobless clone via `git ls-tree`). `scripts/verify_github.sh SRCH-XXXX [SRCH-YYYY ...]` automates the per-key part.

### Stage 3 — Live replication (for KEEP/NEEDS-REPRO/anything ambiguous)
Reproduce with **`/mio-da`**: create throwaway members, drive the real flow in a sandbox hub, hit the member-facing API, observe. This is the tie-breaker that a comment or code read can't give. Not everything is reproducible headlessly (native-app + Safari/WebKit issues need the **iOS Simulator** — see `docs/apple-simulator.md`). Say plainly what needs a device rather than guessing a verdict.

### Stage 4 — Report
One row per ticket: `key | summary | age | status | verdict | how-verified | evidence (PR/commit/repro) | confidence`. Verdicts: **CLOSE (fixed / wontfix / abandoned)**, **KEEP (confirmed live)**, **KEEP (needs device)**, **NEEDS-HUMAN**. Deliver as CSV → Google Sheet or a hosted report. Lead with the confirmed closes (evidence attached) so they're drop-in for whoever transitions them.

## What the real audit found (worked example, 10 "fastest-win" tickets)
Comment-keyword triage would have closed all 10. Verification flipped 4: **6 genuinely closeable** (6384 epic delivered, 6823 external wontfix, 3895 abandoned design, 6389 fixed-under-SRCH-7365, 5967/5982 price-format fixed on master), and **4 keep** — 7243 (live-reproduced: deleted-member API returns `null`, FE breaks), 7609 (live-reproduced: native hub-dup is 14.4s/182 nodes synchronous → 500 on large hubs), 5359 + 6278 (no fix, need iOS Simulator). ~40% of the "easy" pile was mislabeled by comments alone, in both directions.

## Scripts
- `scripts/jira_pull.py` — pull + enrich + score all open SRCH tickets → CSV + bucket summary.
- `scripts/verify_github.sh` — blobless clone (once) + git-log verify a list of ticket keys against master + all branches.

## See also
- `docs/apple-simulator.md` — iOS Simulator setup for WebKit/Safari/iPhone tickets (`xcodes` install, `simctl` harness). Parked but scoped.
- `/mio-da` skill — the live-repro toolkit (tokens, impersonation, sandboxes, tooling gotchas like `curl -g`, hit the hub subdomain, `/usr/bin/curl`).
