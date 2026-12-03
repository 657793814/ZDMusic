"use client";

import type { Track } from "@/app/lib/types";
import type { Confidence, LyricsCandidate } from "@/app/lib/lyrics-match";
import { useCallback, useEffect, useRef, useState } from "react";

export type { LyricsCandidate } from "@/app/lib/lyrics-match";

export interface LyricLine {
  time: number;
  text: string;
}

interface LyricsData {
  synced: LyricLine[];
  plain: string | null;
  title: string;
  artist: string;
  duration: number;
  notFound?: boolean;
  loading: boolean;
  error?: string;
  source?: "local" | "embedded" | "netease" | "lrclib" | "custom" | "none";
  /** 匹配置信度；本地 .lrc / 内嵌标签视为 high */
  confidence?: Confidence;
  /** 候选时长 - 音频时长（秒） */
  durationDiff?: number;
  /** 整体时间轴偏移建议（秒，正数=歌词需提前），由歌词末行与音频时长估算 */
  suggestedOffset?: number;
  /** 时长不符 / 低置信度等提示 */
  warning?: string;
  matchedTitle?: string;
  matchedArtist?: string;
  /** 低置信度时附带候选，供 UI 直接展示 */
  candidates?: LyricsCandidate[];
}

// LRU cache per track id
const lyricsCache = new Map<string, LyricsData>();
const CACHE_MAX = 50;

/** 自定义歌词写入 / 清除后调用，让下一次读取绕过缓存 */
export function invalidateLyrics(trackId: string): void {
  lyricsCache.delete(trackId);
}

function buildParams(track: Track, extra: Record<string, string> = {}): URLSearchParams {
  // 传原始标题，服务端统一做解析，避免客户端/服务端两套规则
  const params = new URLSearchParams({ title: track.title || "" });
  if (track.author) params.set("artist", track.author);
  if (track.durationSec && track.durationSec > 0) {
    params.set("duration", String(Math.round(track.durationSec)));
  }
  params.set("track", track.id);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return params;
}

/** 拉取候选版本列表（「换版本」面板用） */
export async function fetchLyricsCandidates(track: Track): Promise<LyricsCandidate[]> {
  const res = await fetch(`/api/lyrics?${buildParams(track, { list: "1" }).toString()}`, {
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as { candidates?: LyricsCandidate[] };
  return json.candidates ?? [];
}

export function useLyrics(track: Track | null, reloadToken = 0) {
  const [data, setData] = useState<LyricsData>({
    synced: [],
    plain: null,
    title: "",
    artist: "",
    duration: 0,
    loading: false,
  });
  const fetchingRef = useRef<string | null>(null);
  const lastRequestKeyRef = useRef("");

  const fetchLyrics = useCallback(async (current: Track) => {
    const trackId = current.id;
    const cached = lyricsCache.get(trackId);
    if (cached && cached.confidence !== "low") {
      setData(cached);
      return;
    }

    // Prevent duplicate fetches
    if (fetchingRef.current === trackId) return;
    fetchingRef.current = trackId;

    setData((prev) => ({ ...prev, loading: true }));

    try {
      const res = await fetch(`/api/lyrics?${buildParams(current).toString()}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const json = (await res.json()) as Partial<LyricsData> & {
        synced?: LyricLine[];
        plain?: string | null;
        hasTimestamps?: boolean;
      };

      const result: LyricsData = {
        synced: json.synced ?? [],
        plain: json.plain ?? null,
        title: json.title ?? current.title,
        artist: json.artist ?? current.author ?? "",
        duration: json.duration ?? 0,
        notFound: json.notFound ?? false,
        loading: false,
        error: json.error,
        source: json.source,
        confidence: json.confidence,
        durationDiff: json.durationDiff,
        suggestedOffset: json.suggestedOffset,
        warning: json.warning,
        matchedTitle: json.matchedTitle,
        matchedArtist: json.matchedArtist,
        candidates: json.candidates,
      };

      // 低置信度不缓存，下次打开可以重新匹配
      if (result.confidence !== "low") {
        if (lyricsCache.size >= CACHE_MAX) {
          const firstKey = lyricsCache.keys().next().value;
          if (firstKey) lyricsCache.delete(firstKey);
        }
        lyricsCache.set(trackId, result);
      }

      setData(result);
    } catch (err) {
      setData({
        synced: [],
        plain: null,
        title: current.title,
        artist: current.author ?? "",
        duration: 0,
        loading: false,
        error: String(err),
      });
    } finally {
      if (fetchingRef.current === trackId) {
        fetchingRef.current = null;
      }
    }
  }, []);

  // Track changes → fetch lyrics
  useEffect(() => {
    if (!track || !track.title) {
      setData({ synced: [], plain: null, title: "", artist: "", duration: 0, loading: false });
      return;
    }
    // track 对象身份可能频繁变化，用请求签名去重
    const key = `${track.id}|${track.title}|${track.author}|${track.durationSec ?? ""}|${reloadToken}`;
    if (lastRequestKeyRef.current === key) return;
    lastRequestKeyRef.current = key;
    void fetchLyrics(track);
  }, [track, fetchLyrics, reloadToken]);

  return data;
}
