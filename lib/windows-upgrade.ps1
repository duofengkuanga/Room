[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Directory)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$job = [IO.Path]::GetFullPath($Directory)
$payload = Join-Path $job 'candidate.exe'
$status = Join-Path $job 'status.json'
$backup = Join-Path $job 'replaced.exe'
$restored = Join-Path $job 'displaced.exe'

function Assert-Regular([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'A regular file is required for Windows upgrade.'
    }
}
function Digest([string]$Path) {
    Assert-Regular $Path
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
    finally { $stream.Dispose(); $sha.Dispose() }
}
function Set-State([string]$State,[string]$Reason) {
    $temp = Join-Path $job ([guid]::NewGuid().ToString('N') + '.status')
    try {
        $record = @{state=$State;reason=$Reason;version=$request.version;worker_pid=$PID;at=[DateTime]::UtcNow.ToString('o')}
        [IO.File]::WriteAllText($temp, ($record | ConvertTo-Json -Compress), $utf8)
        [IO.File]::Replace($temp, $status, [System.Management.Automation.Language.NullString]::Value)
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}
try {
    $dirItem = Get-Item -LiteralPath $job -Force
    if (-not $dirItem.PSIsContainer -or ($dirItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        -not $dirItem.Name.StartsWith('.room-upgrade-')) { throw 'Invalid Room staging directory.' }
    $manifest = Join-Path $job 'request.json'
    Assert-Regular $manifest
    Assert-Regular $status
    $request = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    $target = [IO.Path]::GetFullPath($request.target)
    if ([IO.Path]::GetFileName($target) -ine 'room.exe' -or [IO.Path]::GetDirectoryName($target) -ine $dirItem.Parent.FullName -or
        $request.previous -cnotmatch '\A[0-9a-f]{64}\z' -or $request.next -cnotmatch '\A[0-9a-f]{64}\z') {
        throw 'Invalid Room upgrade request.'
    }
    $origin = [Diagnostics.Process]::GetProcessById([int]$request.pid)
    try {
        if ($origin.MainModule.FileName -ine $target) { throw 'Upgrade process does not own the target executable.' }
        if ((Digest $payload) -cne $request.next) { throw 'Staged Room bytes failed verification.' }
        if ((Digest $target) -cne $request.previous) { Set-State 'conflict' 'The installed executable changed.'; exit 2 }
        Set-State 'waiting' 'Waiting for the original Room process to exit.'
        if (-not $origin.WaitForExit(120000)) { throw 'The original process did not exit in time.' }
    } finally { $origin.Dispose() }

    $lockPath = Join-Path $dirItem.Parent.FullName '.room-upgrade.lock'
    try {
        $upgradeLock = [IO.FileStream]::new($lockPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,
            [IO.FileShare]::None,4096,[IO.FileOptions]::DeleteOnClose)
    } catch [IO.IOException] {
        Set-State 'conflict' 'Another Room upgrade owns the destination lock.'
        exit 2
    }
    $deadline = [DateTime]::UtcNow.AddMinutes(1)
    while ($true) {
        if ((Digest $target) -cne $request.previous) { Set-State 'conflict' 'The installed executable changed.'; exit 2 }
        if ((Digest $payload) -cne $request.next) { throw 'Staged Room bytes changed.' }
        try { [IO.File]::Replace($payload,$target,$backup); break }
        catch [IO.IOException] {
            $win32 = $_.Exception.HResult -band 0xffff
            if ($win32 -notin @(32,33) -or [DateTime]::UtcNow -ge $deadline) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
    # ReplaceFile captured the exact displaced bytes. Preserve a concurrent writer's file even in the
    # narrow interval between the digest check and atomic replacement.
    if ((Digest $backup) -cne $request.previous) {
        if ((Digest $target) -ceq $request.next) { [IO.File]::Replace($backup,$target,$restored) }
        Set-State 'conflict' 'A concurrent replacement was detected. Recovery files are in the staging directory.'
        exit 2
    }
    if ((Digest $target) -cne $request.next) {
        Set-State 'conflict' 'A subsequent writer changed the installed executable. Recovery files were retained.'
        exit 2
    }
    try { [IO.File]::Delete($backup) }
    catch { Set-State 'updated' 'Verified replacement completed. Previous bytes remain in the staging directory.'; exit 0 }
    Set-State 'updated' 'Verified replacement completed.'
    exit 0
} catch {
    $failure = $_.Exception.Message
    [Console]::Error.WriteLine("Room upgrade helper: $failure")
    if ([IO.File]::Exists($backup) -or [IO.File]::Exists($restored)) { $failedState = 'unknown' }
    else { $failedState = 'failed' }
    try { Set-State $failedState $failure } catch { }
    exit 1
} finally {
    if ($upgradeLock) { $upgradeLock.Dispose() }
}
