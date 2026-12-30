import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Folder,
  Grid2x2,
  Image as ImageIcon,
  Layers,
  List,
  Lock,
  Search,
  X,
} from 'lucide-react';
import type {
  AgentProcessStats,
  AgentSummary,
  LocalAiDetection,
  RiskLevel,
  ScanItem,
} from '../shared/types';
import { formatBytes, formatDate, RISK_META } from '../utils/format';
import { PreviewDrawer } from './PreviewDrawer';
import { VisualTypeCard } from './VisualTypeCard';
import { ContextMenu, type ContextMenuState } from './ContextMenu';

export interface DirectoryScopeFilter {
  label: string;
  pathPrefix: string; // '__CORE__' or absolute folder path
}

interface AgentWorkbenchProps {
  summary: AgentSummary;
  items: ScanItem[];
  proc?: AgentProcessStats;
  initialFilter: 'all' | RiskLevel;
  initialSelectedId?: string | null;
  dirFilter?: DirectoryScopeFilter | null;
  customWorkspacePaths?: string[];
  onClearDirFilter?: () => void;
  quarantineDir: string;
  viewMode: 'grid' | 'list';
  onViewModeChange: (mode: 'grid' | 'list') => void;
  aiConfigured?: boolean;
  localAi?: LocalAiDetection | null;
  movingQuarantine?: boolean;
  onOpenSettings?: () => void;
  onReveal: (filePath: string) => void;
  onCopyPath: (filePath: string) => void;
  onMoveItems: (items: ScanItem[]) => Promise<unknown>;
}

const PAGE_STEP = 80;
const GROUP_STEP = 25;

interface WorkbenchGroup {
  key: string;
  items: ScanItem[];
  totalBytes: number;
  maxMtimeMs: number;
  minImportance: number;
  maxImportance: number;
  minRiskRank: number;
  quarantinableItems: ScanItem[];
  hasQuarantinable: boolean;
}

const RISK_SORT_RANK: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  forbidden: 3,
};

const ThumbnailCardVisual: React.FC<{ item: ScanItem }> = ({ item }) => {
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
      { rootMargin: '200px' },
    );
    observer.observe(node);

    // Fallback in case IntersectionObserver doesn't trigger for initially visible cards
    const rect = node.getBoundingClientRect();
    if (rect.top < window.innerHeight + 200 && rect.bottom > -200) {
      load();
    }

    return () => {
      active = false;
      observer.disconnect();
    };
  }, [item.id, item.path, item.previewableImage, item.riskLevel]);

  if (!item.previewableImage || item.riskLevel === 'forbidden' || failed) {
    return (
      <div className="h-28 w-full">
        <VisualTypeCard item={item} size="sm" />
      </div>
    );
  }

  return (
    <div
      ref={ref}
      className="relative h-28 w-full rounded-lg bg-slate-100 border border-slate-200/80 overflow-hidden flex items-center justify-center"
    >
      {src ? (
        <img
          src={src}
          alt={item.name}
          onError={() => setFailed(true)}
          className="w-full h-full object-cover"
        />
      ) : (
        <ImageIcon className="w-6 h-6 text-slate-300 animate-pulse" />
      )}
    </div>
  );
};

