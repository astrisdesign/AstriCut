<#
.SYNOPSIS
Builds AstriCut for Windows x64 from this checkout. No WSL, compiler or administrator rights needed.
.EXAMPLE
.\build.cmd            Build desktop-dist\win-unpacked\AstriCut.exe
.\build.cmd -Install   Build, then install for this user with a Start menu shortcut
.\build.cmd -Zip       Build, then archive it as release\AstriCut-x64.zip to share
.\build.cmd -Test      Build, then run the unit tests and the packaged simulator cases
.\build.cmd -Dev       Run from source with live reload
#>
param([switch]$Install, [switch]$Zip, [switch]$Test, [switch]$Dev)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$nodeVersion = '24.21.0'
$nodeSha = '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541'

function Invoke-Step([string]$Name, [scriptblock]$Action) {
    Write-Host "== $Name"
    $clock = [Diagnostics.Stopwatch]::StartNew()
    & $Action
    if ($LASTEXITCODE) { throw "$Name failed with exit code $LASTEXITCODE" }
    Write-Host ("   {0:n0} s" -f $clock.Elapsed.TotalSeconds)
}

# The pinned Node is kept beside the user's own and is not added to PATH.
$current = try { (& node --version 2>$null) } catch { '' }
if ($current -ne "v$nodeVersion") {
    $tools = Join-Path $env:LOCALAPPDATA 'AstriCut\tools'
    $node = Join-Path $tools "node-v$nodeVersion-win-x64"
    if (-not (Test-Path "$node\node.exe")) {
        Invoke-Step "Download Node $nodeVersion" {
            New-Item -ItemType Directory -Force $tools | Out-Null
            $archive = "$node.zip"
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest "https://nodejs.org/dist/v$nodeVersion/node-v$nodeVersion-win-x64.zip" -OutFile $archive -UseBasicParsing
            if ((Get-FileHash $archive).Hash -ne $nodeSha) { throw "Checksum mismatch: $archive" }
            & "$env:SystemRoot\System32\tar.exe" -xf $archive -C $tools
        }
    }
    $env:PATH = "$node;$env:PATH"
}
$env:CYPRESS_INSTALL_BINARY = '0'

# Reinstall only when a lockfile changed since the last successful install.
$stamp = 'node_modules\.astricut-install'
$locks = (Get-FileHash yarn.lock, bench\package-lock.json).Hash -join ' '
if (-not (Test-Path $stamp) -or (Get-Content $stamp -Raw).Trim() -ne $locks) {
    Invoke-Step 'Install dependencies (several minutes the first time)' { npx --yes yarn@1.22.22 install --frozen-lockfile --silent }
    Invoke-Step 'Install test tools' { npm --prefix bench ci --silent }
    Set-Content $stamp $locks
}
if ($Dev) { node bench/dev.mjs; exit $LASTEXITCODE }

Invoke-Step 'Build' { npm run build --silent }
Invoke-Step 'Package' { node node_modules/electron-builder/cli.js --config bench/windows-builder.cjs --win dir --x64 --publish never }
$app = Join-Path $PSScriptRoot 'desktop-dist\win-unpacked'
Invoke-Step 'Package USB relay' { node bench/package-relay.cjs $app }
$info = @{ version = (Get-Content package.json -Raw | ConvertFrom-Json).version; sha = "$(git rev-parse HEAD)"; modified = [bool](git status --porcelain) }
$info | ConvertTo-Json | Set-Content "$app\build-info.json"
if ($Zip) { Invoke-Step 'Archive' {
    New-Item -ItemType Directory -Force release | Out-Null
    if (Test-Path release\AstriCut-x64.zip) { Remove-Item release\AstriCut-x64.zip }
    & "$env:SystemRoot\System32\tar.exe" -a -cf release\AstriCut-x64.zip -C $app .
    (Get-FileHash release\AstriCut-x64.zip).Hash | Set-Content release\AstriCut-x64.sha256
} }
if ($Test) {
    Invoke-Step 'Unit tests' {
        node --test bench/relay.test.cjs bench/jog.test.mjs bench/program-checks.test.mjs bench/run-time.test.mjs emulator/grblsim.test.mjs
        if (-not $LASTEXITCODE) { node node_modules/jest/bin/jest.js --config jest.config.js }
    }
    Invoke-Step 'Packaged simulator cases' {
        $env:ASTRICUT_PACKAGE_EXE = "$app\AstriCut.exe"
        node bench/acceptance.mjs
    }
}
if ($Install) {
    $target = Join-Path $env:LOCALAPPDATA 'Programs\AstriCut'
    if (Get-Process AstriCut -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$target\*" }) {
        throw 'AstriCut is running. Close it, then run build.cmd -Install again.'
    }
    robocopy $app $target /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copy to $target failed with robocopy code $LASTEXITCODE" }
    $global:LASTEXITCODE = 0
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\AstriCut.lnk")
    $link.TargetPath = "$target\AstriCut.exe"
    $link.WorkingDirectory = $target
    $link.Save()
    Write-Host "Installed: $target (Start menu: AstriCut)"
}
Write-Host "Ready: $app\AstriCut.exe"
if ($Zip) { Write-Host "Archive: $PSScriptRoot\release\AstriCut-x64.zip" }
