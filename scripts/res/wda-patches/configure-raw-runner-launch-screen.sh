#!/bin/bash
set -euo pipefail

# Xcode creates the host from the XCTest template; WebDriverAgentRunner/Info.plist
# is for the nested .xctest, not this outer app. Set this before signing.
plist="${1:?pass the generated outer runner Info.plist}"
[[ $(/usr/bin/plutil -extract CFBundleIdentifier raw "$plist") == com.example.T44WDA2.xctrunner ]]
/usr/bin/plutil -insert UILaunchScreen -xml '<dict/>' "$plist"
/usr/bin/plutil -lint "$plist"
