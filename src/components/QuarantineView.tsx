import React, { useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { QuarantineBatch, QuarantineReviewResult } from '../shared/types';
import { formatBytes, formatDate } from '../utils/format';

interface QuarantineViewProps {
  rootDir: string;
  batches: QuarantineBatch[];
  onRestore: (batchId: string, itemId: string, overwrite?: boolean) => Promise<void>;
  onPurge: (batchId: string, itemId?: string) => Promise<void>;
  onOpenDir: () => Promise<void>;
  onPickDir: () => Promise<void>;
  onNotify?: (msg: string) => void;
}

interface PendingConfirm {
  batchId: string;
  itemId?: string;
  label?: string;
  isHistoryOnly: boolean;
}

export const QuarantineView: React.FC<QuarantineViewProps> = ({
  rootDir,
  batches,
  onRestore,
  onPurge,
  onOpenDir,
  onPickDir,
  onNotify,
}) => {
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewResult, setReviewResult] = useState<QuarantineReviewResult | null>(null);

  const activeBatches = batches.filter((b) => b.activeCount > 0);
  const historyBatches = batches.filter((b) => b.activeCount === 0);
  const activeCount = activeBatches.reduce((s, b) => s + b.activeCount, 0);
  const activeBytes = activeBatches.reduce((s, b) => s + b.totalActiveBytes, 0);
  const historyRestoredCount = batches.reduce(
    (s, b) => s + b.items.filter((i) => i.status === 'restored').length,
    0,
  );
  const historyPurgedCount = batches.reduce(
    (s, b) => s + b.items.filter((i) => i.status === 'purged').length,
    0,
  );

  const setKeyBusy = (key: string, busy: boolean) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const handleRestore = async (batchId: string, itemId: string) => {
    const key = `${batchId}:${itemId}`;
    setKeyBusy(key, true);
    try {
      await onRestore(batchId, itemId, false);
    } finally {
      setKeyBusy(key, false);
    }
  };

  const handleAiReview = async () => {
    if (!window.agentManager || activeCount === 0) return;
    setReviewing(true);
    try {
      const res = await window.agentManager.reviewQuarantineWithAi();
      setReviewResult(res);
      onNotify?.(
        res.source === 'ai'
          ? `AI 复检完成：放心删除 ${res.summary.deleteCount} · 暂留 ${res.summary.keepCount} · 建议还原 ${res.summary.restoreCount}`
          : '已按本地规则完成复检兜底（可点击「去 DeepSeek 问」获取云端解读）',
      );
    } catch {
      onNotify?.('复检失败，请稍后重试');
    } finally {
      setReviewing(false);
    }
  };

  const handleAskDeepSeek = async () => {
    if (!window.agentManager || activeCount === 0) return;
    try {
      const prompt =
        reviewResult?.promptText ||
        batches
          .flatMap((b) =>
            b.items
              .filter((i) => i.status === 'quarantined')
              .map(
                (i, idx) =>
                  `${idx + 1}. [${i.agent}] ${i.name}（${i.category} · ${formatBytes(i.sizeBytes)}）— 隔离原因：${i.reason}`,
              ),
          )
          .join('\n');
      const fullPrompt = reviewResult?.promptText
        ? prompt
        : `请帮我复检以下已放入安全隔离区的文件清单（仅含脱敏元数据，不含任何文件内容），判断每一项是「放心删除 / 暂留观察 / 建议还原」，并用一句大白话说明理由：\n\n${prompt}`;
      await navigator.clipboard.writeText(fullPrompt);
      await window.agentManager.openExternalUrl('https://chat.deepseek.com/');
      onNotify?.('已复制脱敏隔离清单并打开 DeepSeek，直接粘贴即可');
    } catch {
      onNotify?.('复制或打开浏览器失败');
    }
  };

  const reviewByItemId = new Map((reviewResult?.items ?? []).map((x) => [x.itemId, x]));

  const confirmPurge = async () => {
    if (!pendingConfirm) return;
    const { batchId, itemId } = pendingConfirm;
    setPendingConfirm(null);
    const key = `${batchId}:${itemId ?? 'ALL'}`;
    setKeyBusy(key, true);
    try {
      await onPurge(batchId, itemId);
    } finally {
      setKeyBusy(key, false);
    }
  };

  return (
    <div className="p-8 space-y-5 max-w-[980px] mx-auto w-full">
      <div className="bg-[#FFFFFF] rounded-xl border border-[#E5E5DF] px-6 py-5 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-[18px] font-semibold tracking-tight text-[#141413] flex items-center gap-2">
            <Archive className="w-4 h-4 text-[#141413]" />
            隔离区
          </h2>
          <div className="text-[12.5px] text-[#76766F] tabular-nums">
            <span className="font-mono">{rootDir}</span> · 跨盘 SHA-256 校验 · 当前待保留 {activeCount} 项（{formatBytes(activeBytes)}）
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {activeCount > 0 && (
            <>
              <button
                type="button"
                disabled={reviewing}
                onClick={() => void handleAiReview()}
                className="px-3.5 py-1.5 rounded-lg bg-[#0D6E4E] hover:bg-[#0A5A3F] text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                {reviewing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                {reviewing ? '复检中…' : 'AI 复检清理建议'}
              </button>
              <button
                type="button"
                onClick={() => void handleAskDeepSeek()}
                className="px-3 py-1.5 rounded-lg border border-[#D1D1C8] bg-[#FFFFFF] hover:bg-[#F2F2EE] text-xs font-medium text-[#141413] cursor-pointer"
              >
                去 DeepSeek 问
              </button>
            </>
          )}
          <button
            onClick={onPickDir}
            className="px-3.5 py-1.5 rounded-lg bg-[#1A1A18] hover:bg-[#2E2E2A] text-white text-xs font-medium cursor-pointer"
          >
            更改目录
          </button>
          <button
            onClick={onOpenDir}
            className="px-3.5 py-1.5 rounded-lg border border-[#D1D1C8] bg-[#FFFFFF] hover:bg-[#F2F2EE] text-xs font-medium text-[#141413] flex items-center gap-1.5 cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5" /> 打开隔离目录
          </button>
        </div>
      </div>

      {/* AI 复检结论汇总卡片 */}
      {reviewResult && activeCount > 0 && (
        <div className="bg-white rounded-xl border border-[#C5E2D7] overflow-hidden text-xs">
          <div className="px-4 py-3 bg-[#ECF6F2] border-b border-[#C5E2D7] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <strong className="text-[#0B4A35]">AI 复检结论</strong>
              <span className="text-[#0D6E4E] text-[11px]">
                来源：{reviewResult.source === 'ai' ? `已配置模型（${reviewResult.modelLabel}）` : reviewResult.modelLabel}
              </span>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="px-2 py-0.5 rounded-full bg-white text-[#0D6E4E] border border-[#C5E2D7] font-semibold">
                放心删除 {reviewResult.summary.deleteCount}
              </span>
              <span className="px-2 py-0.5 rounded-full bg-[#FBF3E4] text-[#8A530B] border border-[#EAD4AC] font-semibold">
                暂留观察 {reviewResult.summary.keepCount}
              </span>
              <span className="px-2 py-0.5 rounded-full bg-[#FBECEC] text-[#9F2222] border border-[#E7BABA] font-semibold">
                建议还原 {reviewResult.summary.restoreCount}
              </span>
              <button
                type="button"
                onClick={() => setReviewResult(null)}
                className="ml-1 text-[#63635C] hover:text-[#141413] cursor-pointer"
              >
                收起
              </button>
            </div>
          </div>
          <div className="px-4 py-2 text-[11.5px] text-[#4A4A44]">
            仅基于脱敏元数据（文件名、类别、大小与隔离原因）复检，未读取任何文件内容；每项建议已直接标注在下方列表。
          </div>
        </div>
      )}

      {/* 主列表：仅展示当前「已隔离（待保留）」的批次与文件 */}
      {activeBatches.length === 0 ? (
        <div className="bg-white rounded-2xl border border-dashed border-[#D1D1C8] p-12 text-center space-y-2">
          <Archive className="w-9 h-9 mx-auto text-[#B8B8AE]" />
          <div className="text-sm font-medium text-[#141413]">当前没有待保留的隔离文件</div>
          <div className="text-xs text-[#76766F]">
            在总览或各软件工作台中把文件移入隔离区后，会按批次安全保存在此处并支持一键原位还原。
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {activeBatches.map((batch) => {
            const activeItems = batch.items.filter((r) => r.status === 'quarantined');
            return (
              <div
                key={batch.batchId}
                className="bg-white rounded-2xl border border-[#E5E5DF] overflow-hidden"
              >
                <div className="px-4 py-3 bg-[#FAF9F6] border-b border-[#E5E5DF] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono font-semibold text-[#141413]">{batch.batchId}</span>
                    <span className="text-[#76766F]">{formatDate(batch.createdAt)}</span>
                    <span className="px-2 py-0.5 rounded-full bg-[#ECF6F2] text-[#0D6E4E] border border-[#C5E2D7] font-medium tabular-nums">
                      待保留 {batch.activeCount} 项 · {formatBytes(batch.totalActiveBytes)}
                    </span>
                  </div>
                  <button
                    onClick={() =>
                      setPendingConfirm({
                        batchId: batch.batchId,
                        isHistoryOnly: false,
                      })
                    }
                    disabled={busyKeys.has(`${batch.batchId}:ALL`)}
                    className="px-2.5 py-1 rounded-lg border border-[#E7BABA] text-[#9F2222] hover:bg-[#FBECEC] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> 彻底清空此批次
                  </button>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#EFEFEA] text-[#76766F]">
                        <th className="p-3 font-medium">文件名</th>
                        <th className="p-3 font-medium">所属端</th>
                        <th className="p-3 font-medium">大小</th>
                        <th className="p-3 font-medium hidden md:table-cell">原路径</th>
                        <th className="p-3 font-medium text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EFEFEA]">
                      {activeItems.map((rec) => {
                        const isBusy =
                          busyKeys.has(`${batch.batchId}:${rec.itemId}`) ||
                          busyKeys.has(`${batch.batchId}:ALL`);
                        return (
                          <tr key={rec.itemId} className="hover:bg-[#FAF9F6]/60">
                            <td className="p-3">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-medium text-[#141413]">{rec.name}</span>
                                {(() => {
                                  const rev = reviewByItemId.get(rec.itemId);
                                  if (!rev) return null;
                                  const meta =
                                    rev.verdict === 'delete'
                                      ? { label: '放心删除', cls: 'bg-[#ECF6F2] text-[#0D6E4E] border-[#C5E2D7]' }
                                      : rev.verdict === 'restore'
                                        ? { label: '建议还原', cls: 'bg-[#FBECEC] text-[#9F2222] border-[#E7BABA]' }
                                        : { label: '暂留观察', cls: 'bg-[#FBF3E4] text-[#8A530B] border-[#EAD4AC]' };
                                  return (
                                    <span className={`px-1.5 py-0.5 rounded border text-[10.5px] font-semibold ${meta.cls}`}>
                                      {meta.label}
                                    </span>
                                  );
                                })()}
                              </div>
                              {reviewByItemId.get(rec.itemId) && (
                                <div className="text-[11px] text-[#4A4A44] mt-0.5 leading-snug">
                                  {reviewByItemId.get(rec.itemId)?.reason}
                                </div>
                              )}
                              <div className="text-[11px] text-[#0D6E4E] flex items-center gap-1 mt-0.5 font-mono">
                                <ShieldCheck className="w-3 h-3" /> SHA-256 {rec.sha256.slice(0, 12)}…
                              </div>
                            </td>
                            <td className="p-3 uppercase text-[#4A4A44]">{rec.agent}</td>
                            <td className="p-3 font-mono text-[#4A4A44] whitespace-nowrap">
                              {formatBytes(rec.sizeBytes)}
                            </td>
                            <td
                              className="p-3 font-mono text-[#76766F] truncate max-w-[280px] hidden md:table-cell"
                              title={rec.origPath}
                            >
                              {rec.origPath}
                            </td>
                            <td className="p-3 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  onClick={() => handleRestore(batch.batchId, rec.itemId)}
                                  disabled={isBusy}
                                  className="px-2.5 py-1 rounded-md bg-[#1A1A18] text-white hover:bg-[#2E2E2A] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                >
                                  <RotateCcw className="w-3 h-3" /> 还原
                                </button>
                                <button
                                  onClick={() =>
                                    setPendingConfirm({
                                      batchId: batch.batchId,
                                      itemId: rec.itemId,
                                      label: rec.name,
                                      isHistoryOnly: false,
                                    })
                                  }
                                  disabled={isBusy}
                                  className="px-2 py-1 rounded-md border border-[#E5E5DF] text-[#9F2222] hover:bg-[#FBECEC] inline-flex items-center cursor-pointer disabled:opacity-50"
                                  title="彻底删除"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 默认折叠的历史记录区（已还原 / 已清空的批次） */}
      {historyBatches.length > 0 && (
        <section className="bg-white rounded-xl border border-[#E5E5DF] overflow-hidden">
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className="w-full px-5 py-3.5 flex items-center justify-between gap-2 text-xs text-[#4A4A44] hover:bg-[#FAF9F6] cursor-pointer select-none"
          >
            <span className="flex items-center gap-2 font-medium">
              {historyOpen ? (
                <ChevronDown className="w-4 h-4 text-[#76766F]" />
              ) : (
                <ChevronRight className="w-4 h-4 text-[#76766F]" />
              )}
              <span>
                历史记录（共 {historyBatches.length} 个已完结批次
                {historyRestoredCount > 0 ? ` · 已还原 ${historyRestoredCount} 项` : ''}
                {historyPurgedCount > 0 ? ` · 已删除 ${historyPurgedCount} 项` : ''}）
              </span>
            </span>
            <span className="text-[#76766F]">{historyOpen ? '收起' : '展开查看'}</span>
          </button>

          {historyOpen && (
            <div className="border-t border-[#E5E5DF] divide-y divide-[#EFEFEA]">
              {historyBatches.map((batch) => (
                <div key={batch.batchId} className="p-4 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-[#141413]">{batch.batchId}</span>
                      <span className="text-[#76766F]">{formatDate(batch.createdAt)}</span>
                      <span className="px-2 py-0.5 rounded-full bg-[#F2F2EE] text-[#63635C] text-[11px]">
                        已从隔离区移除
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busyKeys.has(`${batch.batchId}:ALL`)}
                      onClick={() =>
                        setPendingConfirm({
                          batchId: batch.batchId,
                          isHistoryOnly: true,
                        })
                      }
                      className="px-2.5 py-1 rounded-md border border-[#E5E5DF] text-[#4A4A44] hover:bg-[#F2F2EE] font-medium cursor-pointer disabled:opacity-50"
                    >
                      清除记录
                    </button>
                  </div>
                  <div className="text-[11.5px] text-[#76766F] space-y-1">
                    {batch.items.slice(0, 6).map((rec) => (
                      <div key={rec.itemId} className="flex items-center justify-between gap-2">
                        <span className="truncate">{rec.name}</span>
                        <span className="shrink-0">
                          {rec.status === 'restored' ? '已还原（原文件完好）' : '已彻底删除'}
                        </span>
                      </div>
                    ))}
                    {batch.items.length > 6 && (
                      <div className="text-[#76766F]">…以及其余 {batch.items.length - 6} 项</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 应用内柔和确认弹窗（替代系统原生 window.confirm） */}
      {pendingConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-[#171715]/35 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setPendingConfirm(null)}
        >
          <div
            className="max-w-md w-full bg-white rounded-2xl border border-[#E5E5DF] shadow-2xl p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold text-[#141413]">
              {pendingConfirm.isHistoryOnly
                ? '确认清除这条历史记录？'
                : pendingConfirm.itemId
                  ? '确认彻底删除隔离文件？'
                  : '确认彻底清空此批次？'}
            </h3>
            <p className="text-[#4A4A44] leading-relaxed">
              {pendingConfirm.isHistoryOnly ? (
                <>
                  批次 <span className="font-mono font-medium">{pendingConfirm.batchId}</span> 中已无隔离文件。清除记录仅移除历史清单，<strong>不会影响已还原的原文件</strong>。
                </>
              ) : pendingConfirm.itemId ? (
                <>
                  将永久删除隔离副本「<strong>{pendingConfirm.label ?? pendingConfirm.itemId}</strong>」，删除后无法再还原。
                </>
              ) : (
                <>
                  将永久删除批次 <span className="font-mono font-medium">{pendingConfirm.batchId}</span> 内所有仍处于隔离状态的文件，删除后无法再还原。
                </>
              )}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingConfirm(null)}
                className="px-3.5 py-1.5 rounded-lg border border-[#D1D1C8] bg-white hover:bg-[#F5F5F2] text-[#141413] font-medium cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void confirmPurge()}
                className={`px-3.5 py-1.5 rounded-lg text-white font-semibold cursor-pointer ${
                  pendingConfirm.isHistoryOnly
                    ? 'bg-[#1A1A18] hover:bg-[#2E2E2A]'
                    : 'bg-[#9F2222] hover:bg-[#821B1B]'
                }`}
              >
                {pendingConfirm.isHistoryOnly ? '确认清除记录' : '确认彻底删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
