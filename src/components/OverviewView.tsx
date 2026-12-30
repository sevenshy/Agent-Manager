import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Compass,
  FileArchive,
  FolderOpen,
  Image as ImageIcon,
  Lock,
  MessageSquare,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  AgentId,
  DiscoveredWorkspace,
  ProcessSnapshot,
  QuarantineMoveResult,
  RiskLevel,
  ScanItem,
  ScanProgressEvent,
  ScanResult,
} from '../shared/types';
import { formatBytes } from '../utils/format';
import { ContextMenu, type ContextMenuState } from './ContextMenu';

interface OverviewViewProps {
  scan: ScanResult | null;
  processes: ProcessSnapshot | null;
  loading: boolean;
  movingQuarantine?: boolean;
  scanProgress?: ScanProgressEvent | null;
  quarantineDir: string;
  discovered: DiscoveredWorkspace[];
  onNavigateAgent: (agent: AgentId, filter?: 'all' | RiskLevel) => void;
  onNavigateAgentItem: (agent: AgentId, filter: 'all' | RiskLevel, itemId: string) => void;
  onStartScan?: () => void;
  onOpenSettings?: () => void;
  onOpenNetwork?: () => void;
  onOpenAssets?: () => void;
  onImportDiscovered: (items: DiscoveredWorkspace[]) => Promise<void>;
  onMoveItems: (items: ScanItem[]) => Promise<QuarantineMoveResult | null>;
  onReveal: (filePath: string) => void;
  onCopyPath: (filePath: string) => void;
}

const MiniItemThumb: React.FC<{ item: ScanItem }> = ({ item }) => {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSrc(null);
    setFailed(false);
    if (!item.previewableImage || item.riskLevel === 'forbidden' || !window.agentManager) return;
    let active = true;
    let requested = false;
    const node = ref.current;
    if (!node) return;

    const load = () => {
      if (requested || !active) return;
      requested = true;
      window.agentManager
        ?.getPreview(item.path, 'thumb')
        .then((res) => {
          if (!active) return;
          if (res.kind === 'image' && res.dataUrl && res.dataUrl.length > 32) {
            setSrc(res.dataUrl);
          } else {
            setFailed(true);
          }
        })
        .catch(() => {
          if (active) setFailed(true);
        });
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          load();
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(node);
    const rect = node.getBoundingClientRect();
    if (rect.top < window.innerHeight + 120 && rect.bottom > -120) load();

    return () => {
      active = false;
      observer.disconnect();
    };
  }, [item.id, item.path, item.previewableImage, item.riskLevel]);

  return (
    <div
      ref={ref}
      className="w-9 h-9 rounded-lg border border-slate-200 bg-slate-100 overflow-hidden flex items-center justify-center shrink-0"
    >
      {item.previewableImage && src && !failed ? (
        <img
          src={src}
          alt={item.name}
          onError={() => setFailed(true)}
          className="w-full h-full object-cover"
        />
      ) : item.previewableImage && !failed ? (
        <ImageIcon className="w-4 h-4 text-slate-300 animate-pulse" />
      ) : (
        <FileArchive className="w-4 h-4 text-blue-600" />
      )}
    </div>
  );
};

const AGENT_ORDER: AgentId[] = ['dsh', 'antigravity', 'codex', 'shared'];
const GROUP_ITEM_STEP = 30;

const TABS: Array<{ key: 'all' | AgentId; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'dsh', label: 'DSH' },
  { key: 'antigravity', label: 'Antigravity' },
  { key: 'codex', label: 'Codex' },
  { key: 'shared', label: '共用工具' },
];

const AGENT_ICON_META: Record<AgentId, { bg: string; glyph: string }> = {
  dsh: { bg: 'bg-[#F2F2EE] text-[#141413] border border-[#E5E5DF]', glyph: 'D' },
  antigravity: { bg: 'bg-[#F2F2EE] text-[#141413] border border-[#E5E5DF]', glyph: 'A' },
  codex: { bg: 'bg-[#F2F2EE] text-[#141413] border border-[#E5E5DF]', glyph: 'C' },
  shared: { bg: 'bg-[#F2F2EE] text-[#4B4B46] border border-[#E5E5DF]', glyph: '共' },
};

