import { NextRequest } from "next/server";
import { getSource } from "@/app/lib/sources/registry";
import { SOURCE_UA } from "@/app/lib/sources/http";

export const dynamic = "force-dynamic";

const AUDIO_MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  flac: "audio/flac",
  ogg: "audio/ogg",
};

/**
 * 在线试听代理。
 * 各源 CDN 都校验 Referer，浏览器不能直连，必须由服务端带上源请求头中转，
 * 同时透传 Range 以支持拖动进度条。
 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const sourceId = params.get("source") ?? "";
  const id = params.get("id") ?? "";

  const source = getSource(sourceId);
  if (!source || !id) {
    return new Response("参数不合法", { status: 400 });
  }
  if (!source.canStream || !source.resolve) {
    return new Response("该源不支持在线试听", { status: 400 });
  }

  let resolved;
  try {
    resolved = await source.resolve({
      key: `${source.id}:${id}`,
      source: source.id,
      id,
      title: "",
      artist: "",
      playable: "free",
      raw: {},
    });
  } catch (err) {
    return new Response(err instanceof Error ? err.message : "解析音频地址失败", { status: 404 });
  }

  const range = req.headers.get("range");
  const upstream = await fetch(resolved.url, {
    headers: {
      "User-Agent": SOURCE_UA,
      ...resolved.headers,
      ...(range ? { Range: range } : {}),
    },
    redirect: "follow",
    cache: "no-store",
  });

  const contentType = upstream.headers.get("content-type") ?? "";
  // VIP 或无版权曲目会被重定向到网页错误页，此时不应把 HTML 当成音频返回
  if (!upstream.ok || !contentType.startsWith("audio/")) {
    return new Response("该曲目暂无可播放音源", { status: 404 });
  }

  const headers = new Headers();
  headers.set("Content-Type", contentType || AUDIO_MIME[resolved.ext] || "audio/mpeg");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");

  for (const key of ["content-length", "content-range"]) {
    const value = upstream.headers.get(key);
    if (value) headers.set(key, value);
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}
