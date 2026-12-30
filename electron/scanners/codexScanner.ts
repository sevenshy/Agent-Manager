import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSummary, CustomWorkspaceEntry, ScanItem } from '../../src/shared/types';
import {
  findMatchingChildDirs,
  formatBytesCompact,
  getDirStats,
  makeStableId,
  pathExists,
  walkDirectoryFiles,
} from './fsUtils';
import { scanSingleWorkspace } from './workspaceScanner';

function formatShortDate(ms: number): string {
  if (!ms) return '未知日期';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export async function scanCodex(
  customWorkspaces: CustomWorkspaceEntry[] = [],
  mode: 'quick' | 'full' = 'full',
): Promise<{ summary: AgentSummary; items: ScanItem[] }> {
  const rootPath = path.join(os.homedir(), '.codex');
  const exists = await pathExists(rootPath);
  const warnings: string[] = [];
  const items: ScanItem[] = [];

  if (!exists) {
    return {
      summary: {
        id: 'codex',
        name: 'Codex',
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
        warnings: ['未检测到 ~/.codex 目录'],
      },
      items: [],
    };
  }

  const rootStats = await getDirStats(rootPath);

async function readCodexSessionTitles(indexPath: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const raw = await fs.promises.readFile(indexPath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as { id?: string; thread_name?: string };
        if (typeof obj.id === 'string' && typeof obj.thread_name === 'string' && obj.thread_name.trim()) {
          const t = obj.thread_name.trim();
          map.set(obj.id.toLowerCase(), t.length > 28 ? `${t.slice(0, 28)}…` : t);
        }
      } catch {
        // 忽略单行解析异常
      }
    }
  } catch {
    // 无索引文件时跳过
  }
  return map;
}

