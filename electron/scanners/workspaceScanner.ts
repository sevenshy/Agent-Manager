import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, ScanItem } from '../../src/shared/types';
import {
  detectImageFormatShort,
  formatBytesCompact,
  getDirStats,
  humanizeFileNameForCard,
  makeStableId,
  pathExists,
  walkDirectoryFiles,
} from './fsUtils';

const MAX_INDIVIDUAL_TEMP_FILES = 500;
const DORMANCY_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const LARGE_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

const AGENT_LABEL: Record<AgentId, string> = {
  dsh: 'DSH',
  antigravity: 'Antigravity',
  codex: 'Codex',
  shared: '共用',
};

function makeId(prefix: string, fullPath: string): string {
  return makeStableId(prefix, fullPath);
}

function isOfficeOrTempJunk(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower.startsWith('~$') && /\.(doc|docx|xls|xlsx|ppt|pptx)$/.test(lower)) return true;
  if (lower.endsWith('.tmp') || lower === 'thumbs.db' || lower === '.ds_store') return true;
  return false;
}

async function detectBuildCacheEvidence(
  wsDir: string,
  dirName: string,
  siblingNames: Set<string>,
): Promise<{ matched: boolean; evidence: string; lockMtimeMs: number }> {
  const lower = dirName.toLowerCase();
  const hasFile = (n: string) => siblingNames.has(n.toLowerCase());
  const hasExt = (ext: string) => [...siblingNames].some((s) => s.endsWith(ext));

  const getMtime = async (candidate: string) => {
    try {
      const st = await fs.promises.stat(path.join(wsDir, candidate));
      return st.mtimeMs;
    } catch {
      return 0;
    }
  };

  if (lower === 'node_modules' && hasFile('package.json')) {
    return {
      matched: true,
      evidence: '同级存在 package.json，可随时通过 npm install 重建',
      lockMtimeMs: await getMtime('package.json'),
    };
  }
  if (
    ['.next', '.nuxt', 'dist', 'dist-electron', 'build'].includes(lower) &&
    (hasFile('package.json') || hasFile('tsconfig.json'))
  ) {
    return {
      matched: true,
      evidence: '同级存在 package.json/tsconfig.json，属可重新编译的构建产物',
      lockMtimeMs: (await getMtime('package.json')) || (await getMtime('tsconfig.json')),
    };
  }
  if (lower === 'target' && hasFile('Cargo.toml')) {
    return {
      matched: true,
      evidence: '同级存在 Cargo.toml，可随时通过 cargo build 重建',
      lockMtimeMs: await getMtime('Cargo.toml'),
    };
  }
  if (['bin', 'obj'].includes(lower) && (hasExt('.csproj') || hasExt('.sln'))) {
    return {
      matched: true,
      evidence: '同级存在 .NET 项目文件，可随时通过 dotnet build 重建',
      lockMtimeMs: 0,
    };
  }
  if (['__pycache__', '.pytest_cache', '.venv', 'venv'].includes(lower)) {
    return {
      matched: true,
      evidence: 'Python 字节码缓存或虚拟环境，可重新生成',
      lockMtimeMs: 0,
    };
  }
  return { matched: false, evidence: '', lockMtimeMs: 0 };
}

export interface WorkspaceScanOutput {
  items: ScanItem[];
  totalBytes: number;
  accountedBytes: number;
}

