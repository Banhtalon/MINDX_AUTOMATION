/**
 * Automated Release Verification & Acceptance Gate (`GO` / `HOLD` / `NO-GO`).
 *
 * Strictly isolated & 100% READ-ONLY against protected real data and live MindX services:
 * - Exit 0 => VERDICT: GO   (all required checks passed with fresh evidence, 0 SHA-256 drift)
 * - Exit 2 => VERDICT: HOLD (all local checks passed, but critical evidence is missing)
 * - Exit 1 => VERDICT: NO-GO (any check failed, security/PII leak, frontmatter invalid, tampered proof, or data drift)
 *
 * Usage:
 *   npx tsx scripts/release-gate-verify.ts --scope core
 *   npx tsx scripts/release-gate-verify.ts --scope rules --rule-evidence <tmp-json>
 *   npx tsx scripts/release-gate-verify.ts --scope external --live
 *   npx tsx scripts/release-gate-verify.ts --scope all --live --rule-evidence <tmp-json>
 *   npx tsx scripts/release-gate-verify.ts --scope auto --live --rule-evidence <tmp-json>
 */
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  FixtureEnvelope,
  REQUIRED_REAL_FIXTURE_FILES,
  collectLocalForbiddenLiterals,
  scanFixtureTextForLeaks,
} from "./lib/fixture-sanitizer";
import {
  RuleLoadingEvidenceArtifact,
  computeRuleEvidenceDigest,
} from "./probe-rule-loading";

export type GateScope = "rules" | "core" | "external" | "all" | "auto";
export type ResolvedGateScope = "rules" | "core" | "external" | "all";
export type CheckStatus = "PASS" | "HOLD" | "FAIL";
export type ReleaseVerdict = "GO" | "HOLD" | "NO-GO";

export interface GateCheckResult {
  id: string;
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface ReleaseGateReport {
  verdict: ReleaseVerdict;
  exitCode: 0 | 1 | 2;
  scope: GateScope;
  resolvedScope: ResolvedGateScope;
  liveRequested: boolean;
  ruleEvidencePath: string | null;
  timestamp: string;
  checks: GateCheckResult[];
  missingEvidence: string[];
  failures: string[];
}

export const ALLOWED_NEXT_ROUTE_EXPORTS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "dynamic",
  "dynamicParams",
  "revalidate",
  "fetchCache",
  "runtime",
  "preferredRegion",
  "maxDuration",
]);

export const PROTECTED_REAL_FILES = [
  "data/mindx_bot.db",
  "data/mindx_bot.db-wal",
  "data/mindx_bot.db-shm",
  "data/running_classes.json",
  "data/config/lms_class_ids.json",
  "data/config/grading_rubrics.json",
  "playwright-auth/lms_token_admin.json",
  ".agents/skills/ponytail/SKILL.md",
];

export const CLIENT_SECRET_TOKENS = [
  "TEACHING_PASSWORD",
  "LMS_PASSWORD",
  "ADMIN_LMS_PASSWORD",
  "ADMIN_TEACHING_PASSWORD",
  "GEMINI_API_KEY",
  "SMTP_PASSWORD",
  "SMTP_USERNAME",
  "ADMIN_EMAIL_TRIAL_TO",
  "ADMIN_EMAIL_MANAGER_ALLOWLIST",
];

export const CORE_ISOLATED_TEST_SUITES = [
  "scripts/test-sqlite-backup-restore.ts",
  "scripts/test-teaching-bcnb-v2-14col.ts",
  "scripts/test-admin-teacher-identity-delta-csv.ts",
  "scripts/test-admin-auto-sync-scheduler.ts",
  "scripts/test-admin-email-and-scheduler.ts",
  "scripts/test-google-form-roster-and-submitter.ts",
  "scripts/test-google-form-quick.ts",
] as const;

const REQUIRED_WORKSPACE_RULES = [
  "anti-assumption.md",
  "release-verification.md",
  "team-workflow.md",
  "graphify.md",
];

const MAX_FIXTURE_AGE_DAYS = 30;
const MAX_RULE_EVIDENCE_AGE_HOURS = 24;
const FUTURE_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;

export function computeVerdictFromChecks(checks: GateCheckResult[]): {
  verdict: ReleaseVerdict;
  exitCode: 0 | 1 | 2;
  failures: string[];
  missingEvidence: string[];
} {
  const failures = checks.filter((c) => c.status === "FAIL").map((c) => `${c.id}: ${c.detail}`);
  const missingEvidence = checks
    .filter((c) => c.status === "HOLD")
    .map((c) => `${c.id}: ${c.detail}`);

  if (failures.length > 0) {
    return { verdict: "NO-GO", exitCode: 1, failures, missingEvidence };
  }
  if (missingEvidence.length > 0) {
    return { verdict: "HOLD", exitCode: 2, failures, missingEvidence };
  }
  return { verdict: "GO", exitCode: 0, failures, missingEvidence };
}

export function detectRequiredScopeFromPaths(changedPaths: string[]): {
  needsExternal: boolean;
  needsRules: boolean;
  requiredScope: ResolvedGateScope;
  externalHits: string[];
  ruleHits: string[];
} {
  const externalHits: string[] = [];
  const ruleHits: string[] = [];
  for (const raw of changedPaths) {
    const p = String(raw || "").trim().replace(/\\/g, "/");
    if (!p) continue;
    if (
      p.startsWith(".agents/rules/") ||
      p.startsWith(".agents/skills/") ||
      p === "AGENTS.md" ||
      p === "GEMINI.md"
    ) {
      ruleHits.push(p);
    }
    if (
      p.startsWith("src/lib/lms/") ||
      p.startsWith("src/lib/teaching/") ||
      p.startsWith("src/lib/playwright/") ||
      p.startsWith("src/lib/homework/") ||
      p.startsWith("src/lib/checkpoint/") ||
      p.startsWith("src/lib/admin-center/") ||
      p.startsWith("src/lib/gxgames/") ||
      p.startsWith("src/lib/google-form/") ||
      p.startsWith("src/app/api/google-form/") ||
      p.startsWith("tests/fixtures/mindx-real/") ||
      p === "MINDX_LIVE_CONTRACTS.md"
    ) {
      externalHits.push(p);
    }
  }
  const needsExternal = externalHits.length > 0;
  const needsRules = ruleHits.length > 0;
  const requiredScope: ResolvedGateScope =
    needsExternal && needsRules
      ? "all"
      : needsExternal
        ? "external"
        : needsRules
          ? "rules"
          : "core";
  return { needsExternal, needsRules, requiredScope, externalHits, ruleHits };
}

export interface GitChangedPathsResult {
  ok: boolean;
  paths: string[];
  error?: string;
}

