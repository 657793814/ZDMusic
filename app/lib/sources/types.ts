/** 可接入的外部音乐源标识 */
export type SourceId = "netease" | "kugou" | "bilibili";

/**
 * 搜索结果的可播性预判。
 * 在搜索阶段就能从平台字段判定，避免用户点了才发现不可播。
 */
export type PlayableState = "free" | "vip" | "unknown";

/** 归一化后的外部曲目，各源搜索统一产出该结构 */
export interface RemoteSong {
  /** 跨源唯一键：`${source}:${id}`，用作前端 Map 键与队列 uid */
  key: string;
  source: SourceId;
  /** 各源原生 ID：网易云为数字 ID，酷狗为 FileHash，B站为 BV 号 */
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  coverUrl?: string | null;
  playable: PlayableState;
  /** 码率，仅用于展示 */
  bitrate?: number;
  /** 各源原始响应字段，解析直链时可能需要透传 */
  raw: Record<string, unknown>;
}

/** 解析出的可播放音频 */
export interface ResolvedAudio {
  url: string;
  /** 容器格式，不带点：mp3 / m4a */
  ext: string;
  /** 拉流时必须携带的请求头，各源 CDN 都校验 Referer */
  headers: Record<string, string>;
}

export interface SearchOptions {
  limit?: number;
}

/** 歌单 / 专辑这类集合资源 */
export type CollectionType = "playlist" | "album";

/** 归一化后的外部歌单 / 专辑 */
export interface RemoteCollection {
  /** 跨源唯一键：`${source}:${type}:${id}` */
  key: string;
  source: SourceId;
  type: CollectionType;
  id: string;
  title: string;
  /** 歌单创建者或专辑歌手 */
  creator?: string;
  coverUrl?: string | null;
  trackCount?: number;
}

export interface MusicSource {
  id: SourceId;
  label: string;
  /** 是否支持解析直链。B站没有稳定直链，只能走转换入库，故为 false */
  canStream: boolean;
  search(query: string, options?: SearchOptions): Promise<RemoteSong[]>;
  resolve?(song: RemoteSong): Promise<ResolvedAudio>;
  lyrics?(song: RemoteSong): Promise<string | null>;
  /** 歌单 / 专辑搜索，不支持的源不实现 */
  searchCollections?(
    type: CollectionType,
    query: string,
    options?: SearchOptions
  ): Promise<RemoteCollection[]>;
  /** 拉取歌单 / 专辑内的曲目（已按免费策略过滤） */
  collectionSongs?(type: CollectionType, id: string): Promise<RemoteSong[]>;
}
