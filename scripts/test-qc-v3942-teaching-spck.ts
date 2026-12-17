import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  cleanTeacherPlaceholder,
  parseTeachingWeeklyScheduleHtml,
} from "../src/lib/admin-center/admin-teaching-scraper";
import {
  computeSpckQcSoftWarnings,
  extractVisibleSpckCommentPlainText,
  getRowReadinessSummary,
  isValidYoutubeVideoUrl,
} from "../src/lib/spck/spck-ui-helpers";
import type { ScannedFolderUIItem } from "../src/components/final-project/types";

function makeBaseRow(
  overrides: Partial<ScannedFolderUIItem> = {}
): ScannedFolderUIItem {
  return {
    folderName: "HS1",
    folderPath: "",
    assignedStudentId: "S1",
    matchScore: 1,
    requiresManualConfirmation: false,
    isConfirmedByTeacher: true,
    warningReasons: [],
    projectTitle: "Dự án mẫu",
    thumbnailPath: "default-spck-thumbnail.png",
    screenshots: [],
    attachments: [],
    youtubeUrlsText: "",
    relatedLinksText: "",
    quickTags: [],
    teacherNote: "",
    includePresentation: false,
    teacherComment: ".",
    contentHash: "",
    status: "DRAFT",
    ...overrides,
  };
}

