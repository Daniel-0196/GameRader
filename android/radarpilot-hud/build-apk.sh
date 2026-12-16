#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
if [ -z "${JAVA_HOME:-}" ]; then
  for cand in \
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
    "/Applications/Unity/Hub/Editor/2022.3.62f3c1/PlaybackEngines/AndroidPlayer/OpenJDK"; do
    if [ -x "$cand/bin/javac" ]; then
      export JAVA_HOME="$cand"
      export PATH="$JAVA_HOME/bin:$PATH"
      break
    fi
  done
fi
BT="$SDK/build-tools/36.0.0"
PLATFORM="$SDK/platforms/android-36/android.jar"
OUT_APK="${1:-/Users/mac/work/game-rader/RadarPilotHUD.apk}"
BUILD="$ROOT/build"
KEYSTORE="$HOME/.config/gamerader/radarpilot-hud-debug.jks"

rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/obj" "$BUILD/dex" "$(dirname "$KEYSTORE")" "$(dirname "$OUT_APK")"

# 1. Link manifest & base APK skeleton with aapt2
"$BT/aapt2" link \
  --manifest "$ROOT/AndroidManifest.xml" \
  -I "$PLATFORM" \
  --java "$BUILD/gen" \
  -o "$BUILD/base.apk" \
  --auto-add-overlay

# 2. Compile Java sources (target Java 11 bytecode for universal Android 8-15 compat)
javac -source 11 -target 11 -classpath "$PLATFORM" -d "$BUILD/obj" \
  "$ROOT/src/com/gamerader/hud/MainActivity.java" \
  "$ROOT/src/com/gamerader/hud/HudOverlayService.java"

# 3. Convert .class -> classes.dex via d8
"$BT/d8" --min-api 26 --lib "$PLATFORM" --output "$BUILD/dex" "$BUILD/obj/com/gamerader/hud/"*.class

# 4. Pack classes.dex into APK + zipalign
cp "$BUILD/base.apk" "$BUILD/unsigned.apk"
(cd "$BUILD/dex" && zip -q -u "$BUILD/unsigned.apk" classes.dex)
"$BT/zipalign" -f -p 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

# 5. Generate local signing key (once) & sign APK (v1+v2+v3)
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" -storepass radarpilot -keypass radarpilot \
    -alias hud -keyalg RSA -keysize 2048 -validity 3650 \
    -dname "CN=RadarPilot HUD, OU=GameRader, O=GameRader, C=CN" >/dev/null 2>&1
  chmod 600 "$KEYSTORE"
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:radarpilot --key-pass pass:radarpilot \
  --ks-key-alias hud --out "$OUT_APK" "$BUILD/aligned.apk"
"$BT/apksigner" verify "$OUT_APK"
ls -lh "$OUT_APK"
