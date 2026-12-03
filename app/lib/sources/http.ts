import { getConfigVar } from "@/app/lib/config";

export const SOURCE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const DEFAULT_TIMEOUT = 8000;

export interface SourceFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  method?: "GET" | "POST";
  body?: string;
}

/** 统一的外部源请求：固定 UA、超时中断、禁用缓存 */
export async function sourceFetch(
  url: string,
  options: SourceFetchOptions = {}
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT);
  try {
    return await fetch(url, {
      method: options.method ?? "GET",
      body: options.body,
      headers: { "User-Agent": SOURCE_UA, ...options.headers },
      signal: controller.signal,
      cache: "no-store",
      redirect: "follow",
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉取并解析 JSON。
 * 各平台风控时会返回 HTML 错误页，直接 JSON.parse 只会抛出难以理解的语法错误，
 * 这里提前识别并给出可读原因。
 */
export async function fetchJson<T>(
  url: string,
  options: SourceFetchOptions = {}
): Promise<T> {
  const res = await sourceFetch(url, options);
  if (!res.ok) {
    throw new Error(`请求失败（HTTP ${res.status}）`);
  }
  const text = await res.text();
  if (text.trimStart().startsWith("<")) {
    throw new Error("平台返回了 HTML 页面，可能触发风控");
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("平台返回内容不是合法 JSON");
  }
}

/** 读取用户可选填的平台 Cookie（保存在 ~/.zdmusic/config.json） */
export function cookieFor(source: "netease" | "kugou"): string {
  const key = source === "netease" ? "NETEASE_COOKIE" : "KUGOU_COOKIE";
  return getConfigVar(key, "").trim();
}

/** 去除平台返回文本里的高亮标签，如酷狗的 <em>周杰伦</em> */
export function stripHighlight(text: string): string {
  return text.replace(/<[^>]*>/g, "").trim();
}
