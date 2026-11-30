param([switch]$Setup)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$portable = Join-Path $project '.runtime\node'
if (Test-Path -LiteralPath (Join-Path $portable 'node.exe') -PathType Leaf) {
    $env:PATH = $portable + [IO.Path]::PathSeparator + $env:PATH
}
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (!$node) {
    $port = 8792
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
    $listener.Start()
    Write-Output "缺少 Node.js，环境页 http://127.0.0.1:$port/"
    try {
        while ($true) {
            $client = $listener.AcceptTcpClient()
            try {
                $client.ReceiveTimeout = 1500
                $stream = $client.GetStream()
                $reader = [IO.StreamReader]::new($stream)
                if (!$reader.ReadLine()) { continue }
                $header = $reader.ReadLine()
                while ($header) { $header = $reader.ReadLine() }
                $available = Get-Command node.exe -ErrorAction SilentlyContinue
                $result = if ($available) { 'Node.js 已可用。关闭这个窗口，再运行启动脚本。' } else {
                    '缺少 Node.js。安装 Node.js 24 或更新的 LTS 版本，重新打开 PowerShell 后启动。'
                }
                $body = [Text.Encoding]::UTF8.GetBytes(
                    "<!doctype html><meta charset=utf-8><title>训练环境准备</title><main><h1>训练环境准备</h1><p>$result</p><p><a href='https://nodejs.org/zh-cn/download'>Node.js 安装入口</a></p><p><a href='/'>复检</a></p></main>"
                )
                $headers = @('HTTP/1.1 200 OK', 'Content-Type: text/html; charset=utf-8',
                    "Content-Length: $($body.Length)", 'Connection: close', '', '')
                $head = [Text.Encoding]::ASCII.GetBytes($headers -join [Environment]::NewLine)
                $stream.Write($head, 0, $head.Length)
                $stream.Write($body, 0, $body.Length)
            } catch [IO.IOException] {
            } finally {
                $client.Dispose()
            }
        }
    } finally {
        $listener.Stop()
    }
    return
}

$vite = Join-Path $project '.runtime\KartSim-main\client\node_modules\vite\dist\node\index.js'
$track = Join-Path $project '.runtime\KartSim-main\mirror\p3553\track_village_R01.rho'
$ort = Join-Path $project 'web-sim\node_modules\onnxruntime-web\package.json'
$simulatorReady = (Test-Path -LiteralPath $vite -PathType Leaf) -and (Test-Path -LiteralPath $ort -PathType Leaf) -and
    (Test-Path -LiteralPath $track -PathType Leaf) -and (Get-Item -LiteralPath $track).Length -eq 1329408
$entry = if ($Setup -or !$simulatorReady) { 'web-sim/bootstrap.mjs' } else { 'web-sim/server.mjs' }
Push-Location -LiteralPath $project
try {
    & $node.Source $entry
} finally {
    Pop-Location
}
