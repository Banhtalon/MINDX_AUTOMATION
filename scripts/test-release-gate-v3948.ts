/**
 * Isolated Regression Suite for the GO / HOLD / NO-GO Release Acceptance Gate.
 *
 * Proves all three verdicts & every Opus 5.5 Round 1 P2 closure deterministically in `os.tmpdir()`:
 * - [RG-01] computeVerdictFromChecks: GO (exit 0), HOLD (exit 2), NO-GO (exit 1), NO-GO beats HOLD
 * - [RG-02] validateRuleAndSkillConfig: catches missing YAML frontmatter (old team-workflow.md bug)
 * - [RG-03] auditFixtureVault: catches PII leak (NO-GO), future-dated harvestedAt (NO-GO), stale external fixture (HOLD)
 * - [RG-04] auditApiRoutesAndClientSecrets: catches helper, export default, export *, export { ... }, and client secret leak
 * - [RG-05] GATE-00 scope alignment, GATE-05 SQLite WAL drift detection, and GATE-07 cryptographic rule evidence validation
 * - [RG-06] Real CLI exit codes + Windows junction/symlink direct-entry execution (P2-1 closure!)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CORE_ISOLATED_TEST_SUITES,
  PROTECTED_REAL_FILES,
  auditApiRoutesAndClientSecrets,
  auditFixtureVault,
  compareProtectedHashSnapshots,
  computeVerdictFromChecks,
  evaluateScopeAlignment,
  parseCliArgs,
  parseYamlFrontmatter,
  runCoreIsolatedTestSuites,
  snapshotProtectedHashes,
  validateRuleAndSkillConfig,
  validateRuleLoadingEvidence,
} from "./release-gate-verify";
import { REQUIRED_REAL_FIXTURE_FILES } from "./lib/fixture-sanitizer";
import {
  RuleLoadingEvidenceBody,
  computeRuleEvidenceDigest,
  hasExactGlobalGuardrailsRuleInResponse,
  isSkillConfirmedInResponse,
} from "./probe-rule-loading";

const REPO_ROOT = process.cwd();

function makeValidSandboxRepo(root: string): { repoDir: string; pluginDir: string } {
  const repoDir = path.join(root, "repo");
  const pluginDir = path.join(root, "global-plugin");
  fs.mkdirSync(path.join(repoDir, ".agents", "rules"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".agents", "skills", "ponytail"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "tests", "fixtures", "mindx-real"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "app", "api", "health"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "data"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "playwright-auth"), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, "rules"), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, "skills", "karpathy-guidelines"), { recursive: true });

  for (const r of [
    "anti-assumption.md",
    "release-verification.md",
    "team-workflow.md",
    "graphify.md",
  ]) {
    fs.writeFileSync(
      path.join(repoDir, ".agents", "rules", r),
      `---\ntrigger: always_on\ndescription: Test rule ${r} with valid frontmatter.\n---\n# ${r}\n`,
      "utf8"
    );
  }
  fs.writeFileSync(
    path.join(repoDir, ".agents", "skills", "ponytail", "SKILL.md"),
    `---\nname: ponytail\ndescription: Minimal diff simplicity mode.\n---\n# Ponytail\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "MINDX_LIVE_CONTRACTS.md"),
    `# MINDX_LIVE_CONTRACTS\n${"Verified live MindX contract detail. ".repeat(10)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(pluginDir, "plugin.json"),
    JSON.stringify({ name: "karpathy-engineering-guardrails", version: "1.0.0" }),
    "utf8"
  );
  fs.writeFileSync(path.join(pluginDir, "rules", "AGENTS.md"), "# Global Rule\n", "utf8");
  fs.writeFileSync(
    path.join(pluginDir, "skills", "karpathy-guidelines", "SKILL.md"),
    `---\nname: karpathy-guidelines\ndescription: Global Karpathy + Superpowers skill.\n---\n# Skill\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "app", "api", "health", "route.ts"),
    `export async function GET() { return new Response("ok"); }\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "data", "mindx_bot.db"), "db-v1", "utf8");
  fs.writeFileSync(path.join(repoDir, "data", "mindx_bot.db-wal"), "wal-v1", "utf8");
  fs.writeFileSync(path.join(repoDir, "data", "mindx_bot.db-shm"), "shm-v1", "utf8");

  const nowIso = new Date().toISOString();
  for (const f of REQUIRED_REAL_FIXTURE_FILES) {
    fs.writeFileSync(
      path.join(repoDir, "tests", "fixtures", "mindx-real", f),
      JSON.stringify(
        {
          schemaVersion: 1,
          domain: f,
          source: "LIVE_READONLY_HARVEST",
          harvestedAt: nowIso,
          anonymized: true,
          sanitizerVersion: "1.0.0",
          verifiedContractNotes: ["ok"],
          payload: { ok: true },
        },
        null,
        2
      ),
      "utf8"
    );
  }

  return { repoDir, pluginDir };
}

const GATE_SUBPROCESS_TIMEOUT_MS = 240_000;

function runGateCli(
  scriptPath: string,
  extraArgs: string[],
  envOverride?: NodeJS.ProcessEnv
) {
  const tsxCli = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const args = [tsxCli, scriptPath, ...extraArgs];
  const cmdDisplay = `${process.execPath} ${args.join(" ")}`;
  const startedAt = Date.now();
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    ...(envOverride ? { env: envOverride } : {}),
    encoding: "utf8",
    timeout: GATE_SUBPROCESS_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const elapsedMs = Date.now() - startedAt;
  return {
    ...res,
    elapsedMs,
    timeoutMs: GATE_SUBPROCESS_TIMEOUT_MS,
    cmdDisplay,
  };
}

function formatGateCliFailure(
  label: string,
  res: ReturnType<typeof runGateCli>
): string {
  const stdoutTail = String(res.stdout || "").slice(-800);
  const stderrTail = String(res.stderr || "").slice(-800);
  return [
    `${label}`,
    `cmd: ${res.cmdDisplay}`,
    `status=${res.status}, signal=${res.signal ?? "none"}, elapsedMs=${res.elapsedMs}, timeoutMs=${res.timeoutMs}`,
    res.error ? `error=${res.error.message}` : null,
    stdoutTail ? `stdout(tail): ${stdoutTail}` : null,
    stderrTail ? `stderr(tail): ${stderrTail}` : null,
  ]
    .filter(Boolean)
    .join(" | ");
}

async function run() {
  let passed = 0;
  const check = (name: string, fn: () => void) => {
    fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };
  const checkAsync = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };

  console.log("=== Release Verification Gate (GO / HOLD / NO-GO) Regression Suite ===");

  check("[RG-01] Verdict matrix enforces GO (0), HOLD (2), NO-GO (1) & NO-GO beats HOLD", () => {
    const go = computeVerdictFromChecks([
      { id: "A", name: "A", status: "PASS", detail: "ok" },
      { id: "B", name: "B", status: "PASS", detail: "ok" },
    ]);
    assert.equal(go.verdict, "GO");
    assert.equal(go.exitCode, 0);

    const hold = computeVerdictFromChecks([
      { id: "A", name: "A", status: "PASS", detail: "ok" },
      { id: "B", name: "B", status: "HOLD", detail: "missing live canary" },
    ]);
    assert.equal(hold.verdict, "HOLD");
    assert.equal(hold.exitCode, 2);

    const nogo = computeVerdictFromChecks([
      { id: "A", name: "A", status: "HOLD", detail: "missing live canary" },
      { id: "B", name: "B", status: "FAIL", detail: "tsc failed" },
    ]);
    assert.equal(nogo.verdict, "NO-GO");
    assert.equal(nogo.exitCode, 1);
  });

  check("[RG-02] Frontmatter & rule integrity catches missing YAML (old team-workflow.md bug)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg02-"));
    try {
      const { repoDir, pluginDir } = makeValidSandboxRepo(tmp);
      assert.equal(validateRuleAndSkillConfig(repoDir, pluginDir).status, "PASS");

      fs.writeFileSync(
        path.join(repoDir, ".agents", "rules", "team-workflow.md"),
        "# QUY TẮC PHỐI HỢP ĐỘI NGŨ\nNo frontmatter here.\n",
        "utf8"
      );
      const broken = validateRuleAndSkillConfig(repoDir, pluginDir);
      assert.equal(broken.status, "FAIL");
      assert.ok(broken.detail.includes("team-workflow.md") && broken.detail.includes("frontmatter"));

      const fm = parseYamlFrontmatter("---\nname: test\ndescription: >-\n  line one\n  line two\n---\nBody");
      assert.equal(fm?.name, "test");
      assert.ok(fm?.description.includes("line one"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  check("[RG-03] Fixture vault blocks PII leak (NO-GO), future timestamp (NO-GO) & stale external (HOLD)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg03-"));
    try {
      const { repoDir } = makeValidSandboxRepo(tmp);
      assert.equal(auditFixtureVault(repoDir, "external").status, "PASS");

      const jwtFile = path.join(repoDir, "tests", "fixtures", "mindx-real", "jwt-teacher.fixture.json");
      const parsed = JSON.parse(fs.readFileSync(jwtFile, "utf8"));

      // Future-dated harvestedAt => immediate FAIL (NO-GO) [P3-3]
      parsed.harvestedAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      fs.writeFileSync(jwtFile, JSON.stringify(parsed, null, 2), "utf8");
      const futureRes = auditFixtureVault(repoDir, "core");
      assert.equal(futureRes.status, "FAIL");
      assert.ok(futureRes.detail.includes("Future-dated"));

      // Stale fixture (> 30 days) on external scope => HOLD
      parsed.harvestedAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      fs.writeFileSync(jwtFile, JSON.stringify(parsed, null, 2), "utf8");
      assert.equal(auditFixtureVault(repoDir, "external").status, "HOLD");
      assert.equal(auditFixtureVault(repoDir, "core").status, "PASS");

      // Real email leak => FAIL (NO-GO)
      parsed.harvestedAt = new Date().toISOString();
      parsed.payload = { leakedEmail: "real.teacher@mindx.edu.vn" };
      fs.writeFileSync(jwtFile, JSON.stringify(parsed, null, 2), "utf8");
      const leaked = auditFixtureVault(repoDir, "core");
      assert.equal(leaked.status, "FAIL");
      assert.ok(leaked.detail.includes("REAL_EMAIL_DOMAIN"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  check("[RG-04] Static security audit blocks non-route API exports (incl. default/*/{}) & client secrets", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg04-"));
    try {
      const { repoDir } = makeValidSandboxRepo(tmp);
      assert.equal(auditApiRoutesAndClientSecrets(repoDir).status, "PASS");

      fs.writeFileSync(
        path.join(repoDir, "src", "app", "api", "health", "route.ts"),
        `export type HealthOk = { ok: true };\nconst hidden = 1;\nexport { hidden };\nexport * from "./helper";\nexport default function badDefault() {}\nexport async function GET() { return new Response("ok"); }\n`,
        "utf8"
      );
      const r1b = auditApiRoutesAndClientSecrets(repoDir);
      assert.equal(r1b.status, "FAIL");
      assert.ok(r1b.detail.includes("export default"));
      assert.ok(r1b.detail.includes("export *"));
      assert.ok(r1b.detail.includes("hidden"));

      fs.writeFileSync(
        path.join(repoDir, "src", "app", "api", "health", "route.ts"),
        `export type HealthOk = { ok: true };\nexport { type HealthOk as PublicHealth };\nexport async function GET() { return new Response("ok"); }\n`,
        "utf8"
      );
      assert.equal(auditApiRoutesAndClientSecrets(repoDir).status, "PASS");

      fs.mkdirSync(path.join(repoDir, "src", "components"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "src", "components", "BadClient.tsx"),
        `"use client";\nexport const x = process.env.LMS_PASSWORD;\n`,
        "utf8"
      );
      const r2 = auditApiRoutesAndClientSecrets(repoDir);
      assert.equal(r2.status, "FAIL");
      assert.ok(r2.detail.includes("LMS_PASSWORD"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  check("[RG-05] GATE-00 scope guard, GATE-05 WAL drift detection & GATE-07 real evidence verification", () => {
    // P2-2: GATE-00 prevents running --scope core on external or rule diffs
    const extUnder = evaluateScopeAlignment("core", ["src/lib/lms/lms-http-client.ts"]);
    assert.equal(extUnder.check.status, "HOLD");
    assert.ok(extUnder.check.detail.includes("external"));
    const rulesUnder = evaluateScopeAlignment("core", [".agents/rules/anti-assumption.md"]);
    assert.equal(rulesUnder.check.status, "HOLD");
    assert.ok(rulesUnder.check.detail.includes("rule/skill"));
    const autoBoth = evaluateScopeAlignment("auto", [
      "src/lib/lms/lms-http-client.ts",
      ".agents/rules/anti-assumption.md",
    ]);
    assert.equal(autoBoth.resolvedScope, "all");
    assert.equal(autoBoth.check.status, "PASS");

    // Broken git MUST emit HOLD for --scope core and --scope auto (never false GO!)
    const gitBrokenCore = evaluateScopeAlignment("core", {
      ok: false,
      paths: [],
      error: "fatal: not a git repository",
    });
    assert.equal(gitBrokenCore.check.status, "HOLD");
    const gitBrokenAuto = evaluateScopeAlignment("auto", {
      ok: false,
      paths: [],
      error: "fatal: not a git repository",
    });
    assert.equal(gitBrokenAuto.check.status, "HOLD");
    assert.equal(gitBrokenAuto.resolvedScope, "all");

    // Negation-aware skill matcher & exact global rule path matcher
    assert.equal(isSkillConfirmedInResponse("'karpathy-guidelines' appears in skills, but 'ponytail' does not appear.", "karpathy-guidelines"), true);
    assert.equal(isSkillConfirmedInResponse("'karpathy-guidelines' appears in skills, but 'ponytail' does not appear.", "ponytail"), false);
    assert.equal(isSkillConfirmedInResponse("karpathy-guidelines is absent", "karpathy-guidelines"), false);
    assert.equal(
      hasExactGlobalGuardrailsRuleInResponse("C:\\Users\\Quang\\.gemini\\config\\plugins\\karpathy-engineering-guardrails\\rules\\AGENTS.md"),
      true
    );
    assert.equal(
      hasExactGlobalGuardrailsRuleInResponse("C:\\Users\\Quang\\.gemini\\config\\plugins\\karpathy-engineering-guidelines\\rules\\AGENTS.md"),
      false
    );

    // P2-4 + A07: GATE-05 tracks substitute/verified configs, reports present/absent counts, and catches modify/add/remove
    assert.ok(
      PROTECTED_REAL_FILES.includes("data/config/substitute_classes.json"),
      "PROTECTED_REAL_FILES must include data/config/substitute_classes.json"
    );
    assert.ok(
      PROTECTED_REAL_FILES.includes("data/config/teacher_verified_classes.json"),
      "PROTECTED_REAL_FILES must include data/config/teacher_verified_classes.json"
    );
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg05-"));
    try {
      const { repoDir } = makeValidSandboxRepo(tmp);
      const before = snapshotProtectedHashes(repoDir);
      const cleanPass = compareProtectedHashSnapshots(before, snapshotProtectedHashes(repoDir));
      assert.equal(cleanPass.status, "PASS");
      assert.ok(cleanPass.detail.includes("present unchanged"), cleanPass.detail);
      assert.ok(cleanPass.detail.includes("absent at both checkpoints"), cleanPass.detail);

      // Modify WAL + add new substitute config + add new playwright-auth json + delete db-shm
      fs.writeFileSync(path.join(repoDir, "data", "mindx_bot.db-wal"), "wal-v2-mutated", "utf8");
      fs.mkdirSync(path.join(repoDir, "data", "config"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "data", "config", "substitute_classes.json"),
        "{}",
        "utf8"
      );
      fs.writeFileSync(
        path.join(repoDir, "playwright-auth", "extra_session.json"),
        "{}",
        "utf8"
      );
      fs.unlinkSync(path.join(repoDir, "data", "mindx_bot.db-shm"));
      const after = snapshotProtectedHashes(repoDir);
      const driftRes = compareProtectedHashSnapshots(before, after);
      assert.equal(driftRes.status, "FAIL");
      assert.ok(driftRes.detail.includes("changed (1):") && driftRes.detail.includes("mindx_bot.db-wal"), driftRes.detail);
      assert.ok(
        driftRes.detail.includes("added (2):") &&
          driftRes.detail.includes("data/config/substitute_classes.json (MISSING ->") &&
          driftRes.detail.includes("playwright-auth/extra_session.json (MISSING ->"),
        driftRes.detail
      );
      assert.ok(
        driftRes.detail.includes("removed (1):") &&
          driftRes.detail.includes("data/mindx_bot.db-shm") &&
          driftRes.detail.includes("-> MISSING)"),
        driftRes.detail
      );

      // P2-3: GATE-07 requires valid, fresh, untampered SHA-256 rule-loading evidence
      assert.equal(validateRuleLoadingEvidence(null).status, "HOLD");
      const evPath = path.join(tmp, "rule-evidence.json");
      const body: RuleLoadingEvidenceBody = {
        schemaVersion: 1,
        verifiedAt: new Date().toISOString(),
        pluginRpc: {
          discovered: true,
          disabled: false,
          isGlobal: true,
          rulePaths: ["C:\\Users\\Anon\\.gemini\\config\\plugins\\karpathy-engineering-guardrails\\rules\\AGENTS.md"],
          skills: ["karpathy-guidelines"],
        },
        workspaceProbe: {
          conversationId: "cid-ws",
          workspaceRulesConfirmed: [
            "anti-assumption.md",
            "release-verification.md",
            "team-workflow.md",
            "graphify.md",
          ],
          globalPluginRuleConfirmed: true,
          skillsConfirmed: { karpathyGuidelines: true, ponytail: true },
          responseExcerpt: "verified",
        },
        globalProbe: {
          conversationId: "cid-gl",
          globalPluginRuleConfirmed: true,
          karpathySkillConfirmed: true,
          responseExcerpt: "verified",
        },
        swarmRuntimeNote: "verified",
      };
      const validArtifact = { ...body, digestSha256: computeRuleEvidenceDigest(body) };
      fs.writeFileSync(evPath, JSON.stringify(validArtifact, null, 2), "utf8");
      assert.equal(validateRuleLoadingEvidence(evPath).status, "PASS");

      // Tampering with artifact without recomputing digest => immediate FAIL (NO-GO)
      fs.writeFileSync(
        evPath,
        JSON.stringify({ ...validArtifact, globalProbe: { ...body.globalProbe, globalPluginRuleConfirmed: false } }),
        "utf8"
      );
      assert.equal(validateRuleLoadingEvidence(evPath).status, "FAIL");

      // Deprecated honor-system flag MUST throw fail-closed
      assert.throws(() => parseCliArgs(["--scope", "rules", "--rule-session-verified"]), /removed/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  check("[RG-06] Real CLI enforces HOLD/fail-closed AND executes via Windows junction/symlink (P2-1)", () => {
    const scriptRel = "scripts/release-gate-verify.ts";
    const extNoLive = runGateCli(scriptRel, ["--scope=external", "--skip-tsc", "--json"]);
    assert.equal(
      extNoLive.status,
      2,
      formatGateCliFailure(`Expected exit 2 (HOLD), got ${extNoLive.status}`, extNoLive)
    );
    const extJson = JSON.parse(extNoLive.stdout.slice(extNoLive.stdout.indexOf("{")));
    assert.equal(extJson.verdict, "HOLD");
    assert.ok(extJson.missingEvidence.some((m: string) => m.includes("GATE-06")));

    const rulesNoProof = runGateCli(scriptRel, ["--scope=rules", "--skip-tsc", "--json"]);
    assert.equal(
      rulesNoProof.status,
      2,
      formatGateCliFailure(`Expected exit 2 (HOLD), got ${rulesNoProof.status}`, rulesNoProof)
    );
    const rulesJson = JSON.parse(rulesNoProof.stdout.slice(rulesNoProof.stdout.indexOf("{")));
    assert.equal(rulesJson.verdict, "HOLD");
    assert.ok(rulesJson.missingEvidence.some((m: string) => m.includes("GATE-07")));

    const typoFlag = runGateCli(scriptRel, ["--scop", "external", "--skip-tsc"]);
    assert.equal(
      typoFlag.status,
      1,
      formatGateCliFailure(`Typo flag must fail closed exit 1, got ${typoFlag.status}`, typoFlag)
    );

    const deprecatedFlag = runGateCli(scriptRel, ["--scope=rules", "--rule-session-verified"]);
    assert.equal(
      deprecatedFlag.status,
      1,
      formatGateCliFailure(
        `Removed honor-system flag must fail closed exit 1, got ${deprecatedFlag.status}`,
        deprecatedFlag
      )
    );

    // Broken GIT_DIR with --scope core MUST return HOLD (exit 2), NEVER GO (exit 0)!
    const brokenGitRes = runGateCli(
      scriptRel,
      ["--scope=core", "--skip-tsc", "--json"],
      { ...process.env, GIT_DIR: path.join(os.tmpdir(), "nonexistent-mindx-git-dir-xyz") }
    );
    assert.equal(
      brokenGitRes.status,
      2,
      formatGateCliFailure(
        `Broken GIT_DIR with --scope=core MUST return HOLD exit 2, got ${brokenGitRes.status}`,
        brokenGitRes
      )
    );
    const brokenGitJson = JSON.parse(brokenGitRes.stdout.slice(brokenGitRes.stdout.indexOf("{")));
    assert.ok(
      brokenGitJson.missingEvidence.some((m: string) => m.includes("GATE-00")),
      "Broken GIT_DIR HOLD must cite GATE-00"
    );

    // P2-1 regression test: invoke release-gate-verify.ts via a real Windows junction / symlink in os.tmpdir()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg06-link-"));
    const linkedScriptsDir = path.join(tmp, "scripts-link");
    try {
      fs.symlinkSync(
        path.join(REPO_ROOT, "scripts"),
        linkedScriptsDir,
        process.platform === "win32" ? "junction" : "dir"
      );
      const viaLinkBadFlag = runGateCli(path.join(linkedScriptsDir, "release-gate-verify.ts"), [
        "--scop",
        "external",
      ]);
      assert.equal(
        viaLinkBadFlag.status,
        1,
        formatGateCliFailure(
          `Junction/symlink invocation MUST NOT silently exit 0 on bad flag (got ${viaLinkBadFlag.status})`,
          viaLinkBadFlag
        )
      );
      const viaLinkHold = runGateCli(path.join(linkedScriptsDir, "release-gate-verify.ts"), [
        "--scope=rules",
        "--skip-tsc",
        "--json",
      ]);
      assert.equal(
        viaLinkHold.status,
        2,
        formatGateCliFailure(
          `Junction/symlink invocation MUST execute gate and return HOLD exit 2 (got ${viaLinkHold.status})`,
          viaLinkHold
        )
      );
    } finally {
      try {
        if (process.platform === "win32") {
          fs.rmdirSync(linkedScriptsDir);
        } else {
          fs.unlinkSync(linkedScriptsDir);
        }
      } catch {
        fs.rmSync(linkedScriptsDir, { recursive: true, force: true });
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await checkAsync("[RG-07] GATE-02C runCoreIsolatedTestSuites fails closed on missing/failing suites (0/7, 6/7, 1-fail -> FAIL; 7/7 -> PASS)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg07-"));
    try {
      const total = CORE_ISOLATED_TEST_SUITES.length;
      const writeStubs = (dir: string, suites: readonly string[], failing?: string) => {
        for (const rel of suites) {
          const full = path.join(dir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(
            full,
            failing === rel
              ? `console.error("RG07_FAIL_${path.basename(rel)}"); process.exit(1);\n`
              : `console.log("RG07_OK_${path.basename(rel)}"); process.exit(0);\n`,
            "utf8"
          );
        }
      };

      // 0/7 missing -> FAIL naming all missing suites
      const emptyDir = path.join(tmp, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      const resZero = await runCoreIsolatedTestSuites(emptyDir);
      assert.equal(resZero.status, "FAIL", `0/${total} MUST FAIL, got ${resZero.status}: ${resZero.detail}`);
      for (const s of CORE_ISOLATED_TEST_SUITES) {
        assert.ok(resZero.detail.includes(path.basename(s)), `0/${total} detail must list ${path.basename(s)}`);
      }

      // 6/7 partial -> FAIL naming the missing suite
      const partialDir = path.join(tmp, "partial");
      fs.mkdirSync(partialDir, { recursive: true });
      const omitted = CORE_ISOLATED_TEST_SUITES[total - 1];
      writeStubs(partialDir, CORE_ISOLATED_TEST_SUITES.slice(0, total - 1));
      const resPartial = await runCoreIsolatedTestSuites(partialDir);
      assert.equal(resPartial.status, "FAIL", `6/${total} MUST FAIL, got ${resPartial.status}: ${resPartial.detail}`);
      assert.ok(resPartial.detail.includes(path.basename(omitted)), `6/${total} detail must list ${path.basename(omitted)}`);
      assert.ok(resPartial.detail.includes(`/${total}`), `6/${total} detail must show denominator /${total}`);

      // 7/7 passing -> PASS
      const fullDir = path.join(tmp, "full-pass");
      fs.mkdirSync(fullDir, { recursive: true });
      writeStubs(fullDir, CORE_ISOLATED_TEST_SUITES);
      const resFull = await runCoreIsolatedTestSuites(fullDir);
      assert.equal(resFull.status, "PASS", `7/${total} MUST PASS, got ${resFull.status}: ${resFull.detail}`);
      assert.ok(resFull.detail.includes(`${total}/${total}`), `7/${total} detail must show ${total}/${total}`);

      // 7/7 with 1 failing suite -> FAIL
      const failDir = path.join(tmp, "full-fail");
      fs.mkdirSync(failDir, { recursive: true });
      const broken = CORE_ISOLATED_TEST_SUITES[1];
      writeStubs(failDir, CORE_ISOLATED_TEST_SUITES, broken);
      const resFail = await runCoreIsolatedTestSuites(failDir);
      assert.equal(resFail.status, "FAIL", `Failing suite MUST FAIL, got ${resFail.status}: ${resFail.detail}`);
      assert.ok(resFail.detail.includes(path.basename(broken)), `Failing detail must list ${path.basename(broken)}`);
      assert.ok(resFail.detail.includes(`1/${total}`), `Failing detail must show 1/${total}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log(`\n✅ PASS ${passed}/7 Release Verification Gate tests.`);
}

run().catch((err) => {
  console.error("❌ Release Verification Gate test suite failed:", err);
  process.exit(1);
});
