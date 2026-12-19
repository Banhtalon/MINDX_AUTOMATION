---
trigger: always_on
description: Automated GO / HOLD / NO-GO release acceptance gate and fresh-evidence verification discipline for MINDX-AUTOMATION.
---

# Release Verification & Acceptance Gate (`GO` / `HOLD` / `NO-GO`)

Applies to both the Main Agent and Independent Reviewer (`Gemini 4 Neon (XHigh)`). **Evidence before claims, always:** never claim a change passes, is fixed, or is applied 100% without fresh command output in the current run.

## 1. Automated Gate Command
Run the automated verifier before sign-off (always isolated, 0 writes to `data/` or external systems):
- Rules/docs/internal logic: `npx tsx scripts/release-gate-verify.ts --scope core`
- Changes touching MindX LMS, Teaching, BTVN, Checkpoint, or Google Drive: `npx tsx scripts/release-gate-verify.ts --scope external --live`

## 2. Three-State Verdict Criteria
- **`NO-GO` (exit 1 — Block Release):**
  - Any failing typecheck (`tsc --noEmit --incremental false`), build, contract test, or regression test.
  - Any security/PII leak (in client code or `tests/fixtures/mindx-real/`), non-route export in `src/app/api/**/route.ts`, missing YAML frontmatter on `.agents/rules/*.md`, or SHA-256 drift on protected real data files (`data/mindx_bot.db`, `data/running_classes.json`, `data/config/lms_class_ids.json`, `playwright-auth/*`).
  - Any open P0/P1/P2 finding.
- **`HOLD` (exit 2 — Do Not Declare Complete / Ready):**
  - All local checks pass, **but critical verification evidence is missing**, including:
    - An external-integration change (`--scope external`) where `--live` read-only verification was skipped or could not run (expired session, offline network, missing credentials).
    - Missing/stale real anonymized fixture coverage for the touched external surface.
    - Unverified rule/skill loading in a fresh session + Independent Reviewer after editing rules/skills.
  - **Hard Rule:** NEVER upgrade `HOLD` to `GO` by assumption or mock-only tests. Report exact missing evidence to the Owner.
- **`GO` (exit 0 — Ready to Release):**
  - Fresh current-run gate passes all required checks (`0` failures, `0` missing critical evidence), protected real-data SHA-256 intact, real anonymized fixture contracts pass, live read-only canary passes (for external changes), and Independent Reviewer (`Gemini 4 Neon (XHigh)`) confirms `VERDICT: GO`.
