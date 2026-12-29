/**
 * Audit Wave 2 Regression Suite (#15A, #15B, #13, #17) — Strictly isolated in `os.tmpdir()`.
 *
 * Covers:
 * - [W2-15A] LEGO Robotics class detection parity across `competency-specs.ts`,
 *            `sqlite.ts` (`isLegoRoboticsClassCode`), and `spck-ui-helpers.ts`
 *            (`isLegoRoboticsClassUi`), plus verifying `competency-specs.ts` has 0 Node/server imports.
 * - [W2-15B] Shared browser-safe `src/lib/http/client-json.ts` (`readClientJson`, `isPlainObject`):
 *            200 ok (`success: true`), 200 `success: false`, 200 missing `success`,
 *            409 conflict (both `success: false` and `success: true`), malformed JSON,
 *            non-object JSON (`null`, array, string, number, boolean), plus 0 Node/server imports.
 * - [W2-13]  Verified removal of unused dead exports (`getAdminEmailPublicConfigStatus`,
 *            `AdminTeachingCampusSnapshot`, `LOCKED_GOOGLE_FORM_SUBMISSION_STATUSES`,
 *            `IN_FLIGHT_GOOGLE_FORM_SUBMISSION_STATUSES`).
 * - [W2-17]  Generated `tsconfig.tsbuildinfo` and `next-env.d.ts` are gitignored and untracked
 *            (works both on a fresh clone before build and on a working repo after build),
 *            and disk preservation is verified inside a clean temporary git repository.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isolatedTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-w2-dedup-hygiene-"));
const isolatedDataDir = path.join(isolatedTempRoot, "data");
const isolatedConfigDir = path.join(isolatedDataDir, "config");
fs.mkdirSync(isolatedConfigDir, { recursive: true });

process.env.MINDX_DISABLE_SCHEDULER = "1";
process.env.MINDX_DATA_DIR = isolatedDataDir;
process.env.MINDX_DB_PATH = path.join(isolatedDataDir, "mindx_bot.db");
process.env.MINDX_CONFIG_DIR = isolatedConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(isolatedDataDir, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(isolatedConfigDir, "lms_class_ids.json");

function makeResponse(body: string, status: number, contentType = "application/json"): Response {
  return new Response(body, {
    status,
    headers: { "content-type": contentType },
  });
}

async function main() {
  console.log("=== Audit Wave 2 Regression Suite (#15A LEGO Dedup, #15B client-json, #13, #17) ===");

  const repoRoot = process.cwd();
  const { isLegoRoboticsClassCodePure } = await import("@/lib/checkpoint/competency-specs");
  const { closeDb, isLegoRoboticsClassCode } = await import("@/lib/db/sqlite");
  const { isLegoRoboticsClassUi } = await import("@/lib/spck/spck-ui-helpers");
  const { isPlainObject, readClientJson } = await import("@/lib/http/client-json");

  let passed = 0;

  try {
    // =========================================================================
    // [W2-15A] LEGO Robotics class detector parity & client-safety check
    // =========================================================================
    const compSpecsSrc = fs.readFileSync(
      path.join(repoRoot, "src", "lib", "checkpoint", "competency-specs.ts"),
      "utf8"
    );
    assert.equal(
      /^\s*import\s/m.test(compSpecsSrc),
      false,
      "src/lib/checkpoint/competency-specs.ts must remain 100% pure with 0 imports"
    );

    const legoCases: Array<{
      classId?: string | null;
      courseName?: string | null;
      expected: boolean;
      label: string;
    }> = [
      // Positive LEGO classes
      { classId: "VT-KIND-ROB4I01", expected: true, label: "KIND-ROB4I01" },
      { classId: "VT-KIND-ROB4B04", expected: true, label: "KIND-ROB4B04" },
      { classId: "VT-KIND-ROB4A03", expected: true, label: "KIND-ROB4A03" },
      { classId: "VT-ROB6B02", expected: true, label: "ROB6B02" },
      { classId: "VT-ROB4+", expected: true, label: "ROB4+" },
      { classId: "VT-LEGO-01", expected: true, label: "LEGO-01" },
      { classId: "VT-KIRO05", expected: true, label: "KIRO05" },
      { classId: "VT-KIND-26", courseName: "Robotics 4+ Basic", expected: true, label: "courseName Robotics 4+" },
      { classId: "VT-CLASS-01", courseName: "RBT 6+ Intensive", expected: true, label: "courseName RBT 6+" },
      { classId: "vt-kind-rob4b01", expected: true, label: "lowercase KIND-ROB4B" },
      // Negative: regular Robotics (non-LEGO)
      { classId: "VT-ROB-PREB01", expected: false, label: "PREB robotics" },
      { classId: "VT-ROB-ARMA02", expected: false, label: "ARMA robotics" },
      { classId: "VT-ROB-SEMII03", expected: false, label: "SEMII robotics" },
      { classId: "VT-VEX01", expected: false, label: "VEX robotics" },
      { classId: "VT-SPIKE02", expected: false, label: "SPIKE robotics" },
      // Negative: Coding classes
      { classId: "VT-C4K-JSB16", expected: false, label: "JSB coding" },
      { classId: "VT-C4K-CSA04-HB", expected: false, label: "CSA coding" },
      { classId: "VT-C4K-PTI12", expected: false, label: "PTI coding" },
      { classId: "VT-C4K-SB09", expected: false, label: "SB coding" },
      // Negative: empty / null / whitespace / unrelated course names
      { classId: "", courseName: "", expected: false, label: "empty strings" },
      { classId: null, courseName: undefined, expected: false, label: "null/undefined" },
      { classId: "   ", courseName: "   ", expected: false, label: "whitespace only" },
      { classId: "VT-C4K-GI34", courseName: "Game Intensive", expected: false, label: "unrelated courseName" },
    ];

    for (const tc of legoCases) {
      const pureRes = isLegoRoboticsClassCodePure(tc.classId, tc.courseName);
      const dbRes = isLegoRoboticsClassCode(tc.classId, tc.courseName);
      const uiRes = isLegoRoboticsClassUi(tc.classId, tc.courseName);
      assert.equal(pureRes, tc.expected, `[W2-15A pure] ${tc.label}`);
      assert.equal(dbRes, pureRes, `[W2-15A sqlite parity] ${tc.label}`);
      assert.equal(uiRes, pureRes, `[W2-15A spck-ui parity] ${tc.label}`);
    }
    passed++;
    console.log(`  PASS  [W2-15A] LEGO Robotics parity verified across ${legoCases.length} cases (competency-specs / sqlite / spck-ui-helpers)`);

    // =========================================================================
    // [W2-15B] Shared browser-safe client-json helper
    // =========================================================================
    const clientJsonSrc = fs.readFileSync(
      path.join(repoRoot, "src", "lib", "http", "client-json.ts"),
      "utf8"
    );
    assert.equal(
      /from\s+["']node:|require\s*\(|process\.env/i.test(clientJsonSrc),
      false,
      "src/lib/http/client-json.ts must be 100% browser-safe (0 Node/server imports or process.env)"
    );

    // isPlainObject checks
    assert.equal(isPlainObject({ a: 1 }), true);
    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(null), false);
    assert.equal(isPlainObject(undefined), false);
    assert.equal(isPlainObject([]), false);
    assert.equal(isPlainObject("str"), false);
    assert.equal(isPlainObject(123), false);
    assert.equal(isPlainObject(true), false);

    // 1. HTTP 200 with success: true
    const r200Ok = await readClientJson(makeResponse(JSON.stringify({ success: true, profile: { id: 1 } }), 200));
    assert.equal(r200Ok.ok, true);
    assert.equal(r200Ok.status, 200);
    assert.deepEqual(r200Ok.data, { success: true, profile: { id: 1 } });

    // 2. HTTP 200 with success: false
    const r200False = await readClientJson(makeResponse(JSON.stringify({ success: false, error: "Validation failed" }), 200));
    assert.equal(r200False.ok, false);
    assert.equal(r200False.status, 200);
    assert.equal(r200False.data.error, "Validation failed");

    // 3. HTTP 200 missing success field
    const r200NoFlag = await readClientJson(makeResponse(JSON.stringify({ foo: "bar" }), 200));
    assert.equal(r200NoFlag.ok, false);
    assert.equal(r200NoFlag.status, 200);
    assert.equal(r200NoFlag.data.foo, "bar");

    // 4. HTTP 409 conflict (success: false AND even if body says success: true)
    const r409 = await readClientJson(makeResponse(JSON.stringify({ success: false, code: "CONFLICT", error: "Already locked" }), 409));
    assert.equal(r409.ok, false);
    assert.equal(r409.status, 409);
    assert.equal(r409.data.code, "CONFLICT");
    assert.equal(r409.data.error, "Already locked");

    const r409Weird = await readClientJson(makeResponse(JSON.stringify({ success: true, code: "CONFLICT" }), 409));
    assert.equal(r409Weird.ok, false, "Non-2xx response MUST have ok=false even if body has success:true");
    assert.equal(r409Weird.status, 409);
    assert.equal(r409Weird.data.code, "CONFLICT");

    // 5. Malformed JSON (e.g. HTML 502 or truncated JSON on 200)
    const rMalformed502 = await readClientJson(makeResponse("<html>502 Bad Gateway</html>", 502, "text/html"));
    assert.equal(rMalformed502.ok, false);
    assert.equal(rMalformed502.status, 502);
    assert.deepEqual(rMalformed502.data, {});

    const rMalformed200 = await readClientJson(makeResponse("{invalid-json", 200));
    assert.equal(rMalformed200.ok, false);
    assert.equal(rMalformed200.status, 200);
    assert.deepEqual(rMalformed200.data, {});

    // 6. Non-object JSON payloads (null, array, string, number, boolean)
    for (const rawBody of ["null", "[1,2,3]", '"hello"', "42", "true"]) {
      const rNonObj = await readClientJson(makeResponse(rawBody, 200));
      assert.equal(rNonObj.ok, false, `Non-object JSON ${rawBody} must return ok=false`);
      assert.equal(rNonObj.status, 200);
      assert.deepEqual(rNonObj.data, {}, `Non-object JSON ${rawBody} must normalize data to {}`);
    }

    passed++;
    console.log("  PASS  [W2-15B] readClientJson & isPlainObject verified (200 ok, 200 success:false, 409, malformed, non-object)");

    // =========================================================================
    // [W2-13] Dead symbols removed from admin-email-service, admin-teaching-scraper, google-form/types
    // =========================================================================
    const emailSvcSrc = fs.readFileSync(
      path.join(repoRoot, "src", "lib", "admin-center", "admin-email-service.ts"),
      "utf8"
    );
    const teachScraperSrc = fs.readFileSync(
      path.join(repoRoot, "src", "lib", "admin-center", "admin-teaching-scraper.ts"),
      "utf8"
    );
    const gfTypesSrc = fs.readFileSync(
      path.join(repoRoot, "src", "lib", "google-form", "types.ts"),
      "utf8"
    );
    assert.equal(emailSvcSrc.includes("getAdminEmailPublicConfigStatus"), false);
    assert.equal(teachScraperSrc.includes("AdminTeachingCampusSnapshot"), false);
    assert.equal(gfTypesSrc.includes("LOCKED_GOOGLE_FORM_SUBMISSION_STATUSES"), false);
    assert.equal(gfTypesSrc.includes("IN_FLIGHT_GOOGLE_FORM_SUBMISSION_STATUSES"), false);
    passed++;
    console.log("  PASS  [W2-13] Verified dead symbols cleanly removed across 3 files");

    // =========================================================================
    // [W2-17] tsconfig.tsbuildinfo & next-env.d.ts ignored + untracked (works on fresh clone too)
    //         + isolated temp git repo proves disk preservation & clean `git status --porcelain`
    // =========================================================================
    const generatedIgnoreFiles = ["tsconfig.tsbuildinfo", "next-env.d.ts"] as const;
    for (const genFile of generatedIgnoreFiles) {
      const ignoreRes = spawnSync("git", ["check-ignore", genFile], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(ignoreRes.error ?? null, null, `git check-ignore failed to run for ${genFile}`);
      assert.equal(ignoreRes.status, 0, `${genFile} must be ignored by .gitignore`);

      const trackedRes = spawnSync("git", ["ls-files", "--error-unmatch", genFile], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(trackedRes.error ?? null, null, `git ls-files failed to run for ${genFile}`);
      assert.notEqual(trackedRes.status, 0, `${genFile} must be untracked in git index`);
    }

    // Verify disk-preservation & clean git status inside a temporary git repo using repo's .gitignore
    const tempGitRepo = path.join(isolatedTempRoot, "w2-17-hygiene-git-repo");
    fs.mkdirSync(tempGitRepo, { recursive: true });
    fs.copyFileSync(path.join(repoRoot, ".gitignore"), path.join(tempGitRepo, ".gitignore"));

    const gitInit = spawnSync("git", ["init"], { cwd: tempGitRepo, encoding: "utf8" });
    assert.equal(gitInit.status, 0, `git init in temp repo failed: ${gitInit.stderr}`);

    const gitAdd = spawnSync("git", ["add", ".gitignore"], { cwd: tempGitRepo, encoding: "utf8" });
    assert.equal(gitAdd.status, 0, `git add .gitignore failed: ${gitAdd.stderr}`);

    const gitCommit = spawnSync(
      "git",
      [
        "-c",
        "user.name=MindX Test",
        "-c",
        "user.email=test@mindx.local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "seed gitignore",
      ],
      { cwd: tempGitRepo, encoding: "utf8" }
    );
    assert.equal(gitCommit.status, 0, `git commit in temp repo failed: ${gitCommit.stderr}`);

    const tempSamples: Record<(typeof generatedIgnoreFiles)[number], string> = {
      "tsconfig.tsbuildinfo": '{"version":"5.0.0","probe":"w2-17"}\n',
      "next-env.d.ts": '/// <reference types="next" />\n// probe w2-17\n',
    };
    for (const genFile of generatedIgnoreFiles) {
      fs.writeFileSync(path.join(tempGitRepo, genFile), tempSamples[genFile], "utf8");
    }

    const tempStatus = spawnSync("git", ["status", "--porcelain"], {
      cwd: tempGitRepo,
      encoding: "utf8",
    });
    assert.equal(tempStatus.status, 0, `git status --porcelain failed: ${tempStatus.stderr}`);
    assert.equal(
      tempStatus.stdout.trim(),
      "",
      `Generated files must stay ignored (clean git status --porcelain), got: ${tempStatus.stdout}`
    );

    const tempStatusIgnored = spawnSync("git", ["status", "--porcelain", "--ignored"], {
      cwd: tempGitRepo,
      encoding: "utf8",
    });
    assert.equal(tempStatusIgnored.status, 0);
    for (const genFile of generatedIgnoreFiles) {
      const tempIgnore = spawnSync("git", ["check-ignore", genFile], {
        cwd: tempGitRepo,
        encoding: "utf8",
      });
      assert.equal(tempIgnore.status, 0, `[temp repo] ${genFile} must be ignored`);
      const tempTracked = spawnSync("git", ["ls-files", "--error-unmatch", genFile], {
        cwd: tempGitRepo,
        encoding: "utf8",
      });
      assert.notEqual(tempTracked.status, 0, `[temp repo] ${genFile} must be untracked`);
      assert.ok(
        tempStatusIgnored.stdout.includes(`!! ${genFile}`),
        `[temp repo] git status --ignored must show '!! ${genFile}', got: ${tempStatusIgnored.stdout}`
      );
      assert.equal(
        fs.readFileSync(path.join(tempGitRepo, genFile), "utf8"),
        tempSamples[genFile],
        `[temp repo] ${genFile} must remain preserved on disk`
      );
    }

    passed++;
    console.log(
      "  PASS  [W2-17] tsconfig.tsbuildinfo & next-env.d.ts gitignored, untracked & disk-preservation verified in temp git repo"
    );

    console.log(`\n✅ PASS ${passed}/4 Audit Wave 2 Dedup & Hygiene tests.`);
  } finally {
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(isolatedTempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ AUDIT WAVE 2 DEDUP/HYGIENE TEST FAILED:", err);
  process.exit(1);
});
