import fs from 'node:fs';
import path from 'node:path';
import type { ScanResult } from '../../src/shared/types';
import { getAppDataDir } from './configStore';

export interface ZstdHashCacheEntry {
  size: number;
  mtimeMs: number;
  hashes: string[];
  title?: string;
}

export type ZstdHashCacheMap = Record<string, ZstdHashCacheEntry>;

function getSnapshotCachePath(): string {
  return path.join(getAppDataDir(), 'scan-cache.json');
}

function getZstdCachePath(): string {
  return path.join(getAppDataDir(), 'zstd-hash-cache.json');
}

async function atomicWrite(targetPath: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp`;
  await fs.promises.writeFile(tmp, content, 'utf8');
  await fs.promises.rename(tmp, targetPath);
}

export async function loadScanSnapshot(): Promise<ScanResult | null> {
  try {
    const raw = await fs.promises.readFile(getSnapshotCachePath(), 'utf8');
    const parsed = JSON.parse(raw) as ScanResult;
    if (!parsed || !Array.isArray(parsed.items) || !parsed.agents) return null;
    return { ...parsed, scanStage: 'cached' };
  } catch {
    return null;
  }
}

export async function saveScanSnapshot(result: ScanResult): Promise<void> {
  try {
    await atomicWrite(getSnapshotCachePath(), JSON.stringify(result));
  } catch {
    // Non-fatal
  }
}

export async function loadZstdHashCache(): Promise<ZstdHashCacheMap> {
  try {
    const raw = await fs.promises.readFile(getZstdCachePath(), 'utf8');
    const parsed = JSON.parse(raw) as ZstdHashCacheMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveZstdHashCache(cache: ZstdHashCacheMap): Promise<void> {
  try {
    await atomicWrite(getZstdCachePath(), JSON.stringify(cache));
  } catch {
    // Non-fatal
  }
}

export async function clearAllScanCaches(): Promise<void> {
  await Promise.all([
    fs.promises.unlink(getSnapshotCachePath()).catch(() => {}),
    fs.promises.unlink(getZstdCachePath()).catch(() => {}),
  ]);
}
