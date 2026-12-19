# MINDX AUTOMATION BOT - AI AGENT RULES

1. **Single Source of Truth & GitHub Sync:** Luôn đọc `@PROJECT_STATE.md` đầu tiên để nắm nhanh tổng quan, bản đồ file và các đặc thù thực tế của MindX LMS, sau đó đối chiếu `@MINDX_AUTOMATION_PLAN.md` và `@CHANGELOG.md` trước khi viết hoặc sửa code. Khi hoàn thành một tính năng, bản sửa lỗi (fix) hoặc thay đổi kiến trúc/luồng nghiệp vụ, bắt buộc:
   - Cập nhật đầy đủ cả 3 tài liệu `PROJECT_STATE.md`, `CHANGELOG.md` (ghi changelog rõ ràng, chi tiết theo ngày) và `MINDX_AUTOMATION_PLAN.md`.
   - **Đồng bộ lên GitHub (GitHub là Source of Truth):** Sau khi kiểm thử đạt và cập nhật changelog xong, luôn thực hiện `git add`, `git commit` (message rõ ràng) và `git push` lên kho GitHub chính của dự án.
2. **Local-Only Security:**
   - Server chính chỉ bind vào `127.0.0.1` (**Ngoại lệ có chủ đích duy nhất:** Máy chủ phụ *Cổng Thu Bài Học Sinh Trực Tuyến* `student-portal-server.ts` chỉ bật khi giáo viên chủ động bấm mở trong giờ học, bind `0.0.0.0` / Cloudflare Quick Tunnel và bắt buộc bảo vệ bằng khóa ngẫu nhiên `sessionToken` + giới hạn ghi vào đúng thư mục lớp trong Path Allowlist).
   - Không bao giờ import hoặc trả biến môi trường nhạy cảm (`TEACHING_PASSWORD`, `LMS_PASSWORD`, `GEMINI_API_KEY`) về Client Components (`'use client'`).
   - Mọi thao tác đọc file trên ổ cứng phải đi qua hàm kiểm tra Path Allowlist.
3. **Playwright Discipline:**
   - Chỉ sử dụng duy nhất 1 `BrowserContext` (Persistent Context tại `./playwright-auth`).
   - Mọi thao tác điều khiển trình duyệt phải đẩy vào `SequentialTaskQueue` đơn luồng.
   - Bắt lỗi ở tầng Network API (kiểm tra HTTP status của đúng API nghiệp vụ). Tự động đóng các toast `.Forbidden` phụ ở góc dưới bên phải để không che khuất nút bấm.
   - Luôn thực hiện **Read-after-Write Verification** (chờ HTTP 200/201 + đọc lại DOM đối chiếu với bản đã duyệt) trước khi đánh dấu `VERIFIED` trong SQLite.
   - **Quy tắc Buổi Kiểm tra / Checkpoint (Lập trình: Buổi 5 & 9; Robotics: Buổi 4 & 8 — `v3.7.0`):** Giáo viên vẫn trực tiếp nhập điểm Kiểm tra Lý thuyết (LT) và Thực hành (TH) (thang `0..5`) trên LMS. Bot tự tính đủ `9` ô Điểm Năng lực `[ĐNL]` (`1..5`) từ dữ liệu quá trình chặng (lịch sử `session_feedbacks`, Sao/Huy hiệu/Lỗi `classroom_session_logs`, BTVN Coding hoặc bỏ qua sạch BTVN cho Robotics, và điểm LT/TH LMS) và **CHỈ điền ô `"Đánh giá chung *"` (`.ql-editor`) + tự tích đúng `9` nhóm radio `[ĐNL]` (`1..5`)** kèm đối chiếu `Read-after-Write`; **tuyệt đối không chạm, click hay sửa các ô `<input type="number">` LT/TH, radio câu hỏi kiểm tra hay `<textarea>` nhận xét năng lực**.
4. **Data Integrity & Hashing:**
   - Khóa dữ liệu theo `classId`, `sessionId`, `studentId`, `submissionId`.
   - Khi giáo viên bấm Duyệt, lưu `contentHash` (SHA-256). Nếu nội dung bị chỉnh sửa sau khi duyệt (`newHash !== contentHash`), tự động hạ trạng thái về `DRAFT` / `WAITING_APPROVAL`.