export const AgentWorkbench: React.FC<AgentWorkbenchProps> = ({
  summary,
  items,
  proc,
  initialFilter,
  initialSelectedId,
  dirFilter,
  customWorkspacePaths = [],
  onClearDirFilter,
  quarantineDir,
  viewMode,
  onViewModeChange,
  aiConfigured = false,
  localAi = null,
  movingQuarantine = false,
  onOpenSettings,
  onReveal,
  onCopyPath,
  onMoveItems,
}) => {
  const [filter, setFilter] = useState<'all' | RiskLevel>(initialFilter);
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<
    'recommended' | 'importance_asc' | 'importance_desc' | 'size' | 'mtime'
  >('recommended');
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP);
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId ?? null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [lastCheckedIndex, setLastCheckedIndex] = useState<number | null>(null);
  const [confirmItems, setConfirmItems] = useState<ScanItem[] | null>(null);
  const [moving, setMoving] = useState(false);
  const lastScrolledInitialIdRef = useRef<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [groupByType, setGroupByType] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('am_workbench_group_by_type');
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [groupVisibleLimit, setGroupVisibleLimit] = useState<Record<string, number>>({});
  const [groupInitKey, setGroupInitKey] = useState<string>('');
  const preSearchExpandedRef = useRef<Set<string> | null>(null);
  const prevHasQueryRef = useRef(false);
  const expandedGroupsRef = useRef<Set<string>>(expandedGroups);
  expandedGroupsRef.current = expandedGroups;

  const handleToggleGroupByType = (next: boolean) => {
    setGroupByType(next);
    try {
      window.localStorage.setItem('am_workbench_group_by_type', next ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  };

  useEffect(() => {
    setFilter(initialFilter);
    setVisibleCount(PAGE_STEP);
    setCheckedIds(new Set());
    setLastCheckedIndex(null);
  }, [summary.id, initialFilter]);

  useEffect(() => {
    if (!initialSelectedId) return;
    setSelectedId(initialSelectedId);
  }, [initialSelectedId]);

  const scopedItems = useMemo(() => {
    const byAgent = items.filter((item) => item.agent === summary.id);
    if (!dirFilter) return byAgent;
    const customLower = customWorkspacePaths.map((p) => p.toLowerCase().replace(/\\+$/, ''));
    if (dirFilter.pathPrefix === '__CORE__') {
      return byAgent.filter((item) => {
        const lower = item.path.toLowerCase();
        return !customLower.some((cp) => lower === cp || lower.startsWith(cp + '\\'));
      });
    }
    const targetLower = dirFilter.pathPrefix.toLowerCase().replace(/\\+$/, '');
    return byAgent.filter((item) => {
      const lower = item.path.toLowerCase();
      return lower === targetLower || lower.startsWith(targetLower + '\\');
    });
  }, [items, summary.id, dirFilter, customWorkspacePaths]);

  const counts = useMemo(
    () => ({
      all: scopedItems.length,
      low: scopedItems.filter((i) => i.riskLevel === 'low').length,
      medium: scopedItems.filter((i) => i.riskLevel === 'medium').length,
      forbidden: scopedItems.filter((i) => i.riskLevel === 'forbidden').length,
    }),
    [scopedItems],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = scopedItems.filter((item) => {
      if (filter !== 'all' && item.riskLevel !== filter) return false;
      if (
        q &&
        !item.name.toLowerCase().includes(q) &&
        !item.origin.toLowerCase().includes(q) &&
        !item.path.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortBy === 'recommended') {
        const ra = RISK_SORT_RANK[a.riskLevel] ?? 9;
        const rb = RISK_SORT_RANK[b.riskLevel] ?? 9;
        if (ra !== rb) return ra - rb;
        return b.sizeBytes - a.sizeBytes;
      }
      if (sortBy === 'importance_asc') {
        if (a.importance !== b.importance) return a.importance - b.importance;
        return b.sizeBytes - a.sizeBytes;
      }
      if (sortBy === 'importance_desc') {
        if (a.importance !== b.importance) return b.importance - a.importance;
        return b.sizeBytes - a.sizeBytes;
      }
      if (sortBy === 'size') return b.sizeBytes - a.sizeBytes;
      return b.mtimeMs - a.mtimeMs;
    });
  }, [scopedItems, filter, query, sortBy]);

  const visibleItems = filtered.slice(0, visibleCount);
  const selectedItem = filtered.find((i) => i.id === selectedId) ?? visibleItems[0] ?? null;

  const isQuarantinable = (item: ScanItem) =>
    item.riskLevel !== 'forbidden' && item.deleteChannel !== 'blocked';

  const groupedList = useMemo<WorkbenchGroup[]>(() => {
    const map = new Map<string, ScanItem[]>();
    for (const item of filtered) {
      const key = item.cardBadge ?? item.category ?? '其他文件';
      const arr = map.get(key) ?? [];
      arr.push(item);
      map.set(key, arr);
    }
    const groups: WorkbenchGroup[] = [];
    for (const [key, list] of map.entries()) {
      const qItems = list.filter(isQuarantinable);
      groups.push({
        key,
        items: list,
        totalBytes: list.reduce((s, x) => s + x.sizeBytes, 0),
        maxMtimeMs: list.reduce((m, x) => (x.mtimeMs > m ? x.mtimeMs : m), 0),
        minImportance: list.reduce((m, x) => (x.importance < m ? x.importance : m), 9),
        maxImportance: list.reduce((m, x) => (x.importance > m ? x.importance : m), 0),
        minRiskRank: list.reduce(
          (m, x) => Math.min(m, RISK_SORT_RANK[x.riskLevel] ?? 9),
          9,
        ),
        quarantinableItems: qItems,
        hasQuarantinable: qItems.length > 0,
      });
    }
    groups.sort((a, b) => {
      if (sortBy === 'mtime') {
        if (a.maxMtimeMs !== b.maxMtimeMs) return b.maxMtimeMs - a.maxMtimeMs;
        return b.totalBytes - a.totalBytes;
      }
      if (sortBy === 'size') {
        return b.totalBytes - a.totalBytes;
      }
      if (sortBy === 'importance_asc') {
        if (a.minImportance !== b.minImportance) return a.minImportance - b.minImportance;
        return b.totalBytes - a.totalBytes;
      }
      if (sortBy === 'importance_desc') {
        if (a.maxImportance !== b.maxImportance) return b.maxImportance - a.maxImportance;
        return b.totalBytes - a.totalBytes;
      }
      // recommended: 可清理优先 → 风险低到高 → 体积大到小
      if (a.hasQuarantinable !== b.hasQuarantinable) return a.hasQuarantinable ? -1 : 1;
      if (a.minRiskRank !== b.minRiskRank) return a.minRiskRank - b.minRiskRank;
      return b.totalBytes - a.totalBytes;
    });
    return groups;
  }, [filtered, sortBy]);

  // 切换软件/筛选/目录时，默认展开前 2 个分组（分组 ≤ 3 时全展开）
  const currentScopeKey = `${summary.id}:${filter}:${dirFilter?.pathPrefix ?? 'ALL'}`;
  useEffect(() => {
    if (groupedList.length === 0) return;
    if (groupInitKey === currentScopeKey) return;
    preSearchExpandedRef.current = null;
    prevHasQueryRef.current = false;
    const defaults =
      groupedList.length <= 3
        ? groupedList.map((g) => g.key)
        : groupedList.slice(0, 2).map((g) => g.key);
    setExpandedGroups(new Set(defaults));
    setGroupInitKey(currentScopeKey);
  }, [groupedList, currentScopeKey, groupInitKey]);

  const trimmedQuery = query.trim();
  const matchedGroupKeysSig = groupedList.map((g) => g.key).join('\0');
  useEffect(() => {
    if (groupByType && trimmedQuery.length > 0) {
      if (!prevHasQueryRef.current) {
        preSearchExpandedRef.current = new Set(expandedGroupsRef.current);
        prevHasQueryRef.current = true;
      }
      setExpandedGroups(new Set(groupedList.map((g) => g.key)));
    } else if (trimmedQuery.length === 0 && prevHasQueryRef.current) {
      prevHasQueryRef.current = false;
      if (preSearchExpandedRef.current) {
        setExpandedGroups(preSearchExpandedRef.current);
        preSearchExpandedRef.current = null;
      }
    }
  }, [trimmedQuery, groupByType, matchedGroupKeysSig]);

  const allGroupsExpanded =
    groupedList.length > 0 && groupedList.every((g) => expandedGroups.has(g.key));
  const handleToggleAllGroups = () => {
    if (allGroupsExpanded) {
      setExpandedGroups(new Set());
    } else {
      setExpandedGroups(new Set(groupedList.map((g) => g.key)));
    }
  };

  const indexMap = useMemo(() => {
    const m = new Map<string, number>();
    filtered.forEach((item, idx) => m.set(item.id, idx));
    return m;
  }, [filtered]);

  const toggleGroupExpand = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleGroupCheck = (group: WorkbenchGroup) => {
    if (group.quarantinableItems.length === 0) return;
    const allChecked = group.quarantinableItems.every((i) => checkedIds.has(i.id));
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const i of group.quarantinableItems) {
        if (allChecked) next.delete(i.id);
        else next.add(i.id);
      }
      return next;
    });
  };

  useEffect(() => {
    if (!initialSelectedId) {
      lastScrolledInitialIdRef.current = null;
      return;
    }
    if (lastScrolledInitialIdRef.current === initialSelectedId) return;
    const idx = filtered.findIndex((i) => i.id === initialSelectedId);
    if (idx < 0) return;
    const targetItem = filtered[idx];
    const gKey = targetItem.cardBadge ?? targetItem.category ?? '其他文件';
    if (groupByType) {
      setExpandedGroups((prev) => {
        if (prev.has(gKey)) return prev;
        const next = new Set(prev);
        next.add(gKey);
        return next;
      });
    } else if (idx >= visibleCount) {
      setVisibleCount(Math.ceil((idx + 1) / PAGE_STEP) * PAGE_STEP);
      return;
    }
    lastScrolledInitialIdRef.current = initialSelectedId;
    const timer = setTimeout(() => {
      const el = document.querySelector(`[data-item-id="${CSS.escape(initialSelectedId)}"]`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
    return () => clearTimeout(timer);
  }, [initialSelectedId, filtered, visibleCount, groupByType]);

  const lowRiskFiltered = useMemo(
    () => filtered.filter((i) => i.riskLevel === 'low' && i.deleteChannel === 'quarantine'),
    [filtered],
  );
  const allLowSelected =
    lowRiskFiltered.length > 0 && lowRiskFiltered.every((i) => checkedIds.has(i.id));

  const stale14Filtered = useMemo(() => {
    const now = Date.now();
    const cutoff14 = now - 14 * 24 * 60 * 60 * 1000;
    const cutoff30 = now - 30 * 24 * 60 * 60 * 1000;
    return filtered.filter(
      (i) =>
        i.riskLevel === 'medium' &&
        i.deleteChannel === 'quarantine' &&
        i.mtimeMs > 0 &&
        i.mtimeMs <= cutoff14 &&
        i.mtimeMs > cutoff30,
    );
  }, [filtered]);
  const stale30Filtered = useMemo(() => {
    const cutoff30 = Date.now() - 30 * 24 * 60 * 60 * 1000;
    return filtered.filter(
      (i) =>
        i.riskLevel === 'medium' &&
        i.deleteChannel === 'quarantine' &&
        i.mtimeMs > 0 &&
        i.mtimeMs <= cutoff30,
    );
  }, [filtered]);

  const checkedItems = useMemo(
    () => scopedItems.filter((i) => checkedIds.has(i.id) && isQuarantinable(i)),
    [scopedItems, checkedIds],
  );
  const checkedBytes = checkedItems.reduce((s, i) => s + i.sizeBytes, 0);

  const handleToggleCheck = (
    item: ScanItem,
    indexInFiltered: number,
    e: React.MouseEvent | React.ChangeEvent,
  ) => {
    e.stopPropagation();
    if (!isQuarantinable(item)) return;

    const isShift = 'shiftKey' in e && e.shiftKey;
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (isShift && lastCheckedIndex !== null) {
        const start = Math.min(lastCheckedIndex, indexInFiltered);
        const end = Math.max(lastCheckedIndex, indexInFiltered);
        const shouldCheck = !prev.has(item.id);
        for (let i = start; i <= end; i++) {
          const target = filtered[i];
          if (target && isQuarantinable(target)) {
            if (shouldCheck) next.add(target.id);
            else next.delete(target.id);
          }
        }
      } else {
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
    setLastCheckedIndex(indexInFiltered);
  };

  const toggleSelectAllLow = () => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (allLowSelected) {
        for (const i of lowRiskFiltered) next.delete(i.id);
      } else {
        for (const i of lowRiskFiltered) next.add(i.id);
      }
      return next;
    });
  };

  const allStale14Selected =
    stale14Filtered.length > 0 && stale14Filtered.every((i) => checkedIds.has(i.id));
  const allStale30Selected =
    stale30Filtered.length > 0 && stale30Filtered.every((i) => checkedIds.has(i.id));

  const toggleSelectStale = (targets: ScanItem[], alreadyAllSelected: boolean) => {
    if (targets.length === 0) return;
    const targetIds = new Set(targets.map((i) => i.id));
    if (alreadyAllSelected) {
      setCheckedIds((prev) => {
        const next = new Set(prev);
        for (const id of targetIds) next.delete(id);
        return next;
      });
      return;
    }

    // 互斥区间增量勾选，避免选 14–30天 与 >30天 互相覆盖取消
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const id of targetIds) next.add(id);
      return next;
    });

    if (groupByType) {
      const groupsToOpen = new Set<string>();
      const limitUpdates: Record<string, number> = {};
      for (const g of groupedList) {
        const hitIdx = g.items.findIndex((it) => targetIds.has(it.id));
        if (hitIdx >= 0) {
          groupsToOpen.add(g.key);
          const needed = Math.ceil((hitIdx + 1) / GROUP_STEP) * GROUP_STEP;
          limitUpdates[g.key] = needed;
        }
      }
      if (groupsToOpen.size > 0) {
        setExpandedGroups((prev) => {
          const next = new Set(prev);
          for (const k of groupsToOpen) next.add(k);
          return next;
        });
        setGroupVisibleLimit((prev) => {
          const next = { ...prev };
          for (const [k, needed] of Object.entries(limitUpdates)) {
            if ((next[k] ?? GROUP_STEP) < needed) next[k] = needed;
          }
          return next;
        });
      }
    }

    const firstId = targets[0].id;
    setSelectedId(firstId);
    const firstIdx = filtered.findIndex((i) => i.id === firstId);
    if (!groupByType && firstIdx >= visibleCount) {
      setVisibleCount(firstIdx + PAGE_STEP);
    }
    requestAnimationFrame(() => {
      setTimeout(() => {
        const el = document.querySelector(`[data-item-id="${CSS.escape(firstId)}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 90);
    });
  };

  const checkedHasMediumRisk = checkedItems.some((i) => i.riskLevel !== 'low');

  const isBusyMoving = moving || movingQuarantine;

  const handleConfirmMove = async () => {
    if (!confirmItems || confirmItems.length === 0 || isBusyMoving) return;
    const targets = confirmItems;
    setConfirmItems(null);
    setMoving(true);
    try {
      await onMoveItems(targets);
      setCheckedIds(new Set());
    } finally {
      setMoving(false);
    }
  };

  return (
    <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0 overflow-hidden">
      {/* 中间清单/缩略图主区 */}
      <section className="lg:col-span-8 flex flex-col min-h-0 border-b lg:border-b-0 lg:border-r border-[#E5E5DF] bg-[#F7F7F5]">
        {/* 工具栏 */}
        <div className="p-4 bg-[#FFFFFF] border-b border-[#E5E5DF] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h2 className="text-[14.5px] font-semibold text-[#141413]">{summary.name} 文件明细</h2>
              {dirFilter && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#F2F2EE] text-[#4B4B46] border border-[#E5E5DF] text-xs font-medium">
                  <Folder className="w-3 h-3" />
                  <span>{dirFilter.label}</span>
                  {onClearDirFilter && (
                    <button
                      onClick={onClearDirFilter}
                      className="ml-0.5 hover:text-[#141413] cursor-pointer flex items-center"
                      title="返回查看该端全部目录"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </span>
              )}
              <span
                className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                  proc?.running
                    ? 'bg-[#EBF5F0] text-[#0F6B4B]'
                    : 'bg-[#F2F2EE] text-[#76766F]'
                }`}
              >
                {proc?.running ? `运行中 · ${formatBytes(proc.totalMemoryBytes)}` : '未运行'}
              </span>
              <span className="text-xs text-[#76766F] tabular-nums">
                总占 {formatBytes(summary.totalBytes)}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleToggleGroupByType(!groupByType)}
                title={groupByType ? '当前按类型折叠分组，点击切回平铺' : '点击按类型折叠分组查看'}
                className={`px-2.5 py-1 rounded-md border text-xs flex items-center gap-1 cursor-pointer transition ${
                  groupByType
                    ? 'bg-[#1A1A18] text-white border-[#1A1A18]'
                    : 'bg-[#FFFFFF] text-[#4B4B46] border-[#E5E5DF] hover:bg-[#F7F7F5]'
                }`}
              >
                <Layers className="w-3.5 h-3.5" /> 按类型分组
              </button>
              {groupByType && groupedList.length > 0 && (
                <button
                  type="button"
                  onClick={handleToggleAllGroups}
                  className="px-2.5 py-1 rounded-md border border-[#E5E5DF] bg-[#FFFFFF] hover:bg-[#F7F7F5] text-[#4B4B46] text-xs cursor-pointer transition whitespace-nowrap"
                >
                  {allGroupsExpanded ? '全部收起' : '全部展开'}
                </button>
              )}

              <div className="inline-flex rounded-md p-0.5 border border-[#E5E5DF] text-xs bg-[#F2F2EE]">
                <button
                  onClick={() => onViewModeChange('list')}
                  className={`px-2.5 py-1 rounded flex items-center gap-1 cursor-pointer ${
                    viewMode === 'list' ? 'bg-[#FFFFFF] text-[#141413] font-semibold shadow-2xs' : 'text-[#4B4B46] hover:text-[#141413]'
                  }`}
                >
                  <List className="w-3.5 h-3.5" /> 清单
                </button>
                <button
                  onClick={() => onViewModeChange('grid')}
                  className={`px-2.5 py-1 rounded flex items-center gap-1 cursor-pointer ${
                    viewMode === 'grid' ? 'bg-[#FFFFFF] text-[#141413] font-semibold shadow-2xs' : 'text-[#4B4B46] hover:text-[#141413]'
                  }`}
                >
                  <Grid2x2 className="w-3.5 h-3.5" /> 缩略图
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5 text-xs">
              {(
                [
                  ['all', '全部', counts.all],
                  ['low', '建议清理', counts.low],
                  ['medium', '待确认', counts.medium],
                  ['forbidden', '已保护', counts.forbidden],
                ] as const
              ).map(([key, label, cnt]) => (
                <button
                  key={key}
                  onClick={() => {
                    setFilter(key);
                    setVisibleCount(PAGE_STEP);
                  }}
                  className={`px-2.5 py-1 rounded-full font-medium border transition cursor-pointer tabular-nums ${
                    filter === key
                      ? 'bg-[#1A1A18] text-white border-[#1A1A18]'
                      : 'bg-[#FFFFFF] text-[#4B4B46] border-[#E5E5DF] hover:bg-[#F7F7F5]'
                  }`}
                >
                  {label} <span className="opacity-75">{cnt}</span>
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2 text-xs">
              {lowRiskFiltered.length > 0 && (
                <button
                  onClick={toggleSelectAllLow}
                  className="px-2.5 py-1 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 font-medium cursor-pointer whitespace-nowrap"
                >
                  {allLowSelected
                    ? '取消全选'
                    : `全选可清理 (${lowRiskFiltered.length})`}
                </button>
              )}
              {stale14Filtered.length > 0 && (
                <button
                  onClick={() => toggleSelectStale(stale14Filtered, allStale14Selected)}
                  className={`px-2.5 py-1 rounded-lg border font-medium cursor-pointer whitespace-nowrap transition ${
                    allStale14Selected
                      ? 'border-amber-700 bg-amber-600 text-white hover:bg-amber-700'
                      : 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                  }`}
                >
                  {allStale14Selected
                    ? `已选 14–30天未动 (${stale14Filtered.length}) ×`
                    : `选 14–30天未动 (${stale14Filtered.length})`}
                </button>
              )}
              {stale30Filtered.length > 0 && (
                <button
                  onClick={() => toggleSelectStale(stale30Filtered, allStale30Selected)}
                  className={`px-2.5 py-1 rounded-lg border font-medium cursor-pointer whitespace-nowrap transition ${
                    allStale30Selected
                      ? 'border-amber-700 bg-amber-600 text-white hover:bg-amber-700'
                      : 'border-amber-300 bg-amber-100/70 text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  {allStale30Selected
                    ? `已选 >30天未动 (${stale30Filtered.length}) ×`
                    : `选 >30天未动 (${stale30Filtered.length})`}
                </button>
              )}
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜名称或来源…"
                  className="pl-8 pr-2.5 py-1 rounded-lg border border-slate-200 bg-white text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 w-40"
                />
              </div>
              <select
                value={sortBy}
                onChange={(e) =>
                  setSortBy(
                    e.target.value as
                      | 'recommended'
                      | 'importance_asc'
                      | 'importance_desc'
                      | 'size'
                      | 'mtime',
                  )
                }
                className="px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-700 focus:outline-none focus:border-blue-500"
              >
                <option value="recommended">默认：建议清理优先</option>
                <option value="mtime">按时间：最近修改</option>
                <option value="size">按体积：从大到小</option>
                <option value="importance_asc">重要度：最不重要优先</option>
                <option value="importance_desc">重要度：最重要优先</option>
              </select>
            </div>
          </div>
        </div>

        {/* 内容滚动区 */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {filtered.length === 0 ? (
            <div className="p-10 text-center text-xs text-[#76766F] bg-[#FFFFFF] rounded-xl border border-dashed border-[#D1D1C8]">
              当前筛选条件下没有匹配项。
            </div>
          ) : groupByType ? (
            <div className="space-y-3">
              {groupedList.map((group) => {
                const isOpen = expandedGroups.has(group.key);
                const limit = groupVisibleLimit[group.key] ?? GROUP_STEP;
                const shown = group.items.slice(0, limit);
                const allGroupChecked =
                  group.quarantinableItems.length > 0 &&
                  group.quarantinableItems.every((i) => checkedIds.has(i.id));
                const checkedInGroup = group.quarantinableItems.filter((i) =>
                  checkedIds.has(i.id),
                ).length;

                return (
                  <div
                    key={group.key}
                    className="bg-[#FFFFFF] rounded-xl border border-[#E5E5DF] overflow-hidden"
                  >
                    <div
                      onClick={() => toggleGroupExpand(group.key)}
                      className="px-4 py-3 flex items-center justify-between gap-3 cursor-pointer hover:bg-[#FAF9F6] transition select-none"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {isOpen ? (
                          <ChevronDown className="w-4 h-4 text-[#76766F] shrink-0" />
                        ) : (
                          <ChevronRight className="w-4 h-4 text-[#76766F] shrink-0" />
                        )}
                        <span className="text-[13.5px] font-semibold text-[#141413] truncate">
                          {group.key}
                        </span>
                        <span className="text-xs text-[#76766F] tabular-nums shrink-0">
                          {group.items.length} 项
                          {sortBy === 'mtime' && group.maxMtimeMs > 0
                            ? ` · 最新 ${formatDate(group.maxMtimeMs).slice(0, 10)}`
                            : ''}
                          {checkedInGroup > 0 ? ` · 已选 ${checkedInGroup}` : ''}
                        </span>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-[12.5px] font-medium text-[#4B4B46] tabular-nums">
                          {formatBytes(group.totalBytes)}
                        </span>
                        {group.hasQuarantinable ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleGroupCheck(group);
                            }}
                            className="px-2.5 py-1 rounded-md border border-[#E5E5DF] bg-[#FFFFFF] hover:bg-[#F2F2EE] text-[11.5px] font-medium text-[#141413] cursor-pointer"
                          >
                            {allGroupChecked ? '取消本组' : '全选本组'}
                          </button>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full bg-[#F2F2EE] text-[#76766F] text-[11px] font-medium">
                            客户端内管理
                          </span>
                        )}
                      </div>
                    </div>

                    {isOpen && (
                      <div className="border-t border-[#E5E5DF]">
                        {viewMode === 'grid' ? (
                          <div className="p-3 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 bg-[#FAF9F6]/60">
                            {shown.map((item) => {
                              const idx = indexMap.get(item.id) ?? 0;
                              const isSelected = selectedItem?.id === item.id;
                              const isChecked = checkedIds.has(item.id);
                              const canCheck = isQuarantinable(item);
                              return (
                                <div
                                  key={item.id}
                                  data-item-id={item.id}
                                  onClick={() => setSelectedId(item.id)}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    setSelectedId(item.id);
                                    setCtxMenu({ x: e.clientX, y: e.clientY, item });
                                  }}
                                  className={`bg-[#FFFFFF] rounded-xl p-2.5 border transition cursor-pointer space-y-2.5 ${
                                    isSelected
                                      ? 'border-[#1A1A18] ring-1 ring-[#1A1A18]/15'
                                      : isChecked
                                        ? 'border-[#0F6B4B] bg-[#EBF5F0]/25'
                                        : 'border-[#E5E5DF] hover:border-[#D1D1C8]'
                                  }`}
                                >
                                  <div className="relative">
                                    <ThumbnailCardVisual key={item.id} item={item} />
                                    {canCheck && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setSelectedId(item.id);
                                          handleToggleCheck(item, idx, e);
                                        }}
                                        title="点击勾选/取消勾选（支持 Shift 连选）"
                                        className="absolute top-1 left-1 p-1.5 rounded-md bg-white/90 hover:bg-white border border-[#E5E5DF] cursor-pointer flex items-center justify-center"
                                      >
                                        <input
                                          type="checkbox"
                                          checked={isChecked}
                                          readOnly
                                          className="w-4 h-4 accent-[#1A1A18] pointer-events-none"
                                        />
                                      </button>
                                    )}
                                  </div>
                                  <div className="flex items-center justify-between gap-2 px-0.5 text-[13px]">
                                    <span className="font-semibold text-[#141413] truncate" title={item.name}>
                                      {item.name}
                                    </span>
                                    <span className="tabular-nums text-[12px] text-[#76766F] shrink-0">
                                      {formatBytes(item.sizeBytes)}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <table className="w-full text-[13px] text-left border-collapse">
                            <tbody className="divide-y divide-[#E5E5DF]/70">
                              {shown.map((item) => {
                                const idx = indexMap.get(item.id) ?? 0;
                                const isSelected = selectedItem?.id === item.id;
                                const isChecked = checkedIds.has(item.id);
                                const meta = RISK_META[item.riskLevel];
                                const canCheck = isQuarantinable(item);
                                return (
                                  <tr
                                    key={item.id}
                                    data-item-id={item.id}
                                    onClick={(e) => {
                                      setSelectedId(item.id);
                                      if (canCheck) handleToggleCheck(item, idx, e);
                                    }}
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      setSelectedId(item.id);
                                      setCtxMenu({ x: e.clientX, y: e.clientY, item });
                                    }}
                                    className={`cursor-pointer transition ${
                                      isChecked
                                        ? 'bg-[#EBF5F0]/55'
                                        : isSelected
                                          ? 'bg-[#F2F2EE]'
                                          : 'hover:bg-[#FAF9F6]'
                                    }`}
                                  >
                                    <td className="p-3 w-10 text-center">
                                      {canCheck ? (
                                        <input
                                          type="checkbox"
                                          checked={isChecked}
                                          onChange={() => {}}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setSelectedId(item.id);
                                            handleToggleCheck(item, idx, e);
                                          }}
                                          className="w-4 h-4 accent-[#1A1A18] cursor-pointer"
                                        />
                                      ) : item.riskLevel === 'forbidden' ? (
                                        <Lock className="w-4 h-4 text-[#9F2222]/70 mx-auto" />
                                      ) : (
                                        <span className="text-[#C9C9C0]">—</span>
                                      )}
                                    </td>
                                    <td className="p-3 max-w-[380px]">
                                      <div className="font-semibold text-[#141413] truncate">{item.name}</div>
                                      <div className="text-xs text-[#76766F] truncate mt-0.5">
                                        {item.origin}
                                      </div>
                                    </td>
                                    <td className="p-3">
                                      <div className="flex items-center justify-end gap-2">
                                        {sortBy === 'mtime' && item.mtimeMs > 0 && (
                                          <span className="font-mono text-[11px] text-[#0D6E4E] bg-[#ECF6F2] px-1.5 py-0.5 rounded whitespace-nowrap">
                                            {formatDate(item.mtimeMs).slice(0, 10)}
                                          </span>
                                        )}
                                        <span
                                          className={`px-2 py-0.5 rounded font-medium whitespace-nowrap text-xs ${meta.badgeClass}`}
                                        >
                                          {meta.shortLabel}
                                        </span>
                                      </div>
                                    </td>
                                    <td className="p-3 tabular-nums text-[#4B4B46] whitespace-nowrap text-right pr-4">
                                      {formatBytes(item.sizeBytes)}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        )}

                        {group.items.length > limit && (
                          <div className="py-2.5 text-center border-t border-[#E5E5DF] bg-[#FAF9F6]">
                            <button
                              type="button"
                              onClick={() =>
                                setGroupVisibleLimit((prev) => ({
                                  ...prev,
                                  [group.key]: limit + GROUP_STEP,
                                }))
                              }
                              className="text-xs font-medium text-[#2A4C7D] hover:underline cursor-pointer"
                            >
                              展开更多（当前显示 {limit} / 共 {group.items.length} 项）
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : viewMode === 'grid' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
              {visibleItems.map((item, idx) => {
                const isSelected = selectedItem?.id === item.id;
                const isChecked = checkedIds.has(item.id);
                const canCheck = isQuarantinable(item);
                return (
                  <div
                    key={item.id}
                    data-item-id={item.id}
                    onClick={() => setSelectedId(item.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedId(item.id);
                      setCtxMenu({ x: e.clientX, y: e.clientY, item });
                    }}
                    className={`bg-[#FFFFFF] rounded-xl p-2.5 border transition cursor-pointer space-y-2.5 ${
                      isSelected
                        ? 'border-[#1A1A18] ring-1 ring-[#1A1A18]/15'
                        : isChecked
                          ? 'border-[#0F6B4B] bg-[#EBF5F0]/25'
                          : 'border-[#E5E5DF] hover:border-[#D1D1C8]'
                    }`}
                  >
                    <div className="relative">
                      <ThumbnailCardVisual key={item.id} item={item} />
                      {canCheck && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedId(item.id);
                            handleToggleCheck(item, idx, e);
                          }}
                          title="点击勾选/取消勾选（支持 Shift 连选）"
                          className="absolute top-1 left-1 p-1.5 rounded-md bg-white/90 hover:bg-white border border-[#E5E5DF] cursor-pointer flex items-center justify-center"
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            readOnly
                            className="w-4 h-4 accent-[#1A1A18] pointer-events-none"
                          />
                        </button>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 px-0.5 text-[13px]">
                      <span className="font-semibold text-[#141413] truncate" title={item.name}>
                        {item.name}
                      </span>
                      <span className="tabular-nums text-[12px] text-[#76766F] shrink-0">
                        {formatBytes(item.sizeBytes)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <table className="w-full text-[13px] text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="p-3 w-10 text-center">
                      {lowRiskFiltered.length > 0 ? (
                        <input
                          type="checkbox"
                          checked={allLowSelected}
                          onChange={toggleSelectAllLow}
                          title="全选当前筛选下可清理项"
                          className="w-4 h-4 accent-emerald-600 cursor-pointer"
                        />
                      ) : null}
                    </th>
                    <th className="p-3 font-medium">名称与来源</th>
                    <th className="p-3 font-medium">风险</th>
                    <th className="p-3 font-medium">大小</th>
                    <th className="p-3 font-medium hidden md:table-cell">类型</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleItems.map((item, idx) => {
                    const isSelected = selectedItem?.id === item.id;
                    const isChecked = checkedIds.has(item.id);
                    const meta = RISK_META[item.riskLevel];
                    const canCheck = isQuarantinable(item);
                    return (
                      <tr
                        key={item.id}
                        data-item-id={item.id}
                        onClick={(e) => {
                          setSelectedId(item.id);
                          if (canCheck) handleToggleCheck(item, idx, e);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setSelectedId(item.id);
                          setCtxMenu({ x: e.clientX, y: e.clientY, item });
                        }}
                        className={`cursor-pointer transition ${
                          isChecked
                            ? 'bg-emerald-50/60'
                            : isSelected
                              ? 'bg-blue-50/70'
                              : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="p-3 text-center">
                          {canCheck ? (
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => {}}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedId(item.id);
                                handleToggleCheck(item, idx, e);
                              }}
                              className="w-4 h-4 accent-emerald-600 cursor-pointer"
                            />
                          ) : item.riskLevel === 'forbidden' ? (
                            <Lock className="w-4 h-4 text-rose-400 mx-auto" />
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                        <td className="p-3 max-w-[360px]">
                          <div className="font-semibold text-slate-900 truncate">{item.name}</div>
                          <div className="text-xs text-slate-600 truncate mt-0.5">
                            {item.origin}
                          </div>
                        </td>
                        <td className="p-3">
                          <span
                            className={`px-2 py-0.5 rounded font-medium whitespace-nowrap text-xs ${meta.badgeClass}`}
                          >
                            {meta.shortLabel}
                          </span>
                        </td>
                        <td className="p-3 font-mono text-slate-700 whitespace-nowrap">
                          {formatBytes(item.sizeBytes)}
                        </td>
                        <td className="p-2.5 text-slate-500 hidden md:table-cell whitespace-nowrap">
                          {item.cardBadge ?? item.category ?? '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!groupByType && filtered.length > visibleCount && (
            <div className="pt-1 flex justify-center">
              <button
                onClick={() => setVisibleCount((c) => c + PAGE_STEP)}
                className="px-4 py-1.5 rounded-lg bg-white border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                加载更多（当前显示 {visibleCount} / 共 {filtered.length} 项）
              </button>
            </div>
          )}
        </div>

        {/* 底部批量隔离栏 */}
        {checkedItems.length > 0 && (
          <div className="px-4 py-2.5 bg-white border-t border-slate-200 flex items-center justify-between gap-3 text-xs">
            <span className="text-slate-600">
              已勾选 <strong className="text-slate-900">{checkedItems.length}</strong> 项（
              <strong className="font-mono text-emerald-700">{formatBytes(checkedBytes)}</strong>）
              <span className="text-slate-400 ml-2 hidden sm:inline">提示：按住 Shift 可连选</span>
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setCheckedIds(new Set())}
                className="px-2.5 py-1.5 rounded-lg border border-[#E5E5DF] text-[#4B4B46] hover:bg-[#F7F7F5] cursor-pointer"
              >
                取消选择
              </button>
              <button
                onClick={() => setConfirmItems(checkedItems)}
                disabled={isBusyMoving}
                className={`px-3.5 py-1.5 rounded-lg text-white font-medium flex items-center gap-1.5 cursor-pointer transition whitespace-nowrap shrink-0 disabled:opacity-50 disabled:cursor-not-allowed ${
                  checkedHasMediumRisk
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-emerald-600 hover:bg-emerald-700'
                }`}
              >
                <Archive className="w-3.5 h-3.5" />
                {isBusyMoving
                  ? '清理中…'
                  : checkedHasMediumRisk
                    ? '批量移入隔离区（含中风险）'
                    : '批量移入隔离区'}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 右侧常驻详情预览抽屉 */}
      <aside className="lg:col-span-4 bg-white min-h-0 flex flex-col">
        <PreviewDrawer
          item={selectedItem}
          selectedItems={checkedItems}
          onClearSelection={() => setCheckedIds(new Set())}
          aiConfigured={aiConfigured}
          localAi={localAi}
          movingQuarantine={isBusyMoving}
          onOpenSettings={onOpenSettings}
          onReveal={onReveal}
          onRequestQuarantine={(list) => {
            if (!isBusyMoving) setConfirmItems(list);
          }}
        />
      </aside>

      {/* 隔离确认弹窗 */}
      {confirmItems && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => !moving && setConfirmItems(null)}
        >
          <div
            className="max-w-md w-full bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2">
              {confirmItems.some((i) => i.riskLevel === 'medium') ? (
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
            {confirmItems.some((i) => i.riskLevel === 'medium') && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 leading-relaxed">
                <strong>注意：</strong>本次包含「需确认」文件或历史对话。移入隔离区后仍可随时一键原位还原；若是历史对话，客户端左侧可能会残留打不开的空条目，建议优先在官方客户端内删除。
              </div>
            )}
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 text-slate-700">
              <div>
                <strong>数量与体积：</strong>
                {confirmItems.length} 项（共{' '}
                {formatBytes(confirmItems.reduce((s, i) => s + i.sizeBytes, 0))}）
              </div>
              <div>
                <strong>目标路径：</strong>
                <code className="font-mono break-all">{quarantineDir}</code>
              </div>
              <div>
                <strong>安全保障：</strong>先复制到安全隔离区并完成 SHA-256 双向校验，再移除源文件；随时可在「隔离区」一键原位还原。
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmItems(null)}
                disabled={moving}
                className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
              >
                取消
              </button>
              <button
                onClick={handleConfirmMove}
                disabled={moving}
                className={`px-3.5 py-1.5 rounded-lg text-white font-semibold cursor-pointer disabled:opacity-50 transition ${
                  confirmItems.some((i) => i.riskLevel !== 'low')
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-emerald-600 hover:bg-emerald-700'
                }`}
              >
                {moving
                  ? '校验并隔离中…'
                  : confirmItems.some((i) => i.riskLevel !== 'low')
                    ? '确认移入隔离区（含中风险）'
                    : '确认移入隔离区'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ContextMenu
        menu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        onReveal={onReveal}
        onCopyPath={onCopyPath}
        onQuarantine={(item) => setConfirmItems([item])}
      />
    </div>
  );
};
