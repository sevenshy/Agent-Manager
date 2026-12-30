import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function makeStableId(prefix: string, uniqueKey: string): string {
  const hash = crypto.createHash('sha1').update(uniqueKey).digest('hex').slice(0, 16);
  return `${prefix}-${hash}`;
}

export interface WalkFileEntry {
  fullPath: string;
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findMatchingChildDirs(
  parentDir: string,
  pattern: RegExp,
): Promise<string[]> {
  const matched: string[] = [];
  if (!(await pathExists(parentDir))) return matched;
  try {
    const entries = await fs.promises.readdir(parentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (pattern.test(entry.name)) {
        matched.push(path.join(parentDir, entry.name));
      }
    }
    matched.sort((a, b) => a.localeCompare(b));
  } catch {
    // ignore unreadable parent directory
  }
  return matched;
}

type ScanActivityHook = (currentDir: string, filesDelta: number, bytesDelta: number) => void;
let activeScanHook: ScanActivityHook | null = null;
let activeSeenFiles: Set<string> | null = null;

export function setScanActivityHook(hook: ScanActivityHook | null): void {
  activeScanHook = hook;
  activeSeenFiles = hook ? new Set<string>() : null;
}

function reportScanActivity(currentDir: string, filesDelta: number, bytesDelta: number): void {
  if (!activeScanHook || filesDelta <= 0) return;
  try {
    activeScanHook(currentDir, filesDelta, bytesDelta);
  } catch {
    // 忽略进度回调异常
  }
}

export async function walkDirectoryFiles(
  rootDir: string,
  options?: { maxDepth?: number; maxFiles?: number },
): Promise<WalkFileEntry[]> {
  const maxDepth = options?.maxDepth ?? 16;
  const maxFiles = options?.maxFiles ?? 50000;
  const results: WalkFileEntry[] = [];

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    let localCount = 0;
    let localBytes = 0;
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.promises.stat(fullPath);
          results.push({
            fullPath,
            relPath: path.relative(rootDir, fullPath),
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
          });
          if (activeSeenFiles) {
            const normKey = path.resolve(fullPath).toLowerCase();
            if (!activeSeenFiles.has(normKey)) {
              activeSeenFiles.add(normKey);
              localCount += 1;
              localBytes += stat.size;
            }
          } else {
            localCount += 1;
            localBytes += stat.size;
          }
        } catch {
          // Ignore unreadable files
        }
      }
    }
    if (localCount > 0) reportScanActivity(currentDir, localCount, localBytes);
  }

  if (await pathExists(rootDir)) {
    await walk(rootDir, 0);
  }
  return results;
}

export async function getDirStats(
  dirPath: string,
  options?: { maxDepth?: number; maxFiles?: number },
): Promise<{ totalBytes: number; fileCount: number }> {
  const maxDepth = options?.maxDepth ?? 24;
  const maxFiles = options?.maxFiles ?? 500000;
  let totalBytes = 0;
  let fileCount = 0;

  async function walkCount(currentDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || fileCount >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    let localCount = 0;
    let localBytes = 0;
    for (const entry of entries) {
      if (fileCount >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walkCount(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.promises.stat(fullPath);
          totalBytes += stat.size;
          fileCount += 1;
          if (activeSeenFiles) {
            const normKey = path.resolve(fullPath).toLowerCase();
            if (!activeSeenFiles.has(normKey)) {
              activeSeenFiles.add(normKey);
              localCount += 1;
              localBytes += stat.size;
            }
          } else {
            localCount += 1;
            localBytes += stat.size;
          }
        } catch {
          // Ignore unreadable files
        }
      }
    }
    if (localCount > 0) reportScanActivity(currentDir, localCount, localBytes);
  }

  if (await pathExists(dirPath)) {
    await walkCount(dirPath, 0);
  }
  return { totalBytes, fileCount };
}

export function detectImageMimeFromBuffer(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF8
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return 'image/gif';
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export async function isImageFileByMagic(filePath: string): Promise<boolean> {
  return (await detectImageFormatShort(filePath)) !== null;
}

export async function detectImageFormatShort(
  filePath: string,
): Promise<'PNG' | 'JPG' | 'WEBP' | 'GIF' | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    if (bytesRead < 12) return null;
    const mime = detectImageMimeFromBuffer(buf.subarray(0, bytesRead));
    if (mime === 'image/png') return 'PNG';
    if (mime === 'image/jpeg') return 'JPG';
    if (mime === 'image/webp') return 'WEBP';
    if (mime === 'image/gif') return 'GIF';
    return null;
  } catch {
    return null;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

export function isImageExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext);
}

const SENSITIVE_NAME_PATTERNS = [
  /^\.credentials\.yaml$/i,
  /^agent-bridge\.json$/i,
  /\.key$/i,
  /\.pem$/i,
  /secret/i,
  /token/i,
];

