$d = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidFile = Join-Path $d "grblsim.pid"
if (Test-Path $pidFile) { $p = [int](Get-Content $pidFile); Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; Remove-Item $pidFile -Force; "stopped pid $p" } else { "no pid file; not running" }
Get-NetTCPConnection -LocalPort 23 -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess
