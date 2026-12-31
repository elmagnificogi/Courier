param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$node = Join-Path $PSScriptRoot '..\..\runtime\node.exe'
if (Test-Path -LiteralPath $node) {
    $node = (Resolve-Path -LiteralPath $node).Path
} else {
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
}
$entry = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'open-invite.cjs')).Path
$command = '"{0}" "{1}" "%1"' -f $node,$entry
$base = 'HKCU:\Software\Classes\courier'
$open = "$base\shell\open\command"
if (Test-Path -LiteralPath $base) {
    if (!(Test-Path -LiteralPath $open) -or (Get-Item -LiteralPath $open).GetValue('') -ne $command) {
        throw 'courier:// is already registered to another app or directory. Its settings have not been changed.'
    }
    if ($Remove) {
        Remove-Item -LiteralPath 'HKCU:\Software\Classes\courier' -Recurse
        Write-Host 'Removed Courier invite links for this user.'
        return
    }
} elseif ($Remove) { return }
else {
    if (Test-Path -LiteralPath 'Registry::HKEY_CLASSES_ROOT\courier') { throw 'courier:// is already in use.' }
    New-Item -Path $base -Value 'URL:Courier invitations' | Out-Null
    New-ItemProperty -LiteralPath $base -Name 'URL Protocol' -Value '' -PropertyType String | Out-Null
    New-Item -Path "$base\shell" | Out-Null
    New-Item -Path "$base\shell\open" | Out-Null
    New-Item -Path $open -Value $command | Out-Null
}
$icon = (Join-Path $PSScriptRoot 'courier.ico') + ',0'
if (!(Test-Path -LiteralPath "$base\DefaultIcon")) { New-Item -Path "$base\DefaultIcon" | Out-Null }
Set-Item -LiteralPath "$base\DefaultIcon" -Value $icon
Write-Host 'Courier links enabled for this user.'
