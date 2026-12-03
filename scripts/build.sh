#!/usr/bin/env bash
# ============================================
# 卓动悦听 — 一键打包脚本
# 用法:
#   npm run tauri:build            # 构建 .app + .dmg
#   npm run tauri:build -- --app   # 仅构建 .app，跳过 DMG
# ============================================
set -euo pipefail

cd "$(dirname "$0")/.."
# nvm 与 externally 设置的 npm_config_prefix 冲突会直接退出（set -e 下尤甚），
# 与 tauri.conf.json 的 beforeBuildCommand 保持一致，先清掉。
unset npm_config_prefix || true
PROJECT="卓动悦听"
BUNDLE_DIR="src-tauri/target/release/bundle/macos"
# 中间的 .app 放隐藏 staging，不留在 bundle/macos/，并且存成 .app.build（去掉 .app 后缀）：
# macOS 会把带 .app 后缀的目录注册进 LaunchServices，启动台就多出一个点了跳到
# 源码目录的假图标（/Applications 里才是真装的）。隐藏目录/索引标记都挡不住它。
STAGING_DIR="src-tauri/target/release/bundle/.staging"
DMG_DIR="src-tauri/target/release/bundle/dmg"
LSREG=/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister

unregister_intermediate_app() {
  # 隐藏目录只避免普通浏览，LaunchServices 仍可能登记 .app；两条路径都要注销。
  "$LSREG" -u -f "$BUNDLE_DIR/$PROJECT.app" >/dev/null 2>&1 || true
  "$LSREG" -u -f "$STAGING_DIR/$PROJECT.app" >/dev/null 2>&1 || true
}

purge_project_registrations() {
  # 兜底：把 LaunchServices 里所有指向本仓库的 .app 注册全部注销。
  # 不依赖具体文件名，历史残留（bundle/macos、.staging、rw.* 挂载等）也能清掉。
  local abs="$PWD" n=0 p
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    "$LSREG" -u -f "$p" >/dev/null 2>&1 || true
    n=$((n + 1))
  done < <(
    "$LSREG" -dump 2>/dev/null \
      | sed -n 's/^[[:space:]]*path:[[:space:]]*\(.*\.app\) (0x[0-9a-f]*)$/\1/p' \
      | grep -F "$abs/" || true
  )
  if [ "$n" -gt 0 ]; then
    echo "   🧹 已注销 $n 条本仓库的 LaunchServices 注册"
  fi
}

# ---------- 环境初始化 ----------
echo "🔧 初始化环境..."

export NVM_DIR="$HOME/.nvm"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  . "$NVM_DIR/nvm.sh"
  # 尝试使用 22.22.3，不存在则用默认版本
  nvm use 22.22.3 --silent 2>/dev/null || nvm use default --silent 2>/dev/null || true
fi

export PATH="$HOME/.cargo/bin:$PATH"

echo "   Node: $(node -v)"
echo "   npm:  $(npm -v)"
echo "   Rust: $(rustc --version 2>/dev/null || echo '未找到 rustc')"

# ---------- 清理旧残留 ----------
echo ""
echo "🧹 清理旧构建残留..."
rm -f "$BUNDLE_DIR/rw.*.dmg"
rm -f "$DMG_DIR/卓动悦听_*.dmg"

# 清理 debug 编译产物（仅在 build 时，dev 模式不清理）
if [ -d "src-tauri/target/debug" ]; then
  echo "   🗑️ 清理 Debug 编译产物..."
  rm -rf "src-tauri/target/debug"
fi

# 清理 Next.js 构建缓存：dev 与 build 共用 .next，混用会加载旧 bundle
# （表现为起 dev 后新组件/新按钮不出现；清掉即可恢复）
echo "   🗑️ 清理 .next（避免 dev/build 产物混用）..."
rm -rf .next

# 清理 Tauri 临时文件
find "src-tauri/target" -name ".tmp_*" -delete 2>/dev/null || true

echo "   ✅ 旧构建残留已清理"

# ---------- Tauri 打包（含 beforeBuildCommand 中的 Next.js 构建 + 精简）----------
echo ""
echo "📦 [1/2] Tauri 构建 .app..."
# --bundles app 跳过 Tauri 自带的 create-dmg 流程，只生成 .app
npx tauri build --bundles app

