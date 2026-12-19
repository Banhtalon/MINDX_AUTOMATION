---
name: nhan-xet-hoc-sinh
description: Viết nhận xét tình hình học tập của học sinh sau buổi học lập trình, công nghệ, AI hoặc robotics để gửi phụ huynh qua Zalo. Sử dụng khi người dùng yêu cầu viết nhận xét học sinh, đánh giá sau buổi học, hoặc tạo mẫu báo cáo tình hình học tập gửi phụ huynh.
---
# Nhận Xét Học Sinh Sau Buổi Học (v3.0.0)

Kỹ năng này giúp soạn thảo các mẫu nhận xét tình hình học tập của học sinh sau mỗi buổi học lập trình và công nghệ (Buổi 1–13, bao gồm cả buổi thường và buổi Kiểm tra / Checkpoint), tối ưu hóa để lưu lên LMS và gửi trực tiếp cho phụ huynh qua Zalo.

## Khi Nào Sử Dụng

- Khi người dùng yêu cầu viết nhận xét học sinh sau buổi học lập trình, công nghệ, thiết kế giao diện, làm game, AI hoặc lắp ráp và lập trình robotics (Buổi 1–13).
- Khi người dùng chọn bộ thẻ đánh giá nhanh (Quick Tags) 1 hàng gọn theo hướng học (Lập trình hoặc Robotics) kèm ghi chú riêng của giáo viên.
- Lưu ý: **Buổi 14 (Tổng kết cuối khóa & SPCK)** sử dụng bộ thẻ riêng ở Màn hình 3 (`/final-project`), tuyệt đối không trộn lẫn sang nhận xét buổi 1–13.

## Bộ Thẻ Đánh Giá Nhanh (Quick Tags v3.0.0 — Buổi 1–13)

- **Hướng Lập trình (`regular_coding` — 7 thẻ):**
  1. `✅ Tiếp thu tốt` (`role: "good"`)
  2. `📝 Làm bài tập đầy đủ` (`role: "good"`)
  3. `🙋 Hăng hái phát biểu` (`role: "positive"`)
  4. `💡 Vận dụng & Sáng tạo tốt` (`role: "excellent"`)
  5. `🐢 Tiếp thu chậm` (`role: "slow"`)
  6. `👀 Mất tập trung` (`role: "distracted"`)
  7. `⌨️ Thao tác / Cú pháp còn chậm` (`role: "improve"`)

- **Hướng Robotics (`regular_robotics` — 7 thẻ):**
  1. `🔧 Lắp ráp đúng mẫu` (`role: "good"`)
  2. `💻 Lập trình chạy đúng` (`role: "good"`)
  3. `🧠 Chủ động thử & sửa lỗi` (`role: "excellent"`)
  4. `🤝 Hợp tác nhóm tốt` (`role: "positive"`)
  5. `🔩 Lắp ráp cần hỗ trợ` (`role: "slow"`)
  6. `🧩 Lập trình cần hỗ trợ` (`role: "improve"`)
  7. `👀 Cần nhắc tập trung` (`role: "distracted"`)

