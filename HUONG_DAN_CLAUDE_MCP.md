# Hướng Dẫn Sử Dụng Trọn Gói (Đã Biên Dịch Mới Firmware v2.0.3 Tiếng Việt + AI MCP)

Toàn bộ mã nguồn C++ trong `xiaozhi-esp32-main` đã được **biên dịch mới hoàn toàn bằng ESP-IDF v5.5.6** thành tệp gộp duy nhất:
👉 **`Firmware_v2.0.3_VIETNAMESE_AI_MCP_bread-compact-wifi-lcd-240x240.bin`** (`9.57 MB`, nạp tại địa chỉ `0x0`).

### Điểm nâng cấp đặc biệt trong bản `.bin` v2.0.3 vừa biên dịch:
1. **Giao diện & Âm báo hệ thống 100% Tiếng Việt (`vi-VN`)** cho màn hình `TFT 1.54" ST7789 240x240`.
2. **Tự động dò IP Máy Chủ qua mạng LAN (`UDP Auto-Discovery cổng 8001`)**: Kể cả khi cục phát Wi-Fi nhà bạn đổi địa chỉ IP của máy tính sang số khác mỗi ngày, mạch ESP32-S3 vẫn **tự động tìm thấy máy chủ trên máy tính**, không bao giờ phải nạp lại code hay sửa IP!
3. **Bổ sung công cụ MCP điều khiển GPIO (`self.gpio.set_pin`)**: Ra lệnh bằng giọng nói để bật/tắt các chân trống `GPIO 8, 9, 10, 11, 12, 13, 14, 17, 18` ngoài đèn, âm lượng và độ sáng màn hình.
4. **Máy chủ chạy sẵn AI Miễn Phí (0 cần nhập API Key)** + mô hình nghe giọng nói **Local Whisper Offline** đã tải sẵn trên ổ cứng + mở sẵn cổng nâng cấp **Gemini 2.5 Pro/Flash** & **Claude**.

---

## 2 Bước Duy Nhất Bạn Cần Làm

### Bước 1: Nạp tệp `.bin` v2.0.3 mới vào mạch ESP32-S3
Cắm cáp USB từ mạch ESP32-S3 (cổng UART/COM) vào máy tính, sau đó chọn **1 trong 2 cách**:
- **Cách A (Nạp tự động 1 chạm)**: Nhấp đúp **`NAP_CODE_TU_DONG.bat`** → Công cụ `esptool` sẽ tự dò cổng COM, xoá cấu hình cũ và nạp thẳng tệp `.bin` mới!
- **Cách B (Nạp bằng giao diện Flash Download Tool)**: Nhấp đúp **`MO_TOOL_NAP_CODE.bat`** → Chọn `ChipType = ESP32-S3` → `OK` (tệp `Firmware_v2.0.3_VIETNAMESE_AI_MCP...bin` ở địa chỉ `0x0` đã được tích chọn sẵn!) → Chọn cổng `COM` → bấm **`ERASE`** (chờ báo FINISH) → bấm **`START`**.

*Sau khi nạp xong, dùng điện thoại kết nối Wi-Fi `Xiaozhi-XXXX` do mạch phát ra để chọn Wi-Fi nhà bạn và nhập mật khẩu (không cần cài đặt nâng cao gì thêm!).*

### Bước 2: Bật Máy Chủ AI + MCP và Trò Chuyện
- Nhấp đúp **`CHAY_SERVER_CLAUDE.bat`** trên máy tính (bấm **Allow access** nếu tường lửa Windows hỏi quyền mạng lần đầu).
- Bấm nút **BOOT** (hoặc gọi từ khóa đánh thức) trên mạch ESP32-S3 và sử dụng bình thường!
