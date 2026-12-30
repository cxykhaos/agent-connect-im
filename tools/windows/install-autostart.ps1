param(
  [Parameter(Mandatory = $true)][ValidateSet('qq', 'weixin', 'feishu', 'wecom')][string]$Channel,
  [Parameter(Mandatory = $true)][string]$Project,
  [ValidateSet('codex', 'cursor')][string]$Agent = 'codex',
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
$cli = Join-Path $Repo 'src\cli.mjs'
if (-not (Test-Path $cli)) { throw "找不到 $cli" }

$task = "agent-connect-im-$Channel"
$argument = "`"$cli`" $Channel `"$projectPath`" --agent $Agent"
$action = New-ScheduledTaskAction -Execute $Node -Argument $argument -WorkingDirectory $Repo
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

$envVars = @{
  IM_AGENT = $Agent
}
if ($CliBin) {
  if ($Agent -eq 'cursor') { $envVars.CURSOR_BIN = $CliBin } else { $envVars.CODEX_BIN = $CliBin }
}

Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $task
Write-Host "已注册并启动计划任务 $task"
Write-Host "工作目录 $Repo"
Write-Host "命令 $Node $argument"
