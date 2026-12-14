$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
npm install --global $Root
promptx init
Write-Host "PromptX installed. Try: promptx optimize --prompt '帮我写一个 Python 脚本'"