export function isSensitivePath(filePath: string): boolean {
  const base = path.basename(filePath);
  return SENSITIVE_NAME_PATTERNS.some((re) => re.test(base));
}

export function isInsideAllowedRoots(targetPath: string, allowedRoots: string[]): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const resolved = path.resolve(targetPath).toLowerCase();
  return allowedRoots.some((root) => {
    if (!root || typeof root !== 'string' || !root.trim()) return false;
    const resolvedRoot = path.resolve(root).toLowerCase();
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    return resolved === resolvedRoot || resolved.startsWith(prefix);
  });
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const LONG_HEX_PATTERN = /[0-9a-f]{12,}/i;
const LONG_MIXED_TOKEN_PATTERN = /(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{16,}/;

function extractShortDate(rawName: string, mtimeMs?: number): string {
  const m = rawName.match(/(?:^|[^0-9])(20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?:[^0-9]|$)/);
  if (m) return `${m[2]}-${m[3]}`;
  if (mtimeMs && mtimeMs > 0) {
    const d = new Date(mtimeMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  return '';
}

function appendDate(label: string, dateLabel: string): string {
  return dateLabel ? `${label} (${dateLabel})` : label;
}

function extToFriendlyLabel(ext: string, fallback = '数据文件'): string {
  const lower = ext.toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(lower)) return '图片文件';
  if (['.exe', '.msi', '.nupkg'].includes(lower)) return '升级安装包';
  if (lower === '.json') return 'JSON 数据文件';
  if (lower === '.jsonl') return '对话日志文件';
  if (lower === '.md') return '文档文件';
  if (lower === '.log') return '日志文件';
  if (['.zip', '.7z', '.rar', '.tar', '.gz'].includes(lower)) return '压缩归档包';
  return fallback;
}

export function humanizeFileNameForCard(
  rawName: string,
  mtimeMs?: number,
  roleHint?: string,
): string {
  const base = path.basename(rawName);
  const dateLabel = extractShortDate(base, mtimeMs);

  // 1) 冗长 .bak 备份后缀，如 index.js.bak_20261129.bak-copy
  const bakIdx = base.search(/\.bak(?:[-_.]|$)/i);
  if (bakIdx > 0) {
    const mainName = base.slice(0, bakIdx).trim();
    if (mainName && !UUID_PATTERN.test(mainName) && !LONG_HEX_PATTERN.test(mainName)) {
      return appendDate(`${mainName} 历史副本`, dateLabel);
    }
  }

  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;

  // 2) UUID 命名文件
  if (UUID_PATTERN.test(base)) {
    if (/^(session|conv|chat|thread)/i.test(stem)) {
      return appendDate('对话备份文件', dateLabel);
    }
    return appendDate(extToFriendlyLabel(ext, roleHint || '数据文件'), dateLabel);
  }

  // 3) 长十六进制哈希或无意义混合字母数字串
  if (LONG_HEX_PATTERN.test(stem) || LONG_MIXED_TOKEN_PATTERN.test(stem)) {
    const cleaned = stem
      .replace(new RegExp(LONG_HEX_PATTERN.source, 'gi'), '')
      .replace(new RegExp(LONG_MIXED_TOKEN_PATTERN.source, 'g'), '')
      .replace(/[-_.\s]{2,}/g, ' ')
      .replace(/^[-_.\s]+|[-_.\s]+$/g, '');
    if (cleaned.length < 3) {
      return appendDate(extToFriendlyLabel(ext, roleHint || '数据文件'), dateLabel);
    }
    return appendDate(`${cleaned}${ext}`, dateLabel);
  }

  // 4) 普通可读文件名：将末尾纯 8 位日期简化为 (MM-DD)
  const dateTail = stem.match(/[-_](20\d{2})(\d{2})(\d{2})$/);
  if (dateTail) {
    const cleanStem = stem.slice(0, dateTail.index);
    return `${cleanStem}${ext} (${dateTail[2]}-${dateTail[3]})`;
  }

  return base;
}

export function sanitizeCardTitle(title: string, mtimeMs?: number): string {
  if (!UUID_PATTERN.test(title) && !LONG_HEX_PATTERN.test(title)) {
    return title;
  }
  const dateLabel = extractShortDate(title, mtimeMs);
  const cleaned = title
    .replace(new RegExp(UUID_PATTERN.source, 'gi'), dateLabel ? `(${dateLabel})` : '')
    .replace(new RegExp(LONG_HEX_PATTERN.source, 'gi'), '')
    .replace(/\s{2,}/g, ' ')
    .replace(/·\s*$/, '')
    .trim();
  return cleaned || appendDate('文件记录', dateLabel);
}
