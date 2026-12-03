/**
 * 乐谱生成：单声道 PCM → 和弦 / 小节 / BPM / 调性。
 *
 * 纯数学实现（FFT + chroma + 三和弦模板 + 维特比平滑），不依赖 Node API。
 * 服务端用 ffmpeg 把音频解成 11.025kHz 单声道 f32le 后调用 analyzePcm()。
 * 路线见 docs/lyrics-matching-and-score-plan.md §6（Score-1 / Score-2）。
 */

import { extractMelody, type MelodyNote } from "./melody";

export type { MelodyNote } from "./melody";

export interface ChordSegment {
  chord: string;
  /** 秒 */
  start: number;
  end: number;
}

export interface ScoreBar {
  /** 从 1 开始 */
  index: number;
  start: number;
  end: number;
  chords: ChordSegment[];
}

export interface ScoreAnalysis {
  duration: number;
  bpm: number;
  /** 一拍秒数 */
  beatSec: number;
  keyRoot: string;
  keyMode: "major" | "minor";
  /** 0–1，仅用于提示“调性判断把握” */
  keyConfidence: number;
  timeSignature: 4;
  chords: ChordSegment[];
  bars: ScoreBar[];
  /** 自动提取的主旋律，仅作参考 */
  melody: MelodyNote[];
}

const NOTE_NAMES_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const NOTE_NAMES_FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

/** 24 个三和弦：0–11 大调，12–23 小调；24 为“无和弦” */
const CHORD_PCS: number[][] = [];
for (let root = 0; root < 12; root += 1) {
  CHORD_PCS.push([root, (root + 4) % 12, (root + 7) % 12]);
}
for (let root = 0; root < 12; root += 1) {
  CHORD_PCS.push([root, (root + 3) % 12, (root + 7) % 12]);
}
const NO_CHORD_STATE = CHORD_PCS.length;
const STATE_COUNT = NO_CHORD_STATE + 1;

/** 无和弦状态的“静默分” */
const NO_CHORD_EMISSION = 0.32;
/** 维特比：保持同一和弦的奖励 / 切换和弦的代价 */
const SELF_BIAS = 0.09;
const CHANGE_PENALTY = 0.22;
/** 调内和弦加分 / 调外和弦减分，抑制同名大小三和弦误判 */
const DIATONIC_BONUS = 0.045;
const NON_DIATONIC_PENALTY = 0.03;

/** Krumhansl–Kessler 调性轮廓 */
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const SCALE_STEPS: Record<"major" | "minor", number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

function scaleMask(rootPc: number, mode: "major" | "minor"): boolean[] {
  const mask = new Array<boolean>(12).fill(false);
  for (const step of SCALE_STEPS[mode]) mask[(rootPc + step) % 12] = true;
  return mask;
}

/** 降号调用降号命名（Ab/Bb/Eb），升号调用升号，谱面更符合习惯 */
function prefersFlats(rootPc: number, mode: "major" | "minor"): boolean {
  if (mode === "major") return [1, 3, 5, 8, 10].includes(rootPc);
  return [0, 2, 3, 5, 7, 8, 10].includes(rootPc);
}

