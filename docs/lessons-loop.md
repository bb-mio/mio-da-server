# Lessons Loop — turning in-thread corrections into standing guidance

Status: **Phase 1 shipped 2026-08-20.** Owner: Brandon.

## Principle

A correction is captured raw, **distilled** into one general sentence, **confirmed by a
human** before it is ever active, then **injected** into future runs by scope. Nothing
becomes standing guidance from a single unreviewed correction — that gate is what keeps a
wrong correction from silently poisoning every future run (we have been burned by exactly
one: a false "impersonation works cross-team" claim written into instructions unverified).

This mirrors the one learning loop that already works here — the spam corpus
(`spam_marks`/`spam_signals`): human-marked, written, and read back into future decisions.

## Pipeline: Capture → Distill → Confirm → Store → Inject

### 1. Capture
- **`va_add_ctx` ("Add context and re-run")** — the added context IS a correction.
  Captured: `{original prompt, added context, thread, author}`.
- **`@Membership.io Digital Assistant remember: <X>`** — an explicit "teach it this"
  lever. Unambiguous, zero inference.
- Phase 2: a 👎 button on drafts; optional auto-detection of correction-language replies
  (deliberately deferred — too noisy).

### 2. Distill (the anti-noise step)
A cheap **Haiku** spawn with a strict prompt: *"Write ONE general sentence a support agent
should remember next time + 3–5 topic tags + scope (desk/engineer/both). Reply SKIP if too
ticket-specific to generalize."* SKIP is expected and healthy — most per-ticket context
should not generalize. Only non-SKIP proceeds. An explicit `remember:` that distills to
SKIP is still stored near-verbatim (the human asked for it).

Dedup at distill time: a near-identical active/pending lesson is **reinforced**
(`reinforced++`) instead of duplicated — the `spam_signals ON CONFLICT count++` pattern.

### 3. Confirm (human gate — non-negotiable)
A card posts to **#mio-da**:
`📚 New lesson: "<sentence>"  tags: […]  scope: desk  [Keep] [Edit] [Discard]`.
Only **Keep** sets `status=active`. Edit opens a modal. Discard retires it. Until Keep, a
`pending` lesson is never injected.

### 4. Store — `lessons` table in `state.db`
```
lessons(
  id, ts, author, source,        -- add_ctx | remember | thumbs_down
  scope,                         -- desk | engineer | both
  tags,                          -- csv, for retrieval
  lesson,                        -- the one-sentence standing guidance
  source_thread, status,         -- pending | active | retired
  reinforced, applied_count      -- telemetry
)
```

### 5. Inject (read-back)
At prompt-build time (`buildPrompt`/`buildAskPrompt` for desk + deep; `engineerRunner` for
the engineer lane) pull `activeLessons(scope)` and inject a bounded block:
*"STANDING LESSONS (learned from past corrections — apply when relevant): …"*.

**Wholesale while small.** Include the whole active list (scope-filtered) until it crosses
~30, exactly like spam reads its last 300 marks. Tag-overlap retrieval is added only when
volume warrants — no embeddings at MVP. `applied_count` bumps when a lesson is injected, so
dead lessons can be found and pruned.

## Governance
- **Scope separation** — desk lessons never enter an engineer investigation, and vice-versa.
- **Retire/edit** — Discard on the card retires; Phase 2 adds a `/da-lessons` review list.
- **Provenance + absolute dates** on every lesson → a bad one is traceable to its thread.

## Failure modes → mitigation
- Wrong lesson poisons runs → **Keep-gate + retire + scope**.
- Prompt bloat → **bounded list, wholesale-only-while-small**.
- Over-generalization → **distiller SKIPs** too-specific corrections.
- Staleness → **dating + review**; retire lessons tied to since-fixed bugs.

## Build phases
- **Phase 1 (shipped):** `lessons` table + helpers (`store.js`); Haiku distiller +
  injection + card blocks (`lessons.js`); capture in `va_add_ctx_submit` and the
  `@DA remember:` branch; Keep/Edit/Discard handlers; wholesale injection in the desk +
  engineer prompt builders. Additive and `try`-wrapped — never breaks a live run.
- **Phase 2:** 👎 button + auto correction-detection; tag retrieval past ~30;
  `/da-lessons` review UI + dashboard tab; applied-telemetry pruning.
