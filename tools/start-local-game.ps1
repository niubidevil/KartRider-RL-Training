$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$game = Join-Path $project 'LocalGame/跑跑卡丁车'
$launcher = Join-Path $game '1启动游戏.exe'
$portable = Join-Path $project '.runtime/game-dotnet'

if (!(Test-Path -LiteralPath $launcher -PathType Leaf)) {
    throw '找不到 LocalGame/跑跑卡丁车/1启动游戏.exe。'
}
if (Test-Path -LiteralPath (Join-Path $portable 'dotnet.exe') -PathType Leaf) {
    $env:DOTNET_ROOT_X64 = $portable
    $env:DOTNET_ROOT = $portable
    Start-Process -FilePath (Join-Path $portable 'dotnet.exe') -ArgumentList 'Launcher.dll' -WorkingDirectory $game -WindowStyle Hidden
} else {
    Start-Process -FilePath $launcher -WorkingDirectory $game
}
