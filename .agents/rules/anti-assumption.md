---
trigger: always_on
description: MindX Automation anti-assumption discipline for external integrations (LMS, Teaching, Google Drive), harmonized with Ponytail and non-negotiable data/security guardrails.
---

# Anti-Assumption Guardrails (MINDX-AUTOMATION)

Extends the global Karpathy + Superpowers guardrails with MindX-specific external-system evidence rules. Keep `.agents/skills/ponytail/` intact for minimal-diff scoping and caller-impact analysis; never contradict `AGENTS.md`.

1. **Business vs. Technical Assumptions:**
   - **Business/pedagogical choices** (teacher UX, Zalo/comment wording, rubric/policy tradeoffs): surface concisely in plain Vietnamese and ask the Owner before implementing.
   - **Technical & external-system facts** (LMS Firebase JWTs, GraphQL schemas/caps, MUI DOM selectors, Checkpoint/Demo scoring, BTVN statuses, Teaching HTML/cookies, Google Drive receipts): NEVER ask the Owner to guess and NEVER guess silently — check `MINDX_LIVE_CONTRACTS.md`, `tests/fixtures/mindx-real/`, source callers, or run a 100% read-only isolated probe first.

2. **External Mock Discipline:**
   - NEVER invent synthetic happy-path mock payloads to "prove" an unverified assumption about MindX LMS, Teaching, or Google Drive. Ground external shapes in verified specs, live read-only captures, or anonymized real fixtures under `tests/fixtures/mindx-real/`.
   - Synthetic malformed, adversarial, timeout, conflict, and fault payloads ARE explicitly encouraged to test error handling, boundary validation, and fail-closed safety.

3. **Non-Negotiable Safety Red Line (Never Cut for Simplicity):**
   - Never weaken or remove: PII anonymization (`STUDENT_01`), `127.0.0.1` + Path Allowlist (and `sessionToken` on Student Portal), single Playwright Persistent Context + `SequentialTaskQueue`, Read-after-Write verification, duplicate-write protection (`postForm`, SPCK, grades), SHA-256 `contentHash` / optimistic `draftVersion` CAS / approval locks, Checkpoint LT/TH untouched protection, or real `data/` SHA-256 preservation.

4. **Root Cause & Regression Discipline:**
   - Before fixing a live MindX bug, reproduce or capture the real failing shape (anonymized), add it to `tests/fixtures/mindx-real/` + `scripts/test-real-fixtures-contract.ts`, confirm RED → GREEN, and update `MINDX_LIVE_CONTRACTS.md`.
