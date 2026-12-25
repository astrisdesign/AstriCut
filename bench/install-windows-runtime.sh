#!/usr/bin/env bash
# Install a separate Windows Electron runtime for the current laptop user.
set -euo pipefail
cd -- "$(dirname -- "$(realpath "$0")")/.."
version=$(node -p "require('./node_modules/electron/package.json').version")
winlocal=$(/mnt/c/Windows/System32/cmd.exe /d /c "echo %LOCALAPPDATA%" 2>/dev/null | tr -d '\r' | tail -1)
dest="$(wslpath -u "$winlocal")/AstriCut/runtime-$version"
if [[ -x "$dest/electron.exe" ]]; then echo "$dest"; exit 0; fi
archive=$(mktemp --suffix=.zip)
trap 'rm -f "$archive"' EXIT
name="electron-v$version-win32-x64.zip"
curl --fail --location --silent --show-error "https://github.com/electron/electron/releases/download/v$version/$name" --output "$archive"
expected=$(node -p "require('./node_modules/electron/checksums.json')[process.argv[1]]" "$name")
printf '%s  %s\n' "$expected" "$archive" | sha256sum --check --status
mkdir -p "$dest"
unzip -oq "$archive" -d "$dest"
chmod +x "$dest/electron.exe"
echo "$dest"
