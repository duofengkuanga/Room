[CmdletBinding()]
param(
    [string] $InstallDir = $env:ROOM_INSTALL_DIR,
    [string] $Version = $env:ROOM_VERSION,
    [string] $AssetDir = $env:ROOM_ASSET_DIR,
    [switch] $UserInstall,
    [switch] $WithSkills,
    [switch] $BinaryOnly,
    [switch] $Replace,
    [switch] $Help
)
$ErrorActionPreference = 'Stop'
if ($Help) {
    Write-Output 'install.ps1 [-UserInstall | -InstallDir <absolute path>] [-Version vX.Y.Z] [-WithSkills | -BinaryOnly] [-Replace]'
    Write-Output 'Defaults to .local\bin in your user directory and installs chat skills. Use -BinaryOnly or ROOM_INSTALL_SKILLS=0 to skip skills.'
    Write-Output 'Offline: add -AssetDir <directory> -Version <tag>. Store the binary and its .sha256 under <directory>/<tag>/.'
    return
}
if ($UserInstall -and $PSBoundParameters.ContainsKey('InstallDir')) { throw 'Choose one installation directory.' }
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Use install.sh on macOS and Linux.' }
if ($UserInstall -or -not $InstallDir) { $InstallDir = Join-Path $env:USERPROFILE '.local\bin' }
if ($InstallDir -notmatch '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))') {
    throw 'InstallDir must be a fully qualified drive or UNC path.'
}
if ($WithSkills -and $BinaryOnly) { throw 'Choose WithSkills or BinaryOnly.' }
if ($env:ROOM_INSTALL_SKILLS -and $env:ROOM_INSTALL_SKILLS -notin @('0','1')) { throw 'ROOM_INSTALL_SKILLS must be 0 or 1.' }
$installSkills = ($WithSkills -or $env:ROOM_INSTALL_SKILLS -ne '0') -and -not $BinaryOnly
if ($env:CLAUDECODE -or $env:CLAUDE_CODE_ENTRYPOINT -or $env:CLAUDE_CODE_SESSION_ID) { throw 'Claude Code is excluded.' }
$architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($architecture -notin @('x64','arm64')) { throw 'No release target for this architecture.' }
$asset = "room-win32-$architecture.exe"
$repo = 'duofengkuanga/Room'
$number = '(0|[1-9][0-9]*)'
$pre = "($number|[0-9]*[A-Za-z-][A-Za-z0-9-]*)"
$build = '[A-Za-z0-9-]+'
$tagPattern = "\Av$number[.]$number[.]$number(-$pre([.]$pre)*)?([+]$build([.]$build)*)?\z"
$selector = 'latest'
if ($Version) {
    if (-not $Version.StartsWith('v')) { $Version = "v$Version" }
    if ($Version -cnotmatch $tagPattern) { throw 'Invalid release tag.' }
    $selector = "tags/$Version"
}
$tempDir = Join-Path ([IO.Path]::GetTempPath()) ('room-install-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($tempDir)
$payload = Join-Path $tempDir $asset
$stage = $null
function Get-RoomFileDigest([string] $Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($Path)
        try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
        finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
}
function Read-RoomChecksum([string] $Path) {
    return (([IO.File]::ReadAllText($Path).Trim() -split '\s+')[0]).ToLowerInvariant()
}
try {
    if ($AssetDir) {
        if (-not $Version) { throw 'Offline installation requires a version.' }
        $original = Join-Path (Join-Path $AssetDir $Version) $asset
        [IO.File]::Copy($original, $payload)
        $expected = Read-RoomChecksum "$original.sha256"
    } else {
        if ($PSVersionTable.PSEdition -eq 'Desktop') {
            # A parent running pwsh can supply module paths for a different PowerShell edition.
            $utility = [IO.Path]::Combine($PSHOME, 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
            Import-Module -Name $utility -Scope Local -ErrorAction Stop
        }
        $api = "repos/$repo/releases"
        $authenticated = $false
        if (Get-Command gh -ErrorAction SilentlyContinue) {
            & gh auth status --hostname github.com *> $null
            $authenticated = $LASTEXITCODE -eq 0
        }
        if ($Version -and -not $authenticated) {
            $checksumFile = "$payload.sha256"
            Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$repo/releases/download/$Version/$asset.sha256" -OutFile $checksumFile
            $expected = Read-RoomChecksum $checksumFile
        } else {
            if ($authenticated) {
                $json = & gh api --hostname github.com "$api/$selector"
                if ($LASTEXITCODE -ne 0) { throw 'Could not read GitHub release.' }
                $release = $json -join "`n" | ConvertFrom-Json
            } else {
                $release = Invoke-RestMethod -Uri "https://api.github.com/$api/$selector" -Headers @{ 'User-Agent'='Room Installer' }
            }
            $tag = $release.tag_name
            if ($tag -cnotmatch $tagPattern -or ($Version -and $tag -cne $Version)) { throw 'Invalid or mismatched release tag.' }
            $Version = $tag
            $assets = @($release.assets | Where-Object { $_.name -ceq $asset })
            if ($assets.Count -ne 1 -or $assets[0].digest -cnotmatch '\Asha256:([a-f0-9]{64})\z') {
                throw 'No unique platform asset with a SHA-256 digest.'
            }
            $expected = $assets[0].digest.Substring(7)
        }
        if ($authenticated) {
            # gh writes the binary itself; Windows PowerShell redirection can transcode bytes.
            & gh release download "$Version" --repo "github.com/$repo" --pattern "$asset" --dir "$tempDir"
            if ($LASTEXITCODE -ne 0) { throw 'Asset download failed.' }
        } else {
            Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$repo/releases/download/$Version/$asset" -OutFile $payload
        }
    }
    if ($expected -cnotmatch '\A[a-f0-9]{64}\z' -or (Get-RoomFileDigest $payload) -cne $expected) {
        throw 'SHA-256 digest mismatch.'
    }
    $null = [IO.Directory]::CreateDirectory($InstallDir)
    $target = Join-Path $InstallDir 'room.exe'
    function Get-TargetState {
        $item = Get-Item -Force -LiteralPath $target -ErrorAction SilentlyContinue
        if (-not $item) { return 'missing' }
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer) {
            throw 'Destination must be a regular file.'
        }
        if ((Get-RoomFileDigest $target) -ceq $expected) { return 'same' }
        return 'different'
    }
    $state = Get-TargetState
    if ($state -eq 'different' -and -not $Replace) { throw 'Existing binary differs; use -Replace.' }
    if ($state -ne 'same') {
        $stage = Join-Path $InstallDir ('.room-install-' + [guid]::NewGuid().ToString('N'))
        [IO.File]::Copy($payload, $stage)
        if ($state -eq 'missing') {
            try { [IO.File]::Move($stage, $target) }
            catch {
                $state = Get-TargetState
                if ($state -eq 'missing') { throw }
            }
        }
        if ($state -eq 'different') {
            if (-not $Replace) { throw 'Existing binary differs; use -Replace.' }
            $backup = "$stage.previous"
            # A real backup path also avoids PS 5.1 converting a null String argument to an empty path.
            try { [IO.File]::Replace($stage, $target, $backup) }
            catch {
                if ([IO.File]::Exists($backup)) { Write-Warning "Previous bytes are available at $backup" }
                throw
            }
            [IO.File]::Delete($backup)
        }
    }
    Write-Output "Room $Version available at $target"
    if ($installSkills) {
        & $target skill install | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Room is installed; skill installation failed.' }
        Write-Output 'Reload your agent (Pi: /reload), then ask Room to find a peer to review your changes.'
    }
    if (($env:PATH -split ';') -notcontains $InstallDir) {
        Write-Output "Add $InstallDir to PATH to run room by name."
    }
} finally {
    if ($stage -and [IO.File]::Exists($stage)) { [IO.File]::Delete($stage) }
    if ([IO.Directory]::Exists($tempDir)) { [IO.Directory]::Delete($tempDir,$true) }
}
