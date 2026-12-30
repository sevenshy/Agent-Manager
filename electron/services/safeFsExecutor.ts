import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  QuarantineBatch,
  QuarantineItemRecord,
  QuarantineMoveRequest,
  QuarantineMoveResult,
  QuarantinePurgeResult,
  QuarantineRestoreResult,
} from '../../src/shared/types';
import { isInsideAllowedRoots, pathExists } from '../scanners/fsUtils';
import { getAuditLogPath, getQuarantineDir, loadConfigSync } from './configStore';

export interface ExecutorOptions {
  quarantineRoot?: string;
  auditLogPath?: string;
  allowedSourceRoots?: string[];
}

const runtimeAllowedSourceRoots = new Set<string>();

function isSafeAllowedRootCandidate(dirPath: string): boolean {
  if (!dirPath || typeof dirPath !== 'string') return false;
  const resolved = path.resolve(dirPath);
  if (isDriveRoot(resolved)) return false;
  const home = path.resolve(os.homedir()).toLowerCase();
  if (resolved.toLowerCase() === home) return false;
  const lower = resolved.toLowerCase();
  if (PROTECTED_PATH_FRAGMENTS.some((frag) => lower.includes(frag))) return false;
  return true;
}

export function setRuntimeAllowedSourceRoots(roots: string[]): void {
  runtimeAllowedSourceRoots.clear();
  for (const r of roots) {
    if (isSafeAllowedRootCandidate(r)) {
      runtimeAllowedSourceRoots.add(path.resolve(r));
    }
  }
}

