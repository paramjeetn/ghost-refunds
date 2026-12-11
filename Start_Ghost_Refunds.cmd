@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 22.14 or later, then open this file again.
  pause
  exit /b 1
)
node -e "const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<14))process.exit(1)"
if errorlevel 1 (
  echo Ghost Refunds requires Node.js 22.14 or later.
  pause
  exit /b 1
)
node scripts\demo.mjs
if errorlevel 1 pause
