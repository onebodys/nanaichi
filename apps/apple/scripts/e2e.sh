#!/bin/sh
# iPhone のアプリを iOS のシミュレーターで E2E テスト（e2e と @e2e-dev/mobile、apps/apple/e2e）で確かめる（Issue #75）。
#
#   sh scripts/e2e.sh                              すべてのテスト
#   sh scripts/e2e.sh tests/one-round.e2e.ts       そのファイルだけ（引数は e2e run にそのまま渡す）
#
# デバッグのビルドを作ってシミュレーターに入れ、e2e を走らせる。撮った画面は e2e/.e2e/screenshots/<名前>.png に書き出す。
# シミュレーターは IPHONE_SIMULATOR（名前）で選べる。なければ入っている iPhone のうち、いちばん新しい OS のもの
# （scripts/ui-test.sh と同じ）。名前を選んで、その名前のシミュレーターがなければ、同じ名前の機種で作る。
# このスクリプトが起動したシミュレーターだけを、通っても落ちても終わったあとに止める。
#
# e2e は agent-device でシミュレーターを動かす。agent-device は終わっても常駐し、シミュレーターの中で XCTest の
# ランナー（xcodebuild）を動かし続けるので、常駐の状態の置き場所（AGENT_DEVICE_STATE_DIR）をこのワークツリーの
# e2e/.agent-device に分け、終わったらその常駐だけを止める（止めるとランナーも止まる）
set -eu
cd "$(dirname "$0")/.."
root=$(pwd)

name=${IPHONE_SIMULATOR:-}
export AGENT_DEVICE_STATE_DIR="$root/e2e/.agent-device"

booted=
cleanup() {
  daemon="$AGENT_DEVICE_STATE_DIR/daemon.json"
  if [ -f "$daemon" ]; then
    # 書きかけで読めなくても、シミュレーターは止める
    pid=$(jq -r '.pid // empty' "$daemon" 2>/dev/null || true)
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || true
    fi
  fi
  if [ -n "$booted" ]; then
    xcrun simctl shutdown "$booted" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 名前が $name に合う（なければ名前が iPhone で始まる）もののうち、いちばん新しい OS のもの
find_iphone() {
  xcrun simctl list devices available --json |
    jq -r --arg name "$name" '[.devices | to_entries[]
      | (.key | capture("iOS-(?<major>[0-9]+)-(?<minor>[0-9]+)") | [(.major | tonumber), (.minor | tonumber)]) as $version
      | .value[] | select(if $name == "" then (.name | startswith("iPhone")) else .name == $name end)
      | {version: $version, udid}] | sort_by(.version) | last | .udid // empty'
}
udid=$(find_iphone)
if [ -z "$udid" ] && [ -z "$name" ]; then
  echo "iPhone のシミュレーターがありません（xcodebuild -downloadPlatform iOS で入れる）" >&2
  exit 1
fi
if [ -z "$udid" ]; then
  created=$(xcrun simctl list runtimes available --json |
    jq -r --arg name "$name" '[.runtimes[] | select(.platform == "iOS") | . as $runtime
      | .supportedDeviceTypes[] | select(.name == $name)
      | {version: ($runtime.version | split(".") | map(tonumber)), runtime: $runtime.identifier, type: .identifier}]
      | sort_by(.version) | last | if . == null then empty else "\(.type) \(.runtime)" end')
  if [ -z "$created" ]; then
    echo "${name} のシミュレーターを作れません（xcodebuild -downloadPlatform iOS で入れる）" >&2
    exit 1
  fi
  # shellcheck disable=SC2086 # 機種と OS の識別子の2つに分ける
  udid=$(xcrun simctl create "$name" $created)
fi

# 前から起動していたものは simctl boot が断るので、終わっても止めない（scripts/ui-test.sh と同じ）。
# ほかの理由で起動できなければ、起動を待ち続けずにすぐ落とす
booted=$udid
if ! error=$(xcrun simctl boot "$udid" 2>&1); then
  booted=
  case "$error" in
    *"current state: Booted"*) ;;
    *)
      echo "$error" >&2
      exit 1
      ;;
  esac
fi
xcrun simctl bootstatus "$udid" >/dev/null
# 新しいシミュレーターは英語のキーボードを初めて出すときに「なぞって入力」の説明を重ねる。説明はもう見たことにしておく
xcrun simctl spawn "$udid" defaults write com.apple.keyboard.preferences DidShowContinuousPathIntroduction -bool true
echo "iPhone のアプリを ${udid} のシミュレーターで確かめる"

xcodegen generate --quiet
xcodebuild build \
  -project Nanaichi.xcodeproj \
  -scheme NanaichiPhone \
  -configuration Debug \
  -destination "platform=iOS Simulator,id=$udid" \
  -derivedDataPath .e2e-build \
  -quiet
xcrun simctl install "$udid" .e2e-build/Build/Products/Debug-iphonesimulator/nanaichi.app

cd e2e
rm -rf .e2e/screenshots
E2E_IPHONE_SIMULATOR=$udid node_modules/.bin/e2e run "$@"
