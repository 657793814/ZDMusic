import { cookieFor, fetchJson } from "./http";
import type {
  CollectionType,
  MusicSource,
  RemoteCollection,
  RemoteSong,
  ResolvedAudio,
} from "./types";

const REFERER = "https://music.163.com/";
const API = "https://music.163.com/api";

/**
 * 网易云 fee 语义：
 * 0 = 免费，8 = 低音质免费（实测 outer / enhance 均可拉流），1 = VIP，4 = 需购买专辑。
 * 只保留 0 与 8，其余在搜索阶段直接过滤掉。
 */
const PLAYABLE_FEE = new Set([0, 8]);

/** song/detail 批量查询的单批上限，歌单最多取 200 首 */
const DETAIL_BATCH = 100;
const PLAYLIST_SONG_LIMIT = 200;

interface NeArtist {
  name?: string;
}

interface NeAlbum {
  name?: string;
  picUrl?: string;
}

interface NeSong {
  id: number;
  name: string;
  /** 旧版接口用 duration(ms) + album + artists */
  duration?: number;
  album?: NeAlbum;
  artists?: NeArtist[];
  /** v1/album 等新版接口用 dt(ms) + al + ar */
  dt?: number;
  al?: NeAlbum;
  ar?: NeArtist[];
  fee?: number;
}

interface NePlaylistItem {
  id: number;
  name: string;
  trackCount?: number;
  coverImgUrl?: string;
  creator?: { nickname?: string };
}

interface NeAlbumItem {
  id: number;
  name: string;
  size?: number;
  picUrl?: string;
  artist?: { name?: string };
}

type NeSearchResponse = {
  result?: {
    songs?: NeSong[];
    playlists?: NePlaylistItem[];
    albums?: NeAlbumItem[];
  };
};

interface NeDetailResponse {
  songs?: NeSong[];
}

interface NePlaylistDetailResponse {
  playlist?: {
    id: number;
    name: string;
    trackCount?: number;
    coverImgUrl?: string;
    creator?: { nickname?: string };
    trackIds?: Array<{ id: number }>;
  };
}

interface NeAlbumDetailResponse {
  album?: { name?: string; picUrl?: string; size?: number; artist?: NeArtist };
  songs?: NeSong[];
}

interface NeEnhanceResponse {
  data?: Array<{ url?: string | null; br?: number; code?: number }>;
}

interface NeLyricResponse {
  lrc?: { lyric?: string };
}

function requestHeaders(): Record<string, string> {
  const cookie = cookieFor("netease");
  return cookie ? { Referer: REFERER, Cookie: cookie } : { Referer: REFERER };
}

function isPlayable(song: NeSong): boolean {
  return PLAYABLE_FEE.has(song.fee ?? 1);
}

function toRemoteSong(song: NeSong, coverUrl?: string | null): RemoteSong {
  // 新旧接口字段名不一致，这里统一兼容
  const artists = song.artists ?? song.ar ?? [];
  const album = song.album ?? song.al;
  const durationMs = song.duration ?? song.dt;

  return {
    key: `netease:${song.id}`,
    source: "netease",
    id: String(song.id),
    title: song.name,
    artist: artists.map((artist) => artist.name).filter(Boolean).join(" / "),
    album: album?.name,
    durationSec: durationMs ? Math.round(durationMs / 1000) : undefined,
    coverUrl: coverUrl ?? album?.picUrl ?? null,
    playable: "free",
    raw: { fee: song.fee },
  };
}

/** 搜索接口只返回 album.picId，封面需要走一次批量详情，失败不影响主流程 */
async function fetchCovers(ids: number[]): Promise<Map<number, string>> {
  const covers = new Map<number, string>();
  if (ids.length === 0) return covers;
  try {
    const url = `${API}/song/detail?ids=${encodeURIComponent(JSON.stringify(ids))}`;
    const json = await fetchJson<NeDetailResponse>(url, { headers: requestHeaders() });
    for (const song of json.songs ?? []) {
      const pic = song.album?.picUrl;
      if (pic) covers.set(song.id, `${pic}?param=200y200`);
    }
  } catch {
    // 封面属于装饰信息，取不到就留空
  }
  return covers;
}

/** 批量拉取歌曲详情（song/detail 单次上限 100 首） */
async function fetchSongsByIds(ids: number[]): Promise<NeSong[]> {
  const result: NeSong[] = [];
  for (let start = 0; start < ids.length; start += DETAIL_BATCH) {
    const chunk = ids.slice(start, start + DETAIL_BATCH);
    const url = `${API}/song/detail?ids=${encodeURIComponent(JSON.stringify(chunk))}`;
    const json = await fetchJson<NeDetailResponse>(url, { headers: requestHeaders() });
    result.push(...(json.songs ?? []));
  }
  return result;
}

