#!/usr/bin/env bash
# 构建 ClipNest.app 与 .dmg（仅 macOS）。
# 用法：bash macos/scripts/build-macos.sh
# 产物：release/ClipNest-<version>.dmg、release/ClipNest-<version>-macos.zip
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./version.json').version")"
BUILD="${GITHUB_RUN_NUMBER:-1}"
APP_NAME="ClipNest"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/clipnest-macos.XXXXXX")"
APP="$BUILD_DIR/$APP_NAME.app"
OUT="$ROOT/release"
DMG_STAGE="$BUILD_DIR/dmg"
MIN_MACOS="13.0"

cleanup() {
  if [ "${KEEP_BUILD:-0}" = "1" ]; then
    echo "==> 保留构建目录：$BUILD_DIR"
  else
    rm -rf "$BUILD_DIR"
  fi
}
trap cleanup EXIT

echo "==> ClipNest macOS $VERSION (build $BUILD)"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web" "$OUT"

# 1. 内置网页资源（与 scripts/build.mjs 的文件清单保持一致）
node - "$ROOT" "$APP/Contents/Resources/web" <<'NODE'
const fs = require('fs');
const path = require('path');
const root = process.argv[2];
const out = process.argv[3];
const files = [
  'index.html', 'home.html', 'design-spec.html', 'styles.css', 'app.js',
  'tools.js', 'config.js', 'release.js', 'manifest.webmanifest', 'version.json',
  'fill-recipe.schema.json', 'fill-recipes.example.json'
];
fs.mkdirSync(out, { recursive: true });
for (const f of files) fs.writeFileSync(path.join(out, f), fs.readFileSync(path.join(root, f)));
const assetsSrc = path.join(root, 'assets');
const assetsOut = path.join(out, 'assets');
fs.mkdirSync(assetsOut, { recursive: true });
for (const f of fs.readdirSync(assetsSrc)) {
  const src = path.join(assetsSrc, f);
  if (fs.statSync(src).isFile()) fs.writeFileSync(path.join(assetsOut, f), fs.readFileSync(src));
}
const vp = path.join(out, 'version.json');
const v = JSON.parse(fs.readFileSync(vp, 'utf8'));
v.build = {
  commit: process.env.GITHUB_SHA || 'local',
  ref: process.env.GITHUB_REF_NAME || 'local',
  runId: process.env.GITHUB_RUN_ID || '0',
  builtAt: new Date().toISOString()
};
fs.writeFileSync(vp, JSON.stringify(v, null, 2) + '\n');
console.log('web resources copied:', files.length, '+ assets', fs.readdirSync(assetsOut).length);
NODE

# 2. 图标与 Info.plist
cp "$ROOT/assets/icon.icns" "$APP/Contents/Resources/AppIcon.icns"
sed -e "s/__VERSION__/$VERSION/g" -e "s/__BUILD__/$BUILD/g" "$ROOT/macos/Info.plist" > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"

# 3. 编译通用二进制（arm64 + x86_64）
SWIFT_FLAGS=(-O -swift-version 5 -framework Cocoa -framework WebKit -framework ServiceManagement)
for arch in arm64 x86_64; do
  echo "==> swiftc ($arch)"
  swiftc "${SWIFT_FLAGS[@]}" -target "${arch}-apple-macos${MIN_MACOS}" "$ROOT/macos/Sources/ArchiveTools.swift" "$ROOT/macos/Sources/main.swift" -o "$BUILD_DIR/ClipNest-$arch"
done
lipo -create -output "$APP/Contents/MacOS/ClipNest" "$BUILD_DIR/ClipNest-arm64" "$BUILD_DIR/ClipNest-x86_64"
chmod +x "$APP/Contents/MacOS/ClipNest"

# 4. 临时签名（ad-hoc；未做 Apple 开发者签名与公证）
codesign --force --sign - --timestamp=none "$APP" >/dev/null
codesign --verify --strict "$APP"

# 5. 打包 zip 与 dmg
echo "==> 打包 zip / dmg"
rm -f "$OUT/ClipNest-$VERSION-macos.zip" "$OUT/ClipNest-$VERSION.dmg"
ditto -c -k --keepParent "$APP" "$OUT/ClipNest-$VERSION-macos.zip"

mkdir -p "$DMG_STAGE"
ditto "$APP" "$DMG_STAGE/$APP_NAME.app"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -quiet -volname "$APP_NAME $VERSION" -srcfolder "$DMG_STAGE" -ov -format UDZO "$OUT/ClipNest-$VERSION.dmg"

echo "==> 产物"
ls -lh "$OUT/ClipNest-$VERSION.dmg" "$OUT/ClipNest-$VERSION-macos.zip"
