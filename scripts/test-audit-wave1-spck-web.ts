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

  // Redirect Git HTTPS URLs to local bare repos transparently (ZERO network calls!)
  process.env.GIT_CONFIG_COUNT = "4";
  process.env.GIT_CONFIG_KEY_0 = `url.${toGitLocalUrl(bareRepoA)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = REPO_A_URL;
  process.env.GIT_CONFIG_KEY_1 = `url.${toGitLocalUrl(bareRepoB)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_1 = REPO_B_URL;
  process.env.GIT_CONFIG_KEY_2 = `url.${toGitLocalUrl(bareRepoLegacy)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_2 = REPO_LEGACY_URL;
  process.env.GIT_CONFIG_KEY_3 = `url.${toGitLocalUrl(bareRepoUnchangedLegacy)}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_3 = REPO_UNCHANGED_LEGACY_URL;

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

    // [W1-03A] Verify local collision map persisted at `<MINDX_DATA_DIR>/config/spck-web-slug-maps/<classId>.json`
    const expectedSlugMapPath = path.join(
      tempDataDir,
      "config",
      "spck-web-slug-maps",
      `${classId}.json`
    );
    assert.ok(
      fs.existsSync(expectedSlugMapPath),
      `[W1-03A] Local slug map must exist at ${expectedSlugMapPath}`
    );
    const localSlugMap = JSON.parse(fs.readFileSync(expectedSlugMapPath, "utf8")) as Record<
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
    const migratedMapPath = path.join(
      tempDataDir,
      "config",
      "spck-web-slug-maps",
      `${legacyClassId}.json`
    );
    assert.ok(fs.existsSync(migratedMapPath), "[W1-03A] Legacy map must migrate into local config dir");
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
    const unchangedMigratedMapPath = path.join(
      tempDataDir,
      "config",
      "spck-web-slug-maps",
      `${unchangedLegacyClassId}.json`
    );
    assert.ok(
      fs.existsSync(unchangedMigratedMapPath),
      "[P3(a)] Local migrated slug map must exist after unchanged-run cleanup"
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

      // Case 2: Invalid webRepoUrl on toggle_auto_web -> 400 when enabling, 200 when disabling!
      const badToggleRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          autoDeployWeb: true,
          webRepoUrl: "https://not-github.example.com/a/b",
        })
      );
      assert.equal(badToggleRes.status, 400, "[W1-03B] Invalid webRepoUrl must return 400 when enabling");

      const disableWithBadUrlRes = await portalPOST(
        makeLocalJsonRequest("http://127.0.0.1:3000/api/spck/student-portal", {
          action: "toggle_auto_web",
          autoDeployWeb: false,
          webRepoUrl: "https://not-github.example.com/a/b",
        })
      );
      assert.equal(
        disableWithBadUrlRes.status,
        200,
        "[P3-1] Disabling autoDeployWeb must NOT fail 400 due to an unrelated invalid webRepoUrl"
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
