@echo off
setlocal
cd /d "%~dp0"
where.exe node >nul 2>nul || exit /b 78
node "%~dp0scripts\desktop-launch.mjs" "%~1" "%~2"
set "exitcode=%errorlevel%"
if not "%exitcode%"=="0" pause
exit /b %exitcode%
