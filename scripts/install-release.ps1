[CmdletBinding()]
param(
  [string]$Version = "latest",
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\LocalHarness"),
  [string]$DesktopDir = (Join-Path $env:LOCALAPPDATA "Programs\LocalHarness Desktop"),
  [switch]$NoPath,
  [switch]$All,
  [switch]$WithVsCode,
  [switch]$WithDesktop,
  [switch]$DesktopInteractive,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$Repository = "carumine/localharness"
$CliAsset = "localharness-windows-x64.zip"
$CliManifest = "localharness-standalone.manifest.json"
$DesktopExecutable = "LocalHarness.exe"
$DesktopUninstaller = "Uninstall LocalHarness.exe"
$ExtensionId = "localharness.localharness-vscode"

# The CLI is always installed; the switches add the other two surfaces, so one
# command can put the CLI, the VS Code extension and the desktop app in place.
$WantsVsCode = $All.IsPresent -or $WithVsCode.IsPresent
$WantsDesktop = $All.IsPresent -or $WithDesktop.IsPresent

if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne "X64") {
  throw "This release currently supports Windows x64 only."
}

# The desktop app and the CLI must not share a directory: LocalHarness.exe and
# localharness.exe are the same file name on Windows, and each installer replaces
# its whole directory, so one product would silently delete the other.
$NormalizedInstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd("\", "/")
$NormalizedDesktopDir = [IO.Path]::GetFullPath($DesktopDir).TrimEnd("\", "/")
function Test-ContainsDirectory([string]$ParentPath, [string]$ChildPath) {
  if ($ParentPath -ieq $ChildPath) { return $true }
  $Prefix = $ParentPath + [IO.Path]::DirectorySeparatorChar
  return $ChildPath.StartsWith($Prefix, [StringComparison]::OrdinalIgnoreCase)
}
if ($WantsDesktop -and
    ((Test-ContainsDirectory $NormalizedInstallDir $NormalizedDesktopDir) -or
     (Test-ContainsDirectory $NormalizedDesktopDir $NormalizedInstallDir))) {
  throw "The desktop app and the CLI directories must be separate and cannot contain one another. Pass -DesktopDir or -InstallDir."
}

$ReleaseBase = if ($Version -eq "latest") {
  "https://github.com/$Repository/releases/latest/download"
} else {
  $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
  "https://github.com/$Repository/releases/download/$Tag"
}

# Without a published release every download below is a bare 404. Ask the
# GitHub API first so the user gets a clear answer and the way out. Any other
# answer (rate limit, no network, proxy) is not conclusive: the downloads run
# and report their own error.
$ReleaseApiBase = if ($env:LOCALHARNESS_RELEASE_API) { $env:LOCALHARNESS_RELEASE_API } else { "https://api.github.com" }
$ReleaseApi = if ($Version -eq "latest") {
  "$ReleaseApiBase/repos/$Repository/releases/latest"
} else {
  "$ReleaseApiBase/repos/$Repository/releases/tags/$Tag"
}
function Get-ReleaseStatus([string]$Url) {
  $Curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($Curl) {
    $Code = & curl.exe --silent --location --output NUL --write-out "%{http_code}" $Url 2>$null
    return [string]$Code
  }
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $Response = Invoke-WebRequest -UseBasicParsing -Method Head $Url
    return [string][int]$Response.StatusCode
  } catch {
    $Status = $_.Exception.Response.StatusCode
    if ($Status) { return [string][int]$Status }
    return ""
  }
}
if ((Get-ReleaseStatus $ReleaseApi) -eq "404") {
  $Missing = if ($Version -eq "latest") { "No LocalHarness release has been published yet" } else { "No LocalHarness release $Tag has been published" }
  [Console]::Error.WriteLine("$Missing at https://github.com/$Repository/releases.")
  [Console]::Error.WriteLine("Install from source instead (Node.js 24 and npm):")
  [Console]::Error.WriteLine("  git clone https://github.com/$Repository; cd localharness")
  [Console]::Error.WriteLine("  npm ci")
  [Console]::Error.WriteLine("  npm run install:all")
  exit 1
}

$TemporaryRoot = Join-Path ([IO.Path]::GetTempPath()) ("localharness-install-" + [Guid]::NewGuid().ToString("N"))
$Archive = Join-Path $TemporaryRoot $CliAsset
$Checksums = Join-Path $TemporaryRoot "SHA256SUMS"
$Extracted = Join-Path $TemporaryRoot "package"
$Parent = Split-Path -Parent $InstallDir
$Token = [Guid]::NewGuid().ToString("N")
$Staging = Join-Path $Parent (".LocalHarness.installing-" + $Token)
$Previous = Join-Path $Parent (".LocalHarness.previous-" + $Token)
$MovedPrevious = $false

function Get-ExpectedHash([string]$Name) {
  $Pattern = "^[0-9a-fA-F]{64}\s+\*?$([regex]::Escape($Name))$"
  $Line = Get-Content -LiteralPath $Checksums | Where-Object { $_ -match $Pattern } | Select-Object -First 1
  if (-not $Line) { throw "SHA256SUMS does not contain $Name." }
  return ($Line -split "\s+", 2)[0].ToLowerInvariant()
}

# curl.exe ships with Windows 10 1803 and later and negotiates TLS the way
# github.com expects. Windows PowerShell 5.1's Invoke-WebRequest can close the
# same request with "the underlying connection was closed", which reads as a
# broken release rather than a missing transport, so it is the fallback here.
function Save-Url([string]$Url, [string]$Destination) {
  $Curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($Curl) {
    & curl.exe --fail --location --silent --show-error --retry 2 --output $Destination $Url
    if ($LASTEXITCODE -ne 0) { throw "Download failed ($Url): curl.exe exited with code $LASTEXITCODE." }
    if (-not (Test-Path -LiteralPath $Destination -PathType Leaf)) { throw "Download produced no file: $Url" }
    return
  }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -UseBasicParsing $Url -OutFile $Destination
}

function Save-ReleaseAsset([string]$Name, [string]$Destination) {
  Save-Url "$ReleaseBase/$Name" $Destination
  $Expected = Get-ExpectedHash $Name
  $Actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Destination).Hash.ToLowerInvariant()
  if ($Expected -ne $Actual) { throw "Checksum mismatch for $Name." }
}

