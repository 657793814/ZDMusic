"use client";

import type { ScoreData } from "@/app/hooks/useScore";
import { buildMusicXml, type MusicXmlLyricLine } from "@/app/lib/musicxml";
import type { GraphicalNote, OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { useEffect, useMemo, useRef, useState } from "react";

const MUSIC_COLOR = "#18202b";
const ACTIVE_COLOR = "#4f6ef7";
const COLOR_OPTIONS = {
  applyToBeams: true,
  applyToFlag: true,
  applyToLedgerLines: true,
  applyToLyrics: true,
  applyToModifiers: true,
  applyToNoteheads: true,
  applyToStem: true,
};

interface StaffScoreProps {
  title: string;
  author?: string;
  data: ScoreData;
  lines: MusicXmlLyricLine[];
  time: number;
  activeBarIndex: number;
  onJump: (seconds: number) => void;
}

export function StaffScore({ title, author, data, lines, time, activeBarIndex, onJump }: StaffScoreProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);
  const highlightedRef = useRef<GraphicalNote[]>([]);
  const jumpRef = useRef(onJump);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [renderVersion, setRenderVersion] = useState(0);
  const xml = useMemo(
    () => buildMusicXml({ title, author }, data, lines),
    [author, data, lines, title],
  );

  useEffect(() => {
    jumpRef.current = onJump;
  }, [onJump]);

  useEffect(() => {
    let cancelled = false;
    let osmd: OpenSheetMusicDisplay | null = null;
    setLoading(true);
    setError(null);

    void (async () => {
      try {
        const { OpenSheetMusicDisplay: OSMD } = await import("opensheetmusicdisplay");
        const container = containerRef.current;
        if (cancelled || !container) return;
        osmd = new OSMD(container, {
          autoResize: true,
          backend: "svg",
          keepWarm: false,
          drawingParameters: "compacttight",
          autoBeam: true,
          drawTitle: false,
          drawSubtitle: false,
          drawComposer: false,
          drawLyricist: false,
          drawCredits: false,
          drawPartNames: false,
          drawFingerings: false,
          drawMeasureNumbers: true,
          drawMeasureNumbersOnlyAtSystemStart: true,
          drawRestOnlyMeasuresAsWholeMeasureRest: true,
          autoGenerateMultipleRestMeasuresFromRestMeasures: false,
          defaultColorMusic: MUSIC_COLOR,
          defaultColorLabel: MUSIC_COLOR,
          defaultFontFamily: "Arial, sans-serif",
          pageBackgroundColor: "#ffffff",
          spacingFactorSoftmax: 8,
          cursorsOptions: [{ type: 0, color: ACTIVE_COLOR, alpha: 0.16, follow: false }],
          onRender: () => {
            if (!cancelled) setRenderVersion((version) => version + 1);
          },
        });
        osmdRef.current = osmd;
        osmd.Zoom = 0.9;
        await osmd.load(xml);
        if (cancelled) return;
        osmd.render();
        setLoading(false);
      } catch (err) {
        if (cancelled || (err instanceof Error && err.name === "AbortError")) return;
        setError(err instanceof Error ? err.message : "五线谱渲染失败");
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      highlightedRef.current = [];
      if (osmdRef.current === osmd) osmdRef.current = null;
      osmd?.destroy();
    };
  }, [xml]);

  // OSMD 重排会替换整棵 SVG，因此每次 render 后重新挂小节定位与点击。
  useEffect(() => {
    const osmd = osmdRef.current;
    if (!osmd || loading || error) return;
    const measures = osmd.GraphicSheet?.MeasureList ?? [];
    measures.forEach((staves, barIndex) => {
      const element = staves[0]?.getSVGGElement();
      const bar = data.bars[barIndex];
      if (!element || !bar) return;
      element.setAttribute("data-bar", String(barIndex));
      element.setAttribute("data-active", barIndex === activeBarIndex ? "true" : "false");
      element.style.cursor = "pointer";
      element.onclick = () => jumpRef.current(bar.start);
    });
  }, [activeBarIndex, data.bars, error, loading, renderVersion]);

  const activeNoteIndex = useMemo(
    () => data.melody.findIndex((note) => time >= note.start && time < note.end),
    [data.melody, time],
  );

  useEffect(() => {
    const osmd = osmdRef.current;
    if (!osmd || loading || error) return;
    for (const note of highlightedRef.current) note.setColor(MUSIC_COLOR, COLOR_OPTIONS);
    highlightedRef.current = [];

    const note = activeNoteIndex >= 0 ? data.melody[activeNoteIndex] : null;
    if (!note) {
      osmd.cursor.hide();
      return;
    }
    const barIndex = data.bars.findIndex((bar) => note.start >= bar.start && note.start < bar.end);
    if (barIndex < 0) return;
    const bar = data.bars[barIndex]!;
    const units = Math.max(
      0,
      Math.min(15, Math.round((note.start - bar.start) / (data.beatSec / 4))),
    );
    const target = barIndex + units / 16;
    const cursor = osmd.cursor;
    cursor.reset();
    let guard = 0;
    while (
      !cursor.iterator.EndReached &&
      cursor.iterator.CurrentSourceTimestamp.RealValue < target - 0.00001 &&
      guard < 10000
    ) {
      cursor.next();
      guard += 1;
    }
    if (cursor.iterator.CurrentSourceTimestamp.RealValue > target + 0.00001) cursor.previous();
    const graphicalNotes = cursor.GNotesUnderCursor().filter((item) => !item.sourceNote.isRest());
    for (const item of graphicalNotes) item.setColor(ACTIVE_COLOR, COLOR_OPTIONS);
    highlightedRef.current = graphicalNotes;
    cursor.update();
    cursor.show();
  }, [activeNoteIndex, data, error, loading, renderVersion]);

  return (
    <section className="zd-score-paper zd-staff-score" aria-label="五线谱">
      <div className="zd-score-paper-head">
        <strong>五线谱</strong>
        <span>主旋律 · 和弦 · 歌词</span>
      </div>
      <div className="zd-staff-stage" aria-busy={loading}>
        {loading ? <div className="zd-staff-state">正在排版五线谱…</div> : null}
        {error ? <div className="zd-staff-state">五线谱渲染失败：{error}</div> : null}
        <div className="zd-staff-canvas" ref={containerRef} />
      </div>
    </section>
  );
}