export function inspectGitChangedPaths(repoRoot: string): GitChangedPathsResult {
  try {
    const statusRes = spawnSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (statusRes.status !== 0) {
      const errMsg = (statusRes.stderr || statusRes.stdout || "git status failed").trim();
      return { ok: false, paths: [], error: errMsg.slice(0, 180) };
    }
    const pathSet = new Set<string>();
    for (const line of (statusRes.stdout || "").split(/\r?\n/)) {
      if (line.length < 4) continue;
      const body = line.slice(3).trim();
      const arrowIdx = body.indexOf(" -> ");
      const target = (arrowIdx >= 0 ? body.slice(arrowIdx + 4) : body).replace(/^"|"$/g, "");
      if (target) pathSet.add(target);
    }

    // Also include unpushed committed changes (`@{u}...HEAD`) so clean-tree checks right after commit still catch external/rule edits
    const upstreamRes = spawnSync("git", ["diff", "--name-only", "@{u}...HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (upstreamRes.status === 0 && upstreamRes.stdout) {
      for (const line of upstreamRes.stdout.split(/\r?\n/)) {
        const clean = line.trim().replace(/^"|"$/g, "");
        if (clean) pathSet.add(clean);
      }
    }

    return { ok: true, paths: Array.from(pathSet) };
  } catch (err: any) {
    return { ok: false, paths: [], error: String(err?.message || err).slice(0, 180) };
  }
}

export function evaluateScopeAlignment(
  requestedScope: GateScope,
  changedPathsOrGit: string[] | GitChangedPathsResult
): { resolvedScope: ResolvedGateScope; check: GateCheckResult } {
  const gitInfo: GitChangedPathsResult = Array.isArray(changedPathsOrGit)
    ? { ok: true, paths: changedPathsOrGit }
    : changedPathsOrGit;

  if (!gitInfo.ok) {
    if (requestedScope === "all") {
      return {
        resolvedScope: "all",
        check: {
          id: "GATE-00",
          name: "Git Diff Scope Alignment",
          status: "PASS",
          detail: `Git diff unavailable (${gitInfo.error || "error"}), but caller explicitly requested maximal --scope all.`,
        },
      };
    }
    return {
      resolvedScope: requestedScope === "auto" ? "all" : requestedScope,
      check: {
        id: "GATE-00",
        name: "Git Diff Scope Alignment",
        status: "HOLD",
        detail: `Git diff inspection failed (${gitInfo.error || "unknown error"}); refusing to assume --scope ${requestedScope} is sufficient. Repair git or pass --scope all --live --rule-evidence <path>.`,
      },
    };
  }

  const changedPaths = gitInfo.paths;
  const detected = detectRequiredScopeFromPaths(changedPaths);
  if (requestedScope === "auto") {
    return {
      resolvedScope: detected.requiredScope,
      check: {
        id: "GATE-00",
        name: "Git Diff Scope Alignment",
        status: "PASS",
        detail: `Auto-resolved scope='${detected.requiredScope}' from ${changedPaths.length} working-tree/unpushed path(s).`,
      },
    };
  }

  const missingScopes: string[] = [];
  if (detected.needsExternal && requestedScope !== "external" && requestedScope !== "all") {
    missingScopes.push(
      `external changes (${detected.externalHits.slice(0, 3).join(", ")}) require --scope external --live (or --scope all --live)`
    );
  }
  if (detected.needsRules && requestedScope !== "rules" && requestedScope !== "all") {
    missingScopes.push(
      `rule/skill changes (${detected.ruleHits.slice(0, 3).join(", ")}) require --scope rules --rule-evidence <path> (or --scope all)`
    );
  }

  if (missingScopes.length > 0) {
    return {
      resolvedScope: requestedScope,
      check: {
        id: "GATE-00",
        name: "Git Diff Scope Alignment",
        status: "HOLD",
        detail: `Scope '${requestedScope}' under-covers working-tree/unpushed changes: ${missingScopes.join("; ")}`,
      },
    };
  }
  return {
    resolvedScope: requestedScope,
    check: {
      id: "GATE-00",
      name: "Git Diff Scope Alignment",
      status: "PASS",
      detail: `Requested scope '${requestedScope}' covers detected working-tree/unpushed impact (${detected.requiredScope}).`,
    },
  };
}

export function parseYamlFrontmatter(raw: string): Record<string, string> | null {
  const normalized = raw.replace(/^\uFEFF/, "");
  const m = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  const block = m[1];
  const out: Record<string, string> = {};
  let currentKey = "";
  for (const line of block.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      currentKey = kv[1].trim();
      out[currentKey] = kv[2].trim();
    } else if (currentKey && /^\s+/.test(line)) {
      out[currentKey] = `${out[currentKey]} ${line.trim()}`.trim();
    }
  }
  return out;
}

async function checkGlobalPluginEnabledViaLsRpc(repoRoot: string): Promise<{
  checked: boolean;
  disabled?: boolean;
  discovered?: boolean;
}> {
  const lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!lsAddress || !csrfToken) return { checked: false };
  try {
    const workspaceUri =
      "file:///" + encodeURI(repoRoot.replace(/\\/g, "/").replace(/^\/+/, ""));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(
        `http://${lsAddress}/exa.language_server_pb.LanguageServerService/GetAllPlugins`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-codeium-csrf-token": csrfToken,
          },
          body: JSON.stringify({ workspaceUris: [workspaceUri] }),
          signal: controller.signal,
        }
      );
      if (!res.ok) return { checked: false };
      const json: any = await res.json();
      const target = (Array.isArray(json?.plugins) ? json.plugins : []).find(
        (p: any) => p?.name === "karpathy-engineering-guardrails"
      );
      return {
        checked: true,
        discovered: Boolean(target),
        disabled: Boolean(target?.disabled),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { checked: false };
  }
}

export function validateRuleAndSkillConfig(
  repoRoot: string,
  globalPluginDir: string
): GateCheckResult {
  const issues: string[] = [];

  // 1. Workspace rules (.agents/rules/*.md)
  const rulesDir = path.join(repoRoot, ".agents", "rules");
  if (!fs.existsSync(rulesDir)) {
    issues.push("Missing .agents/rules directory");
  } else {
    const ruleFiles = fs.readdirSync(rulesDir).filter((f) => f.endsWith(".md"));
    for (const reqRule of REQUIRED_WORKSPACE_RULES) {
      if (!ruleFiles.includes(reqRule)) {
        issues.push(`Missing required workspace rule .agents/rules/${reqRule}`);
      }
    }
    for (const f of ruleFiles) {
      const content = fs.readFileSync(path.join(rulesDir, f), "utf8");
      const fm = parseYamlFrontmatter(content);
      if (!fm) {
        issues.push(`.agents/rules/${f} is missing YAML frontmatter`);
        continue;
      }
      if (fm.trigger !== "always_on" && fm.trigger !== "model_decision" && fm.trigger !== "glob") {
        issues.push(`.agents/rules/${f} has invalid/missing trigger ('${fm.trigger || ""}')`);
      }
      if (REQUIRED_WORKSPACE_RULES.includes(f) && fm.trigger !== "always_on") {
        issues.push(`.agents/rules/${f} must have trigger: always_on`);
      }
      if (!fm.description || fm.description.length < 10) {
        issues.push(`.agents/rules/${f} has missing/short description`);
      }
    }
  }

  // 2. Workspace skills (.agents/skills/*/SKILL.md)
  const skillsDir = path.join(repoRoot, ".agents", "skills");
  if (!fs.existsSync(skillsDir)) {
    issues.push("Missing .agents/skills directory");
  } else {
    const skillDirs = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    if (!skillDirs.includes("ponytail")) {
      issues.push("Required ponytail skill directory is missing");
    }
    for (const dir of skillDirs) {
      const skillPath = path.join(skillsDir, dir, "SKILL.md");
      if (!fs.existsSync(skillPath)) {
        issues.push(`.agents/skills/${dir}/SKILL.md is missing`);
        continue;
      }
      const fm = parseYamlFrontmatter(fs.readFileSync(skillPath, "utf8"));
      if (!fm || !fm.name || !fm.description) {
        issues.push(`.agents/skills/${dir}/SKILL.md missing valid name/description frontmatter`);
      }
    }
  }

  // 3. Global Karpathy + Superpowers plugin on disk
  const pluginJsonPath = path.join(globalPluginDir, "plugin.json");
  const globalRulePath = path.join(globalPluginDir, "rules", "AGENTS.md");
  const globalSkillPath = path.join(globalPluginDir, "skills", "karpathy-guidelines", "SKILL.md");
  if (!fs.existsSync(pluginJsonPath)) {
    issues.push(`Global plugin manifest missing: ${pluginJsonPath}`);
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
      if (!parsed.name || parsed.disabled === true) {
        issues.push("Global karpathy-engineering-guardrails plugin is disabled or malformed");
      }
    } catch {
      issues.push("Global karpathy-engineering-guardrails plugin.json failed JSON parse");
    }
  }
  if (!fs.existsSync(globalRulePath)) {
    issues.push(`Global always-on rule missing: ${globalRulePath}`);
  }
  if (!fs.existsSync(globalSkillPath)) {
    issues.push(`Global karpathy-guidelines skill missing: ${globalSkillPath}`);
  } else {
    const fm = parseYamlFrontmatter(fs.readFileSync(globalSkillPath, "utf8"));
    if (!fm || fm.name !== "karpathy-guidelines" || !fm.description) {
      issues.push("Global karpathy-guidelines SKILL.md missing valid frontmatter");
    }
  }

  // 4. Live contracts ledger
  const contractsPath = path.join(repoRoot, "MINDX_LIVE_CONTRACTS.md");
  if (!fs.existsSync(contractsPath) || fs.readFileSync(contractsPath, "utf8").trim().length < 200) {
    issues.push("MINDX_LIVE_CONTRACTS.md missing or empty");
  }

  if (issues.length > 0) {
    return {
      id: "GATE-01",
      name: "Rules, Skills & Global Plugin Integrity",
      status: "FAIL",
      detail: issues.join("; "),
    };
  }
  return {
    id: "GATE-01",
    name: "Rules, Skills & Global Plugin Integrity",
    status: "PASS",
    detail:
      "All workspace rules (trigger: always_on), workspace skills (including ponytail), global Karpathy+Superpowers plugin, and MINDX_LIVE_CONTRACTS.md verified.",
  };
}

