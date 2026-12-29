/**
 * MINDX AUTOMATION BOT - AUDIT WAVE 1 REGRESSION SUITE (#03 & #04)
 * 100% isolated inside `os.tmpdir()` (`MINDX_DATA_DIR`, `MINDX_DISABLE_SCHEDULER=1`,
 * `MINDX_DISABLE_PORTAL_TUNNEL=1`, `ALLOWED_LOCAL_DIRS`, local bare Git repos via `GIT_CONFIG_*` `insteadOf`,
 * ZERO network/GitHub calls, ZERO mutations to real `data/` or `playwright-auth/`).
 *
 * Covers:
 * - [W1-04A] `deriveGithubPagesBaseUrl` & client parity for normal repo, dotted repo (`school.web.git`,
 *            `my.app`, trailing slash, SSH URL, `<owner>.github.io` root repo) + `deploy-web` API validation.
 * - [W1-04B] Repo switch A -> B with identical folder contents:
 *            deploy to bare repo A -> unchanged re-run skips on repo A -> switch to bare repo B
 *            DOES deploy to repo B, updates `relatedLinksJson` with repo B URL (replacing repo A URL),
 *            and client-side pre-filter `hasRelatedLinkForTargetGithubPages` matches target repo + classId.
 * - [W1-03A] Zero `.mindx-students.json` committed in bare repo A or repo B Git trees;
 *            collision map persists locally at `<MINDX_DATA_DIR>/config/spck-web-slug-maps/<classId>.json`,
 *            migrates legacy clone `.mindx-students.json` when present, and disambiguates duplicate names.
 * - [W1-03B] Student Portal decoupling:
 *            - `autoUploadDrive=true, autoDeployWeb=false` -> 0 GitHub Pages deploys (Drive only)
 *            - `autoUploadDrive=false, autoDeployWeb=true` + custom `webRepoUrl` -> 0 Drive uploads,
 *              1 GitHub Pages deploy receiving exact `webRepoUrl`
 *            - `/api/spck/student-portal` supports `start` (`autoDeployWeb` + `webRepoUrl`),
 *              `toggle_auto_web`, invalid `webRepoUrl` -> 400, default OFF
 *            - Optional `SPCK_WEB_REPO_URL` env override with Owner's default fallback preserved.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-w1-spck-web-"));
const tempDataDir = path.join(tempRoot, "data");
const tempDbPath = path.join(tempDataDir, "mindx_test.db");
const tempSpckRoot = path.join(tempRoot, "spck_classes");
const tempRoleDir = path.join(tempRoot, "role-state");
const tempPlaywrightDir = path.join(tempRoot, "playwright-auth");
const bareRepoA = path.join(tempRoot, "bare-repo-a.git");
const bareRepoB = path.join(tempRoot, "bare-repo-b-school.web.git");
const bareRepoLegacy = path.join(tempRoot, "bare-repo-legacy.git");
const bareRepoUnchangedLegacy = path.join(tempRoot, "bare-repo-unchanged-legacy.git");
const bareRepoIsoB = path.join(tempRoot, "bare-repo-iso-b.git");
const bareRepoConflict = path.join(tempRoot, "bare-repo-conflict.git");
const bareRepoSingleLost = path.join(tempRoot, "bare-repo-single-lost.git");
const bareRepoDefaultMig = path.join(tempRoot, "bare-repo-default-mig.git");
const bareRepoCorruptLegacy = path.join(tempRoot, "bare-repo-corrupt-legacy.git");
const bareRepoPartialMap = path.join(tempRoot, "bare-repo-partial-map.git");
const bareRepoDanglingLink = path.join(tempRoot, "bare-repo-dangling-link.git");

fs.mkdirSync(path.join(tempDataDir, "config"), { recursive: true });
fs.mkdirSync(tempSpckRoot, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });
fs.mkdirSync(tempPlaywrightDir, { recursive: true });

const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64"
);
fs.writeFileSync(
  path.join(tempDataDir, "config", "default-spck-thumbnail.png"),
  MINIMAL_1X1_PNG
);
fs.writeFileSync(path.join(tempDataDir, "config", "lms_class_ids.json"), "{}\n", "utf8");
fs.writeFileSync(path.join(tempDataDir, "running_classes.json"), "[]\n", "utf8");

// Set isolated env BEFORE any project module import
const prevEnv: Record<string, string | undefined> = {
  MINDX_DATA_DIR: process.env.MINDX_DATA_DIR,
  MINDX_DB_PATH: process.env.MINDX_DB_PATH,
  MINDX_CONFIG_DIR: process.env.MINDX_CONFIG_DIR,
  MINDX_RUNNING_CLASSES_PATH: process.env.MINDX_RUNNING_CLASSES_PATH,
  MINDX_LMS_CLASS_IDS_PATH: process.env.MINDX_LMS_CLASS_IDS_PATH,
  MINDX_ROLE_STATE_DIR: process.env.MINDX_ROLE_STATE_DIR,
  MINDX_PLAYWRIGHT_AUTH_DIR: process.env.MINDX_PLAYWRIGHT_AUTH_DIR,
  ALLOWED_LOCAL_DIRS: process.env.ALLOWED_LOCAL_DIRS,
  MINDX_DISABLE_SCHEDULER: process.env.MINDX_DISABLE_SCHEDULER,
  MINDX_DISABLE_PORTAL_TUNNEL: process.env.MINDX_DISABLE_PORTAL_TUNNEL,
  SPCK_WEB_REPO_URL: process.env.SPCK_WEB_REPO_URL,
  GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
  GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
  GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
  GIT_CONFIG_KEY_1: process.env.GIT_CONFIG_KEY_1,
  GIT_CONFIG_VALUE_1: process.env.GIT_CONFIG_VALUE_1,
  GIT_CONFIG_KEY_2: process.env.GIT_CONFIG_KEY_2,
  GIT_CONFIG_VALUE_2: process.env.GIT_CONFIG_VALUE_2,
  GIT_CONFIG_KEY_3: process.env.GIT_CONFIG_KEY_3,
  GIT_CONFIG_VALUE_3: process.env.GIT_CONFIG_VALUE_3,
  GIT_CONFIG_KEY_4: process.env.GIT_CONFIG_KEY_4,
  GIT_CONFIG_VALUE_4: process.env.GIT_CONFIG_VALUE_4,
  GIT_CONFIG_KEY_5: process.env.GIT_CONFIG_KEY_5,
  GIT_CONFIG_VALUE_5: process.env.GIT_CONFIG_VALUE_5,
  GIT_CONFIG_KEY_6: process.env.GIT_CONFIG_KEY_6,
  GIT_CONFIG_VALUE_6: process.env.GIT_CONFIG_VALUE_6,
  GIT_CONFIG_KEY_7: process.env.GIT_CONFIG_KEY_7,
  GIT_CONFIG_VALUE_7: process.env.GIT_CONFIG_VALUE_7,
  GIT_CONFIG_KEY_8: process.env.GIT_CONFIG_KEY_8,
  GIT_CONFIG_VALUE_8: process.env.GIT_CONFIG_VALUE_8,
  GIT_CONFIG_KEY_9: process.env.GIT_CONFIG_KEY_9,
  GIT_CONFIG_VALUE_9: process.env.GIT_CONFIG_VALUE_9,
  GIT_CONFIG_KEY_10: process.env.GIT_CONFIG_KEY_10,
  GIT_CONFIG_VALUE_10: process.env.GIT_CONFIG_VALUE_10,
};

delete process.env.MINDX_CONFIG_DIR;
delete process.env.SPCK_WEB_REPO_URL;
process.env.MINDX_DATA_DIR = tempDataDir;
process.env.MINDX_DB_PATH = tempDbPath;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempDataDir, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempDataDir, "config", "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.MINDX_PLAYWRIGHT_AUTH_DIR = tempPlaywrightDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_DISABLE_SCHEDULER = "1";
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

const REPO_A_URL = "https://github.com/org-alpha/web-showcase.git";
const REPO_B_URL = "https://github.com/org-beta/school.web.git";
const REPO_LEGACY_URL = "https://github.com/org-legacy/legacy.site.git";
const REPO_UNCHANGED_LEGACY_URL = "https://github.com/org-unchanged/legacy.clean.git";
const REPO_ISO_B_URL = "https://github.com/org-iso/repo.b.git";
const REPO_CONFLICT_URL = "https://github.com/org-conflict/conflict.site.git";
const REPO_SINGLE_LOST_URL = "https://github.com/org-single/lost.map.git";
const REPO_DEFAULT_MIG_URL = "https://github.com/org-defmig/default.mig.git";
const REPO_CORRUPT_LEGACY_URL = "https://github.com/org-corrupt/legacy.bad.git";
const REPO_PARTIAL_MAP_URL = "https://github.com/org-partial/partial.map.git";
const REPO_DANGLING_LINK_URL = "https://github.com/org-dangling/dangling.link.git";

function toGitLocalUrl(dirPath: string): string {
  return dirPath.replace(/\\/g, "/");
}

function makeLocalJsonRequest(url: string, body?: unknown, method = "POST"): Request {
  return new Request(url, {
    method,
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 15_000,
  intervalMs = 50
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

async function run() {
  console.log("=== AUDIT WAVE 1 TEST: SPCK WEB DEPLOYER & STUDENT PORTAL (#03, #04) ===");

  // Initialize isolated local bare git repos (ZERO network access)
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoA], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoB], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoLegacy], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoUnchangedLegacy], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoIsoB], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoConflict], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoSingleLost], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoDefaultMig], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoCorruptLegacy], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoPartialMap], {
    stdio: "ignore",
  });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepoDanglingLink], {
    stdio: "ignore",
  });

  // Redirect Git HTTPS URLs to local bare repos transparently (ZERO network calls!)
  process.env.GIT_CONFIG_COUNT = "11";
  process.env.GIT_CONFIG_KEY_0 = `url.${toGitLocalUrl(bareRepoA)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = REPO_A_URL;
  process.env.GIT_CONFIG_KEY_1 = `url.${toGitLocalUrl(bareRepoB)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_1 = REPO_B_URL;
  process.env.GIT_CONFIG_KEY_2 = `url.${toGitLocalUrl(bareRepoLegacy)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_2 = REPO_LEGACY_URL;
  process.env.GIT_CONFIG_KEY_3 = `url.${toGitLocalUrl(bareRepoUnchangedLegacy)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_3 = REPO_UNCHANGED_LEGACY_URL;
  process.env.GIT_CONFIG_KEY_4 = `url.${toGitLocalUrl(bareRepoIsoB)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_4 = REPO_ISO_B_URL;
  process.env.GIT_CONFIG_KEY_5 = `url.${toGitLocalUrl(bareRepoConflict)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_5 = REPO_CONFLICT_URL;
  process.env.GIT_CONFIG_KEY_6 = `url.${toGitLocalUrl(bareRepoSingleLost)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_6 = REPO_SINGLE_LOST_URL;
  process.env.GIT_CONFIG_KEY_7 = `url.${toGitLocalUrl(bareRepoDefaultMig)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_7 = REPO_DEFAULT_MIG_URL;
  process.env.GIT_CONFIG_KEY_8 = `url.${toGitLocalUrl(bareRepoCorruptLegacy)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_8 = REPO_CORRUPT_LEGACY_URL;
  process.env.GIT_CONFIG_KEY_9 = `url.${toGitLocalUrl(bareRepoPartialMap)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_9 = REPO_PARTIAL_MAP_URL;
  process.env.GIT_CONFIG_KEY_10 = `url.${toGitLocalUrl(bareRepoDanglingLink)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_10 = REPO_DANGLING_LINK_URL;

  const {
    closeDb,
    classSessionRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
  } = await import("@/lib/db/sqlite");
  const deployerMod = await import("@/lib/github/spck-web-deployer");
  const { SpckWebDeployer, deriveGithubPagesBaseUrl } = deployerMod;
  const { studentPortalManager } = await import(
    "@/lib/student-portal/student-portal-server"
  );
  const { SpckDriveUploader } = await import(
    "@/lib/playwright/spck-drive-uploader"
  );
  const { computeStudentFolderContentDigest } = await import(
    "@/lib/local-files/spck-scanner"
  );
  const { GET: portalGET, POST: portalPOST } = await import(
    "@/app/api/spck/student-portal/route"
  );
  const { POST: deployWebPOST } = await import(
    "@/app/api/spck/deploy-web/route"
  );
  const workflowMod = await import(
    "@/components/final-project/useSpckWorkflow"
  );

  try {
    // =========================================================================
    // [W1-04A] Dotted GitHub repo URL parsing + root `<owner>.github.io` + client parity
    // =========================================================================
    console.log("1. [W1-04A] Kiểm tra deriveGithubPagesBaseUrl với tên repo chứa dấu chấm, trailing slash & root repo...");
    const urlCases: Array<[string, string]> = [
      [
        "https://github.com/Banhtalon/WEB_PRODUCT_SHOW.git",
        "https://banhtalon.github.io/WEB_PRODUCT_SHOW",
      ],
      [
        "https://github.com/org/school.web.git",
        "https://org.github.io/school.web",
      ],
      [
        "https://github.com/org/my.app",
        "https://org.github.io/my.app",
      ],
      [
        "https://github.com/org/my.app/",
        "https://org.github.io/my.app",
      ],
      [
        "https://github.com/OrgName/school.web.git/",
        "https://orgname.github.io/school.web",
      ],
      [
        "git@github.com:MySchool/portal.v2.git",
        "https://myschool.github.io/portal.v2",
      ],
      [
        "https://github.com/MyOrg/myorg.github.io.git",
        "https://myorg.github.io",
      ],
      [
        "https://github.com/MyOrg/MyOrg.github.io/",
        "https://myorg.github.io",
      ],
    ];
    for (const [input, expected] of urlCases) {
      assert.equal(
        deriveGithubPagesBaseUrl(input),
        expected,
        `[W1-04A] deriveGithubPagesBaseUrl("${input}") must equal "${expected}"`
      );
      if (typeof (workflowMod as any).deriveGithubPagesBaseUrlClient === "function") {
        assert.equal(
          (workflowMod as any).deriveGithubPagesBaseUrlClient(input),
          expected,
          `[W1-04A] Client helper deriveGithubPagesBaseUrlClient("${input}") must match server`
        );
      } else {
        assert.fail("[W1-04A] Missing exported deriveGithubPagesBaseUrlClient helper in useSpckWorkflow.ts");
      }
    }

    // Check optional SPCK_WEB_REPO_URL env override with fallback
    assert.equal(
      typeof (deployerMod as any).resolveDefaultSpckWebRepoUrl,
      "function",
      "[W1-03B] resolveDefaultSpckWebRepoUrl must be exported"
    );
    assert.equal(
      (deployerMod as any).resolveDefaultSpckWebRepoUrl(),
      "https://github.com/Banhtalon/WEB_PRODUCT_SHOW.git",
      "[W1-03B] Without SPCK_WEB_REPO_URL env, must keep Owner's default fallback"
    );
    process.env.SPCK_WEB_REPO_URL = "https://github.com/center-org/school.web.git";
    assert.equal(
      (deployerMod as any).resolveDefaultSpckWebRepoUrl(),
      "https://github.com/center-org/school.web.git",
      "[W1-03B] With SPCK_WEB_REPO_URL env, must honor override"
    );
    delete process.env.SPCK_WEB_REPO_URL;

    // Validate deploy-web route rejects invalid URLs and accepts trailing slash / dotted repo
    const badDeployRes = await deployWebPOST(
      makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/deploy-web", {
        classId: "VT-C4K-JSA90",
        repoUrl: "https://evil.com/org/repo.git",
      })
    );
    assert.equal(badDeployRes.status, 400, "[W1-04A] Non-GitHub URL must return 400");

    const badQueryDeployRes = await deployWebPOST(
      makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/deploy-web", {
        classId: "VT-C4K-JSA90",
        repoUrl: "https://github.com/org/school.web?bad=1",
      })
    );
    assert.equal(badQueryDeployRes.status, 400, "[W1-04A] Query string in repoUrl must return 400");

    const trailingSlashDeployRes = await deployWebPOST(
      makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/deploy-web", {
        classId: "VT-C4K-JSA90",
        repoUrl: "https://github.com/org/school.web/",
      })
    );
    assert.equal(
      trailingSlashDeployRes.status,
      200,
      "[W1-04A] Valid dotted GitHub repo URL with trailing slash must be accepted (empty class -> 200)"
    );
    console.log("  [PASS] W1-04A.");

    // =========================================================================
    // [W1-04B] & [W1-03A] Repo A -> skip unchanged on A -> switch to Repo B deploys & updates link
    //                     + ZERO .mindx-students.json in Git trees + local collision map
    // =========================================================================
    console.log("2. [W1-04B & W1-03A] Kiểm tra đổi repo A -> repo B, xóa sạch .mindx-students.json khỏi Git & chống trùng tên cục bộ...");
    const classId = "VT-C4K-JSA88";
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId: `${classId}_12`,
      sessionNumber: 12,
      date: "2026-12-28",
    });

    // Two students with IDENTICAL fullName to test duplicate-name collision disambiguation!
    const stu1Id = "STU_JSA88_A1";
    const stu2Id = "STU_JSA88_A2";
    studentRepo.upsert({ classId, studentId: stu1Id, fullName: "Nguyễn Minh Anh", isActive: 1 });
    studentRepo.upsert({ classId, studentId: stu2Id, fullName: "Nguyễn Minh Anh", isActive: 1 });

    const dir1 = path.join(tempSpckRoot, classId, "Nguyen_Minh_Anh_1");
    const dir2 = path.join(tempSpckRoot, classId, "Nguyen_Minh_Anh_2");
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(
      path.join(dir1, "index.html"),
      "<!doctype html><html><body><h1>Project A1</h1></body></html>",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir2, "index.html"),
      "<!doctype html><html><body><h1>Project A2</h1></body></html>",
      "utf8"
    );

    const thumbPath = path.join(tempDataDir, "config", "default-spck-thumbnail.png");
    spckUploadRepo.upsert({
      classId,
      studentId: stu1Id,
      localFolderPath: dir1,
      isConfirmedByTeacher: 1,
      projectTitle: "Web Portfolio A1",
      thumbnailPath: thumbPath,
      relatedLinksJson: JSON.stringify([
        {
          name: "Link Google Drive SPCK (Nguyễn Minh Anh)",
          url: "https://drive.google.com/drive/folders/1DriveKeepMeIntact1234567890",
        },
      ]),
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId,
      studentId: stu2Id,
      localFolderPath: dir2,
      isConfirmedByTeacher: 1,
      projectTitle: "Web Store A2",
      thumbnailPath: thumbPath,
      status: "DRAFT",
    });

    // Deploy 1: Repo A
    const depA1 = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId,
      repoUrl: REPO_A_URL,
      sessionNumber: 12,
      syncAllUnverifiedSessions: true,
    });
    assert.equal(depA1.deployedStudentsCount, 2, "[W1-04B] Repo A deploy must deploy both students");
    assert.equal(depA1.failedStudentsCount, 0);
    assert.equal(depA1.pagesBaseUrl, "https://org-alpha.github.io/web-showcase");

    const resA1Stu1 = depA1.results.find((r) => r.studentId === stu1Id)!;
    const resA1Stu2 = depA1.results.find((r) => r.studentId === stu2Id)!;
    assert.ok(
      resA1Stu1.liveWebUrl?.startsWith(`https://org-alpha.github.io/web-showcase/${classId}/`),
      `[W1-04B] Expected Repo A URL, got: ${resA1Stu1.liveWebUrl}`
    );
    assert.notEqual(
      resA1Stu1.liveWebUrl,
      resA1Stu2.liveWebUrl,
      "[W1-03A] Two identically named students MUST get distinct disambiguated URLs"
    );
    assert.ok(
      resA1Stu1.liveWebUrl!.includes(stu1Id) && resA1Stu2.liveWebUrl!.includes(stu2Id),
      "[W1-03A] Duplicate-name slugs must include studentId disambiguation"
    );

    // Deploy 2: Re-run on Repo A with identical files -> MUST skip unchanged
    const depA2 = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId,
      repoUrl: REPO_A_URL,
      sessionNumber: 12,
    });
    assert.equal(depA2.skippedUnchangedCount, 2, "[W1-04B] Same Repo A + identical files must skip");
    assert.equal(depA2.deployedStudentsCount, 0);

    // Client-side pre-filter check: unchanged on Repo A -> matches; switched to Repo B -> does NOT match!
    assert.equal(
      typeof (workflowMod as any).hasRelatedLinkForTargetGithubPages,
      "function",
      "[W1-04B] Missing exported hasRelatedLinkForTargetGithubPages helper in useSpckWorkflow.ts"
    );
    const linksTextAfterA = `Link Web Chạy Thử (Nguyễn Minh Anh) | ${resA1Stu1.liveWebUrl}`;
    assert.equal(
      (workflowMod as any).hasRelatedLinkForTargetGithubPages(
        linksTextAfterA,
        REPO_A_URL,
        classId
      ),
      true,
      "[W1-04B] Client filter must recognize existing Repo A link when target is Repo A"
    );
    assert.equal(
      (workflowMod as any).hasRelatedLinkForTargetGithubPages(
        linksTextAfterA,
        REPO_B_URL,
        classId
      ),
      false,
      "[W1-04B] Client filter must NOT skip Repo A link when teacher switches to Repo B"
    );

    // Deploy 3: Switch to Repo B (dotted name `school.web.git`) with IDENTICAL folder contents -> MUST DEPLOY!
    const depB1 = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId,
      repoUrl: REPO_B_URL,
      sessionNumber: 12,
      syncAllUnverifiedSessions: true,
    });
    assert.equal(
      depB1.deployedStudentsCount,
      2,
      `[W1-04B] Switching Repo A -> Repo B with identical files MUST deploy (not skip!), got: ${JSON.stringify(depB1)}`
    );
    assert.equal(depB1.skippedUnchangedCount, 0);
    assert.equal(depB1.pagesBaseUrl, "https://org-beta.github.io/school.web");

    const resB1Stu1 = depB1.results.find((r) => r.studentId === stu1Id)!;
    assert.ok(
      resB1Stu1.liveWebUrl?.startsWith(`https://org-beta.github.io/school.web/${classId}/`),
      `[W1-04B] Repo B deploy must return Repo B URL, got: ${resB1Stu1.liveWebUrl}`
    );

    // Verify SQLite relatedLinksJson has Repo B URL, NO stale Repo A URL, and preserved Drive link!
    const stu1RecordAfterB = spckUploadRepo.findOne(classId, stu1Id)!;
    const stu1LinksAfterB = JSON.parse(stu1RecordAfterB.relatedLinksJson || "[]") as Array<{
      name: string;
      url: string;
    }>;
    assert.ok(
      stu1LinksAfterB.some((l) => l.url === resB1Stu1.liveWebUrl),
      "[W1-04B] SQLite relatedLinksJson must contain Repo B liveWebUrl"
    );
    assert.ok(
      !stu1LinksAfterB.some((l) => l.url.includes("org-alpha.github.io")),
      `[W1-04B] Stale Repo A URL must be replaced, got: ${JSON.stringify(stu1LinksAfterB)}`
    );
    assert.ok(
      stu1LinksAfterB.some((l) => l.url.includes("1DriveKeepMeIntact1234567890")),
      "[W1-04B] Existing Google Drive link must remain intact"
    );

    // Verify unverified Session 12 draft ALSO synced to Repo B URL (no stale Repo A URL)
    const stu1Session12AfterB = spckSessionRepo.findOne(classId, stu1Id, 12);
    if (stu1Session12AfterB) {
      const sessLinksAfterB = JSON.parse(stu1Session12AfterB.relatedLinksJson) as Array<{
        url: string;
      }>;
      assert.ok(
        sessLinksAfterB.some((l) => l.url === resB1Stu1.liveWebUrl),
        "[W1-04B] Unverified session 12 draft must reflect Repo B URL"
      );
      assert.ok(
        !sessLinksAfterB.some((l) => l.url.includes("org-alpha.github.io")),
        "[W1-04B] Unverified session 12 draft must NOT retain stale Repo A URL"
      );
    }

    // Deploy 4: Switch BACK from Repo B -> Repo A (files already on Repo A `main` -> no-op git commit,
    // MUST still update SQLite relatedLinksJson back to Repo A URL!)
    const depBackToA = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId,
      repoUrl: REPO_A_URL,
      sessionNumber: 12,
      syncAllUnverifiedSessions: true,
    });
    assert.equal(depBackToA.deployedStudentsCount, 2);
    assert.equal(depBackToA.failedStudentsCount, 0);
    const stu1LinksBackA = JSON.parse(
      spckUploadRepo.findOne(classId, stu1Id)!.relatedLinksJson || "[]"
    ) as Array<{ url: string }>;
    assert.ok(
      stu1LinksBackA.some((l) => l.url.startsWith(`https://org-alpha.github.io/web-showcase/${classId}/`)),
      "[W1-04B] Switching back B -> A must restore Repo A URL in SQLite even when git diff is empty"
    );
    assert.ok(
      !stu1LinksBackA.some((l) => l.url.includes("org-beta.github.io")),
      "[W1-04B] Switching back B -> A must remove Repo B URL from SQLite"
    );

    // [W1-03A] Verify ZERO `.mindx-students.json` in BOTH Repo A and Repo B git trees!
    const treeA = execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], {
      cwd: bareRepoA,
      encoding: "utf8",
    });
    const treeB = execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], {
      cwd: bareRepoB,
      encoding: "utf8",
    });
    assert.ok(
      !treeA.includes(".mindx-students.json"),
      `[W1-03A] Repo A git tree MUST NOT contain .mindx-students.json! Tree:\n${treeA}`
    );
    assert.ok(
      !treeB.includes(".mindx-students.json"),
      `[W1-03A] Repo B git tree MUST NOT contain .mindx-students.json! Tree:\n${treeB}`
    );
    assert.ok(
      treeB.includes(`${classId}/`),
      `[W1-03A] Repo B git tree must contain deployed student HTML files! Tree:\n${treeB}`
    );

    // [W1-03A / V73-N1] Verify local collision map persisted per repo+class (`<repoKey>__<classId>.json`)
    assert.equal(
      typeof (deployerMod as any).resolveSpckWebSlugMapPath,
      "function",
      "[V73-N1] resolveSpckWebSlugMapPath must be exported"
    );
    assert.equal(
      typeof (deployerMod as any).buildSpckWebRepoKey,
      "function",
      "[V73-N1] buildSpckWebRepoKey must be exported"
    );
    const resolveMapPath: (repoUrl: string, cls: string) => string = (deployerMod as any)
      .resolveSpckWebSlugMapPath;
    const expectedSlugMapPathA = resolveMapPath(REPO_A_URL, classId);
    const expectedSlugMapPathB = resolveMapPath(REPO_B_URL, classId);
    assert.notEqual(
      expectedSlugMapPathA,
      expectedSlugMapPathB,
      "[V73-N1] Repo A and Repo B MUST have distinct local slug map files"
    );
    assert.ok(
      fs.existsSync(expectedSlugMapPathA),
      `[W1-03A / V73-N1] Repo A local slug map must exist at ${expectedSlugMapPathA}`
    );
    assert.ok(
      fs.existsSync(expectedSlugMapPathB),
      `[W1-03A / V73-N1] Repo B local slug map must exist at ${expectedSlugMapPathB}`
    );
    const localSlugMap = JSON.parse(fs.readFileSync(expectedSlugMapPathA, "utf8")) as Record<
      string,
      string
    >;
    assert.equal(Object.values(localSlugMap).includes(stu1Id), true);
    assert.equal(Object.values(localSlugMap).includes(stu2Id), true);

    // [W1-03A] Backward-compatible migration test: legacy repo already has `.mindx-students.json` on `main`,
    // local config map does NOT exist yet -> deploying another student with same name MUST read legacy map,
    // disambiguate, migrate into local file, and NEVER stage/write `.mindx-students.json` back to Git!
    const legacyClassId = "VT-C4K-JSA89";
    const seedClone = path.join(tempRoot, "seed-legacy-clone");
    execFileSync("git", ["clone", bareRepoLegacy, seedClone], { stdio: "ignore" });
    fs.mkdirSync(path.join(seedClone, legacyClassId), { recursive: true });
    fs.writeFileSync(
      path.join(seedClone, legacyClassId, ".mindx-students.json"),
      JSON.stringify({ "tran-minh-duc": "STU_OLD_LEGACY_01" }, null, 2),
      "utf8"
    );
    execFileSync("git", ["add", "-A"], { cwd: seedClone, stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Legacy",
        "-c",
        "user.email=legacy@test.local",
        "commit",
        "-m",
        "Legacy seed with .mindx-students.json",
      ],
      { cwd: seedClone, stdio: "ignore" }
    );
    execFileSync("git", ["push", "origin", "HEAD:main"], {
      cwd: seedClone,
      stdio: "ignore",
    });
    const legacyBlobBefore = execFileSync(
      "git",
      ["show", `main:${legacyClassId}/.mindx-students.json`],
      { cwd: bareRepoLegacy, encoding: "utf8" }
    );

    classSessionRepo.upsert({
      classId: legacyClassId,
      className: legacyClassId,
      sessionId: `${legacyClassId}_12`,
      sessionNumber: 12,
      date: "2026-12-28",
    });
    studentRepo.upsert({
      classId: legacyClassId,
      studentId: "STU_NEW_02",
      fullName: "Trần Minh Đức",
      isActive: 1,
    });
    const legacyStuDir = path.join(tempSpckRoot, legacyClassId, "Tran_Minh_Duc_New");
    fs.mkdirSync(legacyStuDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyStuDir, "index.html"),
      "<!doctype html><html><body><h1>New Duc</h1></body></html>",
      "utf8"
    );
    spckUploadRepo.upsert({
      classId: legacyClassId,
      studentId: "STU_NEW_02",
      localFolderPath: legacyStuDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Web Legacy Compat",
      thumbnailPath: thumbPath,
      status: "DRAFT",
    });

    const depLegacy = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId: legacyClassId,
      repoUrl: REPO_LEGACY_URL,
      sessionNumber: 12,
    });
    assert.equal(depLegacy.deployedStudentsCount, 1);
    assert.ok(
      depLegacy.results[0]?.liveWebUrl?.includes("STU_NEW_02"),
      `[W1-03A] Legacy .mindx-students.json collision must disambiguate new student, got: ${depLegacy.results[0]?.liveWebUrl}`
    );
    const migratedMapPath = resolveMapPath(REPO_LEGACY_URL, legacyClassId);
    assert.ok(
      fs.existsSync(migratedMapPath),
      "[W1-03A / V73-N1] Legacy map must migrate into repo+class local config file"
    );
    const migratedMap = JSON.parse(fs.readFileSync(migratedMapPath, "utf8")) as Record<
      string,
      string
    >;
    assert.equal(migratedMap["tran-minh-duc"], "STU_OLD_LEGACY_01");
    assert.equal(migratedMap["tran-minh-duc-stu_new_02"], "STU_NEW_02");
    // [P2-1] Ensure legacy `<CLASS>/.mindx-students.json` WAS REMOVED from committed Git tree on `main`!
    const legacyTreeAfter = execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], {
      cwd: bareRepoLegacy,
      encoding: "utf8",
    });
    assert.ok(
      !legacyTreeAfter.includes(".mindx-students.json"),
      `[W1-03A / P2-1] Legacy tracked .mindx-students.json MUST be removed from Git tree after deploy! Tree:\n${legacyTreeAfter}`
    );
    assert.ok(
      legacyTreeAfter.includes(`${legacyClassId}/`),
      `[W1-03A / P2-1] Deployed student HTML must remain in legacy repo tree! Tree:\n${legacyTreeAfter}`
    );
    // Sanity: legacyBlobBefore existed before deploy, proving we truly removed a previously tracked file
    assert.ok(legacyBlobBefore.includes("STU_OLD_LEGACY_01"));

    // [P2-2] Verify `.gitignore` ignores both `data/config/spck-web-slug-maps/<CLASS>.json` and nested `.tmp` files
    const ignoredMapCheck = execFileSync(
      "git",
      [
        "check-ignore",
        "data/config/spck-web-slug-maps/VT-JSB18.json",
        "data/config/spck-web-slug-maps/VT-JSB18.json.999.tmp",
      ],
      { cwd: process.cwd(), encoding: "utf8" }
    ).trim();
    assert.ok(
      ignoredMapCheck.includes("data/config/spck-web-slug-maps/VT-JSB18.json") &&
        ignoredMapCheck.includes("data/config/spck-web-slug-maps/VT-JSB18.json.999.tmp"),
      `[W1-03A / P2-2] .gitignore MUST ignore local slug maps and nested .tmp files, got: ${ignoredMapCheck}`
    );

    // [W2 / P3(a)] All-unchanged fast-skip path MUST STILL migrate & remove a tracked legacy `.mindx-students.json`
    const unchangedLegacyClassId = "VT-C4K-JSA91";
    const seedUnchangedClone = path.join(tempRoot, "seed-unchanged-legacy-clone");
    execFileSync("git", ["clone", bareRepoUnchangedLegacy, seedUnchangedClone], {
      stdio: "ignore",
    });
    fs.mkdirSync(path.join(seedUnchangedClone, unchangedLegacyClassId, "Le-Minh-Khang"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(seedUnchangedClone, unchangedLegacyClassId, ".mindx-students.json"),
      JSON.stringify({ "le-minh-khang": "STU_UNCH_01" }, null, 2),
      "utf8"
    );
    const unchangedHtml = "<!doctype html><html><body><h1>Unchanged Legacy</h1></body></html>";
    fs.writeFileSync(
      path.join(seedUnchangedClone, unchangedLegacyClassId, "Le-Minh-Khang", "index.html"),
      unchangedHtml,
      "utf8"
    );
    execFileSync("git", ["add", "-A"], { cwd: seedUnchangedClone, stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Legacy",
        "-c",
        "user.email=legacy@test.local",
        "commit",
        "-m",
        "Seed unchanged class with legacy .mindx-students.json",
      ],
      { cwd: seedUnchangedClone, stdio: "ignore" }
    );
    execFileSync("git", ["push", "origin", "HEAD:main"], {
      cwd: seedUnchangedClone,
      stdio: "ignore",
    });

    classSessionRepo.upsert({
      classId: unchangedLegacyClassId,
      className: unchangedLegacyClassId,
      sessionId: `${unchangedLegacyClassId}_12`,
      sessionNumber: 12,
      date: "2026-12-28",
    });
    studentRepo.upsert({
      classId: unchangedLegacyClassId,
      studentId: "STU_UNCH_01",
      fullName: "Lê Minh Khang",
      isActive: 1,
    });
    const unchangedStuDir = path.join(tempSpckRoot, unchangedLegacyClassId, "Le_Minh_Khang");
    fs.mkdirSync(unchangedStuDir, { recursive: true });
    fs.writeFileSync(path.join(unchangedStuDir, "index.html"), unchangedHtml, "utf8");
    const unchangedDigest = computeStudentFolderContentDigest(unchangedStuDir).digest;
    const unchangedExistingUrl = `https://org-unchanged.github.io/legacy.clean/${unchangedLegacyClassId}/Le-Minh-Khang/`;
    spckUploadRepo.upsert({
      classId: unchangedLegacyClassId,
      studentId: "STU_UNCH_01",
      localFolderPath: unchangedStuDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Web Already Deployed",
      thumbnailPath: thumbPath,
      relatedLinksJson: JSON.stringify([
        { name: "Link Web Chạy Thử (Lê Minh Khang)", url: unchangedExistingUrl },
      ]),
      lastWebDeployedDigest: unchangedDigest,
      status: "DRAFT",
    });

    const depUnchangedCleanup = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId: unchangedLegacyClassId,
      repoUrl: REPO_UNCHANGED_LEGACY_URL,
      sessionNumber: 12,
    });
    assert.equal(depUnchangedCleanup.skippedUnchangedCount, 1);
    assert.equal(depUnchangedCleanup.deployedStudentsCount, 0);
    assert.equal(depUnchangedCleanup.failedStudentsCount, 0);

    const unchangedTreeAfter = execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], {
      cwd: bareRepoUnchangedLegacy,
      encoding: "utf8",
    });
    assert.ok(
      !unchangedTreeAfter.includes(".mindx-students.json"),
      `[P3(a)] Unchanged-student run MUST still remove legacy tracked .mindx-students.json! Tree:\n${unchangedTreeAfter}`
    );
    assert.ok(
      unchangedTreeAfter.includes(`${unchangedLegacyClassId}/Le-Minh-Khang/index.html`),
      `[P3(a)] Existing showcase HTML must remain intact! Tree:\n${unchangedTreeAfter}`
    );
    const unchangedMigratedMapPath = resolveMapPath(
      REPO_UNCHANGED_LEGACY_URL,
      unchangedLegacyClassId
    );
    assert.ok(
      fs.existsSync(unchangedMigratedMapPath),
      "[P3(a) / V73-N1] Repo+class local migrated slug map must exist after unchanged-run cleanup"
    );
    const unchangedMigratedMap = JSON.parse(
      fs.readFileSync(unchangedMigratedMapPath, "utf8")
    ) as Record<string, string>;
    assert.equal(unchangedMigratedMap["le-minh-khang"], "STU_UNCH_01");

    // 2nd unchanged run after cleanup must take the fast-skip path (< 1000ms, 0 git calls)
    const tFast0 = Date.now();
    const depUnchangedFast = await SpckWebDeployer.deployClassWebSpckToGithubPages({
      classId: unchangedLegacyClassId,
      repoUrl: REPO_UNCHANGED_LEGACY_URL,
      sessionNumber: 12,
    });
    const elapsedFastMs = Date.now() - tFast0;
    assert.equal(depUnchangedFast.skippedUnchangedCount, 1);
    assert.ok(
      elapsedFastMs < 1000,
      `[P3(a)] Subsequent unchanged run after cleanup must fast-skip in <1000ms (got ${elapsedFastMs}ms)`
    );
    console.log("  [PASS] W1-04B & W1-03A (incl. P2-1 legacy removal, P2-2 .gitignore & P3(a) unchanged-run cleanup).");

    // =========================================================================
    // [V73-N1] Repo+Class Slug Map Isolation, Fail-Closed Corrupt/Conflict/Unknown Owner,
    //          Default-Only Legacy Migration & #4 Skip-Unchanged Owner Verification
    // =========================================================================
    console.log("2b. [V73-N1] Kiểm tra khóa bản đồ theo repo+class, fail-closed map hỏng/xung đột/thư mục lạ & #4 chủ sở hữu link...");
    {
      const buildRepoKey: (u: string) => string = (deployerMod as any).buildSpckWebRepoKey;
      assert.equal(
        buildRepoKey("https://github.com/Org/School.Web.git"),
        buildRepoKey("https://github.com/org/school.web/"),
        "[V73-N1] Repo key must normalize case, trailing .git, and trailing slash identically"
      );
      assert.notEqual(
        buildRepoKey("https://github.com/org/school.web.git"),
        buildRepoKey("https://github.com/org/school_web.git"),
        "[V73-N1] Dotted repo and underscored repo MUST NEVER collide in repo key"
      );

      // [V73-N1A] Repo B has `Demo-Name/index.html` owned by ID_01, while Repo A local map
      // (AND legacy class-only <CLASS>.json!) maps `demo-name` -> ID_02.
      // Force deploying ID_02 to Repo B MUST NOT overwrite ID_01's HTML (0 push, HTML bytes intact)!
      const isoClassId = "VT-C4K-ISO01";
      const id01Html = "<!doctype html><html><body><h1>OWNER ID_01 ORIGINAL</h1></body></html>";
      const id02Html = "<!doctype html><html><body><h1>INTRUDER ID_02 OVERWRITE</h1></body></html>";
      const seedIsoB = path.join(tempRoot, "seed-iso-b");
      execFileSync("git", ["clone", bareRepoIsoB, seedIsoB], { stdio: "ignore" });
      fs.mkdirSync(path.join(seedIsoB, isoClassId, "Demo-Name"), { recursive: true });
      fs.writeFileSync(path.join(seedIsoB, isoClassId, "Demo-Name", "index.html"), id01Html, "utf8");
      execFileSync("git", ["add", "-A"], { cwd: seedIsoB, stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Owner",
          "-c",
          "user.email=owner@test.local",
          "commit",
          "-m",
          "Seed ID_01 Demo-Name on Repo B",
        ],
        { cwd: seedIsoB, stdio: "ignore" }
      );
      execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: seedIsoB, stdio: "ignore" });
      const isoBHeadBefore = execFileSync("git", ["rev-parse", "main"], {
        cwd: bareRepoIsoB,
        encoding: "utf8",
      }).trim();

      // Seed Repo A map AND legacy class-only map both claiming `demo-name -> ID_02`
      const slugMapDir = (deployerMod as any).resolveSpckWebSlugMapDir();
      fs.mkdirSync(slugMapDir, { recursive: true });
      fs.writeFileSync(
        resolveMapPath(REPO_A_URL, isoClassId),
        JSON.stringify({ "demo-name": "ID_02" }, null, 2),
        "utf8"
      );
      fs.writeFileSync(
        path.join(slugMapDir, `${isoClassId}.json`),
        JSON.stringify({ "demo-name": "ID_02" }, null, 2),
        "utf8"
      );

      classSessionRepo.upsert({
        classId: isoClassId,
        className: isoClassId,
        sessionId: `${isoClassId}_12`,
        sessionNumber: 12,
        date: "2026-12-29",
      });
      studentRepo.upsert({
        classId: isoClassId,
        studentId: "ID_02",
        fullName: "Demo Name",
        isActive: 1,
      });
      const isoId02Dir = path.join(tempSpckRoot, isoClassId, "Demo_Name_ID02");
      fs.mkdirSync(isoId02Dir, { recursive: true });
      fs.writeFileSync(path.join(isoId02Dir, "index.html"), id02Html, "utf8");
      spckUploadRepo.upsert({
        classId: isoClassId,
        studentId: "ID_02",
        localFolderPath: isoId02Dir,
        isConfirmedByTeacher: 1,
        projectTitle: "Demo ID_02",
        thumbnailPath: thumbPath,
        status: "DRAFT",
      });

      const depIsoFail = await SpckWebDeployer.deployClassWebSpckToGithubPages({
        classId: isoClassId,
        repoUrl: REPO_ISO_B_URL,
        forceRedeploy: true,
        sessionNumber: 12,
      });
      assert.equal(
        depIsoFail.deployedStudentsCount,
        0,
        `[V73-N1A] Force deploy ID_02 to Repo B MUST NOT overwrite pre-existing unowned Demo-Name: ${JSON.stringify(depIsoFail)}`
      );
      assert.equal(depIsoFail.failedStudentsCount, 1);
      assert.equal(depIsoFail.results[0]?.status, "FAILED");
      assert.equal(
        execFileSync("git", ["rev-parse", "main"], { cwd: bareRepoIsoB, encoding: "utf8" }).trim(),
        isoBHeadBefore,
        "[V73-N1A] Bare Repo B HEAD must be 100% unchanged (0 push on conflict)"
      );
      assert.equal(
        execFileSync("git", ["show", `main:${isoClassId}/Demo-Name/index.html`], {
          cwd: bareRepoIsoB,
          encoding: "utf8",
        }),
        id01Html,
        "[V73-N1A] ID_01's HTML bytes on Repo B must remain 100% intact"
      );

      // Subcase: Repo B DOES have its own local map `{"demo-name": "ID_01"}` while Repo A map has `{"demo-name": "ID_02"}`
      // -> ID_02 disambiguates to `Demo-Name-ID_02`, leaving `Demo-Name/index.html` 100% intact!
      fs.writeFileSync(
        resolveMapPath(REPO_ISO_B_URL, isoClassId),
        JSON.stringify({ "demo-name": "ID_01" }, null, 2),
        "utf8"
      );
      const depIsoDisambig = await SpckWebDeployer.deployClassWebSpckToGithubPages({
        classId: isoClassId,
        repoUrl: REPO_ISO_B_URL,
        forceRedeploy: true,
        sessionNumber: 12,
      });
      assert.equal(depIsoDisambig.deployedStudentsCount, 1);
      assert.ok(
        depIsoDisambig.results[0]?.liveWebUrl?.toLowerCase().includes("/demo-name-id_02/"),
        `[V73-N1A] ID_02 must be disambiguated when Repo B map owns demo-name -> ID_01, got: ${depIsoDisambig.results[0]?.liveWebUrl}`
      );
      assert.equal(
        execFileSync("git", ["show", `main:${isoClassId}/Demo-Name/index.html`], {
          cwd: bareRepoIsoB,
          encoding: "utf8",
        }),
        id01Html,
        "[V73-N1A] ID_01's Demo-Name/index.html MUST remain 100% intact after disambiguated ID_02 deploy"
      );

      // [V73-N1B] Legacy class-only `<CLASS>.json` fallback migration ONLY for default repo
      const defMigClassId = "VT-C4K-DEFMIG";
      const seedDefMig = path.join(tempRoot, "seed-def-mig");
      execFileSync("git", ["clone", bareRepoDefaultMig, seedDefMig], { stdio: "ignore" });
      fs.mkdirSync(path.join(seedDefMig, defMigClassId, "demo-name"), { recursive: true });
      fs.writeFileSync(
        path.join(seedDefMig, defMigClassId, "demo-name", "index.html"),
        "<!doctype html><html><body><h1>V1 Default</h1></body></html>",
        "utf8"
      );
      execFileSync("git", ["add", "-A"], { cwd: seedDefMig, stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Owner",
          "-c",
          "user.email=owner@test.local",
          "commit",
          "-m",
          "Seed default repo folder",
        ],
        { cwd: seedDefMig, stdio: "ignore" }
      );
      execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: seedDefMig, stdio: "ignore" });
      fs.writeFileSync(
        path.join(slugMapDir, `${defMigClassId}.json`),
        JSON.stringify({ "demo-name": "ID_DEF_01" }, null, 2),
        "utf8"
      );
      classSessionRepo.upsert({
        classId: defMigClassId,
        className: defMigClassId,
        sessionId: `${defMigClassId}_12`,
        sessionNumber: 12,
        date: "2026-12-29",
      });
      studentRepo.upsert({
        classId: defMigClassId,
        studentId: "ID_DEF_01",
        fullName: "Demo Name",
        isActive: 1,
      });
      const defMigDir = path.join(tempSpckRoot, defMigClassId, "Demo_Name_Def");
      fs.mkdirSync(defMigDir, { recursive: true });
      const defMigV2Html = "<!doctype html><html><body><h1>V2 Default Updated</h1></body></html>";
      fs.writeFileSync(path.join(defMigDir, "index.html"), defMigV2Html, "utf8");
      spckUploadRepo.upsert({
        classId: defMigClassId,
        studentId: "ID_DEF_01",
        localFolderPath: defMigDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Default Mig",
        thumbnailPath: thumbPath,
        status: "DRAFT",
      });
      process.env.SPCK_WEB_REPO_URL = REPO_DEFAULT_MIG_URL;
      try {
        const depDefMig = await SpckWebDeployer.deployClassWebSpckToGithubPages({
          classId: defMigClassId,
          repoUrl: REPO_DEFAULT_MIG_URL,
          forceRedeploy: true,
          sessionNumber: 12,
        });
        assert.equal(
          depDefMig.deployedStudentsCount,
          1,
          "[V73-N1B] Default repo MUST accept legacy class-only map migration when zero conflicts"
        );
        const migratedDefPath = resolveMapPath(REPO_DEFAULT_MIG_URL, defMigClassId);
        assert.ok(fs.existsSync(migratedDefPath), "[V73-N1B] Repo-scoped map must be created after default repo migration");
        assert.equal(
          execFileSync("git", ["show", `main:${defMigClassId}/demo-name/index.html`], {
            cwd: bareRepoDefaultMig,
            encoding: "utf8",
          }),
          defMigV2Html
        );
      } finally {
        delete process.env.SPCK_WEB_REPO_URL;
      }

      // [V73-N1C] Fail-closed on corrupt local slug map AND owner conflict with `.mindx-students.json`
      const conflictClassId = "VT-C4K-CONF01";
      const conflictHtmlOriginal = "<!doctype html><html><body><h1>CONFLICT ORIG</h1></body></html>";
      const seedConflict = path.join(tempRoot, "seed-conflict");
      execFileSync("git", ["clone", bareRepoConflict, seedConflict], { stdio: "ignore" });
      fs.mkdirSync(path.join(seedConflict, conflictClassId, "Demo-Name"), { recursive: true });
      fs.writeFileSync(
        path.join(seedConflict, conflictClassId, "Demo-Name", "index.html"),
        conflictHtmlOriginal,
        "utf8"
      );
      fs.writeFileSync(
        path.join(seedConflict, conflictClassId, ".mindx-students.json"),
        JSON.stringify({ "demo-name": "ID_01" }, null, 2),
        "utf8"
      );
      execFileSync("git", ["add", "-A"], { cwd: seedConflict, stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Owner",
          "-c",
          "user.email=owner@test.local",
          "commit",
          "-m",
          "Seed conflict repo with .mindx-students.json",
        ],
        { cwd: seedConflict, stdio: "ignore" }
      );
      execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: seedConflict, stdio: "ignore" });
      const conflictHeadBefore = execFileSync("git", ["rev-parse", "main"], {
        cwd: bareRepoConflict,
        encoding: "utf8",
      }).trim();

      classSessionRepo.upsert({
        classId: conflictClassId,
        className: conflictClassId,
        sessionId: `${conflictClassId}_12`,
        sessionNumber: 12,
        date: "2026-12-29",
      });
      studentRepo.upsert({
        classId: conflictClassId,
        studentId: "ID_02",
        fullName: "Demo Name",
        isActive: 1,
      });
      const conflictDir = path.join(tempSpckRoot, conflictClassId, "Demo_Name_Conf");
      fs.mkdirSync(conflictDir, { recursive: true });
      fs.writeFileSync(
        path.join(conflictDir, "index.html"),
        "<!doctype html><html><body><h1>SHOULD NEVER PUSH</h1></body></html>",
        "utf8"
      );
      spckUploadRepo.upsert({
        classId: conflictClassId,
        studentId: "ID_02",
        localFolderPath: conflictDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Conflict Test",
        thumbnailPath: thumbPath,
        status: "DRAFT",
      });

      // (1) Corrupt JSON local map -> fail-closed (0 writes, 0 push)
      const conflictLocalMapPath = resolveMapPath(REPO_CONFLICT_URL, conflictClassId);
      const corruptRaw = "{not-valid-json";
      fs.writeFileSync(conflictLocalMapPath, corruptRaw, "utf8");
      await assert.rejects(
        () =>
          SpckWebDeployer.deployClassWebSpckToGithubPages({
            classId: conflictClassId,
            repoUrl: REPO_CONFLICT_URL,
            forceRedeploy: true,
            sessionNumber: 12,
          }),
        /bản đồ|hỏng|không hợp lệ|JSON/i,
        "[V73-N1C] Corrupt local slug map MUST throw explicit Vietnamese fail-closed error"
      );
      assert.equal(
        fs.readFileSync(conflictLocalMapPath, "utf8"),
        corruptRaw,
        "[V73-N1C] Corrupt local map bytes must be preserved untouched"
      );
      assert.equal(
        execFileSync("git", ["rev-parse", "main"], { cwd: bareRepoConflict, encoding: "utf8" }).trim(),
        conflictHeadBefore,
        "[V73-N1C] Corrupt map must produce 0 git push"
      );

      // (2) Non-plain-object local map (JSON array) -> fail-closed
      fs.writeFileSync(conflictLocalMapPath, '["invalid"]', "utf8");
      await assert.rejects(
        () =>
          SpckWebDeployer.deployClassWebSpckToGithubPages({
            classId: conflictClassId,
            repoUrl: REPO_CONFLICT_URL,
            forceRedeploy: true,
            sessionNumber: 12,
          }),
        /bản đồ|hỏng|không hợp lệ/i,
        "[V73-N1C] Non-plain-object local slug map MUST throw fail-closed error"
      );

      // (2b) Prototype-pollution key in local map -> fail-closed
      fs.writeFileSync(conflictLocalMapPath, '{"__proto__": "ID_02"}', "utf8");
      await assert.rejects(
        () =>
          SpckWebDeployer.deployClassWebSpckToGithubPages({
            classId: conflictClassId,
            repoUrl: REPO_CONFLICT_URL,
            forceRedeploy: true,
            sessionNumber: 12,
          }),
        /bản đồ|không hợp lệ/i,
        "[V73-N1C] Prototype-pollution key in local slug map MUST throw fail-closed error"
      );

      // (3) Owner conflict between local repo+class map (demo-name -> ID_02) and legacy .mindx-students.json (demo-name -> ID_01)
      const conflictingLocalRaw = JSON.stringify({ "demo-name": "ID_02" }, null, 2);
      fs.writeFileSync(conflictLocalMapPath, conflictingLocalRaw, "utf8");
      await assert.rejects(
        () =>
          SpckWebDeployer.deployClassWebSpckToGithubPages({
            classId: conflictClassId,
            repoUrl: REPO_CONFLICT_URL,
            forceRedeploy: true,
            sessionNumber: 12,
          }),
        /xung đột|chủ sở hữu/i,
        "[V73-N1C] Owner conflict between local map and .mindx-students.json MUST throw fail-closed"
      );
      assert.equal(
        fs.readFileSync(conflictLocalMapPath, "utf8"),
        conflictingLocalRaw,
        "[V73-N1C] Local map bytes must stay untouched on owner conflict"
      );
      assert.equal(
        execFileSync("git", ["rev-parse", "main"], { cwd: bareRepoConflict, encoding: "utf8" }).trim(),
        conflictHeadBefore,
        "[V73-N1C] Owner conflict must produce 0 git push"
      );
      assert.ok(
        execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], {
          cwd: bareRepoConflict,
          encoding: "utf8",
        }).includes(`${conflictClassId}/.mindx-students.json`),
        "[V73-N1C] .mindx-students.json must NOT be deleted on owner conflict"
      );
      assert.equal(
        execFileSync("git", ["show", `main:${conflictClassId}/Demo-Name/index.html`], {
          cwd: bareRepoConflict,
          encoding: "utf8",
        }),
        conflictHtmlOriginal,
        "[V73-N1C] Existing HTML must remain 100% untouched on owner conflict"
      );

      // (4) Corrupt legacy `.mindx-students.json` inside the repo clone -> fail-closed (0 writes, 0 delete, 0 push)
      const corruptLegClassId = "VT-C4K-BADLEG";
      const seedBadLeg = path.join(tempRoot, "seed-corrupt-legacy");
      execFileSync("git", ["clone", bareRepoCorruptLegacy, seedBadLeg], { stdio: "ignore" });
      fs.mkdirSync(path.join(seedBadLeg, corruptLegClassId, "demo-name"), { recursive: true });
      const badLegOrigHtml = "<!doctype html><html><body><h1>BAD LEGACY ORIG</h1></body></html>";
      fs.writeFileSync(
        path.join(seedBadLeg, corruptLegClassId, "demo-name", "index.html"),
        badLegOrigHtml,
        "utf8"
      );
      fs.writeFileSync(
        path.join(seedBadLeg, corruptLegClassId, ".mindx-students.json"),
        "{corrupt-legacy-json",
        "utf8"
      );
      execFileSync("git", ["add", "-A"], { cwd: seedBadLeg, stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Owner",
          "-c",
          "user.email=owner@test.local",
          "commit",
          "-m",
          "Seed corrupt .mindx-students.json",
        ],
        { cwd: seedBadLeg, stdio: "ignore" }
      );
      execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: seedBadLeg, stdio: "ignore" });
      const badLegHeadBefore = execFileSync("git", ["rev-parse", "main"], {
        cwd: bareRepoCorruptLegacy,
        encoding: "utf8",
      }).trim();
      classSessionRepo.upsert({
        classId: corruptLegClassId,
        className: corruptLegClassId,
        sessionId: `${corruptLegClassId}_12`,
        sessionNumber: 12,
        date: "2026-12-29",
      });
      studentRepo.upsert({
        classId: corruptLegClassId,
        studentId: "ID_BADLEG_01",
        fullName: "Demo Name",
        isActive: 1,
      });
      const badLegDir = path.join(tempSpckRoot, corruptLegClassId, "Demo_Name_BadLeg");
      fs.mkdirSync(badLegDir, { recursive: true });
      fs.writeFileSync(
        path.join(badLegDir, "index.html"),
        "<!doctype html><html><body><h1>NEW</h1></body></html>",
        "utf8"
      );
      spckUploadRepo.upsert({
        classId: corruptLegClassId,
        studentId: "ID_BADLEG_01",
        localFolderPath: badLegDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Bad Legacy Test",
        thumbnailPath: thumbPath,
        status: "DRAFT",
      });
      await assert.rejects(
        () =>
          SpckWebDeployer.deployClassWebSpckToGithubPages({
            classId: corruptLegClassId,
            repoUrl: REPO_CORRUPT_LEGACY_URL,
            forceRedeploy: true,
            sessionNumber: 12,
          }),
        /bản đồ|hỏng|không hợp lệ|JSON/i,
        "[V73-N1C] Corrupt legacy .mindx-students.json on repo MUST fail-closed"
      );
      assert.equal(
        fs.existsSync(resolveMapPath(REPO_CORRUPT_LEGACY_URL, corruptLegClassId)),
        false,
        "[V73-N1C] Must NOT write local map when legacy .mindx-students.json is corrupt"
      );
      assert.equal(
        execFileSync("git", ["rev-parse", "main"], {
          cwd: bareRepoCorruptLegacy,
          encoding: "utf8",
        }).trim(),
        badLegHeadBefore,
        "[V73-N1C] Corrupt legacy .mindx-students.json must produce 0 git push"
      );
      assert.equal(
        execFileSync("git", ["show", `main:${corruptLegClassId}/demo-name/index.html`], {
          cwd: bareRepoCorruptLegacy,
          encoding: "utf8",
        }),
        badLegOrigHtml
      );

      // [V73-N1D] 1-repo machine with missing local map + pre-existing folder `Demo-Name` -> fail-closed!
      const lostClassId = "VT-C4K-LOST01";
      const lostOrigHtml = "<!doctype html><html><body><h1>EXISTING 1-REPO HTML</h1></body></html>";
      const seedLost = path.join(tempRoot, "seed-single-lost");
      execFileSync("git", ["clone", bareRepoSingleLost, seedLost], { stdio: "ignore" });
      fs.mkdirSync(path.join(seedLost, lostClassId, "Demo-Name"), { recursive: true });
      fs.writeFileSync(
        path.join(seedLost, lostClassId, "Demo-Name", "index.html"),
        lostOrigHtml,
        "utf8"
      );
      execFileSync("git", ["add", "-A"], { cwd: seedLost, stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Owner",
          "-c",
          "user.email=owner@test.local",
          "commit",
          "-m",
          "Seed pre-existing Demo-Name folder without map",
        ],
        { cwd: seedLost, stdio: "ignore" }
      );
      execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: seedLost, stdio: "ignore" });
      const lostHeadBefore = execFileSync("git", ["rev-parse", "main"], {
        cwd: bareRepoSingleLost,
        encoding: "utf8",
      }).trim();

      classSessionRepo.upsert({
        classId: lostClassId,
        className: lostClassId,
        sessionId: `${lostClassId}_12`,
        sessionNumber: 12,
        date: "2026-12-29",
      });
      studentRepo.upsert({
        classId: lostClassId,
        studentId: "ID_LOST_01",
        fullName: "Demo Name",
        isActive: 1,
      });
      const lostStuDir = path.join(tempSpckRoot, lostClassId, "Demo_Name_Lost");
      fs.mkdirSync(lostStuDir, { recursive: true });
      fs.writeFileSync(
        path.join(lostStuDir, "index.html"),
        "<!doctype html><html><body><h1>NEW OVERWRITE ATTEMPT</h1></body></html>",
        "utf8"
      );
      spckUploadRepo.upsert({
        classId: lostClassId,
        studentId: "ID_LOST_01",
        localFolderPath: lostStuDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Lost Map Test",
        thumbnailPath: thumbPath,
        status: "DRAFT",
      });

      const depLost = await SpckWebDeployer.deployClassWebSpckToGithubPages({
        classId: lostClassId,
        repoUrl: REPO_SINGLE_LOST_URL,
        forceRedeploy: true,
        sessionNumber: 12,
      });
      assert.equal(depLost.deployedStudentsCount, 0);
      assert.equal(depLost.failedStudentsCount, 1);
      assert.equal(depLost.results[0]?.status, "FAILED");
      assert.equal(
        execFileSync("git", ["rev-parse", "main"], { cwd: bareRepoSingleLost, encoding: "utf8" }).trim(),
        lostHeadBefore,
        "[V73-N1D] Missing local map with pre-existing folder must fail-closed with 0 push"
      );
      assert.equal(
        execFileSync("git", ["show", `main:${lostClassId}/Demo-Name/index.html`], {
          cwd: bareRepoSingleLost,
          encoding: "utf8",
        }),
        lostOrigHtml,
        "[V73-N1D] Pre-existing HTML bytes must remain 100% intact when local map is lost"
      );

      // [V73-N1E] #4 Skip-unchanged owner check: link pointing to ANOTHER student's slug in same repo+class
      // MUST NOT falsely skip even when lastWebDeployedDigest matches!
      const stu2Digest = computeStudentFolderContentDigest(dir2).digest;
      spckUploadRepo.updateSharedResources(
        classId,
        stu2Id,
        {
          relatedLinksJson: JSON.stringify([
            {
              name: "Link Web Chạy Thử (Nhầm sang STU_1)",
              url: resA1Stu1.liveWebUrl!, // points to STU_JSA88_A1's slug in SAME Repo A + classId!
            },
          ]),
          lastWebDeployedDigest: stu2Digest,
        },
        dir2
      );
      const depOwnerMismatch = await SpckWebDeployer.deployClassWebSpckToGithubPages({
        classId,
        repoUrl: REPO_A_URL,
        studentIds: [stu2Id],
        sessionNumber: 12,
      });
      assert.equal(
        depOwnerMismatch.skippedUnchangedCount,
        0,
        `[V73-N1E] Link pointing to another student's slug MUST NOT falsely skip! Got: ${JSON.stringify(depOwnerMismatch)}`
      );
      assert.equal(depOwnerMismatch.deployedStudentsCount, 1);
      assert.ok(
        depOwnerMismatch.results[0]?.liveWebUrl?.includes(stu2Id),
        `[V73-N1E] Re-deployed link must point to STU_2's own slug, got: ${depOwnerMismatch.results[0]?.liveWebUrl}`
      );

      // Client-side helper alignment: foreign student's slug returns false, own slug returns true
      assert.equal(
        (workflowMod as any).hasRelatedLinkForTargetGithubPages(
          `Link Web | ${resA1Stu1.liveWebUrl}`,
          REPO_A_URL,
          classId,
          { fullName: "Nguyễn Minh Anh", studentId: stu2Id }
        ),
        false,
        "[V73-N1E] Client helper must return false when link slug belongs to another studentId"
      );
      assert.equal(
        (workflowMod as any).hasRelatedLinkForTargetGithubPages(
          `Link Web | ${resA1Stu2.liveWebUrl}`,
          REPO_A_URL,
          classId,
          { fullName: "Nguyễn Minh Anh", studentId: stu2Id }
        ),
        true,
        "[V73-N1E] Client helper must return true when link slug belongs to this student"
      );

      // Corrupt repo+class map during unchanged run (!forceDeploy) MUST fail-closed (never skip!)
      const mapABackup = fs.readFileSync(expectedSlugMapPathA, "utf8");
      try {
        fs.writeFileSync(expectedSlugMapPathA, "{broken-map", "utf8");
        await assert.rejects(
          () =>
            SpckWebDeployer.deployClassWebSpckToGithubPages({
              classId,
              repoUrl: REPO_A_URL,
              studentIds: [stu1Id],
              sessionNumber: 12,
            }),
          /bản đồ|hỏng|không hợp lệ|JSON/i,
          "[V73-N1E] Corrupt repo+class map during unchanged fast-skip MUST fail-closed"
        );
      } finally {
        fs.writeFileSync(expectedSlugMapPathA, mapABackup, "utf8");
      }

      // [V73-R2 / P1-1(a)] Normal !forceDeploy with 1-repo lost local map + pre-existing unowned
      // `Demo-Name/index.html` MUST NOT falsely skip AND MUST NOT write an empty `{}` map file!
      const lostDigest = computeStudentFolderContentDigest(lostStuDir).digest;
      const lostPagesUrl = `${deriveGithubPagesBaseUrl(REPO_SINGLE_LOST_URL)}/${lostClassId}/Demo-Name/`;
      spckUploadRepo.updateSharedResources(
        lostClassId,
        "ID_LOST_01",
        {
          relatedLinksJson: JSON.stringify([{ name: "Link Web Cũ", url: lostPagesUrl }]),
          lastWebDeployedDigest: lostDigest,
        },
        lostStuDir
      );
      const depLostNormal = await SpckWebDeployer.deployClassWebSpckToGithubPages({
        classId: lostClassId,
        repoUrl: REPO_SINGLE_LOST_URL,
        forceRedeploy: false,
        sessionNumber: 12,
      });
      assert.equal(
        depLostNormal.skippedUnchangedCount,
        0,
        `[P1-1(a)] Normal !forceDeploy with lost local map + unowned pre-existing folder MUST NOT skip! Got: ${JSON.stringify(depLostNormal)}`
      );
      assert.equal(depLostNormal.deployedStudentsCount, 0);
      assert.equal(depLostNormal.failedStudentsCount, 1);
      assert.equal(depLostNormal.results[0]?.status, "FAILED");
      assert.equal(
        fs.existsSync(resolveMapPath(REPO_SINGLE_LOST_URL, lostClassId)),
        false,
        "[P1-1(a)] Must NOT persist an empty `{}` local map when no owner was verified"
      );
      assert.equal(
        execFileSync("git", ["rev-parse", "main"], { cwd: bareRepoSingleLost, encoding: "utf8" }).trim(),
        lostHeadBefore,
        "[P1-1(a)] Bare repo HEAD must remain unchanged"
      );

      // [V73-R2 / P1-1(b)] Partial repo+class local map (`{"alice": "STU_ALICE"}`) without `"demo-name"`
      // MUST NOT falsely skip `ID_PARTIAL_02` on normal `!forceDeploy` (deploys instead of skipping a 404/unowned slug)!
      const partialClassId = "VT-C4K-PART01";
      classSessionRepo.upsert({
        classId: partialClassId,
        className: partialClassId,
        sessionId: `${partialClassId}_12`,
        sessionNumber: 12,
        date: "2026-12-29",
      });
      studentRepo.upsert({
        classId: partialClassId,
        studentId: "ID_PARTIAL_02",
        fullName: "Demo Name",
        isActive: 1,
      });
      const partialStuDir = path.join(tempSpckRoot, partialClassId, "Demo_Name_Partial");
      fs.mkdirSync(partialStuDir, { recursive: true });
      fs.writeFileSync(
        path.join(partialStuDir, "index.html"),
        "<!doctype html><html><body><h1>PARTIAL MAP DEPLOY</h1></body></html>",
        "utf8"
      );
      const partialDigest = computeStudentFolderContentDigest(partialStuDir).digest;
      const partialTargetUrl = `${deriveGithubPagesBaseUrl(REPO_PARTIAL_MAP_URL)}/${partialClassId}/demo-name/`;
      spckUploadRepo.upsert({
        classId: partialClassId,
        studentId: "ID_PARTIAL_02",
        localFolderPath: partialStuDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Partial Map Test",
        thumbnailPath: thumbPath,
        relatedLinksJson: JSON.stringify([{ name: "Stale Link", url: partialTargetUrl }]),
        lastWebDeployedDigest: partialDigest,
        status: "DRAFT",
      });
      const partialMapPath = resolveMapPath(REPO_PARTIAL_MAP_URL, partialClassId);
      fs.writeFileSync(partialMapPath, JSON.stringify({ alice: "STU_ALICE" }, null, 2), "utf8");
      const depPartial = await SpckWebDeployer.deployClassWebSpckToGithubPages({
        classId: partialClassId,
        repoUrl: REPO_PARTIAL_MAP_URL,
        forceRedeploy: false,
        sessionNumber: 12,
      });
      assert.equal(
        depPartial.skippedUnchangedCount,
        0,
        `[P1-1(b)] Partial local map lacking student's slug MUST NOT falsely fast-skip! Got: ${JSON.stringify(depPartial)}`
      );
      assert.equal(depPartial.deployedStudentsCount, 1);

      // [V73-R2 / P2-1] Premature `syncWebLinkSessionsIfNeeded` MUST NOT mutate `spck_session_submissions`
      // BEFORE `needsLegacyCleanupCheck` detects owner conflict between legacy `<CLASS>.json` and `.mindx-students.json`!
      const p21Digest = computeStudentFolderContentDigest(conflictDir).digest;
      const p21ForeignUrl = `${deriveGithubPagesBaseUrl(REPO_CONFLICT_URL)}/${conflictClassId}/Demo-Name/`;
      spckSessionRepo.getOrInitSessionDraft(conflictClassId, "ID_02", 12);
      assert.equal(
        spckSessionRepo.findOne(conflictClassId, "ID_02", 12)?.relatedLinksJson,
        "[]",
        "[P2-1] Precondition: Session 12 draft starts with empty relatedLinksJson"
      );
      spckUploadRepo.updateSharedResources(
        conflictClassId,
        "ID_02",
        {
          relatedLinksJson: JSON.stringify([{ name: "Foreign Link", url: p21ForeignUrl }]),
          lastWebDeployedDigest: p21Digest,
        },
        conflictDir
      );
      // Remove repo-scoped map and seed legacy class-only `<CLASS>.json` claiming `demo-name -> ID_02`
      // while bareRepoConflict `.mindx-students.json` claims `demo-name -> ID_01`
      const prevConfMap = fs.readFileSync(conflictLocalMapPath, "utf8");
      const legacyP21Path = path.join(slugMapDir, `${conflictClassId}.json`);
      fs.rmSync(conflictLocalMapPath, { force: true });
      fs.writeFileSync(legacyP21Path, JSON.stringify({ "demo-name": "ID_02" }, null, 2), "utf8");
      process.env.SPCK_WEB_REPO_URL = REPO_CONFLICT_URL;
      try {
        await assert.rejects(
          () =>
            SpckWebDeployer.deployClassWebSpckToGithubPages({
              classId: conflictClassId,
              repoUrl: REPO_CONFLICT_URL,
              forceRedeploy: false,
              sessionNumber: 12,
            }),
          /xung đột|chủ sở hữu/i,
          "[P2-1] Conflict between legacy class-only map and .mindx-students.json must throw fail-closed"
        );
        const sess12AfterConflict = spckSessionRepo.findOne(conflictClassId, "ID_02", 12);
        assert.equal(
          sess12AfterConflict?.relatedLinksJson,
          "[]",
          `[P2-1] Session 12 draft in SQLite MUST NOT be mutated before owner conflict check! Got: ${sess12AfterConflict?.relatedLinksJson}`
        );
      } finally {
        delete process.env.SPCK_WEB_REPO_URL;
        fs.rmSync(legacyP21Path, { force: true });
        fs.writeFileSync(conflictLocalMapPath, prevConfMap, "utf8");
      }

      // [V73-R2 / P2-2] Broken/dangling symlink or junction at `localSlugMapPath` MUST fail closed
      // BEFORE any Git commit or push (`0` push to bare repo)!
      const dangClassId = "VT-C4K-DANG01";
      classSessionRepo.upsert({
        classId: dangClassId,
        className: dangClassId,
        sessionId: `${dangClassId}_12`,
        sessionNumber: 12,
        date: "2026-12-29",
      });
      studentRepo.upsert({
        classId: dangClassId,
        studentId: "ID_DANG_01",
        fullName: "Dangling Student",
        isActive: 1,
      });
      const dangStuDir = path.join(tempSpckRoot, dangClassId, "Dangling_Student");
      fs.mkdirSync(dangStuDir, { recursive: true });
      fs.writeFileSync(
        path.join(dangStuDir, "index.html"),
        "<!doctype html><html><body><h1>MUST NOT PUSH</h1></body></html>",
        "utf8"
      );
      spckUploadRepo.upsert({
        classId: dangClassId,
        studentId: "ID_DANG_01",
        localFolderPath: dangStuDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Dangling Link Test",
        thumbnailPath: thumbPath,
        status: "DRAFT",
      });
      const dangMapPath = resolveMapPath(REPO_DANGLING_LINK_URL, dangClassId);
      const nonexistentTarget = path.join(tempRoot, "missing-symlink-target-dir");
      fs.symlinkSync(
        nonexistentTarget,
        dangMapPath,
        process.platform === "win32" ? "junction" : "file"
      );
      try {
        await assert.rejects(
          () =>
            SpckWebDeployer.deployClassWebSpckToGithubPages({
              classId: dangClassId,
              repoUrl: REPO_DANGLING_LINK_URL,
              forceRedeploy: true,
              sessionNumber: 12,
            }),
          /symlink|junction|Security Exception|bản đồ/i,
          "[P2-2] Broken symlink/junction at localSlugMapPath MUST fail closed upfront"
        );
        const dangBranches = execFileSync("git", ["branch", "--list"], {
          cwd: bareRepoDanglingLink,
          encoding: "utf8",
        }).trim();
        assert.equal(
          dangBranches,
          "",
          `[P2-2] Broken junction MUST fail BEFORE pushing to Git (expected 0 branches, got: ${dangBranches})`
        );
      } finally {
        try {
          if (process.platform === "win32") fs.rmdirSync(dangMapPath);
          else fs.unlinkSync(dangMapPath);
        } catch {}
      }

      // [V73-R2 / P2-3] Zero inline `.normalize("NFD")` in `src/components/final-project/useSpckWorkflow.ts`
      const workflowSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/final-project/useSpckWorkflow.ts"),
        "utf8"
      );
      assert.equal(
        workflowSrc.includes('.normalize("NFD")') || workflowSrc.includes(".normalize('NFD')"),
        false,
        "[P2-3] useSpckWorkflow.ts MUST reuse stripVietnameseDiacritics instead of inline .normalize('NFD')"
      );
    }
    console.log("  [PASS] V73-N1 (Repo+Class isolation, fail-closed corrupt/conflict/unknown owner, #4 link owner check).");

    // =========================================================================
    // [W1-03B] Student Portal decoupling: autoUploadDrive vs autoDeployWeb + custom webRepoUrl
    // =========================================================================
    console.log("3. [W1-03B] Kiểm tra tách biệt autoUploadDrive và autoDeployWeb trên Student Portal + truyền đúng webRepoUrl...");
    const portalClassId = "VT-C4K-JSA77";
    classSessionRepo.upsert({
      classId: portalClassId,
      className: portalClassId,
      sessionId: `${portalClassId}_12`,
      sessionNumber: 12,
      date: "2026-12-28",
    });
    studentRepo.upsert({
      classId: portalClassId,
      studentId: "STU_PORTAL_01",
      fullName: "Lê Hoàng Nam",
      isActive: 1,
    });
    studentRepo.upsert({
      classId: portalClassId,
      studentId: "STU_PORTAL_02",
      fullName: "Phạm Gia Bảo",
      isActive: 1,
    });

    const portalRootDir = path.join(tempSpckRoot, portalClassId);
    fs.mkdirSync(portalRootDir, { recursive: true });

    const webDeployCalls: Array<{ classId: string; repoUrl?: string; studentIds?: string[] }> = [];
    const driveUploadCalls: Array<{ classId: string; driveFolderUrl?: string; studentIds?: string[] }> = [];

    const origDeployWeb = SpckWebDeployer.deployClassWebSpckToGithubPages;
    const origUploadDrive = SpckDriveUploader.uploadClassSpckToGoogleDrive;

    (SpckWebDeployer as any).deployClassWebSpckToGithubPages = async (opts: any) => {
      webDeployCalls.push({
        classId: opts.classId,
        repoUrl: opts.repoUrl,
        studentIds: opts.studentIds,
      });
      return {
        classId: opts.classId,
        repoUrl: opts.repoUrl || "",
        pagesBaseUrl: deriveGithubPagesBaseUrl(opts.repoUrl || ""),
        totalRequested: 1,
        successCount: 1,
        deployedStudentsCount: 1,
        skippedUnchangedCount: 0,
        skippedNoHtmlCount: 0,
        failedStudentsCount: 0,
        results: [
          {
            studentId: opts.studentIds?.[0] || "STU_PORTAL_01",
            fullName: "Mock",
            status: "SUCCESS",
            liveWebUrl: `${deriveGithubPagesBaseUrl(opts.repoUrl || "")}/${opts.classId}/Mock/`,
            copiedFilesCount: 1,
          },
        ],
      };
    };

    (SpckDriveUploader as any).uploadClassSpckToGoogleDrive = async (opts: any) => {
      driveUploadCalls.push({
        classId: opts.classId,
        driveFolderUrl: opts.driveFolderUrl,
        studentIds: opts.studentIds,
      });
      return {
        classId: opts.classId,
        driveFolderUrl: opts.driveFolderUrl || "",
        totalRequested: 1,
        uploadedStudentsCount: 1,
        failedStudentsCount: 0,
        results: [
          {
            studentId: opts.studentIds?.[0] || "STU_PORTAL_01",
            fullName: "Mock",
            status: "SUCCESS",
            driveFolderUrl: "https://drive.google.com/drive/folders/1MockDriveOk1234567890",
            uploadedFilesCount: 1,
          },
        ],
      };
    };

    try {
      // [P3-2] When portal is stopped and SPCK_WEB_REPO_URL env is set, GET exposes the env default to UI!
      process.env.SPCK_WEB_REPO_URL = "https://github.com/env-center/school.web.git";
      const envDefaultGetRes = await portalGET(
        makeLocalJsonRequest(
          `http://127.0.0.1:3000/api/spck/student-portal?classId=${portalClassId}&sessionNumber=12`,
          undefined,
          "GET"
        )
      );
      assert.equal(envDefaultGetRes.status, 200);
      const envDefaultGetJson = (await envDefaultGetRes.json()) as any;
      assert.equal(
        envDefaultGetJson.portalStatus.webRepoUrl,
        "https://github.com/env-center/school.web.git",
        "[P3-2] GET /api/spck/student-portal must expose SPCK_WEB_REPO_URL env override when stopped"
      );
      delete process.env.SPCK_WEB_REPO_URL;

      // [P3-1] Start with autoDeployWeb=true + invalid webRepoUrl -> 400
      const badStartRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "start",
          classId: portalClassId,
          folderPath: portalRootDir,
          autoUploadDrive: false,
          autoDeployWeb: true,
          webRepoUrl: "not-a-valid-github-url",
          sessionNumber: 12,
        })
      );
      assert.equal(
        badStartRes.status,
        400,
        "[P3-1] Start with autoDeployWeb=true + invalid webRepoUrl must return 400"
      );

      // [P3-1] Case 1: Start via API with autoUploadDrive=true, autoDeployWeb=false + stray invalid webRepoUrl
      // MUST SUCCEED (200) so an invalid/unrelated GitHub URL never blocks opening the portal when autoDeployWeb is OFF!
      const startRes1 = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "start",
          classId: portalClassId,
          folderPath: portalRootDir,
          autoUploadDrive: true,
          webRepoUrl: "not-a-valid-github-url",
          sessionNumber: 12,
          requireTeacherConfirmation: false,
        })
      );
      assert.equal(startRes1.status, 200);
      const startJson1 = (await startRes1.json()) as any;
      assert.equal(startJson1.portalStatus.autoUploadDrive, true);
      assert.equal(
        startJson1.portalStatus.autoDeployWeb,
        false,
        "[W1-03B] autoDeployWeb must default to false even when autoUploadDrive is true"
      );
      assert.ok(
        typeof startJson1.portalStatus.portalSessionId === "string" &&
          startJson1.portalStatus.portalSessionId.length >= 16,
        `[V73-N2] startPortal must return non-empty portalSessionId UUID, got: ${startJson1.portalStatus.portalSessionId}`
      );
      const portalSession1 = startJson1.portalStatus.portalSessionId as string;
      assert.equal(
        startJson1.portalStatus.webRepoUrl,
        "https://github.com/Banhtalon/WEB_PRODUCT_SHOW.git",
        "[P3-1] Stray invalid webRepoUrl ignored cleanly when autoDeployWeb=false"
      );

      const submit1 = await studentPortalManager.processStudentSubmission({
        studentId: "STU_PORTAL_01",
        projectTitle: "Web App Portal 1",
        files: [
          {
            relativePath: "index.html",
            base64Data: Buffer.from("<!doctype html><html><body><h1>P1</h1></body></html>").toString(
              "base64"
            ),
          },
        ],
      });
      assert.equal(submit1.success, true);

      const driveCalled = await waitForCondition(() => driveUploadCalls.length >= 1, 20_000);
      assert.equal(driveCalled, true, "[W1-03B] autoUploadDrive=true must trigger Drive upload");
      // Wait for background task to settle completely
      await waitForCondition(
        () => (studentPortalManager as any).driveUploadStateByStudent.size === 0,
        15_000
      );
      assert.equal(
        webDeployCalls.length,
        0,
        `[W1-03B] autoUploadDrive=true + autoDeployWeb=false MUST trigger 0 GitHub Pages deploys! Got: ${JSON.stringify(webDeployCalls)}`
      );

      // Case 2: Invalid webRepoUrl, non-boolean autoDeployWeb, empty webRepoUrl on enable,
      //         wrong classId (409), wrong portalSessionId (409), and clean disable with invalid URL (200)!
      const stateVersionBeforeRejects = studentPortalManager.getStatus().stateVersion;

      // Non-boolean autoDeployWeb -> 400 (0 state change)
      for (const badBool of ["false", 1, null, undefined]) {
        const nonBoolRes = await portalPOST(
          makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
            action: "toggle_auto_web",
            classId: portalClassId,
            portalSessionId: portalSession1,
            autoDeployWeb: badBool,
            webRepoUrl: "https://github.com/my-center/school.web.git",
          })
        );
        assert.equal(
          nonBoolRes.status,
          400,
          `[V73-N2] Non-boolean autoDeployWeb (${JSON.stringify(badBool)}) MUST return 400`
        );
      }

      // Wrong classId (portal open for portalClassId, request sent for OTHER_CLASS) -> 409 (0 change!)
      const wrongClassRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: "VT-C4K-OTHER99",
          portalSessionId: portalSession1,
          autoDeployWeb: true,
          webRepoUrl: "https://github.com/my-center/school.web.git",
        })
      );
      assert.equal(wrongClassRes.status, 409, "[V73-N2] Mismatched classId MUST return 409");
      const wrongClassJson = (await wrongClassRes.json()) as any;
      assert.equal(
        wrongClassJson.portalStatus?.portalSessionId || "",
        "",
        "[V73-N2] Mismatched classId 409 MUST NOT expose active class portalSessionId"
      );

      // Missing classId -> 409 (0 change and no portalSessionId leak!)
      const missingClassRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          portalSessionId: portalSession1,
          autoDeployWeb: true,
          webRepoUrl: "https://github.com/my-center/school.web.git",
        })
      );
      assert.equal(missingClassRes.status, 409, "[V73-N2] Missing classId MUST return 409");
      const missingClassJson = (await missingClassRes.json()) as any;
      assert.equal(
        missingClassJson.portalStatus,
        undefined,
        "[V73-N2] Missing classId 409 MUST NOT return unscoped active portalStatus"
      );

      // Empty webRepoUrl when enabling -> 400 (NEVER silently fall back to old/default repo!)
      const emptyUrlEnableRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession1,
          autoDeployWeb: true,
          webRepoUrl: "",
        })
      );
      assert.equal(
        emptyUrlEnableRes.status,
        400,
        "[V73-N2] autoDeployWeb=true with empty webRepoUrl MUST return 400"
      );

      const badToggleRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession1,
          autoDeployWeb: true,
          webRepoUrl: "https://not-github.example.com/a/b",
        })
      );
      assert.equal(badToggleRes.status, 400, "[W1-03B / V73-N2] Invalid webRepoUrl must return 400 when enabling");

      assert.equal(
        studentPortalManager.getStatus().stateVersion,
        stateVersionBeforeRejects,
        "[V73-N2] Rejected toggle_auto_web requests MUST cause 0 state change"
      );
      assert.equal(studentPortalManager.getStatus().autoDeployWeb, false);

      const disableWithBadUrlRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession1,
          autoDeployWeb: false,
          webRepoUrl: "https://not-github.example.com/a/b",
        })
      );
      assert.equal(
        disableWithBadUrlRes.status,
        200,
        "[P3-1 / V73-N2] Disabling autoDeployWeb with matching class & portalSessionId must return 200 even with invalid webRepoUrl"
      );

      // Case 3: Toggle autoUploadDrive=false, autoDeployWeb=true with custom dotted webRepoUrl!
      const customWebRepo = "https://github.com/my-center/school.web.git";
      const toggleDriveOff = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_drive",
          autoUploadDrive: false,
        })
      );
      assert.equal(toggleDriveOff.status, 200);

      const toggleWebOn = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession1,
          autoDeployWeb: true,
          webRepoUrl: customWebRepo,
        })
      );
      assert.equal(toggleWebOn.status, 200);
      const toggleWebJson = (await toggleWebOn.json()) as any;
      assert.equal(toggleWebJson.portalStatus.autoDeployWeb, true);
      assert.equal(toggleWebJson.portalStatus.autoUploadDrive, false);
      assert.equal(toggleWebJson.portalStatus.webRepoUrl, customWebRepo);

      // Verify GET also exposes autoDeployWeb + webRepoUrl
      const getStatusRes = await portalGET(
        makeLocalJsonRequest(
          `http://127.0.0.1:3000/api/spck/student-portal?classId=${portalClassId}&sessionNumber=12`,
          undefined,
          "GET"
        )
      );
      assert.equal(getStatusRes.status, 200);
      const getStatusJson = (await getStatusRes.json()) as any;
      assert.equal(getStatusJson.portalStatus.autoDeployWeb, true);
      assert.equal(getStatusJson.portalStatus.webRepoUrl, customWebRepo);

      const driveCountBeforeCase3 = driveUploadCalls.length;
      const submit2 = await studentPortalManager.processStudentSubmission({
        studentId: "STU_PORTAL_02",
        projectTitle: "Web App Portal 2",
        files: [
          {
            relativePath: "index.html",
            base64Data: Buffer.from("<!doctype html><html><body><h1>P2</h1></body></html>").toString(
              "base64"
            ),
          },
        ],
      });
      assert.equal(submit2.success, true);

      const webCalled = await waitForCondition(() => webDeployCalls.length >= 1, 20_000);
      assert.equal(
        webCalled,
        true,
        "[W1-03B] autoDeployWeb=true MUST trigger SpckWebDeployer.deployClassWebSpckToGithubPages"
      );
      await waitForCondition(
        () => (studentPortalManager as any).driveUploadStateByStudent.size === 0,
        15_000
      );
      assert.equal(webDeployCalls.length, 1);
      assert.equal(
        webDeployCalls[0].repoUrl,
        customWebRepo,
        `[W1-03B] Portal auto-Web deploy MUST pass exact configured webRepoUrl (${customWebRepo}), got: ${webDeployCalls[0].repoUrl}`
      );
      assert.equal(
        driveUploadCalls.length,
        driveCountBeforeCase3,
        "[W1-03B] autoUploadDrive=false + autoDeployWeb=true must NOT trigger Drive upload"
      );

      // [P3-3] Case 4: Both autoUploadDrive=true AND autoDeployWeb=true, student STU_PORTAL_01 ALREADY has
      // driveStatus === "UPLOADED" -> confirming must trigger Web deploy WITHOUT re-triggering Drive upload!
      studentPortalManager.setAutoUploadDrive(true);
      const subBeforeConfirm = studentPortalManager
        .getStatus(portalClassId)
        .submissions.find((s) => s.studentId === "STU_PORTAL_01");
      assert.equal(
        subBeforeConfirm?.driveStatus,
        "UPLOADED",
        "[P3-3] Precondition: STU_PORTAL_01 driveStatus must already be UPLOADED"
      );
      const driveCountBeforeConfirm = driveUploadCalls.length;
      const webCountBeforeConfirm = webDeployCalls.length;
      studentPortalManager.queueDriveUploadForConfirmedStudent(
        portalClassId,
        "STU_PORTAL_01"
      );
      const webRanOnConfirm = await waitForCondition(
        () => webDeployCalls.length >= webCountBeforeConfirm + 1,
        15_000
      );
      assert.equal(webRanOnConfirm, true, "[P3-3] Confirming with autoDeployWeb=true must run Web deploy");
      await waitForCondition(
        () => (studentPortalManager as any).driveUploadStateByStudent.size === 0,
        15_000
      );
      assert.equal(
        driveUploadCalls.length,
        driveCountBeforeConfirm,
        "[P3-3] Confirming a student whose driveStatus is already UPLOADED MUST NOT re-trigger Drive upload"
      );
      const subAfterConfirm = studentPortalManager
        .getStatus(portalClassId)
        .submissions.find((s) => s.studentId === "STU_PORTAL_01");
      assert.equal(subAfterConfirm?.driveStatus, "UPLOADED");

      // [V73-N2] Case 5: Stop portal -> portalSessionId clears to "" & toggle_auto_web returns 409;
      //          reopen SAME class -> fresh portalSessionId != portalSession1 -> stale tab with old
      //          portalSession1 gets 409 with 0 state change!
      await studentPortalManager.stopPortal();
      assert.equal(
        studentPortalManager.getStatus().portalSessionId,
        "",
        "[V73-N2] stopPortal must clear portalSessionId to empty string"
      );
      const stoppedToggleRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession1,
          autoDeployWeb: true,
          webRepoUrl: customWebRepo,
        })
      );
      assert.equal(stoppedToggleRes.status, 409, "[V73-N2] toggle_auto_web when portal stopped MUST return 409");

      const reopenRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "start",
          classId: portalClassId,
          folderPath: portalRootDir,
          autoUploadDrive: false,
          autoDeployWeb: false,
          sessionNumber: 12,
        })
      );
      assert.equal(reopenRes.status, 200);
      const reopenJson = (await reopenRes.json()) as any;
      const portalSession2 = reopenJson.portalStatus.portalSessionId as string;
      assert.ok(
        portalSession2 && portalSession2 !== portalSession1,
        `[V73-N2] Reopened portal MUST generate a new portalSessionId (${portalSession1} vs ${portalSession2})`
      );
      const stateVerBeforeStale = studentPortalManager.getStatus().stateVersion;
      const staleSessionRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession1,
          autoDeployWeb: true,
          webRepoUrl: customWebRepo,
        })
      );
      assert.equal(
        staleSessionRes.status,
        409,
        "[V73-N2] Stale tab sending old portalSessionId after close & reopen MUST return 409"
      );
      assert.equal(
        studentPortalManager.getStatus().stateVersion,
        stateVerBeforeStale,
        "[V73-N2] Stale portalSessionId rejection MUST cause 0 state change"
      );
      assert.equal(studentPortalManager.getStatus().autoDeployWeb, false);

      // Fresh portalSession2 succeeds!
      const freshSessionOn = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession2,
          autoDeployWeb: true,
          webRepoUrl: customWebRepo,
        })
      );
      assert.equal(freshSessionOn.status, 200);
      assert.equal(studentPortalManager.getStatus().autoDeployWeb, true);

      // Turning OFF with empty webRepoUrl + matching class & fresh portalSession2 -> 200!
      const freshSessionOffEmpty = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          classId: portalClassId,
          portalSessionId: portalSession2,
          autoDeployWeb: false,
          webRepoUrl: "",
        })
      );
      assert.equal(freshSessionOffEmpty.status, 200);
      assert.equal(studentPortalManager.getStatus().autoDeployWeb, false);
    } finally {
      (SpckWebDeployer as any).deployClassWebSpckToGithubPages = origDeployWeb;
      (SpckDriveUploader as any).uploadClassSpckToGoogleDrive = origUploadDrive;
      await studentPortalManager.stopPortal();
    }

    console.log("  [PASS] W1-03B.");
    console.log("=== ALL AUDIT WAVE 1 SPCK WEB & PORTAL TESTS PASSED! ===");
  } finally {
    await studentPortalManager.stopPortal().catch(() => {});
    closeDb();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("AUDIT WAVE 1 TEST FAILED:", err);
  process.exit(1);
});