5. **AI Guardrails (`gemini-3.5-flash-lite`):**
   - Ẩn danh tên học viên thành `STUDENT_01`, `STUDENT_02`... trên toàn bộ dữ liệu văn bản/mã nguồn trước khi gọi Gemini API (**Ngoại lệ thị giác có chủ đích:** đọc ảnh chụp bảng BTVN `zalo-btvn-image` để lọc tên học sinh `Not submitted` xuất Phần 2 Zalo và gửi ảnh chụp giao diện sản phẩm SPCK cho Gemini Vision).
   - Không có Quick Tags và không có ghi chú của giáo viên -> trả về `INSUFFICIENT_INFO`, cấm AI tự suy diễn.
   - **Quy tắc Nhận xét Học sinh (`.agents/skills/nhan-xet-hoc-sinh/SKILL.md`):**
     - Phân loại học sinh vào 1 trong **5 cấp độ chuẩn** dựa theo Quick Tags đã tích chọn (*Cấp độ 1: Giỏi*, *Cấp độ 2: Khá*, *Cấp độ 3: Khá nhưng mất tập trung*, *Cấp độ 4: Trung bình*, *Cấp độ 5: Trung bình, mất tập trung*) kết hợp chủ đề buổi học (Lập trình / Robotics).
     - Hiển thị gộp chung trong **1 ô nhận xét duy nhất** với bố cục **3 gạch đầu dòng in đậm bắt buộc** (không ghi tên học sinh ở đầu nhận xét): `- **Điểm mạnh của học viên:**`, `- **Điểm cần cải thiện:**`, `- **Lời khuyên:**` (xưng "thầy", gọi học sinh là "con", gọi phụ huynh là "ba mẹ"/"gia đình", độ dài 100–300 từ, in đậm từ khóa trọng tâm; áp dụng **Mẫu 1 tự nhiên, sư phạm hợp tác (`v3.9.49`)**: tách bạch điểm mạnh đúng thực lực, không khen vống hay trộn lỗi vào Điểm mạnh; với `0` lỗi hoặc đúng `1` lỗi viết thành văn xuôi tự nhiên liền mạch không tách `+ `, nêu rõ lỗi in đậm kèm ngữ cảnh và giữ nguyên chính xác số lần nếu có; với `>= 2` lỗi mở đầu bằng câu dẫn ấm áp hợp tác rồi **xuống dòng liệt kê đủ 100% từng lỗi bằng dấu `  + `** kèm ngữ cảnh ngắn gọn và chính xác số lần, không nói giảm nói tránh hay dùng từ miệt thị nhân cách).
     - **Quy tắc Huy hiệu `🏅 Top 3` (`/classroom-manager` — Cách A2):** Mỗi buổi chỉ trao cho tối đa **3 bạn xuất sắc nhất lớp** (`stars >= 1`, sắp xếp giảm dần theo Sao và bằng Sao ưu tiên ít lỗi hơn; giáo viên có thể gỡ hoặc chọn tay tối đa 3 bạn).
     - **Quy tắc Nhận xét Checkpoint (`v3.7.0`):** Buổi Checkpoint (Lập trình B5/B9; Robotics B4/B8) kết hợp đánh giá buổi kiểm tra + quá trình học chặng trước + điểm LT/TH/9 `[ĐNL]`, và gắn thêm 1 dòng điểm riêng chuẩn hóa bằng TypeScript ở đầu nhận xét: `📊 **Kết quả Checkpoint [1/2]:** Lý thuyết **X.X/5.0** | Thực hành **Y.Y/5.0** | Điểm năng lực **Z.ZZ/5.0**`.
   - **Quy tắc Thông báo Zalo Tổng kết Buổi học & BTVN (`.agents/skills/nhan-xet-hoc-sinh-zalo/SKILL.md`):**
     - **Phần 1 (Tổng kết buổi học):** Gồm đúng 6 mục ngắn gọn, súc tích (mỗi ý 1 câu): Chào hỏi + Buổi số + Ngày + Mã lớp; Chuyên cần & Tình hình chung (2 gạch đầu dòng `- `); `📘 NỘI DUNG BUỔI HỌC:` (`BÀI N: ...` + các gạch đầu dòng `- `); `📍 NHỮNG ĐIỂM CẦN LƯU Ý:` (các gạch đầu dòng `- `); `📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:` (tự động tịnh tiến +7 ngày cho ngày học kế tiếp & tra cứu tên bài `BUỔI N+1`); `📝 NHIỆM VỤ KHI VỀ NHÀ:` (`+ 10 câu hỏi trắc nghiệm.`, `+ 2 bài thực hành (làm theo yêu cầu đề bài).`, `⏰ Hạn nộp: [Thứ], ngày [Ngày buổi học kế tiếp]`). Ở buổi Checkpoint, tự động chèn thêm khối `🎯 ĐÁNH GIÁ QUÁ TRÌNH & TỔNG KẾT CHECKPOINT [1/2]:` tóm tắt tổng quan lớp và tuyên dương tên rút gọn bạn học tốt/tiến bộ **tuyệt đối không lộ điểm số cá nhân**.
     - **Phần 2 (Nhận xét tình trạng làm BTVN):** **CHỈ xuất khi có tải lên hình ảnh chụp kết quả làm BTVN**, lọc danh sách học sinh `Not submitted` với tên rút gọn **Tên đệm + Tên** (bỏ họ đầu nếu tên $\ge 3$ chữ).
   - Chấm bài tập: AI chỉ chấm điểm từng tiêu chí kèm bằng chứng code; code TypeScript tự tính tổng điểm (`sum(earnedPoints)`).
   - File lỗi không đọc được -> gắn cờ `PARSE_ERROR`, cấm tự chấm 0 điểm hoặc tự tích chọn "Yêu cầu học sinh làm lại bài tập".
   - **Quy tắc Ảnh bìa SPCK (Thumbnail):** Khi quét hoặc nộp Sản phẩm cuối khóa (SPCK), nếu thư mục dự án của học sinh không có hình ảnh riêng, bắt buộc tự động lấy ảnh **Logo MindX (`data/config/default-spck-thumbnail.png`)** làm ảnh bìa (Thumbnail) mặc định.