- **Quy tắc Buổi Kiểm tra / Checkpoint (Lập trình: Buổi 5 & 9; Robotics thường: Buổi 4 & 8; LEGO: Buổi 5 & 9 — `v3.9.42`):**
  - Giáo viên vẫn trực tiếp chấm điểm Lý thuyết (LT) và Thực hành (TH) (thang `0..5.0`) trên MindX LMS đối với lớp Lập trình & Robotics thường (**riêng lớp LEGO không có LT/TH — TUYỆT ĐỐI KHÔNG nhắc tới hay cảnh báo thiếu LT/TH**). Bot tổng hợp dữ liệu quá trình của từng giai đoạn để tính đủ **`9` tiêu chí `[ĐNL]`** (Lập trình / Robotics thường) hoặc **`7` tiêu chí `[ĐNL]`** (LEGO) kèm nguồn sao từng tiêu chí (`LMS_CONFIRMED`, `MANUAL_UI`, `AUTO_SUGGESTED`).
  - Nhận xét văn bản giữ nguyên cấu trúc 3 gạch đầu dòng chuẩn mực bên dưới (bám sát chi tiết từng tiêu chí trong `competencyBreakdown`), và TypeScript tự gắn thêm **1 dòng điểm tổng kết Checkpoint riêng** ở đầu ô nhận xét (`📊 **Kết quả Checkpoint [1/2]:** Lý thuyết **X.X/5.0** | Thực hành **Y.Y/5.0** | Điểm năng lực **Z.ZZ/5.0**`, hoặc với LEGO: `📊 **Kết quả Checkpoint [1/2]:** Điểm năng lực **Z.ZZ/5.0**`).
  - **Quy tắc nhất quán giữa sao `[ĐNL]` và câu chữ:**
    + **`4–5★` (`high_4_5`):** Ghi nhận đúng thế mạnh; được phép gợi ý thử thách/mở rộng nhẹ nhàng (*"Con có thể thử thêm một cách giải..."*), **TUYỆT ĐỐI CẤM chê yếu, thiếu hoặc cần khắc phục chính tiêu chí đang đạt 4–5★**.
    + **`3★` (`medium_3`):** Nêu khách quan phần con đã làm được và gợi ý bước rèn luyện tiếp theo, không tự bịa khuyết điểm.
    + **`1–2★` (`low_1_2`):** Bắt buộc đề cập mang tính xây dựng kèm hành động luyện tập cụ thể ở mục `Điểm cần cải thiện` / `Lời khuyên`; **CẤM quy kết sao `[ĐNL]` thấp thành lỗi vi phạm kỷ luật**.
    + **Tách bạch 2 loại sao:** Không nhầm lẫn giữa **Sao thưởng / Huy hiệu Top 3 trong giờ học** với **Sao đánh giá năng lực `[ĐNL]` (1–5★)**.
  - Khi đẩy lên LMS, Bot **CHỈ điền ô `"Đánh giá chung *"` (`.ql-editor`) và tự tích đúng `7` (LEGO) hoặc `9` (lớp thường) nhóm radio `[ĐNL]` (`1..5`)** kèm đối chiếu `Read-after-Write` (`DOM` + GraphQL); **tuyệt đối không chạm, click hay sửa đổi các ô số Điểm LT/TH (`<input type="number">`), các radio/checkbox câu hỏi bài kiểm tra, hay các ô `<textarea>` nhận xét năng lực**.

## Quy Trình Thực Hiện

1. **Xác định ngữ cảnh bài học và đối tượng:**
   - Nếu người dùng cung cấp chủ đề buổi học cụ thể (ví dụ: Python, PyQt6, GameMaker/GML, HTML/CSS/Bootstrap, AI/NLP/CNN, VEX GO / VEX IQ Robotics...), lồng ghép trực tiếp kiến thức và kỹ năng của bài học đó vào phần nhận xét.
   - Nếu người dùng chưa nêu chủ đề cụ thể, viết mẫu nhận xét tổng quát cho môn lập trình và công nghệ hoặc tạo đầy đủ 5 mẫu tương ứng với 5 cấp độ học sinh.

2. **Phân loại 5 cấp độ học sinh (Tự động suy luận từ `role` của Quick Tags đã chọn):**
   - **Cấp độ 1 - Giỏi:** Tiếp thu nhanh, nắm vững tư duy thuật toán và công nghệ, chủ động hoàn thành tốt bài tập cơ bản lẫn nâng cao, có sự sáng tạo (`excellent` và không có thẻ cần cải thiện).
   - **Cấp độ 2 - Khá:** Nắm được kiến thức trọng tâm, thái độ học tập nghiêm túc, hoàn thành đúng yêu cầu bài thực hành nhưng cần thêm thời gian hoặc gợi ý ở các phần mở rộng/tối ưu hóa (`good`/`positive`, không có `distracted`/`slow`).
   - **Cấp độ 3 - Khá nhưng mất tập trung:** Tư duy nhạy bén, hiểu bài nhanh nhưng đôi lúc còn xao nhãng, làm việc riêng hoặc thao tác vội vàng dẫn đến lỗi nhỏ không đáng có (có cả thẻ tích cực `good`/`excellent` và `distracted`, không có `slow`).
   - **Cấp độ 4 - Trung bình:** Có sự cố gắng và thái độ hợp tác tốt nhưng tốc độ tiếp thu và thao tác thực hành còn chậm, cần thầy hướng dẫn từng bước để hoàn thành sản phẩm (có `slow` hoặc `improve`, không có `distracted`).
   - **Cấp độ 5 - Trung bình, mất tập trung:** Chưa nắm chắc kiến thức cơ bản của buổi học do chưa thực sự tập trung lắng nghe khi thầy giảng giải, cần sự sát sao nhiều hơn để theo kịp tiến độ (có cả `slow` và `distracted`, hoặc chỉ có `distracted`).