interface CleanupGroup {
  groupKey: string;
  groupTitle: string;
  agent: AgentId;
  items: ScanItem[];
  totalBytes: number;
  desc: string;
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  scan,
  processes,
  loading,
  movingQuarantine = false,
  scanProgress,
  quarantineDir,
  discovered,
  onStartScan,
  onOpenSettings,
  onOpenNetwork,
  onOpenAssets,
  onNavigateAgent,
  onNavigateAgentItem,
  onImportDiscovered,
  onMoveItems,
  onReveal,
  onCopyPath,
}) => {
  const [activeTab, setActiveTab] = useState<'all' | AgentId>('all');
  // 建议清理默认勾选（用 excluded 记录取消项）；选择清理默认不勾选（用 included 记录勾选项）
  const [excludedSafeIds, setExcludedSafeIds] = useState<Set<string>>(new Set());
  const [includedOptIds, setIncludedOptIds] = useState<Set<string>>(new Set());
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [groupVisibleLimit, setGroupVisibleLimit] = useState<Record<string, number>>({});
  const [safeOpen, setSafeOpen] = useState(true);
  const [optOpen, setOptOpen] = useState(true);
  const [readonlyOpen, setReadonlyOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [failedItems, setFailedItems] = useState<Array<{ item: ScanItem; reason: string }>>([]);
  const [lastMovedCount, setLastMovedCount] = useState(0);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [discoveryUnchecked, setDiscoveryUnchecked] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [lightbox, setLightbox] = useState<{
    title: string;
    dataUrl: string | null;
    loading: boolean;
  } | null>(null);
  const lightboxReqSeqRef = useRef(0);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        lightboxReqSeqRef.current += 1;
        setLightbox(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  const handleOpenThumbZoom = async (item: ScanItem, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!item.previewableImage || !window.agentManager) return;
    const mySeq = ++lightboxReqSeqRef.current;
    setLightbox({ title: item.name, dataUrl: null, loading: true });
    try {
      const res = await window.agentManager.getPreview(item.path, 'full');
      if (lightboxReqSeqRef.current !== mySeq) return;
      if (res.kind === 'image' && res.dataUrl && res.dataUrl.length > 32) {
        setLightbox({ title: item.name, dataUrl: res.dataUrl, loading: false });
      } else {
        setLightbox(null);
      }
    } catch {
      if (lightboxReqSeqRef.current === mySeq) setLightbox(null);
    }
  };

  const buildGroups = (items: ScanItem[], match: (i: ScanItem) => boolean): CleanupGroup[] => {
    const map = new Map<string, CleanupGroup>();
    for (const item of items) {
      if (!match(item)) continue;
      if (activeTab !== 'all' && item.agent !== activeTab) continue;
      let g = map.get(item.groupKey);
      if (!g) {
        g = {
          groupKey: item.groupKey,
          groupTitle: item.groupTitle,
          agent: item.agent,
          items: [],
          totalBytes: 0,
          desc: item.consequence,
        };
        map.set(item.groupKey, g);
      }
      g.items.push(item);
      g.totalBytes += item.sizeBytes;
    }
    for (const g of map.values()) {
      g.items.sort((a, b) => b.sizeBytes - a.sizeBytes);
    }
    return [...map.values()].sort((a, b) => b.totalBytes - a.totalBytes);
  };

  const safeGroups = useMemo<CleanupGroup[]>(() => {
    if (!scan) return [];
    return buildGroups(scan.items, (i) => i.riskLevel === 'low' && i.deleteChannel === 'quarantine');
  }, [scan, activeTab]);

  const optGroups = useMemo<CleanupGroup[]>(() => {
    if (!scan) return [];
    return buildGroups(
      scan.items,
      (i) => i.riskLevel === 'medium' && i.deleteChannel === 'quarantine',
    );
  }, [scan, activeTab]);

  const sessionSummary = useMemo(() => {
    if (!scan) return [];
    return AGENT_ORDER.map((id) => {
      const s = scan.agents[id];
      const realSessions = scan.items.filter((i) => i.agent === id && i.kind === 'session');
      return {
        id,
        name: s.name,
        count: realSessions.length,
        bytes: realSessions.reduce((acc, i) => acc + i.sizeBytes, 0),
      };
    });
  }, [scan]);

  const lockedHighlights = useMemo(() => {
    if (!scan) return [];
    return scan.items
      .filter((i) => i.riskLevel === 'forbidden')
      .sort((a, b) => b.sizeBytes - a.sizeBytes);
  }, [scan]);

  const selectedSafeItems = useMemo(
    () => safeGroups.flatMap((g) => g.items.filter((i) => !excludedSafeIds.has(i.id))),
    [safeGroups, excludedSafeIds],
  );
  const selectedOptItems = useMemo(
    () => optGroups.flatMap((g) => g.items.filter((i) => includedOptIds.has(i.id))),
    [optGroups, includedOptIds],
  );
  const selectedAllItems = useMemo(
    () => [...selectedSafeItems, ...selectedOptItems],
    [selectedSafeItems, selectedOptItems],
  );

  const safeTotalBytes = safeGroups.reduce((s, g) => s + g.totalBytes, 0);
  const optTotalBytes = optGroups.reduce((s, g) => s + g.totalBytes, 0);
  const selectedSafeBytes = selectedSafeItems.reduce((s, i) => s + i.sizeBytes, 0);
  const selectedOptBytes = selectedOptItems.reduce((s, i) => s + i.sizeBytes, 0);
  const selectedTotalBytes = selectedSafeBytes + selectedOptBytes;
  const totalCleanableBytes = safeTotalBytes + optTotalBytes;
  const totalSessionsCount = sessionSummary.reduce((s, x) => s + x.count, 0);

  const toggleGroupExpand = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSafeGroupCheck = (group: CleanupGroup) => {
    const allChecked = group.items.every((i) => !excludedSafeIds.has(i.id));
    setExcludedSafeIds((prev) => {
      const next = new Set(prev);
      if (allChecked) {
        for (const i of group.items) next.add(i.id);
      } else {
        for (const i of group.items) next.delete(i.id);
      }
      return next;
    });
  };

  const toggleOptGroupCheck = (group: CleanupGroup) => {
    const allChecked = group.items.every((i) => includedOptIds.has(i.id));
    setIncludedOptIds((prev) => {
      const next = new Set(prev);
      if (allChecked) {
        for (const i of group.items) next.delete(i.id);
      } else {
        for (const i of group.items) next.add(i.id);
      }
      return next;
    });
  };

  const toggleSafeItem = (itemId: string) => {
    setExcludedSafeIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const toggleOptItem = (itemId: string) => {
    setIncludedOptIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const isBusyMoving = cleaning || movingQuarantine;

  const runMove = async (itemsToMove: ScanItem[]) => {
    if (itemsToMove.length === 0 || isBusyMoving) return;
    setConfirmOpen(false);
    setCleaning(true);
    try {
      const res = await onMoveItems(itemsToMove);
      if (!res) return;
      if (res.failures.length > 0) {
        const failMap = new Map(res.failures.map((f) => [f.path.toLowerCase(), f.reason]));
        const matched = itemsToMove
          .filter((i) => failMap.has(i.path.toLowerCase()))
          .map((i) => ({ item: i, reason: failMap.get(i.path.toLowerCase()) ?? '移动失败' }));
        setFailedItems(matched);
        setLastMovedCount(res.movedCount);
        const failedIds = new Set(matched.map((m) => m.item.id));
        setIncludedOptIds((prev) => {
          const next = new Set(prev);
          for (const it of itemsToMove) {
            if (!failedIds.has(it.id)) next.delete(it.id);
          }
          return next;
        });
      } else {
        setFailedItems([]);
        setLastMovedCount(0);
        const movedIds = new Set(itemsToMove.map((i) => i.id));
        setIncludedOptIds((prev) => {
          const next = new Set(prev);
          for (const id of movedIds) next.delete(id);
          return next;
        });
      }
    } finally {
      setCleaning(false);
    }
  };

  const renderGroupRow = (group: CleanupGroup, mode: 'safe' | 'opt') => {
    const isItemChecked = (id: string) =>
      mode === 'safe' ? !excludedSafeIds.has(id) : includedOptIds.has(id);
    const checkedCount = group.items.filter((i) => isItemChecked(i.id)).length;
    const allChecked = checkedCount === group.items.length;
    const someChecked = checkedCount > 0 && !allChecked;
    const isExpanded = expandedGroups.has(group.groupKey);
    const limit = groupVisibleLimit[group.groupKey] ?? GROUP_ITEM_STEP;
    const visibleItems = group.items.slice(0, limit);
    const iconMeta =
      mode === 'opt'
        ? group.groupKey.includes('large')
          ? { bg: 'bg-[#FBF3E4] text-[#8A530B] border border-[#ECD8B5]', glyph: '大' }
          : { bg: 'bg-[#FBF3E4] text-[#8A530B] border border-[#ECD8B5]', glyph: '中' }
        : AGENT_ICON_META[group.agent];

    return (
      <div key={group.groupKey}>
        <div className="flex items-center justify-between gap-4 py-3 px-4 border-t border-[#E5E5DF] hover:bg-[#FAF9F6] transition">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <input
              type="checkbox"
              checked={allChecked}
              ref={(el) => {
                if (el) el.indeterminate = someChecked;
              }}
              onChange={() =>
                mode === 'safe' ? toggleSafeGroupCheck(group) : toggleOptGroupCheck(group)
              }
              className="w-4 h-4 accent-[#1A1A18] cursor-pointer shrink-0"
            />
            <span
              className={`w-7 h-7 rounded-[7px] text-xs font-bold inline-flex items-center justify-center shrink-0 ${iconMeta.bg}`}
            >
              {iconMeta.glyph}
            </span>
            <button
              type="button"
              onClick={() => toggleGroupExpand(group.groupKey)}
              className="min-w-0 flex-1 text-left cursor-pointer flex items-center gap-2"
            >
              <span className="text-sm font-medium text-slate-900 truncate">
                {group.groupTitle}
              </span>
              <span className="text-xs text-slate-400 shrink-0 hidden sm:inline">
                {checkedCount > 0
                  ? `已选 ${checkedCount}/${group.items.length} 项`
                  : `${group.items.length} 项`}
              </span>
            </button>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <span className="text-sm text-slate-600 tabular-nums min-w-[74px] text-right">
              {formatBytes(group.totalBytes)}
            </span>
            <button
              type="button"
              onClick={() => toggleGroupExpand(group.groupKey)}
              className="p-1 rounded-md text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 cursor-pointer"
              title={isExpanded ? '收起明细' : '展开明细'}
            >
              {isExpanded ? (
                <ChevronDown className="w-4 h-4 rotate-180 transition-transform" />
              ) : (
                <ChevronDown className="w-4 h-4 transition-transform" />
              )}
            </button>
          </div>
        </div>

        {isExpanded && (
          <div className="ml-11 mr-2 mb-2 rounded-xl border border-slate-200/80 bg-slate-50/60 divide-y divide-slate-200/60 overflow-hidden">
            {visibleItems.map((item) => {
              const checked = isItemChecked(item.id);
              return (
                <div
                  key={item.id}
                  onClick={() =>
                    mode === 'safe' ? toggleSafeItem(item.id) : toggleOptItem(item.id)
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setCtxMenu({ x: e.clientX, y: e.clientY, item });
                  }}
                  className={`px-3.5 py-2 flex items-center justify-between gap-3 text-xs hover:bg-white transition cursor-pointer select-none ${
                    checked ? '' : 'opacity-65'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {}}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (mode === 'safe') toggleSafeItem(item.id);
                        else toggleOptItem(item.id);
                      }}
                      className="w-3.5 h-3.5 accent-blue-600 cursor-pointer shrink-0"
                    />
                    <button
                      type="button"
                      onClick={(e) => handleOpenThumbZoom(item, e)}
                      className={`shrink-0 rounded-lg focus:outline-none ${
                        item.previewableImage
                          ? 'cursor-zoom-in hover:ring-2 hover:ring-blue-400'
                          : 'cursor-default'
                      }`}
                      title={item.previewableImage ? '点击在本页放大查看图片' : undefined}
                    >
                      <MiniItemThumb item={item} />
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-slate-900 truncate">{item.name}</div>
                      <div className="text-[11px] text-slate-500 truncate">{item.origin}</div>
                    </div>
                  </div>
                  <div
                    className="flex items-center gap-1.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span className="font-mono text-slate-600 mr-1">
                      {formatBytes(item.sizeBytes)}
                    </span>
                    <button
                      type="button"
                      onClick={() => onNavigateAgentItem(item.agent, item.riskLevel, item.id)}
                      className="p-1 rounded hover:bg-slate-200/70 text-slate-400 hover:text-blue-600 cursor-pointer"
                      title="跳转到对应工作台查看详情"
                    >
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onReveal(item.path)}
                      className="p-1 rounded hover:bg-slate-200/70 text-slate-400 hover:text-blue-600 cursor-pointer"
                      title="打开文件所在位置"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
            {group.items.length > limit && (
              <div className="px-4 py-2 text-center bg-white">
                <button
                  onClick={() =>
                    setGroupVisibleLimit((prev) => ({
                      ...prev,
                      [group.groupKey]: limit + GROUP_ITEM_STEP,
                    }))
                  }
                  className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                >
                  展开更多（当前显示 {limit} / 共 {group.items.length} 项）
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const pct = Math.min(100, Math.max(4, scanProgress?.percent ?? 4));
  const scanningBytes = scanProgress?.scannedBytes ?? 0;
  const scanningFiles = scanProgress?.scannedFiles ?? 0;

  if (!loading && !scan) {
    return (
      <div className="min-h-full bg-[#F5F5F2]">
        <div className="w-full max-w-[1140px] mx-auto px-8 lg:px-11 py-10 space-y-8">
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-10 lg:gap-11 items-start">
            {/* 左栏：主标题 + 说明 + 行动按钮 + 开放式安全承诺清单 */}
            <div className="space-y-6">
              <div className="flex items-start gap-4">
                <img
                  src="./icon.png"
                  alt="Agent Manager"
                  className="w-12 h-12 shrink-0 mt-0.5"
                />
                <h1 className="text-[26px] font-bold tracking-[-0.02em] text-[#171715] leading-[1.28] [text-wrap:balance]">
                  先确认扫描范围，
                  <br />
                  一键全自动体检
                </h1>
              </div>

              <p className="text-[15.5px] text-[#4A4A44] leading-[1.65] max-w-[44ch] [text-wrap:pretty]">
                无需手动配置路径。点击开始后，将自动发现并只读统计三端缓存、升级残留安装包、商店版数据及关联工作区，全程不修改任何文件。
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => onStartScan?.()}
                  className="h-[46px] px-6 rounded-lg bg-[#1A1A18] hover:bg-[#2D2D29] text-white text-[15px] font-semibold transition cursor-pointer inline-flex items-center gap-2"
                >
                  <Search className="w-[17px] h-[17px]" />
                  开始本机深度扫描
                </button>
                <button
                  type="button"
                  onClick={() => onOpenSettings?.()}
                  className="h-[46px] px-5 rounded-lg bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[#171715] text-[14.5px] font-medium transition cursor-pointer inline-flex items-center"
                >
                  调整目录与隔离区
                </button>
              </div>

              <ul className="pt-5 border-t border-[#E2E2DA] space-y-4 list-none">
                <li className="flex items-start gap-3">
                  <ShieldCheck className="w-5 h-5 text-[#0D6E4E] shrink-0 mt-0.5" />
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715] leading-snug">
                      纯本地只读统计
                    </div>
                    <div className="text-[14px] text-[#4A4A44] leading-relaxed mt-0.5">
                      扫描阶段绝不修改、移动或上传任何文件与聊天记录。
                    </div>
                  </div>
                </li>
                <li className="flex items-start gap-3">
                  <Lock className="w-5 h-5 text-[#0D6E4E] shrink-0 mt-0.5" />
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715] leading-snug">
                      凭据与数据库硬锁定
                    </div>
                    <div className="text-[14px] text-[#4A4A44] leading-relaxed mt-0.5">
                      密钥、核心配置与运行中数据库默认锁定，禁止误删或读取内容。
                    </div>
                  </div>
                </li>
                <li className="flex items-start gap-3">
                  <RotateCcw className="w-5 h-5 text-[#0D6E4E] shrink-0 mt-0.5" />
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715] leading-snug">
                      SHA-256 安全隔离区
                    </div>
                    <div className="text-[14px] text-[#4A4A44] leading-relaxed mt-0.5">
                      清理时先复制校验再移除源文件，随时支持一键原位还原。
                    </div>
                  </div>
                </li>
              </ul>
            </div>

            {/* 右栏：单一结构化范围表（无嵌套卡片） */}
            <div className="bg-[#FFFFFF] border border-[#E2E2DA] rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[#E2E2DA] flex items-baseline justify-between gap-3">
                <h2 className="text-[16px] font-semibold text-[#171715]">即将只读扫描的范围</h2>
                <span className="text-[13px] font-semibold text-[#0D6E4E]">零配置全自动</span>
              </div>
              <div className="divide-y divide-[#EFEFEA]">
                <div className="px-5 py-4 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2 sm:gap-4 items-center">
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715]">
                      DSH 数据与更新残留
                    </div>
                    <div className="text-[13.5px] text-[#4A4A44] mt-0.5 leading-relaxed">
                      会话附件缓存、桌面运行缓存与自动升级残留安装包
                    </div>
                  </div>
                  <span className="font-mono text-[12.5px] text-[#4A4A44] bg-[#EFEFE9] px-2.5 py-1 rounded-md whitespace-nowrap">
                    ~/.dsh · *updater*
                  </span>
                </div>

                <div className="px-5 py-4 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2 sm:gap-4 items-center">
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715]">
                      Antigravity 客户端与 CLI
                    </div>
                    <div className="text-[13.5px] text-[#4A4A44] mt-0.5 leading-relaxed">
                      对话目录、数据库、升级包、CLI 与桌面端缓存
                    </div>
                  </div>
                  <span className="font-mono text-[12.5px] text-[#4A4A44] bg-[#EFEFE9] px-2.5 py-1 rounded-md whitespace-nowrap">
                    ~/.gemini · AppData
                  </span>
                </div>

                <div className="px-5 py-4 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2 sm:gap-4 items-center">
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715]">
                      Codex 传统版与商店版
                    </div>
                    <div className="text-[13.5px] text-[#4A4A44] mt-0.5 leading-relaxed">
                      会话历史、插件目录、传统目录与 MSIX 商店版数据包
                    </div>
                  </div>
                  <span className="font-mono text-[12.5px] text-[#4A4A44] bg-[#EFEFE9] px-2.5 py-1 rounded-md whitespace-nowrap">
                    ~/.codex · Packages
                  </span>
                </div>

                <div className="px-5 py-4 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2 sm:gap-4 items-center">
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715] flex flex-wrap items-center gap-2">
                      <span>关联工作区与共用资产</span>
                      <span className="text-[11.5px] font-semibold px-2 py-0.5 rounded bg-[#F3F0FA] text-[#3B2875]">
                        自动发现
                      </span>
                    </div>
                    <div className="text-[13.5px] text-[#4A4A44] mt-0.5 leading-relaxed">
                      从三端历史记录与规则引用自动纳入并去重，源码默认锁定
                    </div>
                  </div>
                  <span className="font-mono text-[12.5px] text-[#4A4A44] bg-[#EFEFE9] px-2.5 py-1 rounded-md whitespace-nowrap">
                    扫描时自动识别
                  </span>
                </div>

                <div className="px-5 py-4 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2 sm:gap-4 items-center">
                  <div>
                    <div className="text-[14.5px] font-semibold text-[#171715]">
                      当前安全隔离区位置
                    </div>
                    <div className="text-[13.5px] text-[#4A4A44] mt-0.5 leading-relaxed">
                      如需更改盘符，点击「调整目录与隔离区」随时切换
                    </div>
                  </div>
                  <span
                    className="font-mono text-[12.5px] text-[#4A4A44] bg-[#EFEFE9] px-2.5 py-1 rounded-md truncate max-w-[240px]"
                    title={quarantineDir || '默认应用数据目录'}
                  >
                    {quarantineDir || '默认应用数据目录'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* 下方主体面板：免扫描即可直接使用的两项诊断工具 */}
          <section
            aria-label="快捷诊断工具"
            className="bg-[#FFFFFF] border border-[#E2E2DA] rounded-xl grid grid-cols-1 md:grid-cols-2 overflow-hidden divide-y md:divide-y-0 md:divide-x divide-[#E2E2DA]"
          >
            <div className="px-6 py-5 flex items-center justify-between gap-4">
              <div className="flex items-start gap-3.5 min-w-0">
                <span className="w-10 h-10 rounded-lg bg-[#ECF6F2] text-[#0D6E4E] border border-[#C5E2D7] inline-flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-5 h-5" />
                </span>
                <div className="min-w-0">
                  <div className="text-[14.5px] font-semibold text-[#171715]">
                    AI 资产巡检（纯只读）
                  </div>
                  <p className="text-[13px] text-[#4A4A44] leading-relaxed mt-0.5">
                    无需等磁盘扫描，立即核查 AGENTS 规则、Skills、知识库索引与 MCP 配置。
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenAssets?.()}
                className="h-8 px-3.5 rounded-lg bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[#171715] text-[12.5px] font-medium whitespace-nowrap cursor-pointer shrink-0"
              >
                立即巡检 ›
              </button>
            </div>

            <div className="px-6 py-5 flex items-center justify-between gap-4">
              <div className="flex items-start gap-3.5 min-w-0">
                <span className="w-10 h-10 rounded-lg bg-[#F3F0FA] text-[#3B2875] border border-[#D9D0EF] inline-flex items-center justify-center shrink-0">
                  <Activity className="w-5 h-5" />
                </span>
                <div className="min-w-0">
                  <div className="text-[14.5px] font-semibold text-[#171715]">
                    节点稳态测速（双连接）
                  </div>
                  <p className="text-[13px] text-[#4A4A44] leading-relaxed mt-0.5">
                    一键实测当前网络对 AI 服务的稳态延迟、丢包与长连接质量。
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenNetwork?.()}
                className="h-8 px-3.5 rounded-lg bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[#171715] text-[12.5px] font-medium whitespace-nowrap cursor-pointer shrink-0"
              >
                立即测速 ›
              </button>
            </div>
          </section>

          {/* 底部极简 3 步流程条 */}
          <footer className="pt-4 border-t border-[#E2E2DA] flex flex-wrap items-center justify-between gap-3 text-[13px] text-[#4A4A44]">
            <div className="flex flex-wrap items-center gap-2.5 text-[#171715] font-medium">
              <span>① 只读扫描（3–8 秒）</span>
              <span className="text-[#76766F]">→</span>
              <span>② 风险分级审阅（你定删留）</span>
              <span className="text-[#76766F]">→</span>
              <span>③ SHA-256 隔离区（随时可还原）</span>
            </div>
            <span className="text-[12.5px] text-[#63635C] tabular-nums">
              尚未扫描任何磁盘目录 · 首次扫描全程纯只读
            </span>
          </footer>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-full bg-[#F5F5F2]">
      <div className="w-full max-w-[1140px] mx-auto px-8 lg:px-11 pt-8 pb-14 space-y-5">
        {/* 自动发现本机工作区轻提示条 */}
        {!loading && discovered.length > 0 && (
          <div className="bg-[#EEF3FA] border border-[#D4E0F0] rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[12.5px]">
            <div className="flex items-center gap-2 text-[#2A4C7D]">
              <Compass className="w-4 h-4 shrink-0" />
              <span>
                自动检测到本机还有 <strong>{discovered.length}</strong> 个工作区未纳入管理。
              </span>
            </div>
            <button
              onClick={() => {
                setDiscoveryUnchecked(new Set());
                setDiscoveryOpen(true);
              }}
              className="px-3 py-1 rounded-md bg-[#1A1A18] hover:bg-[#2E2E2A] text-white text-xs font-medium cursor-pointer"
            >
              查看并导入
            </button>
          </div>
        )}

        {/* 顶部标题与核心汇总卡片 */}
        <header className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4 bg-[#FFFFFF] border border-[#E5E5DF] rounded-xl px-6 py-5">
            <div className="min-w-0 flex-1 space-y-1">
              {loading ? (
                <>
                  <h1 className="text-[24px] font-semibold tracking-tight text-[#141413] leading-tight">
                    正在扫描文件，发现{' '}
                    <span className="tabular-nums">{formatBytes(scanningBytes)}</span>
                  </h1>
                  <p className="text-[12.5px] text-[#76766F] truncate tabular-nums">
                    {scanProgress?.stage ?? '正在核查本机目录'} · 已查{' '}
                    {scanningFiles.toLocaleString()} 个文件
                    {scanProgress?.currentPath ? ` · ${scanProgress.currentPath}` : ''}
                  </p>
                </>
              ) : (
                <>
                  <h1 className="text-[24px] font-semibold tracking-tight text-[#141413] leading-tight tabular-nums">
                    共 {formatBytes(totalCleanableBytes)}，已选择{' '}
                    <span className="text-[#0F6B4B]">{formatBytes(selectedTotalBytes)}</span>
                  </h1>
                  <p className="text-[12.5px] text-[#76766F] tabular-nums">
                    建议清理已选 {formatBytes(selectedSafeBytes)} · 选择清理已选{' '}
                    {formatBytes(selectedOptBytes)} · 历史对话 {totalSessionsCount} 条
                  </p>
                </>
              )}
            </div>

            {!loading && (
                <button
                type="button"
                onClick={() => setConfirmOpen(true)}
                disabled={selectedAllItems.length === 0 || isBusyMoving}
                className={`h-[44px] px-6 rounded-lg text-white text-[14.5px] font-semibold transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed shrink-0 ${
                  selectedOptItems.length > 0
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-[#0D6E4E] hover:bg-[#0A5A3F]'
                }`}
              >
                {isBusyMoving
                  ? '清理中…'
                  : selectedOptItems.length > 0
                    ? '立即清理（含中风险）'
                    : '移入安全隔离区'}
              </button>
            )}
          </div>

          {loading && (
            <div className="h-[4px] w-full rounded-full bg-[#E5E5DF] overflow-hidden">
              <div
                className="h-full rounded-full bg-[#1A1A18] transition-all duration-150"
                style={{ width: `${pct}%` }}
              />
            </div>
          )}
        </header>

        {/* 部分失败保留与重试提示栏 */}
        {failedItems.length > 0 && (
          <div className="px-4 py-3 rounded-lg bg-[#FBECEC] border border-[#E7BABA] flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold text-[#9F2222]">
                已完成 {lastMovedCount} 项 · {failedItems.length} 项未能移入隔离区
              </div>
              <div className="text-[#9F2222]/90 truncate">
                示例原因：{failedItems[0]?.reason}（已保留你的勾选状态）
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => setFailedItems([])}
                className="px-2.5 py-1 rounded-md bg-white border border-[#E7BABA] text-[#9F2222] hover:bg-[#FBECEC] font-medium cursor-pointer"
              >
                忽略
              </button>
              <button
                onClick={() => runMove(failedItems.map((f) => f.item))}
                disabled={cleaning}
                className="px-3 py-1 rounded-md bg-[#9F2222] hover:bg-[#821B1B] text-white font-medium cursor-pointer disabled:opacity-50"
              >
                {cleaning ? '重试中…' : `重试这 ${failedItems.length} 项`}
              </button>
            </div>
          </div>
        )}

        {/* 分段筛选切换器 */}
        <nav className="inline-flex items-center p-1 rounded-lg bg-[#F2F2EE] border border-[#E5E5DF] gap-0.5 overflow-x-auto">
          {TABS.map((t) => {
            const active = activeTab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setActiveTab(t.key)}
                className={`px-3.5 py-1.5 rounded-md text-[12.5px] whitespace-nowrap cursor-pointer transition ${
                  active
                    ? 'bg-[#FFFFFF] text-[#141413] font-semibold shadow-2xs'
                    : 'text-[#4B4B46] hover:text-[#141413]'
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </nav>

        {/* 扫描中：不提前露出建议清理文件列表 */}
        {loading ? (
          <div className="py-12 text-center space-y-2">
            <div className="text-sm text-[#4B4B46]">
              正在逐个目录核查，完成后一次性展示「建议清理」与「选择清理」列表…
            </div>
            <div className="text-xs font-mono text-[#76766F]">
              {scanProgress?.detail || '读取中'}
            </div>
          </div>
        ) : !scan ? (
          <div className="py-12 text-center text-sm text-[#76766F]">
            暂无扫描数据，请点击左上角圆环重新扫描。
          </div>
        ) : (
          <div className="space-y-4">
            {/* 分区 1：建议清理（硬证据系统垃圾，默认勾选） */}
            <section className="bg-[#FFFFFF] border border-[#E5E5DF] rounded-xl overflow-hidden">
              <button
                type="button"
                onClick={() => setSafeOpen((v) => !v)}
                className="w-full px-5 py-3.5 flex items-center justify-between cursor-pointer select-none hover:bg-[#FAF9F6] transition"
              >
                <div className="flex items-center gap-2.5">
                  <span className="px-2 py-0.5 rounded-full bg-[#EBF5F0] text-[#0F6B4B] text-[11.5px] font-medium">
                    建议清理
                  </span>
                  <span className="text-[13px] text-[#76766F] tabular-nums">
                    共 {formatBytes(safeTotalBytes)}，已选中 {formatBytes(selectedSafeBytes)}
                  </span>
                </div>
                {safeOpen ? (
                  <ChevronDown className="w-4 h-4 text-[#76766F] rotate-180 transition-transform" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-[#76766F] transition-transform" />
                )}
              </button>

              {safeOpen && (
                <div>
                  {safeGroups.length === 0 ? (
                    <div className="py-5 px-5 border-t border-[#E5E5DF] text-xs text-[#76766F]">
                      当前分类下没有可自动推荐的系统缓存或残留。
                    </div>
                  ) : (
                    safeGroups.map((g) => renderGroupRow(g, 'safe'))
                  )}
                </div>
              )}
            </section>

            {/* 分区 2：选择清理（工作区中间产物 / 大文件雷达，默认不勾选） */}
            <section className="bg-[#FFFFFF] border border-[#E5E5DF] rounded-xl overflow-hidden">
              <button
                type="button"
                onClick={() => setOptOpen((v) => !v)}
                className="w-full px-5 py-3.5 flex items-center justify-between cursor-pointer select-none hover:bg-[#FAF9F6] transition"
              >
                <div className="flex items-center gap-2.5">
                  <span className="px-2 py-0.5 rounded-full bg-[#FBF3E4] text-[#8A530B] text-[11.5px] font-medium">
                    选择清理
                  </span>
                  <span className="text-[13px] text-[#76766F] tabular-nums">
                    共 {formatBytes(optTotalBytes)}，已选中 {formatBytes(selectedOptBytes)}
                  </span>
                </div>
                {optOpen ? (
                  <ChevronDown className="w-4 h-4 text-[#76766F] rotate-180 transition-transform" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-[#76766F] transition-transform" />
                )}
              </button>

              {optOpen && (
                <div>
                  {optGroups.length === 0 ? (
                    <div className="py-5 px-5 border-t border-[#E5E5DF] text-xs text-[#76766F]">
                      当前分类下没有工作区中间产物或 ≥50 MB 大文件。
                    </div>
                  ) : (
                    optGroups.map((g) => renderGroupRow(g, 'opt'))
                  )}
                </div>
              )}
            </section>

            {/* 四端空间构成与核心保护面板（实数驱动，消除大屏底部留白） */}
            {(() => {
              const allLowBytes = AGENT_ORDER.reduce(
                (s, id) => s + (scan.agents[id]?.lowRiskBytes ?? 0),
                0,
              );
              const allMedBytes = AGENT_ORDER.reduce(
                (s, id) => s + (scan.agents[id]?.mediumRiskBytes ?? 0),
                0,
              );
              const allTotalBytes = Math.max(1, scan.totalBytes);
              const allLockBytes = Math.max(0, scan.totalBytes - allLowBytes - allMedBytes);
              const lowPct = Math.min(100, (allLowBytes / allTotalBytes) * 100);
              const medPct = Math.min(100 - lowPct, (allMedBytes / allTotalBytes) * 100);
              const lockPct = Math.max(0, 100 - lowPct - medPct);

              return (
                <section className="bg-[#FFFFFF] border border-[#E5E5DF] rounded-xl overflow-hidden">
                  <div className="px-5 py-4 border-b border-[#E5E5DF] space-y-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-3">
                      <h2 className="text-[15px] font-semibold text-[#171715]">
                        四端空间构成与核心保护（总占用{' '}
                        <span className="tabular-nums">{formatBytes(scan.totalBytes)}</span>）
                      </h2>
                      <div className="flex flex-wrap items-center gap-4 text-[12.5px] text-[#4A4A44] tabular-nums">
                        <span className="inline-flex items-center gap-1.5">
                          <i className="w-2.5 h-2.5 rounded-[2px] bg-[#0D6E4E] inline-block" />
                          建议清理 {formatBytes(allLowBytes)}
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <i className="w-2.5 h-2.5 rounded-[2px] bg-[#C48224] inline-block" />
                          待确认 {formatBytes(allMedBytes)}
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <i className="w-2.5 h-2.5 rounded-[2px] bg-[#B8B8AE] inline-block" />
                          已保护 {formatBytes(allLockBytes)}
                        </span>
                      </div>
                    </div>
                    <div className="h-2.5 w-full rounded-full bg-[#ECECE6] overflow-hidden flex">
                      <div className="bg-[#0D6E4E]" style={{ width: `${lowPct}%` }} />
                      <div className="bg-[#C48224]" style={{ width: `${medPct}%` }} />
                      <div className="bg-[#B8B8AE]" style={{ width: `${lockPct}%` }} />
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-[13px] border-collapse">
                      <thead>
                        <tr className="bg-[#FAF9F6] border-b border-[#EFEFEA] text-[12px] text-[#63635C]">
                          <th className="py-2.5 px-5 text-left font-medium">来源</th>
                          <th className="py-2.5 px-4 text-right font-medium">总占用</th>
                          <th className="py-2.5 px-4 text-right font-medium">建议清理</th>
                          <th className="py-2.5 px-4 text-right font-medium">待确认</th>
                          <th className="py-2.5 px-4 text-right font-medium">已保护</th>
                          <th className="py-2.5 px-4 text-left font-medium hidden sm:table-cell">
                            占比
                          </th>
                          <th className="py-2.5 px-5 text-right font-medium">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#EFEFEA] tabular-nums">
                        {AGENT_ORDER.map((id) => {
                          const s = scan.agents[id];
                          const isRunning = Boolean(processes?.agents[id]?.running);
                          const t = Math.max(1, s.totalBytes);
                          const pLow = Math.min(100, (s.lowRiskBytes / t) * 100);
                          const pMed = Math.min(100 - pLow, (s.mediumRiskBytes / t) * 100);
                          const pLock = Math.max(0, 100 - pLow - pMed);
                          const protectedBytes = Math.max(
                            0,
                            s.totalBytes - s.lowRiskBytes - s.mediumRiskBytes,
                          );
                          return (
                            <tr key={id} className="hover:bg-[#FAF9F6]/70 transition">
                              <td className="py-3 px-5">
                                <div className="flex items-center gap-2 font-semibold text-[#171715]">
                                  <span
                                    className={`w-2 h-2 rounded-full shrink-0 ${
                                      isRunning ? 'bg-[#148A63]' : 'bg-[#C8C8BE]'
                                    }`}
                                  />
                                  <span>{s.name}</span>
                                  {isRunning && (
                                    <span className="text-[11.5px] font-normal text-[#63635C]">
                                      运行中
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="py-3 px-4 text-right font-semibold text-[#171715]">
                                {formatBytes(s.totalBytes)}
                              </td>
                              <td
                                className={`py-3 px-4 text-right ${
                                  s.lowRiskBytes > 0
                                    ? 'text-[#0D6E4E] font-semibold'
                                    : 'text-[#76766F]'
                                }`}
                              >
                                {formatBytes(s.lowRiskBytes)}
                              </td>
                              <td
                                className={`py-3 px-4 text-right ${
                                  s.mediumRiskBytes > 0 ? 'text-[#8A530B]' : 'text-[#76766F]'
                                }`}
                              >
                                {formatBytes(s.mediumRiskBytes)}
                              </td>
                              <td className="py-3 px-4 text-right text-[#63635C]">
                                {formatBytes(protectedBytes)}
                              </td>
                              <td className="py-3 px-4 hidden sm:table-cell">
                                <div className="w-[104px] h-1.5 rounded-full bg-[#ECECE6] overflow-hidden flex">
                                  <div className="bg-[#0D6E4E]" style={{ width: `${pLow}%` }} />
                                  <div className="bg-[#C48224]" style={{ width: `${pMed}%` }} />
                                  <div className="bg-[#B8B8AE]" style={{ width: `${pLock}%` }} />
                                </div>
                              </td>
                              <td className="py-3 px-5 text-right">
                                <button
                                  type="button"
                                  onClick={() => onNavigateAgent(id, 'all')}
                                  className="text-[12.5px] font-semibold text-[#0D6E4E] hover:underline cursor-pointer whitespace-nowrap"
                                >
                                  查看明细 ›
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className="px-5 py-3 bg-[#FAF9F6] border-t border-[#E5E5DF] flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-[#4A4A44]">
                    <span>
                      已保护核心环境与{' '}
                      <strong className="text-[#171715]">{totalSessionsCount} 条历史对话</strong>
                    </span>
                    <div className="flex flex-wrap items-center gap-4">
                      {onOpenAssets && (
                        <button
                          type="button"
                          onClick={() => onOpenAssets()}
                          className="font-medium text-[#171715] hover:text-[#0D6E4E] hover:underline cursor-pointer"
                        >
                          AI 资产巡检 ›
                        </button>
                      )}
                      {onOpenNetwork && (
                        <button
                          type="button"
                          onClick={() => onOpenNetwork()}
                          className="font-medium text-[#171715] hover:text-[#0D6E4E] hover:underline cursor-pointer"
                        >
                          节点测速 ›
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setReadonlyOpen((v) => !v)}
                        className="font-medium text-[#63635C] hover:text-[#171715] inline-flex items-center gap-1 cursor-pointer"
                      >
                        {readonlyOpen ? '收起保护明细' : '展开保护明细'}
                        {readonlyOpen ? (
                          <ChevronDown className="w-3.5 h-3.5 rotate-180" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                </section>
              );
            })()}

            {readonlyOpen && (
                <div className="mt-3 space-y-3">
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5">
                    {sessionSummary.map((s) => (
                      <div
                        key={s.id}
                        className="rounded-xl border border-slate-200 bg-white p-3 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-900 flex items-center gap-1.5">
                            <MessageSquare className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                            <span className="truncate">{s.name}</span>
                          </div>
                          <div className="text-slate-500 mt-0.5 font-mono">
                            {formatBytes(s.bytes)} · {s.count} 条对话
                          </div>
                        </div>
                        <button
                          onClick={() => onNavigateAgent(s.id, 'medium')}
                          className="px-2.5 py-1 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 font-medium cursor-pointer shrink-0"
                        >
                          查看
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                    {lockedHighlights.slice(0, 30).map((item) => (
                      <div
                        key={item.id}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setCtxMenu({ x: e.clientX, y: e.clientY, item });
                        }}
                        className="rounded-lg border border-slate-200/80 bg-slate-50 px-3 py-2 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Lock className="w-3 h-3 text-slate-400 shrink-0" />
                          <span className="font-medium text-slate-700 truncate">{item.name}</span>
                        </div>
                        <span className="font-mono text-slate-500 shrink-0">
                          {formatBytes(item.sizeBytes)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
          </div>
        )}
      </div>

      {/* 立即清理确认弹窗 */}
      {confirmOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => !cleaning && setConfirmOpen(false)}
        >
          <div
            className="max-w-md w-full bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2">
              {selectedOptItems.length > 0 ? (
                <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                  含需确认项 · 可还原
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
                  建议清理 · 可还原
                </span>
              )}
              <h3 className="text-sm font-semibold text-slate-900">确认移入隔离区</h3>
            </div>
            {selectedOptItems.length > 0 && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 leading-relaxed">
                <strong>注意：</strong>本次包含 <strong>{selectedOptItems.length}</strong> 项「选择清理（中风险）」文件（{formatBytes(selectedOptBytes)}）。移入隔离区后仍可随时一键原位还原，请确认不再需要。
              </div>
            )}
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 text-slate-700">
              <div>
                <strong>清理数量：</strong>
                {selectedAllItems.length} 项（共{' '}
                <strong className="font-mono text-orange-600">
                  {formatBytes(selectedTotalBytes)}
                </strong>
                ）
              </div>
              <div>
                <strong>存放位置：</strong>
                <code className="font-mono break-all">{quarantineDir}</code>
              </div>
              <div>
                <strong>安全承诺：</strong>不会直接硬删；先复制到隔离区并完成 SHA-256 校验后再移出原文件，随时可原位还原。
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmOpen(false)}
                disabled={cleaning}
                className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
              >
                取消
              </button>
              <button
                onClick={() => runMove(selectedAllItems)}
                disabled={cleaning}
                className={`px-4 py-1.5 rounded-lg text-white font-semibold cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5 transition ${
                  selectedOptItems.length > 0
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-emerald-600 hover:bg-emerald-700'
                }`}
              >
                <Archive className="w-3.5 h-3.5" />
                {cleaning
                  ? '正在移入隔离区…'
                  : selectedOptItems.length > 0
                    ? '确认立即清理（含中风险）'
                    : '确认立即清理'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 自动发现工作区导入弹窗 */}
      {discoveryOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => !importing && setDiscoveryOpen(false)}
        >
          <div
            className="max-w-lg w-full bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div>
              <h3 className="text-sm font-semibold text-slate-900">自动发现的本机工作区</h3>
              <p className="text-slate-500 mt-0.5">
                从 DSH / Codex / Antigravity 配置中自动读取，勾选后一键纳入扫描：
              </p>
            </div>
            <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded-xl">
              {discovered.map((d) => {
                const checked = !discoveryUnchecked.has(d.path);
                return (
                  <label
                    key={d.path}
                    className="flex items-start gap-2.5 p-3 hover:bg-slate-50 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setDiscoveryUnchecked((prev) => {
                          const next = new Set(prev);
                          if (next.has(d.path)) next.delete(d.path);
                          else next.add(d.path);
                          return next;
                        })
                      }
                      className="mt-0.5 w-3.5 h-3.5 accent-blue-600 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-900">{d.label}</span>
                        <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 text-[10px]">
                          {d.source}
                        </span>
                      </div>
                      <div className="font-mono text-[11px] text-slate-500 truncate mt-0.5">
                        {d.path}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setDiscoveryOpen(false)}
                disabled={importing}
                className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer"
              >
                取消
              </button>
              <button
                disabled={importing}
                onClick={() => {
                  const chosen = discovered.filter((d) => !discoveryUnchecked.has(d.path));
                  setDiscoveryOpen(false);
                  if (chosen.length === 0) return;
                  void onImportDiscovered(chosen);
                }}
                className="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold cursor-pointer disabled:opacity-50"
              >
                一键导入选中目录
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 首页原地大图灯箱 */}
      {lightbox && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-6"
          onClick={() => setLightbox(null)}
        >
          <div
            className="max-w-4xl w-full max-h-[90vh] bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 text-xs">
              <span className="font-semibold text-slate-900 truncate">{lightbox.title}</span>
              <button
                onClick={() => setLightbox(null)}
                className="px-2.5 py-1 rounded-md border border-slate-200 hover:bg-slate-50 flex items-center gap-1 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" /> 关闭 (ESC)
              </button>
            </div>
            <div className="flex-1 bg-slate-100 p-4 flex items-center justify-center min-h-[280px] overflow-auto">
              {lightbox.loading ? (
                <span className="text-xs text-slate-500">正在加载大图…</span>
              ) : lightbox.dataUrl ? (
                <img
                  src={lightbox.dataUrl}
                  alt={lightbox.title}
                  className="max-w-full max-h-[75vh] object-contain rounded-lg shadow-sm"
                />
              ) : null}
            </div>
          </div>
        </div>
      )}

      <ContextMenu
        menu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        onReveal={onReveal}
        onCopyPath={onCopyPath}
        onQuarantine={(item) => runMove([item])}
      />
    </div>
  );
};
