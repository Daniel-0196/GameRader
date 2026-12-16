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
OUT_APK="${1:-/Users/mac/work/game-rader/RadarPilot-v6.apk}"
BUILD="$ROOT/build"
KEYSTORE="$HOME/.config/gamerader/radarpilot-hud-debug.jks"

rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/obj" "$BUILD/dex" "$(dirname "$KEYSTORE")" "$(dirname "$OUT_APK")"

# 1. Compile XML resources (res/xml/accessibility_config.xml) with aapt2
"$BT/aapt2" compile --dir "$ROOT/res" -o "$BUILD/res.zip"

# 2. Link manifest + resources into base APK skeleton
"$BT/aapt2" link \
  --manifest "$ROOT/AndroidManifest.xml" \
  -I "$PLATFORM" \
  "$BUILD/res.zip" \
  --java "$BUILD/gen" \
  -o "$BUILD/base.apk" \
  --auto-add-overlay

# 3. Compile Java 11 sources (Android 8-15 universal bytecode)
javac -source 11 -target 11 -classpath "$PLATFORM" -d "$BUILD/obj" \
  "$ROOT/src/com/gamerader/pilot/MainActivity.java" \
  "$ROOT/src/com/gamerader/pilot/PilotAccessibilityService.java" \
  "$ROOT/src/com/gamerader/pilot/PilotOverlayView.java" \
  "$ROOT/src/com/gamerader/pilot/PilotVisionCore.java" \
  "$ROOT/src/com/gamerader/pilot/PilotVlmClient.java" \
  "$ROOT/src/com/gamerader/pilot/PilotAgentService.java"

# 4. Convert all compiled classes (including inner classes) -> classes.dex via d8
"$BT/d8" --min-api 26 --lib "$PLATFORM" --output "$BUILD/dex" \
  "$BUILD/obj/com/gamerader/pilot/"*.class

# 5. Pack classes.dex into APK + 4-byte zipalign
cp "$BUILD/base.apk" "$BUILD/unsigned.apk"
(cd "$BUILD/dex" && zip -q -u "$BUILD/unsigned.apk" classes.dex)
"$BT/zipalign" -f -p 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

# 6. Sign APK (v1 + v2 + v3) and verify
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" -storepass radarpilot -keypass radarpilot \
    -alias hud -keyalg RSA -keysize 2048 -validity 3650 \
    -dname "CN=RadarPilot v6, OU=GameRader, O=GameRader, C=CN" >/dev/null 2>&1
  chmod 600 "$KEYSTORE"
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:radarpilot --key-pass pass:radarpilot \
  --ks-key-alias hud --out "$OUT_APK" "$BUILD/aligned.apk"
"$BT/apksigner" verify --verbose "$OUT_APK" | head -n 6
ls -lh "$OUT_APK"
