import { bilibiliSource } from "./bilibili";
import { kugouSource } from "./kugou";
import { neteaseSource } from "./netease";
import type { CollectionType, MusicSource, RemoteCollection, RemoteSong, SourceId } from "./types";

export const SOURCES: Record<SourceId, MusicSource> = {
  netease: neteaseSource,
  kugou: kugouSource,
  bilibili: bilibiliSource,
};

/** 默认开启的源：QQ 因无法解析直链已移除，B站只作降级兜底 */
export const DEFAULT_SOURCES: SourceId[] = ["netease", "kugou"];

/** 支持在线试听与下载的源 */
export const STREAMABLE_SOURCES: SourceId[] = ["netease", "kugou"];

/**
 * 支持歌单 / 专辑搜索的源。
 * 酷狗的集合接口（msearchcdn / mobilecdn）在当前网络下已不可达，B站没有该概念，
 * 因此只有网易云提供，属真实能力差异，不做假统一。
 */
export const COLLECTION_SOURCES: SourceId[] = ["netease"];

export interface SourceError {
  source: SourceId;
  error: string;
}

export interface SearchResult {
  songs: RemoteSong[];
  errors: SourceError[];
}

export interface CollectionSearchResult {
  collections: RemoteCollection[];
  errors: SourceError[];
}

export function isSourceId(value: string): value is SourceId {
  return Object.prototype.hasOwnProperty.call(SOURCES, value);
}

export function isCollectionType(value: string): value is CollectionType {
  return value === "playlist" || value === "album";
}

export function getSource(id: string): MusicSource | null {
  return isSourceId(id) ? SOURCES[id] : null;
}

/**
 * 并发搜索多个源。
 * 单源失败不影响整体结果，错误通过 errors 返回给前端做降级提示。
 */
export async function searchAll(
  query: string,
  sourceIds: SourceId[] = DEFAULT_SOURCES,
  limit?: number
): Promise<SearchResult> {
  const settled = await Promise.allSettled(
    sourceIds.map((id) => SOURCES[id].search(query, { limit }))
  );

  const songs: RemoteSong[] = [];
  const errors: SourceError[] = [];

  settled.forEach((result, index) => {
    const source = sourceIds[index]!;
    if (result.status === "fulfilled") {
      songs.push(...result.value);
      return;
    }
    const reason = result.reason;
    errors.push({
      source,
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });

  return { songs, errors };
}

/** 并发搜索歌单 / 专辑，只跑实现了该能力的源 */
export async function searchCollectionsAll(
  type: CollectionType,
  query: string,
  sourceIds: SourceId[] = COLLECTION_SOURCES,
  limit?: number
): Promise<CollectionSearchResult> {
  const capable = sourceIds.filter((id) => SOURCES[id].searchCollections);
  const settled = await Promise.allSettled(
    capable.map((id) => SOURCES[id].searchCollections!(type, query, { limit }))
  );

  const collections: RemoteCollection[] = [];
  const errors: SourceError[] = [];

  settled.forEach((result, index) => {
    const source = capable[index]!;
    if (result.status === "fulfilled") {
      collections.push(...result.value);
      return;
    }
    const reason = result.reason;
    errors.push({
      source,
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });

  return { collections, errors };
}

/** 拉取歌单 / 专辑内的免费曲目 */
export async function fetchCollectionSongs(
  type: CollectionType,
  sourceId: SourceId,
  id: string
): Promise<RemoteSong[]> {
  const source = SOURCES[sourceId];
  if (!source.collectionSongs) {
    throw new Error(`${source.label} 不支持歌单 / 专辑`);
  }
  return source.collectionSongs(type, id);
}