export function validateRuleLoadingEvidence(
  evidencePath: string | null | undefined,
  nowMs: number = Date.now()
): GateCheckResult {
  const cleanPath = String(evidencePath || "").trim();
  if (!cleanPath) {
    return {
      id: "GATE-07",
      name: "Fresh-Session Rule & Skill Loading Evidence",
      status: "HOLD",
      detail:
        "Missing verifiable rule-loading evidence: run `npx tsx scripts/probe-rule-loading.ts --out <tmp-json>` and pass `--rule-evidence <tmp-json>`.",
    };
  }
  if (!fs.existsSync(cleanPath)) {
    return {
      id: "GATE-07",
      name: "Fresh-Session Rule & Skill Loading Evidence",
      status: "FAIL",
      detail: `Rule-loading evidence file not found: ${cleanPath}`,
    };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(cleanPath, "utf8")) as RuleLoadingEvidenceArtifact;
    if (!parsed || parsed.schemaVersion !== 1 || !parsed.digestSha256) {
      return {
        id: "GATE-07",
        name: "Fresh-Session Rule & Skill Loading Evidence",
        status: "FAIL",
        detail: "Malformed rule-loading evidence artifact (missing schemaVersion=1 or digestSha256).",
      };
    }

    const { digestSha256, ...body } = parsed;
    const expectedDigest = computeRuleEvidenceDigest(body);
    if (digestSha256 !== expectedDigest) {
      return {
        id: "GATE-07",
        name: "Fresh-Session Rule & Skill Loading Evidence",
        status: "FAIL",
        detail: "Rule-loading evidence digest mismatch (tampered or hand-edited artifact).",
      };
    }

    const verifiedMs = Date.parse(parsed.verifiedAt || "");
    if (Number.isNaN(verifiedMs)) {
      return {
        id: "GATE-07",
        name: "Fresh-Session Rule & Skill Loading Evidence",
        status: "FAIL",
        detail: "Invalid verifiedAt timestamp in rule-loading evidence.",
      };
    }
    if (verifiedMs > nowMs + FUTURE_TIMESTAMP_SKEW_MS) {
      return {
        id: "GATE-07",
        name: "Fresh-Session Rule & Skill Loading Evidence",
        status: "FAIL",
        detail: `Future-dated verifiedAt (${parsed.verifiedAt}) rejected in rule-loading evidence.`,
      };
    }
    const ageHours = (nowMs - verifiedMs) / (1000 * 60 * 60);
    if (ageHours > MAX_RULE_EVIDENCE_AGE_HOURS) {
      return {
        id: "GATE-07",
        name: "Fresh-Session Rule & Skill Loading Evidence",
        status: "HOLD",
        detail: `Rule-loading evidence is ${ageHours.toFixed(1)}h old (> ${MAX_RULE_EVIDENCE_AGE_HOURS}h); re-run scripts/probe-rule-loading.ts.`,
      };
    }

    const issues: string[] = [];
    if (!parsed.pluginRpc?.discovered || parsed.pluginRpc?.disabled || !parsed.pluginRpc?.isGlobal) {
      issues.push("pluginRpc does not confirm enabled global karpathy-engineering-guardrails");
    }
    const wsRules = new Set(parsed.workspaceProbe?.workspaceRulesConfirmed || []);
    for (const reqRule of REQUIRED_WORKSPACE_RULES) {
      if (!wsRules.has(reqRule)) issues.push(`workspaceProbe missing ${reqRule}`);
    }
    if (!parsed.workspaceProbe?.globalPluginRuleConfirmed) {
      issues.push("workspaceProbe did not confirm global plugin rule in <user_rules>");
    }
    if (
      !parsed.workspaceProbe?.skillsConfirmed?.karpathyGuidelines ||
      !parsed.workspaceProbe?.skillsConfirmed?.ponytail
    ) {
      issues.push("workspaceProbe did not confirm both karpathy-guidelines and ponytail skills");
    }
    if (
      !parsed.globalProbe?.globalPluginRuleConfirmed ||
      !parsed.globalProbe?.karpathySkillConfirmed
    ) {
      issues.push("globalProbe did not confirm global plugin rule & skill outside MINDX workspace");
    }

    if (issues.length > 0) {
      return {
        id: "GATE-07",
        name: "Fresh-Session Rule & Skill Loading Evidence",
        status: "FAIL",
        detail: `Rule-loading evidence incomplete: ${issues.join("; ")}`,
      };
    }

    return {
      id: "GATE-07",
      name: "Fresh-Session Rule & Skill Loading Evidence",
      status: "PASS",
      detail: `Verified SHA-256 fresh-session evidence (${parsed.verifiedAt}): GetAllPlugins enabled + workspace (${parsed.workspaceProbe.workspaceRulesConfirmed.length}/4 rules + global rule + skills) + global no-project probe confirmed.`,
    };
  } catch (err: any) {
    return {
      id: "GATE-07",
      name: "Fresh-Session Rule & Skill Loading Evidence",
      status: "FAIL",
      detail: `Failed to parse rule-loading evidence: ${err?.message || err}`,
    };
  }
}

function sha256File(fullPath: string): string | null {
  if (!fs.existsSync(fullPath)) return null;
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(fullPath));
  return hash.digest("hex");
}

export function snapshotProtectedHashes(repoRoot: string): Map<string, string | null> {
  const map = new Map<string, string | null>();
  const targets = new Set<string>(PROTECTED_REAL_FILES);
  const pwAuthDir = path.join(repoRoot, "playwright-auth");
  if (fs.existsSync(pwAuthDir)) {
    for (const entry of fs.readdirSync(pwAuthDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        targets.add(`playwright-auth/${entry.name}`);
      }
    }
  }
  for (const rel of targets) {
    map.set(rel, sha256File(path.join(repoRoot, rel)));
  }
  return map;
}

export function compareProtectedHashSnapshots(
  beforeHashes: Map<string, string | null>,
  afterHashes: Map<string, string | null>
): GateCheckResult {
  const allTrackedRel = new Set<string>([...beforeHashes.keys(), ...afterHashes.keys()]);
  const drifted: string[] = [];
  for (const rel of allTrackedRel) {
    const before = beforeHashes.get(rel) ?? null;
    const after = afterHashes.get(rel) ?? null;
    if (before !== after) {
      drifted.push(
        `${rel} (${before?.slice(0, 10) || "MISSING"} -> ${after?.slice(0, 10) || "MISSING"})`
      );
    }
  }
  return {
    id: "GATE-05",
    name: "Protected Real-Data SHA-256 Integrity",
    status: drifted.length === 0 ? "PASS" : "FAIL",
    detail:
      drifted.length === 0
        ? `100% SHA-256 preserved across ${allTrackedRel.size} protected real files (including SQLite -wal/-shm and all playwright-auth/*.json).`
        : `SHA-256 drift detected during verification: ${drifted.join(", ")}`,
  };
}

