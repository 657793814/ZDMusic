import { createHash } from "crypto";
import { cookieFor, fetchJson, stripHighlight } from "./http";
import type { MusicSource, RemoteSong, ResolvedAudio } from "./types";

const REFERER = "https://www.kugou.com/";

/**
 * 酷狗 Privilege 语义（实测）：
 * 8 = 免费可播（trackercdn 返回 status:1 且带 url），10 = VIP（status:2 无 url）。
 * PayType 恒为 3，不能作为判据。只保留 <= 8 的曲目。
 */
const FREE_PRIVILEGE_MAX = 8;

interface KgSong {
  FileHash?: string;
  SongName?: string;
  SingerName?: string;
  AlbumName?: string;
  Image?: string;
  Duration?: number;
  Privilege?: number;
  Bitrate?: number;
}

interface KgSearchResponse {
  data?: { lists?: KgSong[] };
}

interface KgTrackerResponse {
  status?: number;
  url?: string[] | string;
  bitRate?: number;
  extName?: string;
}

function requestHeaders(): Record<string, string> {
  const cookie = cookieFor("kugou");
  return cookie ? { Referer: REFERER, Cookie: cookie } : { Referer: REFERER };
}

/** 酷狗点播地址需要 key = md5(hash + "kgcloudv2")，无需登录 */
function trackerKey(hash: string): string {
  return createHash("md5").update(`${hash}kgcloudv2`).digest("hex");
}

/** 搜索结果里封面地址带 {size} 占位符 */
function normalizeCover(image?: string): string | null {
  if (!image) return null;
  return image.replace("{size}", "240");
}

export const kugouSource: MusicSource = {
  id: "kugou",
  label: "酷狗",
  canStream: true,

  async search(query, options) {
    const limit = options?.limit ?? 20;
    const url =
      "https://songsearch.kugou.com/song_search_v2" +
      `?keyword=${encodeURIComponent(query)}&page=1&pagesize=${limit}` +
      "&platform=WebFilter&tag=em&filter=2&iscorrection=1&privilege_filter=0";
    const json = await fetchJson<KgSearchResponse>(url, { headers: requestHeaders() });

    return (json.data?.lists ?? [])
      .filter((song) => song.FileHash && (song.Privilege ?? 10) <= FREE_PRIVILEGE_MAX)
      .map<RemoteSong>((song) => ({
        key: `kugou:${song.FileHash}`,
        source: "kugou",
        id: song.FileHash!,
        title: stripHighlight(song.SongName ?? ""),
        artist: stripHighlight(song.SingerName ?? ""),
        album: stripHighlight(song.AlbumName ?? ""),
        durationSec: song.Duration,
        coverUrl: normalizeCover(song.Image),
        playable: "free",
        bitrate: song.Bitrate,
        raw: { privilege: song.Privilege, fileHash: song.FileHash },
      }));
  },

  async resolve(song): Promise<ResolvedAudio> {
    const hash = song.id;
    const url =
      "https://trackercdn.kugou.com/i/v2/" +
      `?key=${trackerKey(hash)}&hash=${hash}&appid=1005&pid=2&cmd=25&behavior=play`;
    const json = await fetchJson<KgTrackerResponse>(url, { headers: requestHeaders() });

    const audio = Array.isArray(json.url) ? json.url[0] : json.url;
    if (json.status !== 1 || !audio) {
      throw new Error("该曲目暂无免费音源");
    }
    return {
      url: audio,
      ext: json.extName ?? "mp3",
      headers: { Referer: REFERER },
    };
  },
};
