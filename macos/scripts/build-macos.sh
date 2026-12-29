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
OUT="${CLIPNEST_OUT:-$ROOT/release}"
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
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$OUT"

# 1. Tauri 将构建后的网页编入可执行文件，安装后离线运行，不启动 HTTP 服务。
export PATH="$HOME/.cargo/bin:$PATH"
export MACOSX_DEPLOYMENT_TARGET="$MIN_MACOS"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/src-tauri/target}"
node scripts/build.mjs

# 2. 图标与 Info.plist
cp "$ROOT/assets/icon.icns" "$APP/Contents/Resources/AppIcon.icns"
sed -e "s/__VERSION__/$VERSION/g" -e "s/__BUILD__/$BUILD/g" "$ROOT/macos/Info.plist" > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"

# 3. 编译通用二进制（arm64 + x86_64）
for target in aarch64-apple-darwin x86_64-apple-darwin; do
  echo "==> Rust + Tauri ($target)"
  cargo build --manifest-path src-tauri/Cargo.toml --release --locked --target "$target"
done
lipo -create -output "$APP/Contents/MacOS/ClipNest" \
  "$CARGO_TARGET_DIR/aarch64-apple-darwin/release/clipnest" \
  "$CARGO_TARGET_DIR/x86_64-apple-darwin/release/clipnest"
chmod +x "$APP/Contents/MacOS/ClipNest"

# 4. 助手不随应用启动。签名决定 macOS 如何识别应用：使用固定签名证书时，指定要求只绑定证书，
#    更新版本后辅助功能、录屏与温控助手授权都能沿用；ad-hoc 签名绑定代码哈希，每次构建都会变化，
#    系统会把新版本当成另一个应用，需要重新授权。未提供证书时回退为 ad-hoc。
mkdir -p "$APP/Contents/Library/LaunchServices"
cp macos/app.clipnest.mac.thermal.plist "$APP/Contents/Resources/"
HELPER="$APP/Contents/Library/LaunchServices/ClipNestThermal"
# 助手源码修订号同时编入助手与主程序（见 src-tauri/build.rs）：源码不变时更新应用无需重新授权助手。
HELPER_REVISION="$(sh macos/scripts/helper-revision.sh)"
echo "==> 温控助手源码修订号：$HELPER_REVISION"
xcrun clang -arch arm64 -arch x86_64 -mmacosx-version-min="$MIN_MACOS" -Os -fobjc-arc -DCN_HELPER \
  -DCN_HELPER_REVISION="\"$HELPER_REVISION\"" \
  macos/Sources/{Thermal,FanPolicy,ThermalService,ThermalAuthorization}.m -framework Foundation -framework IOKit -framework Security -o "$HELPER"
IDENTITY="${CLIPNEST_SIGN_IDENTITY:--}"
codesign --force --sign "$IDENTITY" --options runtime --identifier app.clipnest.mac.thermal.helper --timestamp=none "$HELPER"
codesign --force --sign "$IDENTITY" --options runtime --identifier app.clipnest.mac --timestamp=none "$APP" >/dev/null
codesign --verify --strict "$HELPER"
codesign --verify --strict "$APP"
if [ "$IDENTITY" != "-" ] && codesign -dvv "$APP" 2>&1 | grep -q 'Signature=adhoc'; then
  echo "::error::签名身份 $IDENTITY 未生效，应用仍是 ad-hoc 签名" >&2
  exit 1
fi
echo "==> 签名身份：$IDENTITY"
codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => /==> 指定要求：/p'

# 5. 打包 zip 与 dmg
echo "==> 打包 zip / dmg"
rm -f "$OUT/ClipNest-$VERSION-macos.zip" "$OUT/ClipNest-$VERSION.dmg"
ditto -c -k --keepParent "$APP" "$OUT/ClipNest-$VERSION-macos.zip"

# 更新包必须包含完整签名后的通用应用和温控助手，供 Tauri 原地替换应用包。
if [ -n "${CLIPNEST_UPDATER_PUBLIC_KEY:-}" ]; then
  COPYFILE_DISABLE=1 /usr/bin/tar -czf "$OUT/ClipNest-$VERSION-macos.app.tar.gz" -C "$BUILD_DIR" "$APP_NAME.app"
fi

mkdir -p "$DMG_STAGE"
ditto "$APP" "$DMG_STAGE/$APP_NAME.app"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -quiet -volname "$APP_NAME $VERSION" -srcfolder "$DMG_STAGE" -ov -format UDZO "$OUT/ClipNest-$VERSION.dmg"

echo "==> 产物"
ls -lh "$OUT/ClipNest-$VERSION.dmg" "$OUT/ClipNest-$VERSION-macos.zip"
