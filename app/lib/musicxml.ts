/**
 * 生成 MusicXML 3.1（score-partwise）单声部乐谱：
 * 主旋律 + 和弦标记 + 歌词贴字。
 *
 * divisions = 4，即一个 16 分音符 = 1 个单位；4/4 拍每小节 16 个单位。
 * 旋律来自自动提取，仅作参考；跨小节音符直接截断，不做延音线。
 */

import type { MelodyNote } from "./melody";
import type { ScoreAnalysis, ScoreBar } from "./score-analysis";

export interface MusicXmlLyricLine {
  time: number;
  text: string;
}

export interface MusicXmlTrack {
  title: string;
  author?: string;
}

const DIVISIONS = 4;
const UNITS_PER_BAR = 16;

/** 可用的音符时值（单位：16 分音符） */
const DURATION_TYPES: { units: number; type: string; dot: boolean }[] = [
  { units: 16, type: "whole", dot: false },
  { units: 12, type: "half", dot: true },
  { units: 8, type: "half", dot: false },
  { units: 6, type: "quarter", dot: true },
  { units: 4, type: "quarter", dot: false },
  { units: 3, type: "eighth", dot: true },
  { units: 2, type: "eighth", dot: false },
  { units: 1, type: "16th", dot: false },
];

/** pitch class → 五线谱音名与变音记号（升号调） */
const STEP_TABLE_SHARP: [string, number][] = [
  ["C", 0],
  ["C", 1],
  ["D", 0],
  ["D", 1],
  ["E", 0],
  ["F", 0],
  ["F", 1],
  ["G", 0],
  ["G", 1],
  ["A", 0],
  ["A", 1],
  ["B", 0],
];

/** 降号调里改用降号拼写：Db/Eb/Gb/Ab/Bb */
const STEP_TABLE_FLAT: [string, number][] = [
  ["C", 0],
  ["D", -1],
  ["D", 0],
  ["E", -1],
  ["E", 0],
  ["F", 0],
  ["G", -1],
  ["G", 0],
  ["A", -1],
  ["A", 0],
  ["B", -1],
  ["B", 0],
];

/** pitch class → 调号升降号数量（-7 ~ +7） */
const FIFTHS: Record<"major" | "minor", number[]> = {
  major: [0, -5, 2, -3, 4, -1, -6, 1, -4, 3, -2, 5],
  minor: [-3, 4, -1, -6, 1, -4, 3, -2, 5, 0, -5, 2],
};

const NOTE_NAME_TO_PC: Record<string, number> = {
  C: 0,
  "C#": 1,
  Db: 1,
  D: 2,
  "D#": 3,
  Eb: 3,
  E: 4,
  F: 5,
  "F#": 6,
  Gb: 6,
  G: 7,
  "G#": 8,
  Ab: 8,
  A: 9,
  "A#": 10,
  Bb: 10,
  B: 11,
};