# The versioned assets carry the release version in their file name, so they are
# discovered through SHA256SUMS: that file is published under a stable name and
# lists the exact assets of this release. "latest" therefore needs no version
# guessing.
function Find-ReleaseAsset([string]$Pattern) {
  $Name = Get-Content -LiteralPath $Checksums |
    ForEach-Object { if ($_ -match "^[0-9a-fA-F]{64}\s+\*?(.+)$") { $Matches[1].Trim() } } |
    Where-Object { $_ -like $Pattern } |
    Select-Object -First 1
  if (-not $Name) { throw "SHA256SUMS does not list an asset matching $Pattern." }
  return $Name
}

function Get-DesktopInstallLocation {
  foreach ($Key in @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
  )) {
    $Entry = Get-ItemProperty -Path $Key -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -eq "LocalHarness" -and $_.InstallLocation } |
      Select-Object -First 1
    if ($Entry) { return $Entry.InstallLocation.TrimEnd("\", "/") }
  }
  return $null
}

function Install-DesktopApp {
  $Package = Join-Path $TemporaryRoot $DesktopAsset
  Save-ReleaseAsset $DesktopAsset $Package

  # A running app locks the files its own uninstaller has to remove. Only a
  # directory that really holds the desktop app counts: the CLI process is
  # called localharness.exe too, and it may be the one running this installer.
  $DesktopRoots = @($NormalizedDesktopDir, $NormalizedInstallDir) | Where-Object {
    Test-Path -LiteralPath (Join-Path $_ $DesktopUninstaller) -PathType Leaf
  }
  $Blocking = @()
  foreach ($Candidate in @(Get-Process -Name "LocalHarness" -ErrorAction SilentlyContinue)) {
    if (-not $Candidate.Path) { continue }
    foreach ($Root in @($DesktopRoots)) {
      if ($Candidate.Path.StartsWith($Root, [StringComparison]::OrdinalIgnoreCase)) {
        $Blocking += $Candidate.Path
        break
      }
    }
  }
  if ($Blocking.Count -gt 0) {
    throw "Close the running LocalHarness desktop app first: $($Blocking -join ", ")"
  }

  if ($DesktopInteractive) {
    Start-Process -FilePath $Package -Wait
  } else {
    # NSIS reads /D= from the raw command-line tail: it must stay last and
    # unquoted, so the whole argument string is handed over as one piece.
    $Installer = Start-Process -FilePath $Package -ArgumentList "/S /D=$DesktopDir" -Wait -PassThru
    if ($Installer.ExitCode -ne 0) { throw "The desktop installer exited with code $($Installer.ExitCode)." }
  }

  $Location = Get-DesktopInstallLocation
  if (-not $Location) { $Location = $DesktopDir }
  $NormalizedLocation = [IO.Path]::GetFullPath($Location).TrimEnd("\", "/")
  if ((Test-ContainsDirectory $NormalizedInstallDir $NormalizedLocation) -or
      (Test-ContainsDirectory $NormalizedLocation $NormalizedInstallDir)) {
    throw "The selected desktop directory conflicts with the CLI directory. Re-run and choose a separate directory."
  }
  $Executable = Join-Path $Location $DesktopExecutable
  if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) {
    throw "The desktop installer finished but $Executable does not exist; the installation is not verified."
  }
  Write-Host "Desktop app installed in $Location" -ForegroundColor Green
}

