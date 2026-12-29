param([string]$Archive, [string]$Destination)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = [System.IO.Path]::GetFullPath($Destination) + '\'
$zip = [System.IO.Compression.ZipFile]::OpenRead($Archive)
try {
    [long]$total = 0
    foreach ($entry in $zip.Entries) {
        $total += $entry.Length
        if ($total -gt 1GB -or $entry.FullName.Contains(':')) { throw 'Invalid release archive' }
        $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($root, $entry.FullName))
        if (-not $target.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid release path' }
        if (-not $entry.Name) { continue }
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($target))
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
    }
} finally {
    $zip.Dispose()
}
