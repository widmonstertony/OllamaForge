#!/bin/bash
# Create the iOS App ID with HomeKit first and then build the Mac Catalyst target.
set -euo pipefail
cd "$(dirname "$0")"
: "${DEVELOPMENT_TEAM:?Set DEVELOPMENT_TEAM}"
: "${LAMP_BUNDLE_ID:?Set a unique LAMP_BUNDLE_ID}"
test -s Source/Binding.swift || { echo "Missing local Source/Binding.swift" >&2; exit 1; }
xcodegen generate
args=(-quiet -project JarvisLamp.xcodeproj -scheme JarvisLamp -configuration Debug
      -derivedDataPath "$PWD/DerivedData" "DEVELOPMENT_TEAM=$DEVELOPMENT_TEAM"
      "PRODUCT_BUNDLE_IDENTIFIER=$LAMP_BUNDLE_ID" -allowProvisioningUpdates)
xcodebuild "${args[@]}" -destination 'generic/platform=iOS' build
xcodebuild "${args[@]}" -destination 'platform=macOS,variant=Mac Catalyst' build
app=DerivedData/Build/Products/Debug-maccatalyst/JarvisLamp.app
codesign --verify --deep --strict "$app"
codesign -d --entitlements - --xml "$app" 2>/dev/null | python3 -c 'import sys,plistlib;sys.exit(0 if plistlib.loads(sys.stdin.buffer.read()).get("com.apple.developer.homekit") is True else 1)'
mkdir -p ../runtime
ditto "$app" ../runtime/JarvisLamp.app
codesign --verify --deep --strict ../runtime/JarvisLamp.app
echo "Signed app installed. Run the read-only test before enabling the backend."