function getDetectedUpdaterRoots(): string[] {
  const localAppData = path.join(os.homedir(), 'AppData', 'Local');
  const out: string[] = [];
  try {
    const entries = fs.readdirSync(localAppData, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (/^(?:@deepseek-ai)?(?:dsh|deepseek).*updater$/i.test(e.name)) {
        out.push(path.join(localAppData, e.name));
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return out;
}

export function getDefaultAllowedSourceRoots(): string[] {
  const home = os.homedir();
  const custom = loadConfigSync()
    .customWorkspaces.filter((c) => c.kind !== 'protected_dir' && c.kind !== 'tool_root')
    .map((c) => c.path);
  return [
    path.join(home, '.dsh'),
    path.join(home, '.gemini', 'antigravity'),
    path.join(home, '.codex'),
    path.join(home, 'AppData', 'Local', 'antigravity-updater'),
    ...getDetectedUpdaterRoots(),
    ...custom,
    ...runtimeAllowedSourceRoots,
  ];
}

const PROTECTED_BASENAMES = new Set([
  '.credentials.yaml',
  'agent-bridge.json',
  'workspace.json',
  'config.toml',
  'logs_2.sqlite',
]);

const RULE_BASENAMES = new Set([
  'agents.md',
  'agents.local.md',
  'claude.md',
  'gemini.md',
]);

function isWorkspaceRuleBackupCopy(lowerPath: string, base: string): boolean {
  if (!RULE_BASENAMES.has(base)) return false;
  // 绝不放行任何核心配置目录下的规则文件
  if (
    lowerPath.includes('\\.gemini\\config\\') ||
    lowerPath.includes('\\.dsh\\') ||
    lowerPath.includes('\\.codex\\')
  ) {
    return false;
  }
  return lowerPath.includes('\\备份\\') || lowerPath.includes('\\backup\\') || lowerPath.includes('\\backups\\');
}

const PROTECTED_PATH_FRAGMENTS = [
  '\\dsh-runtimes\\',
  '\\skills\\',
  '\\dsh_skill\\',
  '\\dsh_plugins\\',
  '\\knowledge\\',
  '\\.codex\\.tmp\\',
  '\\.gemini\\antigravity\\conversations\\',
  '\\.gemini\\config\\',
  '\\交付物\\',
  '\\规则\\',
];

function isDriveRoot(p: string): boolean {
  const resolved = path.resolve(p);
  return /^[a-zA-Z]:\\?$/.test(resolved);
}

let quarantineOpChain: Promise<unknown> = Promise.resolve();

function withQuarantineLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = quarantineOpChain.then(fn, fn);
  quarantineOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function findNearestExistingAncestor(targetPath: string): string | null {
  let cursor = path.dirname(path.resolve(targetPath));
  while (true) {
    try {
      if (fs.existsSync(cursor)) return cursor;
    } catch {
      return null;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

export function isForbiddenDeletePath(targetPath: string, allowedSourceRoots?: string[]): boolean {
  if (!targetPath || typeof targetPath !== 'string') return true;
  const resolved = path.resolve(targetPath);
  if (isDriveRoot(resolved)) return true;

  const roots = allowedSourceRoots ?? getDefaultAllowedSourceRoots();
  if (!isInsideAllowedRoots(resolved, roots)) return true;

  const lower = resolved.toLowerCase();
  const base = path.basename(lower);
  if (PROTECTED_BASENAMES.has(base)) return true;
  if (RULE_BASENAMES.has(base) && !isWorkspaceRuleBackupCopy(lower, base)) return true;
  if (base.endsWith('.db') && lower.includes('\\conversations\\')) return true;
  if (lower.endsWith('\\.codex\\.tmp') || lower.endsWith('\\.gemini\\antigravity\\conversations')) {
    return true;
  }
  if (PROTECTED_PATH_FRAGMENTS.some((frag) => lower.includes(frag))) return true;

  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) return true;
    // 校验真实路径（防止祖先目录含 Windows junction/符号链接逃出允许根目录）
    const realTarget = fs.realpathSync(resolved);
    if (!isInsideAllowedRoots(realTarget, roots)) return true;
  } catch {
    // 路径尚不存在时，向上回溯最近已存在的祖先目录并校验其真实路径
    const ancestor = findNearestExistingAncestor(resolved);
    if (ancestor) {
      try {
        const ancestorReal = fs.realpathSync(ancestor);
        if (!isInsideAllowedRoots(ancestorReal, roots)) return true;
      } catch {
        return true;
      }
    }
  }

  return false;
}

function isSafeRestoreTargetPath(targetPath: string, allowedSourceRoots?: string[]): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const resolved = path.resolve(targetPath);
  if (isDriveRoot(resolved)) return false;
  const lower = resolved.toLowerCase();
  const home = path.resolve(os.homedir()).toLowerCase();
  if (lower === home) return false;

  const winDir = path.resolve(process.env.WINDIR || 'C:\\Windows').toLowerCase();
  if (lower === winDir || lower.startsWith(winDir + path.sep)) return false;
  for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (!pf) continue;
    const pfLow = path.resolve(pf).toLowerCase();
    if (lower === pfLow || lower.startsWith(pfLow + path.sep)) return false;
  }

  const base = path.basename(lower);
  if (PROTECTED_BASENAMES.has(base)) return false;
  if (RULE_BASENAMES.has(base) && !isWorkspaceRuleBackupCopy(lower, base)) return false;
  if (base.endsWith('.db') && lower.includes('\\conversations\\')) return false;
  if (lower.endsWith('\\.codex\\.tmp') || lower.endsWith('\\.gemini\\antigravity\\conversations')) {
    return false;
  }
  if (PROTECTED_PATH_FRAGMENTS.some((frag) => lower.includes(frag))) return false;

  // 若调用方显式传入 allowedSourceRoots（如隔离测试场景），仍严格校验边界
  if (allowedSourceRoots && !isInsideAllowedRoots(resolved, allowedSourceRoots)) {
    return false;
  }

  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) return false;
  } catch {
    // target does not exist yet
  }
  const ancestor = findNearestExistingAncestor(resolved);
  if (ancestor) {
    try {
      const aStat = fs.lstatSync(ancestor);
      if (aStat.isSymbolicLink()) return false;
      if (allowedSourceRoots) {
        const aReal = fs.realpathSync(ancestor);
        if (!isInsideAllowedRoots(aReal, allowedSourceRoots)) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function appendAudit(auditLogPath: string, entry: Record<string, unknown>): Promise<void> {
  try {
    await fs.promises.mkdir(path.dirname(auditLogPath), { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
    await fs.promises.appendFile(auditLogPath, line, 'utf8');
  } catch {
    // Audit write failure should not corrupt completed operations
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, JSON.stringify(data, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
    });
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function makeBatchId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `${datePart}_${rand}`;
}

export function resolveQuarantineConfig(opts?: ExecutorOptions) {
  return {
    quarantineRoot: opts?.quarantineRoot ?? getQuarantineDir(),
    auditLogPath: opts?.auditLogPath ?? getAuditLogPath(),
    allowedSourceRoots: opts?.allowedSourceRoots ?? getDefaultAllowedSourceRoots(),
  };
}

const MAX_DIR_QUARANTINE_FILES = 5000;

async function computeDirDigest(
  dirPath: string,
): Promise<{ hash: string; sizeBytes: number; fileCount: number }> {
  const entries: Array<{ rel: string; full: string; size: number }> = [];
  const walk = async (cur: string, relBase: string) => {
    const list = await fs.promises.readdir(cur, { withFileTypes: true });
    for (const d of list) {
      if (d.isSymbolicLink()) {
        throw new Error('目录内包含符号链接，出于安全考虑跳过自动隔离或还原');
      }
      const full = path.join(cur, d.name);
      const rel = relBase ? `${relBase}/${d.name}` : d.name;
      if (d.isDirectory()) {
        await walk(full, rel);
      } else if (d.isFile()) {
        const st = await fs.promises.lstat(full);
        entries.push({ rel, full, size: st.size });
        if (entries.length > MAX_DIR_QUARANTINE_FILES) {
          throw new Error(`目录内文件超过 ${MAX_DIR_QUARANTINE_FILES} 个，为安全起见跳过自动隔离`);
        }
      }
    }
  };
  await walk(dirPath, '');
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  const combined = crypto.createHash('sha256');
  let sizeBytes = 0;
  for (const e of entries) {
    const fh = await computeFileSha256(e.full);
    combined.update(`${e.rel}:${e.size}:${fh}\n`);
    sizeBytes += e.size;
  }
  return { hash: combined.digest('hex'), sizeBytes, fileCount: entries.length };
}

export async function moveToQuarantine(
  items: QuarantineMoveRequest[],
  opts?: ExecutorOptions,
): Promise<QuarantineMoveResult> {
  return withQuarantineLock(() => moveToQuarantineInner(items, opts));
}

async function moveToQuarantineInner(
  items: QuarantineMoveRequest[],
  opts?: ExecutorOptions,
): Promise<QuarantineMoveResult> {
  const { quarantineRoot, auditLogPath, allowedSourceRoots } = resolveQuarantineConfig(opts);
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, movedCount: 0, movedBytes: 0, failures: [{ path: '', reason: '未提供待隔离项目' }] };
  }

  const batchId = makeBatchId();
  const batchDir = path.join(quarantineRoot, batchId);
  const payloadDir = path.join(batchDir, 'payload');
  const manifestPath = path.join(batchDir, 'manifest.json');

  const records: QuarantineItemRecord[] = [];
  const failures: Array<{ path: string; reason: string }> = [];
  let movedBytes = 0;

  for (const req of items) {
    const allowedRisk = req.riskLevel === 'low' || req.riskLevel === 'medium';
    if (!allowedRisk || req.deleteChannel === 'blocked') {
      failures.push({ path: req.path, reason: '受保护或锁定项禁止移入隔离区' });
      continue;
    }

    const srcPath = path.resolve(req.path);
    if (isForbiddenDeletePath(srcPath, allowedSourceRoots)) {
      failures.push({ path: req.path, reason: '命中硬编码安全保护黑名单或超出允许范围' });
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(srcPath);
    } catch {
      failures.push({ path: req.path, reason: '源文件不存在或无法读取' });
      continue;
    }

    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
      failures.push({ path: req.path, reason: '跳过符号链接或不支持的特殊文件类型' });
      continue;
    }

    const isDir = stat.isDirectory();
    const itemId = crypto.randomBytes(6).toString('hex');
    const payloadRelPath = path.join('payload', itemId);
    const destPath = path.join(batchDir, payloadRelPath);
    let payloadCreated = false;
    let pushedToManifest = false;
    let deletingSource = false;

    const rollbackRecord = async () => {
      if (pushedToManifest) {
        records.pop();
        pushedToManifest = false;
        if (records.length === 0) {
          await fs.promises.rm(batchDir, { recursive: true, force: true }).catch(() => {});
        } else {
          const rollbackManifest: QuarantineBatch = {
            batchId,
            createdAt: records[0].movedAt,
            activeCount: records.filter((i) => i.status === 'quarantined').length,
            totalActiveBytes: records
              .filter((i) => i.status === 'quarantined')
              .reduce((s, i) => s + i.sizeBytes, 0),
            items: [...records],
          };
          await atomicWriteJson(manifestPath, rollbackManifest).catch(() => {});
        }
      }
    };

    try {
      await fs.promises.mkdir(payloadDir, { recursive: true });
      let srcHash = '';
      let itemSize = stat.size;

      if (isDir) {
        const srcDigest = await computeDirDigest(srcPath);
        srcHash = srcDigest.hash;
        itemSize = srcDigest.sizeBytes;
        payloadCreated = true;
        await fs.promises.cp(srcPath, destPath, { recursive: true, preserveTimestamps: true });
        const destDigest = await computeDirDigest(destPath);
        if (srcHash !== destDigest.hash) {
          await fs.promises.rm(destPath, { recursive: true, force: true }).catch(() => {});
          payloadCreated = false;
          failures.push({ path: req.path, reason: '目录跨盘复制校验 SHA-256 不一致，已中止并保留原目录' });
          continue;
        }
      } else {
        // Step 1: Hash source
        srcHash = await computeFileSha256(srcPath);

        // Step 2: Copy to quarantine
        payloadCreated = true;
        await fs.promises.copyFile(srcPath, destPath);

        // Step 3: Verify destination SHA-256 matches source
        const destHash = await computeFileSha256(destPath);
        if (srcHash !== destHash) {
          await fs.promises.unlink(destPath).catch(() => {});
          payloadCreated = false;
          failures.push({ path: req.path, reason: '跨盘复制校验 SHA-256 不一致，已中止并保留原文件' });
          continue;
        }
      }

      // Step 4: Commit manifest atomically BEFORE deleting source
      const record: QuarantineItemRecord = {
        itemId,
        batchId,
        agent: req.agent,
        name: req.name,
        category: req.category,
        origPath: srcPath,
        payloadRelPath,
        sizeBytes: itemSize,
        sha256: srcHash,
        isDir: isDir || undefined,
        riskLevel: req.riskLevel,
        reason: req.evidence,
        movedAt: Date.now(),
        status: 'quarantined',
      };

      const nextManifest: QuarantineBatch = {
        batchId,
        createdAt: records.length === 0 ? Date.now() : records[0].movedAt,
        totalActiveBytes: 0,
        activeCount: 0,
        items: [...records, record],
      };
      nextManifest.activeCount = nextManifest.items.filter((i) => i.status === 'quarantined').length;
      nextManifest.totalActiveBytes = nextManifest.items
        .filter((i) => i.status === 'quarantined')
        .reduce((s, i) => s + i.sizeBytes, 0);

      await atomicWriteJson(manifestPath, nextManifest);
      records.push(record);
      pushedToManifest = true;

      // Step 5: 删源前复核并发修改竞态（单文件重算 SHA-256），确保源未被其他进程改动
      if (isDir) {
        const recheckDigest = await computeDirDigest(srcPath);
        if (recheckDigest.hash !== srcHash) {
          await fs.promises.rm(destPath, { recursive: true, force: true }).catch(() => {});
          payloadCreated = false;
          await rollbackRecord();
          failures.push({
            path: req.path,
            reason: '目录在复制期间被其他程序修改，已中止并保留原目录',
          });
          continue;
        }
      } else {
        const recheckHash = await computeFileSha256(srcPath);
        if (recheckHash !== srcHash) {
          await fs.promises.unlink(destPath).catch(() => {});
          payloadCreated = false;
          await rollbackRecord();
          failures.push({
            path: req.path,
            reason: '文件在复制期间被其他程序修改，已中止并保留原文件',
          });
          continue;
        }
      }

      // Step 6: Remove source only after manifest is safely committed AND source unchanged.
      // Once deletion starts, do NOT delete the quarantine backup or roll back the manifest on failure.
      deletingSource = true;
      if (isDir) {
        await fs.promises.rm(srcPath, { recursive: true, force: true });
      } else {
        await fs.promises.unlink(srcPath);
      }
      movedBytes += itemSize;

      await appendAudit(auditLogPath, {
        action: 'quarantine_move',
        batchId,
        itemId,
        agent: req.agent,
        origPath: srcPath,
        sizeBytes: itemSize,
        isDir,
        sha256: srcHash,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '跨盘隔离事务失败';
      if (deletingSource) {
        failures.push({
          path: req.path,
          reason: `删除源文件/目录未完全完成（可能被其他程序占用）：${errMsg}；隔离区已保留完整副本，可前往隔离区一键还原`,
        });
      } else {
        if (payloadCreated) {
          if (isDir) {
            await fs.promises.rm(destPath, { recursive: true, force: true }).catch(() => {});
          } else {
            await fs.promises.unlink(destPath).catch(() => {});
          }
        }
        await rollbackRecord();
        failures.push({
          path: req.path,
          reason: errMsg,
        });
      }
    }
  }

  return {
    ok: records.length > 0 && failures.length === 0,
    batchId: records.length > 0 ? batchId : undefined,
    movedCount: records.length,
    movedBytes,
    failures,
  };
}

export async function listQuarantineBatches(
  opts?: ExecutorOptions,
): Promise<{ rootDir: string; batches: QuarantineBatch[] }> {
  const { quarantineRoot } = resolveQuarantineConfig(opts);
  if (!(await pathExists(quarantineRoot))) {
    return { rootDir: quarantineRoot, batches: [] };
  }

  const batches: QuarantineBatch[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(quarantineRoot, { withFileTypes: true });
  } catch {
    return { rootDir: quarantineRoot, batches: [] };
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const manifestPath = path.join(quarantineRoot, entry.name, 'manifest.json');
    if (!(await pathExists(manifestPath))) continue;
    try {
      const raw = await fs.promises.readFile(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as QuarantineBatch;
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      const activeItems = items.filter((i) => i.status === 'quarantined');
      batches.push({
        batchId: parsed.batchId || entry.name,
        createdAt: parsed.createdAt || 0,
        items,
        activeCount: activeItems.length,
        totalActiveBytes: activeItems.reduce((s, i) => s + i.sizeBytes, 0),
      });
    } catch {
      // skip corrupt manifest
    }
  }

  batches.sort((a, b) => b.createdAt - a.createdAt);
  return { rootDir: quarantineRoot, batches };
}

/**
 * 校验 targetPath 严格落在 rootDir 内，且从 rootDir 到 targetPath 的每一级目录均非符号链接/junction。
 */
async function assertSafeContainedPath(
  targetPath: string,
  rootDir: string,
): Promise<{ ok: boolean; reason?: string }> {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);
  if (!isInsideAllowedRoots(absTarget, [absRoot]) || absTarget === absRoot) {
    return { ok: false, reason: '路径超出隔离区允许范围' };
  }
  let realRoot: string;
  try {
    const rStat = await fs.promises.lstat(absRoot);
    if (rStat.isSymbolicLink()) {
      return { ok: false, reason: '隔离区根目录为符号链接/联结，已拒绝操作' };
    }
    realRoot = await fs.promises.realpath(absRoot);
  } catch {
    return { ok: false, reason: '隔离区根目录不可访问' };
  }

  const rel = path.relative(absRoot, absTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: '相对路径越界' };
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = absRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const st = await fs.promises.lstat(cursor);
      if (st.isSymbolicLink()) {
        return { ok: false, reason: '隔离区路径中检测到符号链接/联结，已拒绝操作' };
      }
    } catch {
      break;
    }
  }

  try {
    const realTarget = await fs.promises.realpath(absTarget);
    if (!isInsideAllowedRoots(realTarget, [realRoot])) {
      return { ok: false, reason: '解析后的真实路径越出隔离区' };
    }
  } catch {
    // 若目标不存在，忽略；父级已通过逐级 lstat 检查
  }
  return { ok: true };
}

export async function restoreQuarantineItem(
  batchId: string,
  itemId: string,
  overwrite = false,
  opts?: ExecutorOptions,
): Promise<QuarantineRestoreResult> {
  return withQuarantineLock(() => restoreQuarantineItemInner(batchId, itemId, overwrite, opts));
}

async function restoreQuarantineItemInner(
  batchId: string,
  itemId: string,
  overwrite = false,
  opts?: ExecutorOptions,
): Promise<QuarantineRestoreResult> {
  const { quarantineRoot, auditLogPath } = resolveQuarantineConfig(opts);
  const batchDir = path.join(quarantineRoot, path.basename(batchId));
  const manifestPath = path.join(batchDir, 'manifest.json');

  const batchCheck = await assertSafeContainedPath(batchDir, quarantineRoot);
  if (!batchCheck.ok) {
    return { ok: false, message: `隔离批次校验未通过：${batchCheck.reason}` };
  }
  if (!(await pathExists(manifestPath))) {
    return { ok: false, message: '未找到对应的隔离批次清单' };
  }

  const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as QuarantineBatch;
  const record = manifest.items.find((i) => i.itemId === itemId);
  if (!record) {
    return { ok: false, message: '清单中未找到该隔离文件' };
  }
  if (record.status !== 'quarantined') {
    return { ok: false, message: `该文件当前状态为 ${record.status}，无法重复还原` };
  }

  // 还原时不依赖易失的内存态 runtimeAllowedSourceRoots；显式传 opts.allowedSourceRoots 时仍严格约束
  if (!isSafeRestoreTargetPath(record.origPath, opts?.allowedSourceRoots)) {
    return {
      ok: false,
      message: '还原目标路径不在允许范围内或命中保护名单，已拒绝还原',
    };
  }
  try {
    const destLstat = await fs.promises.lstat(record.origPath);
    if (destLstat.isSymbolicLink()) {
      return { ok: false, message: '还原目标路径为符号链接，已拒绝还原' };
    }
  } catch {
    // Target does not exist yet, safe to continue
  }

  const payloadRoot = path.join(batchDir, 'payload');
  const payloadPath = path.resolve(batchDir, String(record.payloadRelPath ?? ''));
  const payloadCheck = await assertSafeContainedPath(payloadPath, payloadRoot);
  if (!payloadCheck.ok) {
    return { ok: false, message: `隔离清单 payloadRelPath 校验未通过：${payloadCheck.reason}` };
  }
  if (!(await pathExists(payloadPath))) {
    return { ok: false, message: '隔离区实体文件缺失，无法还原' };
  }

  const isDir = Boolean(record.isDir);
  const payloadHash = isDir
    ? (await computeDirDigest(payloadPath)).hash
    : await computeFileSha256(payloadPath);
  if (payloadHash !== record.sha256) {
    return { ok: false, message: '隔离区内容 SHA-256 校验失败，已拒绝还原以防损坏' };
  }

  if ((await pathExists(record.origPath)) && !overwrite) {
    return { ok: false, conflict: true, message: '原路径已存在同名文件或目录，是否覆盖还原？' };
  }

  try {
    await fs.promises.mkdir(path.dirname(record.origPath), { recursive: true });
    const rand = crypto.randomBytes(6).toString('hex');
    if (isDir) {
      if (overwrite && (await pathExists(record.origPath))) {
        // 原子目录覆盖替换：使用随机排他临时路径，绝不删除已有固定名称邻接目录
        const tmpTarget = `${record.origPath}.am-restore-${rand}`;
        const oldBak = `${record.origPath}.am-bak-${rand}`;
        await fs.promises.cp(payloadPath, tmpTarget, { recursive: true, preserveTimestamps: true });
        const tmpHash = (await computeDirDigest(tmpTarget)).hash;
        if (tmpHash !== record.sha256) {
          await fs.promises.rm(tmpTarget, { recursive: true, force: true }).catch(() => {});
          return { ok: false, message: '还原临时目录校验不一致，已保留原目录' };
        }
        await fs.promises.rename(record.origPath, oldBak);
        try {
          await fs.promises.rename(tmpTarget, record.origPath);
        } catch (swapErr) {
          await fs.promises.rename(oldBak, record.origPath).catch(() => {});
          throw swapErr;
        }
        await fs.promises.rm(oldBak, { recursive: true, force: true }).catch(() => {});
      } else {
        const tmpTarget = `${record.origPath}.am-restore-${rand}`;
        await fs.promises.cp(payloadPath, tmpTarget, { recursive: true, preserveTimestamps: true });
        const tmpHash = (await computeDirDigest(tmpTarget)).hash;
        if (tmpHash !== record.sha256) {
          await fs.promises.rm(tmpTarget, { recursive: true, force: true }).catch(() => {});
          return { ok: false, message: '还原临时目录校验不一致，请检查磁盘空间' };
        }
        try {
          await fs.promises.rename(tmpTarget, record.origPath);
        } catch (renErr) {
          await fs.promises.rm(tmpTarget, { recursive: true, force: true }).catch(() => {});
          throw renErr;
        }
      }
    } else {
      // 单文件原子替换：先复制到随机临时文件并校验 SHA-256，再原子 rename 就位
      const tmpFile = `${record.origPath}.am-restore-${rand}`;
      try {
        await fs.promises.copyFile(payloadPath, tmpFile, fs.constants.COPYFILE_EXCL);
        const restoredHash = await computeFileSha256(tmpFile);
        if (restoredHash !== record.sha256) {
          await fs.promises.rm(tmpFile, { force: true }).catch(() => {});
          return { ok: false, message: '还原临时文件校验不一致，已保留原文件' };
        }
        await fs.promises.rename(tmpFile, record.origPath);
      } catch (fileErr) {
        await fs.promises.rm(tmpFile, { force: true }).catch(() => {});
        throw fileErr;
      }
    }

    record.status = 'restored';
    record.restoredAt = Date.now();
    manifest.activeCount = manifest.items.filter((i) => i.status === 'quarantined').length;
    manifest.totalActiveBytes = manifest.items
      .filter((i) => i.status === 'quarantined')
      .reduce((s, i) => s + i.sizeBytes, 0);
    await atomicWriteJson(manifestPath, manifest);

    // Clean up payload copy after successful restore
    await fs.promises.rm(payloadPath, { recursive: true, force: true }).catch(() => {});

    await appendAudit(auditLogPath, {
      action: 'quarantine_restore',
      batchId,
      itemId,
      origPath: record.origPath,
      sha256: record.sha256,
      overwrite,
    });

    return { ok: true, message: `已校验并原位还原：${record.name}` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '还原文件失败',
    };
  }
}

export async function purgeQuarantine(
  batchId: string,
  itemId?: string,
  opts?: ExecutorOptions,
): Promise<QuarantinePurgeResult> {
  return withQuarantineLock(() => purgeQuarantineInner(batchId, itemId, opts));
}

async function purgeQuarantineInner(
  batchId: string,
  itemId?: string,
  opts?: ExecutorOptions,
): Promise<QuarantinePurgeResult> {
  const { quarantineRoot, auditLogPath } = resolveQuarantineConfig(opts);
  const batchDir = path.join(quarantineRoot, path.basename(batchId));

  const batchSafeCheck = await assertSafeContainedPath(batchDir, quarantineRoot);
  if (!batchSafeCheck.ok) {
    return { ok: false, message: `非法隔离批次路径：${batchSafeCheck.reason}`, purgedCount: 0 };
  }

  if (!(await pathExists(batchDir))) {
    return { ok: false, message: '隔离批次目录不存在', purgedCount: 0 };
  }

  try {
    if (!itemId) {
      // Purge whole batch
      let count = 0;
      const manifestPath = path.join(batchDir, 'manifest.json');
      if (await pathExists(manifestPath)) {
        const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as QuarantineBatch;
        count = manifest.items.filter((i) => i.status === 'quarantined').length;
      }
      await fs.promises.rm(batchDir, { recursive: true, force: true });
      await appendAudit(auditLogPath, { action: 'quarantine_purge_batch', batchId, purgedCount: count });
      return { ok: true, message: `已彻底清空批次 ${batchId}`, purgedCount: count };
    }

    const manifestPath = path.join(batchDir, 'manifest.json');
    const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as QuarantineBatch;
    const record = manifest.items.find((i) => i.itemId === itemId);
    if (!record) {
      return { ok: false, message: '未找到指定隔离项', purgedCount: 0 };
    }

    const payloadRoot = path.join(batchDir, 'payload');
    const payloadPath = path.resolve(batchDir, String(record.payloadRelPath ?? ''));
    const payloadSafeCheck = await assertSafeContainedPath(payloadPath, payloadRoot);
    if (!payloadSafeCheck.ok) {
      return {
        ok: false,
        message: `隔离实体路径校验未通过：${payloadSafeCheck.reason}`,
        purgedCount: 0,
      };
    }
    if (await pathExists(payloadPath)) {
      await fs.promises.rm(payloadPath, { recursive: true, force: true });
    }

    record.status = 'purged';
    record.purgedAt = Date.now();
    manifest.activeCount = manifest.items.filter((i) => i.status === 'quarantined').length;
    manifest.totalActiveBytes = manifest.items
      .filter((i) => i.status === 'quarantined')
      .reduce((s, i) => s + i.sizeBytes, 0);
    await atomicWriteJson(manifestPath, manifest);

    await appendAudit(auditLogPath, { action: 'quarantine_purge_item', batchId, itemId, name: record.name });
    return { ok: true, message: `已彻底删除：${record.name}`, purgedCount: 1 };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '彻底删除失败',
      purgedCount: 0,
    };
  }
}
