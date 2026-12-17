#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="/Users/ysdmh/workspace/local-mcp"
APP_BUNDLE="/Applications/LocalMCP.app"
APP_RES_DIR="$APP_BUNDLE/Contents/Resources/app"
UPSTREAM_URL="https://github.com/ssesweb/local-mcp.git"
UPSTREAM_BRANCH="main"
WORKTREE_DIR="/tmp/local-mcp-upgrade"
UPGRADE_BRANCH="upgrade/upstream-main"

REBUILD_APP=0
SKIP_MERGE=0
PUSH_ORIGIN=0
DETACHED_CUTOVER=0
ISOLATED=0

for arg in "$@"; do
  case "$arg" in
    --rebuild-app)      REBUILD_APP=1 ;;
    --skip-merge)       SKIP_MERGE=1 ;;
    --push)             PUSH_ORIGIN=1 ;;
    --detached-cutover) DETACHED_CUTOVER=1; ISOLATED=1 ;;
    --isolated)         ISOLATED=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/sync-upstream-and-apply.sh [options]

Options:
  --rebuild-app       强制重新打包 LocalMCP.app 并替换 /Applications/LocalMCP.app（desktop/ 变更会自动触发）
  --skip-merge        跳过上游 merge，仅验证、构建并同步到本地应用
  --isolated          在独立 git worktree (/tmp/local-mcp-upgrade) 中执行 merge 与构建，不触碰运行中的 src/
  --detached-cutover  启用 --isolated 并通过脱离进程树的 launchd 一次性任务完成切换与重启（通过 LocalMCP 自身执行时必选）
  --push              验证通过后推送到 origin/main（使用 --no-verify 跳过上游 24 工具 / 15800B 门禁）
EOF
      exit 0
      ;;
    *)
      echo "[sync] 未知参数: $arg" >&2
      exit 1
      ;;
  esac
done

# 确保 Node 24 在 PATH 中
if ! command -v node >/dev/null 2>&1; then
  NVM_NODE_DIR="$(ls -d "$HOME/.nvm/versions/node/"* 2>/dev/null | sort -V | tail -n 1 || true)"
  if [[ -n "$NVM_NODE_DIR" ]]; then
    export PATH="$NVM_NODE_DIR/bin:$PATH"
  fi
fi
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

cd "$REPO_DIR"

# 1. 确保 upstream remote 存在
if ! git remote get-url upstream >/dev/null 2>&1; then
  echo "[sync] 添加 upstream -> $UPSTREAM_URL"
  git remote add upstream "$UPSTREAM_URL"
fi

if [[ "$SKIP_MERGE" -eq 0 && -n "$(git status --porcelain)" ]]; then
  echo "[sync] 工作区存在未提交改动，请先 git commit 或 git stash 后再合并上游。" >&2
  git status -s >&2
  exit 1
fi

BEFORE_HEAD="$(git rev-parse HEAD)"
BACKUP_BRANCH="backup/pre-upgrade-$(node -p "require('./package.json').version" 2>/dev/null || date +%Y%m%d%H%M%S)"
git branch -f "$BACKUP_BRANCH" "$BEFORE_HEAD"
echo "[sync] 已更新回滚分支: $BACKUP_BRANCH -> $(git rev-parse --short "$BEFORE_HEAD")"

TARGET_DIR="$REPO_DIR"
if [[ "$ISOLATED" -eq 1 ]]; then
  if [[ -d "$WORKTREE_DIR" ]]; then
    git worktree remove --force "$WORKTREE_DIR" 2>/dev/null || rm -rf "$WORKTREE_DIR"
  fi
  git worktree prune 2>/dev/null || true
  git branch -D "$UPGRADE_BRANCH" 2>/dev/null || true
  git worktree add -b "$UPGRADE_BRANCH" "$WORKTREE_DIR" HEAD
  TARGET_DIR="$WORKTREE_DIR"
  echo "[sync] 已创建隔离 worktree: $TARGET_DIR ($UPGRADE_BRANCH)"
fi