# 立刻把 Tauri 产出的 .app 移进隐藏目录，并注销旧路径，避免 Launchpad 收进去。
#
# 关键点：暂存时把名字改成 `卓动悦听.app.build`，去掉 .app 后缀。
# 隐藏目录 / .metadata_never_index 只挡 Finder + Spotlight，挡不住 LaunchServices：
# 实测带 .app 后缀的目录会被 lsregister 登记，随后「启动台」多出一个点了跳源码
# 目录的假图标。改名成 .app.build 后，连 lsregister -f 强制注册都不收（不是 app 包），
# 这是目前唯一可靠的隔离手段；DMG 里再用回 .app 名字。
mkdir -p "$STAGING_DIR"
: > "$STAGING_DIR/.metadata_never_index"
chflags hidden "$STAGING_DIR" 2>/dev/null || true
BUILT_APP="$BUNDLE_DIR/$PROJECT.app"
APP_PATH="$STAGING_DIR/$PROJECT.app.build"
if [ -d "$BUILT_APP" ]; then
  rm -rf "$APP_PATH"
  mv "$BUILT_APP" "$APP_PATH"
fi
# 旧脚本留下的 .app 副本（会被 Launchpad 收进去）顺手清掉
rm -rf "$STAGING_DIR/$PROJECT.app"
unregister_intermediate_app
purge_project_registrations
if [ ! -d "$APP_PATH" ]; then
  echo "❌ .app 未生成，构建失败"
  exit 1
fi

APP_MB=$(du -sm "$APP_PATH" | cut -f1)
echo ""
echo "✅ .app 打包完成 (${APP_MB}MB)"
du -sh "$APP_PATH"

# ---------- 参数解析 ----------
SKIP_DMG=false
for arg in "$@"; do
  case "$arg" in
    --app|-a) SKIP_DMG=true ;;
    --help|-h)
      echo "用法: $0 [选项]"
      echo "  --app     仅构建 .app，跳过 DMG"
      echo "  --help    显示此帮助"
      exit 0
      ;;
  esac
done

# ---------- DMG ----------
if [ "$SKIP_DMG" = false ]; then
  echo ""
  echo "📦 [2/2] 生成 .dmg..."

  mkdir -p "$DMG_DIR"
  DMG_PATH="$DMG_DIR/$PROJECT.dmg"
  rm -f "$DMG_PATH"

  # 创建临时目录用于构建 DMG 内容
  DMG_TEMP=$(mktemp -d)
  trap "rm -rf '$DMG_TEMP'" EXIT

  # 复制 .app 到临时目录（这里必须用 .app 名字，DMG 里要能双击安装）
  cp -R "$APP_PATH" "$DMG_TEMP/$PROJECT.app"

  # 创建 Applications 快捷方式
  ln -s /Applications "$DMG_TEMP/Applications"

  # 按 .app 大小 + 50% 余量预分配，防止 hdiutil 空间不足
  DMG_MB=$((APP_MB + APP_MB / 2 + 100))
  echo "   .app: ${APP_MB}MB → DMG 预分配: ${DMG_MB}MB"

  # 创建 DMG
  hdiutil create \
    -volname "$PROJECT" \
    -srcfolder "$DMG_TEMP" \
    -ov \
    -format UDZO \
    -size "${DMG_MB}m" \
    "$DMG_PATH"

  # 清理临时目录（先注销：临时目录里的 .app 同样会被 LaunchServices 登记）
  "$LSREG" -u -f "$DMG_TEMP/$PROJECT.app" >/dev/null 2>&1 || true
  rm -rf "$DMG_TEMP"
  trap - EXIT

  echo ""
  echo "✅ .dmg 生成完成"
  du -sh "$DMG_PATH"
fi

# DMG 暂存复制也可能触发扫描，构建结束再注销一次中间产物。
unregister_intermediate_app
purge_project_registrations

echo ""
echo "🎉 构建完毕！"
echo "   .app: $APP_PATH  (本地运行/检查：复制后去掉 .build 后缀即可)"
[ "$SKIP_DMG" = false ] && echo "   .dmg: $DMG_DIR/$PROJECT.dmg"