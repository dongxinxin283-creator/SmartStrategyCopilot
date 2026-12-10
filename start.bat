@echo off
setlocal
cd /d "%~dp0"

echo ============================================
echo   Zhice Copilot - Startup
echo ============================================

REM [1/3] Check Node.js
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js 22+ first.
    echo         https://nodejs.org/
    pause
    exit /b 1
)

REM [2/3] Init database + seed built-in cases
echo [2/3] Initializing database and seed cases...
node server\seed.js

REM [3/3] Start server in a new window, then open browser
echo [3/3] Starting server at http://127.0.0.1:8080 ...
start "Zhice Server" cmd /k "node server\server.js"
echo Waiting for server to be ready...
timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:8080
echo.
echo Server is running in the "Zhice Server" window.
echo Close that window to stop the server.
pause
endlocal
