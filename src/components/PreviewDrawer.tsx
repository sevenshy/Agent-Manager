import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Lock,
  Maximize2,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  DeleteVerdict,
  LocalAiDetection,
  PreviewPayload,
  PurposeRequest,
  PurposeSummary,
  ScanItem,
} from '../shared/types';
import { formatBytes, formatDate } from '../utils/format';
import { VisualTypeCard } from './VisualTypeCard';

const SENSITIVE_NAME_RE = /^\.credentials\.yaml$|^agent-bridge\.json$|\.key$|\.pem$|secret|token/i;

function isCredentialLocked(item: ScanItem): boolean {
  const badge = item.cardBadge ?? '';
  if (badge.includes('密钥') || badge.includes('凭据')) return true;
  const base = item.path.split(/[\\/]/).pop() ?? '';
  return SENSITIVE_NAME_RE.test(base);
}

interface PreviewDrawerProps {
  item: ScanItem | null;
  selectedItems?: ScanItem[];
  onClearSelection?: () => void;
  movingQuarantine?: boolean;
  aiConfigured?: boolean;
  localAi?: LocalAiDetection | null;
  onOpenSettings?: () => void;
  onReveal: (filePath: string) => void;
  onRequestQuarantine: (items: ScanItem[]) => void;
}

const VERDICT_META: Record<DeleteVerdict, { label: string; boxClass: string; badgeClass: string }> = {
  safe: {
    label: '结论：建议清理',
    boxClass: 'bg-[#ECF6F2] border-[#C5E2D7] text-[#0D4231]',
    badgeClass: 'bg-[#0D6E4E] text-white',
  },
  caution: {
    label: '结论：谨慎确认后再清',
    boxClass: 'bg-[#FBF3E4] border-[#EAD4AC] text-[#5C3707]',
    badgeClass: 'bg-[#8A530B] text-white',
  },
  keep: {
    label: '结论：不建议清理，请保留',
    boxClass: 'bg-[#F5F5F2] border-[#D4D4CC] text-[#171715]',
    badgeClass: 'bg-[#4A4A44] text-white',
  },
};

function toPurposeRequest(item: ScanItem): PurposeRequest {
  return {
    id: item.id,
    agent: item.agent,
    kind: item.kind,
    name: item.name,
    origin: item.origin,
    path: item.path,
    sizeBytes: item.sizeBytes,
    mtimeMs: item.mtimeMs,
    riskLevel: item.riskLevel,
    category: item.category,
    cardBadge: item.cardBadge,
    whatIsIt: item.whatIsIt,
    consequence: item.consequence,
  };
}

