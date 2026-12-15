$ErrorActionPreference = "Stop"
$Source = Join-Path $PSScriptRoot "dist\promptx-win-x64.exe"
$SettingsSource = Join-Path $PSScriptRoot "dist\PromptX-Settings.exe"
foreach ($RequiredFile in @($Source, $SettingsSource)) {
  if (-not (Test-Path -LiteralPath $RequiredFile)) { throw "Missing release file: $RequiredFile" }
}
$InstallDir = Join-Path $env:LOCALAPPDATA "PromptX"
$DesktopEntry = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PromptX' -ErrorAction SilentlyContinue
if ($DesktopEntry) {
  $InstallDir = $DesktopEntry.InstallLocation
  if ([Version](Get-Item -LiteralPath $SettingsSource).VersionInfo.FileVersion -lt [Version]$DesktopEntry.DisplayVersion) {
    throw "The installed version is newer than this package."
  }
}
$Target = Join-Path $InstallDir "promptx.exe"
$SettingsTarget = Join-Path $InstallDir "PromptX-Settings.exe"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
function Test-SamePromptXFile($From, $To) {
  return (Test-Path -LiteralPath $To) -and ((Get-FileHash -LiteralPath $From).Hash -eq (Get-FileHash -LiteralPath $To).Hash)
}
$NeedsServiceUpdate = -not (Test-SamePromptXFile $Source $Target)
$NeedsSettingsUpdate = -not (Test-SamePromptXFile $SettingsSource $SettingsTarget)
$RunningService = Get-Process -Name "promptx" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Target }
$RunningSettings = Get-Process -Name "PromptX-Settings" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $SettingsTarget }
if ($NeedsServiceUpdate -and $RunningService) {
  throw "Update pending. In PromptX Settings, turn off optimization and reopen Codex and Claude Code to use direct connections. Then run promptx.exe gateway-stop from the install directory and rerun this installer."
}
if ($NeedsSettingsUpdate -and $RunningSettings) {
  throw "Close the PromptX settings window and rerun this installer."
}
if ($NeedsServiceUpdate) { Copy-Item -LiteralPath $Source -Destination $Target -Force }
if ($NeedsSettingsUpdate) { Copy-Item -LiteralPath $SettingsSource -Destination $SettingsTarget -Force }
if (-not $RunningService) {
  & $Target init | Write-Host
  if ($LASTEXITCODE -ne 0) { throw "PromptX initialization failed (exit $LASTEXITCODE)." }
}
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$PathItems = @($UserPath -split ';' | Where-Object { $_ })
if ($PathItems -notcontains $InstallDir) {
  [Environment]::SetEnvironmentVariable("Path", (($PathItems + $InstallDir) -join ';'), "User")
}
$env:Path = "$InstallDir;$env:Path"
$Version = & $Target --version
Write-Host "PromptX gateway $Version installed at $Target"
$UiVersion = (Get-Item -LiteralPath $SettingsTarget).VersionInfo.FileVersion
if ($DesktopEntry) {
  Set-ItemProperty -LiteralPath $DesktopEntry.PSPath -Name DisplayVersion -Value ([Version]$UiVersion).ToString(3)
}
Write-Host "PromptX Desktop $UiVersion at $SettingsTarget"
