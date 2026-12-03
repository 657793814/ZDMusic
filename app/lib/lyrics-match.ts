/**
 * 歌词匹配：标题解析、相似度、候选打分。
 *
 * 纯函数，不依赖 fs / child_process，服务端和客户端都可以 import。
 * 设计见 docs/lyrics-matching-and-score-plan.md
 */

export interface LyricLine {
  time: number; // seconds
  text: string;
}

export interface LyricsQuery {
  title: string;
  artist: string;
  /** 同分时的排序权重，不参与阈值判定 */
  weight: number;
}

export interface LyricsCandidate {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number;
  durationDiff: number;
  hasSynced: boolean;
  instrumental: boolean;
  score: number;
  confidence: Confidence;
  /** 候选歌词结束时间 - 音频时长；无时间轴时为 null */
  endDiff: number | null;
  syncedLyrics: string | null;
  plainLyrics: string | null;
}

export type Confidence = "high" | "medium" | "low";

export interface LyricsCandidateInput {
  id: number;
  trackName: string;
  artistName: string;
  albumName?: string;
  duration: number;
  instrumental?: boolean;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

/** 版本噪声词：只用于比较，不会改动展示文案 */
const NOISE_TOKENS =
  /(完整版|无损音质|无损|高音质|高解析|高清|超清|4k|8k|60fps|hi-?res|hires|动态歌词|歌词版|带歌词|字幕|官方版|官方|现场版|现场|live|mv|music\s*video|翻唱版|翻唱|cover|remix|dj版|伴奏|纯音乐|instrumental|karaoke|ktv|试听|合集|精选|歌单|神曲)/gi;

const SENTENCE_PUNCT = /[，。！？；、,.!?;]/;

/** 明显是频道/合集/版本说明的文本，不能当歌手 */
const ARTIST_NOISE =
  /(合集|歌单|精选|无损|高音质|高解析|高清|超清|4k|8k|60fps|hi-?res|hires|现场|翻唱|伴奏|纯音乐|音乐台|音乐馆|私藏馆|收藏|频道|官方|up主|字幕|歌词|mv|live|cover|remix|dj|版$)/i;

/** 全角转半角、去噪声词、去标点，用于相似度比较 */
export function normalizeForCompare(input: string): string {
  if (!input) return "";
  let text = input.normalize("NFKC").toLowerCase();
  text = text.replace(NOISE_TOKENS, " ");
  text = text.replace(/[【】［］\[\]（）()「」『』《》<>〈〉]/g, " ");
  text = text.replace(/[^\p{L}\p{N}]+/gu, "");
  return text;
}

function bigrams(text: string): string[] {
  if (!text) return [];
  if (text.length < 2) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i += 1) out.push(text.slice(i, i + 2));
  return out;
}

/** Dice 系数，0–1。中文按字符 bigram，英文同样适用 */
export function similarity(a: string, b: string): number {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) return 0.85;

  const bx = bigrams(x);
  const by = bigrams(y);
  if (!bx.length || !by.length) return 0;

  const counts = new Map<string, number>();
  for (const gram of bx) counts.set(gram, (counts.get(gram) ?? 0) + 1);

  let overlap = 0;
  for (const gram of by) {
    const left = counts.get(gram) ?? 0;
    if (left > 0) {
      overlap += 1;
      counts.set(gram, left - 1);
    }
  }
  return (2 * overlap) / (bx.length + by.length);
}

