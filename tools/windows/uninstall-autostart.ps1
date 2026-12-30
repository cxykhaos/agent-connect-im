param(
  [Parameter(Mandatory = $true)][ValidateSet('qq', 'weixin', 'feishu', 'wecom')][string]$Channel
)

$ErrorActionPreference = 'Stop'
$task = "agent-connect-im-$Channel"
$existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if (-not $existing) {
  Write-Host "没有找到计划任务 $task"
  exit 0
}
Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $task -Confirm:$false
Write-Host "已停止并移除计划任务 $task"
