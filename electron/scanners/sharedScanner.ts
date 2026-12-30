import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSummary, CustomWorkspaceEntry, ScanItem } from '../../src/shared/types';
import { formatBytesCompact, getDirStats, makeStableId, pathExists } from './fsUtils';
import { scanSingleWorkspace, scanWorkspaceContainer } from './workspaceScanner';

export async function scanShared(
  customWorkspaces: CustomWorkspaceEntry[] = [],
  mode: 'quick' | 'full' = 'full',
): Promise<{ summary: AgentSummary; items: ScanItem[] }> {
  const roamingGeminiPath = path.join(os.homedir(), 'AppData', 'Roaming', 'gemini');
  const items: ScanItem[] = [];
  let totalBytes = 0;
  let accountedBytes = 0;
  const warnings: string[] = [];

  if (mode === 'full') {
    // 1) AppData\Roaming\gemini (standard cross-machine path if present)
    if (await pathExists(roamingGeminiPath)) {
      const gStats = await getDirStats(roamingGeminiPath);
      totalBytes += gStats.totalBytes;
      accountedBytes += gStats.totalBytes;
      items.push({
        id: 'shared-roaming-gemini',
        agent: 'shared',
        kind: 'protected',
        name: 'Gemini 相关桌面缓存（AppData）',
        origin: 'AppData\\Roaming\\gemini 生成的缓存与配置数据',
        path: roamingGeminiPath,
        sizeBytes: gStats.totalBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 5,
        chips: ['系统锁定'],
        whatIsIt: '系统用户目录中与 Gemini 相关的运行缓存数据。',
        consequence: '删除可能影响相关桌面组件或登录状态。',
        reversibility: '当前保守锁定，禁止直接清理。',
        evidence: `共 ${gStats.fileCount} 个文件（${formatBytesCompact(gStats.totalBytes)}）。`,
        technicalEvidence: roamingGeminiPath,
        suggestion: '保持锁定不动。',
        deleteChannel: 'blocked',
        category: '桌面缓存',
        cardBadge: '桌面缓存',
        cardStat: formatBytesCompact(gStats.totalBytes),
        groupKey: 'shared_knowledge',
        groupTitle: '个人知识库与共享配置',
      });
    }

    // 1b) Standard cross-machine AI/MCP runtime caches (only included if present & non-empty)
    const home = os.homedir();
    const runtimeCaches: Array<{ id: string; dir: string; name: string; desc: string; badge: string }> = [
      {
        id: 'shared-cache-npm',
        dir: path.join(home, 'AppData', 'Local', 'npm-cache'),
        name: 'Node / npx 运行缓存（npm-cache）',
        desc: '通过 npx 启动各类 MCP 服务器与前端工具链产生的本地包缓存。',
        badge: '运行缓存',
      },
      {
        id: 'shared-cache-uv',
        dir: path.join(home, 'AppData', 'Local', 'uv', 'cache'),
        name: 'Python uv 运行缓存',
        desc: '通过 uv / uvx 运行 Python MCP 与 AI 脚本产生的本地依赖缓存。',
        badge: '运行缓存',
      },
      {
        id: 'shared-cache-playwright',
        dir: path.join(home, 'AppData', 'Local', 'ms-playwright'),
        name: 'Playwright 浏览器运行时缓存',
        desc: '浏览器自动化 MCP / Agent 工具下载的无头浏览器内核。',
        badge: '浏览器内核',
      },
      {
        id: 'shared-cache-ollama',
        dir: path.join(home, '.ollama', 'models'),
        name: 'Ollama 本地大模型权重',
        desc: '本机 Ollama 下载保存的离线大模型文件（只读保护，禁止误删）。',
        badge: '本地模型',
      },
      {
        id: 'shared-cache-hf',
        dir: path.join(home, '.cache', 'huggingface'),
        name: 'HuggingFace 本地模型缓存',
        desc: '本地 AI 工具拉取的 HuggingFace 模型与分词器缓存。',
        badge: '本地模型',
      },
      {
        id: 'shared-cache-whisper',
        dir: path.join(home, '.cache', 'whisper'),
        name: 'Whisper 语音模型缓存',
        desc: '本地语音转写工具下载的 Whisper 模型权重文件。',
        badge: '本地模型',
      },
    ];
    for (const rc of runtimeCaches) {
      if (!(await pathExists(rc.dir))) continue;
      const st = await getDirStats(rc.dir);
      if (st.totalBytes <= 0) continue;
      totalBytes += st.totalBytes;
      accountedBytes += st.totalBytes;
      items.push({
        id: rc.id,
        agent: 'shared',
        kind: 'protected',
        name: rc.name,
        origin: `跨端通用 AI 运行时目录（${rc.dir}）`,
        path: rc.dir,
        sizeBytes: st.totalBytes,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        importance: 4,
        chips: ['系统锁定'],
        whatIsIt: rc.desc,
        consequence: '直接删除可能导致依赖它的 MCP 服务器或离线模型需要重新下载。',
        reversibility: '当前只读统计与保护；如需释放缓存请使用对应官方命令（如 npm cache clean / uv cache clean）。',
        evidence: `共 ${st.fileCount} 个文件（${formatBytesCompact(st.totalBytes)}）。`,
        technicalEvidence: rc.dir,
        suggestion: '保持只读保护，需要时按官方命令清理。',
        deleteChannel: 'blocked',
        category: rc.badge,
        cardBadge: rc.badge,
        cardStat: formatBytesCompact(st.totalBytes),
        groupKey: 'shared_runtime_caches',
        groupTitle: 'AI / MCP 通用运行时与模型缓存',
      });
    }

    // 2) User-configured custom shared directories (tool roots / knowledge base / workspaces)
    for (const cw of customWorkspaces.filter((c) => c.agent === 'shared')) {
      if (!(await pathExists(cw.path))) continue;
      if (cw.kind === 'tool_root') {
        try {
          const entries = await fs.promises.readdir(cw.path, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const fullPath = path.join(cw.path, entry.name);
            if (entry.isDirectory()) {
              const stats = await getDirStats(fullPath);
              totalBytes += stats.totalBytes;
              accountedBytes += stats.totalBytes;
              items.push({
                id: makeStableId('shared-tool', fullPath),
                agent: 'shared',
                kind: 'protected',
                name: `共用工具 · ${entry.name}`,
                origin: `自定义工具箱目录（${cw.label}）`,
                path: fullPath,
                sizeBytes: stats.totalBytes,
                mtimeMs: Date.now(),
                riskLevel: 'forbidden',
                importance: 5,
                chips: ['系统锁定'],
                whatIsIt: `供多端 Agent 共同调用的工具组件「${entry.name}」。`,
                consequence: '删除会导致依赖它的命令、MCP 或脚本失效。',
                reversibility: '已硬锁定保护，禁止在本软件内清理。',
                evidence: `共 ${stats.fileCount} 个文件（${formatBytesCompact(stats.totalBytes)}）。`,
                technicalEvidence: fullPath,
                suggestion: '保持锁定不动；如需卸载请在确认无依赖后手动处理。',
                deleteChannel: 'blocked',
                category: '共用工具',
                cardBadge: '共用工具',
                cardStat: formatBytesCompact(stats.totalBytes),
                groupKey: 'shared_tools_core',
                groupTitle: `共用工具与环境（${cw.label}）`,
              });
            } else if (entry.isFile()) {
              const st = await fs.promises.stat(fullPath).catch(() => null);
              const sz = st?.size ?? 0;
              totalBytes += sz;
              accountedBytes += sz;
              items.push({
                id: makeStableId('shared-toolfile', fullPath),
                agent: 'shared',
                kind: 'protected',
                name: `工具文件 · ${entry.name}`,
                origin: `工具箱根目录（${cw.label}）`,
                path: fullPath,
                sizeBytes: sz,
                mtimeMs: st?.mtimeMs ?? 0,
                riskLevel: 'forbidden',
                importance: 5,
                chips: ['系统锁定'],
                whatIsIt: '放在共用工具箱根目录的脚本或文件。',
                consequence: '删除可能影响相关工具使用。',
                reversibility: '已锁定保护。',
                evidence: formatBytesCompact(sz),
                technicalEvidence: fullPath,
                suggestion: '保持锁定不动。',
                deleteChannel: 'blocked',
                category: '共用工具',
                cardBadge: '共用工具',
                cardStat: formatBytesCompact(sz),
                groupKey: 'shared_tools_core',
                groupTitle: `共用工具与环境（${cw.label}）`,
              });
            }
          }
        } catch {
          warnings.push(`读取工具目录 ${cw.path} 失败`);
        }
      } else if (cw.kind === 'protected_dir') {
        const s = await getDirStats(cw.path);
        totalBytes += s.totalBytes;
        accountedBytes += s.totalBytes;
        const isKb = cw.path.toLowerCase().includes('knowledge');
        items.push({
          id: `shared-protected-${cw.id}`,
          agent: 'shared',
          kind: 'protected',
          name: isKb ? `个人知识库 · ${cw.label}` : `受保护目录 · ${cw.label}`,
          origin: `你在设置中纳入保护的共享目录`,
          path: cw.path,
          sizeBytes: s.totalBytes,
          mtimeMs: Date.now(),
          riskLevel: 'forbidden',
          importance: 4,
          chips: ['系统锁定'],
          whatIsIt: isKb ? '跨项目经验、SOP 与笔记知识库。' : '你指定的重要共享资产目录。',
          consequence: '删除会永久丢失重要个人资产。',
          reversibility: '已硬锁定保护，禁止清理。',
          evidence: `共 ${s.fileCount} 个文件（${formatBytesCompact(s.totalBytes)}）。`,
          technicalEvidence: cw.path,
          suggestion: '核心资产，永久保留。',
          deleteChannel: 'blocked',
          category: isKb ? '知识库' : '受保护目录',
          cardBadge: isKb ? '知识库' : '系统保护',
          cardStat: `${s.fileCount} 个文件`,
          groupKey: 'shared_knowledge',
          groupTitle: '个人知识库与共享配置',
        });
      } else if (cw.kind === 'container') {
        const res = await scanWorkspaceContainer(cw.path, 'shared');
        items.push(...res.items);
        totalBytes += res.totalBytes;
        accountedBytes += res.accountedBytes;
      } else {
        const res = await scanSingleWorkspace(cw.path, 'shared', cw.label);
        items.push(...res.items);
        totalBytes += res.totalBytes;
        accountedBytes += res.accountedBytes;
      }
    }
  }

  const lowRiskItems = items.filter((i) => i.riskLevel === 'low');
  const mediumRiskItems = items.filter((i) => i.riskLevel === 'medium');
  const forbiddenItems = items.filter((i) => i.riskLevel === 'forbidden');
  const firstCustom = customWorkspaces.find((c) => c.agent === 'shared');

  return {
    summary: {
      id: 'shared',
      name: '共用工具与知识库',
      rootPath: firstCustom?.path ?? '可在「设置」中添加',
      exists: items.length > 0,
      totalBytes,
      accountedBytes: Math.min(totalBytes, accountedBytes),
      lowRiskBytes: lowRiskItems.reduce((s, i) => s + i.sizeBytes, 0),
      mediumRiskBytes: mediumRiskItems.reduce((s, i) => s + i.sizeBytes, 0),
      forbiddenBytes: forbiddenItems.reduce((s, i) => s + i.sizeBytes, 0),
      itemCount: items.length,
      lowRiskCount: lowRiskItems.length,
      mediumRiskCount: mediumRiskItems.length,
      forbiddenCount: forbiddenItems.length,
      warnings,
    },
    items,
  };
}
