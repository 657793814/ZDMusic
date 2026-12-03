/**
 * 人声旋律提取：单声道 PCM → 音符序列。
 *
 * 纯数学实现（不引入 ML/ONNX 依赖）：
 * 1. STFT（2048 点 / hop 256）算幅度谱；
 * 2. 对 C3–C6（MIDI 48–84）做谐波求和显著性，并减去低八度 / 低五度的能量，
 *    压制“把泛音当基频”的八度错误；
 * 3. 维特比解码 + 中值滤波平滑音高轨迹；
 * 4. 按 16 分音符网格切分、量化成音符。
 *
 * 自动提取的旋律只作参考，混音复杂时可能把伴奏/和声听成主旋律。
 */

export interface MelodyNote {
  /** 秒 */
  start: number;
  end: number;
  /** MIDI 音高，60 = C4 */
  midi: number;
  /** 0–1，音高显著性与相邻候选的差距 */
  confidence: number;
}

export interface MelodyOptions {
  /** 一拍秒数 */
  beatSec: number;
  /** 小节网格起点（秒），让音符贴近拍点 */
  phase?: number;
  /** 调性根音 pitch class（0 = C），用于给调内音加分 */
  keyRootPc?: number;
  keyMode?: "major" | "minor";
}

const FRAME_SIZE = 2048;
const HOP = 256;
const MIN_MIDI = 48;
const MAX_MIDI = 84;
const NOTE_COUNT = MAX_MIDI - MIN_MIDI + 1;
/** 低八度、低五度的谐波和（用于泛音惩罚）需要向下看 19 个半音 */
const LOWEST_MIDI = MIN_MIDI - 19;
const REST_STATE = NOTE_COUNT;
const STATE_COUNT = NOTE_COUNT + 1;

/** 各次谐波权重：基频最重要，越高越弱 */
const HARMONIC_WEIGHTS = [1, 0.62, 0.42, 0.3, 0.22, 0.16];
/** 泛音惩罚系数：同一条旋律常被误判高八度 / 高五度 */
const SUB_OCTAVE_PENALTY = 0.62;
const SUB_FIFTH_PENALTY = 0.3;

const SELF_BONUS = 0.07;
const CHANGE_PENALTY = 0.045;
/** 音程跳越大越不可能；八度跳变额外压制，避免同一旋律上下八度抖动 */
const INTERVAL_PENALTY = 0.26;
/** 无音高帧（静音/噪声）的得分 */
const REST_EMISSION = 0.22;
/** 调内音加分 */
const SCALE_BONUS = 0.035;
/** 高音区偏好：流行歌主旋律通常比伴奏高，按半音线性加权 */
const HIGH_VOICE_WEIGHT = 0.004;
/** 短于这个时长的音符一律丢弃 */
const MIN_NOTE_SEC = 0.085;

