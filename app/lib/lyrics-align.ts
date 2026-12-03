/**
 * 歌词强制对齐的纯逻辑：把 Whisper 的词级时间戳映射到官方歌词行。
 *
 * 思路：官方 LRC 的文本本来就是对的，只需要从真实音频里算出每行该在几秒出现。
 * Whisper 转录即使有错字，只要读音相近，字符级 LCS 依然能找到锚点；
 * 再把锚点的时间分配给官方歌词行，就得到「文字对 + 时间也对」的新 LRC。
 *
 * 不依赖 fs / child_process，服务端与测试都可直接使用。
 */

import type { LyricLine } from "./lyrics-match";

export interface WordTiming {
  text: string;
  start: number; // 秒
  end: number;
}

export interface AlignStats {
  officialChars: number;
  matchedChars: number;
  timedLines: number;
  totalLines: number;
  /** 0–1，越低说明对齐越不可信 */
  coverage: number;
}

export interface AlignedLyrics {
  lines: LyricLine[];
  stats: AlignStats;
}

/** whisper.cpp --output-json 的最小结构（同时兼容新旧字段） */
export interface WhisperJson {
  transcription?: Array<{
    text?: string;
    offset?: number;
    duration?: number;
    /** -ojf -dtw base 产出：每个 token 带毫秒级 offsets */
    tokens?: Array<{
      text?: string;
      offsets?: { from?: number; to?: number };
      p?: number;
    }>;
    words?: Array<{
      word?: string;
      text?: string;
      offset?: number;
      duration?: number;
      start?: number;
      end?: number;
    }>;
  }>;
}

/** 只保留可用于比较的字符：中英文、数字。去标点、空白、全角差异。 */
export function normalizeForAlign(input: string): string {
  let text = (input || "").normalize("NFKC").toLowerCase();
  text = text.replace(/[\u200b-\u200f\ufeff]/g, "");
  text = text.replace(/[^\p{L}\p{N}]+/gu, "");
  return text;
}

/** whisper.cpp --output-json 的 offset / duration / start / end 一律是毫秒 */
function toSeconds(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value / 1000;
}

