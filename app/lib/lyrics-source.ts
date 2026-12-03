import { parseLRC } from "./lyrics-match";
import {
  fetchNeteaseLyricById,
  searchNeteaseLyricsCandidates,
  type NeteaseLyricsCandidate,
} from "./sources/netease";

export interface OnlineLyricsHit {
  lrc: string;
  title: string;
  artist: string;
  durationSec?: number;
  score: number;
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\-_·・()（）[\]【】《》「」,.、'"!?！？]/g, "")
    .trim();
}

/** 歌名相似度：全等 1，互相包含 0.75，否则按公共前缀长度衰减 */
function titleScore(a: string, b: string): number {
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.75;

  let common = 0;
  const len = Math.min(x.length, y.length);
  while (common < len && x[common] === y[common]) common += 1;
  return (common / Math.max(x.length, y.length)) * 0.6;
}

function artistScore(target: string, candidate: string): number {
  const x = normalize(target);
  const y = normalize(candidate);
  if (!x || !y) return 0.5; // 没有歌手信息时给中性分，不因此排除
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.8;
  return 0;
}

/**
 * 找官方同步歌词。
 *
 * lrclib 对中文歌覆盖差、同名版本多，是整个「歌词对不上」的主要成因，
 * 所以这里改用网易云官方 LRC：先按「歌名 + 歌手」搜候选，再用
 * 歌名相似度 + 歌手 + 时长差综合排序，取前两名逐条校验。
 * 时长差超过 6 秒的直接丢弃，避免拿到翻唱 / Live / 剪辑版的时间轴。
 */
export async function findNeteaseLyrics(
  title: string,
  artist: string,
  duration: number
): Promise<OnlineLyricsHit[]> {
  const queries = [
    `${title} ${artist}`.trim(),
    title.trim(),
  ].filter((query, index, list) => query && list.indexOf(query) === index);

  const seen = new Set<string>();
  const candidates: NeteaseLyricsCandidate[] = [];

  for (const query of queries) {
    try {
      const found = await searchNeteaseLyricsCandidates(query, 10);
      for (const item of found) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        candidates.push(item);
      }
    } catch {
      // 单个查询失败不影响其它查询
    }
    if (candidates.length >= 12) break;
  }

  if (candidates.length === 0) return [];

  const ranked = candidates
    .map((item) => {
      const durationDiff =
        duration > 0 && item.durationSec ? Math.abs(item.durationSec - duration) : null;
      const score =
        titleScore(title, item.name) * 0.6 +
        artistScore(artist, item.artist) * 0.25 +
        (durationDiff === null ? 0.15 : Math.max(0, 1 - durationDiff / 30) * 0.15);
      return { item, score, durationDiff };
    })
    .filter((entry) => titleScore(title, entry.item.name) >= 0.5)
    .filter((entry) => entry.durationDiff === null || entry.durationDiff <= 6)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);

  /**
   * 版权红线：平台没有版权时，原唱根本不会出现在搜索结果里，
   * 只会搜到一堆翻唱（例如「晴天」只剩「晴天 (女声版)」）。
   * 这种情况宁可回落到 lrclib 拿原版歌词，也不要用翻唱版的时间轴覆盖。
   */
  if (artist && ranked.length > 0) {
    const bestArtistScore = Math.max(
      ...ranked.map((entry) => artistScore(artist, entry.item.artist))
    );
    if (bestArtistScore < 0.8) return [];
  }

  const hits: OnlineLyricsHit[] = [];
  for (const entry of ranked) {
    try {
      const lrc = await fetchNeteaseLyricById(entry.item.id);
      if (!lrc) continue;
      // 只有带时间轴的才算命中，纯文本没法解决对齐问题
      if (parseLRC(lrc).length === 0) continue;
      hits.push({
        lrc,
        title: entry.item.name,
        artist: entry.item.artist,
        durationSec: entry.item.durationSec,
        score: entry.score,
      });
    } catch {
      // 单曲取词失败继续下一条
    }
  }

  return hits;
}
