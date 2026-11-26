/**
 * 公开行情接口的 HTTP 基础设施。
 * - 超时 + 重试 + 全局限流（公开接口不适合高并发）
 * - GBK / UTF-8 解码（腾讯 qt、新浪多数接口为 GBK）
 * - TTL 缓存 + inflight 去重，避免热点请求打爆上游
 */

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

const DEFAULT_TIMEOUT = 8_000;
const MAX_CONCURRENCY = 6;

let active = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENCY) {
    active += 1;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
}

function release(): void {
  active -= 1;
  const next = waiting.shift();
  if (next) next();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RequestOptions {
  encoding?: string;
  referer?: string;
  timeout?: number;
  retries?: number;
}

export async function requestText(url: string, options: RequestOptions = {}): Promise<string> {
  const { encoding = 'utf-8', referer, timeout = DEFAULT_TIMEOUT, retries = 1 } = options;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    await acquire();
    try {
      const response = await fetch(url, {
        headers: {
          'user-agent': USER_AGENT,
          accept: '*/*',
          ...(referer ? { referer } : {}),
        },
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} · ${url}`);
      const buffer = await response.arrayBuffer();
      return new TextDecoder(encoding).decode(buffer);
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(160);
    } finally {
      release();
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const text = await requestText(url, options);
  try {
    return JSON.parse(text) as T;
  } catch {
    const match = text.match(/[[{][\s\S]*[\]}]/);
    if (!match) throw new Error(`响应不是 JSON · ${url}`);
    return JSON.parse(match[0]) as T;
  }
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

/** 进程内 TTL 缓存；同一 key 的并发请求只回源一次。 */
export class TtlCache {
  private readonly store = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  peek<T>(key: string): T | null {
    const hit = this.store.get(key);
    if (!hit || hit.expiresAt <= Date.now()) return null;
    return hit.value as T;
  }

  get<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const hit = this.peek<T>(key);
    if (hit !== null) return Promise.resolve(hit);

    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;

    const task = loader().then(
      (value) => {
        this.store.set(key, { expiresAt: Date.now() + ttlMs, value });
        this.inflight.delete(key);
        return value;
      },
      (error) => {
        this.inflight.delete(key);
        throw error;
      },
    );
    this.inflight.set(key, task);
    return task;
  }
}

export function round(n: number, digits = 2): number {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
