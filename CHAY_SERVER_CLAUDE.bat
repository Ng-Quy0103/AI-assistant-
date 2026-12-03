@echo off
chcp 65001 >nul
title XiaoZhi ESP32 - Claude AI + MCP Server

echo ======================================================================
echo   KHOI DONG MAY CHU XIAOZHI CLAUDE AI + MCP (PORT 8000)
echo ======================================================================

set "NODE_EXE=E:\D\node_js\node.exe"
if not exist "%NODE_EXE%" (
    where node >nul 2>nul
    if %errorlevel% equ 0 (
        set "NODE_EXE=node"
    ) else (
        echo [LOI] Khong tim thay Node.js tren may tinh!
        pause
        exit /b 1
    )
)

set "PATH=E:\D\node_js;%PATH%"
cd /d "%~dp0xiaozhi-claude-server"

:: Tu dong mo trinh duyet Web Quan tri sau 2 giay
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:8000"

"%NODE_EXE%" src/index.js
pause