export async function scanSingleWorkspace(
  wsDir: string,
  agent: AgentId,
  wsLabel?: string,
): Promise<WorkspaceScanOutput> {
  if (!(await pathExists(wsDir))) {
    return { items: [], totalBytes: 0, accountedBytes: 0 };
  }

  const label = wsLabel || path.basename(wsDir) || wsDir;
  const agentName = AGENT_LABEL[agent];
  const items: ScanItem[] = [];
  let totalBytes = 0;
  let accountedBytes = 0;

  let topEntries: fs.Dirent[];
  try {
    topEntries = await fs.promises.readdir(wsDir, { withFileTypes: true });
  } catch {
    return { items: [], totalBytes: 0, accountedBytes: 0 };
  }

  const siblingNames = new Set(topEntries.map((e) => e.name.toLowerCase()));
  const wsDirStat = await fs.promises.stat(wsDir).catch(() => null);
  const now = Date.now();

  let miscProjectBytes = 0;
  let miscProjectFiles = 0;
  let miscTruncated = false;
  let hasRules = false;
  let rulesBytes = 0;

  let hasDeliverables = false;
  const delivEntry = topEntries.find((e) => e.isDirectory() && e.name === '交付物');
  if (delivEntry) {
    try {
      const dChildren = await fs.promises.readdir(path.join(wsDir, '交付物'));
      hasDeliverables = dChildren.length > 0;
    } catch {
      hasDeliverables = false;
    }
  }

  const countImmediateChildren = async (
    dirPath: string,
  ): Promise<{ subDirs: number; subFiles: number }> => {
    try {
      const list = await fs.promises.readdir(dirPath, { withFileTypes: true });
      let subDirs = 0;
      let subFiles = 0;
      for (const e of list) {
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) subDirs += 1;
        else if (e.isFile()) subFiles += 1;
      }
      return { subDirs, subFiles };
    } catch {
      return { subDirs: 0, subFiles: 0 };
    }
  };

  for (const entry of topEntries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(wsDir, entry.name);

    if (entry.isDirectory()) {
      // 1) 中间产物/ — expand individual files (capped at 120 largest)
      if (entry.name === '中间产物') {
        const files = await walkDirectoryFiles(fullPath, { maxDepth: 8, maxFiles: 10000 });
        const dirBytes = files.reduce((s, f) => s + f.sizeBytes, 0);
        totalBytes += dirBytes;
        accountedBytes += dirBytes;

        const sorted = [...files].sort((a, b) => b.sizeBytes - a.sizeBytes);
        const shown = sorted.slice(0, MAX_INDIVIDUAL_TEMP_FILES);
        const rest = sorted.slice(MAX_INDIVIDUAL_TEMP_FILES);

        for (const f of shown) {
          const fmt = await detectImageFormatShort(f.fullPath);
          const isImg = fmt !== null;
          const daysIdle = f.mtimeMs
            ? Math.max(0, Math.floor((now - f.mtimeMs) / (24 * 60 * 60 * 1000)))
            : 0;
          const idleHint = daysIdle >= 30
            ? `已 ${daysIdle} 天未动`
            : daysIdle >= 14
              ? `已 ${daysIdle} 天未动`
              : daysIdle === 0
                ? '今天修改过'
                : `${daysIdle} 天前修改`;
          const delivHint = hasDeliverables
            ? '同工作区已存在交付物成品，请结合预览判断过程文件是否仍需保留。'
            : '同工作区暂未检测到交付物成品，建议先点开预览或问 DeepSeek 再决定。';
          items.push({
            id: makeId(`${agent}-wstmp`, f.fullPath),
            agent,
            kind: isImg ? 'image' : 'cache',
            name: `${label} · ${humanizeFileNameForCard(path.basename(f.fullPath), f.mtimeMs, '过程文件')}`,
            origin: `工作区「${label}」中间产物 · ${idleHint}${hasDeliverables ? ' · 已有交付物' : ''}`,
            path: f.fullPath,
            sizeBytes: f.sizeBytes,
            mtimeMs: f.mtimeMs,
            riskLevel: 'medium',
            importance: daysIdle >= 30 ? 2 : 3,
            chips: ['可隔离还原', '在线可清'],
            whatIsIt: `项目「${label}」制作过程中生成的临时脚本、草稿或素材文件（${idleHint}）。`,
            consequence: '不会影响「交付物/」里的最终成品；如需重跑旧脚本可从隔离区还原。',
            reversibility: '默认不自动勾选，移入隔离区后随时可一键还原。',
            evidence: `${idleHint} · 位于 ${label}\\中间产物\\${f.relPath}。`,
            technicalEvidence: `文件大小 ${formatBytesCompact(f.sizeBytes)} · 路径 ${f.fullPath}`,
            suggestion: delivHint,
            previewableImage: isImg,
            deleteChannel: 'quarantine',
            category: '工作区中间产物',
            cardBadge: fmt ?? (daysIdle >= 30 ? '超过30天' : daysIdle >= 14 ? '超过14天' : '过程文件'),
            cardStat: `${daysIdle}天未动 · ${formatBytesCompact(f.sizeBytes)}`,
            groupKey: `${agent}_workspace_temp`,
            groupTitle: `${agentName} 工作区中间产物（需人工确认）`,
          });
        }

        if (rest.length > 0) {
          const restBytes = rest.reduce((s, f) => s + f.sizeBytes, 0);
          items.push({
            id: makeId(`${agent}-wstmp-rest`, fullPath),
            agent,
            kind: 'other',
            name: `${label} · 其余 ${rest.length} 个小中间产物`,
            origin: `工作区「${label}」中间产物汇总`,
            path: fullPath,
            sizeBytes: restBytes,
            mtimeMs: now,
            riskLevel: 'medium',
            importance: 2,
            chips: ['系统锁定'],
            whatIsIt: `体积较小的其余 ${rest.length} 个过程文件汇总。`,
            consequence: '避免列表刷屏暂按汇总展示，可右键打开文件夹管理。',
            reversibility: '仅供空间查看。',
            evidence: `共 ${rest.length} 个小文件（${formatBytesCompact(restBytes)}）。`,
            technicalEvidence: fullPath,
            suggestion: '需要逐个清理时右键打开文件夹。',
            deleteChannel: 'blocked',
            category: '工作区中间产物',
            cardBadge: '过程文件',
            cardStat: `${rest.length} 文件`,
            groupKey: `${agent}_workspace_temp_summary`,
            groupTitle: `${agentName} 工作区其余小文件`,
          });
        }
        continue;
      }

      // 2) 备份/
      if (entry.name === '备份') {
        const files = await walkDirectoryFiles(fullPath, { maxDepth: 8, maxFiles: 5000 });
        const dirBytes = files.reduce((s, f) => s + f.sizeBytes, 0);
        totalBytes += dirBytes;
        accountedBytes += dirBytes;

        const sorted = [...files].sort((a, b) => b.sizeBytes - a.sizeBytes);
        const shown = sorted.slice(0, 60);
        for (const f of shown) {
          items.push({
            id: makeId(`${agent}-wsbak`, f.fullPath),
            agent,
            kind: 'other',
            name: `${label} 备份 · ${humanizeFileNameForCard(path.basename(f.fullPath), f.mtimeMs, '历史备份')}`,
            origin: `工作区「${label}」修改前留存的回滚副本`,
            path: f.fullPath,
            sizeBytes: f.sizeBytes,
            mtimeMs: f.mtimeMs,
            riskLevel: 'low',
            importance: 2,
            chips: ['可隔离还原', '在线可清'],
            whatIsIt: '之前改文件或配置前自动/手动留下的回滚备份。',
            consequence: '删除后无法直接用这份旧副本回滚（不影响当前最新文件）。',
            reversibility: '会先放进隔离区，随时可一键还原。',
            evidence: `位于 ${label}\\备份\\${f.relPath}。`,
            technicalEvidence: fullPath,
            suggestion: '确认新版本稳定后可移入隔离区。',
            deleteChannel: 'quarantine',
            category: '历史备份',
            cardBadge: '历史备份',
            cardStat: formatBytesCompact(f.sizeBytes),
            groupKey: `${agent}_workspace_backup`,
            groupTitle: `${agentName} 工作区历史备份`,
          });
        }
        continue;
      }

      // 3) 交付物/ (importance 4, protected)
      if (entry.name === '交付物') {
        const [stats, childMeta] = await Promise.all([
          getDirStats(fullPath),
          countImmediateChildren(fullPath),
        ]);
        totalBytes += stats.totalBytes;
        accountedBytes += stats.totalBytes;
        if (stats.totalBytes > 0) {
          const statParts: string[] = [];
          if (childMeta.subDirs > 0) statParts.push(`${childMeta.subDirs} 子目录`);
          statParts.push(`${stats.fileCount} 文件`);
          statParts.push(formatBytesCompact(stats.totalBytes));
          items.push({
            id: makeId(`${agent}-wsdeliv`, fullPath),
            agent,
            kind: 'protected',
            name: `${label} · 交付物（最终成品）`,
            origin: `工作区「${label}」产出的正式成品文件夹`,
            path: fullPath,
            sizeBytes: stats.totalBytes,
            mtimeMs: now,
            riskLevel: 'forbidden',
            importance: 4,
            chips: ['系统锁定'],
            whatIsIt: `工作区「${label}」的正式文档、设计稿、原型或最终成品集合（含 ${childMeta.subDirs} 个子目录、${stats.fileCount} 个文件）。`,
            consequence: '删除会永久丢失最终成果，属于重要个人资产。',
            reversibility: '已锁定保护，禁止在本软件内清理。',
            evidence: `共 ${childMeta.subDirs} 个子目录、${stats.fileCount} 个文件（${formatBytesCompact(stats.totalBytes)}）。`,
            technicalEvidence: fullPath,
            suggestion: '重要成品，默认保护不动；点击卡片可在右侧查看内部文件明细。',
            deleteChannel: 'blocked',
            category: '重要成品',
            cardBadge: '文件夹',
            cardStat: statParts.join(' · '),
            groupKey: `${agent}_workspace_assets`,
            groupTitle: `${agentName} 工作区成品与项目代码`,
          });
        }
        continue;
      }

      // 4) 规则/
      if (entry.name === '规则') {
        const stats = await getDirStats(fullPath);
        totalBytes += stats.totalBytes;
        accountedBytes += stats.totalBytes;
        hasRules = true;
        rulesBytes += stats.totalBytes;
        continue;
      }

      // 5) Evidence-based reconstructible build caches + 30-day dormancy check
      const buildCheck = await detectBuildCacheEvidence(wsDir, entry.name, siblingNames);
      if (buildCheck.matched) {
        const stats = await getDirStats(fullPath);
        totalBytes += stats.totalBytes;
        accountedBytes += stats.totalBytes;
        if (stats.totalBytes > 0) {
          const refMtime = buildCheck.lockMtimeMs || wsDirStat?.mtimeMs || now;
          const isDormant = now - refMtime >= DORMANCY_MS;
          const daysIdle = Math.max(0, Math.floor((now - refMtime) / (24 * 60 * 60 * 1000)));
          items.push({
            id: makeId(`${agent}-wsdep`, fullPath),
            agent,
            kind: 'cache',
            name: `${label} · ${entry.name}${isDormant ? '（休眠项目）' : '（活跃依赖）'}`,
            origin: isDormant
              ? `超过 ${daysIdle} 天未改动的项目依赖/构建产物`
              : `最近仍在开发的项目依赖/构建产物`,
            path: fullPath,
            sizeBytes: stats.totalBytes,
            mtimeMs: refMtime,
            riskLevel: 'medium',
            importance: isDormant ? 2 : 3,
            chips: ['自动重建'],
            whatIsIt: isDormant
              ? `休眠项目（${daysIdle} 天未修改）的可重建构建缓存，非手写源码。`
              : '正在开发中的项目依赖或编译产物，非手写源码。',
            consequence: '删除后需要重新运行安装/构建命令才能启动该项目。',
            reversibility: '避免搬运上万小文件，请右键打开文件夹按需手动删除。',
            evidence: `${buildCheck.evidence} · 共 ${stats.fileCount} 个文件。`,
            technicalEvidence: fullPath,
            suggestion: isDormant
              ? '长期休眠项目，可右键定位后手动删除释放大空间。'
              : '活跃开发项目，建议保留。',
            deleteChannel: 'blocked',
            category: isDormant ? '休眠构建缓存' : '构建依赖',
            cardBadge: isDormant ? '休眠缓存' : '构建依赖',
            cardStat: formatBytesCompact(stats.totalBytes),
            groupKey: `${agent}_workspace_deps`,
            groupTitle: `${agentName} 工作区构建依赖（可重建）`,
          });
        }
        continue;
      }

      // 6) Other directories — detect universal temp/Office junk & >50 MB Large File Radar
      const skipDeep = entry.name === '.git';
      const subFiles = skipDeep ? [] : await walkDirectoryFiles(fullPath, { maxDepth: 4, maxFiles: 5000 });
      if (!skipDeep && subFiles.length >= 5000) miscTruncated = true;
      const stats = skipDeep ? await getDirStats(fullPath) : {
        totalBytes: subFiles.reduce((s, f) => s + f.sizeBytes, 0),
        fileCount: subFiles.length,
      };
      totalBytes += stats.totalBytes;
      accountedBytes += stats.totalBytes;

      let subtractedBytes = 0;
      for (const sf of subFiles) {
        if (isOfficeOrTempJunk(path.basename(sf.fullPath))) {
          subtractedBytes += sf.sizeBytes;
          items.push({
            id: makeId(`${agent}-wsjunk`, sf.fullPath),
            agent,
            kind: 'cache',
            name: `临时垃圾 · ${humanizeFileNameForCard(path.basename(sf.fullPath), sf.mtimeMs, '临时文件')}`,
            origin: `工作区「${label}」里的系统/Office 临时残留`,
            path: sf.fullPath,
            sizeBytes: sf.sizeBytes,
            mtimeMs: sf.mtimeMs,
            riskLevel: 'low',
            importance: 1,
            chips: ['可隔离还原', '在线可清'],
            whatIsIt: 'Office 锁定临时文件（~$*）、系统缩略图缓存或 .tmp 残余。',
            consequence: '无任何影响，不属于你的正式文档或代码。',
            reversibility: '会先放进隔离区，随时可一键还原。',
            evidence: `匹配通用临时垃圾规则：${path.basename(sf.fullPath)}。`,
            technicalEvidence: sf.fullPath,
            suggestion: '放心移入隔离区清理。',
            deleteChannel: 'quarantine',
            category: '临时垃圾',
            cardBadge: '临时垃圾',
            cardStat: formatBytesCompact(sf.sizeBytes),
            groupKey: `${agent}_workspace_junk`,
            groupTitle: `${agentName} 工作区临时垃圾`,
          });
        } else if (sf.sizeBytes >= LARGE_FILE_BYTES) {
          subtractedBytes += sf.sizeBytes;
          items.push({
            id: makeId(`${agent}-wslarge`, sf.fullPath),
            agent,
            kind: 'other',
            name: `大文件 · ${humanizeFileNameForCard(path.basename(sf.fullPath), sf.mtimeMs, '大文件')}`,
            origin: `工作区「${label}」内超过 50 MB 的单个大文件`,
            path: sf.fullPath,
            sizeBytes: sf.sizeBytes,
            mtimeMs: sf.mtimeMs,
            riskLevel: 'medium',
            importance: 3,
            chips: ['系统锁定'],
            whatIsIt: '大文件雷达发现的超大单文件（视频/压缩包/模型/素材等），不会自动当垃圾删除。',
            consequence: '请先确认是否仍有用途，本软件不替你决定删留。',
            reversibility: '如需清理，请右键「打开文件所在位置」确认后手动处理。',
            evidence: `单文件体积 ${formatBytesCompact(sf.sizeBytes)}。`,
            technicalEvidence: sf.fullPath,
            suggestion: '人工判断去留，支持手动确认后移入隔离区（可还原）。',
            deleteChannel: 'quarantine',
            category: '大文件雷达',
            cardBadge: '大文件雷达',
            cardStat: formatBytesCompact(sf.sizeBytes),
            groupKey: `${agent}_large_files`,
            groupTitle: `${agentName} 大文件雷达（≥50 MB）`,
          });
        }
      }

      miscProjectBytes += Math.max(0, stats.totalBytes - subtractedBytes);
      miscProjectFiles += stats.fileCount;
    } else if (entry.isFile()) {
      const st = await fs.promises.stat(fullPath).catch(() => null);
      const sz = st?.size ?? 0;
      totalBytes += sz;
      accountedBytes += sz;

      if (isOfficeOrTempJunk(entry.name)) {
        items.push({
          id: makeId(`${agent}-wsjunk`, fullPath),
          agent,
          kind: 'cache',
          name: `临时垃圾 · ${humanizeFileNameForCard(entry.name, st?.mtimeMs, '临时文件')}`,
          origin: `工作区「${label}」根目录临时残留`,
          path: fullPath,
          sizeBytes: sz,
          mtimeMs: st?.mtimeMs ?? 0,
          riskLevel: 'low',
          importance: 1,
          chips: ['可隔离还原', '在线可清'],
          whatIsIt: 'Office 锁定临时文件、Thumbs.db 或 .tmp 残余。',
          consequence: '无任何影响。',
          reversibility: '会先放进隔离区，随时可一键还原。',
          evidence: `匹配通用临时垃圾规则：${entry.name}。`,
          technicalEvidence: fullPath,
          suggestion: '放心移入隔离区清理。',
          deleteChannel: 'quarantine',
          category: '临时垃圾',
          cardBadge: '临时垃圾',
          cardStat: formatBytesCompact(sz),
          groupKey: `${agent}_workspace_junk`,
          groupTitle: `${agentName} 工作区临时垃圾`,
        });
      } else if (sz >= LARGE_FILE_BYTES) {
        items.push({
          id: makeId(`${agent}-wslarge`, fullPath),
          agent,
          kind: 'other',
          name: `大文件 · ${humanizeFileNameForCard(entry.name, st?.mtimeMs, '大文件')}`,
          origin: `工作区「${label}」内超过 50 MB 的单个大文件`,
          path: fullPath,
          sizeBytes: sz,
          mtimeMs: st?.mtimeMs ?? 0,
          riskLevel: 'medium',
          importance: 3,
          chips: ['系统锁定'],
          whatIsIt: '大文件雷达发现的超大单文件，不会自动当垃圾删除。',
          consequence: '请先确认是否仍有用途。',
          reversibility: '右键定位后手动决定去留。',
          evidence: `单文件体积 ${formatBytesCompact(sz)}。`,
          technicalEvidence: fullPath,
          suggestion: '人工判断去留，支持手动确认后移入隔离区（可还原）。',
          deleteChannel: 'quarantine',
          category: '大文件雷达',
          cardBadge: '大文件雷达',
          cardStat: formatBytesCompact(sz),
          groupKey: `${agent}_large_files`,
          groupTitle: `${agentName} 大文件雷达（≥50 MB）`,
        });
      } else if (/^(agents|gemini|claude)(\.local)?\.md$/i.test(entry.name)) {
        hasRules = true;
        rulesBytes += sz;
      } else {
        miscProjectBytes += sz;
        miscProjectFiles += 1;
      }
    }
  }

  if (hasRules && rulesBytes > 0) {
    items.push({
      id: makeId(`${agent}-wsrules`, wsDir),
      agent,
      kind: 'protected',
      name: `${label} · 规则与 AGENTS.md`,
      origin: `工作区「${label}」专属协作规则与说明`,
      path: wsDir,
      sizeBytes: rulesBytes,
      mtimeMs: now,
      riskLevel: 'forbidden',
      importance: 4,
      chips: ['系统锁定'],
      whatIsIt: '指导 Agent 在该工作区内怎么干活的规则与交接文档。',
      consequence: '删除会导致项目专属约束丢失。',
      reversibility: '已锁定保护，禁止清理。',
      evidence: `约 ${formatBytesCompact(rulesBytes)}。`,
      technicalEvidence: `${wsDir}\\(AGENTS.md / 规则\\)`,
      suggestion: '保持锁定不动。',
      deleteChannel: 'blocked',
      category: '规则文档',
      cardBadge: '规则文档',
      cardStat: formatBytesCompact(rulesBytes),
      groupKey: `${agent}_workspace_assets`,
      groupTitle: `${agentName} 工作区成品与项目代码`,
    });
  }

  if (miscProjectBytes > 0) {
    items.push({
      id: makeId(`${agent}-wscode`, wsDir),
      agent,
      kind: 'protected',
      name: `${label} · 项目源码与正文文件`,
      origin: `工作区「${label}」的代码、配置与日常文件`,
      path: wsDir,
      sizeBytes: miscProjectBytes,
      mtimeMs: now,
      riskLevel: 'forbidden',
      importance: 4,
      chips: ['系统锁定'],
      whatIsIt: '除临时垃圾、缓存、备份与成品外的所有工作区主体文件。',
      consequence: '删除会丢失项目代码或资料。',
      reversibility: '已锁定保护，禁止在本软件内清理。',
      evidence: miscTruncated
        ? `约 ${miscProjectFiles}+ 个文件（约 ${formatBytesCompact(miscProjectBytes)}，触发 5000 文件安全上限估算）。`
        : `共 ${miscProjectFiles} 个文件（${formatBytesCompact(miscProjectBytes)}）。`,
      technicalEvidence: wsDir,
      suggestion: '正常项目资产，默认保护。',
      deleteChannel: 'blocked',
      category: '项目代码',
      cardBadge: '项目代码',
      cardStat: miscTruncated
        ? `约 ${formatBytesCompact(miscProjectBytes)}（估算）`
        : `${miscProjectFiles} 文件 · ${formatBytesCompact(miscProjectBytes)}`,
      groupKey: `${agent}_workspace_assets`,
      groupTitle: `${agentName} 工作区成品与项目代码`,
    });
  }

  return { items, totalBytes, accountedBytes };
}

