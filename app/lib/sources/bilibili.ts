import { searchVideos } from "@/app/lib/bili";
import type { MusicSource, RemoteSong } from "./types";

/** B站时长格式为 "mm:ss" 或 "hh:mm:ss" */
function parseDuration(text: string): number | undefined {
  const parts = text.split(":").map((part) => Number(part));
  if (parts.length === 0 || parts.some((part) => Number.isNaN(part))) return undefined;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

/**
 * B站适配器：把现有 app/lib/bili.ts 的搜索结果归一化成 RemoteSong。
 * WBI 签名、buvid3 刷新、空结果重试都复用既有实现，这里只做结构转换。
 * 没有稳定音频直链，只能走 bv2mp3 转换入库，故 canStream = false。
 */
export const bilibiliSource: MusicSource = {
  id: "bilibili",
  label: "B站",
  canStream: false,

  async search(query, options) {
    const limit = options?.limit ?? 12;
    const { videos } = await searchVideos(query, 1);
    return videos.slice(0, limit).map<RemoteSong>((video) => ({
      key: `bilibili:${video.bvid}`,
      source: "bilibili",
      id: video.bvid,
      title: video.title,
      artist: video.author,
      durationSec: parseDuration(video.duration),
      coverUrl: video.pic ? video.pic.replace(/^http:/, "https:") : null,
      playable: "free",
      raw: { bvid: video.bvid, play: video.play },
    }));
  },
};
