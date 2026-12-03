# 歌词匹配修复 & 乐谱功能落地文档

> 状态：P0 歌词匹配已完成；Score-1 / Score-2（和弦 + 小节 + 歌词贴字 + 播放高亮 + TXT 导出）已实现
> 最后更新：2026-11-22
> 关联：`doc/speech-and-music-recognition-plan.md`、`docs/feature-gap-matrix.md`

---

## 0. 为什么要先修歌词

「生成歌曲乐谱」的可行路径是：音频分析 → 音符/和弦事件 → 按歌词断句落谱。
其中**行边界完全依赖歌词时间戳**：歌词错 2 秒，谱子就错 2 秒。

用本地曲库实测（41 对 mp3/lrc）：

| 现象 | 数量 | 说明 |
|---|---|---|
| LRC 最后一行超出音频总长 | 2 | 铁定错版本（`同桌的你` +32.2s、`突然的自我` +8.1s） |
| 合集视频配单曲 LRC | 2 | 音频 2250–2857s，LRC 只有 240s |
| 结尾差 40–60s | 6+ | 无法区分是 outro 还是错版本（无校验） |
| 标题解析出垃圾查询 | 3/7 抽样 | 见 §1.1 |

结论：**先修匹配，再谈乐谱**。和弦本身来自音频分析，不依赖歌词，所以歌词问题不会阻塞乐谱；但歌词修好后，乐谱的「歌词贴字 / 播放高亮」才成立。

---

## 1. 现状诊断（已定位到代码）

### 1.1 标题解析

`app/hooks/useLyrics.ts:118-164` 的「智能提取」在真实文件上的输出：

| 文件名 | 解析歌名 | 解析歌手 | 结果 |
|---|---|---|---|
| `【Hi-Res】刘德华《世界第一等》…` | 世界第一等 | 刘德华 | ✅ |
| `【4K60FPS】周杰伦《七里香》…` | 七里香 | 周杰伦 | ✅ |
| `吴奇隆---祝你一路顺风(MTV)-小他君-…` | **吴奇隆** | *(空)* | ❌ |
| `【𝐇𝐢-𝐑𝐞𝐬】｜《安和桥》--宋冬野--…` | 安和桥 | **｜** | ❌ |
| `［珍藏版］罗百吉《I-miss-you》…` | I-miss-you | **［珍藏版］罗百吉** | ❌ |
| `【4K-Hi-Res】心海里的光-周深-…` | 心海里的光 | *(空)* | ⚠️ |

根因：

1. 无 `《》` 分支用 `.replace(/[-—|].*$/, "")`，在**第一个** `-` 处截断；
2. 只剥 `【】`，全角 `｜` / `［］` 残留成歌手名；
3. 歌手名靠 `《》` 前的文本猜，猜错没有兜底。

### 1.2 候选选择

`app/api/lyrics/route.ts:207-214`：

```ts
const best = exactMatch ?? data[0]!;
```

- 只按「歌名 + 歌手」全等匹配，否则取第一条；
- 不比较 lrclib 返回的 `duration` 和真实音频时长；
- 没有相似度、没有置信度。

### 1.3 缓存策略

`app/api/lyrics/route.ts:236-238` 把任何结果直接写成本地 `.lrc`，而本地文件优先级最高（`route.ts:140-152`）。
**错一次 → 永久错**。UI 的「清除本地歌词」只是删文件，下一次用同一套坏标题重新搜，得到同一个坏结果。

### 1.4 时间轴

没有任何时长校验。B 站视频的前奏/尾奏、现场版、串烧，天然和官方 LRC 错位。
现有只有手动 `±0.1s` 偏移（`LyricsOverlay.tsx:346-359`），没有自动对齐。

---

## 2. P0 范围（本次实现）

| # | 改动 | 目标 |
|---|---|---|
| P0-1 | 重写标题解析为**多候选查询** | 不再猜歌手，用打分决定 |
| P0-2 | 候选打分（歌名 / 歌手 / 时长 / 时间轴） | 选对版本 |
| P0-3 | **时长校验** | 拒绝错版本，不再永久写盘 |
| P0-4 | 候选列表 API + UI「换版本」 | 用户可手动纠正 |
| P0-5 | 低置信度不自动缓存 | 避免一次错、永远错 |

**非目标（P1 及以后）**

- 自动 offset（人声起点 vs LRC 首行）
- 和弦识别、乐谱渲染
- 云端曲库 / 多平台歌词源

---

## 3. 设计

### 3.1 多候选查询

新增纯函数模块 `app/lib/lyrics-match.ts`（服务端 / 客户端共用，不依赖 fs）。

`parseTrackTitle(raw, author)` 不再输出「唯一答案」，而是输出**查询变体**：

