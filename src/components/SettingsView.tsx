import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Compass,
  Eye,
  EyeOff,
  FolderPlus,
  Loader2,
  RefreshCw,
  Settings,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AgentId,
  AiModelOption,
  AiSummaryConfig,
  AppConfig,
  DiscoveredWorkspace,
  DiscoveryReport,
  LocalAiDetection,
  WorkspaceEntryKind,
} from '../shared/types';

interface SettingsViewProps {
  config: AppConfig;
  discoveredCount: number;
  localAi: LocalAiDetection | null;
  onRefreshLocalAi: () => Promise<void>;
  onRunAutoDiscover: () => Promise<DiscoveryReport | null>;
  onImportDiscovered: (entries: DiscoveredWorkspace[]) => Promise<void>;
  onPickQuarantineDir: () => Promise<void>;
  onOpenQuarantineDir: () => Promise<void>;
  onAddDirectory: (agent: AgentId, kind: WorkspaceEntryKind) => Promise<void>;
  onRemoveDirectory: (id: string) => Promise<void>;
  onClearCacheAndRescan: () => Promise<void>;
  onSaveAiConfig: (ai: AiSummaryConfig) => Promise<{ ok: boolean; error?: string }>;
  onTestAiConfig: (
    ai: AiSummaryConfig,
  ) => Promise<{ ok: boolean; latencyMs?: number; message: string }>;
}

const AGENT_LABELS: Record<AgentId, string> = {
  dsh: 'DSH',
  antigravity: 'Antigravity',
  codex: 'Codex',
  shared: '共用工具与知识库',
};

const KIND_LABELS: Record<WorkspaceEntryKind, string> = {
  workspace: '单个工作区',
  container: '工作区总目录（含多个项目）',
  tool_root: '工具箱/安装本体（一级聚合保护）',
  protected_dir: '受保护目录（知识库/技能/插件）',
};

