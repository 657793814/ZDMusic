import { NextRequest } from "next/server";
import { execSync } from "child_process";
import { readFile, writeFile, access, unlink } from "fs/promises";
import { resolveMusicPath } from "@/app/lib/tracks";
import { findNeteaseLyrics } from "@/app/lib/lyrics-source";
import {
  dedupeCandidates,
  isDurationMismatch,
  isLocalLrcMismatch,
  lrcTimestampEnd,
  parseLRC,
  parseTrackTitle,
  rankCandidates,
  type LyricsCandidate,
  type LyricsQuery,
} from "@/app/lib/lyrics-match";

export const dynamic = "force-dynamic";

export type { LyricLine } from "@/app/lib/lyrics-match";

const FFPROBE = process.env.FFPROBE || "/opt/homebrew/bin/ffprobe";

interface LRCLibResult {
  id: number;
  name: string;
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number;
  instrumental: boolean;
  plainLyrics: string | null;
  syncedLyrics: string | null;
}

type LyricsSource = "local" | "embedded" | "netease" | "lrclib" | "custom" | "none";

/**
 * 估算整体时间轴偏移（单位秒，正数=歌词需提前）。
 * 判断依据：歌词末行时间与音频时长的差值，减去正常的结尾留白（约 3 秒）。
 * 只在偏差明显时才给出建议，避免把正常留白误判成偏移。
 */
const TAIL_ALLOWANCE = 3;

function suggestOffset(lrcEnd: number, duration: number): number | undefined {
  if (!lrcEnd || !duration) return undefined;
  const delta = duration - lrcEnd - TAIL_ALLOWANCE;
  if (Math.abs(delta) < 1.5) return undefined;
  return Math.round(delta * 10) / 10;
}

const durationCache = new Map<string, number>();

/** 用 ffprobe 读音频时长；失败返回 0，不阻塞歌词流程 */
function probeDuration(trackId: string | null): number {
  if (!trackId) return 0;
  const cached = durationCache.get(trackId);
  if (cached !== undefined) return cached;

  const fullPath = resolveMusicPath(trackId);
  if (!fullPath) return 0;

  for (const bin of [FFPROBE, "ffprobe"]) {
    try {
      const cmd = `${JSON.stringify(bin)} -v quiet -print_format json -show_format ${JSON.stringify(fullPath)}`;
      const out = execSync(cmd, { timeout: 5000, encoding: "utf-8" });
      const value = Number(JSON.parse(out).format?.duration ?? 0);
      if (Number.isFinite(value) && value > 0) {
        durationCache.set(trackId, value);
        return value;
      }
    } catch {
      /* 换下一个可执行文件 */
    }
  }
  return 0;
}

/**
 * 歌词文件编码兜底：UTF-8 优先，出现替换字符再按 GBK 解码。
 * 国内大量 .lrc 是 GBK/GB18030 编码，直接按 UTF-8 读会整篇乱码。
 */
function decodeLyricsBuffer(buffer: Buffer): string {
  let text = buffer.toString("utf-8");
  if (!text.includes("\uFFFD")) return text.replace(/^\uFEFF/, "");
  try {
    text = new TextDecoder("gbk").decode(buffer);
  } catch {
    /* 运行环境不支持 GBK 时保留 UTF-8 结果 */
  }
  return text.replace(/^\uFEFF/, "");
}

function lrcPathForTrack(trackId: string): string | null {
  // trackId = "20260606/filename.mp3"
  if (!trackId) return null;
  const fullPath = resolveMusicPath(trackId);
  if (!fullPath) return null;
  return fullPath.replace(/\.mp3$/i, ".lrc");
}

async function readLocalLRC(trackId: string): Promise<string | null> {
  const lrcFile = lrcPathForTrack(trackId);
  if (!lrcFile) return null;
  try {
    await access(/* turbopackIgnore: true */ lrcFile);
    const buffer = await readFile(/* turbopackIgnore: true */ lrcFile);
    const content = decodeLyricsBuffer(buffer);
    return content || null;
  } catch {
    return null;
  }
}