/** 从 whisper.cpp 输出中提取词级时间戳；没有词级结果时返回空数组 */
export function parseWhisperWords(json: WhisperJson): WordTiming[] {
  const out: WordTiming[] = [];
  for (const segment of json.transcription ?? []) {
    // whisper.cpp -ojf -dtw base：token 级 offsets 最精确
    for (const token of segment.tokens ?? []) {
      const raw = token.text ?? "";
      // 跳过 [_BEG_] / [_EOT_] 之类的特殊 token
      if (/^\[[^\]]*\]$/.test(raw.trim())) continue;
      const text = normalizeForAlign(raw);
      if (!text) continue;
      const start = toSeconds(token.offsets?.from);
      const end = toSeconds(token.offsets?.to);
      out.push({ text, start, end: Math.max(end, start) });
    }
    for (const word of segment.words ?? []) {
      const raw = word.word ?? word.text ?? "";
      const text = normalizeForAlign(raw);
      if (!text) continue;
      const start = toSeconds(word.start ?? word.offset);
      const rawEnd = word.end;
      const end =
        typeof rawEnd === "number"
          ? toSeconds(rawEnd)
          : start + toSeconds(word.duration);
      out.push({ text, start, end: Math.max(end, start) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

interface CharRef {
  ch: string;
  line: number;
  time: number;
}

/**
 * 字符级 LCS 锚点匹配。
 *
 * 官方歌词与 Whisper 转录按字符展开，做最长公共子序列；
 * 每个匹配点对都带一个来自音频的时间，后面按行汇总。
 */
function findAnchors(lines: LyricLine[], words: WordTiming[]): CharRef[] {
  const official: Array<{ ch: string; line: number }> = [];
  lines.forEach((line, index) => {
    for (const ch of normalizeForAlign(line.text)) official.push({ ch, line: index });
  });
  const spoken: Array<{ ch: string; time: number }> = [];
  for (const word of words) {
    for (const ch of word.text) spoken.push({ ch, time: word.start });
  }

  const n = official.length;
  const m = spoken.length;
  if (!n || !m) return [];

  // 字符数上限保护：超长曲目（合集）不做 O(n*m) 全表
  if (n * m > 4_000_000) return [];

  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i * width + j] =
        official[i - 1]!.ch === spoken[j - 1]!.ch
          ? dp[(i - 1) * width + (j - 1)]! + 1
          : Math.max(dp[(i - 1) * width + j]!, dp[i * width + (j - 1)]!);
    }
  }

  const anchors: CharRef[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (official[i - 1]!.ch === spoken[j - 1]!.ch) {
      anchors.push({
        ch: official[i - 1]!.ch,
        line: official[i - 1]!.line,
        time: spoken[j - 1]!.time,
      });
      i -= 1;
      j -= 1;
    } else if (dp[(i - 1) * width + j]! >= dp[i * width + (j - 1)]!) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return anchors.reverse();
}

/**
 * 把官方歌词的每行配上时间。
 *
 * 匹配到锚点的行取最早锚点时间（歌词要落在这行第一个字唱出的时刻，
 * 用中位数或分位数都会晚半行）；完全没匹配到的行按相邻锚点线性插值，
 * 保证行序仍然单调。
 */
export function alignLyricsToWords(lines: LyricLine[], words: WordTiming[]): AlignedLyrics {
  const stats: AlignStats = {
    officialChars: 0,
    matchedChars: 0,
    timedLines: 0,
    totalLines: lines.length,
    coverage: 0,
  };
  if (!lines.length || !words.length) return { lines, stats };

  const anchors = findAnchors(lines, words);
  stats.matchedChars = anchors.length;
  stats.officialChars = lines.reduce(
    (sum, line) => sum + normalizeForAlign(line.text).length,
    0,
  );

  const perLine = new Map<number, number[]>();
  for (const anchor of anchors) {
    const bucket = perLine.get(anchor.line) ?? [];
    bucket.push(anchor.time);
    perLine.set(anchor.line, bucket);
  }

  // 每行匹配到的字符数，用来过滤误锚（例如满篇「的」）
  const charCount = lines.map((line) => normalizeForAlign(line.text).length);
  const timed = new Map<number, number>();
  for (let index = 0; index < lines.length; index += 1) {
    const times = perLine.get(index);
    if (!times?.length) continue;
    const needed = charCount[index] ?? 0;
    // 短行至少 1 个锚点；长行至少匹配 25% 才采信
    if (needed >= 4 && times.length < Math.ceil(needed * 0.25)) continue;
    times.sort((a, b) => a - b);
    // 取最早锚点：歌词行首应对齐这行第一个字，而非中间字
    timed.set(index, times[0]!);
  }

  // 用已定时的行做锚点，给未定时的行插值
  const known = [...timed.entries()].sort((a, b) => a[0] - b[0]);
  for (let index = 0; index < lines.length; index += 1) {
    if (timed.has(index)) continue;
    const prev = [...known].reverse().find(([k]) => k < index);
    const next = known.find(([k]) => k > index);
    if (prev && next) {
      const ratio = (index - prev[0]) / (next[0] - prev[0]);
      timed.set(index, prev[1] + (next[1] - prev[1]) * ratio);
    } else if (next) {
      timed.set(index, Math.max(0, next[1] - (next[0] - index) * 0.5));
    } else if (prev) {
      timed.set(index, prev[1] + (index - prev[0]) * 0.5);
    }
  }

  const aligned: LyricLine[] = [];
  let lastTime = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const time = timed.get(index);
    if (time === undefined) continue;
    // 保证时间单调，Whisper 偶发回退时不要让歌词跳回去
    const safeTime = Math.max(0, Math.max(time, lastTime + 0.05));
    lastTime = safeTime;
    aligned.push({ time: Math.round(safeTime * 100) / 100, text: lines[index]!.text });
    if (timed.has(index) && perLine.has(index)) stats.timedLines += 1;
  }

  stats.coverage =
    stats.officialChars > 0 ? Math.min(1, stats.matchedChars / stats.officialChars) : 0;
  return { lines: aligned, stats };
}

/** 生成 LRC 文本；caller 自行决定是否加 [zd:trusted] 标记 */
export function linesToLRC(lines: LyricLine[]): string {
  return lines
    .map((line) => {
      const mm = Math.floor(line.time / 60)
        .toString()
        .padStart(2, "0");
      const ss = (line.time % 60).toFixed(2).padStart(5, "0");
      return `[${mm}:${ss}]${line.text}`;
    })
    .join("\n");
}

/**
 * 没有官方歌词时的兜底：把 Whisper 词流按停顿切成行。
 * 只用于「AI 从头转录」模式，错字率高于强制对齐。
 */
export function wordsToLyrics(words: WordTiming[], gapThreshold = 0.7): LyricLine[] {
  const lines: LyricLine[] = [];
  let buffer = "";
  let start = 0;
  let lastEnd = 0;

  const flush = () => {
    const text = buffer.trim();
    if (text) lines.push({ time: Math.round(start * 100) / 100, text });
    buffer = "";
  };

  for (const word of words) {
    if (!buffer || word.start - lastEnd > gapThreshold) {
      flush();
      start = word.start;
    }
    buffer += word.text;
    lastEnd = word.end;
  }
  flush();
  return lines;
}