function Find-VsCodeCli {
  foreach ($Name in @("code.cmd", "code")) {
    $Command = Get-Command $Name -ErrorAction SilentlyContinue
    if ($Command) { return $Command.Source }
  }
  $Candidates = @()
  if ($env:LOCALAPPDATA) { $Candidates += (Join-Path $env:LOCALAPPDATA "Programs\Microsoft VS Code\bin\code.cmd") }
  if ($env:ProgramFiles) { $Candidates += (Join-Path $env:ProgramFiles "Microsoft VS Code\bin\code.cmd") }
  foreach ($Candidate in $Candidates) {
    if (Test-Path -LiteralPath $Candidate -PathType Leaf) { return $Candidate }
  }
  return $null
}

function Install-VsCodeExtension {
  $Package = Join-Path $TemporaryRoot $VsixAsset
  Save-ReleaseAsset $VsixAsset $Package

  $Code = Find-VsCodeCli
  if (-not $Code) {
    $Kept = Join-Path $InstallDir $VsixAsset
    Copy-Item -LiteralPath $Package -Destination $Kept -Force
    throw "The VS Code CLI (code) was not found. The package was left at $Kept; in VS Code choose Extensions > ... > Install from VSIX."
  }

  & $Code --install-extension $Package --force
  if ($LASTEXITCODE -ne 0) { throw "code --install-extension exited with code $LASTEXITCODE." }

  # The postcondition is the extension being listed, not the command exiting 0.
  $Listed = @(& $Code --list-extensions --show-versions | Where-Object { $_ -like "$ExtensionId@*" })
  if ($Listed.Count -eq 0) {
    throw "$ExtensionId is not listed by 'code --list-extensions --show-versions'; the installation is not verified."
  }
  Write-Host "VS Code extension installed: $($Listed[0])" -ForegroundColor Green
}

