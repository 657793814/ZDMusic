"use client";

import type { ScoreData } from "@/app/hooks/useScore";
import { midiToName, type MelodyNote } from "@/app/lib/melody";
import { assignLyrics, type MusicXmlLyricLine } from "@/app/lib/musicxml";
import { useMemo } from "react";

const UNITS_PER_BAR = 16;
const BARS_PER_SYSTEM = 4;
const NOTE_NAMES_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const NOTE_NAMES_FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
const DEGREES_SHARP = ["1", "♯1", "2", "♯2", "3", "4", "♯4", "5", "♯5", "6", "♯6", "7"];
const DEGREES_FLAT = ["1", "♭2", "2", "♭3", "3", "4", "♭5", "5", "♭6", "6", "♭7", "7"];
const ROOT_PCS: Record<string, number> = {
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

interface NumberedScoreProps {
  data: ScoreData;
  lines: MusicXmlLyricLine[];
  time: number;
  activeBarIndex: number;
  onJump: (seconds: number) => void;
}

interface NumberedCell {
  kind: "note" | "sustain" | "rest" | "empty";
  text: string;
  lyric: string;
  note?: MelodyNote;
  noteIndex?: number;
  continued?: boolean;
  accidental?: string;
  octave?: number;
  underline?: 0 | 1 | 2;
  dotted?: boolean;
}

function emptyCell(): NumberedCell {
  return { kind: "empty", text: "", lyric: "" };
}

function keyInfo(data: ScoreData): { rootPc: number; label: string; flats: boolean } {
  const rootPc = ROOT_PCS[data.keyRoot] ?? 0;
  const numberedRootPc = data.keyMode === "minor" ? (rootPc + 3) % 12 : rootPc;
  const flats = data.keyRoot.includes("b");
  const names = flats ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP;
  return { rootPc: numberedRootPc, label: names[numberedRootPc]!, flats };
}

function pitchLabel(midi: number, rootPc: number, flats: boolean) {
  const rounded = Math.round(midi);
  const pitchClass = ((rounded % 12) + 12) % 12;
  const relativePc = (pitchClass - rootPc + 12) % 12;
  const degree = (flats ? DEGREES_FLAT : DEGREES_SHARP)[relativePc]!;
  const tonicMidi = 60 + rootPc;
  return {
    text: degree.slice(-1),
    accidental: degree.length > 1 ? degree.slice(0, -1) : "",
    octave: Math.floor((rounded - tonicMidi) / 12),
  };
}

function underlineForDuration(duration: number): 0 | 1 | 2 {
  if (duration >= 4) return 0;
  if (duration === 1) return 2;
  return 1;
}

function buildBarCells(
  barIndex: number,
  data: ScoreData,
  indexedMelody: { note: MelodyNote; index: number }[],
  lyricMap: Map<number, string>,
  rootPc: number,
  flats: boolean,
): NumberedCell[] {
  const bar = data.bars[barIndex]!;
  const unit = data.beatSec / 4;
  const cells = Array.from({ length: UNITS_PER_BAR }, emptyCell);

  const putRest = (start: number, duration: number) => {
    let cursor = start;
    let remaining = duration;
    while (remaining > 0 && cursor < UNITS_PER_BAR) {
      const chunk = Math.min(remaining, 4 - (cursor % 4));
      const underline = underlineForDuration(chunk);
      for (let offset = 0; offset < chunk; offset += 1) {
        cells[cursor + offset] = {
          kind: offset === 0 ? "rest" : "empty",
          text: offset === 0 ? "0" : "",
          lyric: "",
          underline,
        };
      }
      cursor += chunk;
      remaining -= chunk;
    }
  };

  let cursor = 0;
  for (const item of indexedMelody) {
    const { note, index } = item;
    if (note.start >= bar.end || note.end <= bar.start) continue;
    const rawStart = Math.round((note.start - bar.start) / unit);
    const rawEnd = Math.round((note.end - bar.start) / unit);
    let start = Math.max(0, Math.min(UNITS_PER_BAR - 1, rawStart));
    if (start > cursor) {
      putRest(cursor, start - cursor);
      cursor = start;
    }
    if (start < cursor) start = cursor;
    const duration = Math.max(0, Math.min(UNITS_PER_BAR, rawEnd) - start);
    if (duration < 1 || start >= UNITS_PER_BAR) continue;

    const continued = rawStart < 0;
    const label = pitchLabel(note.midi, rootPc, flats);
    const underline = underlineForDuration(duration);
    for (let offset = 0; offset < duration; offset += 1) {
      const onset = offset === 0;
      cells[start + offset] = {
        kind: onset ? "note" : "sustain",
        text: onset ? label.text : offset % 4 === 0 ? "–" : "",
        lyric: onset && !continued ? (lyricMap.get(index) ?? "") : "",
        note,
        noteIndex: index,
        continued: onset && continued,
        accidental: onset ? label.accidental : "",
        octave: onset ? label.octave : 0,
        underline,
        dotted: onset && (duration === 3 || duration === 6),
      };
    }
    cursor = start + duration;
    if (cursor >= UNITS_PER_BAR) break;
  }
  if (cursor < UNITS_PER_BAR) putRest(cursor, UNITS_PER_BAR - cursor);
  return cells;
}

function OctaveDots({ octave }: { octave: number }) {
  if (!octave) return null;
  return (
    <span className="zd-numbered-octave" data-below={octave < 0 ? "true" : "false"}>
      {Array.from({ length: Math.min(2, Math.abs(octave)) }, (_, index) => (
        <i key={index} />
      ))}
    </span>
  );
}

export function NumberedScore({ data, lines, time, activeBarIndex, onJump }: NumberedScoreProps) {
  const key = keyInfo(data);
  const systems = useMemo(() => {
    const melody = [...data.melody].sort((a, b) => a.start - b.start);
    const indexed = melody.map((note, index) => ({ note, index }));
    const lyricMap = assignLyrics(melody, lines);
    const bars = data.bars.map((_, barIndex) =>
      buildBarCells(barIndex, data, indexed, lyricMap, key.rootPc, key.flats),
    );
    const groups: NumberedCell[][][] = [];
    for (let index = 0; index < bars.length; index += BARS_PER_SYSTEM) {
      groups.push(bars.slice(index, index + BARS_PER_SYSTEM));
    }
    return groups;
  }, [data, key.flats, key.rootPc, lines]);

  return (
    <section className="zd-score-paper zd-numbered-score" aria-label="数字简谱">
      <div className="zd-score-paper-head">
        <strong>简谱</strong>
        <span>自动旋律</span>
        <span className="zd-numbered-key">1 = {key.label}</span>
        <span>4/4</span>
      </div>
      <div className="zd-numbered-systems">
        {systems.map((bars, systemIndex) => {
          const firstBar = systemIndex * BARS_PER_SYSTEM;
          return (
            <div className="zd-numbered-system" key={firstBar}>
              {bars.map((cells, offset) => {
                const barIndex = firstBar + offset;
                const bar = data.bars[barIndex]!;
                return (
                  <div
                    className="zd-numbered-bar"
                    key={bar.index}
                    data-bar={barIndex}
                    data-active={barIndex === activeBarIndex ? "true" : "false"}
                  >
                    <button
                      type="button"
                      className="zd-numbered-bar-no"
                      onClick={() => onJump(bar.start)}
                      title={`跳转到第 ${bar.index} 小节`}
                    >
                      {bar.index}
                    </button>
                    <div className="zd-numbered-chords">
                      {bar.chords.map((chord, chordIndex) => {
                        const left = Math.max(
                          0,
                          Math.min(96, ((chord.start - bar.start) / (bar.end - bar.start)) * 100),
                        );
                        return (
                          <button
                            type="button"
                            key={`${chord.start}-${chordIndex}`}
                            className="zd-numbered-chord"
                            data-active={time >= chord.start && time < chord.end ? "true" : "false"}
                            style={{ left: `${left}%` }}
                            onClick={() => onJump(chord.start)}
                          >
                            {chord.chord}
                          </button>
                        );
                      })}
                    </div>
                    <div className="zd-numbered-grid">
                      {cells.map((cell, unitIndex) => {
                        const active = cell.note
                          ? time >= Math.max(cell.note.start, bar.start) &&
                            time < Math.min(cell.note.end, bar.end)
                          : false;
                        const content = (
                          <>
                            <span className="zd-numbered-symbol">
                              {cell.accidental ? <sup>{cell.accidental}</sup> : null}
                              <span>{cell.text || "\u00a0"}</span>
                              {cell.dotted ? <span className="zd-numbered-dot">·</span> : null}
                              {cell.octave ? <OctaveDots octave={cell.octave} /> : null}
                            </span>
                            <span className="zd-numbered-duration" data-level={cell.underline ?? 0} />
                            <span className="zd-numbered-lyric">{cell.lyric || "\u00a0"}</span>
                          </>
                        );
                        return cell.note ? (
                          <button
                            type="button"
                            key={unitIndex}
                            className="zd-numbered-cell"
                            data-beat={unitIndex % 4 === 0 ? "true" : "false"}
                            data-active={active ? "true" : "false"}
                            data-continued={cell.continued ? "true" : "false"}
                            data-low={cell.note.confidence < 0.25 ? "true" : "false"}
                            onClick={() => onJump(cell.note!.start)}
                            title={`${midiToName(cell.note.midi)} · ${cell.note.start.toFixed(2)} 秒`}
                          >
                            {content}
                          </button>
                        ) : (
                          <span
                            className="zd-numbered-cell"
                            data-beat={unitIndex % 4 === 0 ? "true" : "false"}
                            key={unitIndex}
                          >
                            {content}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </section>
  );
}
