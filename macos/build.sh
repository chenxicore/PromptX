#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Darwin ]] || { echo "Use macOS with Xcode command line tools." >&2; exit 1; }
version=$(node -p 'require("./package.json").version')
mkdir -p build dist
work=$(mktemp -d "$PWD/build/dmg.XXXXXXXX")
app="$work/image/PromptX.app"
mac="$app/Contents/MacOS"
res="$app/Contents/Resources"
icons="$work/PromptX.iconset"
mkdir -p "$mac" "$res" "$icons"
ln -s /Applications "$work/image/Applications"
cp LICENSE "$res/PromptX-LICENSE.txt"
cp node_modules/smol-toml/LICENSE "$res/smol-toml-LICENSE.txt"
node_modules/.bin/esbuild bin/promptx.mjs --platform=node --target=node22 --bundle --format=cjs --outfile="$res/promptx.cjs"

for arch in arm64 x64; do
  archive="node-v22.24.0-darwin-$arch.tar.gz"
  if [[ "$arch" == arm64 ]]; then
    hash=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b
  else
    hash=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741
  fi
  curl -fsSL --retry 3 --max-time 160 "https://nodejs.org/dist/v22.24.0/$archive" -o "$work/$archive"
  echo "$hash  $work/$archive" | shasum -a 256 -c -
  tar -xzf "$work/$archive" -C "$work"
done
cp "$work/node-v22.24.0-darwin-arm64/LICENSE" "$res/Node-LICENSE.txt"
lipo -create "$work"/node-v22.24.0-darwin-*/bin/node -output "$mac/node"
for name in PromptX PromptXKeys; do
  for arch in arm64 x86_64; do
    xcrun swiftc -swift-version 5 -parse-as-library -O -target "$arch-apple-macosx13.0" \
      -sdk "$(xcrun --sdk macosx --show-sdk-path)" "macos/$name.swift" -o "$work/$name-$arch"
  done
  lipo -create "$work/$name-arm64" "$work/$name-x86_64" -output "$mac/$name"
done

for size in 16 32 128 256 512; do
  sips -z "$size" "$size" native/mark.png --out "$icons/icon_${size}x$size.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" native/mark.png --out "$icons/icon_${size}x$size@2x.png" >/dev/null
done
iconutil --convert icns "$icons" -o "$res/PromptX.icns"
cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>PromptX</string>
<key>CFBundleIdentifier</key><string>com.chenxicore.promptx</string>
<key>CFBundleName</key><string>PromptX</string>
<key>CFBundleDisplayName</key><string>PromptX</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>PromptX.icns</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>CFBundleVersion</key><string>$version</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
EOF
plutil -lint "$app/Contents/Info.plist"
for item in "$mac/node" "$mac/PromptXKeys" "$mac/PromptX"; do
  chmod 755 "$item"
  lipo "$item" -verify_arch arm64 x86_64
done
codesign --force --sign - "$mac/node"
codesign --force --sign - "$mac/PromptXKeys"
codesign --force --sign - "$app"
codesign --verify --deep --strict --verbose=2 "$app"
dmg="PromptX-$version-macOS-universal.dmg"
hdiutil create -ov -volname PromptX -srcfolder "$work/image" -fs HFS+ -format UDZO "dist/$dmg"
hdiutil verify "dist/$dmg"
mount="$work/mounted"
mkdir "$mount"
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "dist/$dmg"
trap 'hdiutil detach "$mount" -force' EXIT
test "$(readlink "$mount/Applications")" = /Applications
codesign --verify --strict --deep "$mount/PromptX.app"
ditto "$mount/PromptX.app" "$work/Installed App/PromptX.app"
hdiutil detach "$mount"
trap - EXIT
node macos/smoke.mjs "$work/Installed App/PromptX.app" "$version"
(cd dist && shasum -a 256 "$dmg" > "$dmg.sha256")
echo "Verified dist/$dmg"
