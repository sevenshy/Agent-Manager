import React, { useEffect, useRef } from 'react';
import { Archive, Copy, FolderOpen } from 'lucide-react';
import type { ScanItem } from '../shared/types';

export interface ContextMenuState {
  x: number;
  y: number;
  item: ScanItem;
}

interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
  onReveal: (filePath: string) => void;
  onCopyPath: (filePath: string) => void;
  onQuarantine?: (item: ScanItem) => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({
  menu,
  onClose,
  onReveal,
  onCopyPath,
  onQuarantine,
}) => {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const left = Math.min(menu.x, window.innerWidth - 208);
  const top = Math.min(menu.y, window.innerHeight - 140);
  const canQuarantine =
    Boolean(onQuarantine) &&
    menu.item.riskLevel === 'low' &&
    menu.item.deleteChannel === 'quarantine';

  return (
    <div
      ref={ref}
      role="menu"
      style={{ left: Math.max(8, left), top: Math.max(8, top) }}
      className="fixed z-50 w-48 bg-[#FFFFFF] rounded-xl border border-[#E5E5DF] shadow-xl py-1.5 text-xs text-[#141413]"
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onReveal(menu.item.path);
          onClose();
        }}
        className="w-full px-3 py-2 text-left hover:bg-[#F2F2EE] flex items-center gap-2 cursor-pointer"
      >
        <FolderOpen className="w-3.5 h-3.5 text-[#4B4B46]" aria-hidden="true" />
        <span>打开文件所在位置</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onCopyPath(menu.item.path);
          onClose();
        }}
        className="w-full px-3 py-2 text-left hover:bg-[#F2F2EE] flex items-center gap-2 cursor-pointer"
      >
        <Copy className="w-3.5 h-3.5 text-[#76766F]" aria-hidden="true" />
        <span>复制文件路径</span>
      </button>

      {canQuarantine && (
        <>
          <div className="my-1 border-t border-[#E5E5DF]" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onQuarantine?.(menu.item);
              onClose();
            }}
            className="w-full px-3 py-2 text-left hover:bg-[#EBF5F0] text-[#0F6B4B] font-medium flex items-center gap-2 cursor-pointer"
          >
            <Archive className="w-3.5 h-3.5" aria-hidden="true" />
            <span>移入隔离区</span>
          </button>
        </>
      )}
    </div>
  );
};
