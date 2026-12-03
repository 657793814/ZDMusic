import type { Track } from "@/app/lib/types";
import type { RemoteSong } from "./types";

/** 远程曲目的 Track id 前缀，用于和本地曲库 id（`${subDir}/${filename}`）区分 */
export const REMOTE_ID_PREFIX = "remote:";

export function remoteTrackId(song: RemoteSong): string {
  return `${REMOTE_ID_PREFIX}${song.key}`;
}

export function isRemoteTrackId(trackId: string): boolean {
  return trackId.startsWith(REMOTE_ID_PREFIX);
}

/**
 * 把外部源曲目包装成播放内核可消费的 Track。
 * url 指向流代理而不是源 CDN——各源都校验 Referer，浏览器直连会 403。
 */
export function remoteSongToTrack(song: RemoteSong): Track {
  return {
    id: remoteTrackId(song),
    title: song.title,
    author: song.artist || "未知歌手",
    date: new Date().toISOString().slice(0, 10),
    filename: song.title,
    subDir: "",
    size: 0,
    url: `/api/sources/stream?source=${song.source}&id=${encodeURIComponent(song.id)}`,
    source: "remote",
    album: song.album,
    coverUrl: song.coverUrl ?? null,
    durationSec: song.durationSec,
  };
}
