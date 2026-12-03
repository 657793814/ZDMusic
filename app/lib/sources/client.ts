import type { CollectionType, RemoteCollection, RemoteSong, SourceId } from "./types";

export type SearchKind = "song" | CollectionType;

export interface RemoteSearchError {
  source: SourceId;
  error: string;
}

export interface RemoteSearchResponse {
  query?: string;
  type?: SearchKind;
  total?: number;
  songs?: RemoteSong[];
  collections?: RemoteCollection[];
  errors?: RemoteSearchError[];
  error?: string;
}

export interface RemoteDownloadResponse {
  ok?: boolean;
  subDir?: string;
  filename?: string;
  size?: number;
  lyric?: string | null;
  error?: string;
}

/** 多源搜索（浏览器侧调用，走同源 API 代理） */
export async function searchRemoteSongs(
  query: string,
  sourceIds?: SourceId[],
  limit = 20,
  kind: SearchKind = "song"
): Promise<RemoteSearchResponse> {
  const params = new URLSearchParams({ q: query, limit: String(limit), type: kind });
  if (sourceIds?.length) params.set("sources", sourceIds.join(","));

  const res = await fetch(`/api/sources/search?${params}`, { cache: "no-store" });
  const data = (await res.json()) as RemoteSearchResponse;
  if (!res.ok) {
    throw new Error(data.error || `搜索失败（HTTP ${res.status}）`);
  }
  return data;
}

/** 拉取某个歌单 / 专辑内的可播放曲目 */
export async function fetchRemoteCollectionSongs(
  type: CollectionType,
  source: SourceId,
  id: string
): Promise<RemoteSong[]> {
  const params = new URLSearchParams({ type, source, id });
  const res = await fetch(`/api/sources/collection?${params}`, { cache: "no-store" });
  const data = (await res.json()) as { songs?: RemoteSong[]; error?: string };
  if (!res.ok) {
    throw new Error(data.error || `读取失败（HTTP ${res.status}）`);
  }
  return data.songs ?? [];
}

/** 下载外部源曲目到本地曲库 */
export async function downloadRemoteSong(song: RemoteSong): Promise<RemoteDownloadResponse> {
  const res = await fetch("/api/sources/download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: song.source,
      id: song.id,
      title: song.title,
      artist: song.artist,
      album: song.album,
    }),
  });
  const data = (await res.json()) as RemoteDownloadResponse;
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `下载失败（HTTP ${res.status}）`);
  }
  return data;
}
