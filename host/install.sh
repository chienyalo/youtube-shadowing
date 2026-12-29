#!/bin/bash
# 把翻譯小程式註冊給 Chrome（只需要跑一次；搬動資料夾後要重跑）
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
ID="$(cat "$DIR/extension-id.txt")"
chmod +x "$DIR/ylt_host.py"

# 檢查需求（只提醒，不擋安裝）
if ! xcode-select -p >/dev/null 2>&1; then
  echo "⚠️  還沒安裝 macOS 開發者工具，/usr/bin/python3 無法執行。請先跑：xcode-select --install"
fi
if [ ! -s "$HOME/.config/ylt/claude_path.txt" ] && ! PATH="$HOME/.local/bin:$HOME/.claude/local:/opt/homebrew/bin:/usr/local/bin:$PATH" command -v claude >/dev/null 2>&1; then
  echo "⚠️  找不到 claude 指令。請先安裝並登入 Claude Code：https://claude.com/claude-code"
fi

SUPPORT="$HOME/Library/Application Support"
for BROWSER in "Google/Chrome"; do
  [ -d "$SUPPORT/$BROWSER" ] || continue
  DEST="$SUPPORT/$BROWSER/NativeMessagingHosts"
  mkdir -p "$DEST"
  cat > "$DEST/com.ylt.claude.json" <<JSON
{
  "name": "com.ylt.claude",
  "description": "YouTube Shadowing：用 claude -p 翻譯",
  "path": "$DIR/ylt_host.py",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$ID/"]
}
JSON
  echo "已註冊：$BROWSER"
done
echo "完成。請到 chrome://extensions 重新載入擴充功能。"