3. **Áp dụng cấu trúc 3 gạch đầu dòng kèm in đậm bắt buộc cho mỗi nhận xét (Mẫu 1 — Tự nhiên, Sư phạm hợp tác & Phân tầng theo số lỗi thực tế):**
   - `- **Điểm mạnh của học viên:**` Ghi nhận trung thực kỹ năng đạt được, thái độ tích cực, số Sao thưởng hoặc danh hiệu **Huy hiệu Top 3 học viên xuất sắc nhất lớp** (nếu có). Diễn đạt lời khen Sao/Top 3 tự nhiên, đa dạng giữa các bạn Top 3 (KHÔNG lặp máy móc cụm *"đạt X sao (nhận Huy hiệu Top 3 học viên xuất sắc nhất lớp)"* giữa cả 3 bạn và CẤM tự bịa cụm từ lạ như *"sao tiên tiến"*). Tuyệt đối không khen vống với học sinh `0 sao` vi phạm nhiều lỗi, và không đưa lỗi vi phạm vào mục Điểm mạnh.
   - `- **Điểm cần cải thiện:**`
     + **Tách bạch lỗi kỷ luật/nề nếp với thẻ Quick Tag góp ý (`v3.9.43`):** **TUYỆT ĐỐI KHÔNG dán nguyên văn tên Quick Tag** (như `"Thao tác / Cú pháp còn chậm"`, `"Tiếp thu chậm"`, `"Mất tập trung"`, `"Lắp ráp cần hỗ trợ"`, `"Lập trình cần hỗ trợ"`, `"Cần nhắc tập trung"`) vào nhận xét hoặc biến chúng thành tiêu đề `+ **...**:`. Chỉ diễn đạt tự nhiên bằng văn xuôi các ý/biểu hiện học tập liên quan gắn trực tiếp với chủ đề và kiến thức trọng tâm buổi học (VD: thay vì `+ **Thao tác / Cú pháp còn chậm**: ...`, hãy viết *"Khi triển khai cấu trúc điều kiện switch - case, con đã nắm được ý tưởng nhưng thao tác gõ lệnh và sắp xếp các nhánh điều kiện còn khá chậm, cần luyện thêm để quen tay và hạn chế lỗi cú pháp."*).
     + **Khi học sinh có `0` lỗi thực tế (`recordedIssues.length === 0`):** Nếu có thẻ góp ý học tập (`quickTagImprovementHints`), viết 1–2 câu văn xuôi tự nhiên gắn chủ đề bài học (không dùng câu dẫn kỷ luật, không chép tên thẻ, không dùng `+ `). Nếu học sinh ngoan hoàn toàn, góp ý ngắn gọn 1 câu phát triển kỹ năng nâng cao tự nhiên, **tuyệt đối không tự bịa dòng `+ ` vi phạm**. Ghi chú tự do mơ hồ của giáo viên giữ nguyên chừng mực để thầy xác nhận, không tự suy diễn sự kiện.
     + **Khi học sinh có ĐÚNG `1` lỗi thực tế (`recordedIssues.length === 1` — Mẫu 1 & Mẫu 2 Cách A, `v3.9.49`):** Viết thành **đoạn văn xuôi tự nhiên, liền mạch, gần gũi như lời thầy trao đổi trực tiếp** — **TUYỆT ĐỐI KHÔNG xuống dòng tạo gạch đầu dòng `  + `**, **KHÔNG dùng câu dẫn liệt kê cứng nhắc** (như *"một số thói quen con cần khắc phục:"*). Nêu rõ vấn đề thực tế bằng chữ **in đậm** lồng ghép ngữ cảnh ngắn gọn (VD: *"Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi..."* hoặc *"Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng..."*), **giữ nguyên chính xác con số lần** nếu có (`2 lần` hoặc `(2 lần)`, cấm đổi `2` thành `1` hay `"nhiều lần"`), hòa quyện mượt mà với `quickTagImprovementHints` (nếu có) và tuyệt đối không tự bịa thêm lỗi thứ 2.
     + **Khi học sinh có TỪ `2` lỗi trở lên (`recordedIssues.length >= 2` — Mẫu 3, `v3.9.49`):** Giữ **100% sự thật khách quan và đầy đủ từng lỗi** (không nói giảm nói tránh hay bỏ sót lỗi, **khóa cứng danh sách `+ ` và chính xác số lần `(X lần)` / `X lần` từ dữ liệu gốc**), mở đầu bằng **1 câu dẫn ấm áp, mang tính đồng hành sư phạm** kết thúc bằng dấu `:` (VD: *"Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:"* hoặc *"Để con theo kịp tiến độ học tập tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:"* — đa dạng hóa câu dẫn giữa các học sinh cùng lớp), sau đó **xuống dòng (`\n`) liệt kê ĐẦY ĐỦ 100% từng vấn đề trong `recordedIssues` bằng dấu `  + `** (`\n  + **...**` giữ nguyên `(X lần)` nếu có và **bắt buộc kèm ngữ cảnh/ảnh hưởng học tập ngắn gọn**, tuyệt đối không ghi mỗi nhãn trơ trọi như `+ **Đi học muộn**`; không đẩy tên Quick Tag vào danh sách `+ `). Cấm dùng câu dẫn nặng nề hoặc phóng đại như *"ý thức kỷ luật chưa tốt, cần chấn chỉnh ngay"*, *"cần chấn chỉnh ngay"*, *"thường xuyên vi phạm"*, *"luôn luôn vi phạm"*.
   - `- **Lời khuyên:**` Đề nghị giải pháp phối hợp cụ thể, hợp tác, thiết thực và **cân xứng với nhóm lỗi** (phân biệt nhóm chuyên cần/chuẩn bị bài như đi học muộn, chưa hoàn thành BTVN với nhóm nề nếp trong giờ như nói chuyện riêng, mất tập trung, làm việc riêng, rời chỗ ngồi — VD học sinh học tốt chỉ đi muộn 1 lần thì vừa nhắc nhẹ đúng giờ vừa định hướng tiến độ học tập/dự án). In đậm hành động cụ thể gợi ý cho con/ba mẹ.

