"use client";

import { useOverlay } from "@/app/context/OverlayContext";
import { useDownload } from "@/app/context/DownloadContext";
import { useLibrary, usePlayback, useQueue } from "@/app/context/player";
import {
  fetchRemoteCollectionSongs,
  searchRemoteSongs,
  type SearchKind,
} from "@/app/lib/sources/client";
import { remoteTrackId } from "@/app/lib/sources/track";
import type { RemoteCollection, RemoteSong, SourceId } from "@/app/lib/sources/types";
import type { Track } from "@/app/lib/types";
import { IconButton } from "@/app/components/ui";
import {
  ArrowLeftIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  ExternalIcon,
  MusicIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
} from "@/app/components/ui/icons";
import { useEffect, useMemo, useRef, useState } from "react";

type Tab = "local" | "external";

/** 网易云 / 酷狗接口快，先出结果；B站要走 WBI 签名，单独拉取后追加 */
const FAST_SOURCES: SourceId[] = ["netease", "kugou"];
const SLOW_SOURCES: SourceId[] = ["bilibili"];

const SOURCE_LABELS: Record<SourceId, string> = {
  netease: "网易云",
  kugou: "酷狗",
  bilibili: "B站",
};

const KIND_LABELS: Record<SearchKind, string> = {
  song: "歌曲",
  playlist: "歌单",
  album: "专辑",
};

