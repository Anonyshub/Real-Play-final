@echo off
echo Real Play - Public Hosting (Outside WiFi)
echo ========================================
echo This will expose your local backend (E:\PlayClashClone) to public internet for free
echo So players outside your WiFi can use website and app.
echo.
echo Option 1: localtunnel (free, no signup, instant)
echo Option 2: Deploy to Render (free, permanent)
echo.
echo Starting backend if not running...
tasklist | findstr /i "node.exe" >nul
if %errorlevel% neq 0 (
  start /B node backend\server.js
  echo Backend started at http://localhost:3000
  timeout /t 3 >nul
) else (
  echo Backend already running
)
echo.
echo Choose public method:
echo [1] localtunnel - https://realplay.loca.lt (quick, free, no signup)
echo [2] Show Render deploy guide
set /p choice="Enter 1 or 2: "
if "%choice%"=="1" goto localtunnel
if "%choice%"=="2" goto render
:localtunnel
echo.
echo Installing localtunnel...
call npx --yes localtunnel --port 3000 --subdomain realplay%random%
echo.
echo If you want fixed subdomain, run: npx localtunnel --port 3000 --subdomain realplay31
echo Then update APK HOME_URL to that https URL and rebuild.
echo.
pause
exit /b

:render
echo.
echo Render.com Free Hosting (permanent, 750 hrs/mo, no card):
echo 1. Push E:\PlayClashClone to GitHub
echo 2. Go to https://render.com -> New Web Service -> Connect GitHub repo
echo 3. Build Command: npm install
echo 4. Start Command: node backend/server.js
echo 5. Add env var PORT=3000
echo 6. Deploy -> you get https://realplay.onrender.com
echo 7. Update android-user MainActivity HOME_URL to https://realplay.onrender.com/user/ and rebuild APK
echo.
echo See HOSTING.md for details
pause
