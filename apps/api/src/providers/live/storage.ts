import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 运行时落盘目录：放在项目内，避免系统清理临时目录时丢失历史 */
export const DATA_DIR = fileURLToPath(new URL('../../../data', import.meta.url));

/** 原子写入 JSON：先写临时文件再 rename，避免进程中断留下半截文件 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(value), 'utf8');
  await rename(temp, path);
}

/**
 * 读取 JSON：
 * - 文件不存在返回 null；
 * - 解析失败时把损坏文件重命名为 .corrupt-时间戳 后返回 null，禁止当成空数据覆盖。
 */
export async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => undefined);
    return null;
  }
}
