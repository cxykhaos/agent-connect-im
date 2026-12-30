param(
  [ValidateSet('qq', 'weixin', 'feishu', 'wecom')][string]$Channel = 'qq',
  [string]$Project = 'C:\code\wordplace',
  [ValidateSet('codex', 'cursor')][string]$Agent = 'cursor',
  [string]$Node = 'C:\code\core\node22\node.exe',
  [string]$Repo = '',
  [string]$CliBin = ''
)

$ErrorActionPreference = 'Stop'
if (-not $Repo) { $Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
$cli = Join-Path $Repo 'src\cli.mjs'
$projectPath = (Resolve-Path $Project).Path
$logDir = Join-Path $env:USERPROFILE '.agent-connect-im\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir "$Channel.log"

function Get-BridgeProcess {
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'cli\.mjs' -and $_.CommandLine -match "\s$Channel\s" }
}

$env:IM_AGENT = $Agent

function Resolve-DefaultCursorBin {
  $agentDir = Join-Path $env:LOCALAPPDATA 'cursor-agent'
  foreach ($name in @('cursor-agent.cmd', 'cursor-agent.exe', 'cursor-agent.ps1')) {
    $candidate = Join-Path $agentDir $name
    if (Test-Path $candidate) { return $candidate }
  }
}

if ($CliBin) {
  if ($Agent -eq 'cursor') { $env:CURSOR_BIN = $CliBin } else { $env:CODEX_BIN = $CliBin }
} elseif ($Agent -eq 'cursor' -and -not $env:CURSOR_BIN) {
  $found = Resolve-DefaultCursorBin
  if ($found) { $env:CURSOR_BIN = $found }
}

while ($true) {
  $existing = @(Get-BridgeProcess)
  if ($existing.Count) {
    Start-Sleep -Seconds 5
    continue
  }
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -Path $log -Value "$stamp start $Channel $projectPath --agent $Agent"
  $outLog = Join-Path $logDir "$Channel.out.log"
  $errLog = Join-Path $logDir "$Channel.err.log"
  $proc = Start-Process -FilePath $Node -ArgumentList @($cli, $Channel, $projectPath, '--agent', $Agent) `
    -WorkingDirectory $Repo -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru -Wait
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -Path $log -Value "$stamp exit $($proc.ExitCode)"
  Start-Sleep -Seconds 5
}