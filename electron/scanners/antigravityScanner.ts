import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSummary, CustomWorkspaceEntry, ScanItem } from '../../src/shared/types';
import {
  formatBytesCompact,
  getDirStats,
  humanizeFileNameForCard,
  isImageExtension,
  makeStableId,
  pathExists,
  walkDirectoryFiles,
} from './fsUtils';
import { scanSingleWorkspace, scanWorkspaceContainer } from './workspaceScanner';

const LARGE_IMAGE_THRESHOLD = 100 * 1024; // 100 KB

function formatShortDate(ms: number): string {
  if (!ms) return '未知日期';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function readAntigravityConvTitles(rootPath: string): Map<string, string> {
  const map = new Map<string, string>();
  const dbPath = path.join(rootPath, 'conversation_summaries.db');
  try {
    if (!fs.existsSync(dbPath)) return map;
    // Use Node 22+ built-in sqlite in readOnly mode; fail silently if unavailable in Electron runtime
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqlite = require('node:sqlite') as {
      DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => {
        prepare: (sql: string) => { all: () => Array<{ conversation_id?: string; title?: string }> };
        close: () => void;
      };
    };
    if (!sqlite?.DatabaseSync) return map;
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT conversation_id, title FROM conversation_summaries WHERE title != ''")
        .all();
      for (const r of rows) {
        if (typeof r.conversation_id === 'string' && typeof r.title === 'string') {
          const t = r.title.replace(/[\r\n\t]+/g, ' ').trim();
          if (t) map.set(r.conversation_id.toLowerCase(), t.length > 32 ? `${t.slice(0, 32)}…` : t);
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // Fallback to brain markdown headings below
  }
  return map;
}

async function readBrainTitle(convDir: string): Promise<string | null> {
  const candidates = ['task.md', 'implementation_plan.md', 'walkthrough.md'];
  try {
    const entries = await fs.promises.readdir(convDir, { withFileTypes: true });
    for (const c of candidates) {
      if (entries.some((e) => e.isFile() && e.name.toLowerCase() === c)) {
        const text = await fs.promises.readFile(path.join(convDir, c), 'utf8');
        const heading = text.match(/^#\s+(.+)$/m);
        if (heading && heading[1]) {
          return heading[1].trim().slice(0, 40);
        }
      }
    }
    const anyMd = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'));
    if (anyMd) {
      const fh = await fs.promises.open(path.join(convDir, anyMd.name), 'r');
      try {
        const buf = Buffer.alloc(1024);
        const { bytesRead } = await fh.read(buf, 0, 1024, 0);
        const text = buf.subarray(0, bytesRead).toString('utf8');
        const heading = text.match(/^#\s+(.+)$/m);
        if (heading && heading[1]) return heading[1].trim().slice(0, 40);
      } finally {
        await fh.close();
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export async function scanAntigravity(
  customWorkspaces: CustomWorkspaceEntry[] = [],
  mode: 'quick' | 'full' = 'full',
): Promise<{ summary: AgentSummary; items: ScanItem[] }> {
  const rootPath = path.join(os.homedir(), '.gemini', 'antigravity');
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const updaterPath = path.join(localAppData, 'antigravity-updater');
  const exists = await pathExists(rootPath);
  const warnings: string[] = [];
  const items: ScanItem[] = [];

  if (!exists && !(await pathExists(updaterPath))) {
    return {
      summary: {
        id: 'antigravity',
        name: 'Antigravity',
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
        warnings: ['未检测到 ~/.gemini/antigravity 目录'],
      },
      items: [],
    };
  }

  const agyStats = exists ? await getDirStats(rootPath) : { totalBytes: 0, fileCount: 0 };
  const updaterStats = (await pathExists(updaterPath))
    ? await getDirStats(updaterPath)
    : { totalBytes: 0, fileCount: 0 };

  // 1) Scan AppData/Local/antigravity-updater (low risk installer residue)
  if (await pathExists(updaterPath)) {
    const updaterFiles = await walkDirectoryFiles(updaterPath, { maxDepth: 4 });
    for (const f of updaterFiles) {
      const lower = f.fullPath.toLowerCase();
      if (
        lower.endsWith('.exe') ||
        lower.endsWith('.nupkg') ||
        lower.endsWith('.msi') ||
        f.sizeBytes > 10 * 1024 * 1024
      ) {
        items.push({
          id: makeStableId('agy-updater', f.fullPath),
          agent: 'antigravity',
          kind: 'installer',
          name: `旧版升级安装包 · ${humanizeFileNameForCard(path.basename(f.fullPath), f.mtimeMs, '旧版安装包')}`,
          origin: 'Antigravity 自动升级软件后残留的安装包',
          path: f.fullPath,
          sizeBytes: f.sizeBytes,
          mtimeMs: f.mtimeMs,
          riskLevel: 'low',
          importance: 1,
          chips: ['可隔离还原', '在线可清'],
          whatIsIt: '以前软件自动更新时下载的安装包，新版早已装好。',
          consequence: '无任何影响，不会影响当前软件和聊天记录。',
          reversibility: '会先放进安全隔离区，随时可一键还原。',
          evidence: '位于软件升级缓存目录，当前版本已正常使用。',
          technicalEvidence: `路径 ${f.fullPath}`,
          suggestion: '推荐移入安全隔离区腾出空间。',
          deleteChannel: 'quarantine',
          category: '升级旧安装包',
          cardBadge: '升级包',
          cardStat: formatBytesCompact(f.sizeBytes),
          groupKey: 'agy_old_installers',
          groupTitle: 'Antigravity 旧版升级安装包',
        });
      }
    }
  }

  // 2) Scan brain/<convId>
  const brainDir = path.join(rootPath, 'brain');
  let brainConvCount = 0;
  let brainTotalBytes = 0;

  if (await pathExists(brainDir)) {
    const brainStats = await getDirStats(brainDir);
    brainTotalBytes = brainStats.totalBytes;
    const dbTitles = readAntigravityConvTitles(rootPath);

    try {
      const entries = await fs.promises.readdir(brainDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        brainConvCount += 1;
        const convDir = path.join(brainDir, entry.name);
        const convFiles = await walkDirectoryFiles(convDir, { maxDepth: 8 });
        const convBytes = convFiles.reduce((s, f) => s + f.sizeBytes, 0);
        const imgFiles = convFiles.filter((f) => isImageExtension(f.fullPath));
        const dirStat = await fs.promises.stat(convDir).catch(() => null);
        const dateLabel = formatShortDate(dirStat?.mtimeMs ?? 0);
        const dbTitle = dbTitles.get(entry.name.toLowerCase()) ?? null;
        const mdTitle = dbTitle ? null : await readBrainTitle(convDir);
        const title = dbTitle ?? mdTitle;
        const convDisplay = title ?? `Antigravity 对话 (${dateLabel})`;

        items.push({
          id: `agy-conv-${entry.name}`,
          agent: 'antigravity',
          kind: 'session',
          name: convDisplay,
          origin: `Antigravity 历史对话 · ${dateLabel}${imgFiles.length > 0 ? ` · 含 ${imgFiles.length} 张图片` : ''}`,
          path: convDir,
          sizeBytes: convBytes,
          mtimeMs: dirStat?.mtimeMs ?? 0,
          riskLevel: 'medium',
          importance: 3,
          chips: ['官方接口', '不可隔离还原'],
          whatIsIt: '一条完整的 Antigravity 历史对话及其运行产物与截图。',
          consequence: '直接删底层文件夹可能破坏客户端列表索引，建议在 Antigravity 左侧列表中删除。',
          reversibility: '为保护数据库安全设为只读查看；点击卡片可在右侧查看对话里的截图与文件清单。',
          evidence: `内含 ${convFiles.length} 个文件，其中图片 ${imgFiles.length} 张。`,
          technicalEvidence: `对话 ID ${entry.name} · 共 ${formatBytesCompact(convBytes)}`,
          suggestion: '如需删除此对话，请直接在 Antigravity 客户端左侧列表中操作。',
          deleteChannel: 'blocked',
          category: '历史对话',
          cardBadge: '历史对话',
          cardStat:
            imgFiles.length > 0
              ? `含 ${imgFiles.length} 张图 · ${formatBytesCompact(convBytes)}`
              : `${convFiles.length} 文件 · ${formatBytesCompact(convBytes)}`,
          groupKey: 'agy_history_sessions',
          groupTitle: 'Antigravity 现存对话与产物（只读查看）',
        });
      }
    } catch {
      warnings.push('读取 ~/.gemini/antigravity/brain 目录失败');
    }
  }

  // 3) Full 100% transparent accounting of protected core items
  const convDbDir = path.join(rootPath, 'conversations');
  let convDbBytes = 0;
  if (await pathExists(convDbDir)) {
    const dbStats = await getDirStats(convDbDir);
    convDbBytes = dbStats.totalBytes;
    items.push({
      id: 'agy-lock-conversations',
      agent: 'antigravity',
      kind: 'protected',
      name: 'Antigravity 全部对话数据库',
      origin: '存放所有历史聊天记录正文的核心数据库',
      path: convDbDir,
      sizeBytes: dbStats.totalBytes,
      mtimeMs: Date.now(),
      riskLevel: 'forbidden',
      importance: 5,
      chips: ['系统锁定'],
      whatIsIt: 'Antigravity 用来保存全部聊天正文和状态的底层数据库文件。',
      consequence: '手动删除会导致软件数据库损坏、所有历史对话异常。',
      reversibility: '已硬锁定，禁止任何手动删除。',
      evidence: `共 ${dbStats.fileCount} 个数据库文件（${formatBytesCompact(dbStats.totalBytes)}）。`,
      technicalEvidence: `目录 ~/.gemini/antigravity/conversations/*.db`,
      suggestion: '严禁手删；要瘦身请在客户端内逐个删除旧对话。',
      deleteChannel: 'blocked',
      category: '对话数据库',
      cardBadge: '数据库',
      cardStat: `${dbStats.fileCount} 个库文件`,
      groupKey: 'agy_protected_core',
      groupTitle: 'Antigravity 核心数据库与系统组件',
    });
  }

  const accountedMain = brainTotalBytes + convDbBytes;
  const otherAgyBytes = Math.max(0, agyStats.totalBytes - accountedMain);
  if (otherAgyBytes >= 512 * 1024) {
    items.push({
      id: 'agy-lock-system-misc',
      agent: 'antigravity',
      kind: 'protected',
      name: 'Antigravity 索引与内置组件',
      origin: '软件运行维护的摘要索引、插件数据与缓存',
      path: rootPath,
      sizeBytes: otherAgyBytes,
      mtimeMs: Date.now(),
      riskLevel: 'forbidden',
      importance: 5,
      chips: ['系统锁定'],
      whatIsIt: '对话列表摘要库（conversation_summaries.db）及内置支持文件。',
      consequence: '删除可能导致左侧对话列表显示异常或启动变慢。',
      reversibility: '已锁定保护，禁止手动清理。',
      evidence: `约 ${formatBytesCompact(otherAgyBytes)}（已计入总账，确保数据 100% 透明）。`,
      technicalEvidence: `~/.gemini/antigravity 根目录下除 brain/ 与 conversations/ 外的其余文件`,
      suggestion: '保持锁定不动。',
      deleteChannel: 'blocked',
      category: '系统组件',
      cardBadge: '系统组件',
      cardStat: formatBytesCompact(otherAgyBytes),
      groupKey: 'agy_protected_core',
      groupTitle: 'Antigravity 核心数据库与系统组件',
    });
  }

  // Include AppData\Roaming\Antigravity (full mode only to keep quick scan snappy)
  const roamingAgyPath = path.join(os.homedir(), 'AppData', 'Roaming', 'Antigravity');
  let roamingAgyBytes = 0;
  if (mode === 'full' && (await pathExists(roamingAgyPath))) {
    const roamingStats = await getDirStats(roamingAgyPath);
    roamingAgyBytes = roamingStats.totalBytes;
    if (roamingAgyBytes > 0) {
      items.push({
        id: 'agy-lock-roaming-cache',
        agent: 'antigravity',
        kind: 'protected',
        name: 'Antigravity 桌面端网页与分区缓存（AppData）',
        origin: 'Antigravity 桌面端在 AppData\\Roaming 下生成的 Cache 与 Partitions',
        path: roamingAgyPath,
        sizeBytes: roamingAgyBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: '包含桌面端浏览器缓存、GPU 缓存与登录态分区存储（运行中禁止手删）。',
        consequence: '运行中直接删除可能导致客户端崩溃、登录状态丢失或重新加载变慢。',
        reversibility: '当前保守锁定，禁止直接清理。',
        evidence: `共 ${roamingStats.fileCount} 个文件，占用 ${formatBytesCompact(roamingAgyBytes)}。`,
        technicalEvidence: `目录 ${roamingAgyPath}`,
        suggestion: '保持锁定不动（如需清理网页缓存须另做专项安全评估）。',
        deleteChannel: 'blocked',
        category: '桌面缓存',
        cardBadge: '桌面缓存',
        cardStat: formatBytesCompact(roamingAgyBytes),
        groupKey: 'agy_protected_core',
        groupTitle: 'Antigravity 核心数据库与系统组件',
      });
    }
  }

  // Include AppData\Local\Programs\Antigravity & AppData\Local\Antigravity (client binary & local data)
  if (mode === 'full') {
    const extraLocalDirs: Array<{ id: string; dir: string; name: string; desc: string }> = [
      {
        id: 'agy-lock-program-dir',
        dir: path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Antigravity'),
        name: 'Antigravity 客户端安装本体',
        desc: '程序运行目录（含可执行文件与核心组件，只读统计禁止清理）。',
      },
      {
        id: 'agy-lock-local-data',
        dir: path.join(os.homedir(), 'AppData', 'Local', 'Antigravity'),
        name: 'Antigravity 本地状态数据（Local）',
        desc: '客户端在 AppData\\Local 下保存的本地运行数据。',
      },
      {
        id: 'agy-lock-cli-data',
        dir: path.join(os.homedir(), '.gemini', 'antigravity-cli'),
        name: 'Antigravity CLI 本地数据',
        desc: '~/.gemini/antigravity-cli 下的命令行运行与状态文件。',
      },
      {
        id: 'agy-lock-gemini-config',
        dir: path.join(os.homedir(), '.gemini', 'config'),
        name: 'Gemini 全局规则与 MCP 配置',
        desc: '~/.gemini/config 下的全局 AGENTS.md 与扩展配置文件（只读保护，不读取敏感凭据）。',
      },
    ];
    for (const entry of extraLocalDirs) {
      if (!(await pathExists(entry.dir))) continue;
      const st = await getDirStats(entry.dir);
      if (st.totalBytes <= 0) continue;
      roamingAgyBytes += st.totalBytes;
      items.push({
        id: entry.id,
        agent: 'antigravity',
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
        groupKey: 'agy_protected_core',
        groupTitle: 'Antigravity 核心数据库与系统组件',
      });
    }
  }

  // Custom Antigravity ecosystem entries (workspaces / containers / skills) — full mode only
  let extraAgyBytes = 0;
  let extraAgyMediumBytes = 0;

  if (mode === 'full') {
    for (const cw of customWorkspaces.filter((c) => c.agent === 'antigravity')) {
      if (!(await pathExists(cw.path))) continue;
      if (cw.kind === 'protected_dir' || cw.kind === 'tool_root') {
        const s = await getDirStats(cw.path);
        extraAgyBytes += s.totalBytes;
        const badge = cw.path.toLowerCase().includes('skill') ? '技能插件' : '系统保护';
        items.push({
          id: `agy-lock-custom-${cw.id}`,
          agent: 'antigravity',
          kind: 'protected',
          name: `${cw.label}（${badge}）`,
          origin: '你在设置中纳入保护的 Antigravity 目录',
          path: cw.path,
          sizeBytes: s.totalBytes,
          mtimeMs: Date.now(),
          riskLevel: 'forbidden',
          importance: 4,
          chips: ['系统锁定'],
          whatIsIt: badge === '技能插件' ? '全局自建 Skills 母本目录。' : '你指定的受保护目录。',
          consequence: '删除会导致相关工作流技能或重要资产丢失。',
          reversibility: '已锁定保护。',
          evidence: `共 ${s.fileCount} 个文件（${formatBytesCompact(s.totalBytes)}）。`,
          technicalEvidence: cw.path,
          suggestion: '重要资产，永久保留。',
          deleteChannel: 'blocked',
          category: badge,
          cardBadge: badge,
          cardStat: formatBytesCompact(s.totalBytes),
          groupKey: 'agy_protected_core',
          groupTitle: 'Antigravity 核心数据库与系统组件',
        });
      } else if (cw.kind === 'container') {
        const cRes = await scanWorkspaceContainer(cw.path, 'antigravity');
        items.push(...cRes.items);
        extraAgyBytes += cRes.totalBytes;
        extraAgyMediumBytes += cRes.items
          .filter((i) => i.riskLevel === 'medium')
          .reduce((s, i) => s + i.sizeBytes, 0);
      } else {
        const cwRes = await scanSingleWorkspace(cw.path, 'antigravity', cw.label);
        items.push(...cwRes.items);
        extraAgyBytes += cwRes.totalBytes;
        extraAgyMediumBytes += cwRes.items
          .filter((i) => i.riskLevel === 'medium')
          .reduce((s, i) => s + i.sizeBytes, 0);
      }
    }
  }

  const lowRiskItems = items.filter((i) => i.riskLevel === 'low');
  const mediumRiskItems = items.filter((i) => i.riskLevel === 'medium');
  const forbiddenItems = items.filter((i) => i.riskLevel === 'forbidden');
  const totalBytesWithAll =
    agyStats.totalBytes + updaterStats.totalBytes + roamingAgyBytes + extraAgyBytes;
  const accountedBytes =
    lowRiskItems.reduce((s, i) => s + i.sizeBytes, 0) +
    brainTotalBytes +
    extraAgyMediumBytes +
    forbiddenItems.reduce((s, i) => s + i.sizeBytes, 0);

  return {
    summary: {
      id: 'antigravity',
      name: 'Antigravity',
      rootPath,
      exists,
      totalBytes: totalBytesWithAll,
      accountedBytes: Math.min(totalBytesWithAll, accountedBytes),
      lowRiskBytes: lowRiskItems.reduce((s, i) => s + i.sizeBytes, 0),
      mediumRiskBytes: brainTotalBytes + extraAgyMediumBytes,
      forbiddenBytes: forbiddenItems.reduce((s, i) => s + i.sizeBytes, 0),
      itemCount: items.length,
      lowRiskCount: lowRiskItems.length,
      mediumRiskCount: mediumRiskItems.length,
      forbiddenCount: forbiddenItems.length,
      meta: {
        brainConvCount,
        brainTotalBytes,
        convDbBytes,
        updaterBytes: updaterStats.totalBytes,
        roamingAgyBytes,
      },
      warnings,
    },
    items,
  };
}
