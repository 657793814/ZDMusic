import { NextRequest } from "next/server";
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { mkdir, readFile, stat, writeFile } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { resolveMusicPath } from "@/app/lib/tracks";
import { analyzePcm, type ScoreAnalysis } from "@/app/lib/score-analysis";

export const dynamic = "force-dynamic";

/** 乐谱分析统一用 11.025kHz 单声道，兼顾精度与耗时 */
const SAMPLE_RATE = 11025;
/** 超过 15 分钟不再生成（B 站合集 / 长播客），避免请求长时间阻塞 */
const MAX_SECONDS = 15 * 60;
const SCORE_VERSION = 2;
const SCORE_DIR = path.join(homedir(), ".zdmusic", "scores");

const FFMPEG_CANDIDATES = [process.env.FFMPEG, "/opt/homebrew/bin/ffmpeg", "ffmpeg"].filter(
  (item): item is string => Boolean(item),
);
const FFPROBE_CANDIDATES = [process.env.FFPROBE, "/opt/homebrew/bin/ffprobe", "ffprobe"].filter(
  (item): item is string => Boolean(item),
);

class MissingFfmpegError extends Error {}

interface CachedScore {
  version: number;
  trackId: string;
  trackMtimeMs: number;
  generatedAt: number;
  analysis: ScoreAnalysis;
}

function probeDuration(filePath: string): number {
  for (const bin of FFPROBE_CANDIDATES) {
    try {
      const out = execFileSync(
        bin,
        ["-v", "quiet", "-print_format", "json", "-show_format", filePath],
        { timeout: 8000, encoding: "utf-8", maxBuffer: 1024 * 1024 },
      );
      const value = Number((JSON.parse(out) as { format?: { duration?: string } }).format?.duration ?? 0);
      if (Number.isFinite(value) && value > 0) return value;
    } catch {
      /* 换下一个可执行文件 */
    }
  }
  return 0;
}

/** 解码为单声道 f32le PCM；找不到 ffmpeg 时抛 MissingFfmpegError */
function decodePcm(filePath: string): Float32Array {
  let foundBinary = false;
  for (const bin of FFMPEG_CANDIDATES) {
    try {
      const buffer = execFileSync(
        bin,
        [
          "-v",
          "error",
          "-i",
          filePath,
          "-vn",
          "-f",
          "f32le",
          "-ac",
          "1",
          "-ar",
          String(SAMPLE_RATE),
          "pipe:1",
        ],
        { timeout: 120_000, maxBuffer: 192 * 1024 * 1024 },
      );
      foundBinary = true;
      if (!buffer.length) continue;
      const aligned = buffer.byteOffset % 4 === 0 ? buffer : Buffer.from(buffer);
      const length = Math.floor(aligned.byteLength / 4);
      return new Float32Array(aligned.buffer, aligned.byteOffset, length);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      throw err;
    }
  }
  if (!foundBinary) throw new MissingFfmpegError();
  return new Float32Array(0);
}

function cacheFile(trackId: string): string {
  // 曲名常常很长，URL 编码后可能超过文件名 255 字节上限，用哈希做键
  const key = createHash("sha1").update(trackId).digest("hex");
  return path.join(SCORE_DIR, `${key}.json`);
}

async function readCache(trackId: string, mtimeMs: number): Promise<CachedScore | null> {
  try {
    const raw = await readFile(cacheFile(trackId), "utf-8");
    const parsed = JSON.parse(raw) as CachedScore;
    if (parsed.version !== SCORE_VERSION) return null;
    if (parsed.trackMtimeMs !== mtimeMs) return null;
    if (!parsed.analysis || !Array.isArray(parsed.analysis.bars)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeCache(entry: CachedScore): Promise<void> {
  try {
    await mkdir(SCORE_DIR, { recursive: true });
    await writeFile(cacheFile(entry.trackId), JSON.stringify(entry), "utf-8");
  } catch {
    /* 缓存失败不影响本次返回 */
  }
}

/**
 * GET /api/score?track=<subDir/filename.mp3>&force=1
 *
 * 返回整首歌的调性、BPM、和弦时间轴与小节网格。
 * 结果缓存在 ~/.zdmusic/scores/，文件 mtime 变化后自动失效。
 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const trackId = params.get("track")?.trim() ?? "";
  const force = params.get("force") === "1";

  if (!trackId) {
    return Response.json({ error: "缺少 track 参数" }, { status: 400 });
  }

  const fullPath = resolveMusicPath(trackId);
  if (!fullPath) {
    return Response.json({ error: "曲目路径无效" }, { status: 400 });
  }

  let fileStat;
  try {
    fileStat = await stat(fullPath);
  } catch {
    return Response.json({ error: "音频文件不存在" }, { status: 404 });
  }

  if (!force) {
    const cached = await readCache(trackId, fileStat.mtimeMs);
    if (cached) {
      return Response.json({
        ...cached.analysis,
        trackId,
        cached: true,
        generatedAt: cached.generatedAt,
      });
    }
  }

  const probed = probeDuration(fullPath);
  if (probed > MAX_SECONDS) {
    return Response.json(
      { error: `音频时长 ${Math.round(probed / 60)} 分钟，超过 15 分钟暂不支持生成乐谱` },
      { status: 413 },
    );
  }

  let samples: Float32Array;
  try {
    samples = decodePcm(fullPath);
  } catch (err) {
    if (err instanceof MissingFfmpegError) {
      return Response.json(
        { error: "系统缺少 ffmpeg，请先安装：brew install ffmpeg" },
        { status: 503 },
      );
    }
    return Response.json(
      { error: `音频解码失败：${(err as Error).message}` },
      { status: 500 },
    );
  }

  if (!samples.length) {
    return Response.json({ error: "音频解码结果为空" }, { status: 422 });
  }

  const decodedDuration = samples.length / SAMPLE_RATE;
  if (decodedDuration > MAX_SECONDS) {
    return Response.json(
      { error: `音频时长 ${Math.round(decodedDuration / 60)} 分钟，超过 15 分钟暂不支持生成乐谱` },
      { status: 413 },
    );
  }

  let analysis: ScoreAnalysis;
  try {
    analysis = analyzePcm(samples, SAMPLE_RATE);
  } catch (err) {
    return Response.json({ error: `乐谱分析失败：${(err as Error).message}` }, { status: 500 });
  }

  const generatedAt = Date.now();
  await writeCache({
    version: SCORE_VERSION,
    trackId,
    trackMtimeMs: fileStat.mtimeMs,
    generatedAt,
    analysis,
  });

  return Response.json({
    ...analysis,
    trackId,
    cached: false,
    generatedAt,
  });
}