export const SettingsView: React.FC<SettingsViewProps> = ({
  config,
  discoveredCount,
  localAi,
  onRefreshLocalAi,
  onRunAutoDiscover,
  onImportDiscovered,
  onPickQuarantineDir,
  onOpenQuarantineDir,
  onAddDirectory,
  onRemoveDirectory,
  onClearCacheAndRescan,
  onSaveAiConfig,
  onTestAiConfig,
}) => {
  const [newAgent, setNewAgent] = useState<AgentId>('antigravity');
  const [newKind, setNewKind] = useState<WorkspaceEntryKind>('workspace');
  const [busy, setBusy] = useState(false);
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [discoveryReport, setDiscoveryReport] = useState<DiscoveryReport | null>(null);
  const [uncheckedPaths, setUncheckedPaths] = useState<Set<string>>(new Set());

  const inferProvider = (url: string, current?: AiSummaryConfig['provider']): AiSummaryConfig['provider'] => {
    if (current === 'ollama') return 'ollama';
    try {
      const host = new URL(url.trim()).hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'ollama';
    } catch {
      // ignore invalid url
    }
    return 'custom';
  };

  const [aiDraft, setAiDraft] = useState<AiSummaryConfig>(() => ({
    enabled: config.ai?.enabled ?? false,
    provider: config.ai?.provider ?? 'custom',
    baseUrl: config.ai?.baseUrl ?? '',
    apiKey: config.ai?.apiKey ?? '',
    hasApiKey: config.ai?.hasApiKey ?? false,
    model: config.ai?.model ?? '',
  }));
  const [showKey, setShowKey] = useState(false);
  const [aiSaving, setAiSaving] = useState(false);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiFetchingModels, setAiFetchingModels] = useState(false);
  const [aiModels, setAiModels] = useState<AiModelOption[]>([]);
  const [aiFeedback, setAiFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!config.ai) return;
    setAiDraft({
      enabled: config.ai.enabled,
      provider: config.ai.provider ?? 'custom',
      baseUrl: config.ai.baseUrl,
      apiKey: config.ai.apiKey,
      hasApiKey: config.ai.hasApiKey ?? false,
      model: config.ai.model,
    });
  }, [config.ai?.baseUrl, config.ai?.model, config.ai?.apiKey, config.ai?.hasApiKey, config.ai?.enabled, config.ai?.provider]);

  const handleDiscoverClick = async () => {
    setDiscoverBusy(true);
    try {
      const report = await onRunAutoDiscover();
      if (report) {
        setUncheckedPaths(new Set());
        setDiscoveryReport(report);
      }
    } finally {
      setDiscoverBusy(false);
    }
  };

  const handleFetchModels = async () => {
    if (!window.agentManager) return;
    setAiFetchingModels(true);
    setAiFeedback(null);
    try {
      const res = await window.agentManager.fetchAiModels({ ...aiDraft, enabled: true });
      if (res.ok) {
        setAiModels(res.models);
        setAiFeedback({ ok: true, text: res.message ?? `已获取到 ${res.models.length} 个可用模型` });
        if (!aiDraft.model.trim() && res.models[0]) {
          setAiDraft((prev) => ({ ...prev, model: res.models[0].id }));
        }
      } else {
        setAiFeedback({ ok: false, text: res.message ?? '获取可用模型失败' });
      }
    } catch {
      setAiFeedback({ ok: false, text: '获取可用模型失败，请检查网络或配置' });
    } finally {
      setAiFetchingModels(false);
    }
  };

  const handleSaveAi = async () => {
    setAiSaving(true);
    setAiFeedback(null);
    try {
      const nextProvider = inferProvider(aiDraft.baseUrl, aiDraft.provider);
      const hasKey = aiDraft.apiKey.trim().length > 0 ? true : (config.ai?.hasApiKey ?? false);
      const next: AiSummaryConfig = {
        ...aiDraft,
        provider: nextProvider,
        hasApiKey: hasKey,
        enabled: Boolean(
          aiDraft.baseUrl.trim() &&
            aiDraft.model.trim() &&
            (nextProvider === 'ollama' || hasKey),
        ),
      };
      const res = await onSaveAiConfig(next);
      setAiFeedback(
        res.ok
          ? { ok: true, text: 'AI 接口配置已保存。回到文件详情抽屉即可按需点击「AI 一键总结用途」。' }
          : { ok: false, text: res.error ?? '保存失败' },
      );
    } finally {
      setAiSaving(false);
    }
  };

  const handleTestAi = async () => {
    setAiTesting(true);
    setAiFeedback(null);
    try {
      const res = await onTestAiConfig(aiDraft);
      setAiFeedback({ ok: res.ok, text: res.message });
    } finally {
      setAiTesting(false);
    }
  };

  const handleAdd = async () => {
    setBusy(true);
    try {
      await onAddDirectory(newAgent, newKind);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-8 space-y-5 max-w-[920px] mx-auto w-full">
      <div className="bg-[#FFFFFF] rounded-xl border border-[#E5E5DF] px-6 py-5 flex items-center gap-3.5">
        <div className="w-9 h-9 rounded-lg bg-[#1A1A18] text-white flex items-center justify-center shrink-0">
          <Settings className="w-4.5 h-4.5" />
        </div>
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-[#141413]">设置与目录配置</h2>
          <p className="text-[12.5px] text-[#76766F] mt-0.5">
            首次使用或更换电脑时，可在此自定义隔离区存放盘符与你的工作区 / 工具箱目录
          </p>
        </div>
      </div>

      {/* 自定义工作区 / 工具箱 / 保护目录 */}
      <section className="bg-[#FFFFFF] rounded-xl border border-[#E5E5DF] px-6 py-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-[#141413]">自定义扫描目录</h3>
            <p className="text-[#76766F] mt-0.5">
              软件默认会自动探测标准目录（<code className="font-mono">~/.dsh</code>、<code className="font-mono">~/.gemini/antigravity</code>、<code className="font-mono">~/.codex</code>）。其余工作区或工具目录请在此按需添加。
            </p>
          </div>
          <button
            onClick={handleDiscoverClick}
            disabled={discoverBusy}
            className="px-3 py-1.5 rounded-lg bg-[#F2F2EE] border border-[#D1D1C8] text-[#141413] hover:bg-[#ECECE6] font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
          >
            {discoverBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Compass className="w-3.5 h-3.5" />
            )}
            {discoverBusy
              ? '正在探测本机…'
              : `自动发现本机工作区${discoveredCount > 0 ? ` (${discoveredCount})` : ''}`}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-slate-50 border border-slate-200">
          <select
            value={newAgent}
            onChange={(e) => setNewAgent(e.target.value as AgentId)}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700"
          >
            <option value="antigravity">归属：Antigravity</option>
            <option value="dsh">归属：DSH</option>
            <option value="codex">归属：Codex</option>
            <option value="shared">归属：共用工具与知识库</option>
          </select>

          <select
            value={newKind}
            onChange={(e) => setNewKind(e.target.value as WorkspaceEntryKind)}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700"
          >
            <option value="workspace">类型：单个工作区</option>
            <option value="container">类型：工作区总目录（多个项目）</option>
            <option value="tool_root">类型：工具箱 / 安装本体（保护）</option>
            <option value="protected_dir">类型：知识库 / 技能 / 插件（保护）</option>
          </select>

          <button
            onClick={handleAdd}
            disabled={busy}
            className="px-3.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <FolderPlus className="w-3.5 h-3.5" /> 选择文件夹并添加
          </button>
        </div>

        {config.customWorkspaces.length === 0 ? (
          <div className="p-6 text-center text-slate-400 border border-dashed border-slate-200 rounded-xl">
            暂未添加自定义目录。
          </div>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
            {config.customWorkspaces.map((cw) => (
              <div
                key={cw.id}
                className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-white hover:bg-slate-50"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-slate-900">{cw.label}</span>
                    <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 text-[11px]">
                      {AGENT_LABELS[cw.agent]}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[11px]">
                      {KIND_LABELS[cw.kind ?? 'workspace']}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-500 truncate">{cw.path}</div>
                </div>
                <button
                  onClick={() => onRemoveDirectory(cw.id)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                  title="移除此目录"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 高级选项（默认折叠：本地 Ollama / 自定义 AI 接口 / 清除缓存） */}
      <details className="group bg-white rounded-2xl border border-slate-200 shadow-xs text-xs overflow-hidden">
        <summary className="px-5 py-4 cursor-pointer flex items-center justify-between list-none select-none hover:bg-slate-50">
          <div className="flex items-center gap-2 flex-wrap">
            <Sparkles className="w-4 h-4 text-slate-500" />
            <span className="text-sm font-semibold text-slate-900">高级选项</span>
            {config.ai?.enabled && config.ai?.model?.trim() ? (
              <span className="px-2 py-0.5 rounded-full bg-[#ECF6F2] text-[#0D6E4E] border border-[#C5E2D7] text-[11px] font-semibold">
                已生效 · {config.ai.model}
              </span>
            ) : (
              <span className="text-slate-500">本地 Ollama 模型 / 自定义 AI 接口 / 清除扫描缓存</span>
            )}
          </div>
          <span className="text-slate-400 group-open:hidden">展开 ▾</span>
          <span className="text-slate-400 hidden group-open:inline">收起 ▴</span>
        </summary>

        <div className="px-5 pb-5 pt-2 border-t border-slate-100 space-y-5">
          {/* 当前 AI 生效状态横幅 */}
          {config.ai?.enabled && config.ai?.baseUrl?.trim() && config.ai?.model?.trim() ? (
            <div className="p-3.5 rounded-xl bg-[#ECF6F2] border border-[#C5E2D7] flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="font-semibold text-[#0B4A35]">
                  当前已生效：{config.ai.provider === 'ollama' ? '本机 Ollama' : '自定义 AI 接口'}（{config.ai.model}）
                </div>
                <div className="text-[#0D6E4E] text-[11px]">
                  文件详情抽屉的「AI 总结」与「AI 资产深度查探」将优先使用此接口。
                </div>
              </div>
              <button
                type="button"
                disabled={aiSaving}
                onClick={async () => {
                  setAiSaving(true);
                  try {
                    const res = await onSaveAiConfig({
                      ...aiDraft,
                      enabled: false,
                    });
                    setAiFeedback(
                      res.ok
                        ? { ok: true, text: '已停用外部 AI 接口，已切换回本地离线识别引擎。' }
                        : { ok: false, text: res.error ?? '停用失败' },
                    );
                  } finally {
                    setAiSaving(false);
                  }
                }}
                className="px-3 py-1.5 rounded-lg border border-[#C5E2D7] bg-white hover:bg-[#F5F5F2] text-[#171715] font-medium cursor-pointer shrink-0 disabled:opacity-50"
              >
                停用接口
              </button>
            </div>
          ) : (
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="font-semibold text-slate-800">
                  {localAi?.available
                    ? `已检测到本机免费 Ollama（推荐模型：${localAi.recommendedModel}）`
                    : '未检测到本机运行的 Ollama（可选，完全离线免 Key）'}
                </div>
                <div className="text-slate-500 text-[11px]">
                  {localAi?.available
                    ? `已自动启用免费离线总结，共发现 ${localAi.models.length} 个本地模型。`
                    : '软件默认使用本地离线识别引擎与「复制脱敏说明问 AI」，无需填写任何密钥。'}
                </div>
              </div>
              <button
                type="button"
                onClick={onRefreshLocalAi}
                className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5" /> 重新检测 Ollama
              </button>
            </div>
          )}

          {/* 自定义 OpenAI 兼容接口（仅保留自定义） */}
          <div className="space-y-3">
            <div className="font-semibold text-slate-800">自定义兼容接口（非必需，支持任意 OpenAI 格式或本地 Ollama）</div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-600 font-medium">Base URL</span>
                <input
                  value={aiDraft.baseUrl}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setAiDraft((prev) => ({ ...prev, baseUrl: e.target.value }))}
                  placeholder="粘贴你的 OpenAI 兼容接口地址（默认留空）"
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white font-mono text-slate-800 focus:outline-none focus:border-violet-500"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600 font-medium">模型名称</span>
                <input
                  value={aiDraft.model}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setAiDraft((prev) => ({ ...prev, model: e.target.value }))}
                  placeholder="输入模型名称或点击下方查询模型"
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white font-mono text-slate-800 focus:outline-none focus:border-violet-500"
                />
              </label>
            </div>
            {/opencode\.ai/i.test(aiDraft.baseUrl) && (
              <div className="px-3 py-2 rounded-lg bg-blue-50 border border-blue-200 text-blue-800 text-[11px]">
                已识别 OpenCode Go：请求时会自动附带 <code className="font-mono">x-opencode-session</code> 会话头。模型名称请填写账号实际可用的 ID（例如 <code className="font-mono">glm-5</code>、<code className="font-mono">kimi-k2.5</code>、<code className="font-mono">minimax-m2.5</code>），请勿填 <code className="font-mono">Opencodego</code>。
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-slate-600 font-medium">
                API Key {aiDraft.provider === 'ollama' ? '（本地 Ollama 可留空）' : '（仅保存在本机 config.json，敏感文件绝不上传）'}
              </span>
              <div className="relative">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={aiDraft.apiKey}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setAiDraft((prev) => ({ ...prev, apiKey: e.target.value }))}
                  placeholder={
                    aiDraft.provider === 'ollama'
                      ? '本地模型无需填写'
                      : aiDraft.hasApiKey
                        ? '已保存密钥（留空保持不变，输入新值可覆盖）'
                        : 'sk-...'
                  }
                  className="w-full px-3 py-2 pr-10 rounded-lg border border-slate-200 bg-white font-mono text-slate-800 focus:outline-none focus:border-violet-500"
                />
                <button
                  type="button"
                  aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  title={showKey ? '隐藏' : '显示'}
                >
                  {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleSaveAi}
                disabled={aiSaving}
                className="px-3.5 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white font-semibold cursor-pointer disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {aiSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                保存高级接口配置
              </button>
              <button
                type="button"
                onClick={handleFetchModels}
                disabled={aiFetchingModels}
                className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-medium cursor-pointer disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {aiFetchingModels && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                获取可用模型
              </button>
              <button
                type="button"
                onClick={handleTestAi}
                disabled={aiTesting}
                className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-medium cursor-pointer disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {aiTesting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                测试连接
              </button>
            </div>

            {aiModels.length > 0 && (
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 overflow-hidden">
                <div className="px-3 py-2 border-b border-slate-200 flex items-center justify-between text-[11px] text-slate-500">
                  <span>可用模型（点击直接填入，共 {aiModels.length} 个）</span>
                  <button
                    type="button"
                    onClick={() => setAiModels([])}
                    className="hover:text-slate-800 cursor-pointer"
                  >
                    收起
                  </button>
                </div>
                <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 bg-white">
                  {aiModels.map((m) => {
                    const selected = aiDraft.model.trim() === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          setAiDraft((prev) => ({ ...prev, model: m.id }));
                          setAiFeedback({ ok: true, text: `已选中模型：${m.id}（别忘了点击保存）` });
                        }}
                        className={`w-full px-3.5 py-2 flex items-center justify-between gap-2 text-left transition cursor-pointer ${
                          selected
                            ? 'bg-blue-50 text-blue-800'
                            : 'hover:bg-slate-50 text-slate-800'
                        }`}
                      >
                        <div className="min-w-0 flex items-baseline gap-2">
                          <span className="font-mono font-medium truncate">{m.id}</span>
                          {m.label && (
                            <span className="text-[11px] text-slate-400 truncate">{m.label}</span>
                          )}
                        </div>
                        <span className="text-[11px] shrink-0">
                          {selected ? '当前已选' : '选用'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {aiFeedback && (
              <div
                role="status"
                aria-live="polite"
                className={`px-3 py-2 rounded-lg border ${
                  aiFeedback.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-700'
                }`}
              >
                {aiFeedback.text}
              </div>
            )}
          </div>

          {/* 扫描缓存管理 */}
          <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="font-semibold text-slate-800">扫描缓存管理</div>
              <p className="text-slate-500 mt-0.5 text-[11px]">
                清除快照与日志哈希缓存后立即重新全量检查（不影响你的真实文件）。
              </p>
            </div>
            <button
              onClick={onClearCacheAndRescan}
              className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" /> 清除缓存并强制重扫
            </button>
          </div>
        </div>
      </details>

      {/* 本机工作区探测明细报告弹窗 */}
      {discoveryReport && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setDiscoveryReport(null)}
        >
          <div
            className="max-w-lg w-full bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-slate-900">本机工作区探测报告</h3>
              <p className="text-slate-500">
                检测时间：{new Date(discoveryReport.scannedAt).toLocaleTimeString('zh-CN')} · 以下为各端实际核查来源
              </p>
            </div>

            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {discoveryReport.sources.map((src) => (
                <div key={src.source} className="px-3.5 py-2.5 flex items-center justify-between gap-2 bg-slate-50/70">
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-900">{src.source}</div>
                    <div className="font-mono text-[11px] text-slate-500 truncate">{src.checkedTarget}</div>
                  </div>
                  <div className="text-right shrink-0 text-[11px] text-slate-600">
                    命中 <strong>{src.foundCount}</strong> · 已纳管 <strong>{src.alreadyManagedCount}</strong> · 新增{' '}
                    <strong className={src.newCount > 0 ? 'text-blue-700' : 'text-slate-500'}>
                      {src.newCount}
                    </strong>
                  </div>
                </div>
              ))}
            </div>

            {discoveryReport.candidates.length === 0 ? (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800">
                已全部纳管，没有遗漏的新工作区。
              </div>
            ) : (
              <div className="space-y-2 max-h-48 overflow-y-auto">
                {discoveryReport.candidates.map((c) => {
                  const checked = !uncheckedPaths.has(c.path);
                  return (
                    <label
                      key={c.path}
                      className="flex items-center gap-2.5 p-2.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setUncheckedPaths((prev) => {
                            const next = new Set(prev);
                            if (next.has(c.path)) next.delete(c.path);
                            else next.add(c.path);
                            return next;
                          })
                        }
                        className="w-4 h-4 accent-blue-600"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-slate-900 truncate">{c.label}</div>
                        <div className="font-mono text-[11px] text-slate-500 truncate">{c.path}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                onClick={() => setDiscoveryReport(null)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer"
              >
                关闭
              </button>
              {discoveryReport.candidates.length > 0 && (
                <button
                  onClick={async () => {
                    const selected = discoveryReport.candidates.filter(
                      (c) => !uncheckedPaths.has(c.path),
                    );
                    if (selected.length === 0) return;
                    await onImportDiscovered(selected);
                    setDiscoveryReport(null);
                  }}
                  className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold cursor-pointer"
                >
                  一键导入所选工作区
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
