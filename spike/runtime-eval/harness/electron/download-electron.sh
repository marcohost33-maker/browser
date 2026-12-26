#!/usr/bin/env bash
# Download the Electron release that release.json pins, for example:
#   download-electron.sh linux-x64 electron.zip
# There is no archive at the end unless its SHA-256 is the pinned one.
set -euo pipefail
platform=$1 archive=$2
cd "$(dirname "$0")"
read -r version sha256 < <(node -p "const { version, sha256 } = require('./release.json'); version + ' ' + sha256['$platform']")
trap 'rm -f "$archive.part"' EXIT
curl --fail --silent --show-error --location --proto '=https' --retry 3 --output "$archive.part" \
  "https://github.com/electron/electron/releases/download/v${version}/electron-v${version}-${platform}.zip"
echo "${sha256}  ${archive}.part" | sha256sum --check --strict
mv "$archive.part" "$archive"