4. **Đảm bảo hình thức, độ dài, văn phong và chống trùng lặp:**
   - **Độ dài:** Khoảng 100 đến 300 từ cho mỗi mẫu nhận xét.
   - **Trình bày:** Bắt buộc có dấu gạch đầu dòng (`- `) cho 3 mục, **KHÔNG ghi tên học sinh ở đầu nhận xét**, in đậm 3 tiêu đề đầu mục (`**Điểm mạnh của học viên:**`, `**Điểm cần cải thiện:**`, `**Lời khuyên:**`) và các từ khóa quan trọng trong nội dung. Ngắt dòng tạo khoảng trống rõ ràng giữa 3 mục; chỉ xuống dòng `  + ` cho học sinh có **từ 2 lỗi trở lên** để dễ đọc và thuận tiện gửi qua LMS/Zalo.
   - **Xưng hô:** Xưng "thầy", gọi học sinh là "con", gọi phụ huynh là "ba mẹ" hoặc "gia đình" (không lặp lại tên học sinh ở đầu bài).
   - **Văn phong:** Chuyên nghiệp, gần gũi, ấm áp, chân thành đúng thực tế và có tính xây dựng rõ ràng để phụ huynh nắm đúng tình hình và phối hợp kịp thời cùng thầy.
   - **Chống trùng lặp câu chữ (Anti-Duplication):** Khi nhận xét nhiều học sinh trong cùng một lớp có cùng cấp độ, cùng Top 3, cùng Quick Tags hoặc cùng có `>= 2` lỗi, mỗi học sinh phải có góc tiếp cận, cấu trúc câu mở đầu, câu dẫn và cách diễn đạt riêng gắn với nội dung bài học; tuyệt đối không sao chép nguyên văn câu chữ giữa hai học sinh.

