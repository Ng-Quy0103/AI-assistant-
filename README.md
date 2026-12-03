# AI-assistant (XiaoZhi ESP32-S3 + Gemini Live)

Trợ lý AI giọng nói trên mạch ESP32-S3 (màn TFT 240x240, mic INMP441, loa MAX98357A), chạy real-time bằng Google Gemini Live, điều khiển phần cứng qua MCP.

## Thành phần
- `xiaozhi-esp32-main/` – firmware ESP32-S3 (ESP-IDF 5.5), giao diện tiếng Việt, tự tìm máy chủ qua UDP 8001.
- `xiaozhi-claude-server/` – máy chủ Node.js: Gemini Live (nói chuyện real-time), phát nhạc, tìm web, huấn luyện kiến thức, Dashboard http://localhost:8000.
- `Firmware_v2.0.3_...bin` – firmware đã biên dịch sẵn (nạp ở địa chỉ 0x0).
- `NAP_CODE_TU_DONG.bat`, `MO_TOOL_NAP_CODE.bat`, `CHAY_SERVER_CLAUDE.bat` – nạp mạch và chạy máy chủ.

## Chạy máy chủ
1. Cài Node.js 20+, vào `xiaozhi-claude-server` chạy `npm install`.
2. Đặt khóa Gemini: tạo file `xiaozhi-claude-server/.env` với dòng `GEMINI_API_KEY=khoa_cua_ban` (hoặc nhập trên Dashboard). **Không đưa khóa lên GitHub.**
3. Chạy `CHAY_SERVER_CLAUDE.bat` (hoặc `npm start`), mở http://localhost:8000.

## Nạp mạch
Cắm USB vào cổng UART, chạy `NAP_CODE_TU_DONG.bat` (chọn đúng cổng COM của mạch).
