#!/bin/bash
# 把 npm run build:mac 打出的 dmg 發佈成 GitHub Release，全部上傳成功後刪除本機的 dmg 與 blockmap，
# 避免 Spotlight／Launchpad 同時列出安裝好的 app 與留在 release/ 的安裝檔。
#
# 用法：scripts/publish-release.sh <Release 內文的 markdown 檔>
# 版號取自 package.json（tag 為 v<version>），目標 commit 為目前的 HEAD，須先 push。
# token 讀自 ~/.config/shark-terminal/github-release-token（Shark0 的 fine-grained PAT，只限這個 repo）。
set -euo pipefail

REPO='Shark0/Shark-Terminal'
ARCHES=(arm64 x64)
TOKEN_FILE="$HOME/.config/shark-terminal/github-release-token"

body_file="${1:-}"
if [[ -z "$body_file" || ! -f "$body_file" ]]; then
  echo "用法：$0 <Release 內文的 markdown 檔>" >&2
  exit 1
fi

cd "$(dirname "$0")/.."
if [[ -n "$(git status --porcelain)" ]]; then
  echo "工作目錄有未提交的變更，Release 會對不上 commit，中止" >&2
  exit 1
fi
for arch in "${ARCHES[@]}"; do
  if [[ ! -f "release/SharkTerminal-$arch.dmg" ]]; then
    echo "找不到 release/SharkTerminal-$arch.dmg，請先 npm run build:mac" >&2
    exit 1
  fi
done

version=$(node -p "require('./package.json').version")
tag="v$version"
# target_commitish 必須是完整 SHA，短 SHA 會 422
sha=$(git rev-parse HEAD)

# token 只寫進 600 權限的 header 暫存檔，不出現在指令列與輸出裡
header=$(mktemp)
chmod 600 "$header"
trap 'rm -f "$header"' EXIT
printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")" > "$header"

payload=$(node -e '
  const fs = require("fs")
  const [tag, sha, file] = process.argv.slice(1)
  process.stdout.write(JSON.stringify({ tag_name: tag, target_commitish: sha, name: tag, body: fs.readFileSync(file, "utf8") }))
' "$tag" "$sha" "$body_file")

release_id=$(curl -sS -H @"$header" -H 'Accept: application/vnd.github+json' -X POST \
  --data "$payload" "https://api.github.com/repos/$REPO/releases" |
  node -e '
    const d = JSON.parse(require("fs").readFileSync(0, "utf8"))
    if (!d.id) { console.error("建立 Release 失敗：" + JSON.stringify(d)); process.exit(1) }
    console.log(d.id)
  ')
echo "已建立 Release $tag（id $release_id）"

for arch in "${ARCHES[@]}"; do
  dmg="release/SharkTerminal-$arch.dmg"
  local_size=$(stat -f %z "$dmg")
  # 檔名固定，README 的 releases/latest/download/ 固定網址靠它
  curl -sS -H @"$header" -H 'Content-Type: application/octet-stream' --data-binary @"$dmg" \
    "https://uploads.github.com/repos/$REPO/releases/$release_id/assets?name=SharkTerminal-$arch.dmg" |
    node -e '
      const d = JSON.parse(require("fs").readFileSync(0, "utf8"))
      const expected = Number(process.argv[1])
      if (d.state !== "uploaded" || d.size !== expected) {
        console.error("上傳失敗或大小不符：" + JSON.stringify({ name: d.name, state: d.state, size: d.size, expected, message: d.message }))
        process.exit(1)
      }
    ' "$local_size"
  echo "已上傳 SharkTerminal-$arch.dmg（$local_size bytes）"
done

# 全部上傳成功才刪：任何一個失敗 set -e 會在上面中止，本機檔案保留以便重試
for arch in "${ARCHES[@]}"; do
  rm -f "release/SharkTerminal-$arch.dmg" "release/SharkTerminal-$arch.dmg.blockmap"
done
echo "已刪除本機的 dmg 與 blockmap：https://github.com/$REPO/releases/tag/$tag"
