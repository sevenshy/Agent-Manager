import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  Loader2,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AssetAuditOptions,
  AssetAuditProgressEvent,
  AssetHealthFinding,
  AssetHealthReport,
  AssetRole,
  AssetSemanticAuditResult,
  AssetSemanticFinding,
  CheckedAssetSource,
  DiscoveredWorkspace,
  LocalAiDetection,
} from '../shared/types';

interface AssetHealthViewProps {
  report: AssetHealthReport | null;
  auditing: boolean;
  progress?: AssetAuditProgressEvent | null;
  aiConfigured?: boolean;
  localAi?: LocalAiDetection | null;
  extraScanDirs: string[];
  discoveredShared?: DiscoveredWorkspace[];
  onImportDiscovered?: (items: DiscoveredWorkspace[]) => Promise<void>;
  onRunAudit: (options?: AssetAuditOptions) => Promise<void>;
  onAddScanDir: () => Promise<void>;
  onRemoveScanDir: (dirPath: string) => Promise<void>;
  onOpenSettings?: () => void;
  onReveal: (filePath: string) => void;
  onNotify: (msg: string) => void;
}

type CategoryKey = 'rules' | 'skills' | 'kb' | 'tools';

interface CategorySpec {
  key: CategoryKey;
  title: string;
  roles: AssetRole[];
  unit: string;
  checkHint: string;
  dimensions: string[];
}

const CATEGORIES: CategorySpec[] = [
  {
    key: 'rules',
    title: 'AGENTS 规则引擎',
    roles: ['global_rules', 'workspace_rules'],
    unit: '份',
    checkHint: '检查全局/工作区行数防膨胀、本地引用断链、跨端重复与时间差',
    dimensions: ['全局行数防膨胀', '工作区断链', '跨端时间差', '重复段落'],
  },
  {
    key: 'skills',
    title: 'Skills 引擎',
    roles: ['skills_repo'],
    unit: '处',
    checkHint: '检查 SKILL.md 元数据完整性、软链、重名冲突与触发词重叠',
    dimensions: ['SKILL.md 结构', '软链健康', '跨端重名', '触发词重叠'],
  },
  {
    key: 'kb',
    title: '知识库引擎',
    roles: ['knowledge_base'],
    unit: '个',
    checkHint: '检查 INDEX.md 死链、索引漏登、超长条目与超长单篇',
    dimensions: ['INDEX.md 死链', '未入索引单篇', '超长条目预警', '零路径硬编码'],
  },
  {
    key: 'tools',
    title: 'MCP / 插件 / Hooks',
    roles: ['mcp_config', 'plugin_config', 'hooks_config'],
    unit: '份',
    checkHint: '检查 JSON/TOML 合法性与启动命令/脚本路径（不读取 env/密钥）',
    dimensions: ['语法合法性', '启动路径可达', '不读 env 与密钥'],
  },
];

type DrawerPayload =
  | { kind: 'hard'; item: AssetHealthFinding }
  | { kind: 'semantic'; item: AssetSemanticFinding };

function matchesCategory(sourcePath: string, sources: CheckedAssetSource[]): boolean {
  const norm = sourcePath.toLowerCase();
  return sources.some((s) => {
    const sp = s.path.toLowerCase();
    return norm === sp || norm.startsWith(sp + '\\') || norm.startsWith(sp + '/');
  });
}

function shortLabel(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return filePath;
  return parts.slice(-2).join('/');
}

