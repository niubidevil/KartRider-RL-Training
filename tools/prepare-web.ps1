param(
    [switch]$Offline,
    [switch]$AllAssets
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$project = Split-Path -Parent $PSScriptRoot
$plan = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'downloads.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$runtime = Join-Path $project '.runtime'
$snapshot = Join-Path $project $plan.kartsim.target
$mirror = Join-Path $snapshot 'mirror'
$marker = Join-Path $snapshot '.prepared-archive'
$node = Join-Path (Join-Path $project $plan.node.target) 'node.exe'
if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if (!$command) { throw '请先运行 tools/prepare-portable-node.ps1。' }
    $node = $command.Source
}
$npm = Join-Path (Split-Path -Parent $node) 'node_modules/npm/bin/npm-cli.js'

function Check-Hash($path, $expected) {
    if (![IO.File]::Exists($path)) { return $false }
    $stream = [IO.File]::OpenRead($path)
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') -eq $expected
    } finally {
        $hash.Dispose()
        $stream.Dispose()
    }
}

$manifest = Join-Path $mirror $plan.p3553.manifest
$index = Join-Path $mirror $plan.p3553.index
$prepared = (Test-Path -LiteralPath $marker -PathType Leaf) -and
    ((Get-Content -LiteralPath $marker -Raw -Encoding ASCII).Trim() -in @($plan.kartsim.commit, $plan.kartsim.referenceSha256)) -and
    (Test-Path -LiteralPath (Join-Path $snapshot 'client/index.html') -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $snapshot 'client/src/generated/vehicle.js') -PathType Leaf) -and
    (Check-Hash $manifest $plan.p3553.manifestSha256) -and
    (Check-Hash $index $plan.p3553.indexSha256)

if (!$prepared) {
    $reference = Join-Path $project '参考资料/KartSim-main.zip'
    $cache = Join-Path $runtime 'downloads'
    New-Item -ItemType Directory -Path $cache -Force | Out-Null
    $archive = Join-Path $cache ('KartSim-' + $plan.kartsim.commit + '.zip')
    if (Check-Hash $reference $plan.kartsim.referenceSha256) {
        $archive = $reference
        $prefix = 'KartSim-main/'
    } else {
        $prefix = 'KartSim-' + $plan.kartsim.commit + '/'
        if (!(Check-Hash $archive $plan.kartsim.sha256)) {
            if ($Offline) { throw '缺少已校验的 KartSim 源码包，请联网准备。' }
            $temporary = $archive + '.part'
            try {
                Write-Output '正在下载固定提交的 KartSim 源码包。'
                & curl.exe --fail --silent --show-error --location --retry 2 --max-time 600 --output $temporary $plan.kartsim.url
                if ($LASTEXITCODE -ne 0 -or !(Check-Hash $temporary $plan.kartsim.sha256)) {
                    throw 'KartSim 下载失败或 SHA-256 与清单不符。'
                }
                Move-Item -LiteralPath $temporary -Destination $archive -Force
            } finally {
                if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
            }
        }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        $safePrefix = [IO.Path]::GetFullPath($snapshot) + [IO.Path]::DirectorySeparatorChar
        foreach ($entry in $zip.Entries) {
            if (!$entry.Name -or !$entry.FullName.StartsWith($prefix, [StringComparison]::Ordinal)) { continue }
            $relative = $entry.FullName.Substring($prefix.Length)
            if ($relative -notmatch '^(client|mirror)/' -or $relative.StartsWith('mirror/p3553/')) { continue }
            $output = [IO.Path]::GetFullPath((Join-Path $snapshot $relative))
            if (!$output.StartsWith($safePrefix, [StringComparison]::OrdinalIgnoreCase)) {
                throw "归档路径超出运行目录 $($entry.FullName)"
            }
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($output)) | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $output, $true)
        }
    } finally {
        $zip.Dispose()
    }
    if (!(Check-Hash $manifest $plan.p3553.manifestSha256) -or !(Check-Hash $index $plan.p3553.indexSha256)) {
        throw 'KartSim 资源清单或索引 SHA-256 不符。'
    }
    Set-Content -LiteralPath $marker -Value $plan.kartsim.commit -Encoding ASCII
}
Write-Output 'KartSim 资源清单与索引 SHA-256 已通过校验。'

foreach ($dependency in $plan.npm) {
    $package = Join-Path $project $dependency.project
    if (!(Check-Hash (Join-Path $package 'package-lock.json') $dependency.lockSha256)) {
        throw "npm 锁文件 SHA-256 不符 $($dependency.project)"
    }
    $probes = @($dependency.probe)
    if ($dependency.project -eq "$($plan.kartsim.target)/client") {
        $probes += 'node_modules/vite/dist/node/index.js', 'node_modules/tsx/dist/esm/api/index.mjs'
    }
    $missing = { $probes | Where-Object { !(Test-Path -LiteralPath (Join-Path $package $_) -PathType Leaf) } }
    if (& $missing) {
        if ($Offline) { throw "缺少 npm 依赖 $($dependency.project)，请联网安装。" }
        if (!(Test-Path -LiteralPath $npm -PathType Leaf)) { throw '当前 Node.js 缺少 npm，请准备项目内 Node.js。' }
        & $node $npm --prefix $package ci --ignore-scripts --no-audit --no-fund --cache (Join-Path $runtime 'npm-cache')
        if ($LASTEXITCODE -ne 0 -or (& $missing)) {
            throw "npm 依赖准备失败 $($dependency.project)"
        }
    }
}

$revision = $plan.kartsim.defaultCommit
$stamp = Join-Path $runtime "game-versions/$revision/.ppkdc-compatible"
if (!(Test-Path -LiteralPath $stamp -PathType Leaf) -or
    (Get-Content -LiteralPath $stamp -Raw -Encoding ASCII) -ne $plan.kartsim.defaultSha256) {
    $archive = Join-Path $runtime "downloads/KartSim-$revision.zip"
    if ($Offline -and !(Check-Hash $archive $plan.kartsim.defaultSha256)) {
        throw '缺少已校验的默认 KartSim 版本源码包，请联网准备。'
    }
    $python = & (Join-Path $PSScriptRoot 'prepare-training.ps1') -Python $env:PPKDC_SETUP_PYTHON -InterpreterOnly | Select-Object -Last 1
    $installArguments = @((Join-Path $PSScriptRoot 'install-game-version.py'), $revision)
    if (Check-Hash $archive $plan.kartsim.defaultSha256) { $installArguments += $archive }
    & $python @installArguments
    if ($LASTEXITCODE -ne 0) { throw '默认 KartSim 游戏端安装或兼容检查失败。' }
}

$arguments = @((Join-Path $PSScriptRoot 'check-kartsim-assets.mjs'))
if (!$Offline) { $arguments += '--fetch-upstream' }
if (!$AllAssets) { $arguments += '--default-only' }
& $node @arguments
if ($LASTEXITCODE -ne 0) { throw 'p3553 资源缺失、下载失败或完整性校验未通过。' }
Write-Output 'KartSim 与网页依赖准备完成。'