const SCALE_STEPS: Record<"major" | "minor", number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/** MIDI → 音名（如 60 → C4） */
export function midiToName(midi: number): string {
  const rounded = Math.round(midi);
  const pc = ((rounded % 12) + 12) % 12;
  const octave = Math.floor(rounded / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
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

/** 每个 MIDI 音对应的谐波频点索引（超过 Nyquist 的谐波直接忽略） */
function buildHarmonicBins(sampleRate: number): Int32Array[] {
  const binWidth = sampleRate / FRAME_SIZE;
  const nyquistBin = FRAME_SIZE >> 1;
  const result: Int32Array[] = [];

  for (let midi = LOWEST_MIDI; midi <= MAX_MIDI; midi += 1) {
    const f0 = 440 * Math.pow(2, (midi - 69) / 12);
    const bins: number[] = [];
    for (let h = 1; h <= HARMONIC_WEIGHTS.length; h += 1) {
      const bin = Math.round((f0 * h) / binWidth);
      if (bin < 1 || bin >= nyquistBin - 1) break;
      bins.push(bin);
    }
    result.push(Int32Array.from(bins));
  }
  return result;
}

interface MelodyTrack {
  /** frameCount × NOTE_COUNT，每帧的音高显著性（已归一化） */
  salience: Float32Array;
  frameCount: number;
  /** 每帧 RMS，用于静音判定 */
  energy: Float32Array;
}

function computeSalience(samples: Float32Array, sampleRate: number): MelodyTrack {
  const frameCount = Math.max(1, Math.floor((samples.length - FRAME_SIZE) / HOP) + 1);
  const harmonicBins = buildHarmonicBins(sampleRate);
  const rawCount = MAX_MIDI - LOWEST_MIDI + 1;

  const window = new Float32Array(FRAME_SIZE);
  for (let i = 0; i < FRAME_SIZE; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME_SIZE - 1));
  }

  const re = new Float32Array(FRAME_SIZE);
  const im = new Float32Array(FRAME_SIZE);
  const magnitude = new Float32Array(FRAME_SIZE >> 1);
  const smooth = new Float32Array(FRAME_SIZE >> 1);
  const raw = new Float32Array(rawCount);

  const salience = new Float32Array(frameCount * NOTE_COUNT);
  const energy = new Float32Array(frameCount);

  for (let frame = 0; frame < frameCount; frame += 1) {
    const offset = frame * HOP;
    let sumSquares = 0;
    for (let i = 0; i < FRAME_SIZE; i += 1) {
      const index = offset + i;
      const value = index < samples.length ? samples[index]! : 0;
      sumSquares += value * value;
      re[i] = value * window[i]!;
      im[i] = 0;
    }
    energy[frame] = Math.sqrt(sumSquares / FRAME_SIZE);

    if (energy[frame]! < 2e-4) continue;

    fft(re, im);
    // 先算幅度谱 + 高频倾斜
    for (let bin = 1; bin < FRAME_SIZE >> 1; bin += 1) {
      const freq = (bin * sampleRate) / FRAME_SIZE;
      const tilt = Math.sqrt(freq / 440);
      magnitude[bin] = Math.sqrt(re[bin]! * re[bin]! + im[bin]! * im[bin]!) * tilt;
    }
    // 谱白化：除以局部均值（约 1/3 倍频程），压掉伴奏的宽频包络，突出谐波峰
    const half = 24;
    let running = 0;
    for (let bin = 1; bin < (FRAME_SIZE >> 1); bin += 1) {
      running += magnitude[bin]!;
      const left = bin - half - 1;
      if (left >= 1) running -= magnitude[left]!;
      smooth[bin] = running / Math.min(bin, half * 2 + 1);
    }
    for (let bin = 1; bin < (FRAME_SIZE >> 1) - 1; bin += 1) {
      magnitude[bin] = magnitude[bin]! / (smooth[bin]! + 1e-6);
    }

    // 谐波求和
    for (let i = 0; i < rawCount; i += 1) {
      const bins = harmonicBins[i]!;
      let sum = 0;
      const limit = Math.min(bins.length, HARMONIC_WEIGHTS.length);
      for (let h = 0; h < limit; h += 1) {
        sum += HARMONIC_WEIGHTS[h]! * magnitude[bins[h]!]!;
      }
      raw[i] = sum;
    }

    const row = frame * NOTE_COUNT;
    let max = 0;
    for (let midi = MIN_MIDI; midi <= MAX_MIDI; midi += 1) {
      const index = midi - LOWEST_MIDI;
      const octaveBelow = index - 12 >= 0 ? raw[index - 12]! : 0;
      const fifthBelow = index - 19 >= 0 ? raw[index - 19]! : 0;
      const value =
        raw[index]! - SUB_OCTAVE_PENALTY * octaveBelow - SUB_FIFTH_PENALTY * fifthBelow;
      // 只保留局部极大值，避免同一个音的邻轨重复占位
      const prev = midi - 1 >= MIN_MIDI ? raw[index - 1]! : 0;
      const next = midi + 1 <= MAX_MIDI ? raw[index + 1]! : 0;
      const localMax = raw[index]! >= prev && raw[index]! >= next;
      const score = localMax ? Math.max(0, value) : 0;
      salience[row + (midi - MIN_MIDI)] = score;
      if (score > max) max = score;
    }
    if (max > 1e-9) {
      const scale = 1 / max;
      for (let i = 0; i < NOTE_COUNT; i += 1) {
        salience[row + i] = salience[row + i]! * scale;
      }
    }
  }

  return { salience, frameCount, energy };
}

