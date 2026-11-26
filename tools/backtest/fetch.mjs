#!/usr/bin/env node
/**
 * 抓取同花顺板块日线（行业 881xxx / 概念 885xxx）到 .bt/data。
 *
 * 为什么用 curl 而不是 fetch：本机 Node 的 fetch 到该域名被网络层拦截（fetch failed），
 * curl 可用；因此抓取统一走 child_process + curl，避免引入额外依赖。
 *
 * 数据源：https://d.10jqka.com.cn/v6/line/bk_<code>/01/<year>.js
 * 返回 JSONP，data 为 "日期,开,高,低,收,成交量,成交额,...;..." 分号分隔。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DATA = join(ROOT, '.bt', 'data');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const YEARS = [2021, 2022, 2023, 2024, 2025, 2026];

function curl(url, referer = 'https://q.10jqka.com.cn/') {
  return execFileSync(
    'curl',
    ['-sS', '-m', '25', '-H', `User-Agent: ${UA}`, '-H', `Referer: ${referer}`, url],
    { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
  );
}

function jsonp(buf) {
  const s = buf.toString('utf8');
  const i = s.indexOf('(');
  const j = s.lastIndexOf(')');
  if (i < 0 || j < 0) return null;
  try {
    return JSON.parse(s.slice(i + 1, j));
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 从分类页 HTML 提取 [code, name] 列表（页面为 GBK） */
function listFrom(htmlPath) {
  const s = new TextDecoder('gbk').decode(readFileSync(htmlPath));
  const seen = new Map();
  for (const m of s.matchAll(/code\/(\d{6})\/"[^>]*>([^<]+)</g)) {
    seen.set(m[1], m[2].trim());
  }
  return [...seen].map(([code, name]) => ({ code, name }));
}

function fetchKline(code, year) {
  const file = join(DATA, 'kline', `${code}-${year}.json`);
  if (existsSync(file)) {
    const cached = JSON.parse(readFileSync(file, 'utf8'));
    if (cached.length > 0) return cached; // 空文件视为未缓存，覆盖重抓
  }
  // 行业指数用 bk_ 前缀；概念指数（30 开头）是同花顺自己的指数体系，要用 hs_ 前缀
  const prefix = code.startsWith('881') ? 'bk' : 'hs';
  const url = `https://d.10jqka.com.cn/v6/line/${prefix}_${code}/01/${year}.js`;
  let payload = null;
  for (let attempt = 0; attempt < 3 && !payload; attempt++) {
    try {
      payload = jsonp(curl(url));
    } catch {
      /* 重试 */
    }
  }
  if (!payload || typeof payload.data !== 'string') {
    writeFileSync(file, '[]');
    return [];
  }
  const bars = [];
  for (const row of payload.data.split(';')) {
    const f = row.split(',');
    if (f.length < 7) continue;
    const [date, open, high, low, close, volume, amount] = f;
    if (!/^\d{8}$/.test(date)) continue;
    const o = Number(open);
    const c = Number(close);
    const a = Number(amount);
    if (!Number.isFinite(o) || !Number.isFinite(c) || c <= 0) continue;
    bars.push({ date, open: o, high: Number(high), low: Number(low), close: c, volume: Number(volume) || 0, amount: Number.isFinite(a) ? a : 0 });
  }
  writeFileSync(file, JSON.stringify(bars));
  return bars;
}

async function main() {
  const which = process.argv[2] ?? 'all';
  mkdirSync(join(DATA, 'kline'), { recursive: true });
  if (!existsSync(join(DATA, 'hy.html'))) writeFileSync(join(DATA, 'hy.html'), curl('https://q.10jqka.com.cn/thshy/'));
  if (!existsSync(join(DATA, 'gn.html'))) writeFileSync(join(DATA, 'gn.html'), curl('https://q.10jqka.com.cn/gn/'));

  const industries = listFrom(join(DATA, 'hy.html'));
  const concepts = listFrom(join(DATA, 'gn.html'));
  writeFileSync(join(DATA, 'sectors.json'), JSON.stringify({ industries, concepts }, null, 1));
  console.log(`板块：行业 ${industries.length}，概念 ${concepts.length}`);

  const targets = which === 'industries' ? industries : which === 'concepts' ? concepts : [...industries, ...concepts];
  console.log(`抓取 ${targets.length} 个板块 × ${YEARS.length} 年 ...`);

  let done = 0;
  await mapLimit(targets, 4, async (sector) => {
    for (const year of YEARS) fetchKline(sector.code, year);
    done++;
    if (done % 20 === 0) process.stdout.write(`  ${done}/${targets.length}\n`);
  });
  console.log('完成。');
}

main();
