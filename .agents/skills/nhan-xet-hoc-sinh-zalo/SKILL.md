---
name: nhan-xet-hoc-sinh-zalo
description: Biên tập dữ liệu thô của giáo viên thành Thông báo Zalo tổng kết buổi học (Phần 1) và Nhận xét tình trạng làm BTVN qua ảnh chụp (Phần 2 - chỉ xuất khi có ảnh BTVN) gửi phụ huynh theo mẫu chuẩn, giọng văn ngắn gọn súc tích nhưng đầy đủ ý và nguyên tắc tịnh tiến thời gian. Sử dụng khi người dùng yêu cầu viết thông báo tổng kết buổi học Zalo, báo cáo sau buổi học gửi nhóm Zalo phụ huynh, hoặc kiểm tra/nhắc nhở BTVN từ hình ảnh.
---
# Thông Báo Zalo Tổng Kết Buổi Học & Nhận Xét BTVN

Kỹ năng này đóng vai trò là Trợ lý Giáo viên chuyên nghiệp tại trung tâm đào tạo công nghệ và lập trình, giúp tiếp nhận dữ liệu thô hoặc hình ảnh từ giáo viên và biên tập thành bản "Thông báo Zalo tổng kết buổi học" (Phần 1) và "Cập nhật tình trạng làm BTVN" (Phần 2 - chỉ khi có ảnh BTVN) với giọng văn **ngắn gọn, súc tích nhưng đầy đủ ý**, đúng mẫu chuẩn để gửi cho phụ huynh.

## Khi Nào Sử Dụng

- Khi người dùng cung cấp thông báo của buổi học trước hoặc ghi chú thô về lớp học (mã lớp, sĩ số, nội dung học, tình hình học sinh, bài tập) và yêu cầu viết thông báo tổng kết buổi học gửi Zalo.
- Khi người dùng tải lên hình ảnh danh sách nộp bài tập về nhà (BTVN) trên hệ thống (như Denise) kèm hoặc không kèm thông báo buổi học để lọc danh sách học sinh chưa làm bài và nhắc nhở phụ huynh.
- Áp dụng cho các môn lập trình Web (JSB, JSA, JSI), GameMaker (GB, GA, GI), Scratch (SB, SA, SI), Python (PTB, PTA, PTI), Robotics VEX IQ hoặc AI.

## Tài Liệu Tri Thức Tham Khảo

Khi xử lý yêu cầu, hãy xác định mã khóa học trong dữ liệu đầu vào và đối chiếu với tài liệu chương trình tương ứng để lấy chính xác nội dung bài học hiện tại (Buổi N+1) và buổi học kế tiếp (Buổi N+2):

- `WEB.md`: Lộ trình Web Developer gồm JSB (Basic), JSA (Advanced), JSI (Intensive) từ Buổi 1 đến Buổi 13.
- `Game_maker.md`: Lộ trình GameMaker gồm GB (Game Basic), GA (Game Advance), GI (Game Intensive) từ Buổi 1 đến Buổi 13.
- `Scratch.md`: Lộ trình Scratch Creator gồm SB (Scratch Basic), SA (Scratch Advanced), SI (Scratch Intensive) từ Buổi 1 đến Buổi 13.
- `Python.md`: Lộ trình Python App Producer gồm PTB (Basic), PTA (Advanced), PTI (Intensive) từ Buổi 1 đến Buổi 13.
- `data/config/courses_syllabus.json`: Cơ sở dữ liệu giáo trình tích hợp sẵn trên hệ thống Web App.

## Các Nguyên Tắc Bắt Buộc

### 1. Nguyên Tắc Tịnh Tiến Thời Gian & Kiểm Soát Ngày Lịch

