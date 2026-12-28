$ErrorActionPreference = 'Stop'
$zip = 'candidate/AstriCut-x64.zip'
$digest = (Get-FileHash $zip).Hash
if ($digest -ne (Get-Content candidate/AstriCut-x64.sha256)) { throw 'Candidate checksum mismatch' }
if ((git rev-parse HEAD) -ne (Get-Content candidate/commit.txt)) { throw 'Candidate revision mismatch' }
$dir = Join-Path $env:RUNNER_TEMP 'AstriCut extracted'
New-Item -ItemType Directory $dir | Out-Null
tar -xf $zip -C $dir
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$info = Get-Content "$dir/build-info.json" | ConvertFrom-Json
if ($info.sha -ne (git rev-parse HEAD)) { throw 'Embedded revision mismatch' }
$exe = Join-Path $dir 'AstriCut.exe'
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @('S-1-1-0', 'S-1-15-2-1', 'S-1-15-2-2')) {
  $identity = [Security.Principal.SecurityIdentifier]::new($sid)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $identity, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $dir -AclObject $acl
try {
  [IO.File]::WriteAllText((Join-Path $dir 'write-probe'), 'probe')
  throw 'Extracted directory allowed a write'
} catch [UnauthorizedAccessException] {}
# The test driver retains its absolute Node path. The application receives no developer tool paths.
$env:ASTRICUT_RUNTIME_PATH = "$env:SystemRoot\System32;$env:SystemRoot"
$env:NODE_PATH = ''
$env:ASTRICUT_EVIDENCE = (New-Item -ItemType Directory windows-evidence).FullName
$nonLoopback = @('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
New-NetFirewallRule -DisplayName 'AstriCut offline test' -Direction Outbound -Program $exe -RemoteAddress $nonLoopback -Action Block | Out-Null
# Capture the whole runner so a short-lived child can be attributed after it exits.
$eventId = 'AstriCut process starts'
Register-CimIndicationEvent -Query 'SELECT * FROM Win32_ProcessStartTrace' -SourceIdentifier $eventId | Out-Null
node bench/windows-lifecycle.mjs $exe
if ($LASTEXITCODE) { exit $LASTEXITCODE }
node bench/windows-smoke.mjs $exe (Get-Content package.json | ConvertFrom-Json).version | Tee-Object windows-smoke.jsonl
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$env:ASTRICUT_PACKAGE_EXE = $exe
node bench/acceptance.mjs | Tee-Object windows-cases.jsonl
if ($LASTEXITCODE) { exit $LASTEXITCODE }
foreach ($resource in @('resources/app/node_modules/usb/prebuilds/win32-x64/node.napi.node', 'resources/app/renderer/visualize.js')) {
  $broken = Join-Path $env:RUNNER_TEMP ([Guid]::NewGuid().ToString())
  New-Item -ItemType Directory $broken | Out-Null
  tar -xf $zip -C $broken
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
  Remove-Item (Join-Path $broken $resource) -ErrorAction Stop
  $failureLog = Join-Path $env:ASTRICUT_EVIDENCE ("missing-" + (Split-Path $resource -Leaf) + ".log")
  node bench/windows-smoke.mjs (Join-Path $broken 'AstriCut.exe') (Get-Content package.json | ConvertFrom-Json).version *> $failureLog
  if ($LASTEXITCODE -eq 0) { throw "Missing resource passed: $resource" }
  $expected = if ($resource.EndsWith('.node')) { 'No native build|usb_bindings|usb[/\\]prebuilds|node.napi.node' } else { '/visualize.js' }
  if (-not (Select-String -Path $failureLog -Pattern $expected -Quiet)) {
    Get-Content $failureLog
    throw "Negative control failed for an unrelated reason: $resource"
  }
  $global:LASTEXITCODE = 0
  Remove-Item -Recurse -Force $broken
}
$starts = @(Get-Event -SourceIdentifier $eventId -ErrorAction SilentlyContinue | ForEach-Object {
  $process = $_.SourceEventArgs.NewEvent
  [PSCustomObject]@{ name=$process.ProcessName; pid=[int]$process.ProcessID; parent=[int]$process.ParentProcessID; time=[uint64]$process.TIME_CREATED }
})
Unregister-Event -SourceIdentifier $eventId
if (-not ($starts | Where-Object name -eq 'AstriCut.exe')) { throw 'Process capture missed the tested application' }
$starts | ConvertTo-Json | Set-Content (Join-Path $env:ASTRICUT_EVIDENCE 'processes.json')
$testProcesses = @{ ([int]$PID) = 'qualification' }
$verifiedApp = $false
foreach ($start in ($starts | Sort-Object time)) {
  # A fresh start can reuse the PID of a process that already exited.
  $parentPath = $testProcesses[$start.parent]
  $testProcesses.Remove($start.pid)
  if (-not $parentPath) { continue }
  $chain = "$parentPath > $($start.name)"
  $testProcesses[$start.pid] = $chain
  if ($start.name -eq 'AstriCut.exe') { $verifiedApp = $true }
  if ($start.name -in @('wsl.exe','wslhost.exe','wslrelay.exe')) { throw "Test process invoked WSL: $chain" }
}
if (-not $verifiedApp) { throw 'Missing process ancestry for the tested executable' }
@{ sha=(git rev-parse HEAD); signature=$info.signature; digest=$digest.ToLowerInvariant(); rounds=2; cases=16; image=$env:ImageVersion; run=$env:GITHUB_RUN_ID } |
  ConvertTo-Json | Set-Content windows-package.json
Write-Output "Validated $digest"