function walkFiles(dir: string, predicate: (filePath: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

export function auditApiRoutesAndClientSecrets(repoRoot: string): GateCheckResult {
  const issues: string[] = [];

  // 1. API routes: 0 non-route exports (including default, star, and re-export lists)
  const apiDir = path.join(repoRoot, "src", "app", "api");
  const routeFiles = walkFiles(apiDir, (p) => path.basename(p) === "route.ts");
  for (const rf of routeFiles) {
    const content = fs.readFileSync(rf, "utf8");
    const rel = path.relative(repoRoot, rf).replace(/\\/g, "/");
    for (const m of content.matchAll(
      /^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_]+)/gm
    )) {
      if (!ALLOWED_NEXT_ROUTE_EXPORTS.has(m[1])) {
        issues.push(`${rel}: disallowed non-route export '${m[1]}'`);
      }
    }
    if (/^export\s+default\b/m.test(content)) {
      issues.push(`${rel}: disallowed 'export default' in Next.js App Router route.ts`);
    }
    if (/^export\s+\*/m.test(content)) {
      issues.push(`${rel}: disallowed 'export *' in Next.js App Router route.ts`);
    }
    for (const m of content.matchAll(/^export\s+(?!type\b)\{([^}]+)\}/gm)) {
      const specs = m[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const spec of specs) {
        if (/^type\s+/.test(spec)) continue;
        const asParts = spec.split(/\s+as\s+/i);
        const exportedName = (asParts[1] || asParts[0] || "").trim();
        if (exportedName && !ALLOWED_NEXT_ROUTE_EXPORTS.has(exportedName)) {
          issues.push(`${rel}: disallowed non-route export '${exportedName}'`);
        }
      }
    }
  }

  // 2. Client files: 0 sensitive env secret tokens or forbidden process.env secret accesses
  const srcDir = path.join(repoRoot, "src");
  const tsFiles = walkFiles(srcDir, (p) => p.endsWith(".ts") || p.endsWith(".tsx"));
  let clientCount = 0;
  const knownClientSecrets = new Set<string>(CLIENT_SECRET_TOKENS);
  const processEnvAccessRe =
    /\bprocess\.env(?:\.\s*([A-Z0-9_]+)|\[\s*["']([A-Z0-9_]+)["']\s*\])/g;
  const forbiddenDynamicEnvRe =
    /^(?:SMTP_[A-Z0-9_]+|ADMIN_EMAIL_[A-Z0-9_]+|MINDX_PASSWORD|[A-Z0-9_]*(?:PASSWORD|API_KEY))$/;
  for (const tf of tsFiles) {
    const content = fs.readFileSync(tf, "utf8");
    const head = content.slice(0, 200);
    if (!/["']use client["']/.test(head)) continue;
    clientCount++;
    const rel = path.relative(repoRoot, tf).replace(/\\/g, "/");
    const reportedKeys = new Set<string>();
    for (const secret of CLIENT_SECRET_TOKENS) {
      if (content.includes(secret)) {
        reportedKeys.add(secret);
        issues.push(`${rel}: client file references sensitive env key '${secret}'`);
      }
    }
    for (const m of content.matchAll(processEnvAccessRe)) {
      const envKey = String(m[1] || m[2] || "").trim();
      if (!envKey || reportedKeys.has(envKey) || knownClientSecrets.has(envKey)) continue;
      if (forbiddenDynamicEnvRe.test(envKey)) {
        reportedKeys.add(envKey);
        issues.push(`${rel}: client file accesses sensitive process.env key '${envKey}'`);
      }
    }
  }

  if (issues.length > 0) {
    return {
      id: "GATE-03",
      name: "Static Security & API Route Export Audit",
      status: "FAIL",
      detail: issues.join("; "),
    };
  }
  return {
    id: "GATE-03",
    name: "Static Security & API Route Export Audit",
    status: "PASS",
    detail: `${routeFiles.length} API routes (0 non-route exports) & ${clientCount} client files (0 secret leaks).`,
  };
}

export function auditFixtureVault(
  repoRoot: string,
  scope: ResolvedGateScope,
  nowMs: number = Date.now()
): GateCheckResult {
  const fixtureDir = path.join(repoRoot, "tests", "fixtures", "mindx-real");
  const localForbidden = collectLocalForbiddenLiterals(repoRoot);
  const failures: string[] = [];
  const staleWarnings: string[] = [];

  for (const fileName of REQUIRED_REAL_FIXTURE_FILES) {
    const full = path.join(fixtureDir, fileName);
    if (!fs.existsSync(full)) {
      failures.push(`Missing fixture ${fileName}`);
      continue;
    }
    const raw = fs.readFileSync(full, "utf8");
    const leaks = scanFixtureTextForLeaks(fileName, raw, localForbidden);
    if (leaks.length > 0) {
      failures.push(`PII/secret leak in ${fileName}: ${leaks.map((l) => l.rule).join(",")}`);
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as FixtureEnvelope;
      if (parsed.schemaVersion !== 1 || parsed.anonymized !== true) {
        failures.push(`Invalid fixture metadata in ${fileName}`);
      }
      const harvestedMs = Date.parse(parsed.harvestedAt || "");
      if (Number.isNaN(harvestedMs)) {
        failures.push(`Invalid harvestedAt in ${fileName}`);
      } else if (harvestedMs > nowMs + FUTURE_TIMESTAMP_SKEW_MS) {
        failures.push(`Future-dated harvestedAt (${parsed.harvestedAt}) in ${fileName}`);
      } else {
        const ageDays = (nowMs - harvestedMs) / (1000 * 60 * 60 * 24);
        if (ageDays > MAX_FIXTURE_AGE_DAYS) {
          staleWarnings.push(`${fileName} is ${Math.floor(ageDays)}d old (> ${MAX_FIXTURE_AGE_DAYS}d)`);
        }
      }
    } catch {
      failures.push(`Malformed JSON in ${fileName}`);
    }
  }

  if (failures.length > 0) {
    return {
      id: "GATE-02A",
      name: "Real Anonymized Fixture Vault & Zero-PII Scan",
      status: "FAIL",
      detail: failures.join("; "),
    };
  }
  if (staleWarnings.length > 0 && (scope === "external" || scope === "all")) {
    return {
      id: "GATE-02A",
      name: "Real Anonymized Fixture Vault & Zero-PII Scan",
      status: "HOLD",
      detail: `Stale fixtures on external scope (re-run harvest-real-fixtures.ts): ${staleWarnings.join(", ")}`,
    };
  }
  return {
    id: "GATE-02A",
    name: "Real Anonymized Fixture Vault & Zero-PII Scan",
    status: "PASS",
    detail: `All ${REQUIRED_REAL_FIXTURE_FILES.length}/${REQUIRED_REAL_FIXTURE_FILES.length} real fixtures present, fresh, and 0 PII/secret leaks.`,
  };
}

function runCommandSync(
  cmd: string,
  args: string[],
  cwd: string,
  envOverrides?: Record<string, string>
): { ok: boolean; output: string } {
  const env = envOverrides ? { ...process.env, ...envOverrides } : process.env;
  const res =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", [cmd, ...args].join(" ")], {
          cwd,
          env,
          encoding: "utf8",
          timeout: 180_000,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawnSync(cmd, args, {
          cwd,
          env,
          encoding: "utf8",
          timeout: 180_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
  return { ok: res.status === 0, output: combined };
}

function runTsxScriptSync(
  repoRoot: string,
  scriptRel: string,
  envOverrides?: Record<string, string>
): { ok: boolean; output: string } {
  const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const env = { ...process.env, MINDX_DISABLE_SCHEDULER: "1", ...(envOverrides || {}) };
  if (fs.existsSync(tsxCli)) {
    const res = spawnSync(process.execPath, [tsxCli, scriptRel], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 180_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      ok: res.status === 0,
      output: `${res.stdout || ""}\n${res.stderr || ""}`.trim(),
    };
  }
  return runCommandSync("npx", ["tsx", scriptRel], repoRoot, envOverrides);
}

async function runIsolatedTsxScriptAsync(
  repoRoot: string,
  scriptRel: string,
  timeoutMs: number = 120_000
): Promise<{ script: string; ok: boolean; output: string; elapsedMs: number }> {
  const t0 = Date.now();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-gate-iso-"));
  const dataDir = path.join(tempRoot, "data");
  const configDir = path.join(dataDir, "config");
  const pwAuthDir = path.join(tempRoot, "playwright-auth");
  const tempSubsDir = path.join(tempRoot, "temp_submissions");
  const lmsTokenDir = path.join(tempRoot, "lms-tokens");
  const teachSessionDir = path.join(tempRoot, "teaching-sessions");
  const roleStateDir = path.join(tempRoot, "role-state");

  for (const dir of [dataDir, configDir, pwAuthDir, tempSubsDir, lmsTokenDir, teachSessionDir, roleStateDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    MINDX_DISABLE_SCHEDULER: "1",
    MINDX_DATA_DIR: dataDir,
    MINDX_DB_PATH: path.join(dataDir, "mindx_bot.db"),
    MINDX_CONFIG_DIR: configDir,
    MINDX_PLAYWRIGHT_AUTH_DIR: pwAuthDir,
    MINDX_TEMP_SUBMISSIONS_DIR: tempSubsDir,
    MINDX_LMS_TOKEN_DIR: lmsTokenDir,
    MINDX_TEACHING_SESSION_DIR: teachSessionDir,
    MINDX_ROLE_STATE_DIR: roleStateDir,
    MINDX_RUNNING_CLASSES_PATH: path.join(dataDir, "running_classes.json"),
    MINDX_LMS_CLASS_IDS_PATH: path.join(configDir, "lms_class_ids.json"),
  };

  const repoTsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const scriptRealDir = (() => {
    try {
      return path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
    } catch {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  })();
  const selfRepoTsxCli = path.resolve(scriptRealDir, "..", "node_modules", "tsx", "dist", "cli.mjs");
  const tsxCli = fs.existsSync(repoTsxCli)
    ? repoTsxCli
    : fs.existsSync(selfRepoTsxCli)
      ? selfRepoTsxCli
      : "";
  const useDirectTsx = Boolean(tsxCli);

  try {
    const result = await new Promise<{ ok: boolean; output: string }>((resolve) => {
      const child = useDirectTsx
        ? spawn(process.execPath, [tsxCli, scriptRel], {
            cwd: repoRoot,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : process.platform === "win32"
          ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `npx tsx ${scriptRel}`], {
              cwd: repoRoot,
              env: childEnv,
              stdio: ["ignore", "pipe", "pipe"],
            })
          : spawn("npx", ["tsx", scriptRel], {
              cwd: repoRoot,
              env: childEnv,
              stdio: ["ignore", "pipe", "pipe"],
            });

      const chunks: string[] = [];
      let settled = false;
      const finish = (ok: boolean, extra?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const combined = `${chunks.join("")}${extra ? `\n${extra}` : ""}`.trim();
        resolve({ ok, output: combined });
      };

      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish(false, `Timed out after ${timeoutMs}ms`);
      }, timeoutMs);

      child.stdout?.on("data", (d) => chunks.push(String(d)));
      child.stderr?.on("data", (d) => chunks.push(String(d)));
      child.on("error", (err) => finish(false, err.message));
      child.on("close", (code) => finish(code === 0));
    });

    return {
      script: scriptRel,
      ok: result.ok,
      output: result.output,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

export async function runCoreIsolatedTestSuites(
  repoRoot: string,
  suites: readonly string[] = CORE_ISOLATED_TEST_SUITES
): Promise<GateCheckResult> {
  const totalRequired = suites.length;
  if (totalRequired === 0) {
    return {
      id: "GATE-02C",
      name: "Core & Feature Isolated Test Suites",
      status: "FAIL",
      detail: "0 required isolated test suites configured (refusing fail-open PASS).",
    };
  }

  const presentSuites: string[] = [];
  const absentSuites: string[] = [];
  for (const rel of suites) {
    const fullPath = path.join(repoRoot, rel);
    let isFile = false;
    try {
      isFile = fs.statSync(fullPath).isFile();
    } catch {
      isFile = false;
    }
    if (isFile) {
      presentSuites.push(rel);
    } else {
      absentSuites.push(rel);
    }
  }

  if (absentSuites.length > 0) {
    return {
      id: "GATE-02C",
      name: "Core & Feature Isolated Test Suites",
      status: "FAIL",
      detail: `Missing ${absentSuites.length}/${totalRequired} required isolated suite(s) (${presentSuites.length}/${totalRequired} present): ${absentSuites.join(", ")}.`,
    };
  }

  const concurrency = Math.min(3, presentSuites.length);
  const results: Array<{ script: string; ok: boolean; output: string; elapsedMs: number }> =
    new Array(presentSuites.length);
  let cursor = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= presentSuites.length) break;
      results[idx] = await runIsolatedTsxScriptAsync(repoRoot, presentSuites[idx]);
    }
  });
  await Promise.all(workers);

  const failed = results.filter((r) => !r.ok);
  const totalElapsedMs = results.reduce((sum, r) => sum + r.elapsedMs, 0);

  if (failed.length > 0) {
    const failSummary = failed
      .map((f) => `${path.basename(f.script)}: ${f.output.slice(-220).replace(/\s+/g, " ")}`)
      .join(" | ");
    return {
      id: "GATE-02C",
      name: "Core & Feature Isolated Test Suites",
      status: "FAIL",
      detail: `${failed.length}/${totalRequired} required isolated suite(s) failed: ${failSummary}`,
    };
  }

  return {
    id: "GATE-02C",
    name: "Core & Feature Isolated Test Suites",
    status: "PASS",
    detail: `${presentSuites.length}/${totalRequired} isolated suites PASS (MINDX_DISABLE_SCHEDULER=1, os.tmpdir(), cum ${totalElapsedMs}ms): ${presentSuites.map((s) => path.basename(s)).join(", ")}.`,
  };
}

function isAntiBotChallengeHtml(html: string): boolean {
  const text = String(html || "");
  return (
    /<title>\s*One moment, please/i.test(text) ||
    /cf-browser-verification|challenges\.cloudflare\.com|g-recaptcha|hcaptcha|turnstile/i.test(text)
  );
}

async function runLiveReadOnlyCanary(repoRoot: string): Promise<GateCheckResult> {
  dotenv.config({ path: path.join(repoRoot, ".env.local") });
  dotenv.config({ path: path.join(repoRoot, ".env") });

  const missingEnv: string[] = [];
  for (const key of [
    "LMS_USERNAME",
    "LMS_PASSWORD",
    "ADMIN_LMS_USERNAME",
    "ADMIN_LMS_PASSWORD",
    "TEACHING_USERNAME",
    "TEACHING_PASSWORD",
  ]) {
    if (!String(process.env[key] || "").trim()) missingEnv.push(key);
  }
  if (missingEnv.length > 0) {
    return {
      id: "GATE-06",
      name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
      status: "HOLD",
      detail: `Cannot execute live read-only canary: missing credentials (${missingEnv.join(", ")}).`,
    };
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-live-canary-"));
  const prevLmsDir = process.env.MINDX_LMS_TOKEN_DIR;
  const prevTeachDir = process.env.MINDX_TEACHING_SESSION_DIR;
  const prevPwAuthDir = process.env.MINDX_PLAYWRIGHT_AUTH_DIR;
  const prevDisableScheduler = process.env.MINDX_DISABLE_SCHEDULER;
  process.env.MINDX_LMS_TOKEN_DIR = path.join(tempRoot, "lms");
  process.env.MINDX_TEACHING_SESSION_DIR = path.join(tempRoot, "teaching");
  process.env.MINDX_PLAYWRIGHT_AUTH_DIR = path.join(tempRoot, "playwright-auth");
  process.env.MINDX_DISABLE_SCHEDULER = "1";
  fs.mkdirSync(process.env.MINDX_LMS_TOKEN_DIR, { recursive: true });
  fs.mkdirSync(process.env.MINDX_TEACHING_SESSION_DIR, { recursive: true });
  fs.mkdirSync(process.env.MINDX_PLAYWRIGHT_AUTH_DIR, { recursive: true });

  try {
    const {
      lmsHttpClient,
      isLmsTransientAuthError,
      isTransientLmsNetworkError,
      setLmsBootstrapHandlerForTest,
      setLmsDirectAuthEnabledForTest,
      destroyMindxKeepAliveAgentsForTest,
    } = await import("../src/lib/lms/lms-http-client");
    const {
      TeachingHttpClient,
      clearSharedTeachingSession,
      isTransientTeachingNetworkError,
    } = await import("../src/lib/teaching/teaching-http-client");
    const {
      parseTeachingWeeklyScheduleHtml,
      verifyTeachingCheckNhanXetPage,
      parseTeachingCheckNhanXetHtmlDetailed,
      getPreviousIsoWeek,
    } = await import("../src/lib/admin-center/admin-teaching-scraper");
    const { getDynamicAdminConfig } = await import("../src/lib/config");
    const { redactEmailAddresses, redactSecrets } = await import(
      "../src/lib/security/secret-redactor"
    );

    const sanitizeCanaryMsg = (raw: string): string =>
      redactEmailAddresses(redactSecrets(String(raw || "")));

    setLmsDirectAuthEnabledForTest(true);
    setLmsBootstrapHandlerForTest(async (role) => {
      throw new Error(`Playwright disabled in live read-only canary (${role})`);
    });

    try {
      const t0 = Date.now();
      const adminCfg = getDynamicAdminConfig();

      // 1. Bootstrap TEACHER & ADMIN Firebase tokens via Direct Auth API into isolated temp token dir
      //    (Playwright remains strictly disabled by setLmsBootstrapHandlerForTest above — 0 browser launches!).
      const teacherToken = await lmsHttpClient.getValidTokenRecord("TEACHER");
      if (!teacherToken?.idToken) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "FAIL",
          detail: "Live LMS Teacher Direct Auth returned empty token.",
        };
      }

      const adminToken = await lmsHttpClient.getValidTokenRecord("ADMIN");
      if (!adminToken?.idToken) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "FAIL",
          detail: "Live LMS Admin Direct Auth returned empty token.",
        };
      }

      // 2. LMS Teacher read-only listClasses (strictly noPlaywrightBootstrap now that temp token is seeded)
      const teacherList = await lmsHttpClient.listClasses(
        "TEACHER",
        {
          pageIndex: 0,
          itemsPerPage: 5,
        },
        { noPlaywrightBootstrap: true }
      );
      if (!Array.isArray(teacherList?.data) || (teacherList?.errors && teacherList.errors.length > 0)) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "FAIL",
          detail: `Live LMS Teacher listClasses returned invalid payload (errors=${sanitizeCanaryMsg(JSON.stringify(teacherList?.errors || [])).slice(0, 120)}).`,
        };
      }

      // 3. LMS Admin fetchTeachersDirectory for configured center (100% read-only, anonymized counts only!)
      let centreIds: string[] = [];
      if (
        !adminCfg.adminLmsCentreFilterDisabled &&
        Array.isArray(adminCfg.adminLmsCentreIds) &&
        adminCfg.adminLmsCentreIds.length > 0
      ) {
        centreIds = [...adminCfg.adminLmsCentreIds];
      } else if (adminToken.userId) {
        const adminTeacherInfo = await lmsHttpClient.getTeacherByUserId(
          "ADMIN",
          adminToken.userId,
          { noPlaywrightBootstrap: true }
        );
        const mainCentreId = String(adminTeacherInfo?.mainCentre?.id || "").trim();
        if (mainCentreId) centreIds = [mainCentreId];
      }

      if (centreIds.length === 0) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "HOLD",
          detail: `Cannot execute LMS fetchTeachersDirectory canary: no centreId resolved for center=${adminCfg.adminCenterCode}.`,
        };
      }

      const dirRes = await lmsHttpClient.fetchTeachersDirectory("ADMIN", centreIds, {
        noPlaywrightBootstrap: true,
        maxPages: 10,
      });
      if (!dirRes.directoryComplete || dirRes.error) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "FAIL",
          detail: `Live LMS Admin fetchTeachersDirectory failed/incomplete (pages=${dirRes.pagesFetched}, error=${sanitizeCanaryMsg(dirRes.error || "directoryComplete=false").slice(0, 160)}).`,
        };
      }
      const directoryTeacherCount = Array.isArray(dirRes.teachers) ? dirRes.teachers.length : 0;
      const directoryWorkEmailCount = (dirRes.teachers || []).filter(
        (t) => Boolean(String(t?.workEmail || "").trim())
      ).length;

      // 4. Anonymized count of sample class roster student IDs (never print raw names/emails/IDs!)
      let sampleRole: "TEACHER" | "ADMIN" = "TEACHER";
      let sampleClassId = String(
        teacherList.data.find((c: any) => String(c?.id || "").trim().length > 0)?.id || ""
      ).trim();
      if (!sampleClassId) {
        const adminClassList = await lmsHttpClient.listClasses(
          "ADMIN",
          {
            pageIndex: 0,
            itemsPerPage: 5,
            centre_in: centreIds,
          },
          { noPlaywrightBootstrap: true }
        );
        if (Array.isArray(adminClassList?.errors) && adminClassList.errors.length > 0) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "FAIL",
            detail: `Live LMS Admin listClasses fallback returned errors (${sanitizeCanaryMsg(JSON.stringify(adminClassList.errors)).slice(0, 120)}).`,
          };
        }
        sampleRole = "ADMIN";
        sampleClassId = String(
          (adminClassList?.data || []).find((c: any) => String(c?.id || "").trim().length > 0)?.id ||
            ""
        ).trim();
      }
      if (!sampleClassId) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "HOLD",
          detail: "Cannot verify sample class roster student IDs: 0 classes returned from LMS Teacher/Admin lists.",
        };
      }
      const sampleClsRes = await lmsHttpClient.getClassById(sampleRole, sampleClassId, {
        noPlaywrightBootstrap: true,
        allowClassFieldFallback: sampleRole === "ADMIN",
      });
      if (!sampleClsRes.clsPayload || sampleClsRes.error) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "FAIL",
          detail: `Live LMS sample class getClassById failed (${sanitizeCanaryMsg(sampleClsRes.error || "empty clsPayload").slice(0, 160)}).`,
        };
      }
      const rawRosterStudents = Array.isArray(sampleClsRes.clsPayload.students)
        ? sampleClsRes.clsPayload.students
        : [];
      const totalRosterStudentIds = new Set<string>();
      const activeRosterStudentIds = new Set<string>();
      for (const entry of rawRosterStudents) {
        const sid = String(entry?.student?.id || entry?.id || "").trim();
        if (!sid) continue;
        totalRosterStudentIds.add(sid);
        if (entry?.activeInClass === true) {
          activeRosterStudentIds.add(sid);
        }
      }

      // 5. Teaching read-only /index.php + 2-week /check_nhanxet.php verification
      const teachingClient = new TeachingHttpClient(undefined, 30000, {
        username: adminCfg.adminTeachingUsername || process.env.TEACHING_USERNAME,
        password: adminCfg.adminTeachingPassword || process.env.TEACHING_PASSWORD,
      });
      let parsedCardsLen = 0;
      let bcnbSummary = "";
      try {
        await teachingClient.ensureLoggedIn();
        const scheduleHtml = await teachingClient.getHtmlPage(
          "/index.php",
          "release-gate live read-only canary"
        );
        if (isAntiBotChallengeHtml(scheduleHtml)) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "HOLD",
            detail:
              "Teaching /index.php returned an anti-bot challenge page; stopping immediately without retry/bypass (HOLD).",
          };
        }
        const parsedCards = parseTeachingWeeklyScheduleHtml(scheduleHtml);
        parsedCardsLen = parsedCards.length;

        if (scheduleHtml.includes("regular-class") && parsedCards.length === 0) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "FAIL",
            detail:
              "Teaching /index.php contains .regular-class cards but parseTeachingWeeklyScheduleHtml parsed 0 cards (possible HTML markup drift!).",
          };
        }

        // Teaching 2-week /check_nhanxet.php read-only verification (current + previous ISO week)
        const nowMs = Date.now();
        const checkHtml = await teachingClient.getHtmlPage(
          "/check_nhanxet.php",
          "release-gate live read-only canary (BCNB current week)"
        );
        if (isAntiBotChallengeHtml(checkHtml)) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "HOLD",
            detail:
              "Teaching /check_nhanxet.php returned an anti-bot challenge page; stopping immediately without retry/bypass (HOLD).",
          };
        }
        const currentWeekProof = verifyTeachingCheckNhanXetPage(checkHtml, {
          mode: "current",
          requestPath: "/check_nhanxet.php",
          nowMs,
          verifyAgainstVietnamClock: true,
        });
        if (
          !currentWeekProof.verified ||
          currentWeekProof.week === null ||
          currentWeekProof.year === null
        ) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "FAIL",
            detail: `Teaching /check_nhanxet.php current-week verification failed: ${sanitizeCanaryMsg(currentWeekProof.reasons.join("; ") || "unverified").slice(0, 180)}`,
          };
        }
        const parsedCurrent = parseTeachingCheckNhanXetHtmlDetailed(checkHtml, {
          nowMs,
          bcnbWeekVerified: true,
          weekCtxOverride: {
            week: currentWeekProof.week,
            year: currentWeekProof.year,
          },
        });
        if (!parsedCurrent.columnMappingVerified) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "FAIL",
            detail: `Teaching /check_nhanxet.php current-week column mapping failed: ${sanitizeCanaryMsg(parsedCurrent.columnUnverifiedReason || "invalid columns").slice(0, 180)}`,
          };
        }

        const prevIso = getPreviousIsoWeek(currentWeekProof.week, currentWeekProof.year);
        if (!prevIso) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "FAIL",
            detail: `Failed to compute previous ISO week from W${currentWeekProof.week}/${currentWeekProof.year}.`,
          };
        }
        const prevWeekPath = `/check_nhanxet.php?week=${prevIso.week}&year=${prevIso.year}`;
        const prevCheckHtml = await teachingClient.getHtmlPage(
          prevWeekPath,
          "release-gate live read-only canary (BCNB previous week)"
        );
        if (isAntiBotChallengeHtml(prevCheckHtml)) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "HOLD",
            detail: `Teaching ${prevWeekPath} returned an anti-bot challenge page; stopping immediately without retry/bypass (HOLD).`,
          };
        }
        const prevWeekProof = verifyTeachingCheckNhanXetPage(prevCheckHtml, {
          mode: "explicit",
          expectedWeek: prevIso.week,
          expectedYear: prevIso.year,
          requestPath: prevWeekPath,
          nowMs,
        });
        if (!prevWeekProof.verified) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "FAIL",
            detail: `Teaching ${prevWeekPath} previous-week verification failed: ${sanitizeCanaryMsg(prevWeekProof.reasons.join("; ") || "unverified").slice(0, 180)}`,
          };
        }
        const parsedPrev = parseTeachingCheckNhanXetHtmlDetailed(prevCheckHtml, {
          nowMs,
          bcnbWeekVerified: true,
          weekCtxOverride: {
            week: prevIso.week,
            year: prevIso.year,
          },
        });
        if (!parsedPrev.columnMappingVerified) {
          return {
            id: "GATE-06",
            name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
            status: "FAIL",
            detail: `Teaching ${prevWeekPath} previous-week column mapping failed: ${sanitizeCanaryMsg(parsedPrev.columnUnverifiedReason || "invalid columns").slice(0, 180)}`,
          };
        }

        bcnbSummary = `BCNB 2-week W${currentWeekProof.week}/${currentWeekProof.year}=${parsedCurrent.rows.length}rows & W${prevIso.week}/${prevIso.year}=${parsedPrev.rows.length}rows`;
      } finally {
        clearSharedTeachingSession();
      }

      const elapsedMs = Date.now() - t0;
      return {
        id: "GATE-06",
        name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
        status: "PASS",
        detail: `Live read-only canary PASS in ${elapsedMs}ms (Teacher classes=${teacherList.data.length}, Admin Direct Auth OK, Directory=${directoryTeacherCount} teachers [${directoryWorkEmailCount} workEmail, pages=${dirRes.pagesFetched}], SampleRosterActiveIds=${activeRosterStudentIds.size}/${totalRosterStudentIds.size}, Teaching cards=${parsedCardsLen}, ${bcnbSummary}; 0 Playwright, 0 writes, 0 emails, 0 form submits).`,
      };
    } catch (err: any) {
      const msg = sanitizeCanaryMsg(String(err?.message || err || ""));
      const isTransient =
        isLmsTransientAuthError(err) ||
        isTransientLmsNetworkError(err) ||
        isTransientTeachingNetworkError(err) ||
        /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|429|503|One moment, please|cf-challenge|captcha/i.test(
          msg
        );
      return {
        id: "GATE-06",
        name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
        status: isTransient ? "HOLD" : "FAIL",
        detail: isTransient
          ? `Live read-only canary unreachable due to transient network/rate limit/challenge (cannot grant GO): ${msg.slice(0, 180)}`
          : `Live read-only canary FAILED contract check: ${msg.slice(0, 220)}`,
      };
    } finally {
      setLmsBootstrapHandlerForTest(null);
      setLmsDirectAuthEnabledForTest(null);
      destroyMindxKeepAliveAgentsForTest();
    }
  } finally {
    if (prevLmsDir === undefined) delete process.env.MINDX_LMS_TOKEN_DIR;
    else process.env.MINDX_LMS_TOKEN_DIR = prevLmsDir;
    if (prevTeachDir === undefined) delete process.env.MINDX_TEACHING_SESSION_DIR;
    else process.env.MINDX_TEACHING_SESSION_DIR = prevTeachDir;
    if (prevPwAuthDir === undefined) delete process.env.MINDX_PLAYWRIGHT_AUTH_DIR;
    else process.env.MINDX_PLAYWRIGHT_AUTH_DIR = prevPwAuthDir;
    if (prevDisableScheduler === undefined) delete process.env.MINDX_DISABLE_SCHEDULER;
    else process.env.MINDX_DISABLE_SCHEDULER = prevDisableScheduler;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function runReleaseGate(options: {
  repoRoot?: string;
  globalPluginDir?: string;
  scope: GateScope;
  live: boolean;
  skipTsc?: boolean;
  ruleEvidencePath?: string | null;
  changedPathsOverride?: string[];
}): Promise<ReleaseGateReport> {
  const repoRoot = options.repoRoot || process.cwd();
  const globalPluginDir =
    options.globalPluginDir ||
    path.join(os.homedir(), ".gemini", "config", "plugins", "karpathy-engineering-guardrails");

  const checks: GateCheckResult[] = [];
  const beforeHashes = snapshotProtectedHashes(repoRoot);

  // GATE-00: Git Diff Scope Alignment (fail-closed HOLD when git fails or scope under-covers working-tree/unpushed diffs!)
  const gitInfo: GitChangedPathsResult =
    options.changedPathsOverride !== undefined
      ? { ok: true, paths: options.changedPathsOverride }
      : inspectGitChangedPaths(repoRoot);
  const { resolvedScope, check: scopeCheck } = evaluateScopeAlignment(options.scope, gitInfo);
  checks.push(scopeCheck);

  // GATE-01: Rules, Skills & Global Plugin Integrity (+ live LS GetAllPlugins enabled check when available)
  const gate01 = validateRuleAndSkillConfig(repoRoot, globalPluginDir);
  if (gate01.status === "PASS") {
    const rpcState = await checkGlobalPluginEnabledViaLsRpc(repoRoot);
    if (rpcState.checked) {
      if (!rpcState.discovered || rpcState.disabled) {
        gate01.status = "FAIL";
        gate01.detail = `Antigravity GetAllPlugins reports karpathy-engineering-guardrails discovered=${rpcState.discovered}, disabled=${rpcState.disabled}.`;
      } else {
        gate01.detail += " (Live GetAllPlugins RPC confirmed enabled=true.)";
      }
    }
  }
  checks.push(gate01);

  // GATE-02A: Fixture Vault & Zero-PII Scan
  checks.push(auditFixtureVault(repoRoot, resolvedScope));

  // GATE-02B: Real Fixture Contract Test Execution
  const contractRun = runTsxScriptSync(repoRoot, "scripts/test-real-fixtures-contract.ts");
  checks.push({
    id: "GATE-02B",
    name: "Real Fixture Contract Test Suite",
    status: contractRun.ok ? "PASS" : "FAIL",
    detail: contractRun.ok
      ? "scripts/test-real-fixtures-contract.ts PASS (all 7 external domains + zero-PII)."
      : `Real fixture contract suite failed: ${contractRun.output.slice(-300)}`,
  });

  // GATE-02C: Core & Feature Isolated Test Suites (MINDX_DISABLE_SCHEDULER=1 + isolated os.tmpdir())
  checks.push(await runCoreIsolatedTestSuites(repoRoot));

  // GATE-03: Static Security & API Route Export Audit
  checks.push(auditApiRoutesAndClientSecrets(repoRoot));

  // GATE-04: Fresh TypeScript Typecheck
  if (options.skipTsc) {
    checks.push({
      id: "GATE-04",
      name: "TypeScript Typecheck (tsc --noEmit --incremental false)",
      status: "HOLD",
      detail: "Typecheck was skipped (--skip-tsc); fresh compiler proof is required for GO.",
    });
  } else {
    const tscJs = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    const tscRun = fs.existsSync(tscJs)
      ? (() => {
          const r = spawnSync(process.execPath, [tscJs, "--noEmit", "--incremental", "false"], {
            cwd: repoRoot,
            encoding: "utf8",
            timeout: 180_000,
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { ok: r.status === 0, output: `${r.stdout || ""}\n${r.stderr || ""}`.trim() };
        })()
      : runCommandSync("npx", ["tsc", "--noEmit", "--incremental", "false"], repoRoot);
    checks.push({
      id: "GATE-04",
      name: "TypeScript Typecheck (tsc --noEmit --incremental false)",
      status: tscRun.ok ? "PASS" : "FAIL",
      detail: tscRun.ok
        ? "tsc --noEmit --incremental false exited 0 (0 errors)."
        : `TypeScript errors detected: ${tscRun.output.slice(-300)}`,
    });
  }

  // GATE-06: Live Read-Only External Canary (required when resolvedScope is external or all)
  if (resolvedScope === "external" || resolvedScope === "all") {
    if (!options.live) {
      checks.push({
        id: "GATE-06",
        name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
        status: "HOLD",
        detail:
          "Missing critical live evidence: external scope requires --live read-only canary against MindX LMS & Teaching before declaring GO.",
      });
    } else {
      checks.push(await runLiveReadOnlyCanary(repoRoot));
    }
  }

  // GATE-07: Verifiable Fresh-Session Rule & Skill Loading Evidence (required when resolvedScope is rules or all)
  if (resolvedScope === "rules" || resolvedScope === "all") {
    checks.push(validateRuleLoadingEvidence(options.ruleEvidencePath));
  }

  // GATE-05: Protected Real-Data SHA-256 Integrity (including SQLite -wal/-shm & all playwright-auth/*.json!)
  const afterHashes = snapshotProtectedHashes(repoRoot);
  checks.push(compareProtectedHashSnapshots(beforeHashes, afterHashes));

  const { verdict, exitCode, failures, missingEvidence } = computeVerdictFromChecks(checks);

  return {
    verdict,
    exitCode,
    scope: options.scope,
    resolvedScope,
    liveRequested: options.live,
    ruleEvidencePath: options.ruleEvidencePath || null,
    timestamp: new Date().toISOString(),
    checks,
    missingEvidence,
    failures,
  };
}

export function parseCliArgs(argv: string[]): {
  scope: GateScope;
  live: boolean;
  skipTsc: boolean;
  ruleEvidencePath: string | null;
  json: boolean;
} {
  let scope: GateScope = "core";
  let live = false;
  let skipTsc = false;
  let ruleEvidencePath: string | null = null;
  let json = false;

  const setScopeOrThrow = (rawVal: string) => {
    const val = String(rawVal || "").trim() as GateScope;
    if (val === "rules" || val === "core" || val === "external" || val === "all" || val === "auto") {
      scope = val;
    } else {
      throw new Error(
        `Invalid --scope value '${rawVal}'. Expected rules | core | external | all | auto.`
      );
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--live") {
      live = true;
    } else if (a === "--skip-tsc") {
      skipTsc = true;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--rule-session-verified") {
      throw new Error(
        "Honor-system flag '--rule-session-verified' has been removed. Generate verifiable proof via `npx tsx scripts/probe-rule-loading.ts --out <tmp-json>` and pass `--rule-evidence <tmp-json>`."
      );
    } else if (a === "--rule-evidence") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing file path for --rule-evidence.");
      }
      ruleEvidencePath = next;
      i++;
    } else if (a.startsWith("--rule-evidence=")) {
      const val = a.slice("--rule-evidence=".length).trim();
      if (!val) throw new Error("Missing file path for --rule-evidence=.");
      ruleEvidencePath = val;
    } else if (a === "--scope") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --scope. Expected rules | core | external | all | auto.");
      }
      setScopeOrThrow(next);
      i++;
    } else if (a.startsWith("--scope=")) {
      setScopeOrThrow(a.slice("--scope=".length));
    } else {
      throw new Error(`Unknown CLI argument '${a}'. Failing closed to prevent false-positive GO.`);
    }
  }
  return { scope, live, skipTsc, ruleEvidencePath, json };
}

