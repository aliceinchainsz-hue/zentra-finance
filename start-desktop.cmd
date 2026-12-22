@echo off
setlocal
cd /d "%~dp0"
set "NODEEXE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODEEXE%" (
  echo Zentra Finance: Node.js 24.15 veya daha yeni bir 24.x gerekiyor. Veri dosyasi acilmadi.
  pause
  exit /b 78
)
"%NODEEXE%" "%~dp0scripts\desktop-launch.mjs" "%~1" "%~2"
set "exitcode=%errorlevel%"
if not "%exitcode%"=="0" pause
exit /b %exitcode%
