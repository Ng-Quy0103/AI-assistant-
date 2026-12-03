@echo off
chcp 65001 >nul
title Cap Nhat Nhanh Firmware v2.0.3 (Giu Nguyen Wi-Fi Da Luu!)

echo ======================================================================
echo   CAP NHAT NHANH FIRMWARE V2.0.3 (DA SUA MIC I2S + GIU NGUYEN WI-FI)
echo ======================================================================
echo Hay cam cap USB tu mach ESP32-S3 vao may tinh!
echo.

set "ESP_PY=C:\Espressif\tools\python\v5.5.6\venv\Scripts\python.exe"
set "APP_BIN=%~dp0xiaozhi-esp32-main\build\xiaozhi.bin"
set "FULL_BIN=%~dp0Firmware_v2.0.3_VIETNAMESE_AI_MCP_bread-compact-wifi-lcd-240x240.bin"

if not exist "%ESP_PY%" (
    call "%~dp0MO_TOOL_NAP_CODE.bat"
    exit /b 0
)

if exist "%APP_BIN%" (
    echo Dang nap nhanh phan vung ung dung 0x20000 - chi mat ~5 giay va GIU NGUYEN Wi-Fi nha ban!
    "%ESP_PY%" -m esptool --chip esp32s3 -b 921600 --before default_reset --after hard_reset write_flash --flash_mode dio --flash_freq 80m --flash_size 16MB 0x20000 "%APP_BIN%"
) else (
    "%ESP_PY%" -m esptool --chip esp32s3 -b 460800 --before default_reset --after hard_reset write_flash --flash_mode dio --flash_freq 80m --flash_size 16MB 0x0 "%FULL_BIN%"
)

echo.
if %errorlevel% equ 0 (
    echo [THANH CONG 100%%] Mach ESP32-S3 da khoi dong lai voi Mic I2S moi va tu vao thang Wi-Fi cu!
) else (
    echo [LUU Y] Hay kiem tra day cap USB cam dung cong UART/COM (hoac giu BOOT + bam RST roi chay lai).
)
pause