cd "$TARGET_DIR"
DESKTOP_CHANGED=0
PKG_CHANGED=0
WEB_UI_CHANGED=0

# 2. 拉取并合并上游最新代码（保留本仓库二开改动）
if [[ "$SKIP_MERGE" -eq 0 ]]; then
  echo "[sync] 拉取上游 $UPSTREAM_URL ($UPSTREAM_BRANCH)..."
  git fetch upstream "$UPSTREAM_BRANCH" --tags

  BEHIND_COUNT="$(git rev-list --count "HEAD..upstream/$UPSTREAM_BRANCH")"
  if [[ "$BEHIND_COUNT" -eq 0 ]]; then
    echo "[sync] 当前已是上游最新代码，无需合并。"
  else
    echo "[sync] 发现上游新增 $BEHIND_COUNT 个提交，开始 merge..."
    if ! git merge --no-edit "upstream/$UPSTREAM_BRANCH"; then
      echo "" >&2
      echo "[sync] 合并出现冲突！请在 $TARGET_DIR 解决冲突并 git commit，然后继续验证与切换。" >&2
      exit 2
    fi

    CHANGED_LIST="$(git diff --name-only "$BEFORE_HEAD..HEAD")"
    if printf '%s\n' "$CHANGED_LIST" | grep -q '^desktop/'; then
      DESKTOP_CHANGED=1
    fi
    if printf '%s\n' "$CHANGED_LIST" | grep -q '^package\(\-lock\)\?\.json$'; then
      PKG_CHANGED=1
    fi
    if printf '%s\n' "$CHANGED_LIST" | grep -qE '^(src/ui/public/|scripts/build-web-ui\.mjs$)'; then
      WEB_UI_CHANGED=1
    fi
  fi
fi

# 3. 如有依赖变化或缺少 node_modules 则安装依赖（隔离 ~/.npmrc 规避 npm 12 EALLOWSCRIPTS）
if [[ "$PKG_CHANGED" -eq 1 || ! -d "$TARGET_DIR/node_modules" ]]; then
  echo "[sync] 安装/同步依赖..."
  NPM_CONFIG_USERCONFIG=/dev/null npm install --no-audit --no-fund
fi

# 4. 语法检查与 OpenViking 二开冒烟校验
echo "[sync] 运行核心文件语法检查..."
for f in src/core/config.js src/server.js src/tools/openviking.js src/tools/batch.js src/tools/apply-patch.js src/tools/registry.js src/core/ov-archiver.js src/core/gemini-web-bridge.js bin/gemini-web-acp.mjs; do
  if [[ -f "$f" ]]; then
    node --check "$f"
  fi
done

echo "[sync] 运行 OpenViking 冒烟验证..."
node --input-type=module -e '
import { createRuntimeConfig } from "./src/core/config.js";
import { createOpenVikingTools, resolveOpenVikingSpace, resolveOpenVikingApiKey } from "./src/tools/openviking.js";

const config = createRuntimeConfig({ cwd: process.cwd(), env: { ...process.env, ALLOW_WRITES: "1" } });
const auth = { requireReadAuth() {}, requireCapability() {} };
const tools = new Map(createOpenVikingTools({ config, auth }).map(t => [t.name, t]));
for (const name of ["ov_find", "ov_search", "ov_read", "ov_list", "ov_remember"]) {
  if (!tools.has(name)) throw new Error("Missing tool: " + name);
}
const space = resolveOpenVikingSpace(config.state);
if (space.account !== "default" || space.user !== "ysdmh") {
  throw new Error("Space lock mismatch: " + space.account + "/" + space.user);
}
if (!resolveOpenVikingApiKey(config.state)) {
  throw new Error("Missing OpenViking API key from ~/.openviking/ovcli.conf");
}
let blocked = false;
try {
  await tools.get("ov_list").handler({ uri: "viking://user/miaoyuyu/memories" }, { authContext: { kind: "secret-key" } });
} catch {
  blocked = true;
}
if (!blocked) throw new Error("Cross-space guard failed");
console.log("[sync] OpenViking 5 个工具与 default/ysdmh 空间锁定校验通过");
'