async function readCodexFallbackPrompt(filePath: string): Promise<string | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(16384);
    const { bytesRead } = await fh.read(buf, 0, 16384, 0);
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
    for (const line of lines) {
      if (!line.trim() || (!line.includes('"user"') && !line.includes('"message"'))) continue;
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          payload?: { role?: string; message?: string; content?: Array<{ type?: string; text?: string }> };
        };
        if (obj.payload?.role === 'user' && Array.isArray(obj.payload.content)) {
          const txt = obj.payload.content
            .map((c) => (typeof c.text === 'string' ? c.text : ''))
            .join(' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim();
          if (txt && txt.length >= 2) return txt.length > 28 ? `${txt.slice(0, 28)}…` : txt;
        }
        if (typeof obj.payload?.message === 'string' && obj.payload.message.trim().length >= 2) {
          const txt = obj.payload.message.replace(/[\r\n\t]+/g, ' ').trim();
          return txt.length > 28 ? `${txt.slice(0, 28)}…` : txt;
        }
      } catch {
        // ignore bad line
      }
    }
  } catch {
    // ignore
  } finally {
    await fh?.close().catch(() => {});
  }
  return null;
}

  // 1) Scan sessions/ (medium risk, official archive API)
  const sessionsDir = path.join(rootPath, 'sessions');
  const codexTitles = await readCodexSessionTitles(path.join(rootPath, 'session_index.jsonl'));
  let sessionFileCount = 0;
  let sessionTotalBytes = 0;
  if (await pathExists(sessionsDir)) {
    const sessionFiles = await walkDirectoryFiles(sessionsDir, { maxDepth: 8 });
    sessionFileCount = sessionFiles.length;
    for (const f of sessionFiles) {
      sessionTotalBytes += f.sizeBytes;
      const dateLabel = formatShortDate(f.mtimeMs);
      const idMatch = path.basename(f.fullPath).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      const indexedTitle = idMatch ? codexTitles.get(idMatch[0].toLowerCase()) : undefined;
      const fallbackTitle = indexedTitle ? null : await readCodexFallbackPrompt(f.fullPath);
      const realTitle = indexedTitle ?? fallbackTitle;
      const displayName = realTitle
        ? `${realTitle} (${dateLabel})`
        : `Codex 历史对话 · ${dateLabel}`;
      items.push({
        id: makeStableId('cdx-session', f.fullPath),
        agent: 'codex',
        kind: 'session',
        name: displayName,
        origin: '你在 Codex 桌面端或命令行发起的历史会话日志',
        path: f.fullPath,
        sizeBytes: f.sizeBytes,
        mtimeMs: f.mtimeMs,
        riskLevel: 'medium',
        importance: 3,
        chips: ['官方接口'],
        whatIsIt: '一条 Codex 的历史任务对话记录文件。',
        consequence: '删除后该对话将无法在 Codex 里回看或继续追问。',
        reversibility: '当前仅做查看保护，建议在 Codex 客户端内使用归档功能。',
        evidence: `单个会话日志文件，大小 ${formatBytesCompact(f.sizeBytes)}。`,
        technicalEvidence: `位于 ~/.codex/sessions/${f.relPath}`,
        suggestion: '体积很小，如需整理请优先在 Codex 客户端内归档。',
        deleteChannel: 'blocked',
        category: '历史对话',
        cardBadge: '对话记录',
        cardStat: formatBytesCompact(f.sizeBytes),
        groupKey: 'codex_history_sessions',
        groupTitle: 'Codex 历史对话记录（需人工确认）',
      });
    }
  }

  // 2) Full 100% transparent accounting of protected Codex directories & files
  let protectedTracked = 0;

  const tmpDir = path.join(rootPath, '.tmp');
  if (await pathExists(tmpDir)) {
    const tmpStats = await getDirStats(tmpDir);
    protectedTracked += tmpStats.totalBytes;
    items.push({
      id: 'cdx-lock-tmp',
      agent: 'codex',
      kind: 'protected',
      name: 'Codex 插件市场同步缓存',
      origin: 'Codex 官方插件市场自动同步时产生',
      path: tmpDir,
      sizeBytes: tmpStats.totalBytes,
      mtimeMs: Date.now(),
      riskLevel: 'forbidden',
      importance: 5,
      chips: ['系统锁定'],
      whatIsIt: '虽然文件夹名叫 .tmp，但里面实际存放的是插件市场同步缓存，不是普通垃圾。',
      consequence: '强行删除会破坏插件同步状态，可能导致插件损坏或报错重下。',
      reversibility: '已硬锁定，禁止清理。',
      evidence: `共 ${tmpStats.fileCount} 个文件（${formatBytesCompact(tmpStats.totalBytes)}）。`,
      technicalEvidence: `目录 ~/.codex/.tmp（含 plugins/marketplaces）`,
      suggestion: '保持锁定不动，切勿当成临时垃圾删除。',
      deleteChannel: 'blocked',
      category: '插件缓存',
      cardBadge: '插件缓存',
      cardStat: `${tmpStats.fileCount} 文件`,
      groupKey: 'codex_protected_core',
      groupTitle: 'Codex 插件缓存与核心文件',
    });
  }

  const pluginsDir = path.join(rootPath, 'plugins');
  if (await pathExists(pluginsDir)) {
    const pluginStats = await getDirStats(pluginsDir);
    protectedTracked += pluginStats.totalBytes;
    items.push({
      id: 'cdx-lock-plugins',
      agent: 'codex',
      kind: 'protected',
      name: 'Codex 已安装插件目录',
      origin: '安装 Codex 扩展插件（PDF/表格/浏览器等）产生',
      path: pluginsDir,
      sizeBytes: pluginStats.totalBytes,
      mtimeMs: Date.now(),
      riskLevel: 'forbidden',
      importance: 5,
      chips: ['系统锁定'],
      whatIsIt: 'Codex 当前正在使用的各类功能插件本体文件。',
      consequence: '删除会导致对应插件功能全部失效。',
      reversibility: '已锁定保护，禁止手动清理。',
      evidence: `共 ${pluginStats.fileCount} 个文件（${formatBytesCompact(pluginStats.totalBytes)}）。`,
      technicalEvidence: `目录 ~/.codex/plugins`,
      suggestion: '保留不动。',
      deleteChannel: 'blocked',
      category: '插件目录',
      cardBadge: '插件目录',
      cardStat: formatBytesCompact(pluginStats.totalBytes),
      groupKey: 'codex_protected_core',
      groupTitle: 'Codex 插件缓存与核心文件',
    });
  }

  const protectedFiles = [
    {
      rel: 'logs_2.sqlite',
      name: 'Codex 运行日志数据库',
      origin: 'Codex 客户端运行时持续写入的系统日志库',
      badge: '数据库',
      whatIsIt: '记录 Codex 运行日志的 SQLite 数据库。',
      consequence: '客户端运行中手改或删除可能导致数据库锁死或报错。',
    },
    {
      rel: 'config.toml',
      name: 'Codex 核心配置文件',
      origin: '保存模型、MCP 与插件开关设置',
      badge: '核心配置',
      whatIsIt: 'Codex 的主配置文件。',
      consequence: '删除会导致全部个性化配置丢失。',
    },
    {
      rel: 'AGENTS.md',
      name: 'Codex 全局工作规则',
      origin: '约束 Codex 协作纪律的规则文件',
      badge: '核心配置',
      whatIsIt: '你为 Codex 配置的全局行为准则文档。',
      consequence: '删除会导致全局规则丢失。',
    },
  ];

  for (const pf of protectedFiles) {
    const fullPath = path.join(rootPath, pf.rel);
    if (await pathExists(fullPath)) {
      const st = await fs.promises.stat(fullPath).catch(() => null);
      const sz = st?.size ?? 0;
      protectedTracked += sz;
      items.push({
        id: `cdx-lock-${pf.rel}`,
        agent: 'codex',
        kind: 'protected',
        name: pf.name,
        origin: pf.origin,
        path: fullPath,
        sizeBytes: sz,
        mtimeMs: st?.mtimeMs ?? 0,
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: pf.whatIsIt,
        consequence: pf.consequence,
        reversibility: '已硬锁定，禁止清理。',
        evidence: '系统核心文件，必须保留。',
        technicalEvidence: `受保护路径 ~/.codex/${pf.rel}`,
        suggestion: '保持锁定不动。',
        deleteChannel: 'blocked',
        category: '系统保护',
        cardBadge: pf.badge,
        cardStat: formatBytesCompact(sz),
        groupKey: 'codex_protected_core',
        groupTitle: 'Codex 插件缓存与核心文件',
      });
    }
  }

  const remainingBytes = Math.max(0, rootStats.totalBytes - sessionTotalBytes - protectedTracked);
  if (remainingBytes >= 512 * 1024) {
    items.push({
      id: 'cdx-lock-misc',
      agent: 'codex',
      kind: 'protected',
      name: 'Codex 沙箱与历史索引组件',
      origin: '包含历史线程索引库、沙箱执行组件与缓存',
      path: rootPath,
      sizeBytes: remainingBytes,
      mtimeMs: Date.now(),
      riskLevel: 'forbidden',
      importance: 5,
      chips: ['系统锁定'],
      whatIsIt: 'thread_history_1.sqlite、state_5.sqlite、.sandbox-bin 等支撑文件。',
      consequence: '删除可能导致 Codex 沙箱执行或历史索引异常。',
      reversibility: '已锁定保护，禁止清理。',
      evidence: `约 ${formatBytesCompact(remainingBytes)}（已计入总账）。`,
      technicalEvidence: `~/.codex 下其余数据库与系统辅助目录`,
      suggestion: '保持锁定不动。',
      deleteChannel: 'blocked',
      category: '系统组件',
      cardBadge: '系统组件',
      cardStat: formatBytesCompact(remainingBytes),
      groupKey: 'codex_protected_core',
      groupTitle: 'Codex 插件缓存与核心文件',
    });
  }

  let extraTotal = 0;
  let extraCodexMediumBytes = 0;
  let appDataTotal = 0;
  if (mode === 'full') {
    const codexAppDirs: Array<{ id: string; dir: string; name: string; desc: string }> = [
      {
        id: 'cdx-lock-roaming-codex',
        dir: path.join(os.homedir(), 'AppData', 'Roaming', 'Codex'),
        name: 'Codex 桌面端运行缓存（Roaming）',
        desc: 'Codex 桌面客户端在 AppData\\Roaming 下生成的配置与网页缓存。',
      },
      {
        id: 'cdx-lock-roaming-openai-codex',
        dir: path.join(os.homedir(), 'AppData', 'Roaming', 'OpenAI Codex'),
        name: 'Codex 桌面端运行缓存（OpenAI Codex）',
        desc: 'OpenAI Codex 桌面客户端在 AppData\\Roaming 下保存的缓存数据。',
      },
      {
        id: 'cdx-lock-local-codex',
        dir: path.join(os.homedir(), 'AppData', 'Local', 'Codex'),
        name: 'Codex 本地状态数据（Local）',
        desc: 'Codex 在 AppData\\Local 下保存的本地运行状态与缓存。',
      },
      {
        id: 'cdx-lock-program-codex',
        dir: path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Codex'),
        name: 'Codex 客户端安装本体',
        desc: 'Codex 程序安装目录（含可执行文件与核心组件，只读统计禁止清理）。',
      },
    ];
    for (const entry of codexAppDirs) {
      if (!(await pathExists(entry.dir))) continue;
      const st = await getDirStats(entry.dir);
      if (st.totalBytes <= 0) continue;
      appDataTotal += st.totalBytes;
      items.push({
        id: entry.id,
        agent: 'codex',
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
        consequence: '删除可能导致客户端异常或需要重新安装登录。',
        reversibility: '已硬锁定保护，禁止清理。',
        evidence: `共 ${st.fileCount} 个文件，占用 ${formatBytesCompact(st.totalBytes)}。`,
        technicalEvidence: `目录 ${entry.dir}`,
        suggestion: '保持锁定不动；如需卸载请使用系统卸载程序。',
        deleteChannel: 'blocked',
        category: '桌面缓存',
        cardBadge: '客户端缓存',
        cardStat: formatBytesCompact(st.totalBytes),
        groupKey: 'codex_protected_core',
        groupTitle: 'Codex 插件缓存与核心文件',
      });
    }

    // MSIX / Microsoft Store 版 Codex 数据包（例如 AppData\Local\Packages\OpenAI.Codex_*）
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const msixPackagesDir = path.join(localAppData, 'Packages');
    const codexPkgDirs = await findMatchingChildDirs(msixPackagesDir, /^OpenAI\.Codex/i);
    for (const pkgDir of codexPkgDirs) {
      const st = await getDirStats(pkgDir);
      if (st.totalBytes <= 0) continue;
      appDataTotal += st.totalBytes;
      const pkgName = path.basename(pkgDir);
      items.push({
        id: makeStableId('cdx-lock-msix', pkgDir),
        agent: 'codex',
        kind: 'protected',
        name: `Codex 商店版运行数据（${pkgName.split('_')[0]}）`,
        origin: `Windows 商店/MSIX 应用数据目录（${pkgDir}）`,
        path: pkgDir,
        sizeBytes: st.totalBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: 'Codex 微软商店（MSIX）安装形态下的运行状态、缓存与本地数据。',
        consequence: '直接删除可能损坏商店版应用安装状态、丢失登录或本地数据。',
        reversibility: '已硬锁定保护，仅做只读空间统计，禁止清理。',
        evidence: `共 ${st.fileCount} 个文件，占用 ${formatBytesCompact(st.totalBytes)}。`,
        technicalEvidence: `目录 ${pkgDir}`,
        suggestion: '保持锁定不动；如需释放空间请使用 Windows 系统「应用」设置管理。',
        deleteChannel: 'blocked',
        category: '运行环境',
        cardBadge: '商店版数据',
        cardStat: formatBytesCompact(st.totalBytes),
        groupKey: 'codex_protected_core',
        groupTitle: 'Codex 插件缓存与核心文件',
      });
    }

    for (const cw of customWorkspaces.filter((c) => c.agent === 'codex')) {
      const res = await scanSingleWorkspace(cw.path, 'codex', cw.label);
      items.push(...res.items);
      extraTotal += res.totalBytes;
      extraCodexMediumBytes += res.items
        .filter((i) => i.riskLevel === 'medium')
        .reduce((s, i) => s + i.sizeBytes, 0);
    }
  }

  const lowRiskItems = items.filter((i) => i.riskLevel === 'low');
  const mediumRiskItems = items.filter((i) => i.riskLevel === 'medium');
  const forbiddenItems = items.filter((i) => i.riskLevel === 'forbidden');
  const grandTotal = rootStats.totalBytes + appDataTotal + extraTotal;
  const accountedBytes =
    lowRiskItems.reduce((s, i) => s + i.sizeBytes, 0) +
    sessionTotalBytes +
    extraCodexMediumBytes +
    forbiddenItems.reduce((s, i) => s + i.sizeBytes, 0);

  return {
    summary: {
      id: 'codex',
      name: 'Codex',
      rootPath,
      exists: true,
      totalBytes: grandTotal,
      accountedBytes: Math.min(grandTotal, accountedBytes),
      lowRiskBytes: lowRiskItems.reduce((s, i) => s + i.sizeBytes, 0),
      mediumRiskBytes: sessionTotalBytes + extraCodexMediumBytes,
      forbiddenBytes: forbiddenItems.reduce((s, i) => s + i.sizeBytes, 0),
      itemCount: items.length,
      lowRiskCount: lowRiskItems.length,
      mediumRiskCount: mediumRiskItems.length,
      forbiddenCount: forbiddenItems.length,
      meta: {
        sessionFileCount,
      },
      warnings,
    },
    items,
  };
}