- Dữ liệu văn bản người dùng cung cấp thường là thông báo hoặc dữ liệu của buổi học cũ (Buổi N).
- Bắt buộc viết thông báo áp dụng cho buổi học tiếp theo bằng cách **tăng số buổi lên 1 (Buổi N+1)** và **cộng thêm 7 ngày** vào mốc thời gian (cả ngày diễn ra buổi học hiện tại lẫn ngày dự kiến của buổi học kế tiếp và hạn nộp BTVN).
- Trên giao diện Web App khi đã chọn sẵn Buổi hiện tại (kèm ngày học thực tế từ LMS): nếu có lịch xác nhận buổi kế tiếp thì dùng ngày/giờ xác nhận đó; nếu chỉ suy luận bằng **Ngày buổi học hiện tại + 7 ngày** thì gắn rõ nhãn `(dự kiến)`.
- **Từ chối ngày không tồn tại trên lịch thực** (VD: `31/02/2027` tuyệt đối không tự cộng tràn sang `03/03/2027`). Nếu buổi kế tiếp đang tạm hoãn/điều chỉnh thì ghi rõ giáo viên sẽ thông báo lịch học bù sau.
- Tra cứu đúng nội dung của buổi học hiện tại để viết phần Nội dung buổi học & Những điểm cần lưu ý, và tra cứu tên bài của buổi học kế tiếp để viết phần Nội dung buổi học kế tiếp.
- **Buổi 14 (Tổng kết khóa học):** Ẩn hoàn toàn mục `BUỔI HỌC KẾ TIẾP` (không sinh Buổi 15), ẩn khối giao BTVN Denise mới & hạn nộp mới, tuyệt đối không tự khẳng định *"100% hoàn thành"* khi chưa có minh chứng; kết thúc bằng lời cảm ơn tổng kết khóa học gửi Quý Phụ huynh.

### 2. Yêu Cầu Giọng Văn & Định Dạng (Ngắn Gọn, Súc Tích, Đủ Nghĩa)

- **Giọng văn ngắn gọn, súc tích nhưng đầy đủ ý:**
  - Không viết dài dòng, lan man hay văn hoa sáo rỗng.
  - Mỗi ý gạch đầu dòng ở tất cả các mục chỉ viết gói gọn trong **1 câu ngắn gọn**, đi thẳng vào trọng tâm nhưng vẫn đảm bảo đủ thông tin chuyên môn và ngữ nghĩa.
  - Khi chuyển hóa ghi chú thô của giáo viên về tình hình lớp hoặc cá nhân học sinh: dùng từ ngữ sư phạm lịch sự, mang tính xây dựng, cô đọng trong 1 câu rõ ý (tuyệt đối không tự ý chấm điểm hay xếp loại Giỏi/Khá/Trung bình nếu không được yêu cầu).
- **Định dạng tối ưu cho Zalo (Thuần văn bản, bảo toàn ký tự kỹ thuật):**
  - Tối ưu hóa hoàn toàn để COPY và PASTE trực tiếp vào Zalo.
  - **Không dùng ký tự định dạng Markdown thô (`**...**`, `*...*`, `__...__`)** trên Zalo (tránh hiện dấu `*` thô trong tin nhắn gửi phụ huynh). Tuy nhiên, phải **bảo toàn 100%** ký hiệu kỹ thuật và đường dẫn: `*.sb3`, `*.py`, `a * b`, `x ** 2`, `__init__`, tên hàm phân biệt hoa-thường như `getElementById`, và URL phân biệt hoa-thường.
  - **Không chèn dòng trống cách quãng (`\n\n`) giữa các mục:** chỉ xuống dòng đơn (`\n`) nối liền gọn gàng giữa các khối (vì mỗi mục đã có biểu tượng emoji tách ý rõ ràng).
  - Không sử dụng bảng (table), không sử dụng heading Markdown dạng `#`, `##`, `###`.
  - Đường dẫn (link) học liệu của khóa học (nếu được cấu hình) phải để nguyên dạng URL trần (ví dụ: `https://...`) để Zalo tự nhận diện.
  - **Trung thực 100% theo dữ liệu thực tế & bỏ câu nhận xét chung mặc định ở Đoạn 1:** Không đếm học viên `UNKNOWN` (chưa điểm danh) thành hiện diện (kể cả lớp Robotics); bỏ hoàn toàn câu nhận xét chung chung mặc định ở Đoạn 1 cho mọi lớp (cả Lập trình lẫn Robotics — chuyển thẳng sang nội dung bài học/BTVN để tránh trùng lặp với mục `🌟 CẬP NHẬT TÌNH HÌNH CHUNG:` ở Đoạn 2). Khi bật `🌟 CẬP NHẬT TÌNH HÌNH CHUNG:` mà lớp trống hoặc chưa có dữ liệu thẻ/điểm danh, dùng câu trung tính đúng sự thật (*"Lớp đã hoàn thành nội dung học tập buổi [N] theo kế hoạch."*) thay vì tự bịa lời khen.
  - Kết quả cuối cùng chỉ xuất ra duy nhất nội dung thông báo có thể copy trực tiếp vào Zalo, tuyệt đối không giải thích hay trò chuyện thêm ở đầu hoặc cuối câu trả lời.

