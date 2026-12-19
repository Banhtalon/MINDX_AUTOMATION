/**
 * Automated Release Verification & Acceptance Gate (`GO` / `HOLD` / `NO-GO`).
 *
 * Strictly isolated & 100% READ-ONLY against protected real data and live MindX services:
 * - Exit 0 => VERDICT: GO   (all required checks passed with fresh evidence, 0 SHA-256 drift)
 * - Exit 2 => VERDICT: HOLD (all local checks passed, but critical evidence is missing)
 * - Exit 1 => VERDICT: NO-GO (any check failed, security/PII leak, frontmatter invalid, or data drift)
 *
 * Usage:
 *   npx tsx scripts/release-gate-verify.ts --scope core
 *   npx tsx scripts/release-gate-verify.ts --scope external --live
 *   npx tsx scripts/release-gate-verify.ts --scope all --live --rule-session-verified
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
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

export type GateScope = "rules" | "core" | "external" | "all";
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
  liveRequested: boolean;
  ruleSessionVerified: boolean;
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

const PROTECTED_REAL_FILES = [
  "data/mindx_bot.db",
  "data/running_classes.json",
  "data/config/lms_class_ids.json",
  "data/config/grading_rubrics.json",
  "playwright-auth/lms_token_admin.json",
  ".agents/skills/ponytail/SKILL.md",
];

const CLIENT_SECRET_TOKENS = [
  "TEACHING_PASSWORD",
  "LMS_PASSWORD",
  "ADMIN_LMS_PASSWORD",
  "ADMIN_TEACHING_PASSWORD",
  "GEMINI_API_KEY",
];

const REQUIRED_WORKSPACE_RULES = [
  "anti-assumption.md",
  "release-verification.md",
  "team-workflow.md",
  "graphify.md",
];

const MAX_FIXTURE_AGE_DAYS = 30;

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

  // 3. Global Karpathy + Superpowers plugin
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

function sha256File(fullPath: string): string | null {
  if (!fs.existsSync(fullPath)) return null;
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(fullPath));
  return hash.digest("hex");
}

function snapshotProtectedHashes(repoRoot: string): Map<string, string | null> {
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

  // 2. Client files: 0 sensitive env secret tokens
  const srcDir = path.join(repoRoot, "src");
  const tsFiles = walkFiles(srcDir, (p) => p.endsWith(".ts") || p.endsWith(".tsx"));
  let clientCount = 0;
  for (const tf of tsFiles) {
    const content = fs.readFileSync(tf, "utf8");
    const head = content.slice(0, 200);
    if (!/["']use client["']/.test(head)) continue;
    clientCount++;
    const rel = path.relative(repoRoot, tf).replace(/\\/g, "/");
    for (const secret of CLIENT_SECRET_TOKENS) {
      if (content.includes(secret)) {
        issues.push(`${rel}: client file references sensitive env key '${secret}'`);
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
  scope: GateScope,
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

function runCommandSync(cmd: string, args: string[], cwd: string): { ok: boolean; output: string } {
  const res =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", [cmd, ...args].join(" ")], {
          cwd,
          encoding: "utf8",
          timeout: 180_000,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawnSync(cmd, args, {
          cwd,
          encoding: "utf8",
          timeout: 180_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
  return { ok: res.status === 0, output: combined };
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
  process.env.MINDX_LMS_TOKEN_DIR = path.join(tempRoot, "lms");
  process.env.MINDX_TEACHING_SESSION_DIR = path.join(tempRoot, "teaching");
  fs.mkdirSync(process.env.MINDX_LMS_TOKEN_DIR, { recursive: true });
  fs.mkdirSync(process.env.MINDX_TEACHING_SESSION_DIR, { recursive: true });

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
    const { parseTeachingWeeklyScheduleHtml } = await import(
      "../src/lib/admin-center/admin-teaching-scraper"
    );

    setLmsDirectAuthEnabledForTest(true);
    setLmsBootstrapHandlerForTest(async (role) => {
      throw new Error(`Playwright disabled in live read-only canary (${role})`);
    });

    try {
      const t0 = Date.now();
      const teacherList = await lmsHttpClient.listClasses("TEACHER", {
        pageIndex: 0,
        itemsPerPage: 5,
      });
      if (!Array.isArray(teacherList?.data) || (teacherList?.errors && teacherList.errors.length > 0)) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "FAIL",
          detail: `Live LMS Teacher listClasses returned invalid payload (errors=${JSON.stringify(teacherList?.errors || []).slice(0, 120)}).`,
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

      const teachingClient = new TeachingHttpClient();
      await teachingClient.ensureLoggedIn();
      const scheduleHtml = await teachingClient.getHtmlPage(
        "/index.php",
        "release-gate live read-only canary"
      );
      const parsedCards = parseTeachingWeeklyScheduleHtml(scheduleHtml);
      clearSharedTeachingSession();

      if (scheduleHtml.includes("regular-class") && parsedCards.length === 0) {
        return {
          id: "GATE-06",
          name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
          status: "FAIL",
          detail:
            "Teaching /index.php contains .regular-class cards but parseTeachingWeeklyScheduleHtml parsed 0 cards (possible HTML markup drift!).",
        };
      }

      const elapsedMs = Date.now() - t0;
      return {
        id: "GATE-06",
        name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
        status: "PASS",
        detail: `Live read-only canary PASS in ${elapsedMs}ms (Teacher classes=${teacherList.data.length}, Admin Direct Auth OK, Teaching cards=${parsedCards.length}; 0 Playwright, 0 writes).`,
      };
    } catch (err: any) {
      const msg = String(err?.message || err || "");
      const isTransient =
        isLmsTransientAuthError(err) ||
        isTransientLmsNetworkError(err) ||
        isTransientTeachingNetworkError(err) ||
        /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|429|503/i.test(msg);
      return {
        id: "GATE-06",
        name: "Live Read-Only External Canary (LMS Teacher/Admin + Teaching)",
        status: isTransient ? "HOLD" : "FAIL",
        detail: isTransient
          ? `Live read-only canary unreachable due to transient network/rate limit (cannot grant GO): ${msg.slice(0, 180)}`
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
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function runReleaseGate(options: {
  repoRoot?: string;
  globalPluginDir?: string;
  scope: GateScope;
  live: boolean;
  skipTsc?: boolean;
  ruleSessionVerified?: boolean;
}): Promise<ReleaseGateReport> {
  const repoRoot = options.repoRoot || process.cwd();
  const globalPluginDir =
    options.globalPluginDir ||
    path.join(os.homedir(), ".gemini", "config", "plugins", "karpathy-engineering-guardrails");

  const checks: GateCheckResult[] = [];
  const beforeHashes = snapshotProtectedHashes(repoRoot);

  // GATE-01: Rules, Skills & Global Plugin Integrity
  checks.push(validateRuleAndSkillConfig(repoRoot, globalPluginDir));

  // GATE-02A: Fixture Vault & Zero-PII Scan
  checks.push(auditFixtureVault(repoRoot, options.scope));

  // GATE-02B: Real Fixture Contract Test Execution
  const contractRun = runCommandSync(
    "npx",
    ["tsx", "scripts/test-real-fixtures-contract.ts"],
    repoRoot
  );
  checks.push({
    id: "GATE-02B",
    name: "Real Fixture Contract Test Suite",
    status: contractRun.ok ? "PASS" : "FAIL",
    detail: contractRun.ok
      ? "scripts/test-real-fixtures-contract.ts PASS (all 7 external domains + zero-PII)."
      : `Real fixture contract suite failed: ${contractRun.output.slice(-300)}`,
  });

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

  // GATE-06: Live Read-Only External Canary (required when scope is external or all)
  if (options.scope === "external" || options.scope === "all") {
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

  // GATE-07: Fresh-Session & Independent Reviewer Rule Loading Proof (required when scope is rules or all)
  if (options.scope === "rules" || options.scope === "all") {
    if (!options.ruleSessionVerified) {
      checks.push({
        id: "GATE-07",
        name: "Fresh-Session & Independent Reviewer Rule Loading Proof",
        status: "HOLD",
        detail:
          "Missing critical evidence: rules/skills changes must be verified in a brand-new session + Independent Reviewer (pass --rule-session-verified only after empirical proof).",
      });
    } else {
      checks.push({
        id: "GATE-07",
        name: "Fresh-Session & Independent Reviewer Rule Loading Proof",
        status: "PASS",
        detail: "Fresh-session & Independent Reviewer rule loading explicitly verified.",
      });
    }
  }

  // GATE-05: Protected Real-Data SHA-256 Integrity (checked last to confirm 0 side-effects, incl. created/deleted playwright-auth/*.json!)
  const afterHashes = snapshotProtectedHashes(repoRoot);
  const allTrackedRel = new Set<string>([...beforeHashes.keys(), ...afterHashes.keys()]);
  const drifted: string[] = [];
  for (const rel of allTrackedRel) {
    const before = beforeHashes.get(rel) ?? null;
    const after = afterHashes.get(rel) ?? null;
    if (before !== after) {
      drifted.push(`${rel} (${before?.slice(0, 10) || "MISSING"} -> ${after?.slice(0, 10) || "MISSING"})`);
    }
  }
  checks.push({
    id: "GATE-05",
    name: "Protected Real-Data SHA-256 Integrity",
    status: drifted.length === 0 ? "PASS" : "FAIL",
    detail:
      drifted.length === 0
        ? `100% SHA-256 preserved across ${allTrackedRel.size} protected real files (including all playwright-auth/*.json).`
        : `SHA-256 drift detected during verification: ${drifted.join(", ")}`,
  });

  const { verdict, exitCode, failures, missingEvidence } = computeVerdictFromChecks(checks);

  return {
    verdict,
    exitCode,
    scope: options.scope,
    liveRequested: options.live,
    ruleSessionVerified: Boolean(options.ruleSessionVerified),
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
  ruleSessionVerified: boolean;
  json: boolean;
} {
  let scope: GateScope = "core";
  let live = false;
  let skipTsc = false;
  let ruleSessionVerified = false;
  let json = false;

  const setScopeOrThrow = (rawVal: string) => {
    const val = String(rawVal || "").trim() as GateScope;
    if (val === "rules" || val === "core" || val === "external" || val === "all") {
      scope = val;
    } else {
      throw new Error(`Invalid --scope value '${rawVal}'. Expected rules | core | external | all.`);
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--live") {
      live = true;
    } else if (a === "--skip-tsc") {
      skipTsc = true;
    } else if (a === "--rule-session-verified") {
      ruleSessionVerified = true;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--scope") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --scope. Expected rules | core | external | all.");
      }
      setScopeOrThrow(next);
      i++;
    } else if (a.startsWith("--scope=")) {
      setScopeOrThrow(a.slice("--scope=".length));
    } else {
      throw new Error(`Unknown CLI argument '${a}'. Failing closed to prevent false-positive GO.`);
    }
  }
  return { scope, live, skipTsc, ruleSessionVerified, json };
}

const THIS_FILE = fileURLToPath(import.meta.url);
const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(THIS_FILE).toLowerCase();

if (isDirectEntry) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await runReleaseGate(opts);

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `\n=== MINDX AUTOMATION RELEASE GATE (scope=${report.scope}, live=${report.liveRequested}) ===`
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
    console.error("❌ Release gate crashed:", err);
    process.exit(1);
  });
}