## Định Dạng Đầu Ra Chuẩn

Mỗi mẫu nhận xét bắt buộc tuân thủ bố cục 3 gạch đầu dòng, in đậm và tách dòng rõ ràng như sau (không có dòng tên học sinh ở đầu):

- **Điểm mạnh của học viên:** [Nội dung nhận xét điểm mạnh trung thực, đúng thực lực của con, có **in đậm các kỹ năng/kiến thức/thành tích Top 3 trọng tâm** được diễn đạt tự nhiên...]

- **Điểm cần cải thiện:** [Nếu `0` lỗi: văn xuôi tự nhiên gợi ý chuyên môn/nâng cao. Nếu đúng `1` lỗi: văn xuôi liền mạch nêu rõ và **in đậm** lỗi kèm ngữ cảnh + chính xác số lần nếu có, không dùng `+ `. Nếu `>= 2` lỗi: Câu dẫn ấm áp hợp tác:]
  + [**Lỗi 1 (kèm số lần nếu có)** kèm ngữ cảnh/ảnh hưởng ngắn gọn tới việc học...]
  + [**Lỗi 2 (kèm số lần nếu có)** kèm ngữ cảnh/ảnh hưởng ngắn gọn tới việc học...]

- **Lời khuyên:** [Gợi ý cụ thể, cân xứng để ba mẹ phối hợp cùng con tại nhà, có **in đậm hoạt động ôn tập/rèn luyện chính**...]

## Lưu Ý Quan Trọng

- Tách bạch hoàn toàn phần ghi nhận ở `Điểm mạnh` khỏi phần phản ánh lỗi ở `Điểm cần cải thiện` (không bào chữa lỗi trong mục Điểm mạnh, không khen giả tạo khi học sinh `0 sao` và vi phạm nhiều).
- Không dùng từ ngữ miệt thị nhân cách hoặc phóng đại nặng nề (như `"yếu kém"`, `"lười biếng"`, `"cá biệt"`, `"thường xuyên vi phạm"`, `"luôn luôn vi phạm"`, `"chưa tốt, cần chấn chỉnh ngay"`), nhưng phải nêu **khách quan, đầy đủ 100% các lỗi kỷ luật/nề nếp thực tế** (đi học muộn, chưa làm BTVN, nói chuyện riêng, mất tập trung ghi nhận trong giờ, làm việc riêng, rời khỏi chỗ ngồi) — viết văn xuôi tự nhiên khi có đúng `1` lỗi và liệt kê xuống dòng `+ ` kèm ngữ cảnh ngắn gọn khi có `>= 2` lỗi, luôn giữ nguyên chính xác số lần (`2 lần` hoặc `(2 lần)`); riêng các thẻ Quick Tag góp ý học tập chỉ diễn đạt tự nhiên gắn bài học, không chép nguyên văn tên thẻ làm tiêu đề `+ **...**:`.
- **Bảo vệ PII & AI Sửa Nhanh (`v3.9.49`):** Trước khi gọi Gemini (cả sinh hàng loạt lẫn `mode: "quick_fix"`), luôn ẩn danh tên học sinh mục tiêu, toàn bộ tên bạn cùng lớp, số điện thoại và email. Đề xuất AI sửa nhanh luôn chỉ trả về bản xem trước (không tự ghi đè SQLite) và tự động bị từ chối nếu làm mất lỗi gốc (dù ở dạng văn xuôi 1 lỗi hay gạch `+ ` từ 2 lỗi trở lên), đổi/bịa số lần (`2 lần` / `(2 lần)`), bịa thêm lỗi mới, sửa/xóa dòng điểm Checkpoint, làm lộ mã `STUDENT_XX`/tên bạn khác/SĐT/email, giữ nhãn Quick Tag thô, thêm câu phóng đại tiêu cực hoặc thiếu bất kỳ mục nào trong 3 gạch đầu dòng.
- Tuyệt đối không bỏ sót bất kỳ cấp độ nào trong 5 cấp độ hoặc thiếu cấu trúc 3 gạch đầu dòng in đậm. Học viên vắng buổi thường hoặc đã nghỉ (`isActive = 0`) không bị nhắc thiếu 3 mục.