function chordLabel(state: number, flats: boolean): string {
  const names = flats ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP;
  return `${names[state % 12]}${state < 12 ? "" : "m"}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** 原地迭代 FFT（radix-2，长度必须是 2 的幂） */
function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    const half = len >> 1;
    for (let start = 0; start < n; start += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < half; k += 1) {
        const aRe = re[start + k]!;
        const aIm = im[start + k]!;
        const bRe = re[start + k + half]!;
        const bIm = im[start + k + half]!;
        const vRe = bRe * curRe - bIm * curIm;
        const vIm = bRe * curIm + bIm * curRe;
        re[start + k] = aRe + vRe;
        im[start + k] = aIm + vIm;
        re[start + k + half] = aRe - vRe;
        im[start + k + half] = aIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

interface ChromaResult {
  /** frameCount × 12，已按帧做 L2 归一化 */
  matrix: Float32Array;
  frameCount: number;
  frameSec: number;
}

/** 短时傅里叶变换 → 每帧 12 维 chroma */
function computeChroma(samples: Float32Array, sampleRate: number): ChromaResult {
  const frameSize = 2048;
  const hop = 1024;
  const frameCount = Math.max(1, Math.floor((samples.length - frameSize) / hop) + 1);
  const frameSec = hop / sampleRate;

  const window = new Float32Array(frameSize);
  for (let i = 0; i < frameSize; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameSize - 1));
  }

  // 每个频点映射到音高类；-1 表示不在 55–2000Hz 内
  const binPitchClass = new Int8Array(frameSize >> 1);
  for (let k = 1; k < frameSize >> 1; k += 1) {
    const freq = (k * sampleRate) / frameSize;
    if (freq < 55 || freq > 2000) {
      binPitchClass[k] = -1;
      continue;
    }
    const midi = 69 + 12 * Math.log2(freq / 440);
    binPitchClass[k] = (((Math.round(midi) % 12) + 12) % 12) as number;
  }

  const matrix = new Float32Array(frameCount * 12);
  const re = new Float32Array(frameSize);
  const im = new Float32Array(frameSize);

  for (let frame = 0; frame < frameCount; frame += 1) {
    const offset = frame * hop;
    let energy = 0;
    for (let i = 0; i < frameSize; i += 1) {
      const index = offset + i;
      const value = index < samples.length ? samples[index]! : 0;
      energy += value * value;
      re[i] = value * window[i]!;
      im[i] = 0;
    }
    if (Math.sqrt(energy / frameSize) < 1e-4) continue;

    fft(re, im);

    const row = frame * 12;
    let norm = 0;
    for (let k = 1; k < frameSize >> 1; k += 1) {
      const pc = binPitchClass[k]!;
      if (pc < 0) continue;
      const magnitude = Math.sqrt(re[k]! * re[k]! + im[k]! * im[k]!);
      matrix[row + pc] = matrix[row + pc]! + magnitude;
      norm += magnitude * magnitude;
    }
    if (norm > 1e-9) {
      const scale = 1 / Math.sqrt(norm);
      for (let pc = 0; pc < 12; pc += 1) matrix[row + pc] = matrix[row + pc]! * scale;
    }
  }

  return { matrix, frameCount, frameSec };
}

/** 每帧对 25 个状态（12 大三和弦 + 12 小三和弦 + 无和弦）打分 */
function buildEmissions(chroma: ChromaResult, scale: boolean[]): Float32Array {
  const { matrix, frameCount } = chroma;
  const emissions = new Float32Array(frameCount * STATE_COUNT);
  const templateNorm = Math.sqrt(3);

  for (let frame = 0; frame < frameCount; frame += 1) {
    const row = frame * 12;
    const out = frame * STATE_COUNT;
    for (let state = 0; state < NO_CHORD_STATE; state += 1) {
      const pcs = CHORD_PCS[state]!;
      let dot = 0;
      let diatonic = true;
      for (let i = 0; i < pcs.length; i += 1) {
        const pc = pcs[i]!;
        dot += matrix[row + pc]!;
        if (!scale[pc]) diatonic = false;
      }
      emissions[out + state] =
        dot / templateNorm + (diatonic ? DIATONIC_BONUS : -NON_DIATONIC_PENALTY);
    }
    emissions[out + NO_CHORD_STATE] = NO_CHORD_EMISSION;
  }
  return emissions;
}

/** 维特比解码：抑制频繁跳变，把逐帧和弦串成稳定片段 */
function decodeStates(emissions: Float32Array, frameCount: number): Uint8Array {
  let prev = new Float64Array(STATE_COUNT);
  let cur = new Float64Array(STATE_COUNT);
  const back = new Int8Array(frameCount * STATE_COUNT);

  for (let state = 0; state < STATE_COUNT; state += 1) {
    prev[state] = emissions[state]!;
  }

  for (let frame = 1; frame < frameCount; frame += 1) {
    const out = frame * STATE_COUNT;
    for (let state = 0; state < STATE_COUNT; state += 1) {
      let best = prev[state]! + SELF_BIAS;
      let bestPrev = state;
      for (let candidate = 0; candidate < STATE_COUNT; candidate += 1) {
        if (candidate === state) continue;
        const value = prev[candidate]! - CHANGE_PENALTY;
        if (value > best) {
          best = value;
          bestPrev = candidate;
        }
      }
      cur[state] = emissions[out + state]! + best;
      back[out + state] = bestPrev;
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }

  let last = 0;
  for (let state = 1; state < STATE_COUNT; state += 1) {
    if (prev[state]! > prev[last]!) last = state;
  }

  const states = new Uint8Array(frameCount);
  states[frameCount - 1] = last;
  for (let frame = frameCount - 1; frame > 0; frame -= 1) {
    const previous = back[frame * STATE_COUNT + states[frame]!]!;
    states[frame - 1] = previous >= 0 ? previous : 0;
  }
  return states;
}

/** 合并相邻同名和弦，并把过短片段吸收到邻居 */
function mergeSegments(input: ChordSegment[], minDuration: number): ChordSegment[] {
  const merged: ChordSegment[] = [];
  for (const segment of input) {
    if (segment.end <= segment.start + 0.01) continue;
    const last = merged[merged.length - 1];
    if (last && last.chord === segment.chord && segment.start - last.end < 0.06) {
      last.end = segment.end;
    } else {
      merged.push({ ...segment });
    }
  }

  for (let i = 0; i < merged.length; i += 1) {
    const segment = merged[i]!;
    if (segment.end - segment.start >= minDuration) continue;
    if (i > 0) {
      merged[i - 1]!.end = segment.end;
    } else if (merged.length > 1) {
      merged[1]!.start = segment.start;
    } else {
      continue;
    }
    merged.splice(i, 1);
    i -= 1;
  }

  // 吸收后可能出现同名相邻片段，再收一次
  const result: ChordSegment[] = [];
  for (const segment of merged) {
    const last = result[result.length - 1];
    if (last && last.chord === segment.chord) last.end = segment.end;
    else result.push({ ...segment });
  }
  return result;
}

function statesToSegments(states: Uint8Array, frameSec: number, flats: boolean): ChordSegment[] {
  const raw: ChordSegment[] = [];
  let startFrame = 0;

  for (let frame = 1; frame <= states.length; frame += 1) {
    const changed = frame === states.length || states[frame] !== states[startFrame];
    if (!changed) continue;
    const state = states[startFrame]!;
    if (state !== NO_CHORD_STATE) {
      raw.push({
        chord: chordLabel(state, flats),
        start: startFrame * frameSec,
        end: frame * frameSec,
      });
    }
    startFrame = frame;
  }

  return mergeSegments(raw, 0.4);
}

/** 把和弦边界吸附到最近的拍点，谱面更整齐 */
function snapToBeat(
  segments: ChordSegment[],
  beatSec: number,
  phase: number,
): ChordSegment[] {
  if (beatSec <= 0.2 || beatSec >= 1.2) return segments;

  const snap = (time: number): number => {
    const nearest = phase + Math.round((time - phase) / beatSec) * beatSec;
    return Math.abs(nearest - time) <= 0.18 ? nearest : time;
  };

  const snapped = segments.map((segment) => ({
    chord: segment.chord,
    start: clamp(snap(segment.start), 0, Number.POSITIVE_INFINITY),
    end: clamp(snap(segment.end), 0, Number.POSITIVE_INFINITY),
  }));

  return mergeSegments(snapped, 0.4);
}

interface TempoResult {
  bpm: number;
  beatSec: number;
  phase: number;
}

/** 用 RMS 起音包络 + 自相关估计 BPM 与第一拍相位 */
function detectTempo(samples: Float32Array, sampleRate: number, duration: number): TempoResult {
  if (duration < 4) return { bpm: 120, beatSec: 0.5, phase: 0 };

  const hop = 256;
  const window = 512;
  const hopSec = hop / sampleRate;
  const frameCount = Math.max(1, Math.floor((samples.length - window) / hop) + 1);

  const envelope = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const offset = frame * hop;
    let energy = 0;
    for (let i = 0; i < window; i += 2) {
      const index = offset + i;
      const value = index < samples.length ? samples[index]! : 0;
      energy += value * value;
    }
    envelope[frame] = Math.log1p(Math.sqrt(energy / (window / 2)) * 60);
  }

  const onset = new Float32Array(frameCount);
  for (let frame = 1; frame < frameCount; frame += 1) {
    onset[frame] = Math.max(0, envelope[frame]! - envelope[frame - 1]!);
  }
  // 三点平滑，降低单帧噪声
  const smoothed = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const a = onset[Math.max(0, frame - 1)]!;
    const b = onset[frame]!;
    const c = onset[Math.min(frameCount - 1, frame + 1)]!;
    smoothed[frame] = (a + b * 2 + c) / 4;
  }

  const minLag = Math.max(2, Math.floor(60 / (200 * hopSec)));
  const maxLag = Math.min(Math.floor(frameCount / 2), Math.ceil(60 / (50 * hopSec)));
  if (maxLag <= minLag + 1) return { bpm: 120, beatSec: 0.5, phase: 0 };

  const correlation = new Float64Array(maxLag * 2 + 2);
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let frame = lag; frame < frameCount; frame += 1) {
      sum += smoothed[frame]! * smoothed[frame - lag]!;
    }
    correlation[lag] = sum / (frameCount - lag);
  }

  let bestLag = minLag;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let value = correlation[lag]!;
    if (lag * 2 <= maxLag) value += 0.5 * correlation[lag * 2]!;
    const bpm = 60 / (lag * hopSec);
    // 偏好 70–150 BPM 的常见歌曲速度
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 112) / 0.5, 2));
    const score = value * prior;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // 抛物线插值细化周期
  const y0 = correlation[bestLag - 1] ?? 0;
  const y1 = correlation[bestLag]!;
  const y2 = correlation[bestLag + 1] ?? 0;
  const denom = y0 - 2 * y1 + y2;
  const delta = Math.abs(denom) > 1e-9 ? clamp((0.5 * (y0 - y2)) / denom, -0.5, 0.5) : 0;
  const period = bestLag + delta;

  let bpm = 60 / (period * hopSec);
  if (bpm < 70) bpm *= 2;
  else if (bpm > 180) bpm /= 2;
  bpm = Math.round(clamp(bpm, 40, 220));

  const beatSec = 60 / bpm;
  const periodFrames = beatSec / hopSec;

  // 搜索第一拍相位：让拍点尽量落在起音上
  let bestPhaseFrame = 0;
  let bestPhaseScore = Number.NEGATIVE_INFINITY;
  const phaseRange = Math.max(1, Math.ceil(periodFrames));
  for (let offset = 0; offset < phaseRange; offset += 1) {
    let sum = 0;
    for (let beat = 0; ; beat += 1) {
      const index = Math.round(offset + beat * periodFrames);
      if (index >= frameCount) break;
      sum += smoothed[index]!;
    }
    if (sum > bestPhaseScore) {
      bestPhaseScore = sum;
      bestPhaseFrame = offset;
    }
  }

  return { bpm, beatSec, phase: bestPhaseFrame * hopSec };
}

function detectKeySeed(
  matrix: Float32Array,
  frameCount: number,
): { rootPc: number; keyMode: "major" | "minor" } {
  const chroma = new Float64Array(12);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const row = frame * 12;
    for (let pc = 0; pc < 12; pc += 1) chroma[pc] = chroma[pc]! + matrix[row + pc]!;
  }

  let best = { score: Number.NEGATIVE_INFINITY, root: 0, mode: "major" as "major" | "minor" };

  for (const mode of ["major", "minor"] as const) {
    const profile = mode === "major" ? MAJOR_PROFILE : MINOR_PROFILE;
    for (let root = 0; root < 12; root += 1) {
      let score = 0;
      for (let i = 0; i < 12; i += 1) score += chroma[(i + root) % 12]! * profile[i]!;
      if (score > best.score) best = { score, root, mode };
    }
  }

  // 关系大小调共用音阶，这里只取调号对，具体大小调交给和弦时长判断
  return { rootPc: best.root, keyMode: best.mode };
}

/**
 * 用和弦时长决定“关系大小调”里到底是大调还是小调。
 * 频谱轮廓对关系大小调几乎无法区分，但主和弦的累计时长通常有明显倾向。
 */
function detectKeyFromChords(durations: Float64Array): {
  rootPc: number;
  keyMode: "major" | "minor";
  confidence: number;
} {
  let best = {
    score: Number.NEGATIVE_INFINITY,
    rootPc: 0,
    keyMode: "major" as "major" | "minor",
  };
  let second = Number.NEGATIVE_INFINITY;

  for (const keyMode of ["major", "minor"] as const) {
    for (let root = 0; root < 12; root += 1) {
      const mask = scaleMask(root, keyMode);
      let coverage = 0;
      for (let state = 0; state < NO_CHORD_STATE; state += 1) {
        const pcs = CHORD_PCS[state]!;
        if (pcs.every((pc) => mask[pc])) coverage += durations[state]!;
      }
      const tonicState = keyMode === "major" ? root : 12 + root;
      const score = coverage + durations[tonicState]! * 0.3;
      if (score > best.score) {
        second = best.score;
        best = { score, rootPc: root, keyMode };
      } else if (score > second) {
        second = score;
      }
    }
  }

  const confidence =
    best.score > 1e-6 ? clamp((best.score - second) / best.score, 0, 1) : 0;

  return {
    rootPc: best.rootPc,
    keyMode: best.keyMode,
    confidence: Math.round(confidence * 100) / 100,
  };
}

/** 按“过短片段并入前一个和弦”的口径统计各和弦累计时长 */
function chordStateDurations(states: Uint8Array, frameSec: number): Float64Array {
  const durations = new Float64Array(STATE_COUNT);
  let runStart = 0;
  let previous = -1;

  for (let frame = 1; frame <= states.length; frame += 1) {
    if (frame < states.length && states[frame] === states[runStart]) continue;
    const state = states[runStart]!;
    const duration = (frame - runStart) * frameSec;
    if (duration < 0.4 && previous >= 0) {
      durations[previous] = durations[previous]! + duration;
    } else {
      durations[state] = durations[state]! + duration;
      if (state !== NO_CHORD_STATE) previous = state;
    }
    runStart = frame;
  }
  return durations;
}

function buildBars(
  chords: ChordSegment[],
  duration: number,
  beatSec: number,
  phase: number,
): ScoreBar[] {
  const barSec = beatSec * 4;
  if (!(barSec > 0.1)) return [];

  const offset = ((phase % barSec) + barSec) % barSec;
  const boundaries: number[] = [];
  if (offset > 0.08) boundaries.push(0);
  for (let time = offset; time < duration - 0.05; time += barSec) {
    const last = boundaries[boundaries.length - 1];
    if (last === undefined || time - last > 0.05) boundaries.push(time);
  }
  boundaries.push(duration);

  const bars: ScoreBar[] = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i]!;
    const end = boundaries[i + 1]!;
    if (end - start <= 0.02) continue;
    const list: ChordSegment[] = [];
    for (const chord of chords) {
      if (chord.end <= start + 0.001 || chord.start >= end - 0.001) continue;
      list.push({
        chord: chord.chord,
        start: Math.max(chord.start, start),
        end: Math.min(chord.end, end),
      });
    }
    bars.push({ index: bars.length + 1, start, end, chords: list });
  }
  return bars;
}

/**
 * 主入口：分析整首歌的单声道 PCM。
 *
 * @param samples  归一化到 [-1, 1] 的采样
 * @param sampleRate 采样率（推荐 11025）
 */
export function analyzePcm(samples: Float32Array, sampleRate: number): ScoreAnalysis {
  const duration = samples.length / sampleRate;
  const chroma = computeChroma(samples, sampleRate);
  // 先用频谱轮廓定调号，再用调内和弦先验压制同名大小三和弦的误判
  const seed = detectKeySeed(chroma.matrix, chroma.frameCount);
  const emissions = buildEmissions(chroma, scaleMask(seed.rootPc, seed.keyMode));
  const states = decodeStates(emissions, chroma.frameCount);
  const tempo = detectTempo(samples, sampleRate, duration);

  // 关系大小调共用音阶，用主和弦累计时长决定最终标注哪一个
  const key = detectKeyFromChords(chordStateDurations(states, chroma.frameSec));
  const flats = prefersFlats(key.rootPc, key.keyMode);

  let chords = statesToSegments(states, chroma.frameSec, flats);
  chords = snapToBeat(chords, tempo.beatSec, tempo.phase);
  chords = chords.filter((segment) => segment.start < duration);
  if (chords.length) {
    const last = chords[chords.length - 1]!;
    if (last.end > duration) last.end = duration;
  }

  const bars = buildBars(chords, duration, tempo.beatSec, tempo.phase);

  let melody: MelodyNote[] = [];
  try {
    melody = extractMelody(samples, sampleRate, {
      beatSec: tempo.beatSec,
      phase: tempo.phase,
      keyRootPc: key.rootPc,
      keyMode: key.keyMode,
    });
  } catch {
    /* 旋律提取失败不影响和弦谱 */
  }

  return {
    duration: Math.round(duration * 100) / 100,
    bpm: tempo.bpm,
    beatSec: Math.round(tempo.beatSec * 1000) / 1000,
    keyRoot: (flats ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP)[key.rootPc]!,
    keyMode: key.keyMode,
    keyConfidence: key.confidence,
    timeSignature: 4,
    chords,
    bars,
    melody,
  };
}
