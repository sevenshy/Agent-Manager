import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  ChevronDown,
  ChevronRight,
  Folder,
  LayoutDashboard,
  RefreshCw,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  AgentId,
  AiSummaryConfig,
  AppConfig,
  AssetAuditOptions,
  AssetAuditProgressEvent,
  AssetHealthReport,
  DiscoveredWorkspace,
  LocalAiDetection,
  NetworkAuditConfig,
  NetworkAuditProgressEvent,
  NetworkAuditResult,
  NetworkPresetTemplate,
  ProcessSnapshot,
  QuarantineBatch,
  QuarantineMoveResult,
  RiskLevel,
  ScanItem,
  ScanProgressEvent,
  ScanResult,
  WorkspaceEntryKind,
} from './shared/types';
import { AgentWorkbench, type DirectoryScopeFilter } from './components/AgentWorkbench';
import { AssetHealthView } from './components/AssetHealthView';
import { NetworkAuditView } from './components/NetworkAuditView';
import { OnboardingSetupModal } from './components/OnboardingSetupModal';
import { OverviewView } from './components/OverviewView';
import { QuarantineView } from './components/QuarantineView';
import { SettingsView } from './components/SettingsView';
import { formatBytes } from './utils/format';

type Route = 'overview' | AgentId | 'network' | 'assets' | 'quarantine' | 'settings';

const DEFAULT_NETWORK_CONFIG: NetworkAuditConfig = {
  targetPreset: 'gemini',
  expectedRegion: 'JP',
  intensity: 'standard',
  nodeLabel: '',
  proxyMode: 'auto',
  customProxyUrl: '',
  burstCount: 20,
  timeoutMs: 8000,
  keepAliveSeconds: 60,
  heartbeatIntervalMs: 3000,
  greenLatencyMs: 350,
  yellowFailRatePct: 10,
  yellowTlsDrops: 1,
  enableLocalBaseline: true,
  maskIpInUi: true,
};

