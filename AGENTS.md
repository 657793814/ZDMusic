<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# ⚠️ 配置修改注意：不要改错文件

本项目的**运行时配置**（AI Key / Base URL / 模型 / B站 Cookie / ACRCloud 等）
由 `app/lib/config.ts` 读取，**优先级**为：

1. **用户保存配置** `~/.zdmusic/config.json`（设置界面保存到这里，优先级最高）
2. **打包配置** `$ZD_CONFIG_FILE`（Tauri 注入，仅补全未设置键）

**改配置一律改 `~/.zdmusic/config.json`（或在设置界面里改），不要直接改 `.env.local` / `.env.example`** —— 它们不会被运行时读取。

`.env.local` 只是示例/开发兜底，改了不生效。

AI 当前生效配置（2026-08 确认可用）：
- `ANTHROPIC_BASE_URL=https://api.agnes-ai.cn/v1`（注意是 `api`，不是 `apihub`；`apihub.agnes-ai.cn` 是控制台，不是 API 网关）
- `ANTHROPIC_MODEL=agnes-2.5-flash`
- `ANTHROPIC_API_KEY=sk-P3MJiF...`（见 `~/.zdmusic/config.json`）

若设置界面显示旧值，检查 `~/.zdmusic/config.json` 是否已同步，并 POST `/api/config/reload` 清缓存。

## 打包注意：中间 .app 不要留在 bundle/macos/

`scripts/build.sh` 把 Tauri 产出的 `.app` 立刻移到隐藏的
`src-tauri/target/release/bundle/.staging/`，**并且去掉 `.app` 后缀、存成
`卓动悦听.app.build`**，再压 DMG。原因是 macOS 会把 `.app` 注册进
LaunchServices，「启动台 / App」里就多出一个点了跳到源码目录的假「卓动悦听」
图标（`/Applications` 下才是真装的）。

- **暂存目录里绝不能出现 `.app` 后缀**。实测：隐藏目录、`chflags hidden`、
  `.metadata_never_index` 都只挡 Finder/Spotlight，挡不住 LaunchServices；
  而带 `.app` 后缀的目录即使被 `lsregister -f` 强行注册也会进库。改名成
  `.app.build` 后，`lsregister -f` 都不收（不是 app 包）——这是目前唯一可靠的隔离手段。
  所以：不要把它改回 `bundle/macos/`，也不要“顺手”把后缀改回 `.app`。
- `src-tauri/.metadata_never_index` 也要保留（挡 Spotlight 那一层）。
- **`lsregister -u -f` 只是临时手段**：注销后任何一次重新扫描都会加回来。`build.sh`
  的 `purge_project_registrations()` 会 dump LaunchServices 库、把注册到本仓库路径下的
  `.app` 全部注销（不依赖文件名清单），构建前后各跑一次。
- **安装侧兜底**：`src-tauri/src/launch_cleanup.rs` 在 release 启动时后台执行一次——检测到 `/Applications` 副本比 `~/.zdmusic/.launchpad-cleanup-done` 标记新（即刚覆盖安装），就注销 `/Volumes/卓动悦听*`、`~/.Trash` 下的同名 app 注册并 `killall Dock` 刷新。卷仍挂载时跳过、不写标记，下次启动再试；靠标记保证不会每次启动都重启 Dock。改这块时别把标记逻辑删了。
- 若用户反馈启动台仍有重复图标（兜底没清掉的历史残留），跑 `bash scripts/clean-launchpad.sh` 兜底。
- build.sh 开头 `unset npm_config_prefix` 别删：外部环境设了这个变量时 nvm 会让脚本在 `set -e` 下直接退出。

# ⚠️ 纪律：测试产物必须清理干净

**任何验证/测试产生的文件，在收尾时一律删除，不许留在用户机器上。**

本项目大量功能会把文件写进真实的用户目录（`~/Music`、`~/Downloads`、`~/.zdmusic`），
验证下载/入库/转换这类链路时必然会真的落盘。所以：

- **优先落临时目录**：能用 `$TMPDIR` / `/tmp` 验证的，就不要写进 `~/Music`。
- **必须落真实曲库时**（例如要验证"下载 → 扫描 → 入库"整条链路），
  验证完**立刻删除**自己产生的那几个文件，不要等用户发现。
- **连带产物一起删**：`.lrc`、封面、`_BVxxx` 改名文件、以及 `/tmp/bili_bv_map.txt`
  这类中间文件都算；删完后空目录也要 `rmdir` 掉（注意 `.DS_Store` 会让目录不为空）。
- **只删自己产生的**：删之前先确认目录/文件的创建时间与本次验证时间吻合；
  不要 `rm -rf` 掉用户原有的同日子目录。
- **报告里写清清单**：即使已删除，也要在汇报中列出"本次验证写了哪些文件、已删除"，
  用户需要能核对。

这条纪律的由来：2026-12 接入外部音乐源时，验证过程在 `~/Music/20261201/` 留下 7 个测试音频
（含一首 45 分钟的 B 站循环视频转换产物），用户明确要求把清理作为纪律写进来。

