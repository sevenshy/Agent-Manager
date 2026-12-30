import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentId, CustomWorkspaceEntry, ScanProgressEvent, ScanResult } from '../../src/shared/types';
import { loadConfig } from '../services/configStore';
import { saveScanSnapshot } from '../services/scanCache';
import { discoverSharedFromRulesAndMcp, discoverWorkspaces } from '../services/workspaceDiscovery';
import { scanAntigravity } from './antigravityScanner';
import { scanCodex } from './codexScanner';
import { scanDsh } from './dshScanner';
import { makeStableId, sanitizeCardTitle, setScanActivityHook } from './fsUtils';
import { isForbiddenDeletePath, setRuntimeAllowedSourceRoots } from '../services/safeFsExecutor';
import { scanShared } from './sharedScanner';

function dedupeOverlappingCustomWorkspaces(
  entries: CustomWorkspaceEntry[],
): CustomWorkspaceEntry[] {
  // 按路径长度升序，同 Agent 下父目录覆盖子目录时自动去除重复子项，避免重复计量
  const sorted = [...entries].sort((a, b) => a.path.length - b.path.length);
  const kept: CustomWorkspaceEntry[] = [];
  for (const entry of sorted) {
    const norm = path.resolve(entry.path).toLowerCase();
    const coveredByParent = kept.some((p) => {
      if (p.agent !== entry.agent) return false;
      const pNorm = path.resolve(p.path).toLowerCase();
      return norm === pNorm || norm.startsWith(pNorm + path.sep);
    });
    if (!coveredByParent) kept.push(entry);
  }
  return kept;
}

function formatShortScanPath(dirPath: string): string {
  const parts = dirPath.split(/[\\/]+/).filter(Boolean);
  return parts.slice(-2).join('\\');
}

async function expandNonOverlappingSharedDirs(
  dirPath: string,
  label: string,
  kind: CustomWorkspaceEntry['kind'],
  existingNorms: string[],
  depth = 0,
): Promise<CustomWorkspaceEntry[]> {
  const norm = path.resolve(dirPath).toLowerCase();
  const isCoveredByExisting = existingNorms.some(
    (ep) => norm === ep || norm.startsWith(ep + path.sep),
  );
  if (isCoveredByExisting) return [];

  const coversAnyExisting = existingNorms.some((ep) => ep.startsWith(norm + path.sep));
  if (!coversAnyExisting || depth >= 3) {
    if (coversAnyExisting) return [];
    return [
      {
        id: makeStableId('auto-shared', norm),
        agent: 'shared',
        path: dirPath,
        label,
        kind,
      },
    ];
  }

  // 该自动发现的父目录内已有用户显式配置的子目录：展开未覆盖的兄弟子目录，既不吞掉用户配置也不重复计量
  const out: CustomWorkspaceEntry[] = [];
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const childPath = path.join(dirPath, e.name);
      const expanded = await expandNonOverlappingSharedDirs(
        childPath,
        `${label} · ${e.name}`,
        kind === 'tool_root' ? 'protected_dir' : kind,
        existingNorms,
        depth + 1,
      );
      out.push(...expanded);
    }
  } catch {
    // ignore unreadable dir
  }
  return out;
}