function scaleMask(rootPc: number, mode: "major" | "minor"): boolean[] {
  const mask = new Array<boolean>(12).fill(false);
  for (const step of SCALE_STEPS[mode]) mask[(rootPc + step) % 12] = true;
  return mask;
}

/** 维特比解码：音高轨迹尽量连续，静音帧落到 rest 状态 */
function decodePitch(
  track: MelodyTrack,
  scale: boolean[] | null,
): { states: Int8Array; confidence: Float32Array } {
  const { salience, frameCount, energy } = track;
  const silenceThreshold = 0.005;

  let prev = new Float64Array(STATE_COUNT);
  let cur = new Float64Array(STATE_COUNT);
  const back = new Int8Array(frameCount * STATE_COUNT);

  const emission = (frame: number, state: number): number => {
    if (state === REST_STATE) {
      return energy[frame]! < silenceThreshold ? 1 : REST_EMISSION;
    }
    const midi = MIN_MIDI + state;
    let value = salience[frame * NOTE_COUNT + state]!;
    value += HIGH_VOICE_WEIGHT * (midi - MIN_MIDI);
    if (scale && scale[((midi % 12) + 12) % 12]) value += SCALE_BONUS;
    return value;
  };

  for (let state = 0; state < STATE_COUNT; state += 1) {
    prev[state] = emission(0, state);
  }

  for (let frame = 1; frame < frameCount; frame += 1) {
    // 每个目标状态只考虑“保持、rest、音高接近的若干候选”即可近似最优
    for (let state = 0; state < STATE_COUNT; state += 1) {
      let best = prev[state]! + SELF_BONUS;
      let bestPrev = state;
      const restValue = prev[REST_STATE]! - CHANGE_PENALTY;
      if (state !== REST_STATE && restValue > best) {
        best = restValue;
        bestPrev = REST_STATE;
      }
      for (let candidate = 0; candidate < STATE_COUNT; candidate += 1) {
        if (candidate === state || candidate === REST_STATE) continue;
        const interval = state === REST_STATE ? 6 : Math.abs(candidate - state);
        if (interval > 12) continue;
        const value =
          prev[candidate]! -
          CHANGE_PENALTY -
          (INTERVAL_PENALTY * interval * interval) / 144;
        if (value > best) {
          best = value;
          bestPrev = candidate;
        }
      }
      if (state === REST_STATE) {
        const value = prev[REST_STATE]! + SELF_BONUS;
        if (value > best) {
          best = value;
          bestPrev = REST_STATE;
        }
      }
      cur[state] = emission(frame, state) + best;
      back[frame * STATE_COUNT + state] = bestPrev;
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }

  let last = 0;
  for (let state = 1; state < STATE_COUNT; state += 1) {
    if (prev[state]! > prev[last]!) last = state;
  }

  const states = new Int8Array(frameCount);
  states[frameCount - 1] = last;
  for (let frame = frameCount - 1; frame > 0; frame -= 1) {
    const previous = back[frame * STATE_COUNT + states[frame]!]!;
    states[frame - 1] = previous >= 0 ? previous : 0;
  }

  // 置信度：本帧所选音高与次优候选的差距
  const confidence = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const chosen = states[frame]!;
    if (chosen === REST_STATE) continue;
    const chosenValue = salience[frame * NOTE_COUNT + chosen]!;
    let second = 0;
    for (let state = 0; state < NOTE_COUNT; state += 1) {
      if (state === chosen) continue;
      const value = salience[frame * NOTE_COUNT + state]!;
      if (value > second) second = value;
    }
    confidence[frame] =
      chosenValue > 1e-6 ? clamp((chosenValue - second) / chosenValue, 0, 1) : 0;
  }

  return { states, confidence };
}

/** 5 帧中值滤波，去掉单帧跳变 */
function medianFilter(states: Int8Array): Int8Array {
  if (states.length < 5) return states;
  const result = new Int8Array(states.length);
  const buffer = new Int8Array(5);
  for (let i = 0; i < states.length; i += 1) {
    for (let k = -2; k <= 2; k += 1) {
      const index = clamp(i + k, 0, states.length - 1);
      buffer[k + 2] = states[index]!;
    }
    const sorted = Array.from(buffer).sort((a, b) => a - b);
    result[i] = sorted[2]!;
  }
  return result;
}

