@echo off
rem Opens the NightShift app in the browser. A second double-click opens the running app again.
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo NightShift needs Node.js. Ask someone who knows computers to follow "How to run it" in README.md.
  pause
  exit /b 1
)
if not exist "dist\main.js" (
  echo NightShift is not built yet. Ask someone who knows computers to follow "How to run it" in README.md.
  pause
  exit /b 1
)
start "" "%SystemRoot%\System32\conhost.exe" --headless node.exe "%~dp0dist\main.js" app
