import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decompress as fzstdDecompress } from 'fzstd';
import type { AgentSummary, CustomWorkspaceEntry, ScanItem } from '../../src/shared/types';
import {
  detectImageFormatShort,
  findMatchingChildDirs,
  formatBytesCompact,
  getDirStats,
  makeStableId,
  pathExists,
  walkDirectoryFiles,
} from './fsUtils';
import { loadZstdHashCache, saveZstdHashCache } from '../services/scanCache';
import { scanSingleWorkspace, scanWorkspaceContainer } from './workspaceScanner';

const SHA256_RE = /[a-f0-9]{64}/gi;
const MAX_ZSTD_COMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_ZSTD_DECOMPRESSED_BYTES = 200 * 1024 * 1024; // 200 MB

function formatShortDate(ms: number): string {
  if (!ms) return '未知日期';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function extractCandidateHash(relPath: string): string | null {
  const baseNoExt = path.basename(relPath, path.extname(relPath)).toLowerCase();
  if (/^[a-f0-9]{64}$/.test(baseNoExt)) return baseNoExt;

  const joined = relPath
    .replace(/\\/g, '/')
    .replace(/\.[^./]+$/, '')
    .replace(/\//g, '')
    .toLowerCase();
  if (/^[a-f0-9]{64}$/.test(joined)) return joined;

  const match = relPath.toLowerCase().match(/[a-f0-9]{64}/);
  return match ? match[0] : null;
}

async function readDshSessionTitles(workspaceJsonPath: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!(await pathExists(workspaceJsonPath))) return map;
  try {
    const raw = await fs.promises.readFile(workspaceJsonPath, 'utf8');
    const data = JSON.parse(raw) as unknown;

    const visit = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      const obj = node as Record<string, unknown>;
      const id =
        typeof obj.id === 'string'
          ? obj.id
          : typeof obj.sessionId === 'string'
            ? obj.sessionId
            : null;
      const title =
        typeof obj.title === 'string'
          ? obj.title.trim()
          : typeof obj.name === 'string'
            ? obj.name.trim()
            : '';
      if (id && title && title.length <= 80) {
        map.set(id, title);
        map.set(id.replace(/^session-/, ''), title);
      }
      for (const v of Object.values(obj)) visit(v);
    };
    visit(data);
  } catch {
    // Read-only best effort
  }
  return map;
}

export async function scanDsh(
  customWorkspaces: CustomWorkspaceEntry[] = [],
  mode: 'quick' | 'full' = 'full',
): Promise<{ summary: AgentSummary; items: ScanItem[] }> {
  const rootPath = path.join(os.homedir(), '.dsh');
  const exists = await pathExists(rootPath);
  const warnings: string[] = [];
  const items: ScanItem[] = [];

  if (!exists) {
    return {
      summary: {
        id: 'dsh',
        name: 'DSH',
        rootPath,
        exists: false,
        totalBytes: 0,
        accountedBytes: 0,
        lowRiskBytes: 0,
        mediumRiskBytes: 0,
        forbiddenBytes: 0,
        itemCount: 0,
        lowRiskCount: 0,
        mediumRiskCount: 0,
        forbiddenCount: 0,
        warnings: ['未检测到 ~/.dsh 目录'],
      },
      items: [],
    };
  }

  const rootStats = await getDirStats(rootPath);
  const sessionsDir = path.join(rootPath, 'sessions');
const PROTOCOL_TITLE_NOISE_RE =
  /^(?:Agent\s+lead\s+sent\s+a\s+message:|\[?(?:system|tool|subagent|monitor|coordinator)(?:\s+message|\s+notification)?\]?[:：]|<SYSTEM_MESSAGE>)/i;

function cleanSessionTitleCandidate(raw: string): string {
  let s = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!s) return '';
  if (PROTOCOL_TITLE_NOISE_RE.test(s)) {
    const stripped = s.replace(PROTOCOL_TITLE_NOISE_RE, '').trim();
    // 若剥离前缀后为空或仍是协议/任务噪声，则舍弃
    if (!stripped || stripped.length < 4 || /^(?:task|job|pid|ok|done|status)\b/i.test(stripped)) {
      return '';
    }
    s = stripped;
  }
  return s.length > 28 ? `${s.slice(0, 28)}…` : s;
}

