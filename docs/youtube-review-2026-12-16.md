# Kiểm tra YouTube — 16/12/2026

## Quảng cáo đầu video xuất hiện không thường xuyên

Đã xác nhận một đường dữ liệu bị bỏ sót: bộ lọc chỉ nhận API `player`, `next`,
`browse`, `get_watch`, chưa nhận `/youtubei/v1/navigation/resolve_url`. Phản hồi
điều hướng có thể mang `endpoint.watchEndpoint.unserializedPrefetchData.playerResponse`
với `adPlacements`, `playerAds`, `adSlots`. Vì dữ liệu được tải trước khi mở video,
lọc riêng `/player` không bao phủ đường này.

Đối chiếu: [uAssets quick-fixes](https://github.com/uBlockOrigin/uAssets/blob/master/filters/quick-fixes.txt)
có bộ lọc riêng cho ba trường quảng cáo trong phản hồi `resolve_url`.

Đã bổ sung endpoint này vào matcher dùng chung cho fetch/XHR. Không đổi dữ liệu
media, video ID, playlist hoặc quy tắc chặn CDN. Browser regression test thất bại
trước sửa, đạt sau sửa; kiểm tra cả giữ dữ liệu phát/queue và tắt JSON filtering.
Đây là lỗ hổng đã chứng minh bằng fixture, chưa chứng minh mọi quảng cáo trong
phiên đăng nhập của người dùng đều đi qua đường này.

## Clip đề xuất tiếp theo chờ tới khi quay lại tab

Người dùng xác nhận clip kế tiếp đã xoay vòng tải, không phải hộp thoại hỏi tiếp
tục xem, và đang dùng autoplay video đề xuất. Luồng xử lý idle hiện có không phải
bằng chứng cho trường hợp này. `YouTubeStartup` chỉ retry khi player phát tín
hiệu interruption và media chưa có metadata; không phải watchdog chung cho tab nền.

Đã thử Chrome for Testing bằng profile tạm, có extension build thật, không đăng
nhập. Chạy Chrome độc lập và kết nối CDP với `noDefaults: true` để tránh focus
emulation của Playwright; kiểm tra `document.visibilityState === 'hidden'` trong
từng mẫu. Chuyển sang video đề xuất bằng API Next của player: video kế tiếp nạp
metadata và phát ngay khi tab vẫn hidden, thời gian tăng từ 3,85 tới 23,87 giây.
Không tái hiện được lỗi trong mẫu đó.

Đã thử thêm autoplay tự nhiên bằng cách để video ngắn chạy hết, không tua hoặc
gọi Next. Sự kiện `ended`, điều hướng, `loadedmetadata` và `playing` của video đề
xuất tiếp theo đều xảy ra khi tab vẫn hidden; từ `ended` tới `playing` khoảng
1,22 giây. Video tiếp tục phát ở các mẫu sau, không cần đưa tab ra trước.
Mẫu này cũng chưa tái hiện lỗi được báo. Kết quả nằm trong
`artifacts/youtube-background-natural-autoplay-check.json` (artifact cục bộ,
không nằm trong gói extension).

Không thay đổi player/scheduler hoặc ép play/reload dựa trên suy đoán. Mẫu profile
tạm không đại diện cho phiên đăng nhập và thời gian nghe nhạc dài của người dùng.

## Kiểm thử bản sửa

- `npm test`: 29/29 đạt.
- Browser suite với extension thật: 32/32 đạt.
- `npm run check`, `git diff --check`, build: đạt.
- Bản build nằm ở `dist/extension`; giữ version 0.0.2, chưa đóng gói ZIP mới.
