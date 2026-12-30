param(
  [Parameter(Mandatory = $true)][ValidateSet('qq', 'weixin', 'feishu', 'wecom')][string]$Channel,
  [Parameter(Mandatory = $true)][string]$Project,
  [ValidateSet('codex', 'cursor')][string]$Agent = 'cursor',
  [string]$Node = '',
  [string]$Repo = '',
  [string]$CliBin = ''
)

$ErrorActionPreference = 'Stop'
if (-not $Repo) { $Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
if (-not $Node) {
  $found = Get-Command node -ErrorAction SilentlyContinue
  if (-not $found) { throw '找不到 node。请用 -Node 指定 Node.js 22 的绝对路径。' }
  $Node = $found.Source
}
$projectPath = (Resolve-Path $Project).Path
$runner = Join-Path $PSScriptRoot 'run-hidden.ps1'
if (-not (Test-Path $runner)) { throw "找不到 $runner" }

if (-not $CliBin -and $Agent -eq 'cursor') {
  $agentDir = Join-Path $env:LOCALAPPDATA 'cursor-agent'
  foreach ($name in @('cursor-agent.cmd', 'cursor-agent.exe', 'cursor-agent.ps1')) {
    $candidate = Join-Path $agentDir $name
    if (Test-Path $candidate) { $CliBin = $candidate; break }
  }
}

$task = "agent-connect-im-$Channel"
$argument = @(
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
  '-File', $runner,
  '-Channel', $Channel,
  '-Project', $projectPath,
  '-Agent', $Agent,
  '-Node', $Node,
  '-Repo', $Repo
)
if ($CliBin) { $argument += @('-CliBin', $CliBin) }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ($argument | ForEach-Object {
  if ($_ -match '\s') { '"' + ($_ -replace '"', '""') + '"' } else { $_ }
}) -WorkingDirectory $Repo
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $task
Write-Host "已注册并启动计划任务 $task（经 run-hidden 守护，自动解析 CURSOR_BIN）"
Write-Host "工作目录 $Repo"
Write-Host "命令 powershell.exe $($argument -join ' ')"