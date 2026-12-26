/**
 * KIỂM THỬ TỰ ĐỘNG ĐỢT 1 (B2 & OPTION B) — BCNB TEACHING V2 14-COL,
 * STRICT HEADER/COLUMN ISOLATION, VISIBILITY-AWARE WEEK VERIFICATION &
 * INDEPENDENT PER-CHANNEL 4-STATE COMPLIANCE (`NX_ZALO_TEACHING` vs `NX_LMS`).
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm `data/` thật hay gọi mạng ngoài.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-bcnb-v2-14col-"));
process.env.MINDX_DATA_DIR = tmpDir;
process.env.MINDX_CONFIG_DIR = path.join(tmpDir, "config");
process.env.MINDX_DB_PATH = path.join(tmpDir, "test_bcnb_v2.db");
fs.mkdirSync(process.env.MINDX_CONFIG_DIR, { recursive: true });

function buildV2HeaderRow(overrides?: Partial<Record<number, string>>): string {
  const defaults = [
    '<input type="checkbox" id="selectAllClasses" class="form-check-input">',
    "#",
    "MÃ LỚP / KHỐI",
    "BUỔI",
    "GIẢNG VIÊN &amp; TRỢ GIẢNG",
    "ĐD LMS",
    "DEADLINE ZALO",
    "NX ZALO",
    "DEADLINE LMS",
    "NX LMS",
    "MÔ TẢ VẤN ĐỀ (QC)",
    "GHI CHÚ GIẢNG VIÊN",
    "TÌNH TRẠNG",
    "THAO TÁC",
  ];
  return defaults
    .map((h, i) => `<th>${overrides && overrides[i] !== undefined ? overrides[i] : h}</th>`)
    .join("");
}

function buildV2Page(params: {
  week: number;
  year: number;
  dateRange: string;
  rowsHtml: string;
  headerHtml?: string;
  extraHeaderHtml?: string;
  noticeHtml?: string;
  resetLinkHtml?: string;
  scriptHtml?: string;
  thOverrides?: Partial<Record<number, string>>;
  extraStyleHtml?: string;
}): string {
  const headerBlock =
    params.headerHtml !== undefined
      ? params.headerHtml
      : `<header class="cs-topbar"><div class="cs-brand-sub">Tuần ${params.week} (${params.dateRange}) · Nguyễn Văn Operator SecretPII</div></header>`;
  const scriptBlock =
    params.scriptHtml !== undefined
      ? params.scriptHtml
      : `<script>const selectedWeek = ${params.week}; const selectedYear = ${params.year};</script>`;
  return `<!doctype html><html><head>${params.extraStyleHtml || ""}</head><body>
    ${params.extraHeaderHtml || ""}
    ${headerBlock}
    ${params.noticeHtml || ""}
    <form method="GET" class="cnx-week-nav m-0">
      <input id="week-input" type="number" name="week" value="${params.week}">
      <input id="year-input" type="number" name="year" value="${params.year}">
      <button type="submit" class="btn-clean-brand">Xem</button>
      ${params.resetLinkHtml || ""}
    </form>
    <table>
      <thead><tr>${buildV2HeaderRow(params.thOverrides)}</tr></thead>
      <tbody>${params.rowsHtml}</tbody>
    </table>
    ${scriptBlock}
  </body></html>`;
}

async function main() {
  const {
    parseTeachingCheckNhanXetHtml,
    parseTeachingCheckNhanXetHtmlDetailed,
    verifyTeachingCheckNhanXetPage,
    fetchAdminTeachingOverviewPages,
    isTeachingCheckLateOrMissing,
    getIsoWeekDateRange,
    getPreviousIsoWeek,
    getVietnamIsoWeek,
  } = await import("../src/lib/admin-center/admin-teaching-scraper");

  // =========================================================================
  // [BCNB-01] Strict Header/Column Detection: v2 14-col, v1 13-col, legacy
  // =========================================================================
  console.log("[BCNB-01] Testing 14-col v2 (col 0 checkbox isolation), 13-col v1, and legacy layouts...");
  {
    const nowW51Ms = Date.parse("2026-12-16T14:00:00+07:00"); // Wed W51/2026
    const dlFutureEpoch = Math.floor(Date.parse("2026-12-17T20:00:00+07:00") / 1000);
    const dlPastEpoch = Math.floor(Date.parse("2026-12-16T08:00:00+07:00") / 1000);

    const v2Html = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      rowsHtml: `
        <tr data-session-id="9101" data-class-code="vt-rob-arma15" data-main-instructor="Nguyễn Văn A"
            data-ast-instructor="Trần Văn B" data-session-num="14" data-block="Robotics"
            data-zalo-late="0" data-lms-late="1">
          <td><input type="checkbox" class="email-class-checkbox form-check-input" value="9101"></td>
          <td>1</td>
          <td><a class="cnx-class-link" href="hocsinh.php?class_code=VT-ROB-ARMA15">VT-ROB-ARMA15</a>
              <div><span class="cs-badge blk-robotics">Robotics</span> <span class="cnx-sub-meta">4 HS</span></div></td>
          <td><div class="fw-bold">B14</div><div class="cnx-sub-meta">14/12</div></td>
          <td><span class="role-pill role-lec">LEC</span> <span>Nguyễn Văn A</span>
              <span class="role-pill role-ta">TA</span> <span>Trần Văn B</span></td>
          <td>4/4</td>
          <td><div class="cnx-deadline-val">20:00 17/12/2026</div><span class="countdown" data-deadline="${dlFutureEpoch}"></span></td>
          <td><input type="checkbox" class="zalo-checkbox" checked></td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026</div><span class="countdown" data-deadline="${dlPastEpoch}"></span></td>
          <td><input type="checkbox" class="lms-checkbox"><div class="cnx-lms-hint">2/4 LMS</div></td>
          <td class="cnx-note-cell note-cell" data-note-type="checker" data-current-note="&quot;[LMS] Thiếu xếp hạng&quot;">[LMS] Thiếu xếp hạng</td>
          <td class="cnx-note-cell note-cell" data-note-type="teacher" data-current-note="&quot;&quot;"><span class="cnx-note-placeholder">+ GV giải trình</span></td>
          <td>Đã hoàn tất nhận xét Zalo, chưa nhận xét LMS</td>
          <td><button>Gửi email nhắc</button></td>
        </tr>
        <tr data-session-id="9102" data-class-code="vt-c4k-si25" data-main-instructor="Lê Thị C"
            data-ast-instructor="" data-session-num="5" data-block="Coding"
            data-zalo-late="0" data-lms-late="0">
          <td><input type="checkbox" class="email-class-checkbox form-check-input" value="9102" checked></td>
          <td>2</td>
          <td><a class="cnx-class-link" href="hocsinh.php?class_code=VT-C4K-SI25">VT-C4K-SI25</a>
              <div><span class="cs-badge blk-coding">Coding</span> <span class="cnx-sub-meta">6 HS</span></div></td>
          <td><div class="fw-bold">B5</div><div class="cnx-sub-meta">15/12</div></td>
          <td><span class="role-pill role-lec">LEC</span> <span>Lê Thị C</span></td>
          <td>6/6</td>
          <td><div class="cnx-deadline-val">20:00 17/12/2026</div><span class="countdown" data-deadline="${dlFutureEpoch}"></span></td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val">20:00 17/12/2026</div><span class="countdown" data-deadline="${dlFutureEpoch}"></span></td>
          <td><input type="checkbox" class="lms-checkbox" checked></td>
          <td class="cnx-note-cell note-cell" data-note-type="checker" data-current-note="&quot;&quot;"><span class="cnx-note-placeholder">+ Ghi chú QC</span></td>
          <td class="cnx-note-cell note-cell" data-note-type="teacher" data-current-note="&quot;&quot;"><span class="cnx-note-placeholder">+ GV giải trình</span></td>
          <td>Chưa nhận xét Zalo, đã nhận xét LMS</td>
          <td><button>Thao tác khác</button></td>
        </tr>
      `,
    });

    const parsedV2 = parseTeachingCheckNhanXetHtmlDetailed(v2Html, { nowMs: nowW51Ms });
    assert.equal(parsedV2.columnMappingVerified, true);
    assert.equal(parsedV2.layoutKind, "v2_14col");
    assert.equal(parsedV2.bulkSelectColIndex, 0);
    assert.equal(parsedV2.rows.length, 2);

    // Row 0: col 0 unchecked, Zalo checked (DONE), LMS unchecked+overdue (OVERDUE)
    assert.equal(parsedV2.rows[0].classCode, "VT-ROB-ARMA15");
    assert.equal(parsedV2.rows[0].sessionNumber, 14);
    assert.equal(parsedV2.rows[0].sessionDate, "14/12/2026");
    assert.equal(parsedV2.rows[0].zaloChannelState, "DONE");
    assert.equal(parsedV2.rows[0].zaloStatus, "Đã hoàn thành");
    assert.equal(parsedV2.rows[0].lmsChannelState, "OVERDUE");
    assert.equal(parsedV2.rows[0].lmsStatus, "Chưa hoàn thành (Quá hạn)");
    assert.equal(parsedV2.rows[0].issueDescription, "[LMS] Thiếu xếp hạng");
    assert.equal(parsedV2.rows[0].evalStatus, "Đã hoàn tất nhận xét Zalo, chưa nhận xét LMS");

    // Row 1: col 0 .email-class-checkbox is CHECKED, but Zalo checkbox is UNCHECKED (IN_WINDOW) & LMS checked (DONE)!
    assert.equal(parsedV2.rows[1].classCode, "VT-C4K-SI25");
    assert.equal(parsedV2.rows[1].zaloChannelState, "IN_WINDOW");
    assert.equal(parsedV2.rows[1].zaloStatus, "Chưa hoàn thành");
    assert.equal(isTeachingCheckLateOrMissing(parsedV2.rows[1].zaloStatus, parsedV2.rows[1].zaloChannelState), false);
    assert.equal(parsedV2.rows[1].lmsChannelState, "DONE");
    assert.equal(parsedV2.rows[1].lmsStatus, "Đã hoàn thành");
    assert.equal(parsedV2.rows[1].evalStatus, "Chưa nhận xét Zalo, đã nhận xét LMS");

    // 13-col v1 layout
    const v1Html = `
      <input id="week-input" value="50"><input id="year-input" value="2026">
      <table>
        <thead><tr>
          <th>#</th><th>Mã lớp / Khối</th><th>Buổi</th><th>Giảng viên &amp; Trợ giảng</th>
          <th>ĐD LMS</th><th>Deadline Zalo</th><th>NX Zalo</th><th>Deadline LMS</th>
          <th>NX LMS</th><th>Mô tả vấn đề (QC)</th><th>Ghi chú Giảng viên</th>
          <th>Tình trạng</th><th>Thao tác</th>
        </tr></thead>
        <tbody>
          <tr data-class-code="vt-v1-01" data-session-num="7" data-block="Coding">
            <td>1</td><td><a class="cnx-class-link">VT-V1-01</a></td><td><div>B7</div><div class="cnx-sub-meta">09/12</div></td>
            <td><div><span class="role-pill role-lec">LEC</span><span>GV V1</span></div></td>
            <td>5/5</td><td>20:00 11/12/2026</td><td><input type="checkbox" checked></td>
            <td>20:00 11/12/2026</td><td><input type="checkbox" checked></td>
            <td></td><td></td><td>Đã hoàn thành nhận xét</td><td></td>
          </tr>
        </tbody>
      </table>
    `;
    const parsedV1 = parseTeachingCheckNhanXetHtmlDetailed(v1Html, { nowMs: nowW51Ms });
    assert.equal(parsedV1.columnMappingVerified, true);
    assert.equal(parsedV1.layoutKind, "v1_13col");
    assert.equal(parsedV1.bulkSelectColIndex, -1);
    assert.equal(parsedV1.rows.length, 1);
    assert.equal(parsedV1.rows[0].sessionDate, "09/12/2026");

    // Headered legacy 14-col layout
    const legacyHeaderedHtml = `
      <table>
        <thead><tr>
          <th>STT</th><th>Mã lớp</th><th>Buổi</th><th>Ngày học</th><th>Giảng viên chính</th>
          <th>Trợ giảng</th><th>Khối</th><th>Deadline Zalo</th><th>NX Zalo</th>
          <th>Deadline LMS</th><th>NX LMS</th><th>Mô tả vấn đề</th><th>Ghi chú</th><th>Tình trạng đánh giá</th>
        </tr></thead>
        <tbody>
          <tr>
            <td>1</td><td>VT-LEG-01</td><td>8</td><td>12/11/2026</td><td>GV Cũ</td><td>TA Cũ</td>
            <td>Coding</td><td>13/11/2026</td><td>Quá hạn</td><td>13/11/2026</td><td>Đúng hạn</td>
            <td>Thiếu chi tiết</td><td>GV đã xử lý</td><td>Chưa đủ</td>
          </tr>
        </tbody>
      </table>
    `;
    const parsedLegacyH = parseTeachingCheckNhanXetHtmlDetailed(legacyHeaderedHtml, { nowMs: nowW51Ms });
    assert.equal(parsedLegacyH.columnMappingVerified, true);
    assert.equal(parsedLegacyH.layoutKind, "legacy_headered");
    assert.equal(parsedLegacyH.rows[0].zaloChannelState, "OVERDUE");
    assert.equal(parsedLegacyH.rows[0].lmsChannelState, "DONE");

    // Headerless legacy 14-col positional fallback (ONLY allowed without modern markers)
    const legacyHeaderlessHtml = `
      <table><tbody>
        <tr>
          <td>1</td><td>VT-LEG-02</td><td>4</td><td>10/11/2026</td><td>GV Legacy</td><td></td>
          <td>Robotics</td><td>11/11/2026</td><td>Đúng hạn</td><td>11/11/2026</td><td>Quá hạn</td>
          <td>QC note</td><td></td><td>Thiếu LMS</td>
        </tr>
      </tbody></table>
    `;
    const parsedLegacyP = parseTeachingCheckNhanXetHtmlDetailed(legacyHeaderlessHtml, { nowMs: nowW51Ms });
    assert.equal(parsedLegacyP.columnMappingVerified, true);
    assert.equal(parsedLegacyP.layoutKind, "legacy_positional");
    assert.equal(parsedLegacyP.rows.length, 1);
    assert.equal(parsedLegacyP.rows[0].classCode, "VT-LEG-02");
    assert.equal(parsedLegacyP.rows[0].zaloChannelState, "DONE");
    assert.equal(parsedLegacyP.rows[0].lmsChannelState, "OVERDUE");

    // Headerless table WITH modern marker (.email-class-checkbox) MUST fail closed
    const modernHeaderlessHtml = `
      <table><tbody>
        <tr data-session-id="1">
          <td><input type="checkbox" class="email-class-checkbox"></td>
          <td>1</td><td>VT-BAD-01</td><td>4</td><td>10/11/2026</td><td>GV</td><td></td>
          <td>Coding</td><td>11/11/2026</td><td>OK</td><td>11/11/2026</td><td>OK</td><td></td><td></td>
        </tr>
      </tbody></table>
    `;
    const parsedModernHeaderless = parseTeachingCheckNhanXetHtmlDetailed(modernHeaderlessHtml);
    assert.equal(parsedModernHeaderless.columnMappingVerified, false);
    assert.equal(parsedModernHeaderless.rows.length, 0);
  }
  console.log("  -> PASS [BCNB-01]");

  // =========================================================================
  // [BCNB-02] Fail-Closed Schema Drift: Renamed NX LMS -> 0 rows, 0 QC leaks
  // =========================================================================
  console.log("[BCNB-02] Testing renamed/missing/duplicate headers fail closed with 0 QC note leaks...");
  {
    const nowMs = Date.parse("2026-12-16T14:00:00+07:00");
    const sampleRow = `
      <tr data-class-code="vt-drift-01" data-session-num="6" data-block="Coding">
        <td><input type="checkbox" class="email-class-checkbox"></td>
        <td>1</td>
        <td><a class="cnx-class-link">VT-DRIFT-01</a></td>
        <td><div>B6</div><div class="cnx-sub-meta">15/12</div></td>
        <td>GV Drift</td><td>5/5</td>
        <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
        <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
        <td data-note-type="checker">SENSITIVE_QC_NOTE_MUST_NOT_LEAK</td>
        <td></td><td>Đủ</td><td></td>
      </tr>
    `;

    // 1. Renamed NX LMS (col 9) -> fail closed, 0 rows, 0 QC notes leaked
    const renamedLmsHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      thOverrides: { 9: "TRẠNG THÁI ĐỒNG BỘ KHÁC" },
      rowsHtml: sampleRow,
    });
    const renamedRes = parseTeachingCheckNhanXetHtmlDetailed(renamedLmsHtml, { nowMs });
    assert.equal(renamedRes.columnMappingVerified, false);
    assert.equal(renamedRes.layoutKind, "unverified");
    assert.equal(renamedRes.rows.length, 0);
    assert.ok(renamedRes.columnUnverifiedReason?.includes("NX LMS"));
    assert.equal(parseTeachingCheckNhanXetHtml(renamedLmsHtml, nowMs).length, 0);
    assert.equal(JSON.stringify(renamedRes.rows).includes("SENSITIVE_QC_NOTE"), false);

    // 1b. Renamed NX LMS + QC header mentioning "Ghi chú nhận xét LMS" MUST STILL fail closed (0 QC leak!)
    const qcCollisionHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      thOverrides: {
        9: "TRẠNG THÁI ĐỒNG BỘ KHÁC",
        10: "GHI CHÚ NHẬN XÉT LMS (QC)",
      },
      rowsHtml: sampleRow,
    });
    const qcColRes = parseTeachingCheckNhanXetHtmlDetailed(qcCollisionHtml, { nowMs });
    assert.equal(qcColRes.columnMappingVerified, false);
    assert.equal(qcColRes.rows.length, 0);

    // 2. Duplicate NX Zalo header -> fail closed
    const dupZaloHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      thOverrides: { 13: "NX ZALO" },
      rowsHtml: sampleRow,
    });
    const dupRes = parseTeachingCheckNhanXetHtmlDetailed(dupZaloHtml, { nowMs });
    assert.equal(dupRes.columnMappingVerified, false);
    assert.equal(dupRes.rows.length, 0);
    assert.ok(dupRes.columnUnverifiedReason?.includes("trùng"));

    // 3. Missing Deadline LMS -> fail closed
    const missingDlLmsHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      thOverrides: { 8: "GHI CHÚ PHỤ" },
      rowsHtml: sampleRow,
    });
    assert.equal(parseTeachingCheckNhanXetHtmlDetailed(missingDlLmsHtml, { nowMs }).columnMappingVerified, false);
    assert.equal(parseTeachingCheckNhanXetHtml(missingDlLmsHtml, nowMs).length, 0);

    // 4. End-to-end fetchAdminTeachingOverviewPages with renamed NX LMS -> unverified & 0 merged rows
    const overviewRenamed = await fetchAdminTeachingOverviewPages({
      nowMs,
      httpClient: {
        getHtmlPage: async (rel: string) => {
          if (rel === "/index.php") return "";
          if (rel === "/check_nhanxet.php") return renamedLmsHtml;
          if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsFiltered: 0, data: [] });
          return "";
        },
      } as any,
    });
    assert.equal(overviewRenamed.bcnbWeekVerification.currentWeekVerified, false);
    assert.equal(overviewRenamed.checkRowsByClass.size, 0);
    assert.ok(
      overviewRenamed.bcnbWeekVerification.unverifiedReasons.some((r) => r.includes("NX LMS"))
    );
    assert.ok(
      overviewRenamed.fetchWarnings.some((w) => w.includes("/check_nhanxet.php"))
    );
  }
  console.log("  -> PASS [BCNB-02]");

  // =========================================================================
  // [BCNB-03] W53/2026 -> W01/2027 ISO Week Rollover & Vietnam Clock Check
  // =========================================================================
  console.log("[BCNB-03] Testing W53/2026 -> W01/2027 ISO rollover & Asia/Ho_Chi_Minh clock...");
  {
    const w53_2026 = getIsoWeekDateRange(2026, 53);
    assert.ok(w53_2026);
    assert.equal(w53_2026.mondayIso, "2026-12-28");
    assert.equal(w53_2026.sundayIso, "2027-01-03");
    assert.equal(getIsoWeekDateRange(2025, 53), null, "2025 only has 52 ISO weeks");
    assert.deepEqual(getPreviousIsoWeek(1, 2027), { week: 53, year: 2026 });
    assert.deepEqual(getPreviousIsoWeek(1, 2026), { week: 52, year: 2025 });

    // Vietnam UTC+7 midnight boundary checks
    assert.deepEqual(
      getVietnamIsoWeek(Date.parse("2026-12-27T16:30:00Z")), // 2026-12-27 23:30 VN (Sun)
      { week: 52, year: 2026, dateIso: "2026-12-27" }
    );
    assert.deepEqual(
      getVietnamIsoWeek(Date.parse("2026-12-27T17:30:00Z")), // 2026-12-28 00:30 VN (Mon)
      { week: 53, year: 2026, dateIso: "2026-12-28" }
    );
    assert.deepEqual(
      getVietnamIsoWeek(Date.parse("2027-01-03T16:30:00Z")), // 2027-01-03 23:30 VN (Sun)
      { week: 53, year: 2026, dateIso: "2027-01-03" }
    );
    assert.deepEqual(
      getVietnamIsoWeek(Date.parse("2027-01-03T17:30:00Z")), // 2027-01-04 00:30 VN (Mon)
      { week: 1, year: 2027, dateIso: "2027-01-04" }
    );

    // Live scan simulation on W01/2027 (05/01/2027 VN) pulling prev week W53/2026 (28/12/2026 - 03/01/2027)
    const nowW01_2027 = Date.parse("2027-01-05T10:00:00+07:00");
    const w01_2027Html = buildV2Page({
      week: 1,
      year: 2027,
      dateRange: "04/01/2027 - 10/01/2027",
      rowsHtml: `
        <tr data-class-code="vt-roll-01" data-session-num="10" data-block="Coding">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
          <td><a class="cnx-class-link">VT-ROLL-01</a></td>
          <td><div>B10</div><div class="cnx-sub-meta">05/01</div></td>
          <td>GV Roll</td><td>5/5</td>
          <td>20:00 07/01/2027</td><td><input type="checkbox"></td>
          <td>20:00 07/01/2027</td><td><input type="checkbox"></td>
          <td></td><td></td><td>Chưa kiểm tra</td><td></td>
        </tr>
      `,
    });
    const w53_2026Html = buildV2Page({
      week: 53,
      year: 2026,
      dateRange: "28/12/2026 - 03/01/2027",
      resetLinkHtml: '<a href="check_nhanxet.php" class="btn-clean">Tuần này</a>',
      rowsHtml: `
        <tr data-class-code="vt-roll-01" data-session-num="9" data-block="Coding">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
          <td><a class="cnx-class-link">VT-ROLL-01</a></td>
          <td><div>B9</div><div class="cnx-sub-meta">02/01</div></td>
          <td>GV Roll</td><td>5/5</td>
          <td>20:00 04/01/2027</td><td><input type="checkbox" checked></td>
          <td>20:00 04/01/2027</td><td><input type="checkbox" checked></td>
          <td></td><td></td><td>Đã hoàn thành</td><td></td>
        </tr>
        <tr data-class-code="vt-roll-02" data-session-num="3" data-block="Robotics">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>2</td>
          <td><a class="cnx-class-link">VT-ROLL-02</a></td>
          <td><div>B3</div><div class="cnx-sub-meta">28/12</div></td>
          <td>GV Roll 2</td><td>4/4</td>
          <td>20:00 30/12/2026</td><td><input type="checkbox" checked></td>
          <td>20:00 30/12/2026</td><td><input type="checkbox" checked></td>
          <td></td><td></td><td>Đã hoàn thành</td><td></td>
        </tr>
      `,
    });

    const requested: string[] = [];
    const rollOverview = await fetchAdminTeachingOverviewPages({
      nowMs: nowW01_2027,
      httpClient: {
        getHtmlPage: async (rel: string) => {
          requested.push(rel);
          if (rel === "/index.php") return "";
          if (rel === "/check_nhanxet.php") return w01_2027Html;
          if (rel === "/check_nhanxet.php?week=53&year=2026") return w53_2026Html;
          if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsFiltered: 0, data: [] });
          return "";
        },
      } as any,
    });
    assert.equal(requested.includes("/check_nhanxet.php?week=53&year=2026"), true);
    assert.equal(rollOverview.bcnbWeekVerification.currentWeekVerified, true);
    assert.equal(rollOverview.bcnbWeekVerification.prevWeekVerified, true);
    assert.equal(rollOverview.bcnbWeekVerification.currentWeek, 1);
    assert.equal(rollOverview.bcnbWeekVerification.currentYear, 2027);
    assert.deepEqual(rollOverview.bcnbWeekVerification.verifiedWeeks, [
      { week: 1, year: 2027, role: "current" },
      { week: 53, year: 2026, role: "previous" },
    ]);
    const roll01 = rollOverview.checkRowsByClass.get("VT-ROLL-01") || [];
    assert.equal(roll01.length, 2);
    assert.equal(roll01.every((r) => r.bcnbWeekVerified === true), true);
    assert.equal(roll01.some((r) => r.sessionNumber === 10 && r.sessionDate === "05/01/2027"), true);
    assert.equal(roll01.some((r) => r.sessionNumber === 9 && r.sessionDate === "02/01/2027"), true);
    const roll02 = rollOverview.checkRowsByClass.get("VT-ROLL-02") || [];
    assert.equal(roll02[0].sessionDate, "28/12/2026");
  }
  console.log("  -> PASS [BCNB-03]");

  // =========================================================================
  // [BCNB-04] Anti-Decoy Visibility, Conflicts, Wrong Dates & Prev-Returning-Current
  // =========================================================================
  console.log("[BCNB-04] Testing hidden decoy headers, all-hidden fail-closed, conflicts & wrong dates...");
  {
    const nowW51 = Date.parse("2026-12-16T10:00:00+07:00");
    const minimalRow = `
      <tr data-class-code="vt-sec-01" data-session-num="4" data-block="Coding">
        <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
        <td><a class="cnx-class-link">VT-SEC-01</a></td>
        <td><div>B4</div><div class="cnx-sub-meta">15/12</div></td>
        <td>GV Sec</td><td>5/5</td>
        <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
        <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
        <td></td><td></td><td>Đủ</td><td></td>
      </tr>
    `;

    // 1. Valid visible topbar + multiple hidden decoys -> PASS + 0 Operator/Decoy PII
    const validWithDecoysHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      extraStyleHtml: `<style>.css-decoy-bar { display: none; } @media print { .cs-topbar { display: none; } }</style>`,
      extraHeaderHtml: `
        <!-- <header class="cs-topbar"><div class="cs-brand-sub">Tuần 39 (21/09/2026 - 27/09/2026) · CommentDecoy</div></header> -->
        <header style="display:none"><div class="cs-brand-sub">Tuần 40 (28/09/2026 - 04/10/2026) · HiddenDecoy1</div></header>
        <header style="visibility: hidden !important"><div class="cs-brand-sub">Tuần 41 (05/10/2026 - 11/10/2026) · HiddenDecoy2</div></header>
        <header hidden><div class="cs-brand-sub">Tuần 42 (12/10/2026 - 18/10/2026) · HiddenDecoy3</div></header>
        <header aria-hidden="true"><div class="cs-brand-sub">Tuần 43 (19/10/2026 - 25/10/2026) · HiddenDecoy4</div></header>
        <div style="display: none"><header class="cs-topbar"><div class="cs-brand-sub">Tuần 44 (26/10/2026 - 01/11/2026) · HiddenParentDecoy</div></header></div>
        <header class="cs-topbar css-decoy-bar"><div class="cs-brand-sub">Tuần 45 (02/11/2026 - 08/11/2026) · CssDecoy</div></header>
        <a href="check_nhanxet.php" style="display:none">Tuần này</a>
      `,
      rowsHtml: minimalRow,
    });
    const decoyProof = verifyTeachingCheckNhanXetPage(validWithDecoysHtml, {
      mode: "current",
      requestPath: "/check_nhanxet.php",
      nowMs: nowW51,
    });
    assert.equal(decoyProof.verified, true, `Expected verified=true, got reasons=${decoyProof.reasons.join("; ")}`);
    assert.equal(decoyProof.week, 51);
    assert.equal(decoyProof.year, 2026);
    assert.deepEqual(decoyProof.topbarWeekTexts, ["Tuần 51 (14/12/2026 - 20/12/2026)"]);
    const proofJson = JSON.stringify(decoyProof);
    assert.equal(proofJson.includes("SecretPII"), false);
    assert.equal(proofJson.includes("HiddenDecoy"), false);
    assert.equal(proofJson.includes("CommentDecoy"), false);

    // 2. All-hidden topbar variants -> MUST FAIL CLOSED
    const hiddenHeaderCases: Array<[string, string]> = [
      ["display_none", '<header class="cs-topbar" style="display:none"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>'],
      ["display_none_important", '<header class="cs-topbar" style="color:red; display: none !important"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>'],
      ["visibility_hidden", '<header class="cs-topbar" style="visibility:hidden"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>'],
      ["hidden_attr", '<header class="cs-topbar" hidden><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>'],
      ["aria_hidden", '<header class="cs-topbar" aria-hidden="true"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>'],
      ["d_none_class", '<header class="cs-topbar d-none"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>'],
      ["hidden_parent", '<div hidden><header class="cs-topbar"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header></div>'],
      ["hidden_child", '<header class="cs-topbar"><div class="cs-brand-sub" style="padding:4px"><span style="display:none">Tuần 51 (14/12/2026 - 20/12/2026)</span></div></header>'],
      ["hidden_child_with_visible_operator", '<header class="cs-topbar"><div class="cs-brand-sub"><span style="display:none">Tuần 51 (14/12/2026 - 20/12/2026)</span> · Operator</div></header>'],
      ["missing_header_and_notice", ""],
    ];
    for (const [label, hdr] of hiddenHeaderCases) {
      const html = buildV2Page({
        week: 51,
        year: 2026,
        dateRange: "14/12/2026 - 20/12/2026",
        headerHtml: hdr,
        rowsHtml: minimalRow,
      });
      const res = verifyTeachingCheckNhanXetPage(html, {
        mode: "current",
        requestPath: "/check_nhanxet.php",
        nowMs: nowW51,
      });
      assert.equal(res.verified, false, `Case ${label} MUST fail closed`);
      if (label !== "missing_header_and_notice") {
        const resExplicit = verifyTeachingCheckNhanXetPage(html, {
          mode: "explicit",
          expectedWeek: 51,
          expectedYear: 2026,
          requestPath: "/check_nhanxet.php?week=51&year=2026",
          nowMs: nowW51,
        });
        assert.equal(resExplicit.verified, false, `Explicit mode case ${label} MUST fail closed`);
      }
    }

    // 3. Conflicting two visible headers -> FAIL CLOSED
    const conflictTwoHeaders = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      headerHtml:
        '<header class="cs-topbar"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>' +
        '<header class="cs-topbar"><div class="cs-brand-sub">Tuần 50 (07/12/2026 - 13/12/2026)</div></header>',
      rowsHtml: minimalRow,
    });
    assert.equal(
      verifyTeachingCheckNhanXetPage(conflictTwoHeaders, { mode: "current", nowMs: nowW51 }).verified,
      false
    );

    // 4. Conflicting topbar vs #currentWeekNotice -> FAIL CLOSED
    const conflictNotice = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      noticeHtml: '<div id="currentWeekNotice">Đang xem Tuần 50 (07/12/2026 - 13/12/2026)</div>',
      rowsHtml: minimalRow,
    });
    assert.equal(
      verifyTeachingCheckNhanXetPage(conflictNotice, { mode: "current", nowMs: nowW51 }).verified,
      false
    );

    const conflictNoticeDate = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      noticeHtml: '<div id="currentWeekNotice">Đang xem Tuần 51 (07/12/2026 - 13/12/2026)</div>',
      rowsHtml: minimalRow,
    });
    assert.equal(
      verifyTeachingCheckNhanXetPage(conflictNoticeDate, { mode: "current", nowMs: nowW51 }).verified,
      false
    );

    // 5. Wrong Monday..Sunday date ranges & non-ASCII digits -> FAIL CLOSED
    for (const badRange of [
      "13/12/2026 - 20/12/2026", // Sunday..Sunday
      "14/12/2026 - 21/12/2026", // Mon..Mon
      "20/12/2026 - 14/12/2026", // swapped
      "14/12/2026 - 32/12/2026", // impossible day
    ]) {
      const badDateHtml = buildV2Page({
        week: 51,
        year: 2026,
        dateRange: badRange,
        rowsHtml: minimalRow,
      });
      assert.equal(
        verifyTeachingCheckNhanXetPage(badDateHtml, { mode: "current", nowMs: nowW51 }).verified,
        false,
        `Wrong date range ${badRange} must fail closed`
      );
    }

    const nonAsciiDigitsHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      headerHtml:
        '<header class="cs-topbar"><div class="cs-brand-sub">Tuần ٥١ (١٤/١٢/٢٠٢٦ - ٢٠/١٢/٢٠٢٦)</div></header>',
      rowsHtml: minimalRow,
    });
    assert.equal(
      verifyTeachingCheckNhanXetPage(nonAsciiDigitsHtml, { mode: "current", nowMs: nowW51 }).verified,
      false
    );

    // 6. Current week with ?week= query, visible "Tuần này" reset link, or VN clock mismatch -> FAIL CLOSED
    const validW51Html = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      rowsHtml: minimalRow,
    });
    assert.equal(
      verifyTeachingCheckNhanXetPage(validW51Html, {
        mode: "current",
        requestPath: "/check_nhanxet.php?week=51&year=2026",
        nowMs: nowW51,
      }).verified,
      false
    );
    const withVisibleResetLink = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      resetLinkHtml: '<a href="check_nhanxet.php" class="btn-clean">Tuần này</a>',
      rowsHtml: minimalRow,
    });
    assert.equal(
      verifyTeachingCheckNhanXetPage(withVisibleResetLink, {
        mode: "current",
        requestPath: "/check_nhanxet.php",
        nowMs: nowW51,
      }).verified,
      false
    );
    assert.equal(
      verifyTeachingCheckNhanXetPage(validW51Html, {
        mode: "current",
        requestPath: "/check_nhanxet.php",
        nowMs: Date.parse("2026-12-23T10:00:00+07:00"), // VN clock is W52/2026, page says W51/2026!
      }).verified,
      false
    );

    // 7. Previous week request (?week=50&year=2026) returning current week W51 HTML -> FAIL CLOSED & 0 prev rows merged!
    const prevReturnsCurrentOverview = await fetchAdminTeachingOverviewPages({
      nowMs: nowW51,
      httpClient: {
        getHtmlPage: async (rel: string) => {
          if (rel === "/index.php") return "";
          if (rel === "/check_nhanxet.php") return validW51Html;
          if (rel === "/check_nhanxet.php?week=50&year=2026") {
            // Server ignores ?week=50 and serves current week W51 with a poisoned row
            return buildV2Page({
              week: 51,
              year: 2026,
              dateRange: "14/12/2026 - 20/12/2026",
              rowsHtml: `
                <tr data-class-code="vt-poison-prev" data-session-num="9" data-block="Coding">
                  <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
                  <td><a class="cnx-class-link">VT-POISON-PREV</a></td>
                  <td><div>B9</div><div class="cnx-sub-meta">15/12</div></td>
                  <td>GV Poison</td><td>5/5</td>
                  <td>20:00 17/12/2026</td><td><input type="checkbox"></td>
                  <td>20:00 17/12/2026</td><td><input type="checkbox"></td>
                  <td></td><td></td><td>Chưa kiểm tra</td><td></td>
                </tr>
              `,
            });
          }
          if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsFiltered: 0, data: [] });
          return "";
        },
      } as any,
    });
    assert.equal(prevReturnsCurrentOverview.bcnbWeekVerification.currentWeekVerified, true);
    assert.equal(prevReturnsCurrentOverview.bcnbWeekVerification.prevWeekVerified, false);
    assert.equal(prevReturnsCurrentOverview.checkRowsByClass.has("VT-SEC-01"), true);
    assert.equal(
      prevReturnsCurrentOverview.checkRowsByClass.has("VT-POISON-PREV"),
      false,
      "Unverified prev-week page returning current week MUST merge 0 rows!"
    );
    assert.ok(
      prevReturnsCurrentOverview.bcnbWeekVerification.unverifiedReasons.some((r) =>
        r.includes("50/2026")
      )
    );

    // 8. Unverified current week (all-hidden header) -> 0 rows merged & 0 prev-week fetches!
    const unverifiedPaths: string[] = [];
    const unverifiedCurrentOverview = await fetchAdminTeachingOverviewPages({
      nowMs: nowW51,
      httpClient: {
        getHtmlPage: async (rel: string) => {
          unverifiedPaths.push(rel);
          if (rel === "/index.php") return "";
          if (rel === "/check_nhanxet.php") {
            return buildV2Page({
              week: 51,
              year: 2026,
              dateRange: "14/12/2026 - 20/12/2026",
              headerHtml:
                '<header class="cs-topbar" style="display:none"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>',
              rowsHtml: minimalRow,
            });
          }
          if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsFiltered: 0, data: [] });
          return "";
        },
      } as any,
    });
    assert.equal(unverifiedCurrentOverview.bcnbWeekVerification.currentWeekVerified, false);
    assert.equal(unverifiedCurrentOverview.bcnbWeekVerification.prevWeekVerified, false);
    assert.equal(unverifiedCurrentOverview.checkRowsByClass.size, 0);
    assert.equal(
      unverifiedPaths.filter((p) => p.includes("check_nhanxet.php")).length,
      1,
      "Must NOT fetch prev week when current week fails verification"
    );
  }
  console.log("  -> PASS [BCNB-04]");

  // =========================================================================
  // [BCNB-05] Independent Per-Channel 4-State Evaluation (Option B)
  // =========================================================================
  console.log("[BCNB-05] Testing independent per-channel 4-state compliance (Zalo vs LMS)...");
  {
    // Scan clock: 2026-12-16 14:00 +07:00
    const nowMs = Date.parse("2026-12-16T14:00:00+07:00");
    const overdue6hMs = nowMs - 6 * 3600_000; // 08:00 16/12/2026
    const future24hMs = nowMs + 24 * 3600_000; // 14:00 17/12/2026
    const overdue6hEpoch = Math.floor(overdue6hMs / 1000);
    const future24hEpoch = Math.floor(future24hMs / 1000);

    const perChannelHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      rowsHtml: `
        <!-- Case A (EXACT REPRO): both unchecked, Zalo overdue 6h, LMS 24h remaining, shared evalStatus="Zalo trễ" -->
        <tr data-class-code="vt-repro-a" data-session-num="6" data-block="Coding"
            data-zalo-late="1" data-lms-late="0">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
          <td><a class="cnx-class-link">VT-REPRO-A</a></td>
          <td><div>B6</div><div class="cnx-sub-meta">15/12</div></td>
          <td>GV Repro A</td><td>5/5</td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026</div><span class="countdown" data-deadline="${overdue6hEpoch}"></span></td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val">14:00 17/12/2026</div><span class="countdown" data-deadline="${future24hEpoch}"></span></td>
          <td><input type="checkbox" class="lms-checkbox"></td>
          <td></td><td></td><td>Zalo trễ</td><td></td>
        </tr>

        <!-- Case B (EXACT REPRO WITHOUT tr[data-*-late]): relies strictly on channel deadlines, shared evalStatus="Zalo trễ" -->
        <tr data-class-code="vt-repro-b" data-session-num="6" data-block="Coding">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>2</td>
          <td><a class="cnx-class-link">VT-REPRO-B</a></td>
          <td><div>B6</div><div class="cnx-sub-meta">15/12</div></td>
          <td>GV Repro B</td><td>5/5</td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026</div></td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val">14:00 17/12/2026</div></td>
          <td><input type="checkbox" class="lms-checkbox"></td>
          <td></td><td></td><td>Zalo trễ</td><td></td>
        </tr>

        <!-- Case C: Completed late (checked + past deadline + data-zalo-late="1") -> DONE! -->
        <tr data-class-code="vt-done-late" data-session-num="7" data-block="Robotics"
            data-zalo-late="1" data-lms-late="1">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>3</td>
          <td><a class="cnx-class-link">VT-DONE-LATE</a></td>
          <td><div>B7</div><div class="cnx-sub-meta">14/12</div></td>
          <td>GV Late Done</td><td>4/4</td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026</div><span class="countdown" data-deadline="${overdue6hEpoch}"></span><div class="cnx-approved-time">16/12 11:30</div></td>
          <td><input type="checkbox" class="zalo-checkbox" checked></td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026</div><span class="countdown" data-deadline="${overdue6hEpoch}"></span><div class="cnx-approved-time">16/12 12:00</div></td>
          <td><input type="checkbox" class="lms-checkbox" checked></td>
          <td></td><td></td><td>Hoàn thành muộn</td><td></td>
        </tr>

        <!-- Case D: Missing & Unparseable deadlines (no late flags) -> UNVERIFIED -->
        <tr data-class-code="vt-unver-miss" data-session-num="3" data-block="Coding"
            data-zalo-late="0" data-lms-late="0">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>4</td>
          <td><a class="cnx-class-link">VT-UNVER-MISS</a></td>
          <td><div>B3</div><div class="cnx-sub-meta">15/12</div></td>
          <td>GV Missing</td><td>6/6</td>
          <td>—</td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val">20:00 31/02/2026</div></td>
          <td><input type="checkbox" class="lms-checkbox"></td>
          <td></td><td></td><td>Zalo trễ</td><td></td>
        </tr>

        <!-- Case E: Contradictory deadlines (epoch past vs text future; two conflicting dates) -> UNVERIFIED -->
        <tr data-class-code="vt-unver-contra" data-session-num="4" data-block="Coding"
            data-zalo-late="0" data-lms-late="0">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>5</td>
          <td><a class="cnx-class-link">VT-UNVER-CONTRA</a></td>
          <td><div>B4</div><div class="cnx-sub-meta">15/12</div></td>
          <td>GV Contra</td><td>6/6</td>
          <td><div class="cnx-deadline-val">14:00 17/12/2026</div><span class="countdown" data-deadline="${overdue6hEpoch}"></span></td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026 / 14:00 17/12/2026</div></td>
          <td><input type="checkbox" class="lms-checkbox"></td>
          <td></td><td></td><td>Chưa kiểm tra</td><td></td>
        </tr>

        <!-- Case F: Reverse repro (Zalo 24h in future, LMS overdue 6h, shared evalStatus="LMS trễ") -->
        <tr data-class-code="vt-repro-rev" data-session-num="8" data-block="Robotics"
            data-zalo-late="0" data-lms-late="1">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>6</td>
          <td><a class="cnx-class-link">VT-REPRO-REV</a></td>
          <td><div>B8</div><div class="cnx-sub-meta">15/12</div></td>
          <td>GV Rev</td><td>4/4</td>
          <td><div class="cnx-deadline-val">14:00 17/12/2026</div><span class="countdown" data-deadline="${future24hEpoch}"></span></td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026</div><span class="countdown" data-deadline="${overdue6hEpoch}"></span></td>
          <td><input type="checkbox" class="lms-checkbox"></td>
          <td></td><td></td><td>LMS trễ</td><td></td>
        </tr>
      `,
    });

    const rows = parseTeachingCheckNhanXetHtml(perChannelHtml, nowMs);
    assert.equal(rows.length, 6);
    const byCode = new Map(rows.map((r) => [r.classCode, r]));

    // Case A & Case B: Zalo OVERDUE, LMS IN_WINDOW (NEVER infected by shared evalStatus="Zalo trễ"!)
    for (const code of ["VT-REPRO-A", "VT-REPRO-B"]) {
      const r = byCode.get(code)!;
      assert.equal(r.evalStatus, "Zalo trễ");
      assert.equal(r.zaloChannelState, "OVERDUE", `${code} Zalo must be OVERDUE`);
      assert.equal(r.zaloStatus, "Chưa hoàn thành (Quá hạn)");
      assert.equal(isTeachingCheckLateOrMissing(r.zaloStatus, r.zaloChannelState), true);
      assert.equal(isTeachingCheckLateOrMissing(r.zaloStatus), true);

      assert.equal(r.lmsChannelState, "IN_WINDOW", `${code} LMS must be IN_WINDOW`);
      assert.equal(r.lmsStatus, "Chưa hoàn thành");
      assert.equal(isTeachingCheckLateOrMissing(r.lmsStatus, r.lmsChannelState), false);
      assert.equal(
        isTeachingCheckLateOrMissing(r.lmsStatus),
        false,
        `${code} bare in-window "Chưa hoàn thành" MUST NOT be flagged overdue even on 1-arg call`
      );
    }

    // Case C: Completed late -> DONE (NOT overdue!)
    const rDoneLate = byCode.get("VT-DONE-LATE")!;
    assert.equal(rDoneLate.zaloChannelState, "DONE");
    assert.equal(rDoneLate.lmsChannelState, "DONE");
    assert.equal(rDoneLate.zaloStatus, "Đã hoàn thành");
    assert.equal(rDoneLate.lmsStatus, "Đã hoàn thành");
    assert.equal(isTeachingCheckLateOrMissing(rDoneLate.zaloStatus, rDoneLate.zaloChannelState), false);
    assert.equal(isTeachingCheckLateOrMissing(rDoneLate.lmsStatus, rDoneLate.lmsChannelState), false);
    assert.equal(isTeachingCheckLateOrMissing("Đã hoàn thành (Muộn)"), false);
    assert.equal(isTeachingCheckLateOrMissing("Hoàn thành muộn"), false);

    // Case D: Missing & unparseable deadlines -> UNVERIFIED (NOT overdue, even though evalStatus="Zalo trễ"!)
    const rUnverMiss = byCode.get("VT-UNVER-MISS")!;
    assert.equal(rUnverMiss.zaloChannelState, "UNVERIFIED");
    assert.equal(rUnverMiss.lmsChannelState, "UNVERIFIED");
    assert.equal(isTeachingCheckLateOrMissing(rUnverMiss.zaloStatus, rUnverMiss.zaloChannelState), false);
    assert.equal(isTeachingCheckLateOrMissing(rUnverMiss.lmsStatus, rUnverMiss.lmsChannelState), false);

    // Case E: Contradictory deadlines -> UNVERIFIED (NOT overdue!)
    const rUnverContra = byCode.get("VT-UNVER-CONTRA")!;
    assert.equal(rUnverContra.zaloChannelState, "UNVERIFIED");
    assert.equal(rUnverContra.lmsChannelState, "UNVERIFIED");
    assert.equal(isTeachingCheckLateOrMissing(rUnverContra.zaloStatus, rUnverContra.zaloChannelState), false);
    assert.equal(isTeachingCheckLateOrMissing(rUnverContra.lmsStatus, rUnverContra.lmsChannelState), false);

    // Case F: Reverse repro (Zalo IN_WINDOW, LMS OVERDUE)
    const rRev = byCode.get("VT-REPRO-REV")!;
    assert.equal(rRev.zaloChannelState, "IN_WINDOW");
    assert.equal(isTeachingCheckLateOrMissing(rRev.zaloStatus, rRev.zaloChannelState), false);
    assert.equal(rRev.lmsChannelState, "OVERDUE");
    assert.equal(isTeachingCheckLateOrMissing(rRev.lmsStatus, rRev.lmsChannelState), true);

    // Direct isTeachingCheckLateOrMissing 2-arg & 1-arg matrix checks
    assert.equal(isTeachingCheckLateOrMissing("Chưa hoàn thành", "IN_WINDOW"), false);
    assert.equal(isTeachingCheckLateOrMissing("Chưa hoàn thành (Còn hạn)", "IN_WINDOW"), false);
    assert.equal(isTeachingCheckLateOrMissing("Chưa hoàn thành (Quá hạn)", "OVERDUE"), true);
    assert.equal(isTeachingCheckLateOrMissing("Chưa xác minh", "UNVERIFIED"), false);
    assert.equal(isTeachingCheckLateOrMissing("Đã hoàn thành", "DONE"), false);
    assert.equal(isTeachingCheckLateOrMissing("Quá hạn"), true);
    assert.equal(isTeachingCheckLateOrMissing("Muộn"), true);
    assert.equal(isTeachingCheckLateOrMissing("Trễ"), true);
    assert.equal(isTeachingCheckLateOrMissing("Thiếu"), true);
    assert.equal(isTeachingCheckLateOrMissing("Đúng hạn"), false);
  }
  console.log("  -> PASS [BCNB-05]");

  // =========================================================================
  // [BCNB-06] Audit Regressions: P2-5 (colspan/rowspan/width), P2-6a, P2-6b, P3 polish
  // =========================================================================
  console.log("[BCNB-06] Testing P2-5 colspan/rowspan/width, P2-6a legacy hidden topbar, P2-6b notice năm/đến/to & P3 polish...");
  {
    const nowW51 = Date.parse("2026-12-16T14:00:00+07:00");
    const dlPastEpoch = Math.floor(Date.parse("2026-12-16T08:00:00+07:00") / 1000);
    const dlFutureEpoch = Math.floor(Date.parse("2026-12-17T20:00:00+07:00") / 1000);

    // P2-5a: Exact repro — <th colspan="2">DEADLINE ZALO</th> + extra countdown td while both boxes checked (truth: DONE) -> MUST fail closed!
    const colspanDeadlineHtml = `<!doctype html><html><body>
      <header class="cs-topbar"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>
      <input id="week-input" value="51"><input id="year-input" value="2026">
      <script>const selectedWeek = 51; const selectedYear = 2026;</script>
      <table>
        <thead><tr>
          <th><input type="checkbox" id="selectAllClasses"></th>
          <th>#</th>
          <th>MÃ LỚP / KHỐI</th>
          <th>BUỔI</th>
          <th>GIẢNG VIÊN &amp; TRỢ GIẢNG</th>
          <th>ĐD LMS</th>
          <th colspan="2">DEADLINE ZALO</th>
          <th>NX ZALO</th>
          <th>DEADLINE LMS</th>
          <th>NX LMS</th>
          <th>MÔ TẢ VẤN ĐỀ (QC)</th>
          <th>GHI CHÚ GIẢNG VIÊN</th>
          <th>TÌNH TRẠNG</th>
          <th>THAO TÁC</th>
        </tr></thead>
        <tbody>
          <tr data-class-code="vt-colspan-01" data-session-num="5" data-block="Coding">
            <td><input type="checkbox" class="email-class-checkbox"></td>
            <td>1</td>
            <td><a class="cnx-class-link">VT-COLSPAN-01</a></td>
            <td><div>B5</div><div class="cnx-sub-meta">15/12</div></td>
            <td>GV A</td><td>5/5</td>
            <td>20:00 17/12/2026</td><td>Quá hạn 6 giờ</td>
            <td><input type="checkbox" checked></td>
            <td>20:00 17/12/2026</td>
            <td><input type="checkbox" checked></td>
            <td></td><td></td><td>Đủ</td><td></td>
          </tr>
        </tbody>
      </table>
    </body></html>`;
    const p25a = parseTeachingCheckNhanXetHtmlDetailed(colspanDeadlineHtml, { nowMs: nowW51 });
    assert.equal(p25a.columnMappingVerified, false, "P2-5a: <th colspan=2>DEADLINE ZALO must fail closed");
    assert.equal(p25a.rows.length, 0);

    // P2-5b: col 0 <th colspan="2"> with 14-td row -> MUST fail closed!
    const colspanCol0Html = `<!doctype html><html><body>
      <table>
        <thead><tr>
          <th colspan="2"><input type="checkbox" id="selectAllClasses"></th>
          <th>MÃ LỚP / KHỐI</th><th>BUỔI</th><th>GIẢNG VIÊN &amp; TRỢ GIẢNG</th><th>ĐD LMS</th>
          <th>DEADLINE ZALO</th><th>NX ZALO</th><th>DEADLINE LMS</th><th>NX LMS</th>
          <th>MÔ TẢ VẤN ĐỀ (QC)</th><th>GHI CHÚ GIẢNG VIÊN</th><th>TÌNH TRẠNG</th><th>THAO TÁC</th>
        </tr></thead>
        <tbody>
          <tr data-class-code="vt-col0-span" data-session-num="5" data-block="Coding">
            <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
            <td><a class="cnx-class-link">VT-COL0-SPAN</a></td><td><div>B5</div><div class="cnx-sub-meta">15/12</div></td>
            <td>GV A</td><td>5/5</td><td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
            <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td><td></td><td></td><td>Đủ</td><td></td>
          </tr>
        </tbody>
      </table>
    </body></html>`;
    const p25b = parseTeachingCheckNhanXetHtmlDetailed(colspanCol0Html, { nowMs: nowW51 });
    assert.equal(p25b.columnMappingVerified, false, "P2-5b: col0 colspan=2 must fail closed");
    assert.equal(p25b.rows.length, 0);

    // P2-5c: 15 <th> headers vs 14 <td> row cells -> MUST fail closed!
    const widthMismatchHtml = `<!doctype html><html><body>
      <table>
        <thead><tr>
          <th><input type="checkbox" id="selectAllClasses"></th><th>#</th><th>Cột thừa</th>
          <th>MÃ LỚP / KHỐI</th><th>BUỔI</th><th>GIẢNG VIÊN &amp; TRỢ GIẢNG</th><th>ĐD LMS</th>
          <th>DEADLINE ZALO</th><th>NX ZALO</th><th>DEADLINE LMS</th><th>NX LMS</th>
          <th>MÔ TẢ VẤN ĐỀ (QC)</th><th>GHI CHÚ GIẢNG VIÊN</th><th>TÌNH TRẠNG</th><th>THAO TÁC</th>
        </tr></thead>
        <tbody>
          <tr data-class-code="vt-width-15v14" data-session-num="5" data-block="Coding">
            <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
            <td><a class="cnx-class-link">VT-WIDTH-15V14</a></td><td><div>B5</div><div class="cnx-sub-meta">15/12</div></td>
            <td>GV A</td><td>5/5</td><td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
            <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td><td></td><td></td><td>Đủ</td><td></td>
          </tr>
        </tbody>
      </table>
    </body></html>`;
    const p25c = parseTeachingCheckNhanXetHtmlDetailed(widthMismatchHtml, { nowMs: nowW51 });
    assert.equal(p25c.columnMappingVerified, false, "P2-5c: 15 <th> vs 14 <td> must fail closed");
    assert.equal(p25c.rows.length, 0);

    // P2-5d: Valid 2-row <thead> using rowspan="2" + colspan="2" group header + aligned 14-td row -> PASS,
    //        and single-cell empty-state banner <td colspan="14">Không có dữ liệu</td> -> safely skipped (0 rows, verified=true)!
    const validGroupedTheadHtml = `<!doctype html><html><body>
      <input id="week-input" value="51"><input id="year-input" value="2026">
      <table>
        <thead>
          <tr>
            <th rowspan="2"><input type="checkbox" id="selectAllClasses"></th>
            <th rowspan="2">#</th>
            <th rowspan="2">MÃ LỚP / KHỐI</th>
            <th rowspan="2">BUỔI</th>
            <th rowspan="2">GIẢNG VIÊN &amp; TRỢ GIẢNG</th>
            <th rowspan="2">ĐD LMS</th>
            <th colspan="2">ZALO</th>
            <th colspan="2">LMS</th>
            <th rowspan="2">MÔ TẢ VẤN ĐỀ (QC)</th>
            <th rowspan="2">GHI CHÚ GIẢNG VIÊN</th>
            <th rowspan="2">TÌNH TRẠNG</th>
            <th rowspan="2">THAO TÁC</th>
          </tr>
          <tr>
            <th>DEADLINE ZALO</th>
            <th>NX ZALO</th>
            <th>DEADLINE LMS</th>
            <th>NX LMS</th>
          </tr>
        </thead>
        <tbody>
          <tr data-class-code="vt-grp-ok" data-session-num="6" data-block="Coding">
            <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
            <td><a class="cnx-class-link">VT-GRP-OK</a></td><td><div>B6</div><div class="cnx-sub-meta">15/12</div></td>
            <td>GV Group</td><td>5/5</td>
            <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
            <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
            <td></td><td></td><td>Đủ</td><td></td>
          </tr>
        </tbody>
      </table>
    </body></html>`;
    const p25d = parseTeachingCheckNhanXetHtmlDetailed(validGroupedTheadHtml, { nowMs: nowW51 });
    assert.equal(p25d.columnMappingVerified, true, "Valid 2-row rowspan+colspan thead must parse cleanly");
    assert.equal(p25d.rows.length, 1);
    assert.equal(p25d.rows[0].classCode, "VT-GRP-OK");
    assert.equal(p25d.rows[0].zaloChannelState, "DONE");
    assert.equal(p25d.rows[0].lmsChannelState, "DONE");

    const emptyBannerHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      rowsHtml: '<tr><td colspan="14" class="text-center">Không có lớp nào trong tuần này</td></tr>',
    });
    const emptyBannerRes = parseTeachingCheckNhanXetHtmlDetailed(emptyBannerHtml, { nowMs: nowW51 });
    assert.equal(emptyBannerRes.columnMappingVerified, true);
    assert.equal(emptyBannerRes.rows.length, 0);

    // P2-6a: Legacy currentWeek/currentYear script vars + hidden topbar -> MUST fail closed!
    const legacyHiddenTopbarHtml = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      headerHtml:
        '<header class="cs-topbar" style="display:none"><div class="cs-brand-sub">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>',
      scriptHtml: "<script>const currentWeek = 51; const currentYear = 2026;</script>",
      rowsHtml: `
        <tr data-class-code="vt-leg-hid" data-session-num="4" data-block="Coding">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
          <td><a class="cnx-class-link">VT-LEG-HID</a></td><td><div>B4</div><div class="cnx-sub-meta">15/12</div></td>
          <td>GV Hid</td><td>5/5</td>
          <td>08:00 16/12/2026</td><td><input type="checkbox"></td>
          <td>20:00 17/12/2026</td><td><input type="checkbox" checked></td>
          <td>QC</td><td></td><td>Trễ</td><td></td>
        </tr>
      `,
    });
    const p26aProof = verifyTeachingCheckNhanXetPage(legacyHiddenTopbarHtml, {
      mode: "current",
      requestPath: "/check_nhanxet.php",
      nowMs: nowW51,
    });
    assert.equal(p26aProof.verified, false, "P2-6a: Legacy currentWeek + hidden topbar MUST fail closed");
    const p26aOverview = await fetchAdminTeachingOverviewPages({
      nowMs: nowW51,
      httpClient: {
        getHtmlPage: async (rel: string) => {
          if (rel === "/check_nhanxet.php") return legacyHiddenTopbarHtml;
          if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsFiltered: 0, data: [] });
          return "";
        },
      } as any,
    });
    assert.equal(p26aOverview.bcnbWeekVerification.currentWeekVerified, false);
    assert.equal(p26aOverview.checkRowsByClass.size, 0);

    // P2-6b: #currentWeekNotice strict năm YYYY & đến / to date ranges on cross-year W01/2026 (29/12/2025..04/01/2026)
    const nowW01_2026 = Date.parse("2026-01-02T10:00:00+07:00");
    for (const [label, notice] of [
      ["nam_2025_with_den_range", "Tuần 1 năm 2025 (30/12/2024 đến 05/01/2025)"],
      ["nam_2025_only", "Tuần 1 năm 2025"],
      ["to_range_wrong_week", "Tuần 1 (30/12/2024 to 05/01/2025)"],
      ["standalone_date_outside_iso_week", "Đang xem Tuần 1 năm 2026 ngày 05/01/2026"],
      ["slash_wrong_year", "Đang xem Tuần 1/2025"],
    ] as const) {
      const badNoticeHtml = buildV2Page({
        week: 1,
        year: 2026,
        dateRange: "29/12/2025 - 04/01/2026",
        noticeHtml: `<div id="currentWeekNotice">${notice}</div>`,
        rowsHtml: "",
      });
      const r = verifyTeachingCheckNhanXetPage(badNoticeHtml, {
        mode: "current",
        requestPath: "/check_nhanxet.php",
        nowMs: nowW01_2026,
      });
      assert.equal(r.verified, false, `P2-6b case "${label}" MUST fail closed`);
    }
    // Valid "đến" and "to" ranges matching W01/2026 MUST pass
    for (const goodNotice of [
      "Đang xem Tuần 1 năm 2026 (29/12/2025 đến 04/01/2026)",
      "Đang xem Tuần 1 (29/12/2025 to 04/01/2026)",
    ]) {
      const goodNoticeHtml = buildV2Page({
        week: 1,
        year: 2026,
        dateRange: "29/12/2025 - 04/01/2026",
        noticeHtml: `<div id="currentWeekNotice">${goodNotice}</div>`,
        rowsHtml: "",
      });
      const r = verifyTeachingCheckNhanXetPage(goodNoticeHtml, {
        mode: "current",
        requestPath: "/check_nhanxet.php",
        nowMs: nowW01_2026,
      });
      assert.equal(r.verified, true, `Valid notice "${goodNotice}" must verify cleanly`);
    }

    // P3 polish: first-attribute-wins + checked="false" -> UNVERIFIED + commented/template <script> ignored
    const p3Html = buildV2Page({
      week: 51,
      year: 2026,
      dateRange: "14/12/2026 - 20/12/2026",
      // Duplicate class attr on .cs-brand-sub: first attr is "cs-brand-sub" (visible in browser), second is ignored!
      headerHtml:
        '<header class="cs-topbar"><div class="cs-brand-sub" class="d-none">Tuần 51 (14/12/2026 - 20/12/2026)</div></header>',
      scriptHtml: `
        <!-- <script>const selectedWeek = 40; const selectedYear = 2026;</script> -->
        <script type="text/template">const selectedWeek = 39; const selectedYear = 2026;</script>
        <script>const selectedWeek = 51; const selectedYear = 2026;</script>
      `,
      rowsHtml: `
        <!-- Duplicate data-zalo-late="0" then "1": first wins ("0") so future Zalo stays IN_WINDOW! -->
        <!-- LMS checkbox has ambiguous checked="false" with past deadline -> UNVERIFIED (NOT OVERDUE)! -->
        <tr data-class-code="vt-p3-01" data-session-num="4" data-block="Coding"
            data-zalo-late="0" data-zalo-late="1" data-lms-late="0">
          <td><input type="checkbox" class="email-class-checkbox"></td><td>1</td>
          <td><a class="cnx-class-link">VT-P3-01</a></td><td><div>B4</div><div class="cnx-sub-meta">15/12</div></td>
          <td>GV P3</td><td>5/5</td>
          <td><div class="cnx-deadline-val">20:00 17/12/2026</div><span class="countdown" data-deadline="${dlFutureEpoch}"></span></td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val">08:00 16/12/2026</div><span class="countdown" data-deadline="${dlPastEpoch}"></span></td>
          <td><input type="checkbox" class="lms-checkbox" checked="false"></td>
          <td></td><td></td><td>Chưa kiểm tra</td><td></td>
        </tr>
      `,
    });
    const p3Proof = verifyTeachingCheckNhanXetPage(p3Html, {
      mode: "current",
      requestPath: "/check_nhanxet.php",
      nowMs: nowW51,
    });
    assert.equal(p3Proof.verified, true, "P3: first class attr wins & commented/template scripts ignored");
    const p3Rows = parseTeachingCheckNhanXetHtml(p3Html, nowW51);
    assert.equal(p3Rows.length, 1);
    assert.equal(p3Rows[0].zaloLateFlag, false, "P3: first data-zalo-late='0' must win over duplicate '1'");
    assert.equal(p3Rows[0].zaloChannelState, "IN_WINDOW");
    assert.equal(p3Rows[0].lmsChannelState, "UNVERIFIED", "P3: ambiguous checked='false' must be UNVERIFIED, not OVERDUE");
    assert.equal(isTeachingCheckLateOrMissing(p3Rows[0].lmsStatus, p3Rows[0].lmsChannelState), false);
  }
  console.log("  -> PASS [BCNB-06]");
}

main()
  .then(() => {
    console.log("\n✅ ALL BCNB V2 14-COL & PER-CHANNEL COMPLIANCE TESTS PASSED (6/6)");
  })
  .catch((err) => {
    console.error("❌ TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  });
