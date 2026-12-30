import type { ImportanceLevel, RiskLevel } from '../shared/types';

export const IMPORTANCE_META: Record<
  ImportanceLevel,
  { label: string; shortLabel: string; className: string }
> = {
  1: {
    label: '1级 · 极低（纯垃圾/缓存）',
    shortLabel: '1级·极低',
    className: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
  },
  2: {
    label: '2级 · 较低（过程/备份/依赖）',
    shortLabel: '2级·较低',
    className: 'bg-teal-50 text-teal-700 border border-teal-200',
  },
  3: {
    label: '3级 · 中等（历史对话）',
    shortLabel: '3级·中等',
    className: 'bg-amber-50 text-amber-800 border border-amber-200',
  },
  4: {
    label: '4级 · 重要（成品/知识/代码）',
    shortLabel: '4级·重要',
    className: 'bg-indigo-50 text-indigo-700 border border-indigo-200',
  },
  5: {
    label: '5级 · 核心（软件/工具/密钥）',
    shortLabel: '5级·核心',
    className: 'bg-rose-50 text-rose-700 border border-rose-200',
  },
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDate(ms: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const RISK_META: Record<
  RiskLevel,
  { label: string; shortLabel: string; badgeClass: string; boxClass: string }
> = {
  low: {
    label: '低风险可清',
    shortLabel: '低风险',
    badgeClass: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
    boxClass: 'bg-emerald-50/80 border border-emerald-200 text-emerald-950',
  },
  medium: {
    label: '中风险会话',
    shortLabel: '中风险',
    badgeClass: 'bg-amber-50 text-amber-800 border border-amber-200',
    boxClass: 'bg-amber-50/80 border border-amber-200 text-amber-950',
  },
  high: {
    label: '高风险',
    shortLabel: '高风险',
    badgeClass: 'bg-red-100 text-red-800 border border-red-300',
    boxClass: 'bg-red-50 border border-red-300 text-red-950',
  },
  forbidden: {
    label: '禁止清理',
    shortLabel: '锁定',
    badgeClass: 'bg-rose-50 text-rose-700 border border-rose-200',
    boxClass: 'bg-rose-50/80 border border-rose-200 text-rose-950',
  },
};