function runQ18TeachingWeeklyScheduleTests(): void {
  console.log("[Q18-01] D+ 1.2 card with --- TA placeholder and Giờ học seconds...");
  const dPlusPlaceholderHtml = `
    <div class="regular-class" data-block="Coding" data-instructor="quangda" data-session-number="5">
      <div class="class-code">VT-C4K-JSA15</div>
      <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">---</span></div>
      <div class="detail-row"><span>Giờ học:</span><span>08:00:00 – 10:00:00</span></div>
    </div>
  `;
  const parsedPlaceholder = parseTeachingWeeklyScheduleHtml(dPlusPlaceholderHtml);
  assert.equal(parsedPlaceholder.length, 1);
  assert.equal(parsedPlaceholder[0].classCode, "VT-C4K-JSA15");
  assert.equal(parsedPlaceholder[0].assistantTeacher, "");
  assert.equal(parsedPlaceholder[0].timeSlot, "08:00 - 10:00");
  assert.equal(parsedPlaceholder[0].sessionNumber, 5);
  assert.equal(parsedPlaceholder[0].instructor, "quangda");
  console.log("  -> PASS [Q18-01]");

  console.log("[Q18-02] D+ 1.2 card with real TA (Ngọc An) & HTML entities...");
  const dPlusRealTaHtml = `
    <div class="regular-class" data-block="Coding" data-instructor="gv_main" data-session-number="7">
      <div class="class-header"><span>VT-C4K-JSB08</span></div>
      <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">Ngọc An</span></div>
      <div class="detail-row"><span>Giờ học:</span><span>14:00:00 – 16:00:00</span></div>
    </div>
    <div class="regular-class" data-block="Robotics" data-session-number="4">
      <div class="class-header"><span>VT-C4K-SEMIA06</span></div>
      <div class="detail-item"><span class="detail-label">GV chính:</span><span class="detail-value">Thầy Minh</span></div>
      <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">L&#234; V&#259;n C &amp; D</span></div>
      <div class="detail-row"><span>Giờ học:</span><span>09:30:00 &ndash; 11:30:00</span></div>
    </div>
    <div class="regular-class" data-block="Coding" data-instructor="gv_em" data-session-number="9">
      <div class="class-header"><span>VT-C4K-PTA02</span></div>
      <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">&mdash;</span></div>
      <div class="detail-row"><span>Giờ học:</span><span>18:00:00 - 20:00:00</span></div>
    </div>
  `;
  const parsedRealTa = parseTeachingWeeklyScheduleHtml(dPlusRealTaHtml);
  assert.equal(parsedRealTa.length, 3);
  assert.equal(parsedRealTa[0].assistantTeacher, "Ngọc An");
  assert.equal(parsedRealTa[0].timeSlot, "14:00 - 16:00");
  assert.equal(parsedRealTa[1].instructor, "Thầy Minh");
  assert.equal(parsedRealTa[1].assistantTeacher, "Lê Văn C & D");
  assert.equal(parsedRealTa[1].timeSlot, "09:30 - 11:30");
  assert.equal(parsedRealTa[2].assistantTeacher, "");
  assert.equal(parsedRealTa[2].timeSlot, "18:00 - 20:00");
  console.log("  -> PASS [Q18-02]");

  console.log("[Q18-03] Legacy <div> cards, unlabeled <span> pairs, nested spans, & empty value...");
  const mixedLayoutsHtml = `
    <div class="regular-class" data-block="Robotics" data-instructor="gv_one" data-session-number="7">
      <div class="class-code"><b>VT-ROB-LEG01</b></div>
      <div class="class-details">
        <div>GV chính: GV Một</div>
        <div>Trợ giảng: TA Một</div>
        <div>Sĩ số: 7</div>
        <div>🕒 08:00:00 - 10:00:00</div>
      </div>
    </div>
    <div class="regular-class" data-block="Coding" data-instructor="gv_two" data-session-number="3">
      <div class="class-code">VT-C4K-PAIR02</div>
      <div class="detail-row"><span>Trợ giảng</span><span><span>Trần</span> <span>Bình</span></span></div>
      <div class="detail-row"><span>Giờ học:</span><span>10:00:00 – 12:00:00</span></div>
    </div>
    <div class="regular-class" data-block="Coding" data-instructor="gv_three" data-session-number="6">
      <div class="class-code">VT-C4K-EMPTY03</div>
      <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value"></span></div>
      <div class="detail-row"><span>Giờ học:</span><span>16:00:00 – 18:00:00</span></div>
    </div>
  `;
  const parsedMixed = parseTeachingWeeklyScheduleHtml(mixedLayoutsHtml);
  assert.equal(parsedMixed.length, 3);
  assert.equal(parsedMixed[0].assistantTeacher, "TA Một");
  assert.equal(parsedMixed[0].timeSlot, "08:00 - 10:00");
  assert.equal(parsedMixed[1].assistantTeacher, "Trần Bình");
  assert.equal(parsedMixed[1].timeSlot, "10:00 - 12:00");
  assert.equal(parsedMixed[2].assistantTeacher, "");
  assert.equal(parsedMixed[2].timeSlot, "16:00 - 18:00");
  console.log("  -> PASS [Q18-03]");

  console.log("[Q18-04] Plain-text fallback regex stops strictly before Giờ học / Sĩ số / GV / 🕒...");
  const plainFallbackHtml = `
    <div class="regular-class" data-class-code="VT-C4K-PLAIN01" data-instructor="gv1" data-session-number="2">
      VT-C4K-PLAIN01 Trợ giảng: Ngọc An Giờ học: 08:00:00 – 10:00:00
    </div>
    <div class="regular-class" data-class-code="VT-C4K-PLAIN02" data-instructor="gv2" data-session-number="2">
      VT-C4K-PLAIN02 Trợ giảng: --- Giờ học: 10:00:00 – 12:00:00
    </div>
    <div class="regular-class" data-class-code="VT-C4K-PLAIN03" data-instructor="gv3" data-session-number="2">
      VT-C4K-PLAIN03 Trợ giảng: Giờ học: 14:00:00 – 16:00:00
    </div>
    <div class="regular-class" data-class-code="VT-C4K-PLAIN04" data-instructor="gv4" data-session-number="2">
      VT-C4K-PLAIN04 TA: Minh Thư Sĩ số: 12 🕒 18:00:00 - 20:00:00
    </div>
  `;
  const parsedPlain = parseTeachingWeeklyScheduleHtml(plainFallbackHtml);
  assert.equal(parsedPlain.length, 4);
  assert.equal(parsedPlain[0].assistantTeacher, "Ngọc An");
  assert.equal(parsedPlain[0].timeSlot, "08:00 - 10:00");
  assert.equal(parsedPlain[1].assistantTeacher, "");
  assert.equal(parsedPlain[1].timeSlot, "10:00 - 12:00");
  assert.equal(parsedPlain[2].assistantTeacher, "");
  assert.equal(parsedPlain[2].timeSlot, "14:00 - 16:00");
  assert.equal(parsedPlain[3].assistantTeacher, "Minh Thư");
  assert.equal(parsedPlain[3].timeSlot, "18:00 - 20:00");
  console.log("  -> PASS [Q18-04]");

  console.log("[Q18-05] Strict single-card boundary isolation (adjacent cards & sibling non-regular cards never bleed)...");
  const adjacentNoBleedHtml = `
    <div class="day-column">
      <div class="regular-class" data-class-code="VT-C4K-CARD1" data-instructor="gv1" data-session-number="3">
        <div class="class-code">VT-C4K-CARD1</div>
        <div class="detail-item"><span class="detail-label">Phòng:</span><span class="detail-value">P201</span></div>
      </div>
      <div class="makeup-class">
        <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">TA Học Bù Ngoại Lai</span></div>
        <div class="detail-row"><span>Giờ học:</span><span>19:00:00 – 21:00:00</span></div>
      </div>
      <div class="regular-class" data-class-code="VT-C4K-CARD2" data-instructor="gv2" data-session-number="8">
        <div class="class-code">VT-C4K-CARD2</div>
        <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">Ngọc An</span></div>
        <div class="detail-row"><span>Giờ học:</span><span>14:00:00 – 16:00:00</span></div>
      </div>
      <div class="regular-class" data-class-code="VT-C4K-UNCLOSED" data-instructor="gv3" data-session-number="9">
        <div class="class-code">VT-C4K-UNCLOSED</div>
        <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">---</span></div>
      <div class="regular-class" data-class-code="VT-C4K-CARD4" data-instructor="gv4" data-session-number="10">
        <div class="class-code">VT-C4K-CARD4</div>
        <div class="detail-item"><span class="detail-label">Trợ giảng:</span><span class="detail-value">Thu Hà</span></div>
        <div class="detail-row"><span>Giờ học:</span><span>08:00:00 – 10:00:00</span></div>
      </div>
    </div>
    <script>
      const tpl = '<div class="regular-class" data-class-code="VT-C4K-SCRIPT99"><div>Trợ giảng: Ghost</div></div>';
    </script>
    <!-- <div class="regular-class" data-class-code="VT-C4K-COMMENT99"><div>Trợ giảng: Comment</div></div> -->
  `;
  const parsedAdjacent = parseTeachingWeeklyScheduleHtml(adjacentNoBleedHtml);
  assert.equal(parsedAdjacent.length, 4, "Script/comment cards must be ignored");
  assert.equal(parsedAdjacent[0].classCode, "VT-C4K-CARD1");
  assert.equal(parsedAdjacent[0].assistantTeacher, "", "Card 1 must NOT bleed TA from sibling makeup-class or Card 2");
  assert.equal(parsedAdjacent[0].timeSlot, "", "Card 1 must NOT bleed timeSlot from sibling makeup-class or Card 2");
  assert.equal(parsedAdjacent[1].classCode, "VT-C4K-CARD2");
  assert.equal(parsedAdjacent[1].assistantTeacher, "Ngọc An");
  assert.equal(parsedAdjacent[1].timeSlot, "14:00 - 16:00");
  assert.equal(parsedAdjacent[2].classCode, "VT-C4K-UNCLOSED");
  assert.equal(parsedAdjacent[2].assistantTeacher, "", "Malformed unclosed card must NOT bleed TA from Card 4");
  assert.equal(parsedAdjacent[2].timeSlot, "", "Malformed unclosed card must NOT bleed timeSlot from Card 4");
  assert.equal(parsedAdjacent[3].classCode, "VT-C4K-CARD4");
  assert.equal(parsedAdjacent[3].assistantTeacher, "Thu Hà");
  assert.equal(parsedAdjacent[3].timeSlot, "08:00 - 10:00");
  console.log("  -> PASS [Q18-05]");

  console.log("[Q18-06] cleanTeacherPlaceholder coverage...");
  for (const ph of [
    "",
    "   ",
    "-",
    "--",
    "---",
    " - - - ",
    "—",
    "–",
    "N/A",
    "n/a",
    "n.a.",
    "None",
    "null",
    "Chưa có",
    "Không có",
    "Không",
    "Chưa phân công",
  ]) {
    assert.equal(
      cleanTeacherPlaceholder(ph),
      "",
      `Placeholder "${ph}" must normalize to empty string`
    );
  }
  assert.equal(cleanTeacherPlaceholder("  Ngọc   An  "), "Ngọc An");
  assert.equal(cleanTeacherPlaceholder("Lê Văn C & D"), "Lê Văn C & D");
  console.log("  -> PASS [Q18-06]");
}

