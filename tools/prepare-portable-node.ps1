[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $project '.runtime'
$download = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'downloads.json') -Raw -Encoding UTF8 |
    ConvertFrom-Json).node
$localNode = Join-Path $project $download.target
$version = $download.version
$release = "node-$version-win-x64"
$expected = $download.sha256
$archive = Join-Path $runtime ($release + '.zip')

if (!(Test-Path -LiteralPath $localNode)) {
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    if (!(Test-Path -LiteralPath $archive -PathType Leaf) -or
        (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
        Invoke-WebRequest -Uri $download.url -OutFile $archive -UseBasicParsing -TimeoutSec 180
    }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
        throw 'Node.js archive SHA-256 does not match the pinned release.'
    }
    $staging = Join-Path $runtime ('node-setup-' + [Guid]::NewGuid())
    Expand-Archive -LiteralPath $archive -DestinationPath $staging
    $extracted = Join-Path $staging $release
    if (!(Test-Path -LiteralPath (Join-Path $extracted 'node.exe') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $extracted 'node_modules/npm/bin/npm-cli.js') -PathType Leaf)) {
        throw 'The Node.js archive does not contain node.exe and npm.'
    }
    $resolved = (Resolve-Path -LiteralPath $extracted).Path
    if (!$resolved.StartsWith($runtime + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The extracted directory is outside the project runtime.'
    }
    Move-Item -LiteralPath $resolved -Destination $localNode
    Remove-Item -LiteralPath $staging
}

$installed = & (Join-Path $localNode 'node.exe') --version
if ($LASTEXITCODE -ne 0 -or $installed -ne $version -or
    !(Test-Path -LiteralPath (Join-Path $localNode 'node_modules/npm/bin/npm-cli.js') -PathType Leaf)) {
    throw 'The project-local Node.js installation does not match the pinned release.'
}
Write-Output "Project Node.js $installed is ready at $localNode"