function formatDuration(seconds?: number): string {
  if (!seconds || seconds <= 0) return "";
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

function bilibiliUrl(bvid: string): string {
  return `https://www.bilibili.com/video/${bvid}`;
}

export function SearchOverlay() {
  const { active, close } = useOverlay();
  const { tracks, registerRemoteTrack, scan } = useLibrary();
  const { replaceQueue, addNext, currentTrack: playingTrack } = useQueue();
  const { playing, toggle } = usePlayback();
  const { download, downloadRemote } = useDownload();

  const [tab, setTab] = useState<Tab>("local");
  const [kind, setKind] = useState<SearchKind>("song");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);

  const [fastSongs, setFastSongs] = useState<RemoteSong[]>([]);
  const [slowSongs, setSlowSongs] = useState<RemoteSong[]>([]);
  const [collections, setCollections] = useState<RemoteCollection[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [opened, setOpened] = useState<RemoteCollection | null>(null);
  const [detailSongs, setDetailSongs] = useState<RemoteSong[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);

  const open = active === "search";
  const externalSongs = useMemo(() => [...fastSongs, ...slowSongs], [fastSongs, slowSongs]);

  useEffect(() => {
    if (!open) return;
    setTab("local");
    setKind("song");
    setQuery("");
    setSelected(0);
    setOpened(null);
    const focus = setTimeout(() => inputRef.current?.focus(), 40);
    return () => clearTimeout(focus);
  }, [open]);

  const localResults = useMemo<Track[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tracks.slice(0, 8);
    return tracks
      .filter((track) =>
        `${track.title} ${track.author} ${track.filename}`.toLowerCase().includes(q)
      )
      .slice(0, 12);
  }, [tracks, query]);

  // 外部音乐源：500ms 防抖。歌曲分两批（B站慢），歌单/专辑走单次请求
  useEffect(() => {
    if (!open || tab !== "external" || !query.trim()) {
      setFastSongs([]);
      setSlowSongs([]);
      setCollections([]);
      setLoading(false);
      setError(null);
      setNotice(null);
      return;
    }

    let alive = true;
    const keyword = query.trim();
    setLoading(true);
    setError(null);
    setNotice(null);

    const timer = setTimeout(async () => {
      const failed: SourceId[] = [];

      const reportNotice = () => {
        if (!alive) return;
        setNotice(
          failed.length > 0
            ? `${failed.map((id) => SOURCE_LABELS[id] ?? id).join("、")} 搜索失败，其余结果可用`
            : null
        );
      };

      if (kind !== "song") {
        try {
          const res = await searchRemoteSongs(keyword, undefined, 20, kind);
          if (!alive) return;
          setCollections(res.collections ?? []);
          for (const item of res.errors ?? []) failed.push(item.source);
        } catch (err) {
          if (!alive) return;
          setCollections([]);
          setError(err instanceof Error ? err.message : "搜索失败");
        } finally {
          if (alive) setLoading(false);
        }
        reportNotice();
        return;
      }

      try {
        const fast = await searchRemoteSongs(keyword, FAST_SOURCES, 20);
        if (!alive) return;
        setFastSongs(fast.songs ?? []);
        for (const item of fast.errors ?? []) failed.push(item.source);
      } catch (err) {
        if (!alive) return;
        setError(err instanceof Error ? err.message : "外部音乐源搜索失败");
      } finally {
        if (alive) setLoading(false);
      }

      if (!alive) return;

      try {
        const slow = await searchRemoteSongs(keyword, SLOW_SOURCES, 12);
        if (!alive) return;
        setSlowSongs(slow.songs ?? []);
        for (const item of slow.errors ?? []) failed.push(item.source);
      } catch {
        // B站失败不影响已展示的结果
      }

      reportNotice();
    }, 500);

    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, tab, query, kind]);

  useEffect(() => {
    setSelected(0);
  }, [query, tab, kind]);

  if (!open) return null;

  const playLocal = (index: number) => {
    const track = localResults[index];
    if (!track) return;
    replaceQueue(localResults, { startIndex: index, play: true, origin: "search" });
    close();
  };

  /** 试听：只换曲，不关闭浮层、不跳沉浸舞台，便于边听边挑 */
  const previewSong = (song: RemoteSong) => {
    const track = registerRemoteTrack(song);
    if (playingTrack?.id === track.id) {
      toggle();
      return;
    }
    replaceQueue([track], { startIndex: 0, play: true, origin: "remote" });
  };

  const downloadSong = (song: RemoteSong) => {
    void downloadRemote([song]).then(() => scan());
  };

  const openCollection = (item: RemoteCollection) => {
    setOpened(item);
    setDetailSongs([]);
    setDetailError(null);
    setDetailLoading(true);
    fetchRemoteCollectionSongs(item.type, item.source, item.id)
      .then((songs) => setDetailSongs(songs))
      .catch((err: unknown) =>
        setDetailError(err instanceof Error ? err.message : "读取失败")
      )
      .finally(() => setDetailLoading(false));
  };

  const activate = (index: number) => {
    if (tab === "local") {
      playLocal(index);
      return;
    }
    if (kind !== "song") {
      const item = collections[index];
      if (item) openCollection(item);
      return;
    }
    const song = externalSongs[index];
    if (!song) return;
    if (song.source === "bilibili") {
      window.open(bilibiliUrl(song.id), "_blank");
      return;
    }
    previewSong(song);
  };

  const listLength =
    tab === "local"
      ? localResults.length
      : kind === "song"
        ? externalSongs.length
        : collections.length;

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (opened) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (listLength) setSelected((value) => (value + 1) % listLength);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (listLength) setSelected((value) => (value - 1 + listLength) % listLength);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      activate(selected);
    }
  };

  const songRow = (song: RemoteSong, isSelected: boolean) => {
    const isBili = song.source === "bilibili";
    const trackId = remoteTrackId(song);
    const isCurrent = playingTrack?.id === trackId;
    const isPlaying = isCurrent && playing;

    return (
      <div
        key={song.key}
        className="zd-search-row"
        data-selected={isSelected ? "true" : "false"}
        data-playing={isCurrent ? "true" : "false"}
        role="button"
        tabIndex={0}
        onClick={() => {
          if (isBili) window.open(bilibiliUrl(song.id), "_blank");
          else previewSong(song);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (isBili) window.open(bilibiliUrl(song.id), "_blank");
            else previewSong(song);
          }
        }}
      >
        <span className="zd-search-row-icon">
          {isPlaying ? <PauseIcon size={14} /> : <PlayIcon size={14} />}
        </span>
        <span className="zd-search-row-meta">
          <span className="zd-search-row-title">{song.title}</span>
          <span className="zd-search-row-sub">
            <span className="zd-search-row-source">{SOURCE_LABELS[song.source]}</span>
            {song.artist || "未知歌手"}
            {song.durationSec ? ` · ${formatDuration(song.durationSec)}` : ""}
          </span>
        </span>
        <span className="zd-search-row-actions">
          {isBili ? (
            <IconButton
              label="复制 B 站链接"
              size={28}
              onClick={(event) => {
                event.stopPropagation();
                void navigator.clipboard?.writeText(bilibiliUrl(song.id));
              }}
            >
              <CopyIcon size={12} />
            </IconButton>
          ) : (
            <IconButton
              label={isPlaying ? "暂停试听" : "试听"}
              size={28}
              onClick={(event) => {
                event.stopPropagation();
                previewSong(song);
              }}
            >
              {isPlaying ? <PauseIcon size={12} /> : <PlayIcon size={12} />}
            </IconButton>
          )}
          <IconButton
            label={isBili ? "转成音频入库" : "下载到本地曲库"}
            size={28}
            onClick={(event) => {
              event.stopPropagation();
              downloadSong(song);
            }}
          >
            <DownloadIcon size={12} />
          </IconButton>
          <IconButton
            label="下一首播放"
            size={28}
            onClick={(event) => {
              event.stopPropagation();
              addNext(registerRemoteTrack(song), "remote");
            }}
          >
            <PlusIcon size={12} />
          </IconButton>
          {isBili ? (
            <IconButton
              label="在浏览器打开"
              size={28}
              onClick={(event) => {
                event.stopPropagation();
                window.open(bilibiliUrl(song.id), "_blank");
              }}
            >
              <ExternalIcon size={12} />
            </IconButton>
          ) : null}
        </span>
      </div>
    );
  };

  const collectionRow = (item: RemoteCollection, index: number) => (
    <div
      key={item.key}
      className="zd-search-row"
      data-selected={index === selected ? "true" : "false"}
      role="button"
      tabIndex={0}
      onClick={() => openCollection(item)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openCollection(item);
        }
      }}
    >
      <span className="zd-search-row-icon">
        <MusicIcon size={14} />
      </span>
      <span className="zd-search-row-meta">
        <span className="zd-search-row-title">{item.title}</span>
        <span className="zd-search-row-sub">
          <span className="zd-search-row-source">{KIND_LABELS[item.type]}</span>
          {item.creator || "未知"}
          {item.trackCount ? ` · ${item.trackCount} 首` : ""}
        </span>
      </span>
      <span className="zd-search-row-actions">
        <IconButton
          label="打开"
          size={28}
          onClick={(event) => {
            event.stopPropagation();
            openCollection(item);
          }}
        >
          <PlayIcon size={12} />
        </IconButton>
      </span>
    </div>
  );

  return (
    <>
      <div className="zd-search-backdrop zd-scrim" onClick={close} aria-hidden />
      <div className="zd-search" role="dialog" aria-modal="true" aria-label="搜索">
        <div className="zd-search-bar glass-hero">
          {opened ? (
            <IconButton
              label="返回搜索结果"
              size={30}
              onClick={() => {
                setOpened(null);
                inputRef.current?.focus();
              }}
            >
              <ArrowLeftIcon size={14} />
            </IconButton>
          ) : (
            <SearchIcon size={16} />
          )}
          <input
            ref={inputRef}
            className="zd-search-input"
            type="text"
            value={opened ? opened.title : query}
            readOnly={Boolean(opened)}
            placeholder={
              tab === "local"
                ? "搜索本地曲库：标题 / 作者 / 文件名"
                : `搜索外部音乐源：${KIND_LABELS[kind]}`
            }
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            aria-label="搜索关键词"
          />
          <IconButton label="关闭搜索" size={30} onClick={close}>
            <CloseIcon size={13} />
          </IconButton>
        </div>

        <div className="zd-search-tabs">
          {opened ? (
            <span className="zd-search-hint">
              {opened.type === "playlist" ? "歌单" : "专辑"} ·{" "}
              {detailLoading ? "读取中…" : `${detailSongs.length} 首可播放`}
            </span>
          ) : (
            <>
              <button
                type="button"
                className="zd-chip"
                data-active={tab === "local" ? "true" : "false"}
                onClick={() => setTab("local")}
              >
                <MusicIcon size={12} />
                本地曲库
              </button>
              <button
                type="button"
                className="zd-chip"
                data-active={tab === "external" ? "true" : "false"}
                onClick={() => setTab("external")}
              >
                外部音乐源
              </button>
              {tab === "external"
                ? (Object.keys(KIND_LABELS) as SearchKind[]).map((item) => (
                    <button
                      key={item}
                      type="button"
                      className="zd-chip"
                      data-active={kind === item ? "true" : "false"}
                      onClick={() => setKind(item)}
                    >
                      {KIND_LABELS[item]}
                    </button>
                  ))
                : null}
              <span className="zd-search-hint">
                {tab === "external" ? "Enter 试听 / 打开" : "Enter 播放"}
              </span>
            </>
          )}
        </div>

        <div className="zd-search-results">
          {opened ? (
            detailLoading ? (
              <div className="zd-empty">正在读取曲目…</div>
            ) : detailError ? (
              <div className="zd-empty">{detailError}</div>
            ) : detailSongs.length === 0 ? (
              <div className="zd-empty">这个{opened.type === "playlist" ? "歌单" : "专辑"}里没有免费可播放的曲目。</div>
            ) : (
              detailSongs.map((song) => songRow(song, false))
            )
          ) : tab === "local" ? (
            localResults.length === 0 ? (
              <div className="zd-empty">本地曲库没有匹配项。</div>
            ) : (
              localResults.map((track, index) => (
                <div
                  key={track.id}
                  className="zd-search-row"
                  data-selected={index === selected ? "true" : "false"}
                  role="button"
                  tabIndex={0}
                  onClick={() => playLocal(index)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      playLocal(index);
                    }
                  }}
                >
                  <span className="zd-search-row-icon">
                    <MusicIcon size={14} />
                  </span>
                  <span className="zd-search-row-meta">
                    <span className="zd-search-row-title">{track.title}</span>
                    <span className="zd-search-row-sub">
                      <span className="zd-search-row-source">本地</span>
                      {track.author || track.subDir} · {track.filename}
                    </span>
                  </span>
                  <span className="zd-search-row-actions">
                    <IconButton
                      label="下载到本地"
                      size={28}
                      onClick={(event) => {
                        event.stopPropagation();
                        void download([track.id], track.title);
                      }}
                    >
                      <DownloadIcon size={12} />
                    </IconButton>
                    <IconButton
                      label="下一首播放"
                      size={28}
                      onClick={(event) => {
                        event.stopPropagation();
                        addNext(track, "search");
                      }}
                    >
                      <PlusIcon size={12} />
                    </IconButton>
                  </span>
                </div>
              ))
            )
          ) : (
            <>
              {notice ? <div className="zd-empty">{notice}</div> : null}
              {loading ? (
                <div className="zd-empty">正在搜索外部音乐源…</div>
              ) : error ? (
                <div className="zd-empty">{error}</div>
              ) : !query.trim() ? (
                <div className="zd-empty">
                  {kind === "song"
                    ? "搜索网易云 / 酷狗 / B 站，仅显示可免费播放的曲目。点行即可试听，不会离开本列表。"
                    : `搜索${KIND_LABELS[kind]}（网易云），点开后可试听与下载其中的免费曲目。`}
                </div>
              ) : kind === "song" ? (
                externalSongs.length === 0 ? (
                  <div className="zd-empty">没有找到可免费播放的曲目。</div>
                ) : (
                  externalSongs.map((song, index) => songRow(song, index === selected))
                )
              ) : collections.length === 0 ? (
                <div className="zd-empty">没有找到相关{KIND_LABELS[kind]}。</div>
              ) : (
                collections.map((item, index) => collectionRow(item, index))
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