export const AssetHealthView: React.FC<AssetHealthViewProps> = ({
  report,
  auditing,
  progress = null,
  aiConfigured = false,
  localAi = null,
  extraScanDirs,
  discoveredShared = [],
  onImportDiscovered,
  onRunAudit,
  onAddScanDir,
  onRemoveScanDir,
  onOpenSettings,
  onReveal,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<'all' | CategoryKey>('all');
  const [importingShared, setImportingShared] = useState(false);
  const [traceOpen, setTraceOpen] = useState(true);
  const hasDirectAi = Boolean(aiConfigured || localAi?.available);
  const [openCat, setOpenCat] = useState<CategoryKey | null>(null);
  const [openFindingFiles, setOpenFindingFiles] = useState<Set<string>>(new Set());
  const [drawer, setDrawer] = useState<DrawerPayload | null>(null);
  const [semanticOpen, setSemanticOpen] = useState(false);
  const [semanticLoading, setSemanticLoading] = useState(false);
  const [semanticResult, setSemanticResult] = useState<AssetSemanticAuditResult | null>(null);
  const [semanticPackCopied, setSemanticPackCopied] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const toggleFindingFile = (fileKey: string) => {
    setOpenFindingFiles((prev) => {
      const next = new Set(prev);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return next;
    });
  };

  const catData = useMemo(() => {
    const hitSources = (report?.checkedSources ?? []).filter((s) => s.status === 'hit');
    const findings = report?.findings ?? [];

    return CATEGORIES.map((cat) => {
      const sources = hitSources.filter((s) => cat.roles.includes(s.role));
      const matchedFindings = findings.filter((f) => matchesCategory(f.sourcePath, sources));
      const hasRed = matchedFindings.some((f) => f.severity === 'red');

      const groupMap = new Map<
        string,
        { key: string; sourcePath: string; findings: AssetHealthFinding[]; hasRed: boolean }
      >();
      for (const f of matchedFindings) {
        const normPath = f.sourcePath.toLowerCase();
        const existing = groupMap.get(normPath);
        if (existing) {
          existing.findings.push(f);
          if (f.severity === 'red') existing.hasRed = true;
        } else {
          groupMap.set(normPath, {
            key: `${cat.key}::${normPath}`,
            sourcePath: f.sourcePath,
            findings: [f],
            hasRed: f.severity === 'red',
          });
        }
      }

      return {
        ...cat,
        sources,
        findings: matchedFindings,
        findingGroups: Array.from(groupMap.values()),
        hasRed,
      };
    });
  }, [report]);

  const handleRunSemantic = async () => {
    if (!window.agentManager) return;
    setSemanticOpen(true);
    setSemanticLoading(true);
    setSemanticPackCopied(false);
    try {
      const res = await window.agentManager.runAssetSemanticAudit();
      if (!mountedRef.current) return;
      setSemanticResult(res);
      if (res.ok) {
        onNotify(
          res.findings.length > 0
            ? `通读完成：发现 ${res.findings.length} 处语义提醒`
            : '通读完成：未发现明显的冲突或过时问题',
        );
      }
    } catch {
      if (!mountedRef.current) return;
      setSemanticResult({ ok: false, findings: [], error: 'AI 通读检查失败，请稍后重试' });
    } finally {
      if (mountedRef.current) setSemanticLoading(false);
    }
  };

  const handleCopyPackForDeepSeek = async () => {
    if (!window.agentManager) return;
    try {
      const res = await window.agentManager.buildAssetSemanticPrompt();
      if (!res.ok || !res.prompt) {
        onNotify(res.error ?? '生成脱敏检查包失败');
        return;
      }
      await navigator.clipboard.writeText(res.prompt);
      setSemanticPackCopied(true);
      await window.agentManager.openExternalUrl('https://chat.deepseek.com/');
      onNotify(`已复制 ${res.fileCount ?? 0} 份文档的脱敏摘要并打开 DeepSeek，直接粘贴提问即可`);
    } catch {
      onNotify('复制或打开浏览器失败');
    }
  };

  const handleCopyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(msg);
    } catch {
      onNotify('复制失败，请手动复制');
    }
  };

  const handleAskSingleDeepSeek = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      await window.agentManager?.openExternalUrl('https://chat.deepseek.com/');
      onNotify('已复制脱敏说明并打开 DeepSeek，直接粘贴即可');
    } catch {
      onNotify('复制或打开浏览器失败');
    }
  };

  const skippedCount = report?.summary.totalSourcesSkipped ?? 0;
  const hardIssueCount = (report?.summary.redCount ?? 0) + (report?.summary.yellowCount ?? 0);

  return (
    <div className="min-h-full bg-[#F7F7F5]">
      <div className="max-w-[920px] mx-auto px-8 pt-10 pb-16">
        {/* 安静克制的标题区 */}
        <header className="flex flex-wrap items-end justify-between gap-6 mb-7">
          <div>
            <h1 className="text-[24px] font-semibold tracking-tight text-[#141413] leading-tight">
              AI 资产
            </h1>
            <p className="text-[13px] text-[#76766F] mt-1.5">
              集中查看你的规则、技能、知识库与工具配置（纯只读，不会改动任何文件）
            </p>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={handleRunSemantic}
              disabled={semanticLoading}
              className="h-9 px-4 rounded-lg border border-[#D1D1C8] bg-[#FFFFFF] hover:bg-[#F2F2EE] text-[#141413] text-[13px] font-medium cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-60"
            >
              {semanticLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {hasDirectAi ? 'AI 接口深度查探' : 'AI 接口深度查探（未配置）'}
            </button>
            <button
              type="button"
              onClick={() => onRunAudit()}
              disabled={auditing}
              className="h-9 px-5 rounded-lg bg-[#1A1A18] hover:bg-[#2E2E2A] text-white text-[13px] font-medium cursor-pointer disabled:opacity-60"
            >
              {auditing ? `核查中 ${progress?.percent ?? 10}%` : '核查一遍'}
            </button>
          </div>
        </header>

        {/* AI 语义通读检查结果区（仅点击后展开，明确区分与下方本地结构核查的职责） */}
        {semanticOpen && (
          <div className="mb-7 rounded-xl border border-[#E5E5DF] bg-[#FFFFFF] p-5 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-[13.5px] font-semibold text-[#141413]">
                  AI 语义通读
                  {semanticResult?.modelLabel && (
                    <span className="ml-2 text-xs font-normal text-[#76766F]">
                      （{semanticResult.source === 'ollama' ? '本机 Ollama · ' : ''}
                      {semanticResult.modelLabel}）
                    </span>
                  )}
                </div>
                <div className="text-[12px] text-[#76766F] mt-0.5 tabular-nums">
                  {typeof semanticResult?.checkedFileCount === 'number'
                    ? `已通读 ${semanticResult.checkedFileCount} 份文档 · `
                    : ''}
                  仅查跨文档说法冲突、重复与过时（不检查磁盘断链或路径是否存在）
                </div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={handleCopyPackForDeepSeek}
                  className="text-xs text-[#2A4C7D] hover:underline cursor-pointer"
                >
                  {semanticPackCopied ? '已复制脱敏包' : '打包去 DeepSeek 免费问'}
                </button>
                <button
                  type="button"
                  onClick={() => setSemanticOpen(false)}
                  className="p-1 text-[#76766F] hover:text-[#141413] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {semanticLoading ? (
              <div className="py-4 text-[13px] text-[#4B4B46] flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                正在通读规则、技能与知识库索引，寻找说法冲突、重复或过时内容…
              </div>
            ) : semanticResult && !semanticResult.ok ? (
              <div className="text-[13px] text-[#4B4B46] space-y-2">
                <p>{semanticResult.error}</p>
                <div className="flex flex-wrap items-center gap-2.5">
                  {onOpenSettings && (
                    <button
                      type="button"
                      onClick={() => onOpenSettings()}
                      className="h-8 px-3 rounded-md bg-[#1A1A18] hover:bg-[#2E2E2A] text-white text-xs font-medium cursor-pointer"
                    >
                      去设置配置 AI 接口
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCopyPackForDeepSeek}
                  className="px-3.5 py-1.5 rounded-lg bg-[#1A1A18] hover:bg-[#2E2E2A] text-white text-xs font-medium cursor-pointer inline-flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> 复制脱敏检查包并打开 DeepSeek
                </button>
                </div>
              </div>
            ) : semanticResult &&
              (semanticResult.rootCauseGroups?.length ?? 0) === 0 &&
              semanticResult.findings.length === 0 ? (
              <div className="text-[13px] text-[#0F6B4B]">
                {semanticResult.rawSummary || '语义与本地结构核查均未发现明显问题。'}
              </div>
            ) : semanticResult ? (
              <div className="space-y-4">
                {/* 根因归类与三栏分流概览 */}
                {semanticResult.rootCauseGroups && semanticResult.rootCauseGroups.length > 0 && (
                  <div className="rounded-xl border border-[#E2E2DA] overflow-hidden">
                    <div className="px-4 py-3 bg-[#FAF9F6] border-b border-[#E2E2DA] flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-[#171715] tabular-nums">
                        {semanticResult.rootCauseSource === 'local_fallback'
                          ? `本地规则初步归类（AI 未返回结构化根因，已分流 ${
                              semanticResult.triageSummary?.totalHardFindings ?? hardIssueCount
                            } 处发现为 ${semanticResult.rootCauseGroups.length} 类）`
                          : `AI 结构化归类（已分析 ${
                              semanticResult.triageSummary?.totalHardFindings ?? hardIssueCount
                            } 处本地发现 · 归并为 ${semanticResult.rootCauseGroups.length} 类根因）`}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const allPrompt = semanticResult.rootCauseGroups!
                            .map(
                              (g, i) =>
                                `## ${i + 1}. [${g.priorityLabel} · 交给 ${g.targetAgent}] ${g.title}（${g.count} 处）\n${g.actionPrompt}`,
                            )
                            .join('\n\n');
                          void handleCopyText(allPrompt, '已复制全部根因核查清单');
                        }}
                        className="h-7 px-3 rounded-md bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[12px] font-medium text-[#171715] cursor-pointer"
                      >
                        一键复制全部核查清单
                      </button>
                    </div>

                    {semanticResult.triageSummary && (
                      <div className="grid grid-cols-1 sm:grid-cols-3 border-b border-[#E2E2DA] divide-y sm:divide-y-0 sm:divide-x divide-[#E2E2DA] bg-[#FFFFFF]">
                        <div className="px-4 py-3">
                          <div className="text-[18px] font-bold text-[#9F2222] tabular-nums">
                            {semanticResult.triageSummary.realFix} 处
                          </div>
                          <div className="text-[12px] text-[#4A4A44] mt-0.5">
                            真故障 · 建议优先让 Agent 核修
                          </div>
                        </div>
                        <div className="px-4 py-3">
                          <div className="text-[18px] font-bold text-[#8A530B] tabular-nums">
                            {semanticResult.triageSummary.drift} 处
                          </div>
                          <div className="text-[12px] text-[#4A4A44] mt-0.5">
                            跨端漂移 · 规则/技能不同步
                          </div>
                        </div>
                        <div className="px-4 py-3">
                          <div className="text-[18px] font-bold text-[#4A4A44] tabular-nums">
                            {semanticResult.triageSummary.ignorable} 处
                          </div>
                          <div className="text-[12px] text-[#4A4A44] mt-0.5">
                            历史交接/备份误报 · 可忽略
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="divide-y divide-[#EFEFEA] bg-[#FFFFFF]">
                      {semanticResult.rootCauseGroups.map((g) => {
                        const badgeCls =
                          g.priority === 'fix'
                            ? 'bg-[#FBEFEF] text-[#9F2222] border-[#E9C6C6]'
                            : g.priority === 'drift'
                              ? 'bg-[#FBF3E4] text-[#8A530B] border-[#EAD4AC]'
                              : 'bg-[#EFEFE9] text-[#4A4A44] border-[#E2E2DA]';
                        return (
                          <div key={g.id} className="px-4 py-3.5 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2 min-w-0">
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[11.5px] font-semibold border whitespace-nowrap ${badgeCls}`}
                                >
                                  {g.priorityLabel} · {g.count} 处
                                </span>
                                {g.priority !== 'ignore' && (
                                  <span className="px-2 py-0.5 rounded-full text-[11.5px] font-semibold bg-[#F3F0FA] text-[#3B2875] border border-[#D9D0EF] whitespace-nowrap">
                                    交给：{g.targetAgent}
                                  </span>
                                )}
                                <span className="text-[13.5px] font-semibold text-[#171715]">
                                  {g.title}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleCopyText(
                                    g.actionPrompt,
                                    `已复制核查指令，请粘贴给 ${g.targetAgent}`,
                                  )
                                }
                                className="h-7 px-3 rounded-md bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[12px] font-medium text-[#171715] cursor-pointer whitespace-nowrap shrink-0"
                              >
                                {g.priority === 'ignore'
                                  ? '复制核对清单'
                                  : `复制给 ${g.targetAgent} 核查修正`}
                              </button>
                            </div>
                            <p className="text-[13px] text-[#4A4A44] leading-relaxed">
                              <strong className="text-[#171715]">根因：</strong>
                              {g.rootCause}
                            </p>
                            <details className="text-[12px]">
                              <summary className="cursor-pointer text-[#3B2875] font-medium select-none">
                                查看将复制给对应 Agent 的核查指令全文
                              </summary>
                              <pre className="mt-2 p-3 rounded-lg bg-[#F5F5F2] border border-[#E2E2DA] font-mono text-[11.5px] text-[#171715] whitespace-pre-wrap leading-relaxed">
                                {g.actionPrompt}
                              </pre>
                            </details>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {semanticResult.findings.length > 0 && (
                  <div className="divide-y divide-[#E5E5DF]">
                    {semanticResult.findings.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setDrawer({ kind: 'semantic', item: f })}
                        className="w-full py-2.5 flex items-center justify-between gap-4 text-left hover:text-[#2A4C7D] cursor-pointer"
                      >
                        <span className="text-[13.5px] text-[#141413] truncate">{f.title}</span>
                        <span className="text-xs text-[#8A530B] shrink-0">{f.kindLabel} ›</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}

        {/* 自动发现未纳管的知识库 / Skills 目录轻提示条 */}
        {discoveredShared.length > 0 && onImportDiscovered && (
          <div className="mb-5 px-4 py-2.5 rounded-lg bg-[#EEF4FA] border border-[#CFE0F0] flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-[#1D4E89]">
            <span className="min-w-0 truncate">
              自动识别到未纳管的规则引用目录：
              <strong className="ml-1 font-semibold">
                {discoveredShared.map((d) => d.path).join('、')}
              </strong>
            </span>
            <button
              type="button"
              disabled={importingShared}
              onClick={async () => {
                setImportingShared(true);
                try {
                  await onImportDiscovered(discoveredShared);
                  await onRunAudit();
                } finally {
                  setImportingShared(false);
                }
              }}
              className="h-7 px-3 rounded-md bg-[#FFFFFF] border border-[#D4D4CC] hover:bg-[#F7F7F5] text-[#141413] text-xs font-medium cursor-pointer shrink-0 disabled:opacity-60"
            >
              {importingShared ? '纳入并核查中…' : '一键纳入巡检'}
            </button>
          </div>
        )}

        {/* 4 套独立核查引擎实时状态列表 */}
        <section className="mb-6 bg-[#FFFFFF] border border-[#E5E5DF] rounded-xl overflow-hidden">
          <div className="h-[4px] w-full bg-[#ECECE6] overflow-hidden">
            <div
              className="h-full bg-[#0F6B4B] transition-all duration-200"
              style={{
                width: auditing
                  ? `${Math.max(8, Math.min(100, progress?.percent ?? 8))}%`
                  : report
                    ? '100%'
                    : '0%',
              }}
            />
          </div>
          <div className="divide-y divide-[#F0F0EA]">
            {catData.map((cat) => {
              const liveState = progress?.engineStates?.[cat.key];
              const isRunning = auditing && liveState?.status === 'running';
              const isDone = auditing && liveState?.status === 'done';
              return (
                <div
                  key={`eng-${cat.key}`}
                  className="px-4 py-2.5 grid grid-cols-1 sm:grid-cols-[164px_1fr_auto] gap-1 sm:gap-3 items-center text-[12.5px]"
                >
                  <span className="font-semibold text-[#141413]">{cat.title}</span>
                  <span className="text-[#76766F] text-[12px] truncate">{cat.checkHint}</span>
                  <span
                    className={`text-[12px] font-semibold tabular-nums whitespace-nowrap ${
                      isRunning
                        ? 'text-[#1D4E89]'
                        : isDone
                          ? liveState.findingCount > 0
                            ? 'text-[#8A530B]'
                            : 'text-[#0F6B4B]'
                          : auditing
                            ? 'text-[#76766F]'
                            : !report
                              ? 'text-[#76766F]'
                              : cat.findings.length === 0
                                ? 'text-[#0F6B4B]'
                                : cat.hasRed
                                  ? 'text-[#9F2222]'
                                  : 'text-[#8A530B]'
                    }`}
                  >
                    {isRunning
                      ? `核查中 · 已查 ${liveState.targetCount} ${cat.unit}…`
                      : isDone
                        ? `已完成 · ${liveState.targetCount} ${cat.unit} / ${liveState.findingCount} 处`
                        : auditing
                          ? '等待中'
                          : !report
                            ? '待核查（点右上角开始）'
                            : cat.sources.length === 0
                              ? '未发现目录'
                              : cat.findings.length === 0
                                ? `已查 ${cat.sources.length} ${cat.unit} · 正常`
                                : `已查 ${cat.sources.length} ${cat.unit} · ${cat.findings.length} 处`}
                  </span>
                </div>
              );
            })}
          </div>
          {auditing && progress && (
            <div className="border-t border-[#F0F0EA] bg-[#FAF9F6] px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[#52524D]">
              <span className="truncate font-mono">
                {progress.currentPath ? `当前路径：${progress.currentPath}` : progress.stageLabel}
              </span>
              <span className="tabular-nums shrink-0">已检查 {progress.checkedCount} 个来源</span>
            </div>
          )}
          {report?.auditTrace && report.auditTrace.length > 0 && (
            <div className="border-t border-[#F0F0EA] bg-[#FAF9F6] px-4 py-2">
              <button
                type="button"
                onClick={() => setTraceOpen((v) => !v)}
                className="w-full flex items-center justify-between text-[12px] text-[#52524D] hover:text-[#141413] cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  {traceOpen ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                  查看本次逐引擎核查轨迹（共 {report.summary.totalSourcesHit} 个来源 · 耗时{' '}
                  {report.durationMs}ms）
                </span>
                <span className="text-[#76766F]">{traceOpen ? '收起' : '展开详情'}</span>
              </button>
              {traceOpen && (
                <div className="mt-2.5 space-y-2 pb-1 text-[11.5px]">
                  {report.auditTrace.map((t) => (
                    <div key={t.engineKey} className="space-y-0.5">
                      <div className="font-semibold text-[#141413]">
                        {t.engineTitle}（已查 {t.targetCount} 项 · 命中 {t.findingCount} 处）
                      </div>
                      {t.samplePaths.length === 0 ? (
                        <div className="text-[#76766F] pl-2">未发现该类目录</div>
                      ) : (
                        <div className="pl-2 font-mono text-[#52524D] space-y-0.5 break-all">
                          {t.samplePaths.map((p) => (
                            <div key={p}>• {p}</div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* 下方本地路径与结构核查分区标题 + 分段页签 */}
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="inline-flex flex-wrap items-center p-0.5 rounded-lg bg-[#ECECE6] gap-0.5">
            <button
              type="button"
              onClick={() => {
                setActiveTab('all');
                setOpenCat(null);
              }}
              className={`px-3 py-1 rounded-md text-[12.5px] cursor-pointer transition tabular-nums ${
                activeTab === 'all'
                  ? 'bg-[#FFFFFF] text-[#141413] font-semibold shadow-2xs'
                  : 'text-[#52524D] hover:text-[#141413]'
              }`}
            >
              全部 {hardIssueCount}
            </button>
            {catData.map((cat) => (
              <button
                key={`tab-${cat.key}`}
                type="button"
                onClick={() => {
                  setActiveTab(cat.key);
                  setOpenCat(cat.key);
                }}
                className={`px-3 py-1 rounded-md text-[12.5px] cursor-pointer transition tabular-nums ${
                  activeTab === cat.key
                    ? 'bg-[#FFFFFF] text-[#141413] font-semibold shadow-2xs'
                    : 'text-[#52524D] hover:text-[#141413]'
                }`}
              >
                {cat.title.replace('引擎', '').trim()} {cat.findings.length}
              </button>
            ))}
          </div>
          <span className="text-[12px] text-[#76766F]">
            实测磁盘断链、软链、索引漏登与跨端时间差
          </span>
        </div>

        {/* 4 行清爽资产分类列表（按页签过滤） */}
        <section className="bg-[#FFFFFF] border border-[#E5E5DF] rounded-xl overflow-hidden">
          {catData
            .filter((cat) => activeTab === 'all' || cat.key === activeTab)
            .map((cat) => {
            const isOpen = openCat === cat.key;
            const statusText =
              !report
                ? '待核查'
                : cat.sources.length === 0
                  ? '未检测到'
                  : cat.findings.length === 0
                    ? '全部正常'
                    : `${cat.findings.length} 处待留意`;

            return (
              <div key={cat.key} className="border-b border-slate-100">
                <button
                  type="button"
                  onClick={() => setOpenCat(isOpen ? null : cat.key)}
                  className="w-full py-[18px] px-5 flex items-center justify-between gap-4 text-left hover:bg-[#FAF9F6] transition cursor-pointer"
                >
                  <span className="flex items-baseline gap-3 min-w-0">
                    <span className="text-[15px] font-semibold text-slate-900">{cat.title}</span>
                    <span className="text-[13px] text-slate-400 tabular-nums">
                      {cat.sources.length} {cat.unit}
                    </span>
                  </span>
                  <span className="flex items-center gap-3 text-[13px] shrink-0">
                    <span
                      className={
                        cat.findings.length > 0
                          ? cat.hasRed
                            ? 'text-rose-700'
                            : 'text-amber-700'
                          : 'text-slate-400'
                      }
                    >
                      {statusText}
                    </span>
                    {isOpen ? (
                      <ChevronDown className="w-4 h-4 text-slate-400" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-slate-400" />
                    )}
                  </span>
                </button>

                {isOpen && (
                  <div className="pl-5 pr-3 pb-3 bg-slate-50/40 divide-y divide-slate-100">
                    <div className="py-2.5 space-y-2">
                      <div className="flex flex-wrap gap-1.5">
                        {cat.dimensions.map((dim) => (
                          <span
                            key={dim}
                            className="px-2 py-0.5 rounded-md text-[11.5px] bg-[#F2F2EE] border border-[#E5E5DF] text-[#52524D]"
                          >
                            {dim}
                          </span>
                        ))}
                      </div>
                      {cat.sources.length > 0 && (
                        <div className="rounded-lg border border-[#EEEDE8] bg-[#FAF9F6] px-3 py-2 text-[11.5px] font-mono text-[#52524D] space-y-0.5 break-all">
                          {cat.sources.slice(0, 6).map((src) => (
                            <div key={src.id}>• {src.path}</div>
                          ))}
                          {cat.sources.length > 6 && (
                            <div className="text-[#76766F]">
                              其余 {cat.sources.length - 6} 处已列在上方核查轨迹中
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                    {cat.findingGroups.map((group) => {
                      if (group.findings.length === 1) {
                        const f = group.findings[0];
                        return (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => setDrawer({ kind: 'hard', item: f })}
                            className="w-full py-3 flex items-center justify-between gap-4 text-left hover:text-blue-600 cursor-pointer"
                          >
                            <span className="text-[13.5px] text-slate-900 truncate">
                              {shortLabel(f.sourcePath)}
                              <span className="text-slate-400 mx-1.5">·</span>
                              <span className="text-slate-600">{f.title}</span>
                            </span>
                            <span
                              className={`text-xs shrink-0 ${
                                f.severity === 'red' ? 'text-rose-700' : 'text-amber-700'
                              }`}
                            >
                              {f.severity === 'red' ? '需留意' : '提醒'} ›
                            </span>
                          </button>
                        );
                      }

                      const isFileOpen = openFindingFiles.has(group.key);
                      return (
                        <div key={group.key}>
                          <button
                            type="button"
                            onClick={() => toggleFindingFile(group.key)}
                            className="w-full py-3 flex items-center justify-between gap-4 text-left hover:text-blue-600 cursor-pointer"
                          >
                            <span className="flex items-center gap-1.5 min-w-0 text-[13.5px] text-slate-900">
                              {isFileOpen ? (
                                <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                              )}
                              <span className="truncate font-medium" title={group.sourcePath}>
                                {shortLabel(group.sourcePath)}
                              </span>
                            </span>
                            <span
                              className={`text-xs shrink-0 tabular-nums ${
                                group.hasRed ? 'text-rose-700' : 'text-amber-700'
                              }`}
                            >
                              {group.findings.length} 处待留意
                            </span>
                          </button>
                          {isFileOpen && (
                            <div className="pl-5 pb-1.5 divide-y divide-slate-100/80">
                              {group.findings.map((f) => (
                                <button
                                  key={f.id}
                                  type="button"
                                  onClick={() => setDrawer({ kind: 'hard', item: f })}
                                  className="w-full py-2.5 flex items-center justify-between gap-4 text-left hover:text-blue-600 cursor-pointer"
                                >
                                  <span className="text-[13px] text-slate-700 truncate">
                                    {typeof f.lineNumber === 'number' && (
                                      <span className="tabular-nums text-slate-400 mr-1.5">
                                        第 {f.lineNumber} 行
                                      </span>
                                    )}
                                    <span>{f.title}</span>
                                  </span>
                                  <span
                                    className={`text-xs shrink-0 ${
                                      f.severity === 'red' ? 'text-rose-700' : 'text-amber-700'
                                    }`}
                                  >
                                    {f.severity === 'red' ? '需留意' : '提醒'} ›
                                  </span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {cat.sources.map((s) => {
                      const hasIssue = cat.findings.some((f) => matchesCategory(f.sourcePath, [s]));
                      if (hasIssue) return null;
                      const isExtra = extraScanDirs.some(
                        (d) => d.toLowerCase() === s.path.toLowerCase(),
                      );
                      return (
                        <div
                          key={s.id}
                          className="py-3 flex items-center justify-between gap-4 text-[13.5px]"
                        >
                          <span className="text-slate-600 truncate" title={s.path}>
                            {shortLabel(s.path)}
                          </span>
                          <span className="flex items-center gap-3 shrink-0">
                            <span className="text-xs text-emerald-700">正常</span>
                            <button
                              type="button"
                              onClick={() => onReveal(s.path)}
                              className="p-1 text-slate-400 hover:text-blue-600 cursor-pointer"
                              title="打开所在位置"
                            >
                              <FolderOpen className="w-3.5 h-3.5" />
                            </button>
                            {isExtra && (
                              <button
                                type="button"
                                onClick={() => onRemoveScanDir(s.path)}
                                className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                                title="移除目录"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </span>
                        </div>
                      );
                    })}

                    {cat.sources.length === 0 && (
                      <div className="py-3 text-xs text-slate-400">
                        暂未检测到此类目录，点击下方「+ 添加目录」可手动纳入。
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>

        {/* 底部一行安静注脚 */}
        <div className="mt-7 px-1 flex flex-wrap items-center justify-between gap-3 text-[13px] text-slate-500">
          <span>
            {report
              ? `上次核查：${new Date(report.auditedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} · 共 ${report.summary.totalSourcesHit} 项已核查${skippedCount > 0 ? `（已自动跳过 ${skippedCount} 项未安装）` : ''}`
              : '点击右上角「核查一遍」开始只读检查'}
          </span>
          <button
            type="button"
            onClick={onAddScanDir}
            className="text-blue-600 hover:underline inline-flex items-center gap-1 cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" /> 添加目录
          </button>
        </div>
      </div>

      {/* 右侧轻量详情抽屉 */}
      {drawer && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/15 flex justify-end"
          onClick={() => setDrawer(null)}
        >
          <div
            className="w-[440px] max-w-[92vw] h-full bg-white shadow-2xl p-8 flex flex-col justify-between overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div>
              <div className="flex items-center justify-between mb-4">
                <span className="text-xs text-slate-400">
                  {drawer.kind === 'hard' ? '核查详情' : `AI 通读 · ${drawer.item.kindLabel}`}
                </span>
                <button
                  type="button"
                  onClick={() => setDrawer(null)}
                  className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <h2 className="text-[19px] font-semibold text-slate-900 leading-snug mb-5">
                {drawer.item.title}
              </h2>

              {drawer.kind === 'hard' ? (
                <>
                  <div className="py-3 border-t border-slate-100 text-[13px]">
                    <div className="text-xs text-slate-400 mb-1">所在位置</div>
                    <div className="font-mono text-slate-800 break-all">
                      {drawer.item.sourcePath}
                      {drawer.item.lineNumber ? `（第 ${drawer.item.lineNumber} 行）` : ''}
                    </div>
                  </div>
                  <div className="py-3 border-t border-slate-100 text-[13px]">
                    <div className="text-xs text-slate-400 mb-1">实际情况</div>
                    <div className="text-slate-900 font-medium">{drawer.item.diskStatus}</div>
                  </div>
                  <div className="py-3 border-t border-slate-100 text-[13px]">
                    <div className="text-xs text-slate-400 mb-1">说明</div>
                    <div className="text-slate-600 leading-relaxed">{drawer.item.detail}</div>
                  </div>
                  <div className="py-3 border-t border-slate-100 text-[13px]">
                    <div className="text-xs text-slate-400 mb-1">建议</div>
                    <div className="text-slate-900 leading-relaxed">{drawer.item.suggestion}</div>
                  </div>
                </>
              ) : (
                <>
                  {drawer.item.sources.length > 0 && (
                    <div className="py-3 border-t border-slate-100 text-[13px]">
                      <div className="text-xs text-slate-400 mb-1">涉及文件</div>
                      <div className="font-mono text-slate-800 break-all">
                        {drawer.item.sources.join(' · ')}
                      </div>
                    </div>
                  )}
                  {drawer.item.quotes && drawer.item.quotes.length > 0 && (
                    <div className="py-3 border-t border-slate-100 text-[13px] space-y-2">
                      <div className="text-xs text-slate-400">原文对照</div>
                      {drawer.item.quotes.map((q, idx) => (
                        <div key={idx} className="rounded-lg bg-slate-50 p-3 text-xs leading-relaxed">
                          <div className="font-mono text-slate-400 mb-1">{q.source}</div>
                          <div className="text-slate-800">{q.text}</div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="py-3 border-t border-slate-100 text-[13px]">
                    <div className="text-xs text-slate-400 mb-1">说明</div>
                    <div className="text-slate-600 leading-relaxed">{drawer.item.reason}</div>
                  </div>
                  <div className="py-3 border-t border-slate-100 text-[13px]">
                    <div className="text-xs text-slate-400 mb-1">建议</div>
                    <div className="text-slate-900 leading-relaxed">{drawer.item.suggestion}</div>
                  </div>
                </>
              )}
            </div>

            <div className="pt-5 border-t border-slate-100 flex flex-wrap gap-2.5">
              {drawer.kind === 'hard' && (
                <button
                  type="button"
                  onClick={() => onReveal(drawer.item.sourcePath)}
                  className="h-8 px-3.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5" /> 打开所在位置
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  handleCopyText(
                    drawer.item.fixPrompt,
                    '已复制修改指令，可粘贴给任意 AI 工具',
                  )
                }
                className="h-8 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" /> 复制修改指令
              </button>
              <button
                type="button"
                onClick={() => handleAskSingleDeepSeek(drawer.item.deepseekPrompt)}
                className="h-8 px-3.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" /> 去 DeepSeek 问
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