function getRealPathNormalized(p: string): string {
  try {
    return fs.realpathSync.native(p).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase();
  }
}

const THIS_FILE = fileURLToPath(import.meta.url);
const isDirectEntry =
  Boolean(process.argv[1]) &&
  getRealPathNormalized(process.argv[1]) === getRealPathNormalized(THIS_FILE);

if (isDirectEntry) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await runReleaseGate(opts);

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `\n=== MINDX AUTOMATION RELEASE GATE (scope=${report.scope}, resolved=${report.resolvedScope}, live=${report.liveRequested}) ===`
      );
      for (const c of report.checks) {
        const icon = c.status === "PASS" ? "✅ PASS" : c.status === "HOLD" ? "⏸️ HOLD" : "❌ FAIL";
        console.log(`  ${icon}  [${c.id}] ${c.name} — ${c.detail}`);
      }
      console.log(`\nVERDICT: ${report.verdict} (exit ${report.exitCode})`);
      if (report.missingEvidence.length > 0) {
        console.log("Missing critical evidence (HOLD):");
        for (const m of report.missingEvidence) console.log(`  - ${m}`);
      }
      if (report.failures.length > 0) {
        console.log("Blocking failures (NO-GO):");
        for (const f of report.failures) console.log(`  - ${f}`);
      }
    }
    process.exit(report.exitCode);
  })().catch((err) => {
    console.error("❌ Release gate crashed:", err?.message || err);
    process.exit(1);
  });
}
