#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="/Users/ysdmh/workspace/local-mcp"
APP_BUNDLE="/Applications/LocalMCP.app"
APP_RES_DIR="$APP_BUNDLE/Contents/Resources/app"
UPSTREAM_URL="https://github.com/ssesweb/local-mcp.git"
UPSTREAM_BRANCH="main"
DATA_DIR="/Users/ysdmh/Library/Application Support/local-mcp"

REBUILD_APP=0
SKIP_MERGE=0
PUSH_ORIGIN=0

for arg in "$@"; do
  case "$arg" in
    --rebuild-app) REBUILD_APP=1 ;;
    --skip-merge)  SKIP_MERGE=1 ;;
    --push)        PUSH_ORIGIN=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/sync-upstream-and-apply.sh [options]

Options:
  --rebuild-app   强制重新打包 LocalMCP.app 并覆盖 /Applications/LocalMCP.app（适合 desktop/ 或 Electron 升级）
  --skip-merge    跳过上游 merge，仅验证并重新同步到本地应用
  --push          合并且验证通过后自动 git push origin main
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

BEFORE_HEAD="$(git rev-parse HEAD)"
DESKTOP_CHANGED=0
PKG_CHANGED=0

# 2. 拉取并合并上游最新代码（保留本仓库二开改动）
if [[ "$SKIP_MERGE" -eq 0 ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "[sync] 工作区存在未提交改动，请先 git commit 或 git stash 后再合并上游。" >&2
    git status -s >&2
    exit 1
  fi

  echo "[sync] 拉取上游 $UPSTREAM_URL ($UPSTREAM_BRANCH)..."
  git fetch upstream "$UPSTREAM_BRANCH" --tags

  BEHIND_COUNT="$(git rev-list --count "HEAD..upstream/$UPSTREAM_BRANCH")"
  if [[ "$BEHIND_COUNT" -eq 0 ]]; then
    echo "[sync] 当前已是上游最新代码，无需合并。"
  else
    echo "[sync] 发现上游新增 $BEHIND_COUNT 个提交，开始 merge..."
    if ! git merge --no-edit "upstream/$UPSTREAM_BRANCH"; then
      echo "" >&2
      echo "[sync] 合并出现冲突！请先手动解决冲突并 git commit，然后执行：" >&2
      echo "       $REPO_DIR/scripts/sync-upstream-and-apply.sh --skip-merge" >&2
      exit 2
    fi

    if git diff --name-only "$BEFORE_HEAD..HEAD" | grep -q '^desktop/'; then
      DESKTOP_CHANGED=1
    fi
    if git diff --name-only "$BEFORE_HEAD..HEAD" | grep -q '^package\(\-lock\)\?\.json$'; then
      PKG_CHANGED=1
    fi
  fi
fi

# 3. 如有依赖变化则安装依赖
if [[ "$PKG_CHANGED" -eq 1 || ! -d "$REPO_DIR/node_modules" ]]; then
  echo "[sync] 检测到依赖变化，执行 npm install..."
  npm install --no-audit --no-fund
fi

# 4. 校验 OpenViking 二开能力是否完整且可用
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
  throw new Error("Missing OpenViking API key from ovcli.conf");
}
let blocked = false;
try {
  await tools.get("ov_list").handler({ uri: "viking://user/other_user/memories" }, { authContext: { kind: "secret" } });
} catch {
  blocked = true;
}
if (!blocked) throw new Error("Cross-space guard failed");
console.log("[sync] OpenViking 5 个工具与 default/ysdmh 空间锁定校验通过");
'

# 5. 替换本地应用
if [[ "$REBUILD_APP" -eq 1 || "$DESKTOP_CHANGED" -eq 1 ]]; then
  echo "[sync] 检测到 desktop/ 更新或指定了 --rebuild-app，开始重新打包 LocalMCP.app..."
  npm run desktop:release-mac
  BUILT_APP="$(find "$REPO_DIR/dist-release" -maxdepth 4 -name "LocalMCP.app" -type d | head -n 1 || true)"
  if [[ -z "$BUILT_APP" ]]; then
    echo "[sync] 未在 dist-release 中找到打包好的 LocalMCP.app" >&2
    exit 1
  fi
  echo "[sync] 退出旧版 LocalMCP.app 并替换为新打包版本..."
  osascript -e 'quit app "LocalMCP"' 2>/dev/null || true
  sleep 2
  rm -rf "${APP_BUNDLE}.prev"
  if [[ -d "$APP_BUNDLE" ]]; then
    mv "$APP_BUNDLE" "${APP_BUNDLE}.prev"
  fi
  cp -R "$BUILT_APP" "$APP_BUNDLE"
  # 仍然将打包后的 src 软链回源码目录，方便后续继续热更
  mv "$APP_RES_DIR/src" "$APP_RES_DIR/src.bundled"
  ln -s "$REPO_DIR/src" "$APP_RES_DIR/src"
  open -a "$APP_BUNDLE"
  echo "[sync] 已替换并重启 $APP_BUNDLE（旧版备份在 ${APP_BUNDLE}.prev）"
else
  # 仅 src/ 或配置变更：确保软链完整，如有新增生产依赖同步 package/node_modules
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

  # 如果正在运行，提示通过 MCP self_update(reload) 或重启 App 生效
  if pgrep -f "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP" >/dev/null 2>&1; then
    echo "[sync] 本地 LocalMCP.app 正在运行；可调用 self_update(action='reload') 热重载后端，或重启 LocalMCP.app。"
  else
    open -a "$APP_BUNDLE"
    echo "[sync] 已启动 $APP_BUNDLE"
  fi
fi

# 6. 可选推送到个人 fork
if [[ "$PUSH_ORIGIN" -eq 1 ]]; then
  echo "[sync] 推送合并结果到 origin/main..."
  git push origin main
fi

echo "[sync] 完成！当前版本: $(node -p "require('./package.json').version") ($(git rev-parse --short HEAD))"
