@echo off
setlocal
cd /d "%~dp0"

if not exist ".env" (
    echo  [!] Missing .env - copy .env.example to .env and fill in TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo Installing dependencies...
    call npm install || goto :fatal
    echo Installing Playwright Chromium for the QA scripts...
    call npx playwright install chromium
)

echo.
echo  =======================================
echo    tsetsobot - AI Dev Team
echo  =======================================
echo.

:: Auto-restart loop. The bot exits 0 on an intentional stop (Ctrl+C) and
:: non-zero on a crash or fatal polling error; only crashes are restarted, so
:: a remote owner does not lose access when something goes wrong.
:run
call npm start
if %ERRORLEVEL% EQU 0 goto :end
echo.
echo  [!] Bot exited with code %ERRORLEVEL%. Restarting in 10 seconds (Ctrl+C to cancel)...
timeout /t 10 /nobreak >nul
goto :run

:fatal
echo  [!] npm install failed.
pause
exit /b 1

:end
echo Bot stopped.
pause