6. **Team Workflow & Owner Communication:**
   - **Điều phối & Code chính:** Agent hiện tại điều phối công việc và trực tiếp viết/sửa code chính.
   - **Reviewer độc lập (`Gemini 4 Neon (XHigh)` — `gemini-4-neon-xhigh`):** Phụ trách kiểm định độc lập qua worker/subagent độc lập ghim `model: "gemini-4-neon-xhigh"` (code review & chạy kiểm thử/kiểm toán chất lượng trong môi trường cô lập `TEMP`, bảo toàn 100% SHA-256 dữ liệu thật).
   - **Escalation (`Gemini 4 Neon (XHigh)` — `gemini-4-neon-xhigh`):** Triệu tập chuyên gia độc lập chạy `Gemini 4 Neon (XHigh)` hỗ trợ khi gặp bài toán hoặc lỗi kỹ thuật quá khó.
   - **Báo cáo cho Owner:** Luôn báo cáo **ngắn gọn, dễ hiểu bằng ngôn ngữ đời thường** vì Owner không biết code (hạn chế tối đa thuật ngữ lập trình phức tạp).
   - **Cấm tuyệt đối `send_input` (`Thêm dữ liệu từ bàn phím (stdin)`):** Cả Agent chính lẫn mọi Subagent **tuyệt đối KHÔNG BAO GIỜ** gọi `manage_task` với `Action: "send_input"`, vì trên giao diện Antigravity khi chạy ngầm hoặc trong Subagent, hộp thoại này không hiện nút bấm ra màn hình chính mà sẽ làm kẹt cứng tiến trình vô thời hạn. Nếu một lệnh chạy nền bị treo, chỉ được dùng `manage_task(Action: "kill")` để tắt đi. Mọi lệnh `run_command` phải chạy ở chế độ tự động thoát (không tương tác bàn phím, đặt `WaitMsBeforeAsync: 10000` cho lệnh kiểm tra nhanh).
7. **Local Code Knowledge Graph (`graphifyy` — Offline `--code-only`):**
   - Sau khi đọc `@PROJECT_STATE.md`, nếu tồn tại `graphify-out/graph.json`, cả Agent chính và Reviewer độc lập (`Gemini 4 Neon (XHigh)`) ưu tiên tra cứu nhanh liên kết hàm/tệp bằng `graphify query "<question>"`, `graphify explain "<symbol>"`, hoặc `graphify path "<A>" "<B>"` trước khi đọc tràn lan nhiều tệp nguồn; sau khi sửa code trong `src/` hoặc `scripts/`, chạy `graphify update .` để làm mới đồ thị AST cục bộ.
   - **Khóa bảo mật PII & 0 API Token bắt buộc:** Giữ nguyên hàng rào `.graphifyignore` (chặn tuyệt đối `data/`, `playwright-auth/`, `temp_submissions/`, `.env*`, `docs/`). Chỉ được chạy Graphify ở chế độ **100% offline mã nguồn** (`$env:GRAPHIFY_BACKEND="none"`, `graphify extract . --code-only`, `graphify cluster-only . --no-label`); nghiêm cấm chạy quét ngữ nghĩa LLM trên tài liệu/hình ảnh/dữ liệu học viên.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
