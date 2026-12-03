import { NextRequest } from "next/server";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { MUSIC_DIR } from "@/app/lib/tracks";
import { downloadBilibiliAudio } from "@/app/lib/bili-convert";
import { getSource } from "@/app/lib/sources/registry";
import { SOURCE_UA } from "@/app/lib/sources/http";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MIME_EXT: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/ogg": "ogg",
};

function sanitize(name: string): string {
  return name
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** 同名文件不覆盖，追加 (2)、(3) 后缀 */
function uniquePath(dir: string, base: string, ext: string): string {
  let candidate = join(dir, `${base}.${ext}`);
  let index = 2;
  while (existsSync(candidate)) {
    candidate = join(dir, `${base} (${index}).${ext}`);
    index += 1;
  }
  return candidate;
}

export async function POST(req: NextRequest) {
  let body: { source?: string; id?: string; title?: string; artist?: string; album?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const source = getSource(body.source ?? "");
  const id = (body.id ?? "").trim();
  if (!source || !id) {
    return Response.json({ ok: false, error: "缺少 source 或 id" }, { status: 400 });
  }

  const title = body.title?.trim() || "未知曲目";
  const artist = body.artist?.trim() || "未知歌手";

  // B站没有稳定直链，走 bv2mp3 转换入库
  if (source.id === "bilibili") {
    try {
      const result = await downloadBilibiliAudio([id], [title]);
      if (result.files.length === 0) {
        return Response.json({ ok: false, error: "B 站转换完成但没有产出文件" }, { status: 502 });
      }
      return Response.json({
        ok: true,
        subDir: result.subDir,
        filename: result.files[0],
        lyric: null,
      });
    } catch (err) {
      return Response.json(
        { ok: false, error: `B 站转换失败：${err instanceof Error ? err.message : String(err)}` },
        { status: 500 }
      );
    }
  }

  if (!source.canStream || !source.resolve) {
    return Response.json(
      { ok: false, error: "该源不支持直接下载" },
      { status: 400 }
    );
  }

  try {
    const resolved = await source.resolve({
      key: `${source.id}:${id}`,
      source: source.id,
      id,
      title,
      artist,
      album: body.album,
      playable: "free",
      raw: {},
    });

    const upstream = await fetch(resolved.url, {
      headers: { "User-Agent": SOURCE_UA, ...resolved.headers },
      redirect: "follow",
      cache: "no-store",
    });

    const contentType = (upstream.headers.get("content-type") ?? "").split(";")[0]!.trim();
    const ext = MIME_EXT[contentType] ?? resolved.ext ?? "mp3";
    if (!upstream.ok || !contentType.startsWith("audio/")) {
      return Response.json({ ok: false, error: "该曲目暂无可下载音源" }, { status: 404 });
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (buffer.byteLength < 1024) {
      return Response.json({ ok: false, error: "下载内容异常（体积过小）" }, { status: 502 });
    }

    const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const dir = join(MUSIC_DIR, today);
    mkdirSync(dir, { recursive: true });

    const base = sanitize(`${artist} - ${title}`);
    const filePath = uniquePath(dir, base, ext);
    writeFileSync(filePath, buffer);

    // 歌词为附带产物，失败不影响音频入库
    let lyricFile: string | null = null;
    if (source.lyrics) {
      try {
        const lrc = await source.lyrics({
          key: `${source.id}:${id}`,
          source: source.id,
          id,
          title,
          artist,
          playable: "free",
          raw: {},
        });
        if (lrc) {
          lyricFile = filePath.replace(/\.[^.]+$/, ".lrc");
          writeFileSync(lyricFile, lrc, "utf-8");
        }
      } catch {
        // 忽略歌词失败
      }
    }

    return Response.json({
      ok: true,
      subDir: today,
      filename: filePath.split("/").pop(),
      size: buffer.byteLength,
      lyric: lyricFile ? lyricFile.split("/").pop() : null,
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