function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, (char) => {
    switch (char) {
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "&":
        return "&amp;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

function keyFifths(keyRoot: string, keyMode: "major" | "minor"): number {
  const pc = NOTE_NAME_TO_PC[keyRoot];
  if (pc === undefined) return 0;
  return FIFTHS[keyMode][pc] ?? 0;
}

function pitchXml(midi: number, spelling: [string, number][]): string {
  const pitchClass = ((Math.round(midi) % 12) + 12) % 12;
  const [step, alter] = spelling[pitchClass]!;
  const octave = Math.floor(Math.round(midi) / 12) - 1;
  const alterXml = alter === 0 ? "" : `<alter>${alter}</alter>`;
  return `<pitch><step>${step}</step>${alterXml}<octave>${octave}</octave></pitch>`;
}

/** 把总时值拆成若干合法时值（贪心，大的优先） */
function splitDuration(total: number): { units: number; type: string; dot: boolean }[] {
  let rest = Math.max(1, Math.round(total));
  const parts: { units: number; type: string; dot: boolean }[] = [];
  for (const option of DURATION_TYPES) {
    while (rest >= option.units) {
      parts.push(option);
      rest -= option.units;
    }
  }
  return parts;
}

function noteXml(
  midi: number,
  units: number,
  syllable: string,
  tieStart: boolean,
  tieStop: boolean,
  spelling: [string, number][],
): string {
  const parts = splitDuration(units);
  return parts
    .map((part, index) => {
      const tie =
        tieStart && index === parts.length - 1
          ? "start"
          : tieStop && index === 0
            ? "stop"
            : null;
      const tieXml = tie ? `<tie type="${tie}"/>` : "";
      const dotXml = part.dot ? "<dot/>" : "";
      const lyricXml =
        index === 0 && syllable
          ? `<lyric number="1"><syllabic>single</syllabic><text>${escapeXml(syllable)}</text></lyric>`
          : "";
      return `<note>${pitchXml(midi, spelling)}${tieXml}<duration>${part.units}</duration><voice>1</voice><type>${part.type}</type>${dotXml}${lyricXml}</note>`;
    })
    .join("");
}

function restXml(units: number): string {
  const parts = splitDuration(units);
  return parts
    .map(
      (part) =>
        `<note><rest/><duration>${part.units}</duration><voice>1</voice><type>${part.type}</type>${part.dot ? "<dot/>" : ""}</note>`,
    )
    .join("");
}

function harmonyXml(chord: string, spelling: [string, number][]): string | null {
  const minor = chord.endsWith("m");
  const rootName = minor ? chord.slice(0, -1) : chord;
  const pitchClass = NOTE_NAME_TO_PC[rootName];
  if (pitchClass === undefined) return null;
  const [step, alter] = spelling[pitchClass]!;
  const alterXml = alter === 0 ? "" : `<root-alter>${alter}</root-alter>`;
  return `<harmony><root><root-step>${step}</root-step>${alterXml}</root><kind>${minor ? "minor" : "major"}</kind></harmony>`;
}

/** 歌词按行时间切分，把汉字逐个贴到该行覆盖的旋律音符上 */
export function assignLyrics(
  melody: MelodyNote[],
  lines: MusicXmlLyricLine[],
): Map<number, string> {
  const result = new Map<number, string>();
  if (!lines.length) return result;
  const sorted = [...lines].sort((a, b) => a.time - b.time);

  let lineIndex = -1;
  let ordinal = 0;
  for (let i = 0; i < melody.length; i += 1) {
    const note = melody[i]!;
    while (lineIndex + 1 < sorted.length && sorted[lineIndex + 1]!.time <= note.start + 0.05) {
      lineIndex += 1;
      ordinal = 0;
    }
    if (lineIndex < 0) continue;
    const line = sorted[lineIndex]!;
    const next = sorted[lineIndex + 1];
    if (next && note.start >= next.time) continue;
    const chars = Array.from(line.text.trim().replace(/\s+/g, ""));
    if (ordinal < chars.length) result.set(i, chars[ordinal]!);
    ordinal += 1;
  }
  return result;
}

function measureBody(
  bar: ScoreBar,
  notes: { note: MelodyNote; index: number }[],
  lyricMap: Map<number, string>,
  unit: number,
  first: boolean,
  analysis: ScoreAnalysis,
  spelling: [string, number][],
): string {
  const out: string[] = [];

  if (first) {
    out.push(
      `<attributes><divisions>${DIVISIONS}</divisions><key><fifths>${keyFifths(analysis.keyRoot, analysis.keyMode)}</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>`,
    );
    out.push(
      `<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${analysis.bpm}</per-minute></metronome></direction-type><sound tempo="${analysis.bpm}"/></direction>`,
    );
  }

  // 和弦标记：按小节内位置插入
  const chords = bar.chords
    .map((chord) => ({
      units: Math.max(0, Math.min(UNITS_PER_BAR - 1, Math.round((chord.start - bar.start) / unit))),
      xml: harmonyXml(chord.chord, spelling),
    }))
    .filter((item): item is { units: number; xml: string } => Boolean(item.xml))
    .sort((a, b) => a.units - b.units);

  let chordIndex = 0;
  const flushChords = (position: number) => {
    while (chordIndex < chords.length && chords[chordIndex]!.units <= position) {
      out.push(chords[chordIndex]!.xml);
      chordIndex += 1;
    }
  };

  let cursor = 0;
  for (const item of notes) {
    const startUnits = Math.max(0, Math.round((item.note.start - bar.start) / unit));
    const position = Math.max(cursor, Math.min(UNITS_PER_BAR - 1, startUnits));
    if (position > cursor) {
      flushChords(cursor);
      out.push(restXml(position - cursor));
      cursor = position;
    }
    flushChords(cursor);
    const rawUnits = Math.max(1, Math.round((item.note.end - item.note.start) / unit));
    const units = Math.min(rawUnits, UNITS_PER_BAR - cursor);
    if (units < 1) break;
    const overflows = startUnits + rawUnits > UNITS_PER_BAR;
    out.push(
      noteXml(item.note.midi, units, lyricMap.get(item.index) ?? "", overflows, false, spelling),
    );
    cursor += units;
  }

  flushChords(cursor);
  if (cursor < UNITS_PER_BAR) out.push(restXml(UNITS_PER_BAR - cursor));

  return `<measure number="${bar.index}">${out.join("")}</measure>`;
}

/**
 * 生成 MusicXML 文本。
 *
 * @param track  曲目信息（标题 / 歌手）
 * @param data   乐谱分析结果（含小节与旋律）
 * @param lines  时间轴歌词
 */
export function buildMusicXml(
  track: MusicXmlTrack,
  data: ScoreAnalysis,
  lines: MusicXmlLyricLine[],
): string {
  const melody = [...data.melody].sort((a, b) => a.start - b.start);
  const lyricMap = assignLyrics(melody, lines);
  const unit = data.beatSec / 4;
  const spelling = keyFifths(data.keyRoot, data.keyMode) < 0 ? STEP_TABLE_FLAT : STEP_TABLE_SHARP;
  const indexed = melody.map((note, index) => ({ note, index }));

  const measures = data.bars.map((bar, barIndex) => {
    const inBar = indexed.filter(
      (item) => item.note.start >= bar.start - 0.001 && item.note.start < bar.end,
    );
    return measureBody(bar, inBar, lyricMap, unit, barIndex === 0, data, spelling);
  });

  const title = escapeXml(track.title || "未命名");
  const author = track.author ? escapeXml(track.author) : "";
  const date = new Date().toISOString().slice(0, 10);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
    '<score-partwise version="3.1">',
    `<work><work-title>${title}</work-title></work>`,
    `<identification>${author ? `<creator type="composer">${author}</creator>` : ""}<encoding><software>卓动悦听</software><encoding-date>${date}</encoding-date></encoding></identification>`,
    '<part-list><score-part id="P1"><part-name>Melody</part-name></score-part></part-list>',
    '<part id="P1">',
    measures.join(""),
    "</part>",
    "</score-partwise>",
  ].join("\n");
}