export const PreviewDrawer: React.FC<PreviewDrawerProps> = ({
  item,
  selectedItems = [],
  onClearSelection,
  movingQuarantine = false,
  aiConfigured = false,
  localAi = null,
  onOpenSettings,
  onReveal,
  onRequestQuarantine,
}) => {
  const [preview, setPreview] = useState<PreviewPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [purpose, setPurpose] = useState<PurposeSummary | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [shareCopied, setShareCopied] = useState(false);
  const [deepseekOpened, setDeepseekOpened] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [aiConfirmOpen, setAiConfirmOpen] = useState(false);
  const [aiConfirmForce, setAiConfirmForce] = useState(false);
  const currentItemIdRef = useRef<string | null>(item?.id ?? null);
  currentItemIdRef.current = item?.id ?? null;

  const canRunDirectAi = Boolean(aiConfigured || localAi?.available);

  useEffect(() => {
    setLightboxOpen(false);
    setPurpose(null);
    setAiError(null);
    setAiLoading(false);
    setShareCopied(false);
    setDeepseekOpened(false);

    if (!item || !window.agentManager) {
      setPreview(null);
      return;
    }

    let cancelled = false;
    window.agentManager
      .analyzePurposeLocal(toPurposeRequest(item))
      .then((res) => {
        if (!cancelled) setPurpose(res);
      })
      .catch(() => {
        // 回退静态说明
      });

    if (isCredentialLocked(item)) {
      setPreview(null);
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }

    setLoading(true);
    window.agentManager
      .getPreview(item.path, 'full')
      .then((res) => {
        if (cancelled) return;
        if (res.kind === 'image' && res.dataUrl && res.dataUrl.length > 32) {
          setPreview(res);
        } else if (res.kind === 'dir') {
          setPreview(res);
        } else {
          setPreview(null);
        }
      })
      .catch(() => {
        if (!cancelled) setPreview(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [item?.id, item?.path, item?.riskLevel, item?.previewableImage]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen]);

  const handleAskDeepSeekWeb = async () => {
    if (!item || !window.agentManager) return;
    setShareBusy(true);
    setAiError(null);
    try {
      const res = await window.agentManager.buildSharePrompt(toPurposeRequest(item));
      if (!res.ok || !res.prompt) {
        setAiError(res.error ?? '无法生成脱敏摘要');
        return;
      }
      await navigator.clipboard.writeText(res.prompt);
      await window.agentManager.openExternalUrl('https://chat.deepseek.com/');
      setDeepseekOpened(true);
      setTimeout(() => setDeepseekOpened(false), 3500);
    } catch {
      setAiError('复制或打开浏览器失败，请检查剪贴板权限');
    } finally {
      setShareBusy(false);
    }
  };

  const handleCopySharePrompt = async () => {
    if (!item || !window.agentManager) return;
    setShareBusy(true);
    setAiError(null);
    try {
      const res = await window.agentManager.buildSharePrompt(toPurposeRequest(item));
      if (!res.ok || !res.prompt) {
        setAiError(res.error ?? '无法生成脱敏摘要');
        return;
      }
      await navigator.clipboard.writeText(res.prompt);
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 2500);
    } catch {
      setAiError('复制失败，请检查剪贴板权限');
    } finally {
      setShareBusy(false);
    }
  };

  const handleAiSummarize = async (forceRefresh = false) => {
    if (!item || !window.agentManager || !canRunDirectAi) return;
    setAiConfirmOpen(false);
    const targetId = item.id;
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await window.agentManager.summarizePurposeAi(toPurposeRequest(item), forceRefresh);
      if (currentItemIdRef.current !== targetId) return;
      if (res.ok && res.summary) {
        setPurpose(res.summary);
      } else {
        setAiError(res.error ?? 'AI 总结失败，请稍后重试');
        if (res.needsConfig && onOpenSettings) onOpenSettings();
      }
    } catch (err) {
      if (currentItemIdRef.current !== targetId) return;
      setAiError(err instanceof Error ? err.message : 'AI 总结请求异常');
    } finally {
      if (currentItemIdRef.current === targetId) setAiLoading(false);
    }
  };

  if (selectedItems.length >= 2) {
    const lowItems = selectedItems.filter((i) => i.riskLevel === 'low');
    const warnItems = selectedItems.filter((i) => i.riskLevel !== 'low');
    const totalBytes = selectedItems.reduce((sum, i) => sum + i.sizeBytes, 0);
    const lowBytes = lowItems.reduce((sum, i) => sum + i.sizeBytes, 0);
    const warnBytes = warnItems.reduce((sum, i) => sum + i.sizeBytes, 0);
    const hasWarn = warnItems.length > 0;

    return (
      <div className="h-full flex flex-col justify-between p-5 gap-4 overflow-y-auto overscroll-contain">
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="text-lg font-semibold text-slate-900 tabular-nums">
                已选中 {selectedItems.length.toLocaleString()} 项
              </h3>
              <p className="text-[12.5px] text-slate-500 mt-1 tabular-nums">
                总大小 {formatBytes(totalBytes)} · 全部移入 SHA-256 安全隔离区，可随时原位还原
              </p>
            </div>
            {onClearSelection && (
              <button
                type="button"
                onClick={onClearSelection}
                className="px-2.5 py-1 rounded-md border border-slate-200 text-xs text-slate-600 hover:bg-slate-50 cursor-pointer shrink-0"
              >
                取消多选
              </button>
            )}
          </div>

          <div
            className={`p-4 rounded-xl border text-[13px] leading-relaxed space-y-1 ${
              hasWarn
                ? 'bg-amber-50/90 border-amber-200 text-amber-950'
                : 'bg-emerald-50/90 border-emerald-200 text-emerald-950'
            }`}
          >
            <div className="font-semibold flex items-center gap-1.5">
              {hasWarn ? (
                <>
                  <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
                  选区混有 {warnItems.length.toLocaleString()} 项待确认（中风险）文件
                </>
              ) : (
                <>
                  <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                  全部属于建议清理（低风险）
                </>
              )}
            </div>
            <p className="opacity-90 text-[12.5px]">
              {hasWarn
                ? '请确认这些工作区中间产物或旧文件不再需要后再移入隔离区。'
                : '均为系统缓存或残留临时产物，可放心批量移入安全隔离区。'}
            </p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 text-[13px] tabular-nums">
            <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-slate-700">
                <span className="w-2 h-2 rounded-full bg-emerald-600 shrink-0" />
                建议清理（低风险）
              </span>
              <span className="font-semibold text-slate-900">
                {lowItems.length.toLocaleString()} 项 · {formatBytes(lowBytes)}
              </span>
            </div>
            {hasWarn && (
              <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-slate-700">
                  <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" />
                  待确认（中风险）
                </span>
                <span className="font-semibold text-amber-800">
                  {warnItems.length.toLocaleString()} 项 · {formatBytes(warnBytes)}
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="pt-3 border-t border-slate-200">
          <button
            type="button"
            disabled={movingQuarantine}
            onClick={() => onRequestQuarantine(selectedItems)}
            className={`w-full py-2.5 px-3 rounded-lg text-white text-[13px] font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer shadow-xs tabular-nums disabled:opacity-50 disabled:cursor-not-allowed ${
              hasWarn
                ? 'bg-amber-600 hover:bg-amber-700'
                : 'bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            <Archive className="w-4 h-4" />
            {movingQuarantine
              ? '正在移入隔离区…'
              : hasWarn
                ? `移入隔离区（${selectedItems.length} 项 · ${formatBytes(totalBytes)} · 含中风险）`
                : `安心批量移入隔离区（${selectedItems.length} 项 · ${formatBytes(totalBytes)}）`}
          </button>
        </div>
      </div>
    );
  }

  if (!item) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-6 text-center text-[13px] text-slate-400">
        点击左侧任意文件或对话查看详情
      </div>
    );
  }

  const verdict = purpose?.verdict ?? (item.riskLevel === 'low' ? 'safe' : item.riskLevel === 'forbidden' ? 'keep' : 'caution');
  const vMeta = VERDICT_META[verdict];
  const shortDate = formatDate(item.mtimeMs).slice(0, 10);

  return (
    <div className="h-full flex flex-col justify-between p-5 gap-4 overflow-y-auto overscroll-contain">
      <div className="space-y-4">
        {/* 预览区 */}
        <div className="relative h-52 rounded-xl border border-slate-200 bg-slate-50 overflow-hidden flex items-center justify-center">
          {loading ? (
            <span className="text-[13px] text-slate-400">正在加载预览…</span>
          ) : preview?.kind === 'image' && preview.dataUrl ? (
            <>
              <img
                src={preview.dataUrl}
                alt={item.name}
                onClick={() => setLightboxOpen(true)}
                onError={() => setPreview(null)}
                className="w-full h-full object-contain cursor-zoom-in"
              />
              <button
                type="button"
                aria-label="放大查看图片"
                onClick={() => setLightboxOpen(true)}
                className="absolute bottom-2 right-2 px-2.5 py-1 rounded-md bg-white/95 border border-slate-200 text-xs text-slate-700 shadow-xs hover:bg-white flex items-center gap-1 cursor-pointer"
              >
                <Maximize2 className="w-3.5 h-3.5" /> 放大
              </button>
            </>
          ) : (
            <VisualTypeCard item={item} size="lg" />
          )}
        </div>

        {/* 1 行标题 + 1 行元信息 */}
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-slate-900 leading-snug break-words">
            {item.name}
          </h3>
          <div className="text-[13px] text-slate-500 font-mono">
            {formatBytes(item.sizeBytes)} · {shortDate}
            {item.cardBadge ? ` · ${item.cardBadge}` : ''}
          </div>
        </div>

        {/* 单一核心结论卡（去掉重复的多重说明） */}
        <div className={`p-4 rounded-xl border space-y-2 text-[13px] leading-relaxed ${vMeta.boxClass}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`px-2 py-0.5 rounded-md text-xs font-semibold ${vMeta.badgeClass}`}>
              {item.riskLevel === 'forbidden' ? '核心作用' : vMeta.label}
            </span>
            {purpose?.source === 'ai' && (
              <span className="text-xs text-violet-700 inline-flex items-center gap-1 font-medium">
                <Sparkles className="w-3 h-3" /> {purpose.modelLabel ?? 'AI 总结'}
              </span>
            )}
          </div>
          {item.riskLevel === 'forbidden' ? (
            <>
              <p className="font-medium text-slate-900 break-words">{item.whatIsIt}</p>
              <p className="text-slate-600 break-words">{item.consequence}</p>
            </>
          ) : purpose ? (
            <>
              <div className="font-semibold break-words">{purpose.headline}</div>
              {purpose.detail && (
                <p className="text-[12.5px] leading-relaxed break-words pt-1 border-t border-current/10">
                  <strong>为什么（大白话）：</strong>
                  {purpose.detail}
                </p>
              )}
              <p className="text-[12.5px] leading-relaxed break-words">
                <strong>删除影响：</strong>
                {purpose.deleteAdvice}
              </p>
            </>
          ) : (
            <div className="opacity-75">正在分析用途…</div>
          )}
        </div>

        {/* 文件夹/对话内部明细与截图预览 */}
        {preview?.kind === 'dir' && (
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-800">内部明细</span>
              <span className="font-mono text-slate-500">
                {preview.dirSummary
                  ? `${preview.dirSummary.subDirs} 子目录 · ${preview.dirSummary.subFiles} 文件`
                  : `${preview.dirEntries?.length ?? 0} 项`}
              </span>
            </div>
            {preview.dirImages && preview.dirImages.length > 0 && (
              <div className="p-2.5 border-b border-slate-100 grid grid-cols-3 gap-2">
                {preview.dirImages.map((img) => (
                  <div
                    key={img.path}
                    className="h-16 rounded-lg overflow-hidden border border-slate-200 bg-slate-100"
                    title={img.name}
                  >
                    <img src={img.dataUrl} alt={img.name} className="w-full h-full object-cover" />
                  </div>
                ))}
              </div>
            )}
            <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 text-xs">
              {(preview.dirEntries ?? []).length === 0 ? (
                <div className="px-3.5 py-3 text-slate-400">此目录为空</div>
              ) : (
                (preview.dirEntries ?? []).map((entry) => (
                  <div
                    key={`${entry.isDir ? 'd' : 'f'}:${entry.name}`}
                    className="px-3.5 py-2 flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {entry.isDir ? (
                        <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      ) : (
                        <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      )}
                      <span className="truncate text-slate-800" title={entry.name}>
                        {entry.name}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500 shrink-0">
                      {entry.isDir ? '文件夹' : formatBytes(entry.sizeBytes)}
                    </span>
                  </div>
                ))
              )}
              {preview.dirSummary?.truncated && (
                <div className="px-3.5 py-1.5 text-center text-[11px] text-slate-400 bg-slate-50">
                  仅显示前 25 项，点下方「定位」可查看全部
                </div>
              )}
            </div>
          </div>
        )}

        {/* 辅助操作行 */}
        <div className="space-y-2">
          {!isCredentialLocked(item) && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={handleAskDeepSeekWeb}
                disabled={shareBusy}
                className="flex-1 min-w-[136px] px-3 py-2 rounded-lg bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-700 font-semibold text-[13px] inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60 transition"
                title="自动复制脱敏摘要并打开 DeepSeek 网页版，直接 Ctrl+V 粘贴免费提问"
              >
                {deepseekOpened ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span className="text-emerald-700">已复制并打开，去粘贴</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                    去 DeepSeek 免费问
                  </>
                )}
              </button>
              {canRunDirectAi ? (
                <button
                  onClick={() => {
                    setAiConfirmForce(purpose?.source === 'ai');
                    setAiConfirmOpen(true);
                  }}
                  disabled={aiLoading}
                  className="flex-1 min-w-[136px] px-3 py-2 rounded-lg bg-violet-50 hover:bg-violet-100 border border-violet-200 text-violet-700 font-semibold text-[13px] inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60 transition"
                  title="使用已配置的 AI 接口或本机 Ollama 总结此文件用途"
                >
                  {aiLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-violet-600" />
                  )}
                  {localAi?.available && !aiConfigured ? '本地 AI 总结' : 'AI 接口总结'}
                </button>
              ) : (
                <button
                  onClick={() => onOpenSettings?.()}
                  className="flex-1 min-w-[136px] px-3 py-2 rounded-lg bg-violet-50 hover:bg-violet-100 border border-violet-200 text-violet-700 font-semibold text-[13px] inline-flex items-center justify-center gap-1.5 cursor-pointer transition"
                  title="尚未配置或未启用 AI 接口，点击前往设置页填写"
                >
                  <Sparkles className="w-3.5 h-3.5 text-violet-600" /> 配置 AI 接口
                </button>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {!isCredentialLocked(item) && (
              <button
                onClick={handleCopySharePrompt}
                disabled={shareBusy}
                className="flex-1 px-3 py-2 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-medium text-[13px] inline-flex items-center justify-center gap-1 cursor-pointer disabled:opacity-60 transition"
                title="仅复制脱敏摘要到剪贴板"
              >
                {shareCopied ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                ) : (
                  <Copy className="w-3.5 h-3.5 text-slate-500" />
                )}
                {shareCopied ? '已复制摘要' : '复制摘要'}
              </button>
            )}
            <button
              onClick={() => onReveal(item.path)}
              className="flex-1 px-3 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-medium text-[13px] inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" /> 定位
            </button>
          </div>
        </div>

        {aiError && (
          <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs break-words">
            {aiError}
          </div>
        )}

        {/* 可折叠技术细节 */}
        <details className="group rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
          <summary className="cursor-pointer font-medium text-slate-500 flex items-center justify-between list-none select-none">
            <span>查看技术细节与原始路径</span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 transition group-open:rotate-180" />
          </summary>
          <div className="mt-2 pt-2 border-t border-slate-200 space-y-1.5 text-[11px] text-slate-600 font-mono break-all">
            <div>{item.technicalEvidence}</div>
            <div className="text-slate-500">{item.path}</div>
          </div>
        </details>
      </div>

      {/* 底栏唯一主操作 */}
      <div className="pt-3 border-t border-slate-200">
        {item.riskLevel === 'forbidden' ? (
          <div className="w-full py-2.5 px-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[13px] font-medium flex items-center justify-center gap-1.5">
            <Lock className="w-4 h-4" /> 系统锁定 · 永久禁止清理
          </div>
        ) : item.riskLevel === 'low' && item.deleteChannel === 'quarantine' ? (
          <button
            disabled={movingQuarantine}
            onClick={() => onRequestQuarantine([item])}
            className="w-full py-2.5 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[13px] font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Archive className="w-4 h-4" /> {movingQuarantine ? '正在移入隔离区…' : `移入隔离区（${formatBytes(item.sizeBytes)}）`}
          </button>
        ) : item.riskLevel === 'medium' && item.deleteChannel !== 'blocked' ? (
          <button
            disabled={movingQuarantine}
            onClick={() => onRequestQuarantine([item])}
            className="w-full py-2.5 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[13px] font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Archive className="w-4 h-4" /> {movingQuarantine ? '正在移入隔离区…' : `确认并移入隔离区（${formatBytes(item.sizeBytes)}）`}
          </button>
        ) : (
          <div className="w-full py-2 px-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center justify-center gap-1.5 text-center leading-snug">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            仅供查看，请右键定位后手动处理
          </div>
        )}
      </div>

      {/* AI 外发预览确认弹窗 */}
      {aiConfirmOpen && item && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setAiConfirmOpen(false)}
        >
          <div
            className="max-w-md w-full bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 space-y-3.5 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">确认发送脱敏摘要给 AI</h3>
              <button
                type="button"
                onClick={() => setAiConfirmOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-slate-600 leading-relaxed">
              目标服务：
              <strong className="text-slate-900 ml-1">
                {localAi?.available && !aiConfigured
                  ? '本机 Ollama（完全离线，不联网）'
                  : '你在设置中配置的自定义 AI 接口'}
              </strong>
            </p>
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1 text-slate-700 font-mono text-[11px] break-all">
              <div>名称：{item.name}</div>
              <div>大小：{formatBytes(item.sizeBytes)}</div>
              <div>来源：{item.origin}</div>
              <div>风险分级：{item.riskLevel}</div>
              <div className="text-slate-500 pt-1">
                若为文本文件，将额外附带开头最多 3 KB 脱敏片段（正则脱敏无法保证覆盖所有私人对话内容，请确认不含敏感信息）。
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setAiConfirmOpen(false)}
                className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleAiSummarize(aiConfirmForce)}
                className="px-4 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white font-semibold cursor-pointer"
              >
                确认并发送
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 大图灯箱 */}
      {lightboxOpen && preview?.kind === 'image' && preview.dataUrl && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-6 overscroll-contain"
          onClick={() => setLightboxOpen(false)}
        >
          <div
            className="max-w-5xl w-full max-h-[90vh] bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 text-[13px]">
              <span className="font-semibold text-slate-900 truncate">{item.name}</span>
              <button
                type="button"
                aria-label="关闭大图预览"
                onClick={() => setLightboxOpen(false)}
                className="px-2.5 py-1 rounded-md border border-slate-200 hover:bg-slate-50 flex items-center gap-1 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" /> 关闭 (ESC)
              </button>
            </div>
            <div className="flex-1 bg-slate-100 p-4 flex items-center justify-center overflow-auto">
              <img
                src={preview.dataUrl}
                alt={item.name}
                className="max-w-full max-h-[75vh] object-contain rounded-lg shadow-sm"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
