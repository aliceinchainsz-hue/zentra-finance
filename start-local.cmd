@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 goto missing_project
if not exist "scripts\launch.mjs" goto missing_project
"%SystemRoot%\System32\where.exe" node >nul 2>nul
if errorlevel 1 goto missing_node
node scripts/launch.mjs
set "zentra_exit=%ERRORLEVEL%"
pause
exit /b %zentra_exit%
:missing_project
echo Zentra Finance: uygulama klasoru veya baslatma dosyasi bulunamadi. Paketi ayri bir klasore tekrar cikarin.
pause
exit /b 72
:missing_node
echo Zentra Finance: Node.js bulunamadi. Node.js 24.15.0 veya daha yeni 24.x gerekir. Veri dosyasi acilmadi.
pause
exit /b 78
