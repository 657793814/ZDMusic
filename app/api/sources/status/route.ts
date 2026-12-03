import { SOURCES } from "@/app/lib/sources/registry";
import type { SourceId } from "@/app/lib/sources/types";

export const dynamic = "force-dynamic";

/** 用固定关键词做一次小样本搜索，判断各源当前是否可用 */
const PROBE_KEYWORD = "周杰伦";
const PROBE_LIMIT = 3;

interface SourceStatus {
  source: SourceId;
  label: string;
  canStream: boolean;
  ok: boolean;
  latencyMs: number;
  sample: number;
  error?: string;
}

async function probe(id: SourceId): Promise<SourceStatus> {
  const source = SOURCES[id];
  const started = Date.now();
  try {
    const songs = await source.search(PROBE_KEYWORD, { limit: PROBE_LIMIT });
    return {
      source: id,
      label: source.label,
      canStream: source.canStream,
      ok: true,
      latencyMs: Date.now() - started,
      sample: songs.length,
    };
  } catch (err) {
    return {
      source: id,
      label: source.label,
      canStream: source.canStream,
      ok: false,
      latencyMs: Date.now() - started,
      sample: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function GET() {
  const ids = Object.keys(SOURCES) as SourceId[];
  const sources = await Promise.all(ids.map(probe));
  return Response.json({ sources });
}
