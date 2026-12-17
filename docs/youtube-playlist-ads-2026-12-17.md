# Quảng cáo khi đổi bài trong playlist — 17/12/2026

Playlist kiểm tra: `PL84X3vclw7s7ggolXtKz7H5g89QJifa2h`, bắt đầu từ
`318zTAG7TyE`. Mở trong một tab Chrome của người dùng và chuyển bài bằng link
trong panel playlist, không mở mỗi bài trong một tab mới.

## Tái hiện và nguyên nhân

Extension đang chạy là 0.0.3, JSON filtering bật. Khi chuyển từ bài đầu sang
`s582L3gujnw`, player vào `ad-showing`, media quảng cáo phát hơn 11 giây.

Quan sát các lần chuyển tiếp theo trong cùng tab:

- `/youtubei/v1/get_watch` trả 2.829.480 ký tự, còn
  `[0].playerResponse.adPlacements` sau khi đi qua hook.
- Giới hạn đọc fetch cũ là 2 MiB: phản hồi lớn bị trả nguyên vẹn trước bước lọc.
- Một phản hồi `/get_watch` khác có 71.404 giá trị, sâu 51 cấp; riêng
  `ytInitialData` có 61.754 giá trị. Cả hai vượt ngân sách duyệt cũ 50.000,
  làm bước lọc bỏ cuộc. Đây là giới hạn độc lập với kích thước body.

AppleScript JavaScript chạy trong ngữ cảnh riêng: không dùng việc không thấy
`ytInitialPlayerResponse` hoặc native player methods ở đó để kết luận YouTube
không có dữ liệu. Chẩn đoán dữ liệu trang được lấy bằng script tạm trong MAIN.

## Bản sửa

- Giới hạn body thành 8 MiB, giữ bounded streaming read và cơ chế hủy đọc
  khi vượt giới hạn.
- Ngân sách duyệt thành 250.000 giá trị cho cả copy và in-place; giữ giới hạn
  độ sâu 100 và lập kế hoạch trước khi sửa dữ liệu in-place.
- Không đổi endpoint, nội dung media hoặc playlist. Khi tắt JSON filtering,
  dữ liệu quảng cáo vẫn được trả nguyên theo cài đặt.

## Kiểm thử

- Browser regression mô phỏng phản hồi playlist >2 MiB và >50.000 giá trị,
  chuyển bài lặp lại qua fetch/XHR, giữ media và toàn bộ queue, kiểm tra tắt lọc.
  Test thất bại trước sửa vì còn cả ba trường quảng cáo, đạt sau sửa.
- Unit test kiểm tra playlist lớn qua cả copy/in-place và dữ liệu vượt ngân sách
  mới vẫn bị từ chối mà không sửa một phần nguồn.
- 31/31 unit tests; 33/33 browser tests; format và `git diff --check` đạt.
- Dùng Chrome for Testing sẵn có (cache 1259) qua alias cache tạm vì package
  Playwright tại checkout tìm cache 1248. Không thay đổi dependency/lockfile.

Đã build vào `dist/extension`, reload extension unpacked trong Chrome và reload
riêng tab playlist thử nghiệm. Giữ version 0.0.3; chưa tạo ZIP hoặc commit.

Sau sửa, thử 15 bài liên tiếp (index 6–20), mỗi bài 8 giây trong cùng tab:
không ghi nhận `ad-showing`/`ad-interrupting` trong các mẫu mỗi 500 ms; không còn
ba trường quảng cáo trong player response tại mỗi lần lấy mẫu. Diagnostics cuối:
`fetchChanged=31`, `removedFields=83`, `unsupported=0`. 12/15 mẫu tại mốc 8 giây
đã phát với readyState=4; ba mẫu còn đang tải. Vì vậy lượt thử này xác nhận
đường lọt quảng cáo được sửa trong mẫu thực tế, không chứng minh mọi video đều
khởi động nhanh hoặc mọi quảng cáo tương lai đều bị chặn.

Bằng chứng cục bộ, không đưa vào gói extension:

- `artifacts/youtube-playlist-2026-12-17-before.json`
- `artifacts/youtube-playlist-2026-12-17-after.json`
