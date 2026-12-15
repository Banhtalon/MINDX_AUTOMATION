/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.36 REGRESSION SUITE (I10: MODAL POST-SAVE VERIFICATION)
 * 100% isolated in `os.tmpdir()` (zero mutations to live `data/mindx_bot.db` or live services):
 * - Unit tests for strict modal filename normalization, resource URL matching, and DOM attachment matching.
 * - Real Chromium E2E tests covering all 12 `modal-v35.py` scenarios (`normal`, `H11-wrong-att-id`,
 *   `extension`, `stale-version`, `stale-link`, `wrong-thumb`, `missing-student`, `missing-session`,
 *   `wrong-student`, `wrong-session`, `wrong-student-dom`, `delayed-comment`), plus positive controls
 *   (`session-id-only`, `session-num-only`, `legacy-minimal-nonhex`, `reopen-expand-valid`) and
 *   additional adversarial cases (`empty-student`, `missing-student-dom`, `delayed-thumb`,
 *   `still-open-delayed-comment`, `api-stale-att-url`, `api-stale-thumb-url`).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3936-modal-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckDir = path.join(tempRoot, "spck_stu1");
const tempRoleDir = path.join(tempRoot, "role-state");

fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempSpckDir, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });

const defaultLogoSrc = path.join(ROOT, "data", "config", "default-spck-thumbnail.png");
const tempThumbPath = path.join(tempSpckDir, "thumb_v3936.png");
if (fs.existsSync(defaultLogoSrc)) {
  fs.copyFileSync(defaultLogoSrc, path.join(tempConfigDir, "default-spck-thumbnail.png"));
  fs.copyFileSync(defaultLogoSrc, tempThumbPath);
} else {
  const minimalPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  fs.writeFileSync(path.join(tempConfigDir, "default-spck-thumbnail.png"), minimalPng);
  fs.writeFileSync(tempThumbPath, minimalPng);
}

const tempAttPath = path.join(tempSpckDir, "new_report.pdf");
fs.writeFileSync(tempAttPath, "%PDF-1.4\n% MINDX v3.9.36 modal test report\n%%EOF\n", "utf-8");

const classCode = "VT-C4K-V3936M";
const lmsClassId = "6b393601000000000000c001";
const slot13Id = "6b393601000000000000s013";
const slot14Id = "6b393601000000000000s014";
const stu1Id = "6b393601000000000000a001";
const stu2Id = "6b393601000000000000a002";

const legacyClassCode = "VT-LEGACY-M36";
const legacyStuId = "LEGACY_STU_01";

fs.writeFileSync(
  path.join(tempConfigDir, "lms_class_ids.json"),
  JSON.stringify({ [classCode]: lmsClassId }),
  "utf-8"
);
fs.writeFileSync(path.join(tempRoot, "running_classes.json"), "[]", "utf-8");

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3936_modal.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3936Modal";
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

