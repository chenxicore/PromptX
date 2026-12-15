# Run from the repository after building the local setup EXE.
param([string]$Installer = "$PSScriptRoot\..\..\PromptX-Setup.exe")
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('promptx-links-' + [guid]::NewGuid().ToString('N'))
$originalTemp = $env:TEMP
$originalTmp = $env:TMP
$folder = [IO.Path]::Combine($root, 'Menu')
$cache = Join-Path $root 'PromptX-Updates'
$null = New-Item -ItemType Directory -Path $folder, $cache
function New-FixtureLink($Name, $Target, $Arguments = '') {
    $link = $shell.CreateShortcut((Join-Path $folder $Name))
    $link.TargetPath = $Target
    $link.Arguments = $Arguments
    $link.Save()
}
try {
    $env:TEMP = $env:TMP = $root
    $shell = New-Object -ComObject WScript.Shell
    $settings = (Resolve-Path "$PSScriptRoot\..\dist\PromptX-Settings.exe").Path
    $installerPath = (Resolve-Path $Installer).Path
    $type = [Reflection.Assembly]::LoadFrom($installerPath).GetType('DesktopInstall')
    $flags = [Reflection.BindingFlags]'NonPublic,Static'
    if ($type.GetField('UpdateCache',$flags).GetValue($null) -ne $cache) { throw 'Temp isolation failed' }
    $sync = $type.GetMethod('SyncLinks',$flags)
    New-FixtureLink 'PromptX 设置.lnk' $settings
    New-FixtureLink 'PromptX v0.5.10.lnk' $settings
    New-FixtureLink 'PromptX (2).lnk' $settings
    New-FixtureLink 'PromptX (3).lnk' $installerPath
    New-FixtureLink 'PromptX (4).lnk' $settings '--custom'
    New-FixtureLink 'PromptX user.lnk' $settings
    foreach ($pass in 1,2) {
        if (!$sync.Invoke($null, @($folder,$settings,$true))) { throw 'Shortcut sync failed' }
        if (@(Get-ChildItem $folder -Filter '*.lnk').Count -ne 4) { throw 'Unexpected shortcut count' }
        foreach ($name in 'PromptX.lnk','PromptX (3).lnk','PromptX (4).lnk','PromptX user.lnk') {
            if (!(Test-Path -LiteralPath (Join-Path $folder $name))) { throw "Missing $name" }
        }
    }
    if (!$sync.Invoke($null,@($folder,$settings,$false)) -or (Test-Path "$folder\PromptX.lnk")) { throw 'Uninstall failed' }
    New-FixtureLink 'PromptX.lnk' $installerPath
    New-FixtureLink 'PromptX 设置.lnk' $settings
    if ($sync.Invoke($null,@($folder,$settings,$true)) -or !(Test-Path "$folder\PromptX 设置.lnk")) { throw 'Name collision was not protected' }
    $cached = Join-Path $cache (([guid]::NewGuid().ToString('N'))+'.exe')
    $other = Join-Path $cache (([guid]::NewGuid().ToString('N'))+'.exe')
    Copy-Item -LiteralPath $installerPath -Destination $cached
    Copy-Item -LiteralPath $settings -Destination $other
    Copy-Item -LiteralPath $installerPath -Destination "$cache\manual.exe"
    $type.GetMethod('CleanUpdateCache',$flags).Invoke($null,@())
    if ((Test-Path $cached) -or !(Test-Path $other) -or !(Test-Path "$cache\manual.exe")) { throw 'Incorrect cache cleanup' }
    Write-Output 'PASS: duplicate migration, repeat runs, uninstall, link conflicts, unrelated targets, arguments and cache ownership.'
} finally {
    $env:TEMP = $originalTemp
    $env:TMP = $originalTmp
    foreach ($subfolder in $folder,$cache) {
        Get-ChildItem -LiteralPath $subfolder -File | Remove-Item
        Remove-Item -LiteralPath $subfolder
    }
    Remove-Item -LiteralPath $root
}
