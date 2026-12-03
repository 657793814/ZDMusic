import { NextRequest } from "next/server";
import { execFileSync, spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { resolveMusicPath } from "@/app/lib/tracks";
import {
  alignLyricsToWords,
  linesToLRC,
  parseWhisperWords,
  wordsToLyrics,
  type WhisperJson,
} from "@/app/lib/lyrics-align";
import { parseLRC } from "@/app/lib/lyrics-match";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const FFMPEG = process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg";

function whisperBin(): string {
  return (
    process.env.ZD_WHISPER_BIN ||
    join(homedir(), ".zdmusic", "bin", "whisper", "whisper-cli")
  );
}

function whisperModel(): string {
  return process.env.ZD_WHISPER_MODEL || join(homedir(), ".zdmusic", "models", "ggml-base.bin");
}

function probeDuration(filePath: string): number {
  for (const bin of ["ffprobe", "/opt/homebrew/bin/ffprobe"]) {
    try {
      const out = execFileSync(
        bin,
        ["-v", "quiet", "-print_format", "json", "-show_format", filePath],
        { timeout: 5000, encoding: "utf-8" },
      );
      const value = Number(JSON.parse(out).format?.duration ?? 0);
      if (Number.isFinite(value) && value > 0) return value;
    } catch {
      /* 换下一个可执行文件 */
    }
  }
  return 0;
}

export async function POST(req: NextRequest) {
  let body: { trackId?: string; lrc?: string; mode?: "align" | "transcribe" };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const trackId = body.trackId?.trim();
  if (!trackId) return Response.json({ error: "缺少 trackId" }, { status: 400 });

  const bin = whisperBin();
  const model = whisperModel();
  if (!existsSync(bin)) {
    return Response.json(
      { error: `未找到 whisper 可执行文件：${bin}` },
      { status: 503 },
    );
  }
  if (!existsSync(model)) {
    return Response.json(
      { error: `未找到 whisper 模型：${model}（请下载 ggml-base.bin）` },
      { status: 503 },
    );
  }

  const audioPath = resolveMusicPath(trackId);
  if (!audioPath || !existsSync(audioPath)) {
    return Response.json({ error: "曲目文件不存在" }, { status: 404 });
  }

  const duration = probeDuration(audioPath);
  if (duration > 900) {
    return Response.json(
      { error: "音频超过 15 分钟，强制对齐成本过高，已跳过" },
      { status: 400 },
    );
  }

  const officialLines = body.mode === "transcribe" ? [] : parseLRC(body.lrc ?? "");
  const officialText = officialLines
    .map((line) => line.text)
    .join(" ")
    .slice(0, 4000);

  const started = Date.now();
  const tempDir = mkdtempSync(join(tmpdir(), "zdmusic-align-"));
  const wavPath = join(tempDir, "audio.wav");

  try {
    // whisper.cpp 只吃 16kHz 单声道 WAV
    const ffmpegBin = existsSync(FFMPEG) ? FFMPEG : "ffmpeg";
    const decode = spawnSync(
      ffmpegBin,
      ["-v", "quiet", "-y", "-i", audioPath, "-ar", "16000", "-ac", "1", "-f", "wav", wavPath],
      { timeout: 60_000, encoding: "utf-8" },
    );
    if (decode.status !== 0 || !existsSync(wavPath)) {
      return Response.json(
        { error: `音频解码失败：${(decode.stderr || "").slice(0, 200)}` },
        { status: 500 },
      );
    }

    const args = [
      "-m", model,
      "-f", wavPath,
      "-l", "zh",
      "-t", "8",
      // -ojf + -dtw base 才会输出 token 级毫秒 offsets；普通 -oj 只有整段时间戳
      "-ojf",
      "-dtw", "base",
      "-of", join(tempDir, "audio"),
    ];
    // 官方歌词作为初始提示：让模型倾向输出已知文本，时间戳更稳
    if (officialText) args.push("--prompt", officialText);

    const binDir = join(homedir(), ".zdmusic", "bin", "whisper");
    const transcribe = spawnSync(bin, args, {
      timeout: 240_000,
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        DYLD_LIBRARY_PATH: `${binDir}:${process.env.DYLD_LIBRARY_PATH ?? ""}`,
      },
    });
    if (transcribe.status !== 0) {
      return Response.json(
        { error: `语音识别失败：${(transcribe.stderr || transcribe.stdout || "").slice(-300)}` },
        { status: 500 },
      );
    }

    const jsonPath = join(tempDir, "audio.json");
    if (!existsSync(jsonPath)) {
      return Response.json({ error: "语音识别没有产出结果文件" }, { status: 500 });
    }

    const json = JSON.parse(readFileSync(jsonPath, "utf-8")) as WhisperJson;
    const words = parseWhisperWords(json);
    if (!words.length) {
      return Response.json({ error: "没有识别到带时间戳的文字，可能是纯伴奏或识别失败" }, { status: 422 });
    }

    const result = officialLines.length
      ? alignLyricsToWords(officialLines, words)
      : { lines: wordsToLyrics(words), stats: null };

    if (!result.lines.length) {
      return Response.json({ error: "对齐后没有可用歌词行" }, { status: 422 });
    }

    const lrc = `[zd:trusted]\n${linesToLRC(result.lines)}\n`;
    const target = trackId.replace(/\.[^.]+$/, "") + ".lrc";
    const resolvedTarget = resolveMusicPath(target);
    if (resolvedTarget) writeFileSync(resolvedTarget, lrc, "utf-8");

    return Response.json({
      ok: true,
      lrc,
      synced: result.lines.length,
      stats: result.stats,
      elapsedMs: Date.now() - started,
      source: officialLines.length ? "aligned" : "transcribed",
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  } finally {
    // 临时解码产物必须清理，不留在用户机器上
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
