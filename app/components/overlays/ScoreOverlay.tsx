"use client";

import { NumberedScore } from "@/app/components/overlays/NumberedScore";
import { StaffScore } from "@/app/components/overlays/StaffScore";
import { CloseIcon, DownloadIcon, ScoreIcon } from "@/app/components/ui/icons";
import { useOverlay } from "@/app/context/OverlayContext";
import { usePlayback, useQueue } from "@/app/context/player";
import { useLyrics, type LyricLine } from "@/app/hooks/useLyrics";
import { useScore, type ScoreData } from "@/app/hooks/useScore";
import { buildMusicXml } from "@/app/lib/musicxml";
import type { Track } from "@/app/lib/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return `${minutes}:${rest.toString().padStart(2, "0")}`;
}

/** 导出为纯文本和弦谱：小节号 + 和弦 + 贴字歌词 */
function buildScoreText(track: Track, data: ScoreData, lines: LyricLine[]): string {
  const mode = data.keyMode === "major" ? "大调" : "小调";
  const out: string[] = [
    `《${track.title}》${track.author ? ` — ${track.author}` : ""}`,
    `调性 ${data.keyRoot} ${mode} · ${data.bpm} BPM · 4/4 · ${data.bars.length} 小节 · ${formatTime(data.duration)}`,
    "和弦由音频频谱自动识别，仅供参考。",
    "",
  ];

  for (const bar of data.bars) {
    const chords = bar.chords.length ? bar.chords.map((chord) => chord.chord).join("  ") : "—";
    out.push(`[${String(bar.index).padStart(3, "0")}] ${chords}`);
    for (const line of lines) {
      if (line.time < bar.start || line.time >= bar.end) continue;
      out.push(`      ${line.text}`);
    }
  }
  return out.join("\n");
}

