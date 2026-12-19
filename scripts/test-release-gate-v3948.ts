/**
 * Isolated Regression Suite for the GO / HOLD / NO-GO Release Acceptance Gate.
 *
 * Proves all three verdicts deterministically in `os.tmpdir()` (0 writes to real repo/data):
 * - [RG-01] computeVerdictFromChecks: GO (exit 0), HOLD (exit 2), NO-GO (exit 1), NO-GO beats HOLD
 * - [RG-02] validateRuleAndSkillConfig: rejects missing YAML frontmatter (old team-workflow.md bug!)
 *           and accepts valid trigger: always_on + global plugin + ponytail intact
 * - [RG-03] auditFixtureVault: catches PII leak -> NO-GO; catches stale external fixture -> HOLD; clean -> PASS
 * - [RG-04] auditApiRoutesAndClientSecrets: catches non-route API export & client secret leak -> NO-GO
 * - [RG-05] Live CLI exit code checks on current repo:
 *           --scope external (without --live) MUST return HOLD (exit 2), NEVER GO!
 *           --scope rules (without --rule-session-verified) MUST return HOLD (exit 2), NEVER GO!
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditApiRoutesAndClientSecrets,
  auditFixtureVault,
  computeVerdictFromChecks,
  parseYamlFrontmatter,
  validateRuleAndSkillConfig,
} from "./release-gate-verify";
import { REQUIRED_REAL_FIXTURE_FILES } from "./lib/fixture-sanitizer";

const REPO_ROOT = process.cwd();

function makeValidSandboxRepo(root: string): { repoDir: string; pluginDir: string } {
  const repoDir = path.join(root, "repo");
  const pluginDir = path.join(root, "global-plugin");
  fs.mkdirSync(path.join(repoDir, ".agents", "rules"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".agents", "skills", "ponytail"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "tests", "fixtures", "mindx-real"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "app", "api", "health"), { recursive: true });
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

function run() {
  let passed = 0;
  const check = (name: string, fn: () => void) => {
    fn();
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

      // Reproduce the exact pre-fix team-workflow.md bug (no YAML frontmatter!)
      fs.writeFileSync(
        path.join(repoDir, ".agents", "rules", "team-workflow.md"),
        "# QUY TẮC PHỐI HỢP ĐỘI NGŨ\nNo frontmatter here.\n",
        "utf8"
      );
      const broken = validateRuleAndSkillConfig(repoDir, pluginDir);
      assert.equal(broken.status, "FAIL");
      assert.ok(broken.detail.includes("team-workflow.md") && broken.detail.includes("frontmatter"));

      // Verify multiline YAML description parser works
      const fm = parseYamlFrontmatter("---\nname: test\ndescription: >-\n  line one\n  line two\n---\nBody");
      assert.equal(fm?.name, "test");
      assert.ok(fm?.description.includes("line one"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  check("[RG-03] Fixture vault gate blocks PII leak (NO-GO) and flags stale external fixture (HOLD)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg03-"));
    try {
      const { repoDir } = makeValidSandboxRepo(tmp);
      assert.equal(auditFixtureVault(repoDir, "external").status, "PASS");

      // Stale fixture (> 30 days) on external scope => HOLD
      const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      const jwtFile = path.join(repoDir, "tests", "fixtures", "mindx-real", "jwt-teacher.fixture.json");
      const parsed = JSON.parse(fs.readFileSync(jwtFile, "utf8"));
      parsed.harvestedAt = oldDate;
      fs.writeFileSync(jwtFile, JSON.stringify(parsed, null, 2), "utf8");
      assert.equal(auditFixtureVault(repoDir, "external").status, "HOLD");
      assert.equal(auditFixtureVault(repoDir, "core").status, "PASS");

      // Inject real email leak => immediate FAIL (NO-GO)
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

  check("[RG-04] Static security audit blocks non-route API export & client secret leak", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rg04-"));
    try {
      const { repoDir } = makeValidSandboxRepo(tmp);
      assert.equal(auditApiRoutesAndClientSecrets(repoDir).status, "PASS");

      // Non-route helper export in route.ts => FAIL
      fs.writeFileSync(
        path.join(repoDir, "src", "app", "api", "health", "route.ts"),
        `export function helperBad() {}\nexport async function GET() { return new Response("ok"); }\n`,
        "utf8"
      );
      const r1 = auditApiRoutesAndClientSecrets(repoDir);
      assert.equal(r1.status, "FAIL");
      assert.ok(r1.detail.includes("helperBad"));

      // Re-export list, export *, and export default in route.ts => FAIL (while export type stays allowed)
      fs.writeFileSync(
        path.join(repoDir, "src", "app", "api", "health", "route.ts"),
        `export type HealthOk = { ok: true };\nconst hidden = 1;\nexport { hidden };\nexport * from "./helper";\nexport default function badDefault() {}\nexport async function GET() { return new Response("ok"); }\n`,
        "utf8"
      );
      const r1b = auditApiRoutesAndClientSecrets(repoDir);
      assert.equal(r1b.status, "FAIL");
      assert.ok(r1b.detail.includes("export default"), "Must catch export default");
      assert.ok(r1b.detail.includes("export *"), "Must catch export * from");
      assert.ok(r1b.detail.includes("hidden"), "Must catch export { hidden }");

      // Valid export type / interface MUST still pass
      fs.writeFileSync(
        path.join(repoDir, "src", "app", "api", "health", "route.ts"),
        `export type HealthOk = { ok: true };\nexport { type HealthOk as PublicHealth };\nexport async function GET() { return new Response("ok"); }\n`,
        "utf8"
      );
      assert.equal(auditApiRoutesAndClientSecrets(repoDir).status, "PASS");

      // Restore route, inject client secret leak => FAIL
      fs.writeFileSync(
        path.join(repoDir, "src", "app", "api", "health", "route.ts"),
        `export async function GET() { return new Response("ok"); }\n`,
        "utf8"
      );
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

  check("[RG-05] Real CLI enforces HOLD (exit 2) when critical live/session evidence is omitted", () => {
    const runGateCli = (extraArgs: string[]) =>
      process.platform === "win32"
        ? spawnSync(
            process.env.ComSpec || "cmd.exe",
            ["/d", "/s", "/c", ["npx", "tsx", "scripts/release-gate-verify.ts", ...extraArgs].join(" ")],
            { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }
          )
        : spawnSync("npx", ["tsx", "scripts/release-gate-verify.ts", ...extraArgs], {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: 60_000,
            stdio: ["ignore", "pipe", "pipe"],
          });

    const extNoLive = runGateCli(["--scope", "external", "--skip-tsc", "--json"]);
    assert.equal(extNoLive.status, 2, `Expected exit 2 (HOLD), got ${extNoLive.status}: ${extNoLive.stdout}`);
    const extJson = JSON.parse(extNoLive.stdout.slice(extNoLive.stdout.indexOf("{")));
    assert.equal(extJson.verdict, "HOLD");
    assert.ok(
      extJson.missingEvidence.some((m: string) => m.includes("GATE-06")),
      "HOLD must explicitly cite missing GATE-06 live canary evidence"
    );

    const rulesNoProof = runGateCli(["--scope=rules", "--skip-tsc", "--json"]);
    assert.equal(rulesNoProof.status, 2, `Expected exit 2 (HOLD) on --scope=rules, got ${rulesNoProof.status}: ${rulesNoProof.stdout}`);
    const rulesJson = JSON.parse(rulesNoProof.stdout.slice(rulesNoProof.stdout.indexOf("{")));
    assert.equal(rulesJson.verdict, "HOLD");
    assert.ok(
      rulesJson.missingEvidence.some((m: string) => m.includes("GATE-07")),
      "HOLD must explicitly cite missing GATE-07 fresh-session rule loading proof"
    );

    // Unknown/typoed flags or missing --scope value MUST fail closed (exit 1), NEVER default to core GO
    const typoFlag = runGateCli(["--scop", "external", "--skip-tsc"]);
    assert.equal(typoFlag.status, 1, `Typo flag must fail closed exit 1, got ${typoFlag.status}`);
    const missingScopeVal = runGateCli(["--scope", "--skip-tsc"]);
    assert.equal(missingScopeVal.status, 1, `Missing --scope value must fail closed exit 1, got ${missingScopeVal.status}`);
  });

  console.log(`\n✅ PASS ${passed}/5 Release Verification Gate tests.`);
}

run();
