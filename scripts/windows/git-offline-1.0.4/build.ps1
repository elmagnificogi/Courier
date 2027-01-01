param([string]$OutputDirectory = (Join-Path $PSScriptRoot '..\..\..\artifacts\offline'))
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$tag = 'refs/tags/v1.0.4'
$target = 'b3df6739a144baf891fe98c602eb76e4ea193367'
$first = '9087809dd5ff0ca87bc558f700581258ddaf82c0'
if ((git -C $repo rev-parse --verify $tag) -ne $target) { throw 'Missing or unexpected v1.0.4 tag.' }

$out = [IO.Directory]::CreateDirectory($OutputDirectory).FullName
$zip = Join-Path $out 'Courier-Git-1.0.2-to-1.0.4.zip'
if (Test-Path -LiteralPath $zip) { throw "Already exists: $zip" }
$stage = [IO.Directory]::CreateDirectory((Join-Path $out ([guid]::NewGuid().ToString('N')))).FullName
$bundle = Join-Path $stage 'Courier-v1.0.4.bundle'
git -C $repo bundle create $bundle $tag "^$first"
if ($LASTEXITCODE) { throw 'Could not build the incremental Git bundle.' }
git -C $repo bundle verify $bundle
if ($LASTEXITCODE) { throw 'Git bundle verification failed.' }

# The pack bytes can vary across Git versions. Pin this build in the offline checker.
$hash = (Get-FileHash -LiteralPath $bundle -Algorithm SHA256).Hash.ToLowerInvariant()
$script = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'upgrade.cjs') -Raw -Encoding UTF8
if (!$script.Contains('__BUNDLE_SHA256__')) { throw 'Missing bundle digest placeholder.' }
[IO.File]::WriteAllText((Join-Path $stage 'upgrade.cjs'), $script.Replace('__BUNDLE_SHA256__', $hash))
$launcher = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'launcher.cmd') -Raw -Encoding ASCII
foreach ($mode in 'Check','Update') {
    $cmd = $launcher.Replace('__MODE__', $mode.ToLowerInvariant()) -replace '\r?\n', "`r`n"
    [IO.File]::WriteAllText((Join-Path $stage "$mode-Courier.cmd"), $cmd, [Text.Encoding]::ASCII)
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'README.md') -Destination $stage
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip)
Get-FileHash -LiteralPath $zip -Algorithm SHA256
