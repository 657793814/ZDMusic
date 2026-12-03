import { NextRequest } from "next/server";
import {
  COLLECTION_SOURCES,
  DEFAULT_SOURCES,
  isCollectionType,
  isSourceId,
  searchAll,
  searchCollectionsAll,
} from "@/app/lib/sources/registry";
import type { SourceId } from "@/app/lib/sources/types";

export const dynamic = "force-dynamic";

function clampLimit(raw: string | null): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 20;
  return Math.min(Math.max(Math.trunc(parsed), 1), 50);
}

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const query = params.get("q")?.trim();
  if (!query) {
    return Response.json(
      { error: "q is required", songs: [], collections: [], errors: [] },
      { status: 400 }
    );
  }

  const type = params.get("type") ?? "song";
  if (type !== "song" && !isCollectionType(type)) {
    return Response.json(
      { error: `不支持的搜索类型: ${type}`, songs: [], collections: [], errors: [] },
      { status: 400 }
    );
  }

  const requested = (params.get("sources") ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const invalid = requested.filter((item) => !isSourceId(item));
  if (invalid.length > 0) {
    return Response.json(
      { error: `不支持的源: ${invalid.join(", ")}`, songs: [], collections: [], errors: [] },
      { status: 400 }
    );
  }

  const fallback = type === "song" ? DEFAULT_SOURCES : COLLECTION_SOURCES;
  const sourceIds = (requested.length > 0 ? requested : fallback) as SourceId[];
  const limit = clampLimit(params.get("limit"));

  try {
    if (type === "song") {
      const { songs, errors } = await searchAll(query, sourceIds, limit);
      return Response.json({ query, type, total: songs.length, songs, errors });
    }

    const { collections, errors } = await searchCollectionsAll(type, query, sourceIds, limit);
    return Response.json({ query, type, total: collections.length, collections, errors });
  } catch (err) {
    return Response.json(
      {
        error: err instanceof Error ? err.message : String(err),
        songs: [],
        collections: [],
        errors: [],
      },
      { status: 502 }
    );
  }
}
