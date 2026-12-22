# Dispute Digest: Short DM + DA Thread Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** The Support Team DM gets a short digest with "View more". The full per-dispute breakdown goes as a DA-bot thread in #mio-digital-assistant, where the team can @mention the DA.

**Architecture:**
- A new pure module, `src/weekly/disputeDetail.js`, holds the evidence labels, the Chargebee history reader, the signals, and the loss/wins reply text.
- `disputeDigest.js` gains:
  - `compactMessage`, for the DM;
  - `message({ invite })`, for the thread parent;
  - `threadFor` and `postThread`;
  - `sendDa`, `permalink` and `pause` as `run()` parameters;
  - `state.daPosts` and `state.daAlerted`.

**Tech stack:** Node 20, `node:test`, `@slack/web-api` (`chat.postMessage`, `chat.getPermalink`).

**Design:** `docs/plans/2026-12-22-dispute-digest-da-thread-design.md` (`bf8305b`).

**Code status:**
- The four target files were written and run on the Air in a throwaway copy on 2026-12-22, with `dates.js`, `mioStripe.js` and `billingVault.js` beside them: 78 of 78 tests pass.
- Throwaway source: `/private/tmp/claude-502/-Users-brandon-Documents-Projects/6610fc61-6810-464b-9119-43dab3f1adfa/scratchpad/dd3/` (`disputeDetail.js`, `disputeDetail.test.js`, `disputeDigest.js`, `disputeDigest.test.js`).
- Once Task 1 lands, the branch `dispute-da-thread` is the durable copy.

---

## Ground rules

These are the same as the earlier dispute digest plans:
- **The live tree** `~/mio-da-server` (the 08:00 job runs from it) is touched only in Task 4, after Brandon OKs the preview.
- **Work in a worktree** on its own branch, with `.env`, `node_modules` and `data` linked in.
- **Commit only these files, by explicit path:** `src/weekly/disputeDetail.js`, `src/weekly/disputeDetail.test.js`, `src/weekly/disputeDigest.js`, `src/weekly/disputeDigest.test.js`.
- **End each commit message** with `Co-Authored-By: claude-flow <ruv@ruv.net>`.
- **Never** run the CLI except with `--dry` or `--dm`. Never kickstart launchd. Never push.

---

### Task 1: Land the code on a worktree branch

1. **Create the worktree:**
   ```bash
   ssh mio-air-ts 'mkdir -p ~/mio-da-server-wt && cd ~/mio-da-server && git worktree add ~/mio-da-server-wt/da-thread -b dispute-da-thread && cd ~/mio-da-server-wt/da-thread && ln -s ~/mio-da-server/.env .env && ln -s ~/mio-da-server/node_modules node_modules && ln -s ~/mio-da-server/data data'
   ```
2. **Commit A, the detail module and its tests.** Copy `disputeDetail.js` and `disputeDetail.test.js` into `src/weekly/`, run `node --test src/weekly/disputeDetail.test.js` (expect 6/6), and commit `feat(dispute digest): per-dispute breakdown module`.
3. **Commit B, the digest changes.** Copy `disputeDigest.js` and `disputeDigest.test.js` in, run both test files (expect 78/78) and the full `npm test` (0 fail), then commit `feat(dispute digest): short DM with View more; full breakdown thread in #mio-digital-assistant`.

### Task 2: Two-stage review (spec, then quality)

Dispatch a reviewer on `git diff <main HEAD> dispute-da-thread` against the design. Fix its findings on the branch, and have it re-check them.

### Task 3: Dry run, then the DM preview for Brandon

1. **Dry run from the worktree:** `--dry --to-date`. Check the reply text and confirm there are no warnings. It sends nothing.
2. **Preview:** `--dm --to-date`. That posts the parent and thread to Brandon's DM, then the short version with View more pointing at that thread.
3. **Ask Brandon** to @mention the DA in the preview thread with one real question.

### Task 4: Go live, only after Brandon's OK

1. **Copy the 4 files** into the live tree, run the tests there, and commit by explicit path.
2. **Run `--dry --to-date`** from the live tree.
3. **Remove the worktree:** `unlink` the links, run `git worktree remove`, then `rmdir`. Keep the branch.
4. **Update memory:** `project_stripe_dispute_digest.md`.
