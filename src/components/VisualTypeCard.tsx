import React from 'react';
import {
  Box,
  Database,
  FileArchive,
  FolderKanban,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  MessageSquare,
  Package,
  Plug,
  Settings,
  Shield,
} from 'lucide-react';
import type { ScanItem } from '../shared/types';
import { formatBytes } from '../utils/format';

interface VisualTypeCardProps {
  item: ScanItem;
  size?: 'sm' | 'lg';
}

function getCardStyle(item: ScanItem) {
  const badge = item.cardBadge ?? '';
  if (badge.includes('密钥')) {
    return {
      bg: 'bg-gradient-to-br from-rose-50 via-red-50 to-orange-50 border-rose-200',
      iconColor: 'text-rose-600',
      pill: 'bg-rose-100 text-rose-700',
      Icon: KeyRound,
    };
  }
  if (badge.includes('核心配置') || badge.includes('核心锁')) {
    return {
      bg: 'bg-gradient-to-br from-slate-100 via-slate-50 to-zinc-100 border-slate-200',
      iconColor: 'text-slate-700',
      pill: 'bg-slate-200 text-slate-800',
      Icon: Settings,
    };
  }
  if (badge.includes('数据库')) {
    return {
      bg: 'bg-gradient-to-br from-indigo-50 via-blue-50 to-sky-50 border-indigo-200',
      iconColor: 'text-indigo-600',
      pill: 'bg-indigo-100 text-indigo-700',
      Icon: Database,
    };
  }
  if (badge.includes('运行环境')) {
    return {
      bg: 'bg-gradient-to-br from-cyan-50 via-sky-50 to-blue-50 border-cyan-200',
      iconColor: 'text-cyan-700',
      pill: 'bg-cyan-100 text-cyan-800',
      Icon: Box,
    };
  }
  if (badge.includes('知识库')) {
    return {
      bg: 'bg-gradient-to-br from-indigo-50 via-violet-50 to-purple-50 border-indigo-200',
      iconColor: 'text-indigo-700',
      pill: 'bg-indigo-100 text-indigo-800',
      Icon: FolderKanban,
    };
  }
  if (badge.includes('共用工具') || badge.includes('软件本体')) {
    return {
      bg: 'bg-gradient-to-br from-rose-50 via-slate-50 to-indigo-50 border-rose-200',
      iconColor: 'text-rose-700',
      pill: 'bg-rose-100 text-rose-800',
      Icon: Box,
    };
  }
  if (badge.includes('重要成品')) {
    return {
      bg: 'bg-gradient-to-br from-blue-50 via-indigo-50 to-sky-50 border-blue-200',
      iconColor: 'text-blue-700',
      pill: 'bg-blue-100 text-blue-800',
      Icon: Package,
    };
  }
  if (badge.includes('大文件雷达')) {
    return {
      bg: 'bg-gradient-to-br from-amber-50 via-orange-50 to-red-50 border-amber-200',
      iconColor: 'text-orange-600',
      pill: 'bg-orange-100 text-orange-800',
      Icon: HardDrive,
    };
  }
  if (badge.includes('休眠缓存') || badge.includes('临时垃圾')) {
    return {
      bg: 'bg-gradient-to-br from-emerald-50 via-teal-50 to-cyan-50 border-emerald-200',
      iconColor: 'text-emerald-700',
      pill: 'bg-emerald-100 text-emerald-800',
      Icon: FileArchive,
    };
  }
  if (badge.includes('构建依赖')) {
    return {
      bg: 'bg-gradient-to-br from-teal-50 via-cyan-50 to-emerald-50 border-teal-200',
      iconColor: 'text-teal-700',
      pill: 'bg-teal-100 text-teal-800',
      Icon: HardDrive,
    };
  }
  if (badge.includes('技能')) {
    return {
      bg: 'bg-gradient-to-br from-violet-50 via-purple-50 to-fuchsia-50 border-violet-200',
      iconColor: 'text-violet-600',
      pill: 'bg-violet-100 text-violet-700',
      Icon: Plug,
    };
  }
  if (badge.includes('插件')) {
    return {
      bg: 'bg-gradient-to-br from-violet-50 via-purple-50 to-fuchsia-50 border-violet-200',
      iconColor: 'text-violet-600',
      pill: 'bg-violet-100 text-violet-700',
      Icon: Plug,
    };
  }
  if (badge.includes('升级包') || item.kind === 'installer') {
    return {
      bg: 'bg-gradient-to-br from-emerald-50 via-teal-50 to-cyan-50 border-emerald-200',
      iconColor: 'text-emerald-700',
      pill: 'bg-emerald-100 text-emerald-800',
      Icon: Package,
    };
  }
  if (badge.includes('对话记录')) {
    return {
      bg: 'bg-gradient-to-br from-amber-50 via-yellow-50 to-orange-50 border-amber-200',
      iconColor: 'text-amber-700',
      pill: 'bg-amber-100 text-amber-800',
      Icon: MessageSquare,
    };
  }
  if (badge.includes('对话产物')) {
    return {
      bg: 'bg-gradient-to-br from-amber-50 via-orange-50 to-yellow-50 border-amber-200',
      iconColor: 'text-orange-600',
      pill: 'bg-orange-100 text-orange-800',
      Icon: FolderKanban,
    };
  }
  if (badge.includes('使用中')) {
    return {
      bg: 'bg-gradient-to-br from-sky-50 via-blue-50 to-indigo-50 border-sky-200',
      iconColor: 'text-sky-600',
      pill: 'bg-sky-100 text-sky-800',
      Icon: ImageIcon,
    };
  }
  if (badge.includes('残留附件') || item.kind === 'other') {
    return {
      bg: 'bg-gradient-to-br from-emerald-50 via-green-50 to-teal-50 border-emerald-200',
      iconColor: 'text-emerald-600',
      pill: 'bg-emerald-100 text-emerald-800',
      Icon: FileArchive,
    };
  }
  if (badge.includes('系统缓存') || item.kind === 'cache') {
    return {
      bg: 'bg-gradient-to-br from-teal-50 via-slate-50 to-cyan-50 border-teal-200',
      iconColor: 'text-teal-600',
      pill: 'bg-teal-100 text-teal-800',
      Icon: HardDrive,
    };
  }
  return {
    bg: 'bg-gradient-to-br from-slate-50 via-slate-100 to-slate-50 border-slate-200',
    iconColor: 'text-slate-600',
    pill: 'bg-slate-200 text-slate-700',
    Icon: Shield,
  };
}

