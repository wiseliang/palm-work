#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_CACHE="${PALM_WORK_BUILD_CACHE:-/home/codex/.cache/palm-work-build}"
SIGNING_DIR="${PALM_WORK_SIGNING_DIR:-/home/codex/.local/share/palm-work-signing}"
BUILD_DIR="$PROJECT_DIR/android/build"
OUTPUT_DIR="${PALM_WORK_OUTPUT_DIR:-$PROJECT_DIR/build/apk}"
APP_VERSION="$(/usr/bin/python3 - "$PROJECT_DIR/android/AndroidManifest.xml" <<'PYAPP'
import sys
from xml.etree import ElementTree

manifest = ElementTree.parse(sys.argv[1]).getroot()
print(manifest.attrib['{http://schemas.android.com/apk/res/android}versionName'])
PYAPP
)"
ANDROID_JAR="$BUILD_CACHE/platform/android-35/android.jar"
mkdir -p "$BUILD_DIR" "$SIGNING_DIR" "$OUTPUT_DIR"
ARTIFACTS="$(mktemp -d "$BUILD_DIR/build-XXXXXX")"
trap 'rm -rf "$ARTIFACTS"' EXIT
BUILD_DIR="$ARTIFACTS"
mkdir -p "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$BUILD_DIR/assets/workbook"
for name in index.html style.css accounts.css materials.css workbook.css app.js materials.js materials-native.js manifest.webmanifest icon.svg; do
  cp "$PROJECT_DIR/web/$name" "$BUILD_DIR/assets/workbook/$name"
done
chmod 700 "$SIGNING_DIR"
if [ ! -e "$SIGNING_DIR/password" ]; then openssl rand -hex 24 > "$SIGNING_DIR/password"; chmod 600 "$SIGNING_DIR/password"; fi
export PALM_WORK_KEY_PASSWORD="$(cat "$SIGNING_DIR/password")"
if [ ! -e "$SIGNING_DIR/release.jks" ]; then
  keytool -genkeypair -keystore "$SIGNING_DIR/release.jks" -storepass:env PALM_WORK_KEY_PASSWORD -keypass:env PALM_WORK_KEY_PASSWORD -alias palm-work -keyalg RSA -keysize 3072 -validity 10000 -dname 'CN=Palm Work,OU=Private Apps,O=Palm,C=CN'
  chmod 600 "$SIGNING_DIR/release.jks"
fi
"$BUILD_CACHE/aapt2/aapt2" compile --dir "$PROJECT_DIR/android/res" -o "$BUILD_DIR/resources.zip"
"$BUILD_CACHE/aapt2/aapt2" link -o "$BUILD_DIR/resources.apk" --manifest "$PROJECT_DIR/android/AndroidManifest.xml" -I "$ANDROID_JAR" -A "$BUILD_DIR/assets" "$BUILD_DIR/resources.zip"
javac -J-XX:ActiveProcessorCount=2 -encoding UTF-8 -source 8 -target 8 -classpath "$ANDROID_JAR" -d "$BUILD_DIR/classes" "$PROJECT_DIR"/android/src/cloud/wiseliang/palmwork/*.java
jar -J-XX:ActiveProcessorCount=2 cf "$BUILD_DIR/classes.jar" -C "$BUILD_DIR/classes" .
java -XX:ActiveProcessorCount=2 -Xmx256m -cp "$BUILD_CACHE/r8.jar" com.android.tools.r8.D8 --min-api 23 --lib "$ANDROID_JAR" --output "$BUILD_DIR/dex" "$BUILD_DIR/classes.jar"
cp "$BUILD_DIR/resources.apk" "$BUILD_DIR/unsigned.apk"
(cd "$BUILD_DIR/dex" && zip -q -u "$BUILD_DIR/unsigned.apk" classes.dex)
zipalign -f 4 "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/aligned.apk"
JAVA_TOOL_OPTIONS='-XX:ActiveProcessorCount=2 -Xmx256m' apksigner sign --ks "$SIGNING_DIR/release.jks" --ks-key-alias palm-work --ks-pass env:PALM_WORK_KEY_PASSWORD --key-pass env:PALM_WORK_KEY_PASSWORD --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true --out "$OUTPUT_DIR/掌心工作簿_v${APP_VERSION}.apk" "$BUILD_DIR/aligned.apk"
JAVA_TOOL_OPTIONS='-XX:ActiveProcessorCount=2' apksigner verify --verbose "$OUTPUT_DIR/掌心工作簿_v${APP_VERSION}.apk"
zipalign -c 4 "$OUTPUT_DIR/掌心工作簿_v${APP_VERSION}.apk"
echo "已生成：掌心工作簿_v${APP_VERSION}.apk"
