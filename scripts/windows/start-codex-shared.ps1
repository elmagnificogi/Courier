$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
if (-not $package) { throw "OpenAI Codex is not installed." }
$entry = (Get-AppxPackageManifest $package).Package.Applications.Application |
    Where-Object { $_.Id -eq "App" } | Select-Object -First 1
$desktop = (Resolve-Path -LiteralPath (Join-Path $package.InstallLocation $entry.Executable)).Path
$opened = Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($desktop)) -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $desktop }
if ($opened) { throw "Please exit Codex normally before launching shared mode. No windows were closed." }
$node = Join-Path $root "runtime\node.exe"
if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -CommandType Application).Source }
$tsx = Join-Path $root "node_modules\tsx\dist\cli.mjs"
$launcher = Join-Path $root "src\mobile\codexSharedLauncher.ts"
if (!(Test-Path -LiteralPath $tsx) -or !(Test-Path -LiteralPath $launcher)) { throw "Courier files are missing." }
$logDir = Join-Path $root "tmp"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Process -FilePath $node -WorkingDirectory $root -WindowStyle Hidden -ArgumentList @(
    ('"{0}"' -f $tsx), ('"{0}"' -f $launcher), ('"{0}"' -f $desktop)
) -RedirectStandardError (Join-Path $logDir "codex-shared.log")
