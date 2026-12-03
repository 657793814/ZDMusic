"use client";

import type { Track } from "@/app/lib/types";
import type { ScoreAnalysis } from "@/app/lib/score-analysis";
import { useCallback, useEffect, useRef, useState } from "react";

export type { ScoreAnalysis } from "@/app/lib/score-analysis";

export interface ScoreData extends ScoreAnalysis {
  trackId: string;
  cached: boolean;
  generatedAt?: number;
}

// 同一会话内复用结果，避免每次打开都重新分析
const scoreCache = new Map<string, ScoreData>();

interface ScoreState {
  trackId: string;
  data: ScoreData | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_STATE: ScoreState = { trackId: "", data: null, loading: false, error: null };

export function useScore(track: Track | null): {
  data: ScoreData | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const trackId = track?.id ?? "";
  const [state, setState] = useState<ScoreState>(EMPTY_STATE);
  const [token, setToken] = useState(0);
  const forceRef = useRef(false);

  const reload = useCallback(() => {
    if (!trackId) return;
    scoreCache.delete(trackId);
    forceRef.current = true;
    setState({ trackId, data: null, loading: true, error: null });
    setToken((value) => value + 1);
  }, [trackId]);

  useEffect(() => {
    if (!trackId) return;
    // 内存命中且不是强制重新生成时，直接由渲染层读缓存
    if (scoreCache.get(trackId) && !forceRef.current) return;

    const force = forceRef.current;
    forceRef.current = false;
    const controller = new AbortController();

    void (async () => {
      try {
        const params = new URLSearchParams({ track: trackId });
        if (force) params.set("force", "1");
        const res = await fetch(`/api/score?${params.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const json = (await res.json()) as ScoreData & { error?: string };
        if (!res.ok) throw new Error(json.error ?? `生成失败（${res.status}）`);
        scoreCache.set(trackId, json);
        setState({ trackId, data: json, loading: false, error: null });
      } catch (err) {
        if (controller.signal.aborted) return;
        setState({
          trackId,
          data: null,
          loading: false,
          error: err instanceof Error ? err.message : "生成失败",
        });
      }
    })();

    return () => controller.abort();
  }, [trackId, token]);

  if (!trackId) {
    return { data: null, loading: false, error: null, reload };
  }

  const sameTrack = state.trackId === trackId;
  const cached = scoreCache.get(trackId) ?? null;

  return {
    data: sameTrack ? state.data ?? cached : cached,
    loading: sameTrack ? state.loading : !cached,
    error: sameTrack ? state.error : null,
    reload,
  };
}
