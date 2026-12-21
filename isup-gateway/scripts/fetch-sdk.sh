#!/usr/bin/env sh
# Downloads the Hikvision ISUP SDK files the gateway is built against into ./sdk.
#
# The SDK is Hikvision's property and is not shipped with this code. It comes from:
#   - libraries: NuGet package quicknv.hikvisionisupsdk.native 1.0.3 (linux-x64), an unofficial mirror
#   - headers:   github.com/135356/hikvision_isup (include/hikvision)
# Every file is checked against the SHA-256 the gateway was built and tested with; the script stops
# on any mismatch. Run it from the isup-gateway folder:  sh scripts/fetch-sdk.sh
# Needs: curl, sha256sum, and unzip or python3.
set -eu

NUPKG_URL="https://api.nuget.org/v3-flatcontainer/quicknv.hikvisionisupsdk.native/1.0.3/quicknv.hikvisionisupsdk.native.1.0.3.nupkg"
NUPKG_SHA256="66dbd585f5eb5eb925f24b02e51abd681a43a20b76b8d09d492d59992cb95681"
HEADERS_URL="https://raw.githubusercontent.com/135356/hikvision_isup/HEAD/include/hikvision"

cd "$(dirname "$0")/.."
if [ -d sdk/lib ] && [ -f sdk/lib/libHCISUPCMS.so ]; then
  echo "sdk/lib already present; delete sdk/lib and sdk/include to fetch again."
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

check() { # file expected-sha256
  actual=$(sha256sum "$1" | cut -d' ' -f1)
  if [ "$actual" != "$2" ]; then
    echo "Checksum mismatch for $1: got $actual, expected $2" >&2
    exit 1
  fi
}

echo "Downloading the SDK libraries (about 13 MB)..."
curl -fsSL -o "$work/sdk.nupkg" "$NUPKG_URL"
check "$work/sdk.nupkg" "$NUPKG_SHA256"

mkdir -p "$work/x"
if command -v unzip >/dev/null 2>&1; then
  unzip -q "$work/sdk.nupkg" 'runtimes/linux-x64/native/*' -d "$work/x"
else
  python3 -I -c 'import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
z.extractall(sys.argv[2], [n for n in z.namelist() if n.startswith("runtimes/linux-x64/native/")])' "$work/sdk.nupkg" "$work/x"
fi
mkdir -p sdk/lib
cp -R "$work/x/runtimes/linux-x64/native/." sdk/lib/

echo "Downloading the SDK headers..."
mkdir -p sdk/include/hikvision
while read -r name sum; do
  curl -fsSL -o "sdk/include/hikvision/$name" "$HEADERS_URL/$name"
  check "sdk/include/hikvision/$name" "$sum"
done <<'EOF'
HCISUPAlarm.h ceba5406170370f38ab12884eb5e2f31470b07d88790fe3d5784b79b4900b005
HCISUPCMS.h 9f473e73569eff6bbf94fcaf329211d653d495250650f34340b972cfda62d933
HCISUPPublic.h 936714a1f7e0fc98e5571a0fe2dd5c4ed54230591b6f993414f998187706e20e
HCISUPSS.h 1645714e6ab77439c694bc59165fe135e54cfa135ae1ee1b4756c5c0d957107c
HCISUPStream.h e6a61d6d1ae02f192be73445f4c09238507ab66bedaf67b06a7915fe3cc75c51
EOF

echo "Done: sdk/lib and sdk/include/hikvision are ready. Build with docker compose."
