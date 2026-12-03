@echo off
chcp 65001 >nul
echo Dang mo cong cu nap Firmware ESP32-S3...
echo Tep Firmware moi bien dich: Firmware_v2.0.3_VIETNAMESE_AI_MCP_bread-compact-wifi-lcd-240x240.bin (tai dia chi 0x0) da duoc TICH CHON SAN!
echo Hay chon ChipType = ESP32-S3 -> OK -> Chon cong COM -> Bam ERASE -> Bam START!
cd /d "%~dp0flash_download_tool_3.9.7"
start "" "flash_download_tool_3.9.7.exe"