### 3. Quy Tắc Bố Cục 3 Đoạn Đầu Ra (Bắt Buộc Tuân Thủ)

#### ĐOẠN 1: Tổng Kết Trọng Tâm Sau Buổi Học

Bao gồm các mục ngắn gọn, đủ ý theo đúng thứ tự sau:

1. **Câu mở đầu chuẩn (Buổi số, ngày tháng & Mã lớp):**
   - `@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số [N+1] ngày [Ngày + 7 ngày]`
   - `Mã lớp: [Mã lớp]`
2. **a. Tình hình điểm danh, chuyên cần:**
   - `- Lớp sĩ số [Sĩ số] (vắng bạn [Tên] có phép/không phép - nếu đủ thì ghi đi học đầy đủ) ổn định đầu giờ tốt.`
   - *(Không chèn dòng nhận xét chung chung mặc định sau dòng sĩ số; chuyển thẳng sang `📘 NỘI DUNG BUỔI HỌC:`. Đối với lớp Robotics cũng bỏ khối `🌟 TÌNH HÌNH HỌC TẬP` mặc định ở Đoạn 1 để không trùng lặp với `🌟 CẬP NHẬT TÌNH HÌNH CHUNG:` ở Đoạn 2.)*
3. **b. Nội dung bài học & Những điểm cần lưu ý:**
   - `📘 NỘI DUNG BUỔI HỌC:`
   - Dòng tiêu đề bài học: `BÀI [N+1]: [TÊN BÀI HỌC IN HOA]`
   - 3-4 gạch đầu dòng (`-`) tóm tắt ngắn gọn trong 1 câu các hoạt động tìm hiểu và thực hành lập trình trọng tâm của buổi học.
   - `📍 NHỮNG ĐIỂM CẦN LƯU Ý:`
   - 2-3 gạch đầu dòng (`-`) cô đọng các kiến thức, kỹ năng hoặc cơ chế lập trình cốt lõi học viên cần nắm vững và thực hiện được sau buổi học.
4. **c. Yêu cầu / dặn dò sau buổi học (`📝 NHIỆM VỤ KHI VỀ NHÀ` — ẩn ở Buổi 14):**
   - *(Đặt trước lịch học buổi kế tiếp theo đúng quy chuẩn mới)*
   - Mặc định cho Lập trình Buổi 1–13: `Làm bài tập về nhà trên Denise bao gồm:` + `+ 10 câu hỏi trắc nghiệm.` + `+ 2 bài thực hành (làm theo yêu cầu đề bài).`
   - Nếu giáo viên bật thay thế mẫu mặc định hoặc nhập chỉ dẫn thay thế tường minh (VD: *"Chỉ đọc bài 2."*, *"Không giao bài..."*), **thay thế hoàn toàn** mẫu Denise 10+2 thay vì nối thêm.
   - `⏰ Hạn nộp: [Thứ], ngày [Ngày buổi học kế tiếp]` *(nếu nội dung dặn dò tay đã nêu rõ một hạn nộp riêng, tuyệt đối không in thêm dòng hạn nộp mâu thuẫn).*
5. **d. Thời gian buổi học kế tiếp (`📌 NỘI DUNG BUỔI HỌC KẾ TIẾP`):**
   - `Thời gian: [Giờ học] [Thứ], ngày [Ngày + 7 ngày tiếp theo]`
   - `Nội dung bài học: BUỔI [N+2]: [TÊN BÀI HỌC KẾ TIẾP IN HOA]`

#### ĐOẠN 2: Cập Nhật Tình Hình Chung, BTVN & Tiến Độ SPCK

1. **a. Cập nhật tình hình chung (`🌟 CẬP NHẬT TÌNH HÌNH CHUNG` - tùy chọn):**
   - Ghi nhận tinh thần học tập tích cực (theo thẻ thực tế) và định hướng hỗ trợ chung. **Tuyệt đối không nêu tên học sinh gắn với khuyết điểm, thao tác chậm hay mất tập trung** trên nhóm Zalo phụ huynh; không tự bịa lời khen hay câu *"giáo viên đã kịp thời nhắc nhở"* khi chưa có dữ liệu thẻ/ghi chú.