# 5. 构建与替换本地应用
NEED_REBUILD=0
if [[ "$REBUILD_APP" -eq 1 || "$DESKTOP_CHANGED" -eq 1 ]]; then
  NEED_REBUILD=1
fi

if [[ "$NEED_REBUILD" -eq 1 ]]; then
  echo "[sync] 检测到 desktop/ 更新或指定了 --rebuild-app，开始重新打包 LocalMCP.app..."
  NPM_CONFIG_USERCONFIG=/dev/null node desktop/build/build-release-mac.cjs
  BUILT_APP="$(find "$TARGET_DIR/dist-release" -maxdepth 4 -name "LocalMCP.app" -type d | head -n 1 || true)"
  if [[ -z "$BUILT_APP" ]]; then
    echo "[sync] 未在 dist-release 中找到打包好的 LocalMCP.app" >&2
    exit 1
  fi

  if [[ "$DETACHED_CUTOVER" -eq 1 ]]; then
    STAGED_APP="/tmp/LocalMCP-staged.app"
    STAGED_ASSETS="/tmp/localmcp-staged-assets"
    CUTOVER_SH="/tmp/localmcp-cutover.sh"
    CUTOVER_PLIST="/tmp/com.ysdmh.localmcp-cutover.plist"
    rm -rf "$STAGED_APP" "$STAGED_ASSETS"
    mkdir -p "$STAGED_ASSETS"
    /usr/bin/ditto "$BUILT_APP" "$STAGED_APP"
    mv "$STAGED_APP/Contents/Resources/app/src" "$STAGED_APP/Contents/Resources/app/src.bundled"
    ln -s "$REPO_DIR/src" "$STAGED_APP/Contents/Resources/app/src"
    [[ -d "$TARGET_DIR/src/ui/public-dist" ]] && /usr/bin/ditto "$TARGET_DIR/src/ui/public-dist" "$STAGED_ASSETS/public-dist"
    [[ -d "$TARGET_DIR/desktop/renderer-dist" ]] && /usr/bin/ditto "$TARGET_DIR/desktop/renderer-dist" "$STAGED_ASSETS/renderer-dist"

    cat <<CUTOVER_EOF >"$CUTOVER_SH"
#!/usr/bin/env bash
set -euo pipefail
LOG="/tmp/localmcp-cutover.log"
: >"\$LOG"
exec >>"\$LOG" 2>&1
log() { printf '[%s] %s\n' "\$(date '+%Y-%m-%d %H:%M:%S')" "\$*"; }
export PATH="$(dirname "$(command -v node)"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

log "=== Detached cutover started (pid=\$\$, ppid=\$PPID) ==="
sleep 4

osascript -e 'quit app "LocalMCP"' 2>/dev/null || true
for _ in \$(seq 1 16); do
  pgrep -f "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP" >/dev/null 2>&1 || break
  sleep 0.5
done
pkill -TERM -f "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP" 2>/dev/null || true
sleep 1
pkill -KILL -f "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP" 2>/dev/null || true

cd "$REPO_DIR"
git merge --ff-only "$UPGRADE_BRANCH"
if [[ -d "$STAGED_ASSETS/public-dist" ]]; then
  rm -rf "$REPO_DIR/src/ui/public-dist"
  /usr/bin/ditto "$STAGED_ASSETS/public-dist" "$REPO_DIR/src/ui/public-dist"
fi
if [[ -d "$STAGED_ASSETS/renderer-dist" ]]; then
  rm -rf "$REPO_DIR/desktop/renderer-dist"
  /usr/bin/ditto "$STAGED_ASSETS/renderer-dist" "$REPO_DIR/desktop/renderer-dist"
fi

rm -rf "${APP_BUNDLE}.prev"
[[ -d "$APP_BUNDLE" ]] && mv "$APP_BUNDLE" "${APP_BUNDLE}.prev"
if ! mv "$STAGED_APP" "$APP_BUNDLE" 2>/dev/null; then
  /usr/bin/ditto "$STAGED_APP" "$APP_BUNDLE"
  rm -rf "$STAGED_APP"