export async function scanWorkspaceContainer(
  containerDir: string,
  agent: AgentId,
): Promise<WorkspaceScanOutput> {
  if (!(await pathExists(containerDir))) {
    return { items: [], totalBytes: 0, accountedBytes: 0 };
  }

  const allItems: ScanItem[] = [];
  let totalBytes = 0;
  let accountedBytes = 0;

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(containerDir, { withFileTypes: true });
  } catch {
    return { items: [], totalBytes: 0, accountedBytes: 0 };
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(containerDir, entry.name);
    if (entry.isDirectory()) {
      const sub = await scanSingleWorkspace(fullPath, agent, entry.name);
      allItems.push(...sub.items);
      totalBytes += sub.totalBytes;
      accountedBytes += sub.accountedBytes;
    } else if (entry.isFile()) {
      const st = await fs.promises.stat(fullPath).catch(() => null);
      const sz = st?.size ?? 0;
      totalBytes += sz;
      accountedBytes += sz;
      allItems.push({
        id: makeId(`${agent}-wsrootfile`, fullPath),
        agent,
        kind: 'protected',
        name: entry.name,
        origin: `工作区根目录 ${path.basename(containerDir)} 下的文件`,
        path: fullPath,
        sizeBytes: sz,
        mtimeMs: st?.mtimeMs ?? 0,
        riskLevel: 'forbidden',
        importance: 4,
        chips: ['系统锁定'],
        whatIsIt: '放在工作区根目录的文件。',
        consequence: '删除可能丢失资料或配置。',
        reversibility: '已锁定保护。',
        evidence: formatBytesCompact(sz),
        technicalEvidence: fullPath,
        suggestion: '保持锁定。',
        deleteChannel: 'blocked',
        category: '项目代码',
        cardBadge: '项目代码',
        cardStat: formatBytesCompact(sz),
        groupKey: `${agent}_workspace_assets`,
        groupTitle: `${AGENT_LABEL[agent]} 工作区成品与项目代码`,
      });
    }
  }

  return { items: allItems, totalBytes, accountedBytes };
}
