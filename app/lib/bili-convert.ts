import { execSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { MUSIC_DIR } from "@/app/lib/tracks";

export interface BilibiliConvertResult {
  subDir: string;
  /** 本次新增的音频文件名 */
  files: string[];
}

/**
 * 把 B 站视频转成音频并落到当日曲库目录。
 * 复用仓库已有的 bv2mp3（与 AI 助手转换链路同一实现），
 * 文件名尾部追加 _BVxxx，便于后续按 BV 号回查。
 */
export async function downloadBilibiliAudio(
  bvids: string[],
  titles?: string[]
): Promise<BilibiliConvertResult> {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const dir = join(MUSIC_DIR, today);
  mkdirSync(dir, { recursive: true });

  const before = new Set(existsSync(dir) ? readdirSync(dir) : []);

  // bv2mp3 从该映射文件读取 BV 号与标题的对应关系
  const mapping = bvids.map((bv, index) => `${bv}|${titles?.[index] ?? ""}`).join("\n");
  writeFileSync("/tmp/bili_bv_map.txt", mapping);

  const urlArgs = bvids
    .map((bv) => `--url="https://www.bilibili.com/video/${bv}"`)
    .join(" ");
  const nodeBin = process.execPath;
  const bv2mp3Path = resolve(process.cwd(), "node_modules/bv2mp3/src/index.js");

  execSync(`cd "${dir}" && "${nodeBin}" "${bv2mp3Path}" ${urlArgs}`, {
    stdio: "pipe",
    timeout: 300_000,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, CLACK_HIDE: "1" },
  });

  // bv2mp3 用视频标题命名，文件名里通常不含 BV 号，
  // 因此按「转换前后目录差异」取产物，不能靠文件名匹配 BV。
  const produced = readdirSync(dir).filter(
    (file) => !before.has(file) && /\.(mp3|m4a|flac|ogg)$/i.test(file)
  );

  // 单条转换时把 BV 号补到文件名尾部，便于后续按 BV 回查
  const single = bvids.length === 1 ? bvids[0]! : null;
  if (single && produced.length === 1) {
    const file = produced[0]!;
    if (!file.includes(single)) {
      const dot = file.lastIndexOf(".");
      const base = dot > 0 ? file.slice(0, dot) : file;
      const ext = dot > 0 ? file.slice(dot) : ".mp3";
      const renamed = `${base}_BV${single.replace(/^BV/i, "")}${ext}`;
      try {
        renameSync(join(dir, file), join(dir, renamed));
        return { subDir: today, files: [renamed] };
      } catch {
        // 重命名失败时保留原名，不影响入库
      }
    }
  }

  return { subDir: today, files: produced };
}