async function runScan(
  mode: 'quick' | 'full',
  onProgress?: (ev: ScanProgressEvent) => void,
): Promise<ScanResult> {
  const startedAt = Date.now();
  const config = await loadConfig();
  const baseCustom = dedupeOverlappingCustomWorkspaces(config.customWorkspaces);
  let effectiveCustom = baseCustom;
  let sharedCustom = baseCustom;
  if (mode === 'full') {
    const [autoShared, autoWorkspaces] = await Promise.all([
      discoverSharedFromRulesAndMcp().catch(() => []),
      discoverWorkspaces().catch(() => []),
    ]);

    const homeNorm = path.resolve(os.homedir()).toLowerCase();
    const isSafeAutoDir = (rawDir: string): boolean => {
      const norm = path.resolve(rawDir).toLowerCase();
      if (/^[a-z]:\\?$/.test(norm)) return false;
      if (norm === homeNorm) return false;
      return true;
    };

    const inferAgentFromDirName = (dirPath: string): AgentId => {
      const base = path.basename(dirPath).toLowerCase();
      if (/\bdsh\b|^dsh[_-]|deepseek/i.test(base)) return 'dsh';
      if (/\bcodex\b|^codex[_-]/i.test(base)) return 'codex';
      if (/antigravity|^agy[_-]|\bgemini\b/i.test(base)) return 'antigravity';
      return 'shared';
    };

    const existingAllNorm = baseCustom.map((e) => path.resolve(e.path).toLowerCase());
    const autoWsEntries: CustomWorkspaceEntry[] = [];
    for (const ws of autoWorkspaces) {
      if (ws.agent === 'shared' || !isSafeAutoDir(ws.path)) continue;
      const wsNorm = path.resolve(ws.path).toLowerCase();
      const covered = existingAllNorm.some(
        (ep) => wsNorm === ep || wsNorm.startsWith(ep + path.sep),
      );
      if (covered) continue;
      autoWsEntries.push({
        id: makeStableId('auto-ws', `${ws.agent}:${wsNorm}`),
        agent: ws.agent,
        path: ws.path,
        label: ws.label,
        kind: ws.kind,
      });
    }
    if (autoWsEntries.length > 0) {
      effectiveCustom = dedupeOverlappingCustomWorkspaces([...baseCustom, ...autoWsEntries]);
    }

    const effectiveNorm = effectiveCustom.map((e) => path.resolve(e.path).toLowerCase());
    const autoSharedEntries: CustomWorkspaceEntry[] = [];
    for (const s of autoShared) {
      if (!isSafeAutoDir(s.path)) continue;
      const inferredAgent = inferAgentFromDirName(s.path);
      const expanded = await expandNonOverlappingSharedDirs(
        s.path,
        s.label,
        s.kind,
        effectiveNorm,
      );
      for (const item of expanded) {
        autoSharedEntries.push({ ...item, agent: inferredAgent });
      }
    }
    if (autoSharedEntries.length > 0) {
      const dedupedAuto = dedupeOverlappingCustomWorkspaces(autoSharedEntries);
      effectiveCustom = dedupeOverlappingCustomWorkspaces([
        ...effectiveCustom,
        ...dedupedAuto.filter((e) => e.agent !== 'shared'),
      ]);
      sharedCustom = [
        ...effectiveCustom,
        ...dedupedAuto.filter((e) => e.agent === 'shared'),
      ];
    } else {
      sharedCustom = effectiveCustom;
    }
  }
  const custom = effectiveCustom;

  let scannedFiles = 0;
  let scannedBytes = 0;
  let lastDir = '';
  let lastEmitAt = 0;
  let doneCount = 0;

  const emit = (
    percent: number,
    stage: string,
    detail: string,
    force = false,
    overrideBytes?: number,
  ) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < 140) return;
    lastEmitAt = now;
    try {
      onProgress?.({
        percent,
        stage,
        detail,
        currentPath: lastDir ? formatShortScanPath(lastDir) : undefined,
        scannedFiles,
        scannedBytes: overrideBytes ?? scannedBytes,
        elapsedMs: now - startedAt,
      });
    } catch {
      // 忽略进度回调异常
    }
  };

  if (mode === 'full') {
    emit(6, '准备扫描', `已加载 ${custom.length} 个去重后自定义目录，开始扫描四大范围…`, true, 0);
    setScanActivityHook((dir, delta, bytesDelta) => {
      scannedFiles += delta;
      scannedBytes += bytesDelta;
      lastDir = dir;
      // 基于已查文件数与已完成端数平滑推进进度条（6% -> 92%）
      const fileRatio = Math.min(1, scannedFiles / 18000);
      const smoothPct = Math.min(92, Math.round(8 + doneCount * 16 + fileRatio * 24));
      emit(smoothPct, '正在扫描文件', `已检查 ${scannedFiles.toLocaleString()} 个文件`);
    });
  }

  const wrapTask = async <T extends { items: unknown[] }>(
    label: string,
    promise: Promise<T>,
  ): Promise<T> => {
    const res = await promise;
    if (mode === 'full') {
      doneCount += 1;
      const pct = Math.min(94, Math.max(doneCount * 22, Math.round(12 + doneCount * 20)));
      emit(
        pct,
        `已完成 ${label}（${doneCount}/4）`,
        `已检查 ${scannedFiles.toLocaleString()} 个文件 · 发现 ${res.items.length} 项记录`,
        true,
      );
    }
    return res;
  };

  try {
    const [dsh, antigravity, codex, shared] = await Promise.all([
      wrapTask('DSH', scanDsh(custom, mode)),
      wrapTask('Antigravity', scanAntigravity(custom, mode)),
      wrapTask('Codex', scanCodex(custom, mode)),
      wrapTask('共用工具与知识库', scanShared(sharedCustom, mode)),
    ]);

    const rawItems = [...dsh.items, ...antigravity.items, ...codex.items, ...shared.items].map(
      (item) => ({ ...item, name: sanitizeCardTitle(item.name, item.mtimeMs) }),
    );
    // 单源一致性对齐：与执行器使用同一套 isForbiddenDeletePath，杜绝“能勾选却移不走”的假复选框
    const dynRoots = new Set<string>();
    const homeLower = path.resolve(os.homedir()).toLowerCase();
    for (const item of rawItems) {
      if (
        (item.riskLevel === 'low' || item.riskLevel === 'medium') &&
        item.deleteChannel === 'quarantine'
      ) {
        const parent = path.dirname(path.resolve(item.path));
        if (!/^[a-zA-Z]:\\?$/.test(parent) && parent.toLowerCase() !== homeLower) {
          dynRoots.add(parent);
        }
      }
    }
    setRuntimeAllowedSourceRoots([...dynRoots]);
    const items = rawItems.map((item) => {
      if (
        (item.riskLevel === 'low' || item.riskLevel === 'medium') &&
        item.deleteChannel === 'quarantine' &&
        isForbiddenDeletePath(item.path)
      ) {
        return {
          ...item,
          riskLevel: 'forbidden' as const,
          deleteChannel: 'blocked' as const,
          chips: item.chips.includes('系统锁定')
            ? item.chips
            : ([...item.chips, '系统锁定'] as typeof item.chips),
        };
      }
      return item;
    });
    const recomputeSummary = (
      summary: (typeof dsh)['summary'],
      agentId: 'dsh' | 'antigravity' | 'codex' | 'shared',
    ) => {
      const list = items.filter((i) => i.agent === agentId);
      const low = list.filter((i) => i.riskLevel === 'low');
      const med = list.filter((i) => i.riskLevel === 'medium');
      const fob = list.filter((i) => i.riskLevel === 'forbidden');
      return {
        ...summary,
        lowRiskBytes: low.reduce((s, i) => s + i.sizeBytes, 0),
        mediumRiskBytes: med.reduce((s, i) => s + i.sizeBytes, 0),
        forbiddenBytes: fob.reduce((s, i) => s + i.sizeBytes, 0),
        lowRiskCount: low.length,
        mediumRiskCount: med.length,
        forbiddenCount: fob.length,
      };
    };
    const dshSummary = recomputeSummary(dsh.summary, 'dsh');
    const agySummary = recomputeSummary(antigravity.summary, 'antigravity');
    const codexSummary = recomputeSummary(codex.summary, 'codex');
    const sharedSummary = recomputeSummary(shared.summary, 'shared');
    const totalBytes =
      dshSummary.totalBytes +
      agySummary.totalBytes +
      codexSummary.totalBytes +
      sharedSummary.totalBytes;
    const totalLowRiskBytes =
      dshSummary.lowRiskBytes +
      agySummary.lowRiskBytes +
      codexSummary.lowRiskBytes +
      sharedSummary.lowRiskBytes;

    const result: ScanResult = {
      scannedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      totalBytes,
      totalLowRiskBytes,
      scanStage: mode,
      agents: {
        dsh: dshSummary,
        antigravity: agySummary,
        codex: codexSummary,
        shared: sharedSummary,
      },
      items,
    };

    if (mode === 'full') {
      await saveScanSnapshot(result);
      emit(
        100,
        '扫描完成',
        `共检查 ${scannedFiles.toLocaleString()} 个文件，梳理 ${items.length} 项，耗时 ${(result.durationMs / 1000).toFixed(1)} 秒`,
        true,
        totalBytes,
      );
    }
    return result;
  } finally {
    if (mode === 'full') setScanActivityHook(null);
  }
}

let activeFullScanPromise: Promise<ScanResult> | null = null;
const activeProgressListeners = new Set<(ev: ScanProgressEvent) => void>();

export async function scanQuickAgents(): Promise<ScanResult> {
  return runScan('quick');
}

export async function scanAllAgents(
  onProgress?: (ev: ScanProgressEvent) => void,
): Promise<ScanResult> {
  if (onProgress) activeProgressListeners.add(onProgress);
  if (!activeFullScanPromise) {
    activeFullScanPromise = runScan('full', (ev) => {
      for (const listener of activeProgressListeners) {
        try {
          listener(ev);
        } catch {
          // 忽略单个监听异常
        }
      }
    }).finally(() => {
      activeFullScanPromise = null;
      activeProgressListeners.clear();
    });
  }
  return activeFullScanPromise;
}