export default function App() {
  const [route, setRoute] = useState<Route>('overview');
  const [agentFilter, setAgentFilter] = useState<'all' | RiskLevel>('all');
  const [focusItemId, setFocusItemId] = useState<string | null>(null);
  const [dirFilter, setDirFilter] = useState<DirectoryScopeFilter | null>(null);
  const [expandedNavAgents, setExpandedNavAgents] = useState<Set<AgentId>>(new Set());
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [processes, setProcesses] = useState<ProcessSnapshot | null>(null);
  const [quarantineDir, setQuarantineDir] = useState('');
  const [quarantineBatches, setQuarantineBatches] = useState<QuarantineBatch[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredWorkspace[]>([]);
  const [appConfig, setAppConfig] = useState<AppConfig>({
    quarantineDir: '',
    customWorkspaces: [],
  });
  const [localAi, setLocalAi] = useState<LocalAiDetection | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgressEvent | null>(null);
  const [workbenchViewMode, setWorkbenchViewMode] = useState<'grid' | 'list'>(() => {
    try {
      const saved = window.localStorage.getItem('am_workbench_view_mode');
      return saved === 'grid' || saved === 'list' ? saved : 'list';
    } catch {
      return 'list';
    }
  });
  const handleWorkbenchViewModeChange = useCallback((mode: 'grid' | 'list') => {
    setWorkbenchViewMode(mode);
    try {
      window.localStorage.setItem('am_workbench_view_mode', mode);
    } catch {
      // ignore storage errors
    }
  }, []);
  const [toast, setToast] = useState<string | null>(null);
  const [onboardingModalOpen, setOnboardingModalOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('am_onboarding_done_v1') !== '1';
    } catch {
      return false;
    }
  });
  const handleCloseOnboardingModal = useCallback((saved: boolean) => {
    setOnboardingModalOpen(false);
    try {
      window.localStorage.setItem('am_onboarding_done_v1', '1');
    } catch {
      // ignore storage errors
    }
    if (saved) {
      setToast('开箱设置已保存，可随时点击「开始本机深度扫描」');
    }
  }, []);

  // v3.0 模块 A 状态（挂载在顶层，切页不中断测评流）
  const [netConfig, setNetConfig] = useState<NetworkAuditConfig>(DEFAULT_NETWORK_CONFIG);
  const [netPresets, setNetPresets] = useState<NetworkPresetTemplate[]>([]);
  const [netRunning, setNetRunning] = useState(false);
  const [netCancelling, setNetCancelling] = useState(false);
  const [netProgress, setNetProgress] = useState<NetworkAuditProgressEvent | null>(null);
  const [netResult, setNetResult] = useState<NetworkAuditResult | null>(null);
  const [netHistory, setNetHistory] = useState<NetworkAuditResult[]>([]);
  const netRunSeqRef = useRef(0);
  const netActiveRunIdRef = useRef<string | null>(null);

  // 全局隔离区移动状态（上浮顶层，切页/滚屏不丢失且防并发重入）
  const [quarantineMoving, setQuarantineMoving] = useState(false);
  const [quarantineMoveInfo, setQuarantineMoveInfo] = useState<{ count: number; bytes: number } | null>(null);
  const quarantineMoveLockRef = useRef(false);
  const scanEpochRef = useRef(0);

  // v3.0 模块 B 状态
  const [assetReport, setAssetReport] = useState<AssetHealthReport | null>(null);
  const [assetAuditing, setAssetAuditing] = useState(false);
  const [assetProgress, setAssetProgress] = useState<AssetAuditProgressEvent | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 2800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const runFullRescan = useCallback(
    async (silent = false) => {
      if (!window.agentManager) {
        notify('未检测到桌面 IPC 桥接（请通过 npm.cmd start 或打包程序启动）');
        return;
      }
      scanEpochRef.current += 1;
      setScanning(true);
      setScanProgress({
        percent: 4,
        stage: '正在准备扫描',
        detail: '正在核查本机目录…',
        scannedBytes: 0,
        scannedFiles: 0,
        elapsedMs: 0,
      });
      const started = Date.now();
      try {
        const [full, discoveredList] = await Promise.all([
          window.agentManager.scanAll(),
          window.agentManager.discoverWorkspaces().catch(() => null),
        ]);
        setScan(full);
        if (discoveredList) setDiscovered(discoveredList);
        if (!silent) {
          const sec = ((Date.now() - started) / 1000).toFixed(1);
          const extra =
            discoveredList && discoveredList.length > 0
              ? `，新发现 ${discoveredList.length} 个未纳管工作区`
              : '';
          notify(`扫描完成（耗时 ${sec}s）：共 ${full.items.length} 项${extra}`);
        }
      } catch {
        notify('扫描失败，请检查目录权限');
      } finally {
        setScanning(false);
      }
    },
    [notify],
  );

  const pollProcesses = useCallback(async () => {
    if (!window.agentManager || document.hidden) return;
    try {
      setProcesses(await window.agentManager.getProcessSnapshot());
    } catch {
      // ignore transient errors
    }
  }, []);

  const refreshQuarantine = useCallback(async () => {
    if (!window.agentManager) return;
    try {
      const res = await window.agentManager.listQuarantine();
      setQuarantineDir(res.rootDir);
      setQuarantineBatches(res.batches);
    } catch {
      // ignore
    }
  }, []);

  const refreshConfig = useCallback(async () => {
    if (!window.agentManager) return;
    try {
      const cfg = await window.agentManager.getConfig();
      setAppConfig(cfg);
      if (cfg.quarantineDir) setQuarantineDir(cfg.quarantineDir);
    } catch {
      // ignore
    }
  }, []);

  const refreshDiscovered = useCallback(async () => {
    if (!window.agentManager) return;
    try {
      const list = await window.agentManager.discoverWorkspaces();
      setDiscovered(list);
    } catch {
      // ignore
    }
  }, []);

  const refreshLocalAi = useCallback(async () => {
    if (!window.agentManager) return;
    try {
      const info = await window.agentManager.detectLocalAi();
      setLocalAi(info);
    } catch {
      // 忽略本机探测失败
    }
  }, []);

  useEffect(() => {
    const unsubscribe = window.agentManager?.onScanProgress((ev) => {
      setScanProgress(ev);
    });
    const unsubNet = window.agentManager?.onNetworkAuditProgress((ev) => {
      if (!netActiveRunIdRef.current || ev.runId === netActiveRunIdRef.current) {
        if (ev.runId && !netActiveRunIdRef.current) netActiveRunIdRef.current = ev.runId;
        setNetProgress(ev);
      }
    });
    const unsubAsset = window.agentManager?.onAssetAuditProgress?.((ev) => {
      setAssetProgress(ev);
    });
    const initialEpoch = scanEpochRef.current;
    window.agentManager
      ?.getCachedScan()
      .then((cached) => {
        if (cached && scanEpochRef.current === initialEpoch) {
          setScan(cached);
          void refreshDiscovered();
        }
      })
      .catch(() => {});
    pollProcesses();
    refreshQuarantine();
    refreshConfig();
    refreshLocalAi();
    window.agentManager?.getNetworkPresets().then(setNetPresets).catch(() => {});
    window.agentManager?.getNetworkAuditHistory().then((list) => {
      setNetHistory(list);
      if (list.length > 0) setNetResult((cur) => cur ?? list[0]);
    }).catch(() => {});
    const timer = setInterval(pollProcesses, 3000);
    return () => {
      clearInterval(timer);
      unsubscribe?.();
      unsubNet?.();
      unsubAsset?.();
    };
  }, [pollProcesses, refreshQuarantine, refreshConfig, refreshDiscovered, refreshLocalAi]);

  const handleStartNetworkAudit = useCallback(async () => {
    if (!window.agentManager || netCancelling) return;
    const mySeq = ++netRunSeqRef.current;
    netActiveRunIdRef.current = null;
    setNetRunning(true);
    setNetProgress({
      runId: 'init',
      stepIndex: 1,
      stepName: '正在初始化测评引擎…',
      percent: 4,
      cards: [],
      burstSamples: [],
      heartbeatSamples: [],
    });
    try {
      const res = await window.agentManager.startNetworkAudit(netConfig);
      if (netRunSeqRef.current !== mySeq) return;
      if (res.cancelled) {
        notify('已取消本次网络测评');
      } else if (res.ok && res.result) {
        setNetResult(res.result);
        const list = await window.agentManager.getNetworkAuditHistory();
        if (netRunSeqRef.current === mySeq) setNetHistory(list);
        notify(`测评完成：${res.result.overallLabel}`);
      } else {
        notify(res.error ?? '网络测评失败');
      }
    } catch {
      if (netRunSeqRef.current === mySeq) notify('网络测评异常中止');
    } finally {
      if (netRunSeqRef.current === mySeq) {
        setNetRunning(false);
        setNetCancelling(false);
        netActiveRunIdRef.current = null;
      }
    }
  }, [netConfig, netCancelling, notify]);

  const handleCancelNetworkAudit = useCallback(async () => {
    if (!window.agentManager || netCancelling) return;
    setNetCancelling(true);
    try {
      await window.agentManager.cancelNetworkAudit();
    } catch {
      setNetCancelling(false);
    }
  }, [netCancelling]);

  const handleSaveNetPreset = useCallback(
    async (name: string) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.saveNetworkPreset({
        id: '',
        name,
        config: { ...netConfig },
      });
      if (res.ok) {
        setNetPresets(res.presets);
        notify(`已保存预设：${name}`);
      } else {
        notify(res.error ?? '保存预设失败');
      }
    },
    [netConfig, notify],
  );

  const handleDeleteNetPreset = useCallback(
    async (id: string) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.deleteNetworkPreset(id);
      setNetPresets(res.presets);
      notify('已删除预设');
    },
    [notify],
  );

  const handleDeleteNetHistory = useCallback(async (id: string) => {
    if (!window.agentManager) return;
    const res = await window.agentManager.deleteNetworkAuditHistory(id);
    setNetHistory(res.history);
  }, []);

  const handleClearNetHistory = useCallback(async () => {
    if (!window.agentManager) return;
    await window.agentManager.clearNetworkAuditHistory();
    setNetHistory([]);
    notify('已清空历史测评记录');
  }, [notify]);

  const handleCopyNetMarkdown = useCallback(
    async (target: NetworkAuditResult) => {
      if (!window.agentManager) return;
      try {
        const res = await window.agentManager.exportNetworkMarkdown(target);
        await navigator.clipboard.writeText(res.markdown);
        notify('已复制脱敏 Markdown 报告到剪贴板');
      } catch {
        notify('复制报告失败');
      }
    },
    [notify],
  );

  const handleRunAssetAudit = useCallback(
    async (options?: AssetAuditOptions) => {
      if (!window.agentManager) return;
      setAssetAuditing(true);
      setAssetProgress({
        percent: 8,
        activeEngine: 'discover',
        stageLabel: '正在探测本机规则、Skills、知识库与工具配置…',
        checkedCount: 0,
        engineStates: {
          rules: { status: 'pending', targetCount: 0, findingCount: 0 },
          skills: { status: 'pending', targetCount: 0, findingCount: 0 },
          kb: { status: 'pending', targetCount: 0, findingCount: 0 },
          tools: { status: 'pending', targetCount: 0, findingCount: 0 },
        },
      });
      try {
        const report = await window.agentManager.runAssetHealthAudit(options);
        setAssetReport(report);
        notify(
          `巡检完成：红灯 ${report.summary.redCount} · 黄灯 ${report.summary.yellowCount} · 命中 ${report.summary.totalSourcesHit} 源`,
        );
      } catch {
        notify('资产健康巡检失败');
      } finally {
        setAssetAuditing(false);
      }
    },
    [notify],
  );

  const handleAddAssetScanDir = useCallback(async () => {
    if (!window.agentManager) return;
    const res = await window.agentManager.addAssetScanDir();
    if (res.cancelled) return;
    if (res.ok && res.config) {
      setAppConfig(res.config);
      notify('已增补巡检目录，正在重新巡检…');
      await handleRunAssetAudit();
    } else {
      notify(res.error ?? '增补目录失败');
    }
  }, [handleRunAssetAudit, notify]);

  const handleRemoveAssetScanDir = useCallback(
    async (dirPath: string) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.removeAssetScanDir(dirPath);
      setAppConfig(res.config);
      notify('已移除增补巡检目录');
      await handleRunAssetAudit();
    },
    [handleRunAssetAudit, notify],
  );

  const handleImportDiscovered = useCallback(
    async (entries: DiscoveredWorkspace[]) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.importWorkspaces(
        entries.map((e) => ({ agent: e.agent, path: e.path, kind: e.kind })),
      );
      setAppConfig(res.config);
      notify(`已一键导入 ${res.addedCount} 个工作区，正在更新扫描…`);
      await Promise.all([refreshDiscovered(), runFullRescan(true)]);
    },
    [notify, refreshDiscovered, runFullRescan],
  );

  const handleRunAutoDiscover = useCallback(async () => {
    if (!window.agentManager) return null;
    const report = await window.agentManager.discoverWorkspacesReport();
    setDiscovered(report.candidates);
    return report;
  }, []);

  const handleCopyPath = useCallback(
    async (filePath: string) => {
      try {
        await navigator.clipboard.writeText(filePath);
        notify('已复制文件路径');
      } catch {
        notify('复制失败，请手动复制');
      }
    },
    [notify],
  );

  const handlePickQuarantineDir = useCallback(async () => {
    if (!window.agentManager) return;
    const res = await window.agentManager.pickQuarantineDir();
    if (res.cancelled) return;
    if (res.ok && res.config) {
      setAppConfig(res.config);
      setQuarantineDir(res.config.quarantineDir);
      await refreshQuarantine();
      notify('已更新隔离区目录');
    } else {
      notify(res.error ?? '更新隔离区目录失败');
    }
  }, [notify, refreshQuarantine]);

  const handleAddWorkspace = useCallback(
    async (targetAgent?: AgentId, kind: WorkspaceEntryKind = 'workspace') => {
      if (!window.agentManager) return;
      const agent: AgentId =
        targetAgent ??
        (route === 'dsh' || route === 'antigravity' || route === 'codex' || route === 'shared'
          ? route
          : 'antigravity');
      const res = await window.agentManager.addCustomWorkspace(agent, kind);
      if (res.cancelled) return;
      if (res.ok && res.entry) {
        notify(`已添加目录：${res.entry.label}（正在更新扫描）`);
        await Promise.all([refreshConfig(), runFullRescan(true)]);
      } else {
        notify(res.error ?? '添加目录失败');
      }
    },
    [route, notify, refreshConfig, runFullRescan],
  );

  const handleRemoveWorkspace = useCallback(
    async (id: string) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.removeCustomWorkspace(id);
      setAppConfig(res.config);
      notify('已移除自定义目录（正在更新扫描）');
      await runFullRescan(true);
    },
    [notify, runFullRescan],
  );

  const handleClearCacheAndRescan = useCallback(async () => {
    if (!window.agentManager) return;
    try {
      await window.agentManager.clearScanCache();
      notify('已清除缓存，正在全量重新扫描…');
      await runFullRescan(false);
    } catch {
      notify('清除缓存失败，请重试');
    }
  }, [notify, runFullRescan]);

  const handleSaveAiConfig = useCallback(
    async (ai: AiSummaryConfig) => {
      if (!window.agentManager) {
        return { ok: false, error: '未检测到桌面 IPC 桥接' };
      }
      const res = await window.agentManager.saveAiConfig(ai);
      setAppConfig(res.config);
      if (res.ok) notify('已保存 AI 用途总结配置');
      return { ok: res.ok, error: res.error };
    },
    [notify],
  );

  const handleTestAiConfig = useCallback(async (ai: AiSummaryConfig) => {
    if (!window.agentManager) {
      return { ok: false, message: '未检测到桌面 IPC 桥接' };
    }
    return await window.agentManager.testAiConfig(ai);
  }, []);

  const aiConfigured = Boolean(
    appConfig.ai?.enabled &&
      appConfig.ai?.baseUrl?.trim() &&
      appConfig.ai?.model?.trim() &&
      (appConfig.ai?.apiKey?.trim() ||
        appConfig.ai?.hasApiKey ||
        appConfig.ai?.provider === 'ollama' ||
        /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(appConfig.ai?.baseUrl ?? '')),
  );

  const handleMoveItems = useCallback(
    async (items: ScanItem[]): Promise<QuarantineMoveResult | null> => {
      if (!window.agentManager || items.length === 0) return null;
      if (quarantineMoveLockRef.current) {
        notify('正在移入隔离区，请等待当前批次完成');
        return null;
      }
      quarantineMoveLockRef.current = true;
      setQuarantineMoving(true);
      setQuarantineMoveInfo({
        count: items.length,
        bytes: items.reduce((s, i) => s + i.sizeBytes, 0),
      });
      try {
        const reqs = items.map((i) => ({
          id: i.id,
          agent: i.agent,
          name: i.name,
          category: i.category,
          path: i.path,
          riskLevel: i.riskLevel,
          deleteChannel: i.deleteChannel,
          evidence: i.evidence,
        }));
        const res = await window.agentManager.moveToQuarantine(reqs);
        if (res.movedCount > 0) {
          notify(
            `已安全移入隔离区 ${res.movedCount} 项（${formatBytes(res.movedBytes)}）${
              res.failures.length > 0 ? `，另有 ${res.failures.length} 项失败已保留` : ''
            }`,
          );
        } else {
          notify(res.failures[0]?.reason ?? '未能移入隔离区');
        }
        await Promise.all([runFullRescan(true), refreshQuarantine()]);
        return res;
      } catch {
        notify('移入隔离区时发生异常，请重试');
        return null;
      } finally {
        quarantineMoveLockRef.current = false;
        setQuarantineMoving(false);
        setQuarantineMoveInfo(null);
      }
    },
    [notify, runFullRescan, refreshQuarantine],
  );

  const handleRestoreQuarantine = useCallback(
    async (batchId: string, itemId: string, overwrite = false) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.restoreQuarantine(batchId, itemId, overwrite);
      if (res.conflict && !overwrite) {
        const confirmOverwrite = window.confirm('原路径已存在同名文件，是否覆盖还原？');
        if (confirmOverwrite) {
          await handleRestoreQuarantine(batchId, itemId, true);
        }
        return;
      }
      notify(res.message);
      await Promise.all([refreshQuarantine(), runFullRescan(true)]);
    },
    [notify, refreshQuarantine, runFullRescan],
  );

  const handlePurgeQuarantine = useCallback(
    async (batchId: string, itemId?: string) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.purgeQuarantine(batchId, itemId);
      notify(res.message);
      await refreshQuarantine();
    },
    [notify, refreshQuarantine],
  );

  const handleOpenQuarantineDir = useCallback(async () => {
    if (!window.agentManager) return;
    const res = await window.agentManager.openQuarantineDir();
    if (!res.ok) notify(res.error ?? '打开隔离目录失败');
  }, [notify]);

  const handleReveal = useCallback(
    async (filePath: string) => {
      if (!window.agentManager) return;
      const res = await window.agentManager.revealInFolder(filePath);
      if (!res.ok) notify(res.error ?? '无法定位该路径');
    },
    [notify],
  );

  const handleNavigateAgent = useCallback((agent: AgentId, filter: 'all' | RiskLevel = 'all') => {
    setAgentFilter(filter);
    setFocusItemId(null);
    setDirFilter(null);
    setRoute(agent);
  }, []);

  const handleNavigateAgentItem = useCallback(
    (agent: AgentId, filter: 'all' | RiskLevel, itemId: string) => {
      setAgentFilter(filter);
      setFocusItemId(itemId);
      setDirFilter(null);
      setRoute(agent);
    },
    [],
  );

  const handleSelectAgentDir = useCallback((agent: AgentId, filter: DirectoryScopeFilter) => {
    setAgentFilter('all');
    setFocusItemId(null);
    setDirFilter(filter);
    setRoute(agent);
  }, []);

  const toggleNavAgentExpand = useCallback((id: AgentId, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpandedNavAgents((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const activeQuarantineCount = quarantineBatches.reduce((s, b) => s + b.activeCount, 0);

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[#F7F7F5] text-[#141413]">
      {/* 顶栏（44px 紧凑融合无边框标题栏） */}
      <header className="h-[44px] shrink-0 pl-4 pr-[136px] bg-[#FFFFFF] border-b border-[#E5E5DF] flex items-center justify-between gap-4 [-webkit-app-region:drag]">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          {/* 可点击圆形仪表环：平时点击重扫，扫描中展示实时进度环与百分比 */}
          <button
            type="button"
            onClick={() => runFullRescan(false)}
            disabled={scanning}
            title={scanning ? '正在全量扫描…' : '点击重新扫描全部目录'}
            aria-label={scanning ? '正在全量扫描' : '点击重新扫描'}
            className={`group relative w-7 h-7 rounded-full shrink-0 flex items-center justify-center transition [-webkit-app-region:no-drag] ${
              scanning
                ? 'cursor-default'
                : 'cursor-pointer hover:scale-[1.06] active:scale-[0.95]'
            }`}
          >
            <svg viewBox="0 0 32 32" className="w-7 h-7 -rotate-90">
              <circle
                cx="16"
                cy="16"
                r="13.2"
                fill="none"
                stroke="#E5E5DF"
                strokeWidth="2.1"
              />
              <circle
                cx="16"
                cy="16"
                r="13.2"
                fill="none"
                stroke="#1A1A18"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeDasharray="82.94"
                strokeDashoffset={
                  scanning
                    ? (82.94 * (1 - Math.min(100, Math.max(6, scanProgress?.percent ?? 8)) / 100)).toFixed(1)
                    : '0'
                }
                className={`transition-all duration-150 ${
                  scanning ? '' : 'opacity-80 group-hover:opacity-100'
                }`}
              />
            </svg>
            <span className="absolute inset-0 flex flex-col items-center justify-center leading-none">
              {scanning ? (
                <span className="font-mono text-[8.5px] font-bold text-[#141413] tabular-nums">
                  {Math.min(100, Math.max(6, scanProgress?.percent ?? 8))}
                </span>
              ) : (
                <RefreshCw className="w-3 h-3 text-[#141413] transition-transform duration-300 group-hover:rotate-180" />
              )}
            </span>
          </button>

          <div className="min-w-0 flex-1 flex items-center gap-2.5">
            <img
              src="./icon.png"
              alt=""
              className="w-5 h-5 rounded-[5px] shrink-0"
            />
            <span className="font-semibold text-[13.5px] tracking-tight text-[#141413] shrink-0">Agent Manager</span>
            {scanning ? (
              <span className="text-[12px] font-medium text-[#4B4B46] truncate tabular-nums">
                {scanProgress?.stage ?? '正在检查…'}
                {typeof scanProgress?.elapsedMs === 'number'
                  ? ` · ${(scanProgress.elapsedMs / 1000).toFixed(1)}s`
                  : ''}
                {typeof scanProgress?.scannedFiles === 'number' && scanProgress.scannedFiles > 0
                  ? ` · 已查 ${scanProgress.scannedFiles.toLocaleString()} 项`
                  : ''}
              </span>
            ) : scan ? (
              <span className="text-[12px] text-[#76766F] hidden sm:inline truncate tabular-nums">
                点击左侧圆环重新扫描 ·{' '}
                {new Date(scan.scannedAt).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}{' '}
                已检查
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-3 text-[12px] shrink-0 tabular-nums">
          {scanning ? (
            <span className="text-[#4B4B46] hidden sm:inline">
              已扫 <strong className="font-semibold text-[#141413]">{formatBytes(scanProgress?.scannedBytes ?? 0)}</strong>
            </span>
          ) : scan ? (
            <span className="text-[#76766F] hidden sm:inline">
              总占用 <strong className="font-semibold text-[#141413]">{formatBytes(scan.totalBytes)}</strong>
            </span>
          ) : null}
        </div>
      </header>

      {/* 主体 */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* 左侧导航（克制浅灰选中态，告别刺眼蓝块） */}
        <aside className="w-56 shrink-0 bg-[#FFFFFF] border-r border-[#E5E5DF] p-3 flex flex-col justify-between overflow-y-auto">
          <nav className="space-y-0.5 text-[13px]">
            <button
              onClick={() => setRoute('overview')}
              className={`w-full flex items-center gap-2 px-3 py-2 rounded-md font-medium transition cursor-pointer ${
                route === 'overview'
                  ? 'bg-[#F2F2EE] text-[#141413] font-semibold'
                  : 'text-[#4B4B46] hover:bg-[#F7F7F5] hover:text-[#141413]'
              }`}
            >
              <LayoutDashboard className="w-4 h-4 opacity-80" /> 总览
            </button>

            <div className="px-3 pt-4 pb-1 text-[11px] font-medium text-[#76766F]">按软件查看</div>

            {(['dsh', 'antigravity', 'codex', 'shared'] as AgentId[]).map((id) => {
              const sum = scan?.agents[id];
              const proc = processes?.agents[id];
              const active = route === id && !dirFilter;
              const fallbackLabel = id === 'shared' ? '共用工具与知识库' : id.toUpperCase();
              const agentCustomDirs = appConfig.customWorkspaces.filter((c) => c.agent === id);
              // 将扫描器已发现的该端工作区/目录也纳入展开列表，确保四端均可展开查看
              const discoveredForAgent = discovered.filter((d) => d.agent === id);
              const dirMap = new Map<string, DirectoryScopeFilter>();
              for (const cw of agentCustomDirs) {
                dirMap.set(cw.path.toLowerCase(), { label: cw.label, pathPrefix: cw.path });
              }
              for (const dw of discoveredForAgent) {
                const key = dw.path.toLowerCase();
                if (!dirMap.has(key)) {
                  dirMap.set(key, { label: dw.label, pathPrefix: dw.path });
                }
              }
              const mergedDirs = [...dirMap.values()];
              const subDirs: DirectoryScopeFilter[] = [
                ...(id !== 'shared'
                  ? [{ label: '核心数据与缓存', pathPrefix: '__CORE__' }]
                  : [{ label: 'AppData 缓存', pathPrefix: '__CORE__' }]),
                ...mergedDirs,
              ];
              const isExpanded = expandedNavAgents.has(id);
              const canExpand = mergedDirs.length > 0;

              return (
                <div key={id} className="space-y-0.5">
                  <div
                    onClick={() => handleNavigateAgent(id, 'all')}
                    className={`w-full flex items-center justify-between px-2 py-1.5 rounded-md font-medium transition cursor-pointer ${
                      active
                        ? 'bg-[#F2F2EE] text-[#141413] font-semibold'
                        : 'text-[#4B4B46] hover:bg-[#F7F7F5] hover:text-[#141413]'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      {canExpand ? (
                        <button
                          type="button"
                          onClick={(e) => toggleNavAgentExpand(id, e)}
                          className="p-0.5 rounded shrink-0 cursor-pointer hover:bg-[#E5E5DF] text-[#76766F]"
                          title={isExpanded ? '收起目录' : '展开对应目录'}
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-3 h-3" />
                          ) : (
                            <ChevronRight className="w-3 h-3" />
                          )}
                        </button>
                      ) : (
                        <span className="w-4 shrink-0" />
                      )}
                      <span
                        className={`w-[7px] h-[7px] rounded-full shrink-0 ${
                          proc?.running ? 'bg-[#169469]' : 'bg-[#C9C9C0]'
                        }`}
                      />
                      <span className="truncate">{sum?.name ?? fallbackLabel}</span>
                    </span>
                    <span className="text-[11.5px] tabular-nums text-[#76766F] shrink-0 ml-1">
                      {sum ? formatBytes(sum.totalBytes) : '—'}
                    </span>
                  </div>

                  {canExpand && isExpanded && (
                    <div className="ml-5 pl-2.5 border-l border-[#E5E5DF] space-y-0.5">
                      {subDirs.map((sd) => {
                        const subActive =
                          route === id && dirFilter?.pathPrefix === sd.pathPrefix;
                        return (
                          <button
                            key={sd.pathPrefix}
                            onClick={() => handleSelectAgentDir(id, sd)}
                            className={`w-full flex items-center gap-1.5 px-2 py-1 rounded-md text-[11.5px] font-medium transition cursor-pointer ${
                              subActive
                                ? 'bg-[#F2F2EE] text-[#141413] font-semibold'
                                : 'text-[#76766F] hover:bg-[#F7F7F5] hover:text-[#141413]'
                            }`}
                            title={sd.pathPrefix === '__CORE__' ? '核心数据目录' : sd.pathPrefix}
                          >
                            <Folder className="w-3 h-3 shrink-0 opacity-70" />
                            <span className="truncate">{sd.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}

            <div className="px-3 pt-4 pb-1 text-[11px] font-medium text-[#76766F]">诊断与巡检</div>
            <button
              onClick={() => {
                setRoute('assets');
              }}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-md font-medium transition cursor-pointer ${
                route === 'assets'
                  ? 'bg-[#F2F2EE] text-[#141413] font-semibold'
                  : 'text-[#4B4B46] hover:bg-[#F7F7F5] hover:text-[#141413]'
              }`}
            >
              <span className="flex items-center gap-2 min-w-0">
                <ShieldCheck className="w-4 h-4 shrink-0 opacity-80" />
                <span className="truncate">AI 资产</span>
              </span>
            </button>
            <button
              onClick={() => setRoute('network')}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-md font-medium transition cursor-pointer ${
                route === 'network'
                  ? 'bg-[#F2F2EE] text-[#141413] font-semibold'
                  : 'text-[#4B4B46] hover:bg-[#F7F7F5] hover:text-[#141413]'
              }`}
            >
              <span className="flex items-center gap-2 min-w-0">
                <Activity className="w-4 h-4 shrink-0 opacity-80" />
                <span className="truncate">节点测速</span>
              </span>
              {netRunning && (
                <span
                  className="w-2 h-2 rounded-full animate-pulse shrink-0 bg-[#169469]"
                  title="测速运行中"
                />
              )}
            </button>
          </nav>

          <div className="pt-3 border-t border-[#E5E5DF] space-y-0.5 text-[13px]">
            <button
              onClick={() => setRoute('quarantine')}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-md font-medium transition cursor-pointer ${
                route === 'quarantine'
                  ? 'bg-[#F2F2EE] text-[#141413] font-semibold'
                  : 'text-[#4B4B46] hover:bg-[#F7F7F5] hover:text-[#141413]'
              }`}
            >
              <span className="flex items-center gap-2">
                <Archive className="w-4 h-4 opacity-80" /> 隔离区
              </span>
              {activeQuarantineCount > 0 && (
                <span className="text-[11.5px] tabular-nums text-[#76766F]">{activeQuarantineCount}</span>
              )}
            </button>
            <button
              onClick={() => setRoute('settings')}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-md font-medium transition cursor-pointer ${
                route === 'settings'
                  ? 'bg-[#F2F2EE] text-[#141413] font-semibold'
                  : 'text-[#4B4B46] hover:bg-[#F7F7F5] hover:text-[#141413]'
              }`}
            >
              <span className="flex items-center gap-2">
                <Settings className="w-4 h-4 opacity-80" /> 设置
              </span>
            </button>
          </div>
        </aside>

        {/* 右侧主视图 */}
        <main className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
          {quarantineMoving && quarantineMoveInfo && (
            <div
              role="status"
              aria-live="polite"
              className="shrink-0 px-5 py-2.5 bg-[#ECF6F2] border-b border-[#C5E2D7] space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2 text-[12.5px] font-semibold text-[#0D6E4E]">
                <span className="tabular-nums">
                  正在校验并移入安全隔离区（{quarantineMoveInfo.count} 项 · {formatBytes(quarantineMoveInfo.bytes)}）…
                </span>
                <span className="text-[11.5px] font-medium opacity-80">进行中</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#D5EBE2] overflow-hidden">
                <div className="h-full w-2/3 rounded-full bg-[#0D6E4E] animate-pulse" />
              </div>
            </div>
          )}
          {route === 'overview' ? (
            <div className="flex-1 overflow-y-auto">
              <OverviewView
                scan={scan}
                processes={processes}
                loading={scanning}
                movingQuarantine={quarantineMoving}
                scanProgress={scanProgress}
                quarantineDir={quarantineDir}
                discovered={discovered}
                onStartScan={() => runFullRescan(false)}
                onOpenSettings={() => setRoute('settings')}
                onOpenNetwork={() => setRoute('network')}
                onOpenAssets={() => setRoute('assets')}
                onNavigateAgent={handleNavigateAgent}
                onNavigateAgentItem={handleNavigateAgentItem}
                onImportDiscovered={handleImportDiscovered}
                onMoveItems={handleMoveItems}
                onReveal={handleReveal}
                onCopyPath={handleCopyPath}
              />
            </div>
          ) : route === 'network' ? (
            <div className="flex-1 overflow-y-auto">
              <NetworkAuditView
                config={netConfig}
                onChangeConfig={setNetConfig}
                presets={netPresets}
                onSavePreset={handleSaveNetPreset}
                onDeletePreset={handleDeleteNetPreset}
                running={netRunning}
                progress={netProgress}
                result={netResult}
                history={netHistory}
                onStart={handleStartNetworkAudit}
                onCancel={handleCancelNetworkAudit}
                onDeleteHistory={handleDeleteNetHistory}
                onClearHistory={handleClearNetHistory}
                onCopyMarkdown={handleCopyNetMarkdown}
                onNotify={notify}
              />
            </div>
          ) : route === 'assets' ? (
            <div className="flex-1 overflow-y-auto">
              <AssetHealthView
                report={assetReport}
                auditing={assetAuditing}
                progress={assetProgress}
                aiConfigured={aiConfigured}
                localAi={localAi}
                extraScanDirs={appConfig.assetScanDirs ?? []}
                discoveredShared={discovered.filter((d) => d.agent === 'shared')}
                onImportDiscovered={handleImportDiscovered}
                onRunAudit={handleRunAssetAudit}
                onAddScanDir={handleAddAssetScanDir}
                onRemoveScanDir={handleRemoveAssetScanDir}
                onOpenSettings={() => setRoute('settings')}
                onReveal={handleReveal}
                onNotify={notify}
              />
            </div>
          ) : route === 'quarantine' ? (
            <div className="flex-1 overflow-y-auto">
              <QuarantineView
                rootDir={quarantineDir}
                batches={quarantineBatches}
                onRestore={handleRestoreQuarantine}
                onPurge={handlePurgeQuarantine}
                onOpenDir={handleOpenQuarantineDir}
                onPickDir={handlePickQuarantineDir}
                onNotify={notify}
              />
            </div>
          ) : route === 'settings' ? (
            <div className="flex-1 overflow-y-auto">
              <SettingsView
                config={appConfig}
                discoveredCount={discovered.length}
                localAi={localAi}
                onRefreshLocalAi={refreshLocalAi}
                onRunAutoDiscover={handleRunAutoDiscover}
                onImportDiscovered={handleImportDiscovered}
                onPickQuarantineDir={handlePickQuarantineDir}
                onOpenQuarantineDir={handleOpenQuarantineDir}
                onAddDirectory={handleAddWorkspace}
                onRemoveDirectory={handleRemoveWorkspace}
                onClearCacheAndRescan={handleClearCacheAndRescan}
                onSaveAiConfig={handleSaveAiConfig}
                onTestAiConfig={handleTestAiConfig}
              />
            </div>
          ) : scan ? (
            <AgentWorkbench
              key={`${route}:${dirFilter?.pathPrefix ?? 'ALL'}`}
              summary={scan.agents[route]}
              items={scan.items.filter((i) => i.agent === route)}
              proc={processes?.agents[route]}
              initialFilter={agentFilter}
              initialSelectedId={focusItemId}
              dirFilter={dirFilter}
              customWorkspacePaths={appConfig.customWorkspaces
                .filter((c) => c.agent === route)
                .map((c) => c.path)}
              onClearDirFilter={() => setDirFilter(null)}
              quarantineDir={quarantineDir}
              viewMode={workbenchViewMode}
              onViewModeChange={handleWorkbenchViewModeChange}
              aiConfigured={aiConfigured}
              localAi={localAi}
              movingQuarantine={quarantineMoving}
              onOpenSettings={() => setRoute('settings')}
              onReveal={handleReveal}
              onCopyPath={handleCopyPath}
              onMoveItems={handleMoveItems}
            />
          ) : scanning ? (
            <div className="flex-1 flex items-center justify-center text-xs text-[#52524D]">
              正在扫描本机目录，请稍候…
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center p-8 bg-[#F7F7F5]">
              <div className="max-w-md w-full bg-[#FFFFFF] border border-[#E5E5DF] rounded-xl p-6 text-center space-y-3">
                <h2 className="text-[16px] font-semibold text-[#141413]">尚未扫描本机目录</h2>
                <p className="text-[13px] text-[#52524D] leading-relaxed">
                  打开后不会自动遍历磁盘。确认检测范围后，点击下方按钮启动本地只读扫描。
                </p>
                <div className="flex items-center justify-center gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => runFullRescan(false)}
                    className="h-9 px-4 rounded-lg bg-[#1A1A18] hover:bg-[#2E2E2A] text-white text-[13px] font-medium cursor-pointer"
                  >
                    开始本机扫描
                  </button>
                  <button
                    type="button"
                    onClick={() => setRoute('overview')}
                    className="h-9 px-4 rounded-lg bg-[#FFFFFF] border border-[#D4D4CC] hover:bg-[#F2F2EE] text-[#141413] text-[13px] font-medium cursor-pointer"
                  >
                    查看首次引导
                  </button>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      <OnboardingSetupModal
        open={onboardingModalOpen}
        config={appConfig}
        quarantineDir={quarantineDir}
        localAi={localAi}
        onClose={handleCloseOnboardingModal}
        onPickQuarantineDir={handlePickQuarantineDir}
        onAddDirectory={async (agent, kind) => {
          await handleAddWorkspace(agent, kind);
        }}
        onSaveAiConfig={async (ai) => {
          const res = await handleSaveAiConfig(ai);
          return res.ok;
        }}
        onTestAiConfig={handleTestAiConfig}
      />

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 right-4 z-50 px-3.5 py-2 rounded-lg bg-[#141413] text-white text-xs shadow-lg"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