async function run() {
  const {
    closeDb,
    getDb,
    spckLmsReceiptRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    SpckUploader,
    doModalResourceUrlsMatch,
    doesDomAttachmentMatchExpected,
    normalizeModalFilenameForCompare,
  } = await import("../src/lib/playwright/spck-uploader");

  // =========================================================================
  // 1. Unit Tests: Strict Filename Normalization, URL Matching & Attachment Matcher
  // =========================================================================
  console.log("1. [I10 Unit] Kiểm tra bộ chuẩn hóa tên tệp, so URL tài nguyên & khớp tệp đính kèm DOM...");
  assert.strictEqual(normalizeModalFilenameForCompare("new_report.pdf"), "new_report.pdf");
  assert.strictEqual(normalizeModalFilenameForCompare("  New   Report.PDF  "), "new report.pdf");
  assert.strictEqual(
    normalizeModalFilenameForCompare("https://resources.mindx.edu.vn/files/new_report.pdf?token=abc"),
    "new_report.pdf"
  );
  assert.notStrictEqual(
    normalizeModalFilenameForCompare("new_report.zip"),
    normalizeModalFilenameForCompare("new_report.pdf")
  );
  assert.notStrictEqual(
    normalizeModalFilenameForCompare("new_report-old.pdf"),
    normalizeModalFilenameForCompare("new_report.pdf")
  );

  // Resource URL comparison
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://resources.mindx.edu.vn/new_report.pdf",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    true
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://resources.mindx.edu.vn/new_report.pdf?token=signed123",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    true
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "/new_report.pdf",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    true
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://resources.mindx.edu.vn/old.pdf",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    false
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://resources.mindx.edu.vn/new_report.zip",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    false
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://resources.mindx.edu.vn/new_report-old.pdf",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    false
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://resources.mindx.edu.vn/New_Report.pdf",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    false,
    "Path case mismatch on object URL must be rejected!"
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://evil.example.com/new_report.pdf",
      "https://resources.mindx.edu.vn/new_report.pdf"
    ),
    false,
    "Different origin host must be rejected!"
  );
  assert.strictEqual(
    doModalResourceUrlsMatch(
      "https://resources.mindx.edu.vn/download?id=old",
      "https://resources.mindx.edu.vn/download?id=new"
    ),
    false,
    "Conflicting identity query param ?id= must be rejected!"
  );

  // Attachment DOM matcher
  const expWithUrl = {
    localPath: tempAttPath,
    expectedUploadedUrl: "https://resources.mindx.edu.vn/new_report.pdf",
  };
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report.pdf", url: "https://resources.mindx.edu.vn/new_report.pdf" },
      expWithUrl
    ),
    true
  );
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report.zip", url: "https://resources.mindx.edu.vn/new_report.zip" },
      expWithUrl
    ),
    false,
    "extension mismatch (.zip vs .pdf) MUST fail!"
  );
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report-old.pdf", url: "https://resources.mindx.edu.vn/new_report-old.pdf" },
      expWithUrl
    ),
    false,
    "stale-version (-old.pdf vs .pdf) MUST fail!"
  );
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report.pdf", url: "https://resources.mindx.edu.vn/old.pdf" },
      expWithUrl
    ),
    false,
    "stale-link (correct label but href -> old.pdf) MUST fail!"
  );
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report.zip", url: "https://resources.mindx.edu.vn/new_report.pdf" },
      expWithUrl
    ),
    false,
    "spoofed wrong extension label with matching href MUST fail!"
  );
  // Also test when expectedUploadedUrl is NOT known
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report.pdf", url: "https://resources.mindx.edu.vn/old.pdf" },
      { localPath: tempAttPath }
    ),
    false,
    "stale-link MUST fail even without expectedUploadedUrl!"
  );
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report.zip", url: "" },
      { localPath: tempAttPath }
    ),
    false,
    "extension mismatch MUST fail even without URL!"
  );
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report-old.pdf", url: "" },
      { localPath: tempAttPath }
    ),
    false,
    "stale-version MUST fail even without URL!"
  );
  assert.strictEqual(
    doesDomAttachmentMatchExpected(
      { label: "new_report.pdf", url: "" },
      { localPath: tempAttPath }
    ),
    true
  );
  console.log("  -> PASS I10 Unit.");

  // =========================================================================
  // 2. Real Chromium E2E Modal Verification Suite (I10)
  // =========================================================================
  console.log("2. [I10 Chromium E2E] Kiểm tra toàn bộ 12 ca modal-v35 + kiểm chứng mở rộng...");
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 13, '2026-12-08')`
  ).run(slot13Id, classCode, classCode);
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-15')`
  ).run(slot14Id, classCode, classCode);
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-15')`
  ).run(`${legacyClassCode}_SESS_14`, legacyClassCode, legacyClassCode);

  studentRepo.upsert({ studentId: stu1Id, classId: classCode, fullName: "Nguyễn Minh Khôi", isActive: 1 });
  studentRepo.upsert({ studentId: stu2Id, classId: classCode, fullName: "Trần Gia Bảo", isActive: 1 });
  studentRepo.upsert({ studentId: legacyStuId, classId: legacyClassCode, fullName: "Hoàng Khánh Linh", isActive: 1 });

  const { chromium } = await import("playwright");
  const findFallbackChromeExe = (): string | undefined => {
    const candidates = [
      "/usr/bin/chromium",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/opt/google/chrome/google-chrome",
    ];
    if (fs.existsSync("/opt/ms-playwright")) {
      for (const entry of fs.readdirSync("/opt/ms-playwright")) {
        if (entry.startsWith("chromium-")) {
          candidates.unshift(path.join("/opt/ms-playwright", entry, "chrome-linux64", "chrome"));
        }
      }
    }
    return candidates.find((p) => fs.existsSync(p));
  };

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    const fallbackExe = findFallbackChromeExe();
    if (fallbackExe) {
      browser = await chromium.launch({ headless: true, executablePath: fallbackExe });
    }
  }
  assert.ok(browser, "Chromium must be launchable for I10 E2E tests!");

  const keepDriveUrl = "https://drive.google.com/drive/folders/DRIVE_V3936_CASE_AaBb123";
  const keepYtUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  const newPagesUrl = "https://mindx.github.io/v3936/DemoApp/";
  const thumbSha = crypto.createHash("sha256").update(fs.readFileSync(tempThumbPath)).digest("hex");
  const attSha = crypto.createHash("sha256").update(fs.readFileSync(tempAttPath)).digest("hex");
  const uploadedThumbUrl = "https://resources.mindx.edu.vn/thumb-v3936-uploaded.png";
  const uploadedAttUrl = "https://resources.mindx.edu.vn/new_report.pdf";
  const staleOtherThumbUrl = "https://resources.mindx.edu.vn/otherstudent.png";
  const staleOldAttUrl = "https://resources.mindx.edu.vn/old.pdf";

  let activeMode = "normal";

  const modalServer = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/mock-lms-v3936") {
      const mode = u.searchParams.get("mode") || "normal";
      const isLegacy = mode === "legacy-minimal-nonhex";
      const studentDisplay = isLegacy ? "Hoàng Khánh Linh" : "Nguyễn Minh Khôi";
      const clsDisplay = isLegacy ? legacyClassCode : classCode;
      const reqClassIdVal = isLegacy ? legacyClassCode : lmsClassId;
      const reqStuIdVal = isLegacy ? legacyStuId : stu1Id;
      const reqSlotIdVal = isLegacy ? "" : slot14Id;
      const stayOpenAfterSave = mode === "still-open-delayed-comment";

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html><body>
        <div class="MuiDrawer-paper MuiDrawer-paperAnchorRight" aria-labelledby="class-detail">
          <h2>${clsDisplay}</h2>
          <div id="class-comments-slot-carousel-13" class="active"><div class="info-container">Buổi 14</div></div>
          <div class="comment-list-table"><table><tbody>
            <tr>
              <td><span class="name-display">${studentDisplay}</span></td>
              <td><button type="button" id="btn-open-spck">Sản phẩm của học sinh</button></td>
            </tr>
          </tbody></table></div>
        </div>
        <div class="MuiDialog-root" id="spck-dialog-root" style="display:none;">
          <div class="MuiDialog-paper" role="dialog">
            <h2>${studentDisplay}</h2>
            <button type="button" id="btn-expand-detail">Xem chi tiết</button>
            <input id="title" name="title" value="Old Title" />
            <div>
              <img id="modal-thumb" src="https://resources.mindx.edu.vn/old-thumb.png" width="160" height="90" />
              <button type="button" id="btn-change-thumb">Thay ảnh</button>
              <input type="file" id="thumb-input" accept="image/*" style="display:none;" />
            </div>
            <div class="row-attachments">
              <div>Tài liệu đính kèm</div>
              <input type="file" id="att-input" multiple />
              <div id="att-list"></div>
            </div>
            <div id="yt-list">
              <div class="yt-row"><a href="${keepYtUrl}">Video Demo</a><button type="button" class="btn-del-yt">✕</button></div>
            </div>
            <div class="yt-add-wrap">
              <div class="MuiFormControl-root"><input id="inputYoutube" placeholder="Nhập đường dẫn YouTube" /></div>
              <button type="button" id="btn-add-yt">+ Thêm</button>
            </div>
            <div class="rel-add-wrap">
              <input id="inputRelativeUrlName" placeholder="Đặt tên đường dẫn" />
              <input id="inputRelativeUrl" placeholder="Nhập đường dẫn" />
              <button type="button" id="btn-add-rel">+ Thêm</button>
            </div>
            <div id="rel-list">
              <div class="rel-row"><a href="${keepDriveUrl}">Link Google Drive SPCK (${studentDisplay})</a><button type="button" class="btn-del-rel">✕</button></div>
            </div>
            <textarea id="comment" name="comment">Old comment</textarea>
            <button type="submit" id="btn-save">Save</button>
          </div>
        </div>
        <script>
          window.openCount = 0;
          const mode = ${JSON.stringify(mode)};
          document.getElementById('btn-expand-detail').onclick = () => {
            if (window.openCount > 1 && mode === 'reopen-expand-valid') {
              document.getElementById('comment').style.display = 'block';
            }
          };
          document.getElementById('btn-open-spck').onclick = () => {
            window.openCount++;
            if (window.openCount > 1) {
              const a = document.querySelector('#att-list a');
              if (mode === 'H11-wrong-att-id' && a) {
                a.textContent = 'old.pdf';
                a.href = ${JSON.stringify(staleOldAttUrl)};
              }
              if (mode === 'extension' && a) {
                a.textContent = 'new_report.zip';
                a.href = 'https://resources.mindx.edu.vn/new_report.zip';
              }
              if (mode === 'stale-version' && a) {
                a.textContent = 'new_report-old.pdf';
                a.href = 'https://resources.mindx.edu.vn/new_report-old.pdf';
              }
              if (mode === 'stale-link' && a) {
                a.href = ${JSON.stringify(staleOldAttUrl)};
              }
              if (mode === 'wrong-thumb') {
                document.querySelector('#modal-thumb').src = ${JSON.stringify(staleOtherThumbUrl)};
              }
              if (mode === 'wrong-student-dom') {
                document.querySelector('[role=dialog] h2').textContent = 'Trần Gia Bảo';
              }
              if (mode === 'missing-student-dom') {
                document.querySelector('[role=dialog] h2').textContent = '';
              }
              if (mode === 'reopen-expand-valid') {
                document.getElementById('comment').style.display = 'none';
              }
              if (mode === 'delayed-comment') {
                setTimeout(() => { document.querySelector('#comment').value = 'OLD COMMENT'; }, 700);
              }
              if (mode === 'delayed-thumb') {
                setTimeout(() => { document.querySelector('#modal-thumb').src = ${JSON.stringify(staleOtherThumbUrl)}; }, 700);
              }
            }
            document.getElementById('spck-dialog-root').style.display = 'block';
          };
          document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') document.getElementById('spck-dialog-root').style.display = 'none';
          });
          document.getElementById('btn-change-thumb').onclick = () => document.getElementById('thumb-input').click();
          document.getElementById('thumb-input').onchange = async () => {
            const r = await fetch('https://resources.mindx.edu.vn/upload?kind=thumb', { method: 'POST', body: 'thumb' });
            const d = await r.json();
            document.getElementById('modal-thumb').src = d.url || ${JSON.stringify(uploadedThumbUrl)};
          };
          document.getElementById('att-input').onchange = async (e) => {
            for (const f of Array.from(e.target.files || [])) {
              const r = await fetch('https://resources.mindx.edu.vn/upload?kind=att&name=' + encodeURIComponent(f.name), { method: 'POST', body: 'att' });
              const d = await r.json();
              const card = document.createElement('div');
              card.className = 'lms-file-card';
              card.innerHTML = '<a href="' + d.url + '">' + f.name + '</a>';
              document.getElementById('att-list').appendChild(card);
            }
          };
          document.getElementById('btn-add-rel').onclick = () => {
            const name = document.getElementById('inputRelativeUrlName').value;
            const url = document.getElementById('inputRelativeUrl').value;
            const row = document.createElement('div');
            row.className = 'rel-row';
            row.innerHTML = '<a href="' + url + '">' + name + '</a><button type="button" class="btn-del-rel">✕</button>';
            row.querySelector('.btn-del-rel').onclick = () => row.remove();
            document.getElementById('rel-list').appendChild(row);
          };
          document.querySelectorAll('.btn-del-rel, .btn-del-yt').forEach((btn) => {
            btn.onclick = () => btn.parentElement.remove();
          });
          document.getElementById('btn-save').onclick = async () => {
            const title = document.getElementById('title').value;
            const comment = document.getElementById('comment').value;
            const relativeUrls = Array.from(document.querySelectorAll('#rel-list a')).map((a) => ({
              name: a.textContent,
              url: a.getAttribute('href'),
            }));
            if (!${JSON.stringify(stayOpenAfterSave)}) {
              document.getElementById('spck-dialog-root').style.display = 'none';
            } else {
              setTimeout(() => { document.querySelector('#comment').value = 'OLD COMMENT'; }, 950);
            }
            const innerPayload = {
              classId: ${JSON.stringify(reqClassIdVal)},
              classSessionNumber: 14,
              studentId: ${JSON.stringify(reqStuIdVal)},
              latestData: { title, comment, relativeUrls },
            };
            if (${JSON.stringify(reqSlotIdVal)}) {
              innerPayload.classSessionId = ${JSON.stringify(reqSlotIdVal)};
            }
            await fetch('/graphql', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                operationName: 'UpdateStudentWork',
                variables: {
                  payload: {
                    id: '6b3936100000000000000e2e',
                    payload: innerPayload,
                  },
                },
              }),
            });
          };
        </script>
      </body></html>`);
      return;
    }

    if (req.method === "POST" && u.pathname === "/graphql") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const parsed = JSON.parse(raw);
        const outer = parsed.variables?.payload || {};
        const inner = outer.payload || {};
        const ld = inner.latestData || {};
        const updateObj: any = {
          id: outer.id,
          latestData: {
            title: ld.title,
            comment: ld.comment,
            thumbnail: {
              url: activeMode === "api-stale-thumb-url" ? staleOtherThumbUrl : uploadedThumbUrl,
              byteSha256: thumbSha,
            },
            attachments: [
              {
                name: "new_report.pdf",
                url: activeMode === "api-stale-att-url" ? staleOldAttUrl : uploadedAttUrl,
                byteSha256: attSha,
              },
            ],
            screenshots: [],
            relativeUrls: ld.relativeUrls,
            videoUrls: [keepYtUrl],
          },
        };
        if (activeMode !== "legacy-minimal-nonhex") {
          updateObj.classId = inner.classId;
          updateObj.studentId = inner.studentId;
          updateObj.classSessionId = inner.classSessionId;
          updateObj.classSessionNumber = inner.classSessionNumber;
        }
        if (activeMode === "session-id-only") {
          delete updateObj.classSessionNumber;
        }
        if (activeMode === "session-num-only") {
          delete updateObj.classSessionId;
        }
        if (activeMode === "missing-student") {
          delete updateObj.studentId;
        }
        if (activeMode === "empty-student") {
          updateObj.studentId = "";
        }
        if (activeMode === "missing-session") {
          delete updateObj.classSessionId;
          delete updateObj.classSessionNumber;
        }
        if (activeMode === "wrong-student") {
          updateObj.studentId = stu2Id;
        }
        if (activeMode === "wrong-session") {
          updateObj.classSessionId = slot13Id;
          updateObj.classSessionNumber = 13;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentWorks: { update: updateObj } } }));
      });
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => modalServer.listen(0, "127.0.0.1", () => resolve()));
  const mPort = (modalServer.address() as any).port;
  const ctx = await browser.newContext();
  await ctx.route(/^https:\/\/resources\.mindx\.edu\.vn\//i, async (route) => {
    const reqUrl = route.request().url();
    if (route.request().method().toUpperCase() === "POST") {
      const isAtt = reqUrl.includes("kind=att");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ url: isAtt ? uploadedAttUrl : uploadedThumbUrl }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: fs.readFileSync(tempThumbPath),
    });
  });

  const runCase = async (mode: string) => {
    activeMode = mode;
    const isLegacy = mode === "legacy-minimal-nonhex";
    const cls = isLegacy ? legacyClassCode : classCode;
    const sid = isLegacy ? legacyStuId : stu1Id;
    const stuName = isLegacy ? "Hoàng Khánh Linh" : "Nguyễn Minh Khôi";
    const linksApproved = [
      { name: `Link Google Drive SPCK (${stuName})`, url: keepDriveUrl },
      { name: `Link Web Chạy Thử (${stuName})`, url: newPagesUrl },
    ];

    spckSessionRepo.clearSessionSubmissionHistory(cls, sid, 14, { clearUnverifiedReceipt: true });
    spckSessionRepo.saveSessionDraft({
      classId: cls,
      studentId: sid,
      sessionNumber: 14,
      localFolderPath: tempSpckDir,
      isConfirmedByTeacher: 1,
      projectTitle: `SPCK I10 ${mode}`,
      thumbnailPath: tempThumbPath,
      screenshotsJson: "[]",
      attachmentsJson: JSON.stringify([tempAttPath]),
      youtubeUrlsJson: JSON.stringify([keepYtUrl]),
      relatedLinksJson: JSON.stringify(linksApproved),
      teacherComment: `- **Điểm mạnh của học viên:** Hoàn thành tốt (${mode}).\n- **Điểm cần cải thiện:** Kiểm tra kỹ đầu ra.\n- **Lời khuyên:** Tiếp tục phát huy.`,
      draftStatus: "WAITING_APPROVAL",
      updateSharedPool: true,
    });
    const ap = spckSessionRepo.approveSessionDraft(cls, sid, 14);
    assert.strictEqual(ap.success, true);
    const sess = ap.record;
    const rec = spckUploadRepo.findOne(cls, sid)!;

    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${mPort}/mock-lms-v3936?mode=${mode}`, {
      waitUntil: "domcontentloaded",
    });

    let err: any = null;
    try {
      await (SpckUploader as any).uploadSingleStudentViaRealLmsModal({
        page,
        interceptor: { dismissForbiddenToast: async () => {} },
        normalizedClassId: cls,
        targetSessionNumber: 14,
        record: {
          ...rec,
          projectTitle: sess.projectTitle,
          thumbnailPath: tempThumbPath,
          teacherComment: sess.teacherComment,
          contentHash: sess.approvedContentHash,
        },
        fullName: stuName,
        studentsInClass: isLegacy
          ? [{ studentId: legacyStuId, fullName: stuName }]
          : [
              { studentId: stu1Id, fullName: "Nguyễn Minh Khôi" },
              { studentId: stu2Id, fullName: "Trần Gia Bảo" },
            ],
        expectedHash: sess.approvedContentHash,
        screenshots: [],
        attachments: [tempAttPath],
        youtubeUrls: [keepYtUrl],
        relatedLinks: linksApproved,
      });
    } catch (e) {
      err = e;
    }
    const opens = await page.evaluate(() => (window as any).openCount);
    const receipt = spckLmsReceiptRepo.findOne(cls, sid, 14);
    await page.close();
    return { err, opens, receipt };
  };

  try {
    // Positive Controls (MUST all succeed VERIFIED!)
    for (const positiveMode of [
      "normal",
      "reopen-expand-valid",
      "session-id-only",
      "session-num-only",
      "legacy-minimal-nonhex",
    ]) {
      const r = await runCase(positiveMode);
      assert.strictEqual(r.err, null, `Positive control '${positiveMode}' unexpected error: ${r.err}`);
      assert.strictEqual(r.receipt?.status, "VERIFIED", `Positive control '${positiveMode}' MUST be VERIFIED!`);
      assert.strictEqual(r.opens, 2, `Positive control '${positiveMode}' MUST reopen modal to verify DOM!`);
    }

    // Negative / Mismatch Cases (MUST ALL reject and stay UNVERIFIED!)
    const negativeCases: Array<{
      mode: string;
      expectOpens?: number;
      expectPendingFlag?: boolean;
      expectEmptyWorkId?: boolean;
    }> = [
      { mode: "H11-wrong-att-id", expectOpens: 2, expectPendingFlag: true },
      { mode: "extension", expectOpens: 2, expectPendingFlag: true },
      { mode: "stale-version", expectOpens: 2, expectPendingFlag: true },
      { mode: "stale-link", expectOpens: 2, expectPendingFlag: true },
      { mode: "wrong-thumb", expectOpens: 2, expectPendingFlag: true },
      { mode: "wrong-student-dom", expectOpens: 2, expectPendingFlag: true },
      { mode: "missing-student-dom", expectOpens: 2, expectPendingFlag: true },
      { mode: "missing-student", expectOpens: 1, expectPendingFlag: true },
      { mode: "empty-student", expectOpens: 1, expectPendingFlag: true },
      { mode: "missing-session", expectOpens: 1, expectPendingFlag: true },
      { mode: "wrong-student", expectOpens: 1, expectPendingFlag: true, expectEmptyWorkId: true },
      { mode: "wrong-session", expectOpens: 1, expectPendingFlag: true, expectEmptyWorkId: true },
      { mode: "delayed-comment", expectOpens: 2, expectPendingFlag: true },
      { mode: "delayed-thumb", expectOpens: 2, expectPendingFlag: true },
      { mode: "still-open-delayed-comment", expectOpens: 1, expectPendingFlag: true },
      { mode: "api-stale-att-url", expectOpens: 1 },
      { mode: "api-stale-thumb-url", expectOpens: 1 },
    ];

    for (const tc of negativeCases) {
      const r = await runCase(tc.mode);
      assert.ok(r.err, `Case '${tc.mode}' MUST fail Read-after-Write!`);
      assert.strictEqual(
        r.receipt?.status,
        "UNVERIFIED",
        `Case '${tc.mode}' receipt MUST stay UNVERIFIED (got ${r.receipt?.status})!`
      );
      if (tc.expectPendingFlag) {
        assert.strictEqual(
          r.err.markPendingVerification,
          true,
          `Case '${tc.mode}' error MUST carry markPendingVerification=true!`
        );
      }
      if (tc.expectOpens !== undefined) {
        assert.strictEqual(
          r.opens,
          tc.expectOpens,
          `Case '${tc.mode}' expected opens=${tc.expectOpens}, got ${r.opens}`
        );
      }
      if (tc.expectEmptyWorkId) {
        assert.strictEqual(
          r.receipt?.lmsWorkId,
          "",
          `Case '${tc.mode}' MUST NOT bind wrong owner lmsWorkId!`
        );
      }
    }

    console.log("  -> PASS I10 Chromium E2E (5 positive controls + 17 negative cases).");
    console.log("\n=== ALL AUDIT v3.9.36 MODAL REGRESSION TESTS (I10) PASSED 100% ===");
  } finally {
    await ctx.close();
    await browser.close();
    modalServer.close();
    closeDb();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("[FAIL] test-audit-v3936-modal:", err);
  process.exit(1);
});