interface RawNote {
  start: number;
  end: number;
  midi: number;
  confidence: number;
}

function statesToNotes(
  states: Int8Array,
  confidence: Float32Array,
  frameSec: number,
): RawNote[] {
  const notes: RawNote[] = [];
  let runStart = 0;

  for (let frame = 1; frame <= states.length; frame += 1) {
    const changed = frame === states.length || states[frame] !== states[runStart];
    if (!changed) continue;
    const state = states[runStart]!;
    if (state !== REST_STATE) {
      const start = runStart * frameSec;
      const end = frame * frameSec;
      if (end - start >= MIN_NOTE_SEC) {
        let sum = 0;
        for (let i = runStart; i < frame; i += 1) sum += confidence[i]!;
        notes.push({
          start,
          end,
          midi: MIN_MIDI + state,
          confidence: sum / (frame - runStart),
        });
      }
    }
    runStart = frame;
  }
  return notes;
}

/** 把音符边界吸附到 16 分音符网格，并合并相邻同音 */
function quantizeNotes(notes: RawNote[], beatSec: number, origin: number): MelodyNote[] {
  const grid = Math.max(0.05, beatSec / 4);
  const snapped: MelodyNote[] = [];

  for (const note of notes) {
    let start = origin + Math.round((note.start - origin) / grid) * grid;
    let end = origin + Math.round((note.end - origin) / grid) * grid;
    start = Math.max(0, start);
    if (end <= start) end = start + grid;
    if (end - start < grid * 0.9) end = start + grid;

    const last = snapped[snapped.length - 1];
    if (last && last.midi === note.midi && start - last.end <= grid * 0.5) {
      last.end = Math.max(last.end, end);
      last.confidence = Math.max(last.confidence, Math.round(note.confidence * 100) / 100);
      continue;
    }
    snapped.push({
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      midi: note.midi,
      confidence: Math.round(note.confidence * 100) / 100,
    });
  }

  // 量化后可能重叠，后一个音符从前一个结束处开始
  for (let i = 1; i < snapped.length; i += 1) {
    const previous = snapped[i - 1]!;
    const current = snapped[i]!;
    if (current.start < previous.end - 0.001) current.start = previous.end;
    if (current.end <= current.start) current.end = current.start + grid;
  }
  return snapped;
}

/** 前后音都在同一八度时，把突兀的八度跳变拉回中间声部 */
function stabilizeOctaves(notes: MelodyNote[]): MelodyNote[] {
  const result = notes.map((note) => ({ ...note }));
  for (let i = 1; i < result.length - 1; i += 1) {
    const previous = result[i - 1]!;
    const current = result[i]!;
    const next = result[i + 1]!;
    if (Math.abs(previous.midi - next.midi) > 5) continue;
    if (current.start - previous.end > 1.2 || next.start - current.end > 1.2) continue;
    const up = current.midi - previous.midi;
    if (Math.abs(up) !== 12 || current.midi - next.midi !== up) continue;
    current.midi = Math.round((previous.midi + next.midi) / 2);
    current.confidence = Math.round(current.confidence * 80) / 100;
  }
  return result;
}

/**
 * 主入口：从单声道 PCM 提取主旋律。
 *
 * @param samples    归一化到 [-1, 1] 的采样
 * @param sampleRate 采样率（与服务端一致，推荐 11025）
 */
export function extractMelody(
  samples: Float32Array,
  sampleRate: number,
  options: MelodyOptions,
): MelodyNote[] {
  if (samples.length < FRAME_SIZE) return [];

  const track = computeSalience(samples, sampleRate);
  const frameSec = HOP / sampleRate;
  const scale =
    options.keyRootPc === undefined || !options.keyMode
      ? null
      : scaleMask(options.keyRootPc, options.keyMode);

  const decoded = decodePitch(track, scale);
  const smoothed = medianFilter(decoded.states);
  const notes = statesToNotes(smoothed, decoded.confidence, frameSec);

  return stabilizeOctaves(quantizeNotes(notes, options.beatSec, options.phase ?? 0));
}
