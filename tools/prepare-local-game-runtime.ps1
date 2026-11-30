param([ValidatePattern('^8\.0\.\d+$')][string]$Version = '8.0.34')

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$cache = Join-Path $project '.runtime'
$target = Join-Path $cache 'game-dotnet'
New-Item -ItemType Directory -Path $cache -Force | Out-Null

$metadata = Invoke-RestMethod 'https://builds.dotnet.microsoft.com/dotnet/release-metadata/8.0/releases.json' -TimeoutSec 60
$release = $metadata.releases | Where-Object { $_.'release-version' -eq $Version } | Select-Object -First 1
if (!$release) { throw "Microsoft release metadata does not list .NET $Version." }

foreach ($component in @(
    @{ key = 'runtime'; prefix = 'dotnet-runtime'; file = 'game-dotnet-core-win-x64.zip' },
    @{ key = 'windowsdesktop'; prefix = 'windowsdesktop-runtime'; file = 'game-dotnet-win-x64.zip' }
)) {
    $expected = $component.prefix + '-' + $Version + '-win-x64.zip'
    $publisher = $release.PSObject.Properties[$component.key].Value
    $artifact = $publisher.files | Where-Object {
        $_.rid -eq 'win-x64' -and $_.url.EndsWith('/' + $expected)
    } | Select-Object -First 1
    if (!$artifact -or $artifact.url -notmatch '^https://(builds\.dotnet\.microsoft\.com|download\.visualstudio\.microsoft\.com)/' -or
        $artifact.hash -notmatch '^[0-9a-f]{128}$') { throw "Missing Microsoft metadata for $expected." }
    $archive = Join-Path $cache $component.file
    if (!(Test-Path -LiteralPath $archive -PathType Leaf) -or
        (Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash -ne $artifact.hash) {
        Invoke-WebRequest -Uri $artifact.url -OutFile $archive -UseBasicParsing -TimeoutSec 180
    }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash -ne $artifact.hash) {
        throw "SHA-512 mismatch for $expected."
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $target -Force
}

$runtimes = & (Join-Path $target 'dotnet.exe') --list-runtimes
if ($LASTEXITCODE -ne 0 -or !($runtimes -like "Microsoft.NETCore.App $Version *") -or
    !($runtimes -like "Microsoft.WindowsDesktop.App $Version *")) { throw "Both .NET $Version runtimes must be available." }
$runtimes
