#!/usr/bin/env bash
# Signs the release APK so it can be installed on phones.
# Uses .cache/android-release.jks (created on first run; KEEP IT SAFE — losing it means
# you can never publish updates under the same app identity). Override with KEYSTORE/KS_PASS.
set -euo pipefail
cd "$(dirname "$0")/.."
in=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
out=target/nanoTunnel_android_universal.apk
export KEYSTORE="${KEYSTORE:-.cache/android-release.jks}" KS_PASS="${KS_PASS:-$(cat .cache/android-ks-pass 2>/dev/null || true)}"
if [ ! -f "$KEYSTORE" ]; then
  KS_PASS=$(head -c 18 /dev/urandom | base64 | tr -d '/+='); echo -n "$KS_PASS" > .cache/android-ks-pass; chmod 600 .cache/android-ks-pass
  NT_IMAGE=nanotunnel-android dev/run.sh keytool -genkeypair -keystore "$KEYSTORE" -storepass "$KS_PASS" -alias nanotunnel \
    -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=nanoTunnel" >/dev/null 2>&1
  echo "created $KEYSTORE (password in .cache/android-ks-pass)"
fi
NT_IMAGE=nanotunnel-android dev/run.sh sh -c "
  BT=\$ANDROID_HOME/build-tools/37.0.0
  \$BT/zipalign -f -p 4 $in /tmp/aligned.apk &&
  \$BT/apksigner sign --ks $KEYSTORE --ks-pass pass:\$KS_PASS --out $out /tmp/aligned.apk &&
  \$BT/apksigner verify --print-certs $out | head -3 &&
  \$BT/aapt2 dump badging $out | grep -E '^(package|sdkVersion|targetSdkVersion|native-code|application-label):'"
ls -la "$out"
