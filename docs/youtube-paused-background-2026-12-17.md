# YouTube dừng ở tab nền — 17/12/2026

Kiểm tra trực tiếp tab YouTube đang mở trong Chrome của người dùng. Đọc DOM bằng
AppleScript trước khi chọn tab; không gọi play, reload hoặc Next trong giai đoạn
thu thập ban đầu. Chrome không bật cổng remote debugging.

## Trạng thái quan sát được

- Tab `hidden`, không có focus. Player chính `#movie_player` có `paused=true`,
  `currentTime=0`, `readyState=0`, `networkState=0`, không có buffer; class gồm
  `paused-mode buffering-mode unstarted-mode`.
- Có hộp thoại `Video paused. Continue watching?`. Mẫu đầu thấy một dialog hiện;
  mẫu sau dialog đã `display:none`, nhưng player chính vẫn chưa phát.
- Video thứ hai có metadata, dừng ở 2,478791 giây, thuộc
  `#inline-preview-player`: đây là video xem trước, không phải clip chính.
  Không dùng trạng thái readyState=4 của nó để kết luận clip chính đã tải xong.
- Diagnostics của extension trong tab báo **0.0.2**, hooks fetch/XHR/initial bật,
  `startupRecoveries=6`. Checkout/build hiện tại là 0.0.3; build không tự cập nhật
  content script trong trang đang mở.

## Đối chiếu khi chọn tab

Sau khi lưu trạng thái lỗi, gắn listener ghi visibility và media events rồi chọn
YouTube một lần. Không bấm nút phát hoặc xác nhận hộp thoại.

| Sự kiện | Thời gian tính từ visible |
| --- | --- |
| visibilitychange: visible | 0 ms |
| play, waiting | 111 ms |
| emptied, play | 144 ms |
| loadstart | 158 ms |
| loadedmetadata | 192 ms |
| canplay, playing | 208 ms |
| yt-close-popup-action | 413 ms |

Mẫu sau đó lại là `hidden`, clip chính vẫn phát ở giây 12,179 và readyState=4.
Đã trả Chrome về tab ban đầu. Có ghi nhận một lần chuyển hidden trước mẫu đọc;
không suy diễn nguồn của lần chuyển đó.

## Kết luận và giới hạn

Đã xác nhận lỗi trên phiên thật: player chính bị giữ ở trạng thái chưa khởi động
trong tab nền, tự tiếp tục ngay khi visible. Dialog idle xuất hiện trong cùng
phiên; chỉ ẩn/đóng UI chưa chứng minh vòng đời tiếp tục phát đã hoàn tất khi ẩn.
Chưa có call stack hoặc trace lúc bắt đầu lỗi để quy trách nhiệm cho một hàm cụ
thể, hoặc phân biệt hoàn toàn deferred idle handling và khởi động autoplay.

Một thử nghiệm sửa chọn video đã được bỏ sau khi nhận ra player thứ hai là
inline preview. Không giữ thay đổi mã nguồn hay test từ giả thuyết đó. Thử gọi
play có điều kiện trên video ở giây 2,478791 đã **bỏ qua**, không thực thi play.
Không reload extension hoặc trang YouTube, không đổi cài đặt.

Bằng chứng cục bộ (không nằm trong gói extension):

- `artifacts/youtube-paused-background-2026-12-17-before.json`
- `artifacts/youtube-paused-background-2026-12-17-trace-before.json`
- `artifacts/youtube-paused-background-2026-12-17-trace-after.json`