function downloadFile(content: string, mime: string, filename: string): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ScoreOverlay() {
  const { close } = useOverlay();
  const { currentTrack } = useQueue();
  const { playing, progress, seek } = usePlayback();
  const lyrics = useLyrics(currentTrack ?? null);
  const { data, loading, error, reload } = useScore(currentTrack ?? null);

  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<"chords" | "numbered" | "staff">("chords");
  const bodyRef = useRef<HTMLDivElement>(null);
  const userScrolledRef = useRef(false);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastBarRef = useRef(-1);

  const bars = useMemo(() => data?.bars ?? [], [data]);
  const lines = lyrics.synced;
  const time = progress;

  const activeBarIndex = useMemo(() => {
    if (!data) return -1;
    for (let i = 0; i < data.bars.length; i += 1) {
      const bar = data.bars[i]!;
      if (time >= bar.start && time < bar.end) return i;
    }
    return -1;
  }, [data, time]);

  const activeLyricIndex = useMemo(() => {
    if (!lines.length) return -1;
    let low = 0;
    let high = lines.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lines[mid]!.time <= time) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found;
  }, [lines, time]);

  /** 歌词按小节分组（两边都是有序数组，双指针一次扫完） */
  const lyricsByBar = useMemo(() => {
    const groups: { time: number; text: string; index: number }[][] = bars.map(() => []);
    if (!data) return groups;
    let barIndex = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      while (barIndex < data.bars.length - 1 && line.time >= data.bars[barIndex]!.end) {
        barIndex += 1;
      }
      const bar = data.bars[barIndex];
      if (!bar || line.time < bar.start || line.time >= bar.end) continue;
      groups[barIndex]!.push({ time: line.time, text: line.text, index: i });
    }
    return groups;
  }, [bars, data, lines]);

  // 打开时恢复自动滚动；关闭后清理计时器
  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const handleScroll = useCallback(() => {
    userScrolledRef.current = true;
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      userScrolledRef.current = false;
    }, 3000);
  }, []);

  useEffect(() => {
    lastBarRef.current = -1;
  }, [view]);

  // 播放时让当前小节保持可见
  useEffect(() => {
    if (!playing || activeBarIndex < 0 || userScrolledRef.current) return;
    if (lastBarRef.current === activeBarIndex) return;
    const row = bodyRef.current?.querySelector<HTMLElement>(`[data-bar="${activeBarIndex}"]`);
    if (!row) return;
    lastBarRef.current = activeBarIndex;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    row.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
  }, [activeBarIndex, playing, view]);

  const jumpTo = useCallback(
    (seconds: number) => {
      seek(Math.max(0, seconds));
      userScrolledRef.current = false;
      lastBarRef.current = -1;
    },
    [seek],
  );

  const exportText = useCallback(() => {
    if (!currentTrack || !data) return;
    const text = buildScoreText(currentTrack, data, lines);
    downloadFile(text, "text/plain", `${currentTrack.title || "乐谱"}-乐谱.txt`);
    setNotice("已导出 TXT 和弦谱");
  }, [currentTrack, data, lines]);

  const exportXml = useCallback(() => {
    if (!currentTrack || !data) return;
    const xml = buildMusicXml(
      { title: currentTrack.title, author: currentTrack.author },
      data,
      lines,
    );
    downloadFile(
      xml,
      "application/vnd.recordare.musicxml+xml",
      `${currentTrack.title || "乐谱"}-乐谱.musicxml`,
    );
    setNotice("已导出 MusicXML，可用 MuseScore 等软件打开");
  }, [currentTrack, data, lines]);

  const handleReload = useCallback(() => {
    setNotice(null);
    lastBarRef.current = -1;
    userScrolledRef.current = false;
    reload();
  }, [reload]);

  return (
    <div
      className="zd-score-layer"
      data-stage-interactive
      role="dialog"
      aria-modal="true"
      aria-label="歌曲乐谱"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="zd-score">
        <header className="zd-score-head">
          <div className="zd-score-head-left">
            <span className="zd-kicker">SCORE</span>
            <span className="zd-score-title">{currentTrack?.title ?? "乐谱"}</span>
            {currentTrack?.author ? <span className="zd-score-artist">{currentTrack.author}</span> : null}
          </div>
          <div className="zd-score-head-right">
            <button
              type="button"
              className="zd-score-action"
              onClick={view === "chords" ? exportText : exportXml}
              disabled={!data || (view !== "chords" && !data.melody.length)}
              title={view === "chords" ? "导出 TXT 和弦谱" : "导出 MusicXML 乐谱"}
            >
              <DownloadIcon size={13} />
              {view === "chords" ? "导出" : "MusicXML"}
            </button>
            <button
              type="button"
              className="zd-score-action"
              onClick={handleReload}
              disabled={!currentTrack || loading}
            >
              {loading ? "分析中…" : "重新生成"}
            </button>
            <button type="button" className="zd-score-close" onClick={close} aria-label="关闭乐谱">
              <CloseIcon size={14} />
            </button>
          </div>
        </header>

        {data ? (
          <div className="zd-score-meta">
            <span data-kind="key">
              {data.keyRoot} {data.keyMode === "major" ? "大调" : "小调"}
            </span>
            <span data-kind="bpm">{data.bpm} BPM</span>
            <span>4/4</span>
            <span>{data.bars.length} 小节</span>
            <span>{formatTime(data.duration)}</span>
            <span data-kind="cache">{data.cached ? "读取缓存" : "刚刚生成"}</span>
            {data.melody.length ? (
              <div className="zd-score-views" role="tablist" aria-label="乐谱视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "chords"}
                  data-active={view === "chords" ? "true" : "false"}
                  onClick={() => setView("chords")}
                >
                  和弦
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "numbered"}
                  data-active={view === "numbered" ? "true" : "false"}
                  onClick={() => setView("numbered")}
                >
                  简谱
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "staff"}
                  data-active={view === "staff" ? "true" : "false"}
                  onClick={() => setView("staff")}
                >
                  五线谱
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {lyrics.warning ? <p className="zd-score-warning">{lyrics.warning}</p> : null}

        <div
          className="zd-score-body"
          data-view={view}
          ref={bodyRef}
          onScroll={handleScroll}
          onWheel={handleScroll}
        >
          {loading ? (
            <div className="zd-score-state">
              <ScoreIcon size={24} />
              <p>正在解码并分析音频…</p>
              <small>首次生成需要几秒，之后会直接读取缓存</small>
            </div>
          ) : error ? (
            <div className="zd-score-state">
              <p>{error}</p>
              <button type="button" onClick={handleReload}>
                重试
              </button>
            </div>
          ) : !currentTrack ? (
            <div className="zd-score-state">
              <ScoreIcon size={24} />
              <p>当前没有在播放的曲目</p>
            </div>
          ) : data && bars.length ? (
            view === "numbered" ? (
              <NumberedScore
                data={data}
                lines={lines}
                time={time}
                activeBarIndex={activeBarIndex}
                onJump={jumpTo}
              />
            ) : view === "staff" ? (
              <StaffScore
                title={currentTrack.title}
                author={currentTrack.author}
                data={data}
                lines={lines}
                time={time}
                activeBarIndex={activeBarIndex}
                onJump={jumpTo}
              />
            ) : (
              <ol className="zd-score-rows">
                {bars.map((bar, barIndex) => (
                  <li
                    key={bar.index}
                    className="zd-score-row"
                    data-bar={barIndex}
                    data-active={barIndex === activeBarIndex ? "true" : "false"}
                  >
                    <span
                      className="zd-score-bar-no"
                      title={`${formatTime(bar.start)} – ${formatTime(bar.end)}`}
                    >
                      {String(bar.index).padStart(2, "0")}
                    </span>
                    <div className="zd-score-bar-main">
                      <div className="zd-score-chords">
                        {bar.chords.length ? (
                          bar.chords.map((chord, chordIndex) => {
                            const active = time >= chord.start && time < chord.end;
                            return (
                              <button
                                key={`${chordIndex}-${chord.start}`}
                                type="button"
                                className="zd-score-chord"
                                data-active={active ? "true" : "false"}
                                style={{ flexGrow: Math.max(0.06, chord.end - chord.start) }}
                                onClick={() => jumpTo(chord.start)}
                                title={`${chord.chord} · ${formatTime(chord.start)}`}
                              >
                                {chord.chord}
                              </button>
                            );
                          })
                        ) : (
                          <span className="zd-score-chord zd-score-chord-empty">—</span>
                        )}
                      </div>
                      <div className="zd-score-lyrics">
                        {(lyricsByBar[barIndex] ?? []).length ? (
                          (lyricsByBar[barIndex] ?? []).map((line) => (
                            <p
                              key={`${line.index}-${line.time}`}
                              className="zd-score-lyric"
                              data-active={line.index === activeLyricIndex ? "true" : "false"}
                              onClick={() => jumpTo(line.time)}
                            >
                              {line.text}
                            </p>
                          ))
                        ) : (
                          <p className="zd-score-lyric zd-score-lyric-empty">·</p>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
              </ol>
            )
          ) : (
            <div className="zd-score-state">
              <ScoreIcon size={24} />
              <p>没有识别到明显和弦</p>
              <small>纯人声、强噪声或极短音频可能导致识别失败</small>
            </div>
          )}
        </div>

        <footer className="zd-score-foot">
          <span>
            {notice ??
              (lyrics.loading
                ? "歌词匹配中…"
                : lines.length
                  ? "歌词已按时间轴贴到小节"
                  : "暂无歌词，仅显示和弦与小节")}
          </span>
          <span>点击{view === "chords" ? "和弦" : "音符或小节"}可跳转到对应位置</span>
          <span>
            {view === "chords"
              ? "和弦由音频频谱自动识别，仅供参考"
              : `旋律由频谱自动提取（${data?.melody.length ?? 0} 个音），仅供参考`}
          </span>
        </footer>
      </div>
    </div>
  );
}