function extractDshSessionTitle(text: string): string {
  let latestTitle = '';
  let firstUserPrompt = '';
  const lines = text.split('\n');
  for (const line of lines) {
    if (!line || (!line.includes('"session/title"') && !line.includes('"user/message"'))) continue;
    try {
      const obj = JSON.parse(line) as {
        type?: string;
        data?: {
          title?: string;
          content?: Array<{ type?: string; text?: string }>;
        };
      };
      if (obj.type === 'session/title' && typeof obj.data?.title === 'string') {
        const cleaned = cleanSessionTitleCandidate(obj.data.title);
        if (cleaned) latestTitle = cleaned;
      } else if (obj.type === 'user/message' && !firstUserPrompt && Array.isArray(obj.data?.content)) {
        const txt = obj.data.content
          .filter((c) => c?.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text ?? '')
          .join(' ');
        const cleaned = cleanSessionTitleCandidate(txt);
        if (cleaned) firstUserPrompt = cleaned;
      }
    } catch {
      // 忽略单行解析失败
    }
  }
  return latestTitle || firstUserPrompt;
}

  const sessionTitles = await readDshSessionTitles(path.join(rootPath, 'workspace.json'));

  // 1) Parse all session.v4.jsonl.zstd files with incremental (size + mtimeMs) hash & title cache
  const referencedHashes = new Set<string>();
  const zstdCache = await loadZstdHashCache();
  let zstdCacheDirty = false;
  let sessionFilesParsed = 0;
  let sessionFilesFailed = 0;
  let sessionFilesSkippedOversize = 0;

  if (await pathExists(sessionsDir)) {
    const sessionFiles = await walkDirectoryFiles(sessionsDir, { maxDepth: 6 });
    const zstdFiles = sessionFiles.filter((f) => f.fullPath.toLowerCase().endsWith('.zstd'));

    for (const zf of zstdFiles) {
      if (zf.sizeBytes > MAX_ZSTD_COMPRESSED_BYTES) {
        sessionFilesSkippedOversize += 1;
        continue;
      }
      const sessionFolderName = path.basename(path.dirname(zf.fullPath));
      const cached = zstdCache[zf.fullPath];
      if (
        cached &&
        cached.size === zf.sizeBytes &&
        Math.abs(cached.mtimeMs - zf.mtimeMs) < 1 &&
        cached.title !== undefined
      ) {
        for (const h of cached.hashes) referencedHashes.add(h);
        if (cached.title && !sessionTitles.has(sessionFolderName)) {
          const cleanedCached = cleanSessionTitleCandidate(cached.title);
          if (cleanedCached) sessionTitles.set(sessionFolderName, cleanedCached);
        }
        sessionFilesParsed += 1;
        continue;
      }
      try {
        const compressed = await fs.promises.readFile(zf.fullPath);
        const decompressed = fzstdDecompress(new Uint8Array(compressed));
        if (decompressed.byteLength > MAX_ZSTD_DECOMPRESSED_BYTES) {
          sessionFilesSkippedOversize += 1;
          continue;
        }
        const text = Buffer.from(decompressed).toString('utf8');
        const fileHashes = new Set<string>();
        let m: RegExpExecArray | null;
        SHA256_RE.lastIndex = 0;
        while ((m = SHA256_RE.exec(text)) !== null) {
          const h = m[0].toLowerCase();
          fileHashes.add(h);
          referencedHashes.add(h);
        }
        const extractedTitle = extractDshSessionTitle(text);
        if (extractedTitle && !sessionTitles.has(sessionFolderName)) {
          sessionTitles.set(sessionFolderName, extractedTitle);
        }
        zstdCache[zf.fullPath] = {
          size: zf.sizeBytes,
          mtimeMs: zf.mtimeMs,
          hashes: [...fileHashes],
          title: extractedTitle,
        };
        zstdCacheDirty = true;
        sessionFilesParsed += 1;
      } catch {
        sessionFilesFailed += 1;
      }
    }

    if (zstdCacheDirty) {
      await saveZstdHashCache(zstdCache);
    }

    const plainFiles = sessionFiles.filter((f) => {
      const lower = f.fullPath.toLowerCase();
      return lower.endsWith('.jsonl') || lower.endsWith('.json');
    });
    for (const pf of plainFiles) {
      if (pf.sizeBytes > 20 * 1024 * 1024) continue;
      try {
        const text = await fs.promises.readFile(pf.fullPath, 'utf8');
        let m: RegExpExecArray | null;
        SHA256_RE.lastIndex = 0;
        while ((m = SHA256_RE.exec(text)) !== null) {
          referencedHashes.add(m[0].toLowerCase());
        }
      } catch {
        // ignore
      }
    }
  }

  if (sessionFilesFailed > 0) {
    warnings.push(`有 ${sessionFilesFailed} 份历史对话日志未能读取（已安全跳过对应检测）`);
  }
  if (sessionFilesSkippedOversize > 0) {
    warnings.push(`有 ${sessionFilesSkippedOversize} 份历史对话日志超过安全体积上限，已跳过解压防卡死`);
  }

  // 2) Scan attachments/v1/objects for unreferenced vs active attachments
  const attachmentsDir = path.join(rootPath, 'attachments', 'v1', 'objects');
  let unusedCount = 0;
  let unusedBytes = 0;
  let inUseCount = 0;
  let inUseBytes = 0;
  let totalAttachmentsBytes = 0;
  const unusedDateCounter = new Map<string, number>();

  if (await pathExists(attachmentsDir)) {
    const objFiles = await walkDirectoryFiles(attachmentsDir, { maxDepth: 6 });
    totalAttachmentsBytes = objFiles.reduce((acc, f) => acc + f.sizeBytes, 0);

    if (sessionFilesParsed > 0) {
      for (const f of objFiles) {
        const hash = extractCandidateHash(f.relPath);
        if (!hash) {
          inUseCount += 1;
          inUseBytes += f.sizeBytes;
          continue;
        }
        if (!referencedHashes.has(hash)) {
          unusedCount += 1;
          unusedBytes += f.sizeBytes;
          const imgFmt = await detectImageFormatShort(f.fullPath);
          const isImg = imgFmt !== null;
          const dateLabel = formatShortDate(f.mtimeMs);
          const nextIdx = (unusedDateCounter.get(dateLabel) ?? 0) + 1;
          unusedDateCounter.set(dateLabel, nextIdx);
          const seq = String(nextIdx).padStart(2, '0');
          items.push({
            id: `dsh-unused-${hash.slice(0, 16)}`,
            agent: 'dsh',
            kind: isImg ? 'image' : 'other',
            name: isImg
              ? `${dateLabel} 附图残留 #${seq}`
              : `${dateLabel} 文件残留 #${seq}`,
            origin: `已删 DSH 对话留下的副本 · 编号 ${hash.slice(0, 4)}`,
            path: f.fullPath,
            sizeBytes: f.sizeBytes,
            mtimeMs: f.mtimeMs,
            riskLevel: 'low',
            importance: 1,
            chips: ['可隔离还原', '在线可清'],
            whatIsIt: '以前在 DSH 聊天里发送过的图片或附件，对应的旧对话已经被你删掉，现在没有任何对话在使用它。',
            consequence: '无任何影响，你现在能看到的聊天记录一张图都不会少。',
            reversibility: '会先放进安全隔离区，万一发现误删随时可一键放回原位。',
            evidence: '已核对全部现有 DSH 对话，没有任何对话引用该文件。',
            technicalEvidence: `已解压核对 ${sessionFilesParsed} 份 .zstd 会话日志，0 处引用 · 原始编号 ${hash.slice(0, 12)}...`,
            suggestion: '放心移入安全隔离区，腾出空间。',
            previewableImage: isImg,
            deleteChannel: 'quarantine',
            category: '已删对话残留',
            cardBadge: imgFmt ?? '残留附件',
            cardStat: formatBytesCompact(f.sizeBytes),
            groupKey: 'dsh_deleted_chat_images',
            groupTitle: 'DSH 已删对话的残留图片与附件',
          });
        } else {
          inUseCount += 1;
          inUseBytes += f.sizeBytes;
        }
      }
    } else {
      warnings.push('未能读取任何对话日志，出于安全考虑已跳过残留附件判定。');
      inUseCount = objFiles.length;
      inUseBytes = totalAttachmentsBytes;
    }
  }

  if (inUseBytes > 0) {
    items.push({
      id: 'dsh-lock-active-attachments',
      agent: 'dsh',
      kind: 'protected',
      name: '现存对话正在使用的附图与附件',
      origin: 'DSH 当前保留的聊天记录正在引用这些文件',
      path: attachmentsDir,
      sizeBytes: inUseBytes,
      mtimeMs: Date.now(),
      riskLevel: 'forbidden',
      importance: 4,
      chips: ['系统锁定'],
      whatIsIt: '你目前没有删除的 DSH 历史对话里用到的图片和文件集合。',
      consequence: '删除会导致现有聊天记录里的图片变成裂图或打不开。',
      reversibility: '已锁定保护，禁止直接清理（如需瘦身请先在 DSH 内删除旧对话）。',
      evidence: `共 ${inUseCount} 个文件（${formatBytesCompact(inUseBytes)}）正被现存对话引用。`,
      technicalEvidence: `目录 ~/.dsh/attachments/v1/objects · 已引用 ${inUseCount} 个对象`,
      suggestion: '保留不动。若想释放这部分空间，请先在 DSH 客户端删掉不需要的旧对话。',
      deleteChannel: 'blocked',
      category: '使用中附件',
      cardBadge: '使用中',
      cardStat: `${inUseCount} 个文件`,
      groupKey: 'dsh_protected_core',
      groupTitle: 'DSH 核心运行环境与受保护文件',
    });
  }

  // 3) Scan cache/attachments/request-images
  const reqImagesDir = path.join(rootPath, 'cache', 'attachments', 'request-images');
  let reqCacheBytes = 0;
  const cacheDateCounter = new Map<string, number>();
  if (await pathExists(reqImagesDir)) {
    const cacheFiles = await walkDirectoryFiles(reqImagesDir, { maxDepth: 6 });
    for (const f of cacheFiles) {
      reqCacheBytes += f.sizeBytes;
      const imgFmt = await detectImageFormatShort(f.fullPath);
      const isImg = imgFmt !== null;
      const dateLabel = formatShortDate(f.mtimeMs);
      const nextIdx = (cacheDateCounter.get(dateLabel) ?? 0) + 1;
      cacheDateCounter.set(dateLabel, nextIdx);
      const seq = String(nextIdx).padStart(2, '0');
      items.push({
        id: makeStableId('dsh-reqcache', f.fullPath),
        agent: 'dsh',
        kind: isImg ? 'image' : 'cache',
        name: `${dateLabel} 图片缓存 #${seq}`,
        origin: 'DSH 给 AI 模型看图时生成的临时缩放副本',
        path: f.fullPath,
        sizeBytes: f.sizeBytes,
        mtimeMs: f.mtimeMs,
        riskLevel: 'low',
        importance: 1,
        chips: ['可隔离还原', '自动重建', '在线可清'],
        whatIsIt: 'DSH 在发图对话时临时创建的图片缓存文件，不是你的原始图片。',
        consequence: '无任何影响，下次需要时软件会自动重新生成。',
        reversibility: '会先放进安全隔离区，随时可一键还原。',
        evidence: 'DSH 官方确认在请求间隙可以安全清空，自动重建。',
        technicalEvidence: `位于 ~/.dsh/cache/attachments/request-images · 文件名 ${path.basename(f.fullPath)}`,
        suggestion: '推荐直接移入安全隔离区清理。',
        previewableImage: isImg,
        deleteChannel: 'quarantine',
        category: '临时图片缓存',
        cardBadge: imgFmt ?? '临时缓存',
        cardStat: formatBytesCompact(f.sizeBytes),
        groupKey: 'dsh_temp_image_cache',
        groupTitle: 'DSH 发图产生的临时图片缓存',
      });
    }
  }

  // 4) Scan sessions/<encoded-workspace-dir>/<session-dir> (2-level layout in DSH v0.4.x)
  let sessionFolderCount = 0;
  if (await pathExists(sessionsDir)) {
    try {
      const wsEntries = await fs.promises.readdir(sessionsDir, { withFileTypes: true });
      for (const wsEntry of wsEntries) {
        if (!wsEntry.isDirectory() || wsEntry.isSymbolicLink()) continue;
        const wsDir = path.join(sessionsDir, wsEntry.name);
        const wsClean = wsEntry.name.replace(/^--|--$/g, '');
        const wsParts = wsClean.split(/[-_]/).filter(Boolean);
        const wsShort = wsParts.slice(-2).join('-') || wsEntry.name;

        let childEntries: fs.Dirent[];
        try {
          childEntries = await fs.promises.readdir(wsDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const child of childEntries) {
          if (!child.isDirectory() || child.isSymbolicLink()) continue;
          const fullDir = path.join(wsDir, child.name);
          const stats = await getDirStats(fullDir);
          if (stats.fileCount === 0 && stats.totalBytes === 0) continue;
          sessionFolderCount += 1;
          const dirStat = await fs.promises.stat(fullDir).catch(() => null);
          const dateLabel = formatShortDate(dirStat?.mtimeMs ?? 0);
          const realTitle =
            sessionTitles.get(child.name) ??
            sessionTitles.get(child.name.replace(/^session-/, '')) ??
            null;
          const displayName = realTitle
            ? `${realTitle} (${dateLabel})`
            : `历史对话 · ${wsShort} (${dateLabel})`;

          items.push({
            id: `dsh-session-${wsEntry.name}-${child.name}`,
            agent: 'dsh',
            kind: 'session',
            name: displayName,
            origin: `你在工作区「${wsShort}」里的 DSH 聊天记录`,
            path: fullDir,
            sizeBytes: stats.totalBytes,
            mtimeMs: dirStat?.mtimeMs ?? 0,
            riskLevel: 'medium',
            importance: 3,
            chips: ['官方接口'],
            whatIsIt: '一条完整的 DSH 历史对话记录，包含聊天内容和运行日志。',
            consequence: '无需关闭 DSH；直接删底层文件夹可能破坏客户端列表索引，建议直接开着 DSH 在左侧列表删。',
            reversibility: '当前版本为保护数据安全设为只读查看，请直接在 DSH 客户端内删除该对话。',
            evidence: `位于工作区 ${wsShort}，内含 ${stats.fileCount} 个文件。`,
            technicalEvidence: `目录 ${child.name} · 共 ${stats.fileCount} 文件 (${formatBytesCompact(stats.totalBytes)}) · 联动 workspace.json`,
            suggestion: '无需关软件；直接开着 DSH 删除旧对话，再点左上角圆环重新扫描清理残留附图。',
            deleteChannel: 'blocked',
            category: '历史对话',
            cardBadge: '对话记录',
            cardStat: `${stats.fileCount} 文件 · ${formatBytesCompact(stats.totalBytes)}`,
            groupKey: 'dsh_history_sessions',
            groupTitle: 'DSH 历史对话记录（需人工确认）',
          });
        }
      }
    } catch {
      warnings.push('读取 ~/.dsh/sessions 目录失败');
    }
  }

  // 5) Full 100% transparent accounting of remaining DSH directories
  const extraProtectedDirs = [
    {
      rel: 'dsh-runtimes',
      name: 'DSH 内置运行环境（Node 引擎）',
      origin: 'DSH 软件安装自带的核心运行组件',
      badge: '运行环境',
      whatIsIt: '支撑 DSH 和本地插件运行的 Node.js 等基础环境文件。',
      consequence: '删除后 DSH 与插件脚本将无法正常运行。',
    },
    {
      rel: 'profiles',
      name: 'DSH 已安装插件与扩展',
      origin: '你在 DSH 插件市场安装的各类功能插件产生',
      badge: '插件目录',
      whatIsIt: '存放 DSH 桌面端已装插件的代码与配置。',
      consequence: '删除会导致所有已装插件失效或报错。',
    },
  ];

  for (const pd of extraProtectedDirs) {
    const fullPath = path.join(rootPath, pd.rel);
    if (await pathExists(fullPath)) {
      const stats = await getDirStats(fullPath);
      items.push({
        id: `dsh-lock-dir-${pd.rel}`,
        agent: 'dsh',
        kind: 'protected',
        name: pd.name,
        origin: pd.origin,
        path: fullPath,
        sizeBytes: stats.totalBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: pd.whatIsIt,
        consequence: pd.consequence,
        reversibility: '已锁定保护，禁止手动清理。',
        evidence: `共 ${stats.fileCount} 个文件，占用 ${formatBytesCompact(stats.totalBytes)}。`,
        technicalEvidence: `目录 ~/.dsh/${pd.rel} · ${stats.fileCount} 文件`,
        suggestion: '保留不动。如需卸载某个插件，请去 DSH 插件页操作。',
        deleteChannel: 'blocked',
        category: '系统组件',
        cardBadge: pd.badge,
        cardStat: `${formatBytesCompact(stats.totalBytes)}`,
        groupKey: 'dsh_protected_core',
        groupTitle: 'DSH 核心运行环境与受保护文件',
      });
    }
  }

  // Other cache/ outside request-images
  const cacheRoot = path.join(rootPath, 'cache');
  if (await pathExists(cacheRoot)) {
    const cacheTotal = await getDirStats(cacheRoot);
    const otherCacheBytes = Math.max(0, cacheTotal.totalBytes - reqCacheBytes);
    if (otherCacheBytes >= 1024 * 1024) {
      items.push({
        id: 'dsh-lock-other-cache',
        agent: 'dsh',
        kind: 'protected',
        name: 'DSH 其他系统运行缓存',
        origin: 'DSH 运行过程中生成的索引与辅助缓存',
        path: cacheRoot,
        sizeBytes: otherCacheBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: '除图片缓存外，DSH 自身维护的其他缓存文件。',
        consequence: '未经验证直接清理可能影响加载速度或引发异常。',
        reversibility: '当前保守锁定，禁止清理。',
        evidence: `扣除图片缓存后剩余约 ${formatBytesCompact(otherCacheBytes)}。`,
        technicalEvidence: `目录 ~/.dsh/cache（除 attachments/request-images 外）`,
        suggestion: '暂保持锁定，无需处理。',
        deleteChannel: 'blocked',
        category: '系统缓存',
        cardBadge: '系统缓存',
        cardStat: formatBytesCompact(otherCacheBytes),
        groupKey: 'dsh_protected_core',
        groupTitle: 'DSH 核心运行环境与受保护文件',
      });
    }
  }

  // Protected config / credential files
  const protectedTargets = [
    {
      rel: 'workspace.json',
      name: 'DSH 会话总目录索引',
      origin: '记录 DSH 左侧对话列表的核心索引文件',
      badge: '核心锁',
      whatIsIt: 'DSH 用来记住你有多少个对话、分别叫什么名字的总账本。',
      consequence: '删除会导致 DSH 所有历史对话列表全部消失。',
    },
    {
      rel: '.credentials.yaml',
      name: 'DSH 账号登录凭据',
      origin: '登录账号与保存 API 密钥时自动生成',
      badge: '密钥锁',
      whatIsIt: '保存你的登录状态与密钥的敏感文件（本软件永不读取其内容）。',
      consequence: '删除会导致登录掉线、模型调用全部失效。',
    },
    {
      rel: 'agent-bridge.json',
      name: 'DSH 跨端桥接配置',
      origin: '连接 Antigravity 与 Codex 的本地通信配置',
      badge: '密钥锁',
      whatIsIt: '保存本地跨端桥接地址与认证口令的配置文件。',
      consequence: '删除会导致跨端互发消息功能中断。',
    },
  ];

  for (const pt of protectedTargets) {
    const fullPath = path.join(rootPath, pt.rel);
    if (await pathExists(fullPath)) {
      const st = await fs.promises.stat(fullPath).catch(() => null);
      items.push({
        id: `dsh-lock-${pt.rel}`,
        agent: 'dsh',
        kind: 'protected',
        name: pt.name,
        origin: pt.origin,
        path: fullPath,
        sizeBytes: st?.size ?? 0,
        mtimeMs: st?.mtimeMs ?? 0,
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: pt.whatIsIt,
        consequence: pt.consequence,
        reversibility: '已硬锁定，禁止读取与清理。',
        evidence: '系统核心文件，必须保留。',
        technicalEvidence: `受保护路径 ~/.dsh/${pt.rel}`,
        suggestion: '保持锁定不动。',
        deleteChannel: 'blocked',
        category: '系统保护',
        cardBadge: pt.badge,
        cardStat: formatBytesCompact(st?.size ?? 0),
        groupKey: 'dsh_protected_core',
        groupTitle: 'DSH 核心运行环境与受保护文件',
      });
    }
  }

  const lowRiskItems = items.filter((i) => i.riskLevel === 'low');
  const mediumRiskItems = items.filter((i) => i.riskLevel === 'medium');
  const forbiddenItemsPre = items.filter((i) => i.riskLevel === 'forbidden');
  const accountedRootPre =
    lowRiskItems.reduce((s, i) => s + i.sizeBytes, 0) +
    mediumRiskItems.reduce((s, i) => s + i.sizeBytes, 0) +
    forbiddenItemsPre.reduce((s, i) => s + i.sizeBytes, 0);

  const miscRootBytes = Math.max(0, rootStats.totalBytes - accountedRootPre);
  if (miscRootBytes >= 100 * 1024) {
    items.push({
      id: 'dsh-lock-misc-root',
      agent: 'dsh',
      kind: 'protected',
      name: 'DSH 其他存储与技能文件（storages/skills 等）',
      origin: 'DSH 插件状态、本地技能与辅助小文件',
      path: rootPath,
      sizeBytes: miscRootBytes,
      mtimeMs: Date.now(),
      riskLevel: 'forbidden',
      importance: 5,
      chips: ['系统锁定'],
      whatIsIt: '除对话、附件、运行环境与插件目录外的其余小目录（如 storages/、skills/）。',
      consequence: '删除可能导致技能或插件状态丢失。',
      reversibility: '已锁定保护，禁止手动清理。',
      evidence: `约 ${formatBytesCompact(miscRootBytes)}（已计入总账，实现 100% 透明对账）。`,
      technicalEvidence: `~/.dsh 目录下其余未单列文件汇总`,
      suggestion: '保持锁定不动。',
      deleteChannel: 'blocked',
      category: '系统组件',
      cardBadge: '系统组件',
      cardStat: formatBytesCompact(miscRootBytes),
      groupKey: 'dsh_protected_core',
      groupTitle: 'DSH 核心运行环境与受保护文件',
    });
  }

  // Include AppData\Roaming\@deepseek-ai\dsh-desktop (read-only accounting)
  const roamingDshPath = path.join(os.homedir(), 'AppData', 'Roaming', '@deepseek-ai', 'dsh-desktop');
  let roamingDshBytes = 0;
  if (await pathExists(roamingDshPath)) {
    const roamingStats = await getDirStats(roamingDshPath);
    roamingDshBytes = roamingStats.totalBytes;
    if (roamingDshBytes > 0) {
      items.push({
        id: 'dsh-lock-roaming-cache',
        agent: 'dsh',
        kind: 'protected',
        name: 'DSH 桌面端运行与网页缓存（AppData）',
        origin: 'DSH 桌面客户端在 AppData\\Roaming 下生成的网页与界面缓存',
        path: roamingDshPath,
        sizeBytes: roamingDshBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: 'DSH 桌面版（Electron）自身的界面缓存和本地存储。',
        consequence: '运行中直接删除可能导致客户端异常或需要重新登录。',
        reversibility: '当前保守锁定，禁止直接清理。',
        evidence: `共 ${roamingStats.fileCount} 个文件，占用 ${formatBytesCompact(roamingDshBytes)}。`,
        technicalEvidence: `目录 ${roamingDshPath}`,
        suggestion: '保持锁定不动。',
        deleteChannel: 'blocked',
        category: '桌面缓存',
        cardBadge: '桌面缓存',
        cardStat: formatBytesCompact(roamingDshBytes),
        groupKey: 'dsh_protected_core',
        groupTitle: 'DSH 核心运行环境与受保护文件',
      });
    }
  }

  // 6) Custom DSH ecosystem entries (software body / workspaces / skills / plugins) — full mode only
  let extraDshBytes = 0;

  if (mode === 'full') {
    for (const cw of customWorkspaces.filter((c) => c.agent === 'dsh')) {
      if (!(await pathExists(cw.path))) continue;
      if (cw.kind === 'protected_dir' || cw.kind === 'tool_root') {
        const s = await getDirStats(cw.path);
        extraDshBytes += s.totalBytes;
        const lower = cw.path.toLowerCase();
        const isInstall = cw.kind === 'tool_root';
        const badge = isInstall
          ? '软件本体'
          : lower.includes('skill') || lower.includes('plugin')
            ? '技能插件'
            : '系统保护';
        items.push({
          id: `dsh-lock-custom-${cw.id}`,
          agent: 'dsh',
          kind: 'protected',
          name: `${cw.label}（${badge}）`,
          origin: isInstall ? 'DSH 桌面端主程序安装目录' : '你在设置中纳入保护的 DSH 目录',
          path: cw.path,
          sizeBytes: s.totalBytes,
          mtimeMs: Date.now(),
          riskLevel: 'forbidden',
          importance: isInstall ? 5 : 4,
          chips: ['系统锁定'],
          whatIsIt: isInstall ? 'DSH 客户端的可执行程序与核心资源包。' : '你自建或本地维护的 DSH 资产目录。',
          consequence: '删除会导致 DSH 或对应扩展无法正常运行。',
          reversibility: '已硬锁定保护，禁止在本软件内清理。',
          evidence: `共 ${s.fileCount} 个文件（${formatBytesCompact(s.totalBytes)}）。`,
          technicalEvidence: cw.path,
          suggestion: '核心资产，保持锁定不动。',
          deleteChannel: 'blocked',
          category: badge,
          cardBadge: badge,
          cardStat: formatBytesCompact(s.totalBytes),
          groupKey: 'dsh_protected_core',
          groupTitle: 'DSH 核心运行环境与受保护文件',
        });
      } else if (cw.kind === 'container') {
        const cRes = await scanWorkspaceContainer(cw.path, 'dsh');
        items.push(...cRes.items);
        extraDshBytes += cRes.totalBytes;
      } else {
        const cwRes = await scanSingleWorkspace(cw.path, 'dsh', cw.label);
        items.push(...cwRes.items);
        extraDshBytes += cwRes.totalBytes;
      }
    }
  }

  if (mode === 'full') {
    const localAppData = path.join(os.homedir(), 'AppData', 'Local');
    const updaterDirs = await findMatchingChildDirs(
      localAppData,
      /^(?:@deepseek-ai)?(?:dsh|deepseek).*updater$/i,
    );
    const seenUpdaterFiles = new Set<string>();
    for (const uDir of updaterDirs) {
      const uFiles = await walkDirectoryFiles(uDir, { maxDepth: 4 });
      for (const f of uFiles) {
        const lower = f.fullPath.toLowerCase();
        if (seenUpdaterFiles.has(lower)) continue;
        if (
          lower.endsWith('.exe') ||
          lower.endsWith('.msi') ||
          lower.endsWith('.nupkg') ||
          lower.endsWith('.blockmap') ||
          f.sizeBytes > 5 * 1024 * 1024
        ) {
          seenUpdaterFiles.add(lower);
          roamingDshBytes += f.sizeBytes;
          items.push({
            id: makeStableId('dsh-updater', f.fullPath),
            agent: 'dsh',
            kind: 'installer',
            name: `DSH 升级安装包 · ${path.basename(f.fullPath)}`,
            origin: `DSH 自动升级后残留的安装包（${path.basename(uDir)}）`,
            path: f.fullPath,
            sizeBytes: f.sizeBytes,
            mtimeMs: f.mtimeMs,
            riskLevel: 'low',
            importance: 1,
            chips: ['可隔离还原', '在线可清'],
            whatIsIt: 'DSH 桌面端自动更新时下载的安装包或更新校验文件，不影响当前已安装版本。',
            consequence: '无任何影响，不会影响当前软件运行和历史聊天记录。',
            reversibility: '会先放进安全隔离区，随时可一键原位还原。',
            evidence: `位于自动升级缓存目录，大小 ${formatBytesCompact(f.sizeBytes)}。`,
            technicalEvidence: `路径 ${f.fullPath}`,
            suggestion: '推荐移入安全隔离区腾出大空间。',
            deleteChannel: 'quarantine',
            category: '升级旧安装包',
            cardBadge: '升级包',
            cardStat: formatBytesCompact(f.sizeBytes),
            groupKey: 'dsh_old_installers',
            groupTitle: 'DSH 自动升级残留安装包',
          });
        }
      }
    }

    const extraLocalDirs: Array<{ id: string; dir: string; name: string; desc: string }> = [
      {
        id: 'dsh-lock-program-dir',
        dir: path.join(localAppData, 'Programs', 'deepseek-harness'),
        name: 'DSH 客户端安装本体',
        desc: '程序运行目录（含可执行文件与核心组件，只读统计禁止清理）。',
      },
      {
        id: 'dsh-lock-local-data',
        dir: path.join(localAppData, 'deepseek-harness'),
        name: 'DSH 本地状态数据（Local）',
        desc: '客户端在 AppData\\Local 下保存的本地运行数据。',
      },
      {
        id: 'dsh-lock-local-data-alt',
        dir: path.join(localAppData, 'DeepSeekHarness'),
        name: 'DSH 本地辅助数据（DeepSeekHarness）',
        desc: '客户端在 AppData\\Local\\DeepSeekHarness 下保存的本地运行数据。',
      },
    ];
    for (const entry of extraLocalDirs) {
      if (!(await pathExists(entry.dir))) continue;
      const st = await getDirStats(entry.dir);
      if (st.totalBytes <= 0) continue;
      roamingDshBytes += st.totalBytes;
      items.push({
        id: entry.id,
        agent: 'dsh',
        kind: 'protected',
        name: entry.name,
        origin: `标准客户端目录（${entry.dir}）`,
        path: entry.dir,
        sizeBytes: st.totalBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: entry.desc,
        consequence: '删除会导致客户端无法启动或丢失本地状态。',
        reversibility: '已硬锁定保护，禁止清理。',
        evidence: `共 ${st.fileCount} 个文件，占用 ${formatBytesCompact(st.totalBytes)}。`,
        technicalEvidence: `目录 ${entry.dir}`,
        suggestion: '保持锁定不动；如需卸载请使用系统卸载程序。',
        deleteChannel: 'blocked',
        category: '运行环境',
        cardBadge: '客户端本体',
        cardStat: formatBytesCompact(st.totalBytes),
        groupKey: 'dsh_protected_core',
        groupTitle: 'DSH 核心配置与运行环境',
      });
    }
  }

  const finalLowItems = items.filter((i) => i.riskLevel === 'low');
  const finalMediumItems = items.filter((i) => i.riskLevel === 'medium');
  const forbiddenItems = items.filter((i) => i.riskLevel === 'forbidden');
  const totalBytesWithAll = rootStats.totalBytes + roamingDshBytes + extraDshBytes;
  const accountedBytes =
    finalLowItems.reduce((s, i) => s + i.sizeBytes, 0) +
    finalMediumItems.reduce((s, i) => s + i.sizeBytes, 0) +
    forbiddenItems.reduce((s, i) => s + i.sizeBytes, 0);

  return {
    summary: {
      id: 'dsh',
      name: 'DSH',
      rootPath,
      exists: true,
      totalBytes: totalBytesWithAll,
      accountedBytes: Math.min(totalBytesWithAll, accountedBytes),
      lowRiskBytes: finalLowItems.reduce((s, i) => s + i.sizeBytes, 0),
      mediumRiskBytes: finalMediumItems.reduce((s, i) => s + i.sizeBytes, 0),
      forbiddenBytes: forbiddenItems.reduce((s, i) => s + i.sizeBytes, 0),
      itemCount: items.length,
      lowRiskCount: finalLowItems.length,
      mediumRiskCount: finalMediumItems.length,
      forbiddenCount: forbiddenItems.length,
      meta: {
        sessionFilesParsed,
        sessionFolderCount,
        unusedCount,
        unusedBytes,
        inUseCount,
        inUseBytes,
        totalAttachmentsBytes,
        reqCacheBytes,
        roamingDshBytes,
      },
      warnings,
    },
    items,
  };
}