async function saveLocalLRC(trackId: string, lrcContent: string): Promise<void> {
  const lrcFile = lrcPathForTrack(trackId);
  if (!lrcFile) return;
  try {
    await writeFile(/* turbopackIgnore: true */ lrcFile, lrcContent, "utf-8");
  } catch {
    // 不阻塞响应
  }
}

/** 读取内嵌歌词标签（ID3 USLT / TXXX:LYRICS 等，ffprobe 统一映射到 format.tags） */
function readEmbeddedLRC(trackId: string): string | null {
  const fullPath = resolveMusicPath(trackId);
  if (!fullPath) return null;
  try {
    const cmd = `${FFPROBE} -v quiet -print_format json -show_format ${JSON.stringify(fullPath)}`;
    const out = execSync(cmd, { timeout: 3000, encoding: "utf-8" });
    const tags = (JSON.parse(out).format?.tags ?? {}) as Record<string, string>;
    for (const [key, value] of Object.entries(tags)) {
      if (!/lyric|uslt|unsynced/i.test(key)) continue;
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  } catch {
    return null;
  }
}

function buildPayload(
  raw: string,
  meta: { title: string; artist: string; duration: number },
  source: LyricsSource,
) {
  const cleaned = raw.replace(/^\s*\[zd:trusted\]\s*/i, "");
  const synced = parseLRC(cleaned);
  return {
    title: meta.title,
    artist: meta.artist,
    synced,
    plain: synced.length ? null : cleaned.trim() || null,
    duration: meta.duration,
    source,
    hasTimestamps: synced.length > 0,
  };
}

async function searchLrclib(query: LyricsQuery): Promise<LRCLibResult[]> {
  const params = new URLSearchParams({ track_name: query.title });
  if (query.artist) params.set("artist_name", query.artist);

  const res = await fetch(`https://lrclib.net/api/search?${params.toString()}`, {
    headers: {
      "User-Agent": "ZDMusic/1.0 (https://lanyuechuhai.com)",
      Accept: "application/json",
    },
    cache: "no-store",
  });
  if (!res.ok) return [];

  const data = (await res.json()) as unknown;
  return Array.isArray(data) ? (data as LRCLibResult[]) : [];
}

/** 并行查多个查询变体，按 id 去重 */
async function collectCandidates(queries: LyricsQuery[]): Promise<LRCLibResult[]> {
  const settled = await Promise.allSettled(queries.map((query) => searchLrclib(query)));
  const byId = new Map<number, LRCLibResult>();

  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    for (const item of result.value) {
      if (!item || typeof item.id !== "number") continue;
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }
  return [...byId.values()];
}

function buildWarning(best: LyricsCandidate, confidence: LyricsCandidate["confidence"]): string | undefined {
  const notes: string[] = [];
  if (confidence === "low") notes.push("匹配置信度较低，建议换一个版本");
  if (Math.abs(best.durationDiff) > 8) {
    notes.push(`时长相差 ${Math.abs(best.durationDiff)} 秒，可能不是同一版本`);
  }
  if (best.endDiff !== null && best.endDiff < -180) {
    notes.push("歌词结束时间明显早于音频，可能是合集或片段");
  }
  return notes.length ? notes.join("；") : undefined;
}

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const rawTitle = params.get("title")?.trim() ?? "";
  const author = params.get("artist")?.trim() ?? "";
  const trackId = params.get("track")?.trim() ?? "";
  const listMode = params.get("list") === "1";
  const force = params.get("force") === "1";
  const clientDuration = Number(params.get("duration") ?? 0) || 0;

  if (!rawTitle) {
    return Response.json({ error: "title is required" }, { status: 400 });
  }

  // ffprobe 更可信；失败时退回客户端给的时长
  const probed = probeDuration(trackId || null);
  const duration = probed > 0 ? probed : clientDuration;

  const queries = parseTrackTitle(rawTitle, author);

  // ── 候选列表模式：不读本地、不写盘，只给用户挑 ──
  if (listMode) {
    try {
      const results = await collectCandidates(queries);
      const ranked = rankCandidates(results, queries, duration).filter(
        (candidate) => candidate.syncedLyrics || candidate.plainLyrics,
      );
      return Response.json({
        title: rawTitle,
        artist: author,
        duration,
        queries,
        candidates: dedupeCandidates(ranked).slice(0, 8),
      });
    } catch (err) {
      return Response.json({ error: String(err), candidates: [] }, { status: 502 });
    }
  }

  // ── 1. 本地 .lrc（force=1 时跳过）──
  let staleLocal: { content: string; end: number } | null = null;

  if (trackId && !force) {
    const local = await readLocalLRC(trackId);
    if (local) {
      const trusted = local.includes("[zd:trusted]");
      const end = lrcTimestampEnd(local);
      if (trusted || !isLocalLrcMismatch(end, duration)) {
        return Response.json({
          ...buildPayload(local, { title: rawTitle, artist: author, duration }, trusted ? "custom" : "local"),
          fromLocal: true,
          confidence: "high",
        });
      }
      staleLocal = { content: local, end };
    }

    // ── 2. 内嵌歌词标签 ──
    try {
      const embedded = readEmbeddedLRC(trackId);
      if (embedded) {
        const end = lrcTimestampEnd(embedded);
        if (!isLocalLrcMismatch(end, duration)) {
          return Response.json({
            ...buildPayload(embedded, { title: rawTitle, artist: author, duration }, "embedded"),
            confidence: "high",
          });
        }
        if (!staleLocal) staleLocal = { content: embedded, end };
      }
    } catch {
      /* ignore */
    }
  }

  // ── 2.5 网易云官方歌词 ──
  // 中文歌在 lrclib 覆盖差、同名版本多，官方 LRC 的命中率与时间轴准确度都明显更高，
  // 因此排在 lrclib 之前；取不到再回落到 lrclib。
  let neteaseDebug: string | undefined;
  try {
    const hits = await findNeteaseLyrics(rawTitle, author, duration);
    neteaseDebug = `hits=${hits.length}`;
    for (const hit of hits) {
      const end = lrcTimestampEnd(hit.lrc);
      if (isDurationMismatch(end, duration)) continue;
      if (trackId) await saveLocalLRC(trackId, hit.lrc);
      return Response.json({
        ...buildPayload(
          hit.lrc,
          { title: hit.title, artist: hit.artist, duration },
          "netease",
        ),
        confidence: "high",
        matchedTitle: hit.title,
        matchedArtist: hit.artist,
        durationDiff: hit.durationSec ? Math.round(hit.durationSec - duration) : undefined,
        suggestedOffset: suggestOffset(end, duration),
      });
    }
  } catch (err) {
    neteaseDebug = `error=${err instanceof Error ? err.message : String(err)}`;
    // 网易云不可用时继续走 lrclib
  }

  // ── 3. 在线多候选匹配 ──
  let ranked: LyricsCandidate[] = [];
  try {
    const results = await collectCandidates(queries);
    ranked = rankCandidates(results, queries, duration).filter(
      (candidate) => candidate.syncedLyrics || candidate.plainLyrics,
    );
  } catch (err) {
    if (staleLocal) {
      return Response.json({
        ...buildPayload(staleLocal.content, { title: rawTitle, artist: author, duration }, "local"),
        fromLocal: true,
        confidence: "low",
        warning: `在线匹配失败（${String(err)}），本地歌词与音频时长不符，可能不是同一版本`,
      });
    }
    return Response.json(
      {
        error: String(err),
        title: rawTitle,
        artist: author,
        synced: [],
        plain: null,
        duration,
        source: "none" as LyricsSource,
      },
      { status: 502 },
    );
  }

  const best = ranked[0];

  if (!best) {
    if (staleLocal) {
      const over = Math.round(staleLocal.end - duration);
      const warning =
        over > 0
          ? `本地歌词超出音频时长 ${over} 秒，可能不是同一版本`
          : `本地歌词比音频短 ${Math.abs(over)} 秒，可能把单曲歌词配到了合集视频上`;
      return Response.json({
        ...buildPayload(staleLocal.content, { title: rawTitle, artist: author, duration }, "local"),
        fromLocal: true,
        confidence: "low",
        warning,
      });
    }
    return Response.json({
      title: rawTitle,
      artist: author,
      synced: [],
      plain: null,
      duration,
      notFound: true,
      source: "none" as LyricsSource,
      candidates: [],
    });
  }

  // 只有高置信度才落盘，避免「错一次，永远错」
  if (trackId && best.confidence === "high" && best.syncedLyrics) {
    await saveLocalLRC(trackId, best.syncedLyrics);
  }

  const payload = buildPayload(
    best.syncedLyrics ?? best.plainLyrics ?? "",
    { title: best.trackName, artist: best.artistName, duration: best.duration },
    "lrclib",
  );

  return Response.json({
    ...payload,
    plain: best.syncedLyrics ? null : best.plainLyrics,
    confidence: best.confidence,
    durationDiff: best.durationDiff,
    warning: buildWarning(best, best.confidence),
    matchedTitle: best.trackName,
    matchedArtist: best.artistName,
    candidates: best.confidence === "high" ? undefined : dedupeCandidates(ranked).slice(0, 6),
    neteaseDebug,
  });
}

