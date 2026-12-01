# All Windows container operations use this one Compose file and stable volumes.
param(
    [string]$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
    [ValidateSet('check', 'pull', 'up', 'stop', 'status')][string]$Action = 'up',
    [switch]$SkipMiddleware
)
$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path $PSScriptRoot -Parent) '_docker_utils.ps1')
$composeFile = Join-Path $ProjectRoot 'deployment\compose.windows.yml'
$envFile = Join-Path $ProjectRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) { throw 'Run scripts\windows\install.ps1 to create .env first.' }
$services = @()
if (-not $SkipMiddleware) { $services += @('postgres', 'redis', 'rabbitmq', 'minio') }
if (-not $services.Count) { return }
$prefix = @('compose', '--project-name', 'deployment', '--env-file', $envFile, '-f', $composeFile)
function Invoke-CheckedDocker {
    param([string[]]$DockerArgs, [int]$TimeoutSec = 60, [switch]$ShowOutput)
    $result = Invoke-DockerCommand -Arguments $DockerArgs -TimeoutSec $TimeoutSec -ShowOutput:$ShowOutput
    if (-not $result.Succeeded) { throw "Docker operation failed (exit=$($result.ExitCode), timeout=$($result.TimedOut)). $($result.StdErr)" }
    return $result
}
$engine = Invoke-CheckedDocker -DockerArgs @('info', '--format', '{{.OSType}}')
if ($engine.StdOut.Trim() -ne 'linux') { throw 'Docker Desktop must use Linux containers (WSL 2).' }
$null = Invoke-CheckedDocker -DockerArgs ($prefix + @('config', '--quiet'))
if ($Action -eq 'check') {
    Write-Host '[OK] Docker engine and Windows Compose configuration.'
    return
}
switch ($Action) {
    'pull' { $operation = @('pull'); $timeout = 900 }
    'up' { $operation = @('up', '-d', '--wait', '--wait-timeout', '180'); $timeout = 240 }
    'stop' { $operation = @('stop'); $timeout = 90 }
    'status' { $operation = @('ps', '-a'); $timeout = 30 }
}
$null = Invoke-CheckedDocker -DockerArgs ($prefix + $operation + $services) -TimeoutSec $timeout -ShowOutput
Write-Host "[OK] Containers: $Action ($($services -join ', '))."
