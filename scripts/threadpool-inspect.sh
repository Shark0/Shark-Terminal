#!/bin/bash
# Shark Terminal 卡住時，讀 threadpool 的記憶體狀態並寫進 ~/.sharkterminal/diagnostics。
# 用法：scripts/threadpool-inspect.sh [pid]（需要 sudo 密碼；每次取樣會讓 app 暫停數秒）
# 請從「終端機」App 執行，不要在 Shark Terminal 的卡片裡跑：附加時 app 暫停，看不到密碼提示與輸出。
set -euo pipefail

if [[ "$(uname -m)" != arm64 ]]; then
  echo '只支援 arm64' >&2
  exit 1
fi

APP_EXECUTABLE='/Applications/Shark Terminal.app/Contents/MacOS/Shark Terminal'
pid="${1:-$(ps -axo pid=,comm= | awk -v exe="$APP_EXECUTABLE" '{ p = $1; sub(/^ *[0-9]+ /, ""); if ($0 == exe) print p }')}"
if [[ ! "$pid" =~ ^[0-9]+$ ]]; then
  echo "找不到唯一的 Shark Terminal 程序（得到：${pid:-無}），請自行帶 pid" >&2
  exit 1
fi

script_dir="$(cd "$(dirname "$0")" && pwd)"
out_dir="$HOME/.sharkterminal/diagnostics"
mkdir -p "$out_dir"
out="$out_dir/threadpool-$pid-$(date +%Y%m%dT%H%M%S).txt"

# 先要密碼，app 還沒被暫停
sudo -v

# 取樣兩次：單次可能剛好撞上工作交接的瞬間
for round in 1 2; do
  echo "== 第 $round 次取樣 $(date '+%F %T') pid=$pid"
  sudo lldb --no-lldbinit --batch -p "$pid" \
    -o "command script import '$script_dir/threadpool_lldb.py'" \
    -o threadpool \
    -o 'process detach' </dev/null
  if [[ $round == 1 ]]; then sleep 2; fi
done 2>&1 | tee "$out"

echo "結果已寫入 $out"