function runT16ToT20AndQ17SpckTests(): void {
  const coding = "VT-C4K-JSA15";

  console.log("[T16-T20] Verifying getRowReadinessSummary exact v3.9.41 control invariants...");
  const t16Row = makeBaseRow({ teacherComment: "." });
  const t17Row = makeBaseRow({
    teacherComment: ".",
    youtubeUrlsText: "chưa có video",
  });
  const t18Row = makeBaseRow({ teacherComment: "" });
  const t19Row = makeBaseRow({
    teacherComment: "Con hoàn thành mô hình và chạy thử.",
  });
  const t20Row = makeBaseRow({ teacherComment: "<p>&nbsp;</p>" });

  const r16 = getRowReadinessSummary(t16Row, new Set(), coding);
  assert.deepEqual(
    { ready: r16.ready, missingReasons: r16.missingReasons, hasYoutubeLink: r16.hasYoutubeLink },
    { ready: true, missingReasons: [], hasYoutubeLink: false },
    "T16 readiness must remain 100% identical to v3.9.41"
  );

  const r17 = getRowReadinessSummary(t17Row, new Set(), coding);
  assert.deepEqual(
    { ready: r17.ready, missingReasons: r17.missingReasons, hasYoutubeLink: r17.hasYoutubeLink },
    { ready: true, missingReasons: [], hasYoutubeLink: true },
    "T17 readiness must remain 100% identical to v3.9.41"
  );

  const r18 = getRowReadinessSummary(t18Row, new Set(), coding);
  assert.deepEqual(
    { ready: r18.ready, missingReasons: r18.missingReasons, hasYoutubeLink: r18.hasYoutubeLink },
    { ready: false, missingReasons: ["Thiếu nhận xét giáo viên"], hasYoutubeLink: false },
    "T18 readiness must remain 100% identical to v3.9.41"
  );

  const r19 = getRowReadinessSummary(t19Row, new Set(), "LEGO");
  assert.deepEqual(
    { ready: r19.ready, missingReasons: r19.missingReasons, hasYoutubeLink: r19.hasYoutubeLink },
    { ready: false, missingReasons: ["Cần ít nhất 1 ảnh mô hình/học viên"], hasYoutubeLink: false },
    "T19 readiness must remain 100% identical to v3.9.41"
  );

  const r20 = getRowReadinessSummary(t20Row, new Set(), coding);
  assert.deepEqual(
    { ready: r20.ready, missingReasons: r20.missingReasons, hasYoutubeLink: r20.hasYoutubeLink },
    { ready: true, missingReasons: [], hasYoutubeLink: false },
    "T20 readiness must remain 100% identical to v3.9.41"
  );
  console.log("  -> PASS [T16-T20 control invariants]");

  console.log("[T16-T20 soft QC] Verifying soft warnings on T16-T20 without blocking...");
  const w16 = computeSpckQcSoftWarnings(t16Row, {
    selectedSessionNumber: 12,
    classId: coding,
  }).warnings;
  assert.ok(
    w16.some((w) => w.kind === "COMMENT_PLACEHOLDER"),
    "T16 '.' must emit COMMENT_PLACEHOLDER"
  );
  assert.ok(
    w16.some((w) => w.kind === "RESOURCE_UNSCANNED"),
    "T16 unscanned Coding row must emit RESOURCE_UNSCANNED"
  );

  const w17 = computeSpckQcSoftWarnings(t17Row, {
    selectedSessionNumber: 12,
    classId: coding,
  }).warnings;
  assert.ok(
    w17.some((w) => w.kind === "COMMENT_PLACEHOLDER"),
    "T17 '.' must emit COMMENT_PLACEHOLDER"
  );
  assert.ok(
    w17.some((w) => w.kind === "YOUTUBE_INVALID"),
    "T17 'chưa có video' must emit YOUTUBE_INVALID"
  );

  const w18 = computeSpckQcSoftWarnings(t18Row, {
    selectedSessionNumber: 12,
    classId: coding,
  }).warnings;
  assert.ok(
    w18.some((w) => w.kind === "COMMENT_SHORT"),
    "T18 empty comment must emit COMMENT_SHORT"
  );

  const w19 = computeSpckQcSoftWarnings(t19Row, {
    selectedSessionNumber: 12,
    classId: "LEGO",
  }).warnings;
  assert.ok(
    !w19.some(
      (w) =>
        w.kind === "COMMENT_SHORT" ||
        w.kind === "COMMENT_PLACEHOLDER" ||
        w.kind === "COMMENT_GARBLED"
    ),
    "T19 valid 35-char comment must have 0 comment warnings"
  );
  assert.ok(
    !w19.some((w) => w.kind === "RESOURCE_UNSCANNED"),
    "T19 LEGO class must NOT nag about unscanned code folder"
  );
  assert.ok(
    w19.some((w) => w.code === "SPCK_ROBOTICS_MEDIA_MISSING"),
    "T19 LEGO default-logo-only row should softly hint missing model photo/video"
  );

  const w20 = computeSpckQcSoftWarnings(t20Row, {
    selectedSessionNumber: 12,
    classId: coding,
  }).warnings;
  assert.equal(extractVisibleSpckCommentPlainText("<p>&nbsp;</p>"), "");
  assert.ok(
    w20.some((w) => w.kind === "COMMENT_SHORT"),
    "T20 '<p>&nbsp;</p>' must emit COMMENT_SHORT"
  );
  console.log("  -> PASS [T16-T20 soft QC]");

  console.log("[Q17-01] Exact 19 vs 20 visible character boundary with HTML, &nbsp;, invisible chars & NFD...");
  const text19 = "Con làm bài rất tốt";
  const text20 = "Con làm bài rất tốt!";
  assert.equal(Array.from(extractVisibleSpckCommentPlainText(text19)).length, 19);
  assert.equal(Array.from(extractVisibleSpckCommentPlainText(text20)).length, 20);

  const htmlInvisible19 =
    "<p><strong>Con</strong>&nbsp;làm\u200B\u200C\u200D\uFEFF\u00AD&#160;bài&nbsp;rất&nbsp;tốt</p>";
  const htmlInvisible20 =
    "<p><strong>Con</strong>&nbsp;làm\u200B\u200C\u200D\uFEFF\u00AD&#160;bài&nbsp;rất&nbsp;tốt!</p>";
  assert.equal(
    Array.from(extractVisibleSpckCommentPlainText(htmlInvisible19)).length,
    19
  );
  assert.equal(
    Array.from(extractVisibleSpckCommentPlainText(htmlInvisible20)).length,
    20
  );

  const nfd19 = text19.normalize("NFD");
  const nfd20 = text20.normalize("NFD");
  assert.ok(nfd19.length > 20, "NFD UTF-16 code units must exceed 20 to verify NFC normalization");
  assert.equal(Array.from(extractVisibleSpckCommentPlainText(nfd19)).length, 19);
  assert.equal(Array.from(extractVisibleSpckCommentPlainText(nfd20)).length, 20);

  const cleanCodingRowBase = {
    folderPath: "C:\\SPCK\\JSA15\\HS1",
    attachments: ["index.html", "app.js"],
    youtubeUrlsText: "",
  };
  for (const sample19 of [text19, htmlInvisible19, nfd19]) {
    const res19 = computeSpckQcSoftWarnings(
      makeBaseRow({ ...cleanCodingRowBase, teacherComment: sample19 }),
      { selectedSessionNumber: 12, classId: coding }
    );
    assert.ok(
      res19.warnings.some((w) => w.kind === "COMMENT_SHORT"),
      `19 visible chars must warn COMMENT_SHORT: ${JSON.stringify(sample19)}`
    );
  }
  for (const sample20 of [text20, htmlInvisible20, nfd20]) {
    const res20 = computeSpckQcSoftWarnings(
      makeBaseRow({ ...cleanCodingRowBase, teacherComment: sample20 }),
      { selectedSessionNumber: 12, classId: coding }
    );
    assert.deepEqual(
      res20.warnings,
      [],
      `20 visible chars must produce 0 warnings: ${JSON.stringify(sample20)}`
    );
  }

  assert.equal(
    extractVisibleSpckCommentPlainText("&lt;div&gt;A &amp; B &quot;ok&quot;&lt;/div&gt;"),
    '<div>A & B "ok"</div>'
  );
  assert.equal(
    extractVisibleSpckCommentPlainText("&amp;lt;script&amp;gt;"),
    "&lt;script&gt;",
    "Single-pass entity decoding must never double-decode"
  );
  console.log("  -> PASS [Q17-01]");

  console.log("[Q17-02] Placeholder punctuation and placeholder tokens...");
  for (const ph of [".", "...", "-", "---", "_", "___", "?!", "<p>.</p>", "N/A", "Chưa có"]) {
    const res = computeSpckQcSoftWarnings(
      makeBaseRow({ ...cleanCodingRowBase, teacherComment: ph }),
      { selectedSessionNumber: 12, classId: coding }
    );
    assert.ok(
      res.warnings.some((w) => w.kind === "COMMENT_PLACEHOLDER"),
      `Placeholder "${ph}" must emit COMMENT_PLACEHOLDER`
    );
  }
  console.log("  -> PASS [Q17-02]");

  console.log("[Q17-03] Garbled diacritics, replacement/control chars, STUDENT_XX leak & zero false positives...");
  for (const bad of [
    "Con đạt Đićn cao trong sản phẩm cuối khóa.",
    "Con trình bày sản phẩm rčt tốt và rõ ràng.",
    "Con học łớp lập trình rất tập trung.",
    "Con hoàn thành sản phẩm tốt \uFFFD và đúng tiến độ.",
    "Con hoàn thành sản phẩm tốt\u0007 và đúng tiến độ.",
    "STUDENT_01 hoàn thành dự án xuất sắc và thuyết trình tự tin.",
  ]) {
    const res = computeSpckQcSoftWarnings(
      makeBaseRow({ ...cleanCodingRowBase, teacherComment: bad }),
      { selectedSessionNumber: 12, classId: coding }
    );
    assert.ok(
      res.warnings.some((w) => w.kind === "COMMENT_GARBLED"),
      `Garbled/leaked sample must emit COMMENT_GARBLED: ${JSON.stringify(bad)}`
    );
  }

  for (const good of [
    "Con đã hoàn thành sản phẩm cuối khóa rất tốt và sáng tạo.".normalize("NFD"),
    "Con dùng PyQt6, HTML/CSS, C++, *.sb3, getElementById và __init__ rất vững.",
    "Con làm web đẹp, xem demo tại https://example.com/Đićn/demo?x=1 rất mượt.",
    "🎉 Con hoàn thành 100% tính năng, góc quay 90° và phép nhân 2 × 3 = 6 chuẩn!",
  ]) {
    const res = computeSpckQcSoftWarnings(
      makeBaseRow({ ...cleanCodingRowBase, teacherComment: good }),
      { selectedSessionNumber: 12, classId: coding }
    );
    assert.deepEqual(
      res.warnings,
      [],
      `Valid text must have 0 false positives: ${JSON.stringify(good)}`
    );
  }
  console.log("  -> PASS [Q17-03]");

  console.log("[Q17-04] YouTube video URL syntax validation...");
  for (const validUrl of [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
    "https://m.youtube.com/watch?v=abc_123-XYZ",
    "https://youtu.be/dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?si=share123",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "http://youtu.be/dQw4w9WgXcQ",
  ]) {
    assert.equal(
      isValidYoutubeVideoUrl(validUrl),
      true,
      `Expected valid YouTube URL: ${validUrl}`
    );
  }
  for (const invalidUrl of [
    "",
    "chưa có video",
    "youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/",
    "https://www.youtube.com/watch",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/playlist?list=PL1234567890",
    "https://www.youtube.com/@mindx",
    "https://youtu.be/",
    "https://youtu.be/dQw4w9WgXcQ/extra",
    "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com@evil.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ extra text",
    "javascript:alert(1)",
  ]) {
    assert.equal(
      isValidYoutubeVideoUrl(invalidUrl),
      false,
      `Expected invalid YouTube URL: ${invalidUrl}`
    );
  }
  console.log("  -> PASS [Q17-04]");

  console.log("[Q17-05] Session-aware resource hints: unscanned vs missing vs N/A (LEGO/Robotics)...");
  const goodComment = "Con đã hoàn thành đầy đủ giao diện và các chức năng chính của dự án.";

  // Coding B12: unscanned folder -> RESOURCE_UNSCANNED (not RESOURCE_MISSING)
  const codingB12Unscanned = computeSpckQcSoftWarnings(
    makeBaseRow({
      folderPath: "",
      attachments: [],
      relatedLinksText: "",
      youtubeUrlsText: "",
      teacherComment: goodComment,
    }),
    { selectedSessionNumber: 12, classId: coding }
  ).warnings;
  assert.deepEqual(
    codingB12Unscanned.map((w) => w.kind),
    ["RESOURCE_UNSCANNED"]
  );

  // Coding B12: scanned folder with 0 attachments -> RESOURCE_MISSING (not RESOURCE_UNSCANNED)
  const codingB12ScannedEmpty = computeSpckQcSoftWarnings(
    makeBaseRow({
      folderPath: "C:\\SPCK\\JSA15\\HS1",
      attachments: [],
      relatedLinksText: "",
      youtubeUrlsText: "",
      teacherComment: goodComment,
    }),
    { selectedSessionNumber: 12, classId: coding }
  ).warnings;
  assert.deepEqual(
    codingB12ScannedEmpty.map((w) => w.kind),
    ["RESOURCE_MISSING"]
  );

  // Coding B14: scanned with attachments but missing YouTube -> RESOURCE_MISSING (B14 YouTube)
  const codingB14NoYt = computeSpckQcSoftWarnings(
    makeBaseRow({
      folderPath: "C:\\SPCK\\JSA15\\HS1",
      attachments: ["app.js"],
      youtubeUrlsText: "",
      teacherComment: goodComment,
    }),
    { selectedSessionNumber: 14, classId: coding }
  ).warnings;
  assert.deepEqual(
    codingB14NoYt.map((w) => w.code),
    ["SPCK_B14_YOUTUBE_MISSING"]
  );

  // Coding B14: scanned with attachments + valid YouTube -> 0 warnings
  const codingB14Ready = computeSpckQcSoftWarnings(
    makeBaseRow({
      folderPath: "C:\\SPCK\\JSA15\\HS1",
      attachments: ["app.js"],
      youtubeUrlsText: "https://youtu.be/dQw4w9WgXcQ",
      teacherComment: goodComment,
    }),
    { selectedSessionNumber: 14, classId: coding }
  ).warnings;
  assert.deepEqual(codingB14Ready, []);

  // Coding B14: invalid YouTube -> YOUTUBE_INVALID only (not duplicated by SPCK_B14_YOUTUBE_MISSING)
  const codingB14InvalidYt = computeSpckQcSoftWarnings(
    makeBaseRow({
      folderPath: "C:\\SPCK\\JSA15\\HS1",
      attachments: ["app.js"],
      youtubeUrlsText: "chưa có video",
      teacherComment: goodComment,
    }),
    { selectedSessionNumber: 14, classId: coding }
  ).warnings;
  assert.deepEqual(
    codingB14InvalidYt.map((w) => w.kind),
    ["YOUTUBE_INVALID"]
  );

  // LEGO / Robotics B12-13 with real model photo & 0 code attachments -> 0 warnings (N/A for code files!)
  for (const roboticsCls of ["LEGO", "VT-C4K-SEMIA06", "VT-KIND-ROB01"]) {
    const roboOk = computeSpckQcSoftWarnings(
      makeBaseRow({
        folderPath: "",
        attachments: [],
        thumbnailPath: "C:\\photos\\robot_model.jpg",
        screenshots: ["C:\\photos\\robot_demo.jpg"],
        youtubeUrlsText: "",
        teacherComment: goodComment,
      }),
      { selectedSessionNumber: 12, classId: roboticsCls }
    ).warnings;
    assert.deepEqual(
      roboOk,
      [],
      `Robotics/LEGO (${roboticsCls}) with model photo must NOT nag about code attachments`
    );
  }
  console.log("  -> PASS [Q17-05]");

  console.log("[Q17-06] Strict teacherComment isolation (never reads B14 letter preview)...");
  const poisonedRow = {
    ...makeBaseRow({
      folderPath: "C:\\SPCK\\JSA15\\HS1",
      attachments: ["app.js"],
      teacherComment: "",
    }),
    learnedFromMindx:
      "Thư B14 rất dài đầy đủ ý nhưng tuyệt đối không được tính là teacherComment của sản phẩm SPCK.",
    commentPreviewText:
      "[Thư B14] Thư B14 rất dài đầy đủ ý nhưng không được tính làm nhận xét SPCK.",
  };
  const poisonedWarnings = computeSpckQcSoftWarnings(poisonedRow, {
    selectedSessionNumber: 14,
    classId: coding,
  }).warnings;
  assert.ok(
    poisonedWarnings.some((w) => w.kind === "COMMENT_SHORT"),
    "Empty row.teacherComment must STILL warn COMMENT_SHORT even if B14 letter preview is non-empty"
  );

  const studentRowPath = path.resolve(
    process.cwd(),
    "src/components/final-project/StudentRow.tsx"
  );
  const studentRowSource = fs.readFileSync(studentRowPath, "utf8");
  assert.ok(
    studentRowSource.includes("computeSpckQcSoftWarnings("),
    "StudentRow.tsx must invoke computeSpckQcSoftWarnings"
  );
  assert.ok(
    studentRowSource.includes("teacherComment: row.teacherComment"),
    "StudentRow.tsx must pass row.teacherComment explicitly into computeSpckQcSoftWarnings"
  );
  const callIdx = studentRowSource.indexOf("computeSpckQcSoftWarnings(");
  const callSnippet = studentRowSource.slice(callIdx, callIdx + 420);
  assert.ok(
    !callSnippet.includes("commentPreviewText") &&
      !callSnippet.includes("learnedFromMindx"),
    "StudentRow.tsx must NEVER feed commentPreviewText or learnedFromMindx into computeSpckQcSoftWarnings"
  );
  console.log("  -> PASS [Q17-06]");
}

function main(): void {
  console.log("=== Running QC v3.9.42 Teaching Schedule (Q18) & SPCK Soft Warnings (T16-T20, Q17) Tests ===");
  runQ18TeachingWeeklyScheduleTests();
  runT16ToT20AndQ17SpckTests();
  console.log("=== ALL QC v3.9.42 TEACHING + SPCK TESTS PASSED ===");
}

main();