try {
  New-Item -ItemType Directory -Force $TemporaryRoot, $Extracted | Out-Null
  Save-Url "$ReleaseBase/SHA256SUMS" $Checksums

  $VsixAsset = if ($WantsVsCode) { Find-ReleaseAsset "localharness-vscode-*.vsix" } else { $null }
  $DesktopAsset = if ($WantsDesktop) { Find-ReleaseAsset "LocalHarness-Setup-*-x64.exe" } else { $null }

  if ($DryRun) {
    Write-Host "install-localharness.ps1 dry run"
    Write-Host "  release     : $ReleaseBase"
    Write-Host "  cli         : $CliAsset -> $InstallDir"
    if ($WantsDesktop) { Write-Host "  desktop app : $DesktopAsset -> $DesktopDir (silent)" }
    if ($WantsVsCode) { Write-Host "  vscode      : $VsixAsset -> $ExtensionId" }
    Write-Host "Only SHA256SUMS was downloaded; nothing was installed."
    return
  }

  New-Item -ItemType Directory -Force $Parent | Out-Null

  # The desktop app goes first: upgrading it uninstalls the previous copy, which
  # on an older machine sits in the CLI directory, and the CLI step below
  # recreates that directory instead of inheriting whatever was removed.
  if ($WantsDesktop) { Install-DesktopApp }

  Save-ReleaseAsset $CliAsset $Archive
  Expand-Archive -LiteralPath $Archive -DestinationPath $Extracted
  if (-not (Test-Path -LiteralPath (Join-Path $Extracted "localharness.exe") -PathType Leaf)) {
    throw "The package does not contain localharness.exe."
  }
  if (-not (Test-Path -LiteralPath (Join-Path $Extracted "syntax-wasm\web-tree-sitter.wasm") -PathType Leaf)) {
    throw "The package does not contain the Tree-sitter runtime."
  }

  # The swap below replaces the whole directory: refuse to delete a desktop app
  # that an earlier installer put where the CLI belongs.
  if ((Test-Path -LiteralPath (Join-Path $InstallDir $DesktopUninstaller) -PathType Leaf) -and
      -not (Test-Path -LiteralPath (Join-Path $InstallDir $CliManifest) -PathType Leaf)) {
    throw "$InstallDir holds the LocalHarness desktop app, not the CLI. Re-run with -All, which moves the desktop app to $DesktopDir first, or pass another -InstallDir."
  }

  Copy-Item -LiteralPath $Extracted -Destination $Staging -Recurse
  if (Test-Path -LiteralPath $InstallDir) {
    Move-Item -LiteralPath $InstallDir -Destination $Previous
    $MovedPrevious = $true
  }
  try {
    Move-Item -LiteralPath $Staging -Destination $InstallDir
  } catch {
    if ($MovedPrevious -and -not (Test-Path -LiteralPath $InstallDir)) {
      Move-Item -LiteralPath $Previous -Destination $InstallDir
    }
    throw
  }

  if ($MovedPrevious) {
    try { Remove-Item -LiteralPath $Previous -Recurse -Force }
    catch { Write-Warning "Old installation remains at $Previous; remove it after closing old LocalHarness processes." }
  }

  if (-not $NoPath) {
    $Current = [Environment]::GetEnvironmentVariable("Path", "User")
    $Parts = if ([string]::IsNullOrWhiteSpace($Current)) { @() } else { @($Current -split ";" | Where-Object { $_.Trim() }) }
    $NormalizedTarget = [IO.Path]::GetFullPath($InstallDir).TrimEnd("\", "/")
    $Present = $Parts | Where-Object { [Environment]::ExpandEnvironmentVariables($_).Trim().TrimEnd("\", "/") -ieq $NormalizedTarget }
    if (-not $Present) {
      $Next = @($Parts + $InstallDir) -join ";"
      [Environment]::SetEnvironmentVariable("Path", $Next, "User")
      Write-Host "User PATH updated. Open a new terminal." -ForegroundColor Yellow
    }
  }

  if ($WantsVsCode) { Install-VsCodeExtension }

  Write-Host ""
  Write-Host "LocalHarness installed:" -ForegroundColor Green
  Write-Host "  CLI         : $InstallDir (localharness.exe)"
  if ($WantsDesktop) { Write-Host "  Desktop app : $DesktopDir (Start menu: LocalHarness)" }
  if ($WantsVsCode) { Write-Host "  VS Code     : $ExtensionId (restart VS Code to load it)" }
  Write-Host "Open a new terminal, then from any project directory run: localharness --profile local"
} finally {
  if (Test-Path -LiteralPath $Staging) { Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $TemporaryRoot) { Remove-Item -LiteralPath $TemporaryRoot -Recurse -Force -ErrorAction SilentlyContinue }
}