fi
xattr -dr com.apple.quarantine "$APP_BUNDLE" 2>/dev/null || true

open -a "$APP_BUNDLE"
READY=0
for _ in \$(seq 1 50); do
  if pgrep -f "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP" >/dev/null 2>&1 \\
     && lsof -nP -iTCP:25614 -sTCP:LISTEN >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done

if [[ "\$READY" -eq 1 ]]; then
  log "CUTOVER_SUCCESS! LocalMCP is listening on 127.0.0.1:25614"
  if [[ -d "$WORKTREE_DIR/node_modules" ]]; then
    rm -rf "$REPO_DIR/node_modules.old"
    [[ -d "$REPO_DIR/node_modules" ]] && mv "$REPO_DIR/node_modules" "$REPO_DIR/node_modules.old"
    mv "$WORKTREE_DIR/node_modules" "$REPO_DIR/node_modules" 2>/dev/null || /usr/bin/ditto "$WORKTREE_DIR/node_modules" "$REPO_DIR/node_modules"
    rm -rf "$REPO_DIR/node_modules.old"
  fi
  cd "$REPO_DIR"
  git worktree remove --force "$WORKTREE_DIR" 2>/dev/null || true
  rm -rf "$WORKTREE_DIR" "$STAGED_ASSETS"
  git worktree prune 2>/dev/null || true
  git branch -D "$UPGRADE_BRANCH" 2>/dev/null || true
  if [[ "$PUSH_ORIGIN" -eq 1 ]]; then
    git push --no-verify origin main && log "PUSH_OK" || log "PUSH_FAILED"
  fi
else
  log "ERROR: New LocalMCP failed to start in 25s, rolling back..."
  pkill -KILL -f "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP" 2>/dev/null || true
  rm -rf "${APP_BUNDLE}.failed"
  mv "$APP_BUNDLE" "${APP_BUNDLE}.failed" 2>/dev/null || true
  mv "${APP_BUNDLE}.prev" "$APP_BUNDLE"
  cd "$REPO_DIR"
  git reset --hard "$BACKUP_BRANCH"
  open -a "$APP_BUNDLE"
  log "CUTOVER_ROLLED_BACK"
fi
rm -f "$CUTOVER_PLIST"
log "=== Detached cutover finished ==="
CUTOVER_EOF
    chmod +x "$CUTOVER_SH"

    cat <<PLIST_EOF >"$CUTOVER_PLIST"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.ysdmh.localmcp-cutover</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$CUTOVER_SH</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>AbandonProcessGroup</key>
  <true/>
</dict>
</plist>
PLIST_EOF

    UID_NUM="$(id -u)"
    launchctl bootout "gui/${UID_NUM}/com.ysdmh.localmcp-cutover" 2>/dev/null || true
    launchctl bootstrap "gui/${UID_NUM}" "$CUTOVER_PLIST"
    echo "[sync] 已启动脱离进程树的 launchd 切换任务（日志：/tmp/localmcp-cutover.log），LocalMCP 将在 4 秒后无缝重启。"
    exit 0
  fi

  # 本地终端直接执行时的同步替换路径
  if [[ "$ISOLATED" -eq 1 ]]; then
    cd "$REPO_DIR"
    git merge --ff-only "$UPGRADE_BRANCH"
    [[ -d "$TARGET_DIR/src/ui/public-dist" ]] && rm -rf "$REPO_DIR/src/ui/public-dist" && /usr/bin/ditto "$TARGET_DIR/src/ui/public-dist" "$REPO_DIR/src/ui/public-dist"
    [[ -d "$TARGET_DIR/desktop/renderer-dist" ]] && rm -rf "$REPO_DIR/desktop/renderer-dist" && /usr/bin/ditto "$TARGET_DIR/desktop/renderer-dist" "$REPO_DIR/desktop/renderer-dist"
  fi
  echo "[sync] 退出旧版 LocalMCP.app 并替换为新打包版本..."
  osascript -e 'quit app "LocalMCP"' 2>/dev/null || true
  sleep 2
  rm -rf "${APP_BUNDLE}.prev"
  if [[ -d "$APP_BUNDLE" ]]; then
    mv "$APP_BUNDLE" "${APP_BUNDLE}.prev"
  fi
  /usr/bin/ditto "$BUILT_APP" "$APP_BUNDLE"
  mv "$APP_RES_DIR/src" "$APP_RES_DIR/src.bundled"
  ln -s "$REPO_DIR/src" "$APP_RES_DIR/src"
  xattr -dr com.apple.quarantine "$APP_BUNDLE" 2>/dev/null || true
  open -a "$APP_BUNDLE"
  echo "[sync] 已替换并重启 $APP_BUNDLE（旧版备份在 ${APP_BUNDLE}.prev）"
  if [[ "$ISOLATED" -eq 1 ]]; then
    cd "$REPO_DIR"
    git worktree remove --force "$WORKTREE_DIR" 2>/dev/null || true
    rm -rf "$WORKTREE_DIR"
    git worktree prune 2>/dev/null || true
    git branch -D "$UPGRADE_BRANCH" 2>/dev/null || true
  fi