```ts
interface LyricsQuery {
  title: string;
  artist: string;
  weight: number;   // 该变体的可信度，用于同分排序
}

parseTrackTitle("吴奇隆---祝你一路顺风(MTV)-小他君-2018-10-25", "小他君")
// → [
//   { title: "祝你一路顺风", artist: "吴奇隆", weight: 1 },
//   { title: "吴奇隆",       artist: "祝你一路顺风", weight: 0.8 },
//   { title: "祝你一路顺风", artist: "",           weight: 0.6 },
// ]
```

规则：

1. 优先取 `《…》` 内容；
2. `《》` 内含 `-`：拆成两段，两个顺序都生成；
3. 无 `《》`：按 `-{2,}` / `—{2,}` / `｜` 拆成段，两个顺序都生成；
4. 每段清洗：剥 `【】［］（）[]`、去掉版本噪声词（无损 / 4K / Hi-Res / 动态歌词 / 现场 / Live / 伴奏 / 翻唱 …）；
5. 额外生成一个「只按歌名搜」的变体兜底；
6. 按 normalized key 去重，最多 3 个变体。

### 3.2 候选打分

对每个 lrclib 结果、每个查询变体取最高分：

```
title   0–50   字符 bigram Dice 相似度 × 50
artist  0–25   有歌手时相似度 × 25，无歌手时给 10 分中性值
duration 0–25  max(0, 25 - |Δ| × 2.5)，时长未知给 12.5
synced  +5     有 syncedLyrics
伴奏    −15    instrumental 而查询不是纯音乐
```

阈值：

| 置信度 | 条件 | 行为 |
|---|---|---|
| `high` | 总分 ≥ 70 且 Δ ≤ 6s 且 title ≥ 35 | 自动采用并写盘 |
| `medium` | 总分 ≥ 50 | 采用，**不写盘**，UI 提示可换版本 |
| `low` | 其它 | 不采用，直接给候选列表 |

### 3.3 时长校验

```ts
lrcEndTime(lines) > audioDuration + 2  // 秒
```

- 命中则判定本地 / 内嵌歌词「不是同一版本」；
- 有在线结果时跳过它；没有在线结果时作为 fallback 返回，并带 `warning`；
- 候选的 `|lrclib.duration - audioDuration| > 8` 时不自动写盘。

### 3.4 缓存策略

- `high`：写入同目录 `.lrc`（保持现有行为）；
- `medium` / `low`：只走内存缓存，下次请求可重新匹配；
- `force=1`：跳过本地文件，强制在线重匹配（不删文件）。

### 3.5 API 契约

`GET /api/lyrics`

| 参数 | 说明 |
|---|---|
| `title` | 必填，原始标题（服务端负责解析） |
| `artist` | 可选，上传者/歌手提示 |
| `track` | 可选，`subDir/filename.mp3`，用于本地 `.lrc`、内嵌标签、写盘 |
| `duration` | 可选，客户端已知时长；缺省时服务端 `ffprobe` |
| `list` | `1` 时只返回候选列表，不采用、不写盘 |
| `force` | `1` 时跳过本地 `.lrc` |

响应新增字段：

```ts
{
  confidence?: "high" | "medium" | "low";
  durationDiff?: number;        // 候选时长 - 音频时长
  warning?: string;             // 时长不符等提示
  matchedTitle?: string;
  matchedArtist?: string;
  candidates?: LyricsCandidate[];
}

interface LyricsCandidate {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number;
  durationDiff: number;
  hasSynced: boolean;
  instrumental: boolean;
  score: number;
  confidence: "high" | "medium" | "low";
  syncedLyrics: string | null;
  plainLyrics: string | null;
}
```

选择候选：客户端把选中候选的 `syncedLyrics`（或 `plainLyrics`）POST 到 `/api/lyrics`，复用现有「保存自定义歌词」链路，落成 `.lrc`。

### 3.6 UI

`LyricsOverlay` 头部新增：

- 「换版本」按钮（有曲目时常显）；
- 来源标签旁增加置信度点（低置信度标黄）；
- 顶部警告条：本地歌词时长不符 / 低置信度。

点「换版本」→ 面板切到候选列表：

- 每行：`歌名 — 歌手`、专辑、`mm:ss`、`Δ +3s`、`时间轴 / 纯文本 / 伴奏` 徽标；
- 点击 → 保存 → 失效缓存 → 重新加载；
- 「返回歌词」回到原视图。

---

## 4. 文件清单