export const VisualTypeCard: React.FC<VisualTypeCardProps> = ({ item, size = 'sm' }) => {
  const { bg, iconColor, pill, Icon } = getCardStyle(item);
  const label = item.cardBadge ?? (item.riskLevel === 'forbidden' ? '系统保护' : '文件');
  const stat = item.cardStat ?? formatBytes(item.sizeBytes);

  if (size === 'lg') {
    return (
      <div
        className={`w-full h-full flex flex-col items-center justify-center gap-3 p-5 border ${bg}`}
      >
        <div className="w-14 h-14 rounded-2xl bg-white/85 shadow-xs border border-white flex items-center justify-center">
          <Icon className={`w-7 h-7 ${iconColor}`} />
        </div>
        <div className="text-center space-y-1">
          <span className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-semibold ${pill}`}>
            {label}
          </span>
          <div className="text-xs text-slate-600 font-medium">{stat}</div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`w-full h-full flex flex-col items-center justify-center gap-1.5 p-2.5 rounded-lg border ${bg}`}
    >
      <div className="w-10 h-10 rounded-xl bg-white/85 shadow-xs flex items-center justify-center">
        <Icon className={`w-5 h-5 ${iconColor}`} />
      </div>
      <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${pill}`}>{label}</span>
      <span className="text-[11px] text-slate-600 font-mono truncate max-w-full">{stat}</span>
    </div>
  );
};
