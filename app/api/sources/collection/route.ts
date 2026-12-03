import { NextRequest } from "next/server";
import { fetchCollectionSongs, isCollectionType, isSourceId } from "@/app/lib/sources/registry";

export const dynamic = "force-dynamic";

/** 拉取歌单 / 专辑内的曲目，曲目已按各源免费策略过滤 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const type = params.get("type") ?? "";
  const source = params.get("source") ?? "";
  const id = params.get("id")?.trim();

  if (!isCollectionType(type)) {
    return Response.json({ error: `不支持的类型: ${type}`, songs: [] }, { status: 400 });
  }
  if (!isSourceId(source)) {
    return Response.json({ error: `不支持的源: ${source}`, songs: [] }, { status: 400 });
  }
  if (!id) {
    return Response.json({ error: "id is required", songs: [] }, { status: 400 });
  }

  try {
    const songs = await fetchCollectionSongs(type, source, id);
    return Response.json({ type, source, id, total: songs.length, songs });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err), songs: [] },
      { status: 502 }
    );
  }
}
