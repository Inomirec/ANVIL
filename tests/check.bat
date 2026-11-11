@echo off
rem ANVIL checks: processing, montage and command samples.
rem Runs its own test server in a temp folder; your settings and files stay untouched.
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (
  echo .venv not found - run the program setup first.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" -X utf8 tests\check.py %*
echo.
pause
