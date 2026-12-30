import React, { useEffect, useRef, useState } from 'react';
import { Check, FolderPlus, Loader2, X } from 'lucide-react';
import type {
  AgentId,
  AiModelOption,
  AiSummaryConfig,
  AppConfig,
  LocalAiDetection,
  WorkspaceEntryKind,
} from '../shared/types';

type SetupAiMode = 'web' | 'ollama' | 'api';

interface OnboardingSetupModalProps {
  open: boolean;
  config: AppConfig;
  quarantineDir: string;
  localAi: LocalAiDetection | null;
  onClose: (saved: boolean) => void;
  onPickQuarantineDir: () => Promise<void>;
  onAddDirectory: (agent: AgentId, kind?: WorkspaceEntryKind) => Promise<void>;
  onSaveAiConfig: (ai: AiSummaryConfig) => Promise<boolean>;
  onTestAiConfig: (
    ai: AiSummaryConfig,
  ) => Promise<{ ok: boolean; latencyMs?: number; message: string }>;
}

export const OnboardingSetupModal: React.FC<OnboardingSetupModalProps> = ({
  open,
  config,
  quarantineDir,
  localAi,
  onClose,
  onPickQuarantineDir,
  onAddDirectory,
  onSaveAiConfig,
  onTestAiConfig,
}) => {
  const [aiMode, setAiMode] = useState<SetupAiMode>('web');
  const [baseUrl, setBaseUrl] = useState(config.ai?.baseUrl?.trim() || '');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(config.ai?.model?.trim() || '');
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelOptions, setModelOptions] = useState<AiModelOption[]>([]);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      if (config.ai?.enabled) {
        if (config.ai.provider === 'ollama') setAiMode('ollama');
        else setAiMode('api');
      } else if (localAi?.available) {
        setAiMode('ollama');
      } else {
        setAiMode('web');
      }
      setBaseUrl(config.ai?.baseUrl?.trim() || '');
      setApiKey('');
      setModel(config.ai?.model?.trim() || '');
      setModelOptions([]);
      setTestMsg(null);
    }
    wasOpenRef.current = open;
  }, [open, config.ai, localAi?.available]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, saving, onClose]);

  if (!open) return null;

  const currentDrive = /^[a-zA-Z]:/.exec(quarantineDir)?.[0]?.toUpperCase() ?? '';
  const isSystemDrive = currentDrive === 'C:';

  const handleFetchModels = async () => {
    if (!window.agentManager) return;
    setFetchingModels(true);
    setTestMsg(null);
    try {
      const res = await window.agentManager.fetchAiModels({
        enabled: true,
        provider: 'custom',
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        hasApiKey: apiKey.trim().length > 0 ? true : config.ai?.hasApiKey,
        model: model.trim(),
      });
      if (res.ok) {
        setModelOptions(res.models);
        setTestMsg({ ok: true, text: res.message ?? `已获取到 ${res.models.length} 个可用模型` });
        if (!model.trim() && res.models[0]) {
          setModel(res.models[0].id);
        }
      } else {
        setTestMsg({ ok: false, text: res.message ?? '查询模型失败，请检查地址与密钥' });
      }
    } catch {
      setTestMsg({ ok: false, text: '查询模型失败，请检查地址与网络' });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestMsg(null);
    try {
      const res = await onTestAiConfig({
        enabled: true,
        provider: 'custom',
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        hasApiKey: apiKey.trim().length > 0 ? true : config.ai?.hasApiKey,
        model: model.trim(),
      });
      setTestMsg({ ok: res.ok, text: res.message });
    } catch {
      setTestMsg({ ok: false, text: '测试连接失败，请检查地址与网络' });
    } finally {
      setTesting(false);
    }
  };

  const isLocalEndpoint = (url: string) => {
    try {
      const host = new URL(url.trim()).hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch {
      return false;
    }
  };

  const handleSaveAndEnter = async () => {
    setSaving(true);
    setTestMsg(null);
    try {
      if (aiMode === 'ollama') {
        const pickedModel = localAi?.recommendedModel || localAi?.models[0];
        if (!localAi?.available || !pickedModel) {
          setTestMsg({ ok: false, text: '未检测到可用本机 Ollama 模型，请改用其他方式或先启动 Ollama' });
          return;
        }
        const ok = await onSaveAiConfig({
          enabled: true,
          provider: 'ollama',
          baseUrl: localAi.baseUrl,
          apiKey: '',
          hasApiKey: false,
          model: pickedModel,
        });
        if (!ok) {
          setTestMsg({ ok: false, text: '保存本机 Ollama 配置失败，请重试' });
          return;
        }
      } else if (aiMode === 'api') {
        const trimmedUrl = baseUrl.trim();
        const trimmedModel = model.trim();
        if (!trimmedUrl || !trimmedModel) {
          setTestMsg({ ok: false, text: '请先填写 Base URL 与模型名称，或切换为免费网页版' });
          return;
        }
        const isLocal = isLocalEndpoint(trimmedUrl);
        const hasKey = Boolean(apiKey.trim() || config.ai?.hasApiKey);
        if (!isLocal && !hasKey) {
          setTestMsg({ ok: false, text: '远程接口需要填写 API Key，或切换为免费网页版' });
          return;
        }
        const ok = await onSaveAiConfig({
          enabled: true,
          provider: 'custom',
          baseUrl: trimmedUrl,
          apiKey: apiKey.trim(),
          hasApiKey: hasKey,
          model: trimmedModel,
        });
        if (!ok) {
          setTestMsg({ ok: false, text: '保存自定义接口配置失败，请检查地址格式' });
          return;
        }
      } else if (config.ai?.enabled) {
        await onSaveAiConfig({
          ...config.ai,
          enabled: false,
        });
      }
      onClose(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-[#171715]/35 backdrop-blur-[3px] flex items-center justify-center p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-setup-title"
      onClick={() => !saving && onClose(false)}
    >
      <div
        className="w-full max-w-[680px] max-h-[90vh] overflow-y-auto bg-[#FFFFFF] border border-[#C9C9BF] rounded-2xl shadow-[0_22px_60px_rgba(23,23,21,0.24)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div className="px-5 py-4 border-b border-[#E2E2DA] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <img src="./icon.png" alt="Agent Manager" className="w-7 h-7 shrink-0" />
            <div className="min-w-0">
              <h2
                id="onboarding-setup-title"
                className="text-[16.5px] font-semibold text-[#171715] leading-snug"
              >
                首次使用 · 快速开箱设置
              </h2>
              <p className="text-[12.5px] text-[#63635C] mt-0.5 truncate">
                已完成推荐默认设置，确认好即可关窗进入主界面开始使用
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭开箱设置弹窗"
            onClick={() => !saving && onClose(false)}
            className="w-8 h-8 rounded-lg text-[#63635C] hover:bg-[#EFEFE9] hover:text-[#171715] flex items-center justify-center cursor-pointer shrink-0"
          >
            <X className="w-4.5 h-4.5" />
          </button>
        </div>

        {/* 单一结构化设置面板 */}
        <div className="divide-y divide-[#EFEFEA]">
          {/* 1. 安全隔离区存放位置 */}
          <section className="px-5 py-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14.5px] font-semibold text-[#171715]">安全隔离区存放位置</h3>
              <span
                className={`px-2 py-0.5 rounded-full text-[11.5px] font-semibold border ${
                  isSystemDrive
                    ? 'bg-[#FBF3E4] text-[#8A530B] border-[#EAD4AC]'
                    : 'bg-[#ECF6F2] text-[#0D6E4E] border-[#C5E2D7]'
                }`}
              >
                {isSystemDrive ? '建议避开 C 盘' : '非系统盘'}
              </span>
            </div>
            <p className="text-[13px] text-[#4A4A44] leading-relaxed">
              清理出的文件会先移到这里暂存并做 SHA-256 校验。若系统盘空间紧张，建议换到剩余空间更大的盘符。
            </p>
            <div className="px-3 py-2.5 rounded-lg bg-[#F5F5F2] border border-[#E2E2DA] flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[12.5px] text-[#171715] break-all">
                  {quarantineDir || '默认应用数据目录'}
                </div>
                <div
                  className={`text-[12px] mt-0.5 font-medium ${
                    isSystemDrive ? 'text-[#8A530B]' : 'text-[#0D6E4E]'
                  }`}
                >
                  {isSystemDrive
                    ? '当前位于系统盘，建议更换到 D 盘或其他空闲盘符'
                    : '清理文件将独立存放，不占系统盘空间'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void onPickQuarantineDir()}
                className="h-8 px-3 rounded-lg bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[12.5px] font-medium text-[#171715] cursor-pointer shrink-0"
              >
                更换目录…
              </button>
            </div>
          </section>

          {/* 2. 自动扫描范围确认 */}
          <section className="px-5 py-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14.5px] font-semibold text-[#171715]">自动扫描范围确认</h3>
              <span className="text-[12px] text-[#63635C]">零配置全自动发现</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-1.5 text-[13px]">
              {[
                { label: 'DSH 与升级残留', hint: '~/.dsh · *updater*' },
                { label: 'Antigravity 与 CLI', hint: '~/.gemini · AppData' },
                { label: 'Codex 传统与商店版', hint: '~/.codex · Packages' },
                { label: '关联工作区与共用工具', hint: '自动去重 · 源码锁定' },
              ].map((item) => (
                <div
                  key={item.label}
                  className="py-1.5 border-b border-dashed border-[#ECECE6] flex items-center justify-between gap-2"
                >
                  <span className="inline-flex items-center gap-1.5 text-[#171715] font-medium">
                    <Check className="w-3.5 h-3.5 text-[#0D6E4E] shrink-0" />
                    {item.label}
                  </span>
                  <span className="text-[11.5px] text-[#63635C] font-mono">{item.hint}</span>
                </div>
              ))}
            </div>
            <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => void onAddDirectory('shared', 'workspace')}
                className="h-8 px-3 rounded-lg bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[12.5px] font-medium text-[#171715] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                补充自定义目录（可选）
              </button>
              {config.customWorkspaces.length > 0 && (
                <span className="text-[12px] text-[#0D6E4E] font-medium tabular-nums">
                  已额外添加 {config.customWorkspaces.length} 个目录
                </span>
              )}
            </div>
          </section>

          {/* 3. AI 深度解读方式 */}
          <section className="px-5 py-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14.5px] font-semibold text-[#171715]">AI 深度解读方式（可选）</h3>
              <span className="text-[12px] text-[#63635C]">不配也能正常扫描清理</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-1 p-1 rounded-lg bg-[#EFEFE9] border border-[#E2E2DA]">
              {[
                { key: 'web' as const, label: '免费去 DeepSeek 网页问' },
                { key: 'ollama' as const, label: '本机 Ollama（自动检测）' },
                { key: 'api' as const, label: '自定义 API 接口' },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setAiMode(opt.key)}
                  className={`py-2 px-2 rounded-md text-[12.5px] cursor-pointer transition ${
                    aiMode === opt.key
                      ? 'bg-[#FFFFFF] text-[#171715] font-semibold shadow-2xs'
                      : 'text-[#4A4A44] hover:text-[#171715]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {aiMode === 'web' ? (
              <div className="px-3 py-2.5 rounded-lg bg-[#F5F5F2] border border-[#E2E2DA] text-[12.5px] text-[#4A4A44] leading-relaxed">
                <strong className="text-[#171715]">推荐默认方案：</strong>
                零费用、不传任何密钥。在清理明细里点击「去 DeepSeek 免费问」，会自动复制脱敏摘要并打开网页，粘贴即可获得大白话判断。
              </div>
            ) : aiMode === 'ollama' ? (
              <div className="px-3 py-2.5 rounded-lg bg-[#F5F5F2] border border-[#E2E2DA] text-[12.5px] text-[#4A4A44] leading-relaxed">
                {localAi?.available ? (
                  <>
                    <strong className="text-[#0D6E4E]">已检测到本机 Ollama：</strong>
                    <span className="font-mono">{localAi.recommendedModel || localAi.models[0]}</span>
                    （{localAi.baseUrl}），保存后将完全离线运行。
                  </>
                ) : (
                  <>
                    未检测到运行中的本机 Ollama（<span className="font-mono">127.0.0.1:11434</span>）。启动 Ollama 后可在左侧「设置」页一键启用。
                  </>
                )}
              </div>
            ) : (
              <div className="space-y-2.5 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="sm:col-span-2">
                    <label className="block text-[12px] font-semibold text-[#4A4A44] mb-1">
                      Base URL（OpenAI 兼容接口）
                    </label>
                    <input
                      type="text"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="粘贴你的 OpenAI 兼容接口地址（默认留空）"
                      className="w-full h-9 px-2.5 rounded-lg border border-[#C9C9BF] font-mono text-[12.5px] text-[#171715] bg-white focus:outline-none focus:border-[#1A1A18]"
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] font-semibold text-[#4A4A44] mb-1">
                      API Key（仅保存在本机）
                    </label>
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={config.ai?.hasApiKey ? '已保存，留空保持不变' : '仅保存在本机'}
                      className="w-full h-9 px-2.5 rounded-lg border border-[#C9C9BF] font-mono text-[12.5px] text-[#171715] bg-white focus:outline-none focus:border-[#1A1A18]"
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] font-semibold text-[#4A4A44] mb-1">
                      模型名称
                    </label>
                    <input
                      type="text"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="输入或点击下方查询模型"
                      className="w-full h-9 px-2.5 rounded-lg border border-[#C9C9BF] font-mono text-[12.5px] text-[#171715] bg-white focus:outline-none focus:border-[#1A1A18]"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12px] text-[#63635C]">
                    {testMsg ? (
                      <span className={testMsg.ok ? 'text-[#0D6E4E]' : 'text-[#9F2222]'}>
                        {testMsg.text}
                      </span>
                    ) : (
                      '用于大白话清理结论与 AI 资产根因查探。'
                    )}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={fetchingModels || !baseUrl.trim()}
                      onClick={() => void handleFetchModels()}
                      className="h-8 px-3 rounded-lg bg-[#FFFFFF] border border-[#0D6E4E] text-[#0D6E4E] hover:bg-[#ECF6F2] text-[12.5px] font-semibold cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5"
                    >
                      {fetchingModels && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      查询模型
                    </button>
                    <button
                      type="button"
                      disabled={testing || !baseUrl.trim() || !model.trim()}
                      onClick={() => void handleTest()}
                      className="h-8 px-3 rounded-lg bg-[#FFFFFF] border border-[#C9C9BF] hover:bg-[#EFEFE9] text-[12.5px] font-medium text-[#171715] cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5"
                    >
                      {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      测试连接
                    </button>
                  </div>
                </div>
                {modelOptions.length > 0 && (
                  <div className="rounded-lg border border-[#E2E2DA] bg-white overflow-hidden">
                    <div className="px-3 py-1.5 bg-[#F7F7F5] border-b border-[#E2E2DA] flex items-center justify-between text-[11.5px] text-[#63635C]">
                      <span>可用模型（点击填入模型名称，共 {modelOptions.length} 个）</span>
                      <button
                        type="button"
                        onClick={() => setModelOptions([])}
                        className="hover:text-[#171715] cursor-pointer"
                      >
                        收起
                      </button>
                    </div>
                    <div className="max-h-36 overflow-y-auto divide-y divide-[#EFEFEA]">
                      {modelOptions.map((m) => {
                        const selected = model.trim() === m.id;
                        return (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => {
                              setModel(m.id);
                              setTestMsg({ ok: true, text: `已选中模型：${m.id}` });
                            }}
                            className={`w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-[12px] cursor-pointer transition ${
                              selected
                                ? 'bg-[#ECF6F2] text-[#0D6E4E] font-semibold'
                                : 'hover:bg-[#FAF9F6] text-[#171715]'
                            }`}
                          >
                            <span className="font-mono truncate">{m.id}</span>
                            <span className="text-[11px] shrink-0">
                              {selected ? '当前已选' : '选用'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        {/* 底栏 */}
        <div className="px-5 py-3.5 bg-[#FAF9F6] border-t border-[#E2E2DA] flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            disabled={saving}
            onClick={() => onClose(false)}
            className="px-2.5 py-1.5 rounded-lg text-[13px] font-medium text-[#4A4A44] hover:bg-[#EFEFE9] hover:text-[#171715] cursor-pointer"
          >
            跳过，按默认使用
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSaveAndEnter()}
            className="h-10 px-5 rounded-lg bg-[#0D6E4E] hover:bg-[#0A5A3F] text-white text-[13.5px] font-semibold cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            保存设置并进入主界面
          </button>
        </div>
      </div>
    </div>
  );
};