| 文件 | 改动 |
|---|---|
| `app/lib/lyrics-match.ts` | 新增：解析、相似度、打分、LRC 工具 |
| `app/api/lyrics/route.ts` | 重写 GET：多候选、时长校验、置信度、`list` / `force` |
| `app/hooks/useLyrics.ts` | 改用共享解析；传 duration；暴露 confidence / warning / candidates |
| `app/components/overlays/LyricsOverlay.tsx` | 换版本入口、候选列表、警告条 |
| `app/styles/overlay.css` | 候选列表与警告条样式 |
| `docs/lyrics-matching-and-score-plan.md` | 本文档 |

---

## 5. 验收标准

用本地曲库回归（`MUSIC_DIR` 指向 `~/Music`）：

1. `吴奇隆---祝你一路顺风(MTV)-…` → 命中「祝你一路顺风 / 吴奇隆」，不是「吴奇隆」；
2. `【𝐇𝐢-𝐑𝐞𝐬】｜《安和桥》--宋冬野--…` → 歌手不是 `｜`；
3. `［珍藏版］罗百吉《I-miss-you》…` → 歌手不是 `［珍藏版］罗百吉`；
4. `老狼《同桌的你》…`（LRC 超长 +32.2s）→ 不再直接采用本地 `.lrc`，给出 warning 或换到正确版本；
5. 候选列表里能看到至少 2 个版本，带时长差；
6. 低置信度结果不写 `.lrc`（检查文件 mtime 不变）；
7. `npx tsc --noEmit` 与 `npm run lint` 通过。

---

## 6. 后续：乐谱路线

| 阶段 | 内容 | 依赖 | 状态 |
|---|---|---|---|
| Score-0 | 离线验证：3 首歌跑和弦/BPM/调性 | `librosa` + 和弦模型 | ✅ 改用纯 TS 实现，用 4 首本地曲目实测 |
| Score-1 | 纯和弦 + 小节线（不依赖歌词） | `GET /api/score`、`~/.zdmusic/scores/` | ✅ 已实现 |
| Score-2 | 叠加歌词行 + 播放高亮 | 本 P0 的歌词时间轴 | ✅ 已实现（`ScoreOverlay`） |
| Score-3 | 人声旋律简谱 + 歌词贴字 | `basic-pitch` / F0 | ✅ 纯 DSP 实现（`app/lib/melody.ts`），旋律视图可切换 |
| Score-4 | MusicXML 导出 / 五线谱（OSMD） | Score-3 | ✅ 导出 MusicXML 3.1（`app/lib/musicxml.ts`），可用 MuseScore 打开 |

### 6.1 已落地的实现

- 分析：`app/lib/score-analysis.ts`（FFT → chroma → 三和弦模板 + 维特比平滑；
  调号用频谱轮廓定，关系大小调用主和弦累计时长裁决；BPM 用 RMS 起音包络自相关）。
- 接口：`app/api/score/route.ts`，`GET /api/score?track=<subDir/filename.mp3>&force=1`。
  ffmpeg 解码为 11.025kHz 单声道 f32le；结果缓存到 `~/.zdmusic/scores/<sha1>.json`，
  音频 mtime 变化后自动失效；超过 15 分钟拒绝生成。
- UI：`app/components/overlays/ScoreOverlay.tsx`，播放条「生成乐谱」入口；
  小节号 + 和弦条 + 时间轴歌词，当前和弦/小节高亮，点击和弦跳转，导出 TXT 和弦谱。
- 旋律（Score-3）：`app/lib/melody.ts`，纯 DSP——STFT（2048 / hop 256）→
  谐波求和 + 谱白化 + 泛音惩罚 → 维特比平滑 → 16 分音符网格量化。
  输出 `{start,end,midi,confidence}[]`，随 `/api/score` 一起返回（缓存版本 2）。
  界面「和弦 / 旋律」切换，音符按时值铺开，低置信度音符半透明，点击可跳转。
- MusicXML（Score-4）：`app/lib/musicxml.ts`，score-partwise / divisions=4，
  单声部旋律 + `<harmony>` 和弦 + 按行时间贴字的歌词；降号调自动用降号拼写。
- 限制：旋律来自单声道频谱，混音复杂时可能跟到伴奏或出现八度跳动，界面已标注“仅供参考”。

模型按需下载到 `~/.zdmusic/models/`，不塞进 DMG；优先 ONNX Runtime（Rust `ort`）避开 Python 运行时。

---

## 7. 风险

| 风险 | 缓解 |
|---|---|
| lrclib 无收录 / 网络不可达 | 候选为空时保留本地歌词并提示 |
| 时长探测失败（ffprobe 缺失） | 跳过时长校验，置信度降为 `medium` |
| 多查询导致请求变多 | 最多 3 个变体、结果按 id 去重、并行发起 |
| 用户自定义歌词被判定「时长不符」 | 只在 `lrcEnd > duration + 2` 时警告，不删除；`force=1` 可绕过 |
| 中文标题相似度误判 | 时长分权重高；低置信度不写盘 |