export const neteaseSource: MusicSource = {
  id: "netease",
  label: "网易云",
  canStream: true,

  async search(query, options) {
    const limit = options?.limit ?? 20;
    const url = `${API}/search/get/web?s=${encodeURIComponent(query)}&type=1&limit=${limit}&offset=0`;
    const json = await fetchJson<NeSearchResponse>(url, { headers: requestHeaders() });

    const freeSongs = (json.result?.songs ?? []).filter(isPlayable);
    const covers = await fetchCovers(freeSongs.map((song) => song.id));

    return freeSongs.map((song) => toRemoteSong(song, covers.get(song.id) ?? null));
  },

  /** type=1000 搜歌单，type=10 搜专辑 */
  async searchCollections(type: CollectionType, query, options) {
    const limit = options?.limit ?? 20;
    const searchType = type === "playlist" ? 1000 : 10;
    const url = `${API}/search/get/web?s=${encodeURIComponent(query)}&type=${searchType}&limit=${limit}&offset=0`;
    const json = await fetchJson<NeSearchResponse>(url, { headers: requestHeaders() });

    if (type === "playlist") {
      return (json.result?.playlists ?? []).map<RemoteCollection>((item) => ({
        key: `netease:playlist:${item.id}`,
        source: "netease",
        type: "playlist",
        id: String(item.id),
        title: item.name,
        creator: item.creator?.nickname,
        coverUrl: item.coverImgUrl ? `${item.coverImgUrl}?param=200y200` : null,
        trackCount: item.trackCount,
      }));
    }

    return (json.result?.albums ?? []).map<RemoteCollection>((item) => ({
      key: `netease:album:${item.id}`,
      source: "netease",
      type: "album",
      id: String(item.id),
      title: item.name,
      creator: item.artist?.name,
      coverUrl: item.picUrl ? `${item.picUrl}?param=200y200` : null,
      trackCount: item.size,
    }));
  },

  async collectionSongs(type: CollectionType, id) {
    if (type === "album") {
      const json = await fetchJson<NeAlbumDetailResponse>(`${API}/v1/album/${id}`, {
        headers: requestHeaders(),
      });
      return (json.songs ?? []).filter(isPlayable).map((song) => toRemoteSong(song));
    }

    // 歌单详情默认只返回前 10 首，需按 trackIds 另行批量取详情
    const detail = await fetchJson<NePlaylistDetailResponse>(
      `${API}/v6/playlist/detail?id=${id}`,
      { headers: requestHeaders() }
    );
    const ids = (detail.playlist?.trackIds ?? [])
      .slice(0, PLAYLIST_SONG_LIMIT)
      .map((item) => item.id);
    if (ids.length === 0) return [];

    const songs = await fetchSongsByIds(ids);
    return songs.filter(isPlayable).map((song) => toRemoteSong(song));
  },

  async resolve(song): Promise<ResolvedAudio> {
    const id = Number(song.id);
    const url = `${API}/song/enhance/player/url?ids=%5B${id}%5D&br=128000`;
    const json = await fetchJson<NeEnhanceResponse>(url, { headers: requestHeaders() });
    const item = json.data?.[0];
    if (item?.url) {
      return { url: item.url, ext: "mp3", headers: { Referer: REFERER } };
    }
    // 兜底：outer 接口会 302 到 CDN，由流代理跟随重定向
    return {
      url: `https://music.163.com/song/media/outer/url?id=${id}.mp3`,
      ext: "mp3",
      headers: { Referer: REFERER },
    };
  },

  async lyrics(song) {
    const url = `${API}/song/lyric?id=${song.id}&lv=-1&kv=-1&tv=-1`;
    const json = await fetchJson<NeLyricResponse>(url, { headers: requestHeaders() });
    const lyric = json.lrc?.lyric?.trim();
    return lyric ? lyric : null;
  },
};

/** 歌词匹配用的候选元信息 */
export interface NeteaseLyricsCandidate {
  id: string;
  name: string;
  artist: string;
  durationSec?: number;
}

/**
 * 歌词匹配专用的候选搜索。
 * 与 search() 不同：这里**不过滤 VIP**——VIP 曲目同样有官方歌词，
 * 歌词场景没有任何理由按免费策略筛掉。
 */
export async function searchNeteaseLyricsCandidates(
  query: string,
  limit = 10
): Promise<NeteaseLyricsCandidate[]> {
  const url = `${API}/search/get/web?s=${encodeURIComponent(query)}&type=1&limit=${limit}&offset=0`;
  const json = await fetchJson<NeSearchResponse>(url, { headers: requestHeaders() });
  return (json.result?.songs ?? []).map((song) => {
    const durationMs = song.duration ?? song.dt;
    return {
      id: String(song.id),
      name: song.name,
      artist: (song.artists ?? song.ar ?? [])
        .map((artist) => artist.name)
        .filter(Boolean)
        .join(" / "),
      durationSec: durationMs ? Math.round(durationMs / 1000) : undefined,
    };
  });
}

/** 按歌曲 id 取官方 LRC */
export function fetchNeteaseLyricById(id: string): Promise<string | null> {
  return neteaseSource.lyrics!({
    key: `netease:${id}`,
    source: "netease",
    id,
    title: "",
    artist: "",
    playable: "free",
    raw: {},
  });
}