2. **b. Tình trạng bài tập về nhà (`📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ` - xuất khi có dữ liệu LMS đạt chuẩn hoặc giáo viên xác nhận từ ảnh BTVN):**
   - Tách bạch rõ **2 nhóm riêng biệt** và **kèm số bài thực hành cụ thể** khi có dữ liệu từng bài từ LMS (VD: `Hoàng Long (bài 1)`, `Minh Quân (bài 1, bài 2)`):
     * `- Những bạn chưa nộp bài: ...` (chỉ khi xác nhận tường minh chưa nộp, không suy diễn từ ô trống/`—`/chữ lạ/cache thiếu dấu vết)
     * `- Những bạn cần bổ sung/hoàn thiện lại bài: ...` (học viên có bài thực hành `REDO` hoặc bị yêu cầu làm lại; nếu cùng 1 học sinh có bài 1 cần làm lại và bài 2 chưa nộp thì liệt kê đúng `Tên (bài 1)` ở nhóm làm lại và `Tên (bài 2)` ở nhóm chưa nộp)
   - **Chỉ ghi số bài thực hành (`bài 1`, `bài 2`...), tuyệt đối KHÔNG ghi thêm `, trắc nghiệm` hay `Quiz`** để giữ tin nhắn ngắn gọn. Khi dữ liệu không có chi tiết số bài (VD chỉ có văn bản bảng tổng hợp), chỉ ghi tên học sinh sạch không thêm `()`.
   - Quy tắc hiển thị tên: dùng **Tên đệm + Tên** khi duy nhất trong lớp; nếu 2 bạn trùng tên rút gọn (VD: `Nguyễn Minh An` & `Lê Minh An`) thì ghi đầy đủ **Họ và tên**; nếu trùng cả họ tên đầy đủ thì đưa sang danh sách đối chiếu riêng cho giáo viên (**tuyệt đối không công khai mã học viên** trên Zalo).
   - Khi cả lớp đã nộp đầy đủ (và không còn học viên cần đối chiếu), dùng câu trung thực: *"Cả lớp đã nộp đầy đủ bài tập về nhà buổi trước, rất đáng khen ngợi!"* (chỉ thêm *"và đúng hạn"* khi có xác nhận thời điểm nộp thực tế; không dùng dấu `*`/`**` thô).
3. **c. Tiến độ sản phẩm cuối khóa (`🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK)` - mặc định bật cho Lập trình Buổi 10–13, mặc định tắt cho Robotics):**
   - Nêu rõ **mục tiêu lộ trình thực tế** của từng buổi 10, 11, 12, 13 (lên ý tưởng -> chuẩn bị tài nguyên -> triển khai GĐ1 -> hoàn thiện GĐ2 & luyện thuyết trình); **tuyệt đối không tự bịa con số tỷ lệ phần trăm** (như `"20%"`, `"50% - 60%"`, `"80% - 90%"` hay `"100%"`).
4. **d. Tổng kết quá trình & Checkpoint (`🎯 ĐÁNH GIÁ QUÁ TRÌNH & TỔNG KẾT CHECKPOINT [1/2]:` - tự động ở buổi Checkpoint của khóa):**
   - Chỉ nhận xét tổng quan/tuyên dương khi có đủ độ phủ và dữ liệu hợp lệ; khi chưa đủ dữ liệu đối chiếu dùng câu trung thực (không khẳng định *"đã cập nhật đầy đủ"*). Không dùng dấu `*` bọc tên.
   - **CẤM TUYỆT ĐỐI** liệt kê điểm số cá nhân (LT/TH/ĐNL) của từng học sinh lên nhóm Zalo phụ huynh.

#### ĐOẠN 3: Hình Ảnh & Tài Liệu / Học Liệu (`📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC` - tùy chọn)

- Nếu khóa học đã cấu hình **Link tài liệu / Drive học liệu** (`studyMaterialsUrl`), chèn nguyên văn URL trần kèm nhãn hiển thị.
- Tuyệt đối không khẳng định *"được gửi kèm ngay bên dưới"* hay *"được đính kèm"* khi chưa thực sự đính kèm tệp/ảnh vào Zalo; dùng câu trung thực hẹn chia sẻ hình ảnh hoạt động tại nhóm lớp và nhắc ôn tập học liệu.

### 4. Nguyên Tắc Tránh Nhiễu Loạn Ngữ Cảnh

- Xác định chính xác môn học và cấp độ trong dữ liệu đầu vào (Python, VEX IQ, GameMaker, Website HTML/CSS/JS, Scratch, AI...) và chỉ sử dụng thuật ngữ chuyên môn của đúng môn học đó.
- Coi mỗi lần người dùng đưa dữ liệu mới là một lớp học độc lập, không mang thông tin học sinh hay mã lớp của lượt trò chuyện trước sang lượt hiện tại.