else
  # 仅 src/ 或配置变更
  if [[ "$WEB_UI_CHANGED" -eq 1 ]] && node -e 'process.exit(require("./package.json").scripts?.["ui:web"] ? 0 : 1)'; then
    echo "[sync] 重新构建 Web UI 产物..."
    NPM_CONFIG_USERCONFIG=/dev/null npm run ui:web
  fi
  if [[ "$ISOLATED" -eq 1 ]]; then
    cd "$REPO_DIR"
    git merge --ff-only "$UPGRADE_BRANCH"
    [[ -d "$TARGET_DIR/src/ui/public-dist" ]] && rm -rf "$REPO_DIR/src/ui/public-dist" && /usr/bin/ditto "$TARGET_DIR/src/ui/public-dist" "$REPO_DIR/src/ui/public-dist"
    git worktree remove --force "$WORKTREE_DIR" 2>/dev/null || true
    rm -rf "$WORKTREE_DIR"
    git worktree prune 2>/dev/null || true
    git branch -D "$UPGRADE_BRANCH" 2>/dev/null || true
  fi

  if [[ ! -L "$APP_RES_DIR/src" || "$(readlink "$APP_RES_DIR/src")" != "$REPO_DIR/src" ]]; then
    if [[ -e "$APP_RES_DIR/src" && ! -L "$APP_RES_DIR/src" ]]; then
      mv "$APP_RES_DIR/src" "$APP_RES_DIR/src.orig-$(date +%Y%m%d%H%M%S)"
    else
      rm -f "$APP_RES_DIR/src"
    fi
    ln -s "$REPO_DIR/src" "$APP_RES_DIR/src"
    echo "[sync] 已将 $APP_RES_DIR/src 软链至 $REPO_DIR/src"
  fi

  if [[ "$PKG_CHANGED" -eq 1 ]]; then
    echo "[sync] 同步生产依赖到 $APP_RES_DIR/node_modules..."
    cp "$REPO_DIR/package.json" "$APP_RES_DIR/package.json"
    rsync -a --delete "$REPO_DIR/node_modules/" "$APP_RES_DIR/node_modules/"
  fi

  if pgrep -f "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP" >/dev/null 2>&1; then
    echo "[sync] 本地 LocalMCP.app 正在运行；可调用 localmcp_info(action='reload') 热重载后端，或重启 LocalMCP.app。"
  else
    open -a "$APP_BUNDLE"
    echo "[sync] 已启动 $APP_BUNDLE"
  fi
fi

# 6. 可选推送到个人 fork（使用 --no-verify 跳过上游 24 工具 / 15800B 门禁）
if [[ "$PUSH_ORIGIN" -eq 1 ]]; then
  cd "$REPO_DIR"
  echo "[sync] 推送合并结果到 origin/main..."
  git push --no-verify origin main
fi

cd "$REPO_DIR"
echo "[sync] 完成！当前版本: $(node -p "require('./package.json').version") ($(git rev-parse --short HEAD))"
