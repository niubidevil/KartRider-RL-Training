param([switch]$Setup, [switch]$OpenBrowser)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$portable = Join-Path $project '.runtime\node'
if ($OpenBrowser -and !(Test-Path -LiteralPath (Join-Path $portable 'node.exe') -PathType Leaf)) {
    & (Join-Path $PSScriptRoot 'prepare-portable-node.ps1')
}
if (Test-Path -LiteralPath (Join-Path $portable 'node.exe') -PathType Leaf) {
    $env:PATH = $portable + [IO.Path]::PathSeparator + $env:PATH
}
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (!$node) {
    $port = if ($env:PPKDC_SETUP_PORT) { [int]$env:PPKDC_SETUP_PORT } else { 8792 }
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
                $requestLine = $reader.ReadLine()
                if (!$requestLine) { continue }
                $header = $reader.ReadLine()
                while ($header) { $header = $reader.ReadLine() }
                $isStyle = $requestLine -match '^GET /style\.css HTTP/'
                $contentType = if ($isStyle) { 'text/css' } else { 'text/html' }
                if ($isStyle) {
                    $body = [IO.File]::ReadAllBytes((Join-Path $project 'web/style.css'))
                } else {
                    $page = [IO.File]::ReadAllText((Join-Path $project 'web/setup-node.html'))
                    $page = $page.Replace('id="node-check" hidden', 'id="node-check"')
                    if ((Get-Command node.exe -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath (Join-Path $portable 'node.exe'))) {
                        $page = $page.Replace('需要安装 Node.js</h1>', 'Node.js 已就绪</h1>')
                        $page = $page.Replace('启动器没有找到可用的 Node.js。', '现在可以关闭环境页并重新运行启动器。')
                    }
                    $body = [Text.Encoding]::UTF8.GetBytes($page)
                }
                $headers = @('HTTP/1.1 200 OK', "Content-Type: $contentType; charset=utf-8",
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

$simulatorFiles = @(
    '.runtime\KartSim-main\client\node_modules\vite\dist\node\index.js'
    '.runtime\KartSim-main\client\node_modules\tsx\dist\esm\api\index.mjs'
    '.runtime\KartSim-main\client\src\generated\vehicle.js'
    '.runtime\KartSim-main\client\index.html'
    '.runtime\KartSim-main\mirror\__p3553\archive-index'
    '.runtime\KartSim-main\mirror\__p3553\resources'
    'web-sim\node_modules\onnxruntime-web\package.json'
)
$simulatorReady = !($simulatorFiles | Where-Object { !(Test-Path -LiteralPath (Join-Path $project $_) -PathType Leaf) })
Push-Location -LiteralPath $project
try {
    if ($simulatorReady -and !$Setup) {
        & $node.Source --input-type=module -e "import { isGameVersionReady } from './web-sim/game-version.mjs'; process.exitCode = isGameVersionReady() ? 0 : 1;"
        $simulatorReady = $LASTEXITCODE -eq 0
    }
    $entry = if ($Setup -or !$simulatorReady) { 'web-sim/bootstrap.mjs' } else { 'web-sim/server.mjs' }
    if ($OpenBrowser) { & $node.Source 'web-sim/launch-dashboard.mjs' $entry }
    else { & $node.Source $entry }
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
