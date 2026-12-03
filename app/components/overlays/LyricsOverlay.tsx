"use client";

import { useOverlay } from "@/app/context/OverlayContext";
import { usePlayback, useQueue } from "@/app/context/player";
import {
  fetchLyricsCandidates,
  invalidateLyrics,
  useLyrics,
  type LyricLine,
  type LyricsCandidate,
} from "@/app/hooks/useLyrics";
import {
  DEFAULT_PREFS,
  loadUiPrefs,
  saveUiPrefs,
  type LyricAlign,
  type LyricPosition,
  type UiPrefs,
} from "@/app/lib/ui-prefs";
import { CloseIcon, LyricIcon } from "@/app/components/ui/icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const OFFSET_KEY = "zdmusic.lyric-offset.v1";

function loadOffset(trackId: string): number {
  try {
    const raw = window.localStorage.getItem(OFFSET_KEY);
    if (!raw) return 0;
    const map = JSON.parse(raw) as Record<string, number>;
    const value = map[trackId];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function saveOffset(trackId: string, value: number) {
  try {
    const raw = window.localStorage.getItem(OFFSET_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    if (value === 0) delete map[trackId];
    else map[trackId] = value;
    window.localStorage.setItem(OFFSET_KEY, JSON.stringify(map));
  } catch {
    /* 忽略隐私模式写入失败 */
  }
}

function formatOffset(value: number): string {
  if (value === 0) return "同步";
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}s`;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "--:--";
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}:${rest.toString().padStart(2, "0")}`;
}

function lrcFromLines(lines: LyricLine[], plain: string | null): string {
  if (lines.length) {
    return lines
      .map((line) => {
        const mm = Math.floor(line.time / 60).toString().padStart(2, "0");
        const ss = (line.time % 60).toFixed(2).padStart(5, "0");
        return `[${mm}:${ss}]${line.text}`;
      })
      .join("\n");
  }
  return plain ?? "";
}

function decodeFile(buffer: ArrayBuffer): string {
  let text = new TextDecoder("utf-8").decode(buffer);
  if (!text.includes("\uFFFD")) return text.replace(/^\uFEFF/, "");
  try {
    text = new TextDecoder("gbk").decode(buffer);
  } catch {
    /* 浏览器不支持 GBK 时保留 UTF-8 */
  }
  return text.replace(/^\uFEFF/, "");
}

const SOURCE_LABEL: Record<string, string> = {
  local: "本地 .lrc",
  embedded: "内嵌歌词标签",
  netease: "网易云歌词",
  lrclib: "LRCLIB 网络",
  custom: "自定义",
  none: "无来源",
};

export function LyricsOverlay() {
  const { active, close } = useOverlay();
  const { currentTrack } = useQueue();
  const { playing, progress, seek, audioElement } = usePlayback();

  const [reloadToken, setReloadToken] = useState(0);
  const lyrics = useLyrics(currentTrack ?? null, reloadToken);

  const [prefs, setPrefs] = useState<UiPrefs>(DEFAULT_PREFS);
  const [offset, setOffset] = useState(0);
  const [currentIdx, setCurrentIdx] = useState(-1);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [candidates, setCandidates] = useState<LyricsCandidate[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [aligning, setAligning] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const userScrolledRef = useRef(false);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reducedMotionRef = useRef(false);

  const trackId = currentTrack?.id ?? "";

  // 打开时读取偏好与偏移；关闭时清理临时编辑态
  useEffect(() => {
    if (active !== "lyrics") {
      setEditing(false);
      setNotice(null);
      setDraft("");
      setPickerOpen(false);
      setCandidates([]);
      return;
    }
    setPrefs(loadUiPrefs());
    setOffset(trackId ? loadOffset(trackId) : 0);
    setCurrentIdx(-1);
    setPickerOpen(false);
    setCandidates([]);
  }, [active, trackId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = query.matches;
    const onChange = (event: MediaQueryListEvent) => {
      reducedMotionRef.current = event.matches;
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  // 偏移由 changeOffset 即时写盘；这里不再用 cleanup 回写，
  // 否则「重置」后旧 offset 会在 effect 清理时被重新写回 localStorage。

  const lines = lyrics.synced;
  const hasTimed = lines.length > 0;

  // progress 每 250ms 变一次；用 ref 读取，避免 effect 被高频重建
  const progressRef = useRef(progress);
  progressRef.current = progress;

  const readTime = useCallback((): number => {
    const element = audioElement;
    const base = element ? element.currentTime : progressRef.current;
    return base + offset;
  }, [audioElement, offset]);

  const indexForTime = useCallback(
    (time: number): number => {
      if (!lines.length) return -1;
      let lo = 0;
      let hi = lines.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lines[mid]!.time <= time) lo = mid;
        else hi = mid - 1;
      }
      return lines[lo]!.time <= time ? lo : -1;
    },
    [lines]
  );

  const scrollToIndex = useCallback((index: number, smooth: boolean) => {
    const list = listRef.current;
    const target = list?.children[index] as HTMLElement | undefined;
    target?.scrollIntoView({
      behavior: smooth && !reducedMotionRef.current ? "smooth" : "instant",
      block: "center",
    });
  }, []);

  // 打开 / 歌词到位 / 偏移变化时立刻定位，避免面板停在列表开头
  useEffect(() => {
    if (active !== "lyrics" || !hasTimed) return;
    const index = indexForTime(readTime());
    setCurrentIdx(index);
    if (index >= 0) scrollToIndex(index, false);
  }, [active, hasTimed, lines, offset, readTime, indexForTime, scrollToIndex]);

  // 时间推进：读音频元素，暂停时冻结高亮位置
  useEffect(() => {
    if (active !== "lyrics" || !hasTimed) return;
    let frame = 0;
    let lastIdx = currentIdx;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      const next = indexForTime(readTime());
      if (next === lastIdx) return;
      lastIdx = next;
      setCurrentIdx(next);
      if (!userScrolledRef.current) scrollToIndex(next, true);
    };
    if (playing) frame = requestAnimationFrame(tick);
    return () => {
      if (frame) cancelAnimationFrame(frame);
    };
    // currentIdx 只在启动时取一次，不作为依赖避免循环
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, hasTimed, playing, offset, readTime, indexForTime, scrollToIndex]);

  const handleScroll = useCallback(() => {
    userScrolledRef.current = true;
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      userScrolledRef.current = false;
    }, 2500);
  }, []);

  const changePrefs = useCallback((patch: Partial<UiPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveUiPrefs(next);
      return next;
    });
  }, []);

  const changeOffset = useCallback(
    (delta: number) => {
      setOffset((prev) => {
        const next = Math.max(-30, Math.min(30, Math.round((prev + delta) * 10) / 10));
        if (trackId) saveOffset(trackId, next);
        return next;
      });
    },
    [trackId]
  );

  const jumpToLine = useCallback(
    (time: number, index: number) => {
      seek(Math.max(0, time - offset));
      setCurrentIdx(index);
      scrollToIndex(index, false);
      userScrolledRef.current = false;
    },
    [seek, offset, scrollToIndex]
  );

  const openEditor = useCallback(() => {
    setDraft(lrcFromLines(lyrics.synced, lyrics.plain));
    setNotice(null);
    setEditing(true);
  }, [lyrics.synced, lyrics.plain]);

  const importFile = useCallback(async (file: File) => {
    try {
      const buffer = await file.arrayBuffer();
      setDraft(decodeFile(buffer));
      setEditing(true);
      setNotice(`已读入 ${file.name}，确认后保存`);
    } catch {
      setNotice("读取失败：文件无法解析");
    }
  }, []);

  const persist = useCallback(async () => {
    if (!trackId) return;
    if (!draft.trim()) {
      setNotice("歌词内容为空，无法保存");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/lyrics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trackId, content: draft }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; synced?: number };
      if (!res.ok) throw new Error(json.error ?? `保存失败（${res.status}）`);
      invalidateLyrics(trackId);
      setReloadToken((value) => value + 1);
      setEditing(false);
      setNotice(
        json.synced
          ? `已保存自定义歌词（${json.synced} 句带时间轴）`
          : "已保存纯文本歌词（无时间轴，不做逐行高亮）",
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }, [trackId, draft]);

  const clearLyrics = useCallback(async () => {
    if (!trackId) return;
    setSaving(true);
    try {
      const res = await fetch("/api/lyrics", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trackId }),
      });
      const json = (await res.json()) as { ok?: boolean; removed?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error ?? `清除失败（${res.status}）`);
      invalidateLyrics(trackId);
      setReloadToken((value) => value + 1);
      setEditing(false);
      setNotice(json.removed ? "已清除本地歌词文件，将重新在线匹配" : "本地没有可清除的歌词文件");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "清除失败");
    } finally {
      setSaving(false);
    }
  }, [trackId]);

  const openPicker = useCallback(async () => {
    if (!currentTrack) return;
    setEditing(false);
    setNotice(null);
    setPickerOpen(true);
    setLoadingCandidates(true);
    try {
      const list = await fetchLyricsCandidates(currentTrack);
      setCandidates(list);
    } catch (err) {
      setCandidates([]);
      setNotice(err instanceof Error ? err.message : "候选歌词加载失败");
    } finally {
      setLoadingCandidates(false);
    }
  }, [currentTrack]);

  const pickCandidate = useCallback(
    async (candidate: LyricsCandidate) => {
      if (!trackId) return;
      const content = candidate.syncedLyrics || candidate.plainLyrics;
      if (!content) {
        setNotice("该版本没有歌词内容");
        return;
      }
      setSaving(true);
      try {
        const res = await fetch("/api/lyrics", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ trackId, content }),
        });
        const json = (await res.json()) as { ok?: boolean; error?: string };
        if (!res.ok) throw new Error(json.error ?? `保存失败（${res.status}）`);
        invalidateLyrics(trackId);
        setReloadToken((value) => value + 1);
        setPickerOpen(false);
        setCandidates([]);
        setNotice(`已切换到「${candidate.trackName} — ${candidate.artistName}」`);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "切换失败");
      } finally {
        setSaving(false);
      }
    },
    [trackId],
  );

  const alignWithAI = useCallback(async () => {
    if (!currentTrack || !trackId || aligning) return;
    if (!window.confirm("会根据当前音频重新计算每行歌词的时间轴，并覆盖本地歌词文件。继续？")) {
      return;
    }
    setAligning(true);
    setNotice(null);
    try {
      const reference = lrcFromLines(lyrics.synced, lyrics.plain);
      const res = await fetch("/api/lyrics/align", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          trackId,
          lrc: reference,
          mode: reference.trim() ? "align" : "transcribe",
        }),
      });
      const json = (await res.json()) as {
        error?: string;
        synced?: number;
        source?: string;
        elapsedMs?: number;
        stats?: { coverage: number } | null;
      };
      if (!res.ok) throw new Error(json.error ?? `AI 对齐失败（${res.status}）`);
      // 时间轴已重算，旧的手动偏移不再适用
      setOffset(0);
      saveOffset(trackId, 0);
      invalidateLyrics(trackId);
      setReloadToken((value) => value + 1);
      const coverage = json.stats ? `，匹配度 ${Math.round(json.stats.coverage * 100)}%` : "";
      setNotice(
        json.source === "transcribed"
          ? `AI 转录完成：${json.synced} 行（无参考歌词，错字可能较多）`
          : `AI 对齐完成：${json.synced} 行${coverage}`,
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "AI 对齐失败");
    } finally {
      setAligning(false);
    }
  }, [currentTrack, trackId, aligning, lyrics.synced, lyrics.plain]);

  const position: LyricPosition = prefs.lyricPosition;
  const align: LyricAlign = prefs.lyricAlign;

  const emptyHint = useMemo(() => {
    if (!currentTrack) return "当前没有在播放的曲目";
    if (lyrics.error) return `读取歌词失败：${lyrics.error}`;
    if (lyrics.loading) return "正在匹配歌词…";
    return "这首歌还没有歌词，可以导入 LRC 或自己粘贴一份";
  }, [currentTrack, lyrics.error, lyrics.loading]);

  return (
    <div className="zd-lyrics" data-stage-interactive data-align={align} data-position={position}>
      <div
        className="zd-lyrics-backdrop"
        style={{
          backgroundColor: `color-mix(in srgb, var(--zd-bg) ${Math.round(
            prefs.lyricBackdrop * 100,
          )}%, transparent)`,
        }}
      />

      <header className="zd-lyrics-head">
        <div className="zd-lyrics-head-left">
          <span className="zd-kicker">LYRICS</span>
          {currentTrack ? (
            <span className="zd-lyrics-meta">
              {currentTrack.title}
              {currentTrack.author ? ` — ${currentTrack.author}` : ""}
            </span>
          ) : null}
          {lyrics.source ? (
            <span
              className="zd-lyrics-source"
              data-source={lyrics.source}
              data-confidence={lyrics.confidence}
            >
              {SOURCE_LABEL[lyrics.source] ?? lyrics.source}
            </span>
          ) : null}
        </div>

        <div className="zd-lyrics-head-right">
          <div className="zd-lyrics-offset" role="group" aria-label="歌词偏移微调">
            <button type="button" onClick={() => changeOffset(-0.1)} aria-label="歌词提前 0.1 秒">
              −0.1
            </button>
            <span data-active={offset !== 0 ? "true" : "false"}>{formatOffset(offset)}</span>
            <button type="button" onClick={() => changeOffset(0.1)} aria-label="歌词延后 0.1 秒">
              +0.1
            </button>
            {offset === 0 && lyrics.suggestedOffset ? (
              <button
                type="button"
                className="zd-lyrics-offset-reset"
                title="根据歌词末行与音频时长估算的整体偏移，点一下直接应用"
                onClick={() => changeOffset(lyrics.suggestedOffset!)}
              >
                校准 {formatOffset(lyrics.suggestedOffset)}
              </button>
            ) : null}
            {offset !== 0 ? (
              <button type="button" className="zd-lyrics-offset-reset" onClick={() => changeOffset(-offset)}>
                重置
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="zd-lyrics-action"
            onClick={() => void alignWithAI()}
            disabled={!currentTrack || saving || aligning}
            title="用 AI 从当前音频重新计算歌词时间轴；需要本地 whisper 模型"
          >
            {aligning ? "对齐中…" : "AI 对齐"}
          </button>
          <button type="button" className="zd-lyrics-action" onClick={() => void openPicker()} disabled={!currentTrack || saving}>
            换版本
          </button>
          <button type="button" className="zd-lyrics-action" onClick={openEditor}>
            编辑 / 粘贴
          </button>
          <button type="button" className="zd-lyrics-close" onClick={close} aria-label="关闭歌词">
            <CloseIcon size={14} />
          </button>
        </div>
      </header>

      {!editing && !pickerOpen && lyrics.warning ? (
        <p className="zd-lyrics-warning">{lyrics.warning}</p>
      ) : null}

      {pickerOpen ? (
        <div className="zd-lyrics-picker">
          <div className="zd-lyrics-picker-head">
            <span>选择歌词版本</span>
            <button type="button" onClick={() => setPickerOpen(false)} disabled={saving}>
              返回歌词
            </button>
          </div>
          {loadingCandidates ? (
            <p className="zd-lyrics-picker-empty">正在搜索其它版本…</p>
          ) : candidates.length ? (
            <ol className="zd-lyrics-candidates">
              {candidates.map((candidate) => {
                const diff = candidate.durationDiff;
                const showDiff = Number.isFinite(diff) && Math.abs(diff) >= 1;
                return (
                  <li key={candidate.id}>
                    <button
                      type="button"
                      className="zd-lyrics-candidate"
                      onClick={() => void pickCandidate(candidate)}
                      disabled={saving}
                    >
                      <span className="zd-lyrics-candidate-title">
                        <strong>{candidate.trackName}</strong>
                        <span>{candidate.artistName || "未知歌手"}</span>
                      </span>
                      <span className="zd-lyrics-candidate-meta">
                        {candidate.albumName ? (
                          <span className="zd-lyrics-candidate-album">{candidate.albumName}</span>
                        ) : null}
                        <span className="zd-lyrics-candidate-time">
                          {formatDuration(candidate.duration)}
                        </span>
                        {showDiff ? (
                          <span
                            className="zd-lyrics-candidate-diff"
                            data-warn={Math.abs(diff) > 8 ? "true" : "false"}
                          >
                            {diff > 0 ? "+" : ""}
                            {diff}s
                          </span>
                        ) : null}
                        <span
                          className="zd-lyrics-candidate-badge"
                          data-kind={candidate.hasSynced ? "synced" : "plain"}
                        >
                          {candidate.hasSynced ? "时间轴" : "纯文本"}
                        </span>
                        {candidate.instrumental ? (
                          <span className="zd-lyrics-candidate-badge" data-kind="inst">
                            伴奏
                          </span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="zd-lyrics-picker-empty">没有找到其它版本，可以试试手动粘贴 LRC</p>
          )}
        </div>
      ) : editing ? (
        <div className="zd-lyrics-editor">
          <textarea
            className="zd-lyrics-textarea"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="把 LRC 或纯文本歌词粘贴到这里，支持 [00:12.50] 时间轴"
            spellCheck={false}
          />
          <div className="zd-lyrics-editor-foot">
            <label className="zd-lyrics-import">
              <input
                type="file"
                accept=".lrc,.txt,text/plain"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void importFile(file);
                  event.target.value = "";
                }}
              />
              导入 LRC 文件
            </label>
            <span className="zd-lyrics-editor-note">{notice ?? "保存后写入同目录同名 .lrc，下次自动加载"}</span>
            <button type="button" onClick={() => setEditing(false)} disabled={saving}>
              取消
            </button>
            <button type="button" className="zd-lyrics-primary" onClick={persist} disabled={saving}>
              {saving ? "保存中…" : "保存歌词"}
            </button>
            <button type="button" onClick={clearLyrics} disabled={saving}>
              清除本地歌词
            </button>
          </div>
        </div>
      ) : (
        <div className="zd-lyrics-body" ref={containerRef} onScroll={handleScroll} onWheel={handleScroll}>
          {hasTimed ? (
            <ol className="zd-lyrics-lines" ref={listRef} data-align={align}>
              {lines.map((line, index) => (
                <li key={`${index}-${line.time}`}>
                  <button
                    type="button"
                    className="zd-lyrics-line"
                    data-state={
                      index === currentIdx ? "current" : index < currentIdx ? "past" : "future"
                    }
                    onClick={() => jumpToLine(line.time, index)}
                  >
                    {line.text}
                  </button>
                </li>
              ))}
            </ol>
          ) : lyrics.plain ? (
            <p className="zd-lyrics-plain">{lyrics.plain}</p>
          ) : (
            <div className="zd-lyrics-empty">
              <LyricIcon size={22} />
              <p>{emptyHint}</p>
              {currentTrack ? (
                <div className="zd-lyrics-empty-actions">
                  <button type="button" onClick={openEditor}>
                    粘贴歌词
                  </button>
                  <label className="zd-lyrics-import">
                    <input
                      type="file"
                      accept=".lrc,.txt,text/plain"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void importFile(file);
                        event.target.value = "";
                      }}
                    />
                    导入 LRC 文件
                  </label>
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}

      {!editing && notice ? <p className="zd-lyrics-notice">{notice}</p> : null}

      <footer className="zd-lyrics-tools">
        <div className="zd-lyrics-tool">
          <span>位置</span>
          <button type="button" data-active={position === "center" ? "true" : "false"} onClick={() => changePrefs({ lyricPosition: "center" })}>
            居中
          </button>
          <button type="button" data-active={position === "bottom" ? "true" : "false"} onClick={() => changePrefs({ lyricPosition: "bottom" })}>
            底部
          </button>
        </div>
        <div className="zd-lyrics-tool">
          <span>对齐</span>
          {(["left", "center", "right"] as LyricAlign[]).map((value) => (
            <button
              key={value}
              type="button"
              data-active={align === value ? "true" : "false"}
              onClick={() => changePrefs({ lyricAlign: value })}
            >
              {value === "left" ? "左" : value === "center" ? "中" : "右"}
            </button>
          ))}
        </div>
        <div className="zd-lyrics-tool">
          <span>字号</span>
          {[0.85, 1, 1.15].map((value) => (
            <button
              key={value}
              type="button"
              data-active={prefs.lyricScale === value ? "true" : "false"}
              onClick={() => changePrefs({ lyricScale: value })}
            >
              {Math.round(value * 100)}%
            </button>
          ))}
        </div>
        <label className="zd-lyrics-tool zd-lyrics-tool-range">
          <span>背景</span>
          <input
            type="range"
            min={0}
            max={0.8}
            step={0.02}
            value={prefs.lyricBackdrop}
            onChange={(event) => changePrefs({ lyricBackdrop: Number(event.target.value) })}
            aria-label="歌词背景透明度"
          />
          <span className="zd-lyrics-tool-value">{Math.round(prefs.lyricBackdrop * 100)}%</span>
        </label>
        <span className="zd-lyrics-hint">
          {playing ? "点击任意一行跳转到该句" : "已暂停 · 高亮位置保持不变"}
        </span>
      </footer>
    </div>
  );
}