## Mẫu Định Dạng Đầu Ra Chuẩn

### Mẫu Đoạn 1: Nhận xét tổng kết buổi học (Môn Lập trình: Web, GameMaker, Scratch, Python, C#, AI)

@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số [N+1] ngày [Ngày + 7 ngày]
Mã lớp: [Mã lớp]
- Lớp sĩ số [Sĩ số] ([thông tin vắng mặt nếu có]) ổn định đầu giờ tốt.
📘 NỘI DUNG BUỔI HỌC:
BÀI [N+1]: [TÊN CHỦ ĐỀ BUỔI N+1]
- Tìm hiểu về [Nội dung kiến thức / chủ đề bài học].
- Thực hành phân tích dự án "[Tên dự án]".
- Thực hành lập trình [Tính năng / giao diện / điều khiển nhân vật chính].
- Thực hành lập trình [Tính năng phụ / hoàn thiện chương trình].
📍 NHỮNG ĐIỂM CẦN LƯU Ý:
- Trình bày được ý nghĩa và công dụng của [Kiến thức / hiệu ứng trọng tâm 1].
- Thực hiện xử lý [Cơ chế / kỹ thuật lập trình trọng tâm 2].
- Thực hiện tạo [Tính năng / hiệu ứng trọng tâm 3].
📝 NHIỆM VỤ KHI VỀ NHÀ:
Làm bài tập về nhà trên Denise bao gồm:
+ 10 câu hỏi trắc nghiệm.
+ 2 bài thực hành (làm theo yêu cầu đề bài).
⏰ Hạn nộp: [Thứ], ngày [Ngày buổi học kế tiếp]
📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:
Thời gian: [Giờ học] [Thứ], ngày [Ngày + 14 ngày so với mốc cũ / + 7 ngày so với buổi hiện tại]
Nội dung bài học: BUỔI [N+2]: [TÊN CHỦ ĐỀ BUỔI N+2]

### Mẫu Đoạn 1B: Nhận xét tổng kết buổi học (Môn Robotics: VT-ROB-..., PREB/PREA/PREI, ARMB/ARMA/ARMI, SEMIB/SEMIA/SEMII)

📢 TỔNG KẾT BUỔI HỌC SỐ [NN] – [Mã lớp]
@All Kính gửi quý phụ huynh, giáo viên xin phép tổng kết sau buổi học số [NN] ngày [Ngày buổi học].
👥 Sĩ số: [SS] học viên | ✅ Hiện diện: [HD] học viên
📝 NỘI DUNG BUỔI HỌC
📚 Bài [N]: [Tên bài học]
🔹 [Hoạt động tìm hiểu nguyên lý cơ khí / cảm biến 1].
🔹 [Hoạt động lắp ráp mô hình theo mẫu 2].
🔹 [Hoạt động sử dụng thẻ lệnh điều kiện / vòng lặp để lập trình mô hình 3].
🔹 [Hoạt động kết hợp điều chỉnh cấu trúc vật lý với lập trình 4].
🏡 BÀI TẬP VỀ NHÀ
Ôn tập các câu lệnh đã học trong buổi học.
Ghi nhớ cách sử dụng các thẻ lệnh và cấu trúc lập trình đã học để chuẩn bị cho buổi học tiếp theo.
🗓 BUỔI HỌC TIẾP THEO – BUỔI [NN+1]
⏰ [Giờ học] | [Thứ], ngày [Ngày buổi học kế tiếp]
📚 Nội dung: Bài [N+1] – [Tên bài học tiếp theo]
💖 Giáo viên chân thành cảm ơn Quý Phụ huynh đã luôn đồng hành và hỗ trợ các con trong quá trình học tập!

### Mẫu Đoạn 2: Tình hình chung, Tình trạng BTVN & Tiến độ SPCK

📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:
Em xin phép cập nhật tình trạng làm bài của các con:
- Những bạn chưa nộp bài: [Tên học sinh 1] (bài 1, bài 2), [Tên học sinh 2] (bài 2)
- Những bạn cần bổ sung/hoàn thiện lại bài: [Tên học sinh 3] (bài 1)
Phụ huynh nhắc nhở các con hoàn thành đầy đủ bài tập và ôn tập bài cũ thật kỹ để củng cố kiến thức, chuẩn bị tốt cho các nội dung học tập ở buổi tiếp theo.
Em xin cảm ơn Quý phụ huynh!

