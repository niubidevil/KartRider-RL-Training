param([string]$Python, [switch]$InterpreterOnly)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$project = Split-Path -Parent $PSScriptRoot
$plan = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'downloads.json') -Raw -Encoding UTF8 |
    ConvertFrom-Json).python

function Test-InstallerHash($path) {
    if (![IO.File]::Exists($path)) { return $false }
    $stream = [IO.File]::OpenRead($path)
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') -eq $plan.sha256
    } finally {
        $hash.Dispose()
        $stream.Dispose()
    }
}

if (!$Python) {
    $environment = Join-Path $project $plan.venv
    $existing = Join-Path $environment 'Scripts/python.exe'
    $usable = $false
    if (Test-Path -LiteralPath $existing -PathType Leaf) {
        try {
            & $existing -c "import sys,struct; sys.exit(sys.version_info[:2] != (3,12) or struct.calcsize('P') != 8)" *> $null
            $usable = $LASTEXITCODE -eq 0
        } catch {
            $usable = $false
        }
    }
    if ($usable) {
        $Python = $existing
    } else {
        $target = Join-Path $project $plan.target
        $Python = Join-Path $target 'python.exe'
        if (!(Test-Path -LiteralPath $Python -PathType Leaf)) {
            $cache = Join-Path $project '.runtime/downloads'
            New-Item -ItemType Directory -Path $cache -Force | Out-Null
            $installer = Join-Path $cache "python-$($plan.version)-amd64.exe"
            if (!(Test-InstallerHash $installer)) {
                $temporary = $installer + '.part'
                try {
                    & curl.exe --fail --silent --show-error --location --retry 2 --max-time 180 --output $temporary $plan.url
                    if ($LASTEXITCODE -ne 0 -or !(Test-InstallerHash $temporary)) {
                        throw 'Python 下载安装包失败或 SHA-256 不符。'
                    }
                    Move-Item -LiteralPath $temporary -Destination $installer -Force
                } finally {
                    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
                }
            }
            Write-Output 'Python 安装包 SHA-256 已验证，正在安装到项目运行目录。'
            $setup = Start-Process -FilePath $installer -ArgumentList @(
                '/quiet', 'InstallAllUsers=0', ('TargetDir="' + $target + '"'),
                'Include_launcher=0', 'PrependPath=0', 'Include_test=0', 'Include_doc=0', 'Shortcuts=0'
            ) -Wait -PassThru -WindowStyle Hidden
            if ($setup.ExitCode -ne 0 -or !(Test-Path -LiteralPath $Python -PathType Leaf)) {
                throw "项目内 Python 安装失败，退出码 $($setup.ExitCode)。"
            }
        }
        if ((& $Python --version) -ne ('Python ' + $plan.version) -or $LASTEXITCODE -ne 0) {
            throw '项目内 Python 版本与清单不符。'
        }
    }
}
if ($InterpreterOnly) { Write-Output $Python; return }
& $Python (Join-Path $PSScriptRoot 'setup_runtime.py') python
if ($LASTEXITCODE -ne 0) { throw 'Python 训练依赖下载、安装或验证失败。' }