/** 保存自定义歌词（粘贴 / 导入 lrc）。内容不需要带时间戳，纯文本也能存。 */
export async function POST(req: NextRequest) {
  let body: { trackId?: string; content?: string };
  try {
    body = (await req.json()) as { trackId?: string; content?: string };
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }
  const trackId = body.trackId?.trim();
  const content = body.content ?? "";
  if (!trackId) return Response.json({ error: "缺少 trackId" }, { status: 400 });
  if (!content.trim()) return Response.json({ error: "歌词内容为空" }, { status: 400 });
  const lrcFile = lrcPathForTrack(trackId);
  if (!lrcFile) return Response.json({ error: "曲目路径无效" }, { status: 400 });
  try {
    // [zd:trusted] 标记：用户手动选择/粘贴的歌词，不再做时长校验
    const stored = content.startsWith("[zd:trusted]") ? content : `[zd:trusted]\n${content}`;
    await writeFile(/* turbopackIgnore: true */ lrcFile, stored, "utf-8");
  } catch (err) {
    return Response.json(
      { error: `写入失败：${(err as NodeJS.ErrnoException).message}` },
      { status: 500 },
    );
  }
  durationCache.delete(trackId);
  return Response.json({ ok: true, path: lrcFile, synced: parseLRC(content).length });
}

/** 清除自定义 / 缓存的本地歌词 */
export async function DELETE(req: NextRequest) {
  let body: { trackId?: string };
  try {
    body = (await req.json()) as { trackId?: string };
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }
  const trackId = body.trackId?.trim();
  if (!trackId) return Response.json({ error: "缺少 trackId" }, { status: 400 });
  const lrcFile = lrcPathForTrack(trackId);
  if (!lrcFile) return Response.json({ error: "曲目路径无效" }, { status: 400 });
  try {
    await access(/* turbopackIgnore: true */ lrcFile);
  } catch {
    return Response.json({ ok: true, removed: false });
  }
  try {
    await unlink(/* turbopackIgnore: true */ lrcFile);
  } catch (err) {
    return Response.json(
      { error: `删除失败：${(err as NodeJS.ErrnoException).message}` },
      { status: 500 },
    );
  }
  return Response.json({ ok: true, removed: true });
}
