# Run in a fresh Windows PowerShell process with -STA. No desktop registration or client edits.
param(
    [string]$Installer = "$PSScriptRoot\..\..\PromptX-Setup.exe",
    [string]$OldGateway = "$PSScriptRoot\..\dist\promptx-win-x64.exe",
    [switch]$Enabled,
    [switch]$Busy,
    [string]$ProbeSettings
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
if ($ProbeSettings) {
    # A separate process releases the settings assembly before fixture cleanup.
    [Threading.SynchronizationContext]::SetSynchronizationContext([Windows.Threading.DispatcherSynchronizationContext]::new())
    $flags = [Reflection.BindingFlags]'NonPublic,Static'
    $ui = [Reflection.Assembly]::LoadFrom($ProbeSettings).GetType('PromptXSettings')
    $view = $ui.GetMethod('BuildWindow',$flags).Invoke($null,@())
    $view.ShowActivated = $false
    $view.ShowInTaskbar = $false
    $view.Opacity = 0
    $view.Show()
    $connect = $ui.GetMethod('Connect',$flags).Invoke($null,@())
    $expected = [Reflection.AssemblyName]::GetAssemblyName($ProbeSettings).Version.ToString(3)
    $deadline = [DateTime]::UtcNow.AddSeconds(24)
    do {
        [Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([Action]{},[Windows.Threading.DispatcherPriority]::ApplicationIdle)
        Start-Sleep -Milliseconds 35
        $version = $ui.GetField('liveGatewayVersion',$flags).GetValue($null)
    } while ($version -ne $expected -and [DateTime]::UtcNow -lt $deadline)
    $view.Close()
    if ($version -ne $expected) {throw "Settings retry failed: $version"}
    exit 0
}
$work = Join-Path ([IO.Path]::GetTempPath()) ('px-upgrade-' + [guid]::NewGuid().ToString('N'))
$service = Join-Path $work 'promptx.exe'
$settings = Join-Path $work 'PromptX-Settings.exe'
$env:APPDATA = Join-Path $work 'roaming'
$config = Join-Path $env:APPDATA 'promptx'
$state = Join-Path $config 'gateway.json'
$null = New-Item -ItemType Directory -Path $config
Copy-Item -LiteralPath $OldGateway -Destination $service
# Change the file hash even if this is a same-version install.
$stream = [IO.File]::Open($service,'Append')
$stream.WriteByte(0)
$stream.Dispose()
$port = Get-Random -Minimum 35000 -Maximum 45000
$id = [guid]::NewGuid().ToString('N')
$fixture = @{instance=$id;token=[guid]::NewGuid().ToString('N');port=$port;clients=@{};routes=@{};executable=$service;args=@();enabled=[bool]$Enabled;optimizer=@{mode='client'};clientEnabled=@{claude=$false;codex=$true;pi=$true}}
[IO.File]::WriteAllText($state,($fixture | ConvertTo-Json))
$flags = [Reflection.BindingFlags]'NonPublic,Static'
$type = [Reflection.Assembly]::LoadFrom((Resolve-Path $Installer).Path).GetType('PromptXSetup')
$type.GetField('DirectoryPath',$flags).SetValue($null,[IO.Path]::GetDirectoryName($service))
$type.GetField('StateFile',$flags).SetValue($null,[IO.Path]::GetFullPath($state))
if ($type.GetProperty('Service',$flags).GetValue($null) -ne $service -or $type.GetField('StateFile',$flags).GetValue($null) -ne $state) { throw 'Isolation failed' }
function Test-SetupLayout([bool]$Existing) {
    $type.GetMethod('BuildWindow',$flags).Invoke($null,@($Existing))
    $view = $type.GetField('window',$flags).GetValue($null)
    if ($view.FindName('Location').Text -ne $work -or !$view.FindName('DefaultPath').Text.Contains([Environment]::GetFolderPath('LocalApplicationData'))) { throw 'Paths not displayed' }
    if ($view.FindName('Browse').Visibility -ne 'Visible') { throw 'Location action missing' }
    if ($Existing -and $view.FindName('OpenSettings').Visibility -ne 'Visible') { throw 'Open button missing' }
    if (!$Existing -and $view.FindName('ResetPath').Visibility -ne 'Visible') { throw 'Default reset missing' }
    $view.Close()
}
$started = $false
try {
    Test-SetupLayout $false
    & $service gateway-open-settings | Out-Null
    if ($LASTEXITCODE) { throw 'Isolated gateway failed to start' }
    $started = $true
    $endpoint = "http://127.0.0.1:$port/healthz"
    $before = Invoke-RestMethod $endpoint -DisableKeepAlive
    $processes = @(Get-Process -Name promptx | Where-Object { $_.Path -eq $service })
    if ($before.instance -ne $id -or !$processes.Count) {throw 'Missing test process'}
    if ($Busy) {
        $connection = New-Object Net.Sockets.TcpClient
        $connection.Connect('127.0.0.1',$port)
    }
    $type.GetMethod('InstallPrograms',$flags).Invoke($null,@($true))
    if ($Busy) {
        $waiting = Invoke-RestMethod $endpoint -DisableKeepAlive
        if ($waiting.version -ne $before.version -or $waiting.enabled -ne [bool]$Enabled) {throw 'Upgrade interrupted a connected client'}
        $connection.Dispose()
        powershell.exe -NoProfile -STA -File $PSCommandPath -ProbeSettings $settings
        if ($LASTEXITCODE) {throw 'Idle retry failed'}
    }
    $after = Invoke-RestMethod $endpoint
    if (!$type.GetMethod('CanLaunchInstalledApp',$flags).Invoke($null,@())) {throw 'Same-version setup should launch Settings'}
    $desktop = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($settings))
    $target = $desktop.GetCustomAttributes([System.Runtime.Versioning.TargetFrameworkAttribute],$false)
    if (!$target.Count -or [version]$target[0].FrameworkName.Split('=v')[-1] -lt [version]'4.7.2') {throw 'Update checker requires modern Framework TLS defaults'}
    $expected = [Reflection.AssemblyName]::GetAssemblyName($settings).Version.ToString(3)
    if ($after.instance -ne $id -or $after.version -ne $expected -or $after.enabled -ne [bool]$Enabled) {throw "Expected $expected, saw $($after.version), enabled=$($after.enabled)"}
    $saved = Get-Content -Raw $state | ConvertFrom-Json
    if ($saved.clientEnabled.claude -or !$saved.clientEnabled.codex -or !$saved.clientEnabled.pi -or $saved.optimizer.mode -ne 'client') {throw 'Lost settings'}
    if ($before.version -eq $expected -and @($processes | Where-Object HasExited).Count) {throw 'Unnecessary same-version restart'}
    if ((Get-FileHash $service).Hash -ne (Get-FileHash "$PSScriptRoot\..\dist\promptx-win-x64.exe").Hash) {throw 'Wrong staged gateway'}
    Test-SetupLayout $true
    Write-Output "PASS: gateway $($before.version) -> $($after.version), busy=$Busy, enabled=$Enabled and per-client settings preserved"
} finally {
    if ($connection) { $connection.Dispose() }
    if ($started -and $env:APPDATA -eq (Join-Path $work 'roaming') -and (Get-Content -Raw $state | ConvertFrom-Json).instance -eq $id) {
        & $service gateway-stop | Out-Null
        Start-Sleep -Milliseconds 1200
    }
    foreach ($folder in $config,$env:APPDATA,$work) {
        Get-ChildItem -LiteralPath $folder -File | Remove-Item
        Remove-Item -LiteralPath $folder
    }
}
