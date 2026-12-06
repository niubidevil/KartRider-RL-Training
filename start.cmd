@echo off
setlocal
set "ps=%SystemRoot%\System32\WindowsPowerShell\v1.0"
set "PSModulePath=%ps%\Modules"
"%ps%\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-dashboard.ps1" -OpenBrowser
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