function cleanPart(input: string): string {
  return input
    .replace(/【[^】]*】/g, " ")
    .replace(/［[^］]*］/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/（[^）]*）/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/「[^」]*」/g, " ")
    .replace(/『[^』]*』/g, " ")
    .replace(/[《》]/g, " ")
    .replace(/^[\s\-—–|｜:：,，.。、]+/, "")
    .replace(/[\s\-—–|｜:：,，.。、]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitParts(input: string): string[] {
  let parts = input.split(/\s*(?:-{2,}|—{2,}|–{2,}|｜|\|)\s*/);
  if (parts.length < 2) {
    parts = input.split(/\s+[-—–]\s+|—|–/);
  }
  // 中文之间的单破折号也当分隔符，但不动英文标题里的 I-miss-you
  if (parts.length < 2) {
    parts = input.split(/(?<=[\u4e00-\u9fff])\s*-\s*(?=[\u4e00-\u9fff])/);
  }
  return parts.map(cleanPart).filter(Boolean);
}

/** 一段文本是否像歌手名（而不是标题里的副标题/宣传语） */
function looksLikeArtist(text: string): boolean {
  if (!text) return false;
  if (text.length > 20) return false;
  if (SENTENCE_PUNCT.test(text)) return false;
  if (ARTIST_NOISE.test(text)) return false;
  return /[\p{L}]/u.test(text);
}

/**
 * 从《》前/后的文本里提取歌手。
 * 先按分隔符切段，再校验；带句子标点的整段视为宣传语。
 */
function extractArtistHint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // 后面还跟着另一个《歌名》，说明这是合集，不是歌手
  if (/[《》]/.test(trimmed)) return "";
  const first = splitParts(trimmed)[0] ?? cleanPart(trimmed);
  if (looksLikeArtist(first)) return first;
  return "";
}

/** 从「【周传雄】精选歌单合集」这类文本里取出方括号中的歌手 */
function bracketArtists(raw: string): string[] {
  const out: string[] = [];
  for (const match of raw.matchAll(/【([^】]+)】|［([^］]+)］/g)) {
    const value = (match[1] ?? match[2] ?? "").trim();
    const cleaned = cleanPart(value);
    if (looksLikeArtist(cleaned)) out.push(cleaned);
  }
  return out;
}

/**
 * 从原始标题生成查询变体。
 *
 * 不再猜「哪边是歌手」，而是把两种顺序都交给候选打分决定。
 * 例如：
 *   「吴奇隆---祝你一路顺风(MTV)-小他君-2018-10-25」
 *   → 祝你一路顺风 / 吴奇隆
 *   → 吴奇隆 / 祝你一路顺风
 *   → 祝你一路顺风 / (空)
 */
export function parseTrackTitle(rawTitle: string, author = ""): LyricsQuery[] {
  const raw = (rawTitle || "").trim();
  if (!raw) return [];

  const queries: LyricsQuery[] = [];
  const seen = new Set<string>();

  const push = (title: string, artist: string, weight: number) => {
    const t = cleanPart(title);
    const a = cleanPart(artist);
    if (!t || t.length > 60) return;
    if (a && !looksLikeArtist(a)) return;
    const key = `${normalizeForCompare(t)}::${normalizeForCompare(a)}`;
    if (!key.startsWith("::") && seen.has(key)) return;
    seen.add(key);
    queries.push({ title: t, artist: a, weight });
  };

  const bracket = raw.match(/《([^》]+)》/);
  if (bracket) {
    const inner = bracket[1] ?? "";
    const start = bracket.index ?? 0;
    const before = raw.slice(0, start).trim();
    const after = raw.slice(start + bracket[0].length).trim();

    const beforeArtist = extractArtistHint(before);
    const afterArtist = extractArtistHint(after);
    const parts = splitParts(inner);

    if (parts.length >= 2) {
      // 《歌名-歌手》
      push(parts[0]!, parts[1]!, 1);
      push(parts[1]!, parts[0]!, 0.85);
    } else {
      const title = parts[0] ?? cleanPart(inner);
      push(title, beforeArtist || afterArtist, 1);
      if (beforeArtist && afterArtist && beforeArtist !== afterArtist) {
        push(title, afterArtist, 0.7);
      }
      // 上传者有时就是歌手本人，低权重兜底
      if (!beforeArtist && !afterArtist) push(title, author, 0.4);
    }

    // 《》前后都没有可用歌手时，至少保留纯歌名查询
    push(parts[0] ?? cleanPart(inner), "", 0.6);

    // 「【周传雄】精选歌单合集《寂寞沙洲冷》…」→ 方括号里通常是歌手
    const bracketTitle = parts[0] ?? cleanPart(inner);
    for (const artist of [...bracketArtists(before), ...bracketArtists(after)]) {
      push(bracketTitle, artist, 0.9);
    }
  } else {
    const parts = splitParts(raw);
    if (parts.length >= 2) {
      push(parts[0]!, parts[1]!, 1);
      push(parts[1]!, parts[0]!, 0.85);
      push(parts[0]!, "", 0.6);
    } else if (parts.length === 1) {
      push(parts[0]!, "", 1);
    }
  }

  // 兜底：整串清洗后当歌名
  push(raw, "", 0.5);

  return queries.slice(0, 4);
}

/**
 * 解析 LRC。支持一行多时间戳、毫秒可选、`[mm:ss.xx]` / `[mm:ss:xx]`。
 */
export function parseLRC(lrc: string): LyricLine[] {
  const out: LyricLine[] = [];
  if (!lrc) return out;

  const stampRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  for (const rawLine of lrc.split(/\r?\n/)) {
    stampRe.lastIndex = 0;
    const stamps: Array<{ time: number; end: number }> = [];
    let match: RegExpExecArray | null;

    while ((match = stampRe.exec(rawLine)) !== null) {
      const expected = stamps.length ? stamps[stamps.length - 1]!.end : 0;
      // 时间戳必须连续出现在行首，避免把歌词正文里的方括号当时间
      if (match.index !== expected) break;
      const minutes = parseInt(match[1]!, 10);
      const seconds = parseInt(match[2]!, 10);
      const fracRaw = match[3] ?? "";
      const frac = fracRaw ? parseInt(fracRaw, 10) / 10 ** fracRaw.length : 0;
      stamps.push({ time: minutes * 60 + seconds + frac, end: stampRe.lastIndex });
    }

    if (!stamps.length) continue;

    const text = rawLine.slice(stamps[stamps.length - 1]!.end).trim();
    if (!text) continue;

    for (const stamp of stamps) out.push({ time: stamp.time, text });
  }

  out.sort((a, b) => a.time - b.time);
  return out.filter(
    (line, index) =>
      index === 0 || line.time !== out[index - 1]!.time || line.text !== out[index - 1]!.text,
  );
}

/** LRC 最后一行的时间 */
export function lrcEndTime(lines: LyricLine[]): number {
  let end = 0;
  for (const line of lines) if (line.time > end) end = line.time;
  return end;
}

/**
 * 扫描原始 LRC 里所有时间戳，包含没有文字的行。
 * 很多 LRC 用一行 `[03:49.79]` 空行标记结束，只按解析后的歌词行算会漏掉。
 */
export function lrcTimestampEnd(lrc: string): number {
  if (!lrc) return 0;
  const stampRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  let end = 0;
  let match: RegExpExecArray | null;
  while ((match = stampRe.exec(lrc)) !== null) {
    const fracRaw = match[3] ?? "";
    const frac = fracRaw ? parseInt(fracRaw, 10) / 10 ** fracRaw.length : 0;
    const time = parseInt(match[1]!, 10) * 60 + parseInt(match[2]!, 10) + frac;
    if (time > end) end = time;
  }
  return end;
}

/**
 * 歌词结束时间明显超出音频时长 → 不是同一版本。
 * 允许 2 秒误差（B 站视频常见）。
 */
export function isDurationMismatch(lrcEnd: number, audioDuration: number): boolean {
  return lrcEnd > 0 && audioDuration > 0 && lrcEnd > audioDuration + 2;
}

/**
 * 歌词结束时间远早于音频时长 → 大概率是合集视频配了单曲 LRC。
 *
 * 只防「短太多」的极端情况，不误伤正常长尾奏：
 * 要求绝对差 > 90s 且歌词只覆盖音频的 60% 以下。
 * 例：2250s 合集视频配 240s LRC → 命中；240s 歌曲歌词到 200s → 不命中。
 */
export function isLyricsTooShort(lrcEnd: number, audioDuration: number): boolean {
  if (lrcEnd <= 0 || audioDuration <= 0) return false;
  const gap = audioDuration - lrcEnd;
  return gap > 90 && lrcEnd < audioDuration * 0.6;
}

/** 本地歌词与音频版本不符（过长或过短） */
export function isLocalLrcMismatch(lrcEnd: number, audioDuration: number): boolean {
  return isDurationMismatch(lrcEnd, audioDuration) || isLyricsTooShort(lrcEnd, audioDuration);
}

function confidenceOf(score: number, titleScore: number, hardReject: boolean): Confidence {
  if (hardReject) return "low";
  if (score >= 70 && titleScore >= 35) return "high";
  if (score >= 50) return "medium";
  return "low";
}

/**
 * 给候选打分并排序。
 *
 * - title 0–50：Dice 相似度
 * - artist 0–25：有歌手时按相似度，无歌手时给 10 分中性值
 * - duration 0–25：按 lrclib 时长与音频时长差衰减
 * - 时间轴 +5 / 伴奏 -15
 * - 候选 LRC 结束时间超出音频时长 → 硬拒绝
 */
export function rankCandidates(
  candidates: LyricsCandidateInput[],
  queries: LyricsQuery[],
  audioDuration: number,
): LyricsCandidate[] {
  const ranked = candidates.map((candidate) => {
    let best = 0;
    let titleScore = 0;

    for (const query of queries) {
      const titleSim = similarity(candidate.trackName, query.title);
      const artistSim = query.artist ? similarity(candidate.artistName, query.artist) : 0;
      // weight 是乘数：低可信度的查询变体不能靠「整串标题包含」刷到高分
      const score =
        (titleSim * 50 + (query.artist ? artistSim * 25 : 10)) * query.weight;
      if (score > best) {
        best = score;
        titleScore = titleSim * 50 * query.weight;
      }
    }

    const synced = candidate.syncedLyrics ?? null;
    const end = synced ? lrcTimestampEnd(synced) : 0;
    const endDiff = end > 0 && audioDuration > 0 ? end - audioDuration : null;
    const hardReject = endDiff !== null && endDiff > 2;

    const durationDiff =
      audioDuration > 0 && candidate.duration > 0 ? candidate.duration - audioDuration : NaN;

    let durationScore = 12.5;
    if (Number.isFinite(durationDiff)) {
      // B 站视频常带几秒前奏/尾奏，前 8 秒不扣分
      const effective = Math.max(0, Math.abs(durationDiff) - 8);
      durationScore = Math.max(0, 25 - effective * 1.5);
    }

    let total = best + durationScore;
    if (synced) total += 5;
    if (candidate.instrumental) total -= 15;
    if (hardReject) total -= 100;

    let confidence = confidenceOf(total, titleScore, hardReject);
    // 歌词结束得比音频早太多：可能是合集/片段。保留分数（便于排序），但不自动采用
    if (endDiff !== null && endDiff < -180 && confidence === "high") {
      confidence = "medium";
    }

    return {
      id: candidate.id,
      trackName: candidate.trackName,
      artistName: candidate.artistName,
      albumName: candidate.albumName ?? "",
      duration: candidate.duration,
      durationDiff: Number.isFinite(durationDiff) ? Math.round(durationDiff) : 0,
      hasSynced: Boolean(synced),
      instrumental: Boolean(candidate.instrumental),
      score: Math.round(total * 10) / 10,
      confidence,
      endDiff: endDiff === null ? null : Math.round(endDiff),
      syncedLyrics: synced,
      plainLyrics: candidate.plainLyrics ?? null,
    } satisfies LyricsCandidate;
  });

  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

/** 给 UI 用的候选裁剪：不带完整歌词，避免响应过大 */
export function toCandidateSummary(candidate: LyricsCandidate): Omit<LyricsCandidate, "syncedLyrics" | "plainLyrics"> {
  const { syncedLyrics: _synced, plainLyrics: _plain, ...rest } = candidate;
  return rest;
}

/** lrclib 同一首歌常有重复条目，按歌名/歌手/时长去重（保留分数最高的） */
export function dedupeCandidates(candidates: LyricsCandidate[]): LyricsCandidate[] {
  const seen = new Set<string>();
  const out: LyricsCandidate[] = [];
  for (const candidate of candidates) {
    const key = [
      normalizeForCompare(candidate.trackName),
      normalizeForCompare(candidate.artistName),
      // 5 秒分桶：同一录音的不同条目会被合并，现场版/伴奏仍能区分
      Math.round(candidate.duration / 5),
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}
