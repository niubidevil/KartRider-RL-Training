@echo off
setlocal
pushd "%~dp0.."
if exist "%CD%\.runtime\node\node.exe" set "PATH=%CD%\.runtime\node;%PATH%"
where node.exe >nul 2>&1
if errorlevel 1 (
    start "" "%CD%\web\setup-node.html"
    popd
    exit /b 0
)
if /I "%~1"=="setup" goto setup
if not exist ".runtime\KartSim-main\client\node_modules\vite\dist\node\index.js" goto setup
if not exist "web-sim\node_modules\onnxruntime-web\package.json" goto setup
if not exist ".runtime\KartSim-main\mirror\p3553\track_village_R01.rho" goto setup
for %%F in (".runtime\KartSim-main\mirror\p3553\track_village_R01.rho") do if not "%%~zF"=="1329408" goto setup
node web-sim/server.mjs
goto done
:setup
node web-sim/bootstrap.mjs
:done
popd
