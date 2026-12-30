import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nativeImage } from 'electron';
import type { PreviewPayload } from '../../src/shared/types';
import { detectImageMimeFromBuffer, isInsideAllowedRoots, isSensitivePath } from '../scanners/fsUtils';
import { loadConfigSync } from './configStore';

const MAX_FULL_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
const TEXT_SNIPPET_BYTES = 8 * 1024; // 8 KB
const MAX_CACHE_ENTRIES = 200;

const thumbCache = new Map<string, PreviewPayload>();

function getAllowedRoots(): string[] {
  const home = os.homedir();
  const custom = loadConfigSync().customWorkspaces.map((c) => c.path);
  return [
    path.join(home, '.dsh'),
    path.join(home, '.gemini', 'antigravity'),
    path.join(home, '.codex'),
    path.join(home, 'AppData', 'Local', 'antigravity-updater'),
    ...custom,
  ];
}

function setLruCache(key: string, value: PreviewPayload): void {
  if (thumbCache.has(key)) thumbCache.delete(key);
  thumbCache.set(key, value);
  if (thumbCache.size > MAX_CACHE_ENTRIES) {
    const firstKey = thumbCache.keys().next().value;
    if (firstKey) thumbCache.delete(firstKey);
  }
}

export async function getFilePreview(
  filePath: string,
  mode: 'thumb' | 'full',
): Promise<PreviewPayload> {
  if (!filePath || typeof filePath !== 'string') {
    return { kind: 'error', message: '无效文件路径' };
  }

  const allowedRoots = getAllowedRoots();
  if (!isInsideAllowedRoots(filePath, allowedRoots)) {
    return { kind: 'error', message: '路径超出只读允许范围' };
  }
  if (isSensitivePath(filePath)) {
    return { kind: 'error', message: '敏感凭据/配置已硬锁定，禁止预览内容' };
  }

  const cacheKey = `${mode}:${filePath}`;
  if (mode === 'thumb' && thumbCache.has(cacheKey)) {
    const hit = thumbCache.get(cacheKey)!;
    setLruCache(cacheKey, hit);
    return hit;
  }

  let stat: fs.Stats;
  let realPath: string;
  try {
    const lstat = await fs.promises.lstat(filePath);
    if (lstat.isSymbolicLink()) {
      return { kind: 'error', message: '禁止预览符号链接文件' };
    }
    realPath = await fs.promises.realpath(filePath);
    if (!isInsideAllowedRoots(realPath, allowedRoots) || isSensitivePath(realPath)) {
      return { kind: 'error', message: '文件真实路径超出允许范围或命中保护名单' };
    }
    stat = lstat;
  } catch {
    return { kind: 'none', message: '文件不存在或无法读取' };
  }

  if (stat.isDirectory()) {
    if (mode !== 'full') {
      return { kind: 'none', message: '目录条目无单文件预览' };
    }
    try {
      const entries = await fs.promises.readdir(filePath, { withFileTypes: true });
      let subDirs = 0;
      let subFiles = 0;
      const list: Array<{ name: string; isDir: boolean; sizeBytes: number }> = [];
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(filePath, e.name);
        if (isSensitivePath(full)) continue;
        if (e.isDirectory()) {
          subDirs += 1;
          list.push({ name: e.name, isDir: true, sizeBytes: 0 });
        } else if (e.isFile()) {
          subFiles += 1;
          const st = await fs.promises.stat(full).catch(() => null);
          list.push({ name: e.name, isDir: false, sizeBytes: st?.size ?? 0 });
        }
      }
      list.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        if (!a.isDir && b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes;
        return a.name.localeCompare(b.name, 'zh-CN');
      });

      // Collect up to 6 small image thumbnails inside directory (depth <= 2) for conversation/artifact previews
      const dirImages: Array<{ name: string; path: string; dataUrl: string }> = [];
      const scanImgs = async (dir: string, depth: number) => {
        if (depth > 2 || dirImages.length >= 6) return;
        let sub: fs.Dirent[];
        try {
          sub = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of sub) {
          if (dirImages.length >= 6) return;
          if (e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (isSensitivePath(full)) continue;
          if (e.isDirectory()) {
            await scanImgs(full, depth + 1);
          } else if (e.isFile() && /\.(png|jpe?g|webp|gif)$/i.test(e.name)) {
            const st = await fs.promises.stat(full).catch(() => null);
            if (!st || st.size === 0 || st.size > MAX_FULL_IMAGE_BYTES) continue;
            try {
              const rawBuf = await fs.promises.readFile(full);
              const mimeType = detectImageMimeFromBuffer(rawBuf.subarray(0, 16));
              if (!mimeType) continue;
              const img = nativeImage.createFromBuffer(rawBuf);
              if (!img.isEmpty()) {
                const sz = img.getSize();
                const resized = sz.width > 240 ? img.resize({ width: 240 }) : img;
                const pngBuf = resized.toPNG();
                if (pngBuf.length > 0) {
                  dirImages.push({
                    name: e.name,
                    path: full,
                    dataUrl: `data:image/png;base64,${pngBuf.toString('base64')}`,
                  });
                }
              } else if (rawBuf.length <= 1024 * 1024) {
                dirImages.push({
                  name: e.name,
                  path: full,
                  dataUrl: `data:${mimeType};base64,${rawBuf.toString('base64')}`,
                });
              }
            } catch {
              // ignore broken image
            }
          }
        }
      };
      await scanImgs(filePath, 0);

      const maxEntries = 25;
      return {
        kind: 'dir',
        dirEntries: list.slice(0, maxEntries),
        dirSummary: { subDirs, subFiles, truncated: list.length > maxEntries },
        dirImages: dirImages.length > 0 ? dirImages : undefined,
      };
    } catch {
      return { kind: 'error', message: '读取目录明细失败' };
    }
  }

  // Detect image by magic bytes
  let headerBuf = Buffer.alloc(16);
  try {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const { bytesRead } = await fh.read(headerBuf, 0, 16, 0);
      headerBuf = headerBuf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    return { kind: 'error', message: '读取文件头失败' };
  }

  const mime = detectImageMimeFromBuffer(headerBuf);
  if (mime) {
    if (stat.size > MAX_FULL_IMAGE_BYTES) {
      return { kind: 'none', message: `图片超过 ${MAX_FULL_IMAGE_BYTES / (1024 * 1024)} MB 预览上限` };
    }
    try {
      const rawBuf = await fs.promises.readFile(filePath);
      const img = nativeImage.createFromBuffer(rawBuf);
      if (img.isEmpty()) {
        // Fallback: direct base64 data URL (e.g., WEBP if nativeImage can't decode)
        const payload: PreviewPayload = {
          kind: 'image',
          mime,
          dataUrl: `data:${mime};base64,${rawBuf.toString('base64')}`,
        };
        if (mode === 'thumb') setLruCache(cacheKey, payload);
        return payload;
      }

      const size = img.getSize();
      if (mode === 'thumb') {
        const resized = size.width > 320 ? img.resize({ width: 320 }) : img;
        const pngBuf = !resized.isEmpty() ? resized.toPNG() : Buffer.alloc(0);
        if (pngBuf.length > 0) {
          const payload: PreviewPayload = {
            kind: 'image',
            mime: 'image/png',
            width: size.width,
            height: size.height,
            dataUrl: `data:image/png;base64,${pngBuf.toString('base64')}`,
          };
          setLruCache(cacheKey, payload);
          return payload;
        }
        if (rawBuf.length <= 2 * 1024 * 1024) {
          const fallback: PreviewPayload = {
            kind: 'image',
            mime,
            width: size.width,
            height: size.height,
            dataUrl: `data:${mime};base64,${rawBuf.toString('base64')}`,
          };
          setLruCache(cacheKey, fallback);
          return fallback;
        }
        return { kind: 'none', message: '图片缩略图生成失败' };
      }

      return {
        kind: 'image',
        mime,
        width: size.width,
        height: size.height,
        dataUrl: `data:${mime};base64,${rawBuf.toString('base64')}`,
      };
    } catch {
      return { kind: 'error', message: '图片解码失败' };
    }
  }

  // Only allow text snippet for non-thumb mode and known safe text extensions
  const ext = path.extname(filePath).toLowerCase();
  const isTextExt = ['.json', '.jsonl', '.md', '.txt', '.log', '.toml', '.yaml', '.yml'].includes(ext);
  if (mode === 'full' && isTextExt && stat.size <= MAX_TEXT_BYTES) {
    try {
      const fh = await fs.promises.open(filePath, 'r');
      try {
        const readLen = Math.min(stat.size, TEXT_SNIPPET_BYTES);
        const buf = Buffer.alloc(readLen);
        await fh.read(buf, 0, readLen, 0);
        return {
          kind: 'text',
          textSnippet: buf.toString('utf8'),
          truncated: stat.size > TEXT_SNIPPET_BYTES,
        };
      } finally {
        await fh.close();
      }
    } catch {
      return { kind: 'error', message: '文本预览读取失败' };
    }
  }

  return { kind: 'none', message: '该文件类型暂不支持内联预览' };
}
