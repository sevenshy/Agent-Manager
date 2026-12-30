import React, { useMemo, useRef, useState } from 'react';
import { Copy, Trash2 } from 'lucide-react';
import type {
  NetworkAuditConfig,
  NetworkAuditProgressEvent,
  NetworkAuditResult,
  NetworkBurstSample,
  NetworkHeartbeatSample,
  NetworkIntensity,
  NetworkPresetTemplate,
  NetworkProxyMode,
  NetworkTargetPreset,
} from '../shared/types';

interface NetworkAuditViewProps {
  config: NetworkAuditConfig;
  onChangeConfig: (next: NetworkAuditConfig) => void;
  presets: NetworkPresetTemplate[];
  onSavePreset: (name: string) => Promise<void>;
  onDeletePreset: (id: string) => Promise<void>;
  running: boolean;
  progress: NetworkAuditProgressEvent | null;
  result: NetworkAuditResult | null;
  history: NetworkAuditResult[];
  onStart: () => void;
  onCancel: () => void;
  onDeleteHistory: (id: string) => void;
  onClearHistory: () => void;
  onCopyMarkdown: (res: NetworkAuditResult) => void;
  onNotify: (msg: string) => void;
}

const TARGET_OPTIONS: Array<{ value: NetworkTargetPreset; label: string }> = [
  { value: 'gemini', label: 'Gemini / Antigravity' },
  { value: 'openai', label: 'ChatGPT / Codex' },
  { value: 'claude', label: 'Claude' },
  { value: 'github', label: 'GitHub' },
  { value: 'custom', label: '其他网站…' },
];

const REGION_OPTIONS = [
  { value: 'JP', label: '日本' },
  { value: 'US', label: '美国' },
  { value: 'SG', label: '新加坡' },
  { value: 'TW', label: '台湾' },
  { value: 'GB', label: '英国' },
  { value: 'NON_CN_HK', label: '非中国大陆和香港' },
];

const INTENSITY_OPTIONS: Array<{ value: NetworkIntensity; label: string; burst: number; sec: number }> = [
  { value: 'quick', label: '快速 15 秒', burst: 10, sec: 15 },
  { value: 'standard', label: '标准 60 秒', burst: 20, sec: 60 },
  { value: 'deep', label: '深度 3 分钟', burst: 30, sec: 180 },
];

function getDefaultGreenLatency(region: string): number {
  const code = region.trim().toUpperCase();
  if (code === 'JP' || code === 'SG' || code === 'TW') return 350;
  return 550;
}

const LatencyLineChart: React.FC<{
  samples: NetworkBurstSample[];
  thresholdMs: number;
  p95Ms?: number;
  highTailSpike?: boolean;
}> = ({ samples, thresholdMs, p95Ms, highTailSpike }) => {
  if (samples.length === 0) {
    return (
      <div className="h-[116px] flex items-center justify-center text-xs text-slate-400">
        等待测速采样…
      </div>
    );
  }
  const width = 760;
  const height = 116;
  const okSamples = samples.filter((s) => s.ok);
  const maxVal = Math.max(
    thresholdMs * 1.25,
    p95Ms && highTailSpike ? p95Ms * 1.15 : 0,
    ...okSamples.map((s) => s.latencyMs),
    200,
  );
  const stepX = samples.length > 1 ? width / (samples.length - 1) : width;
  const toY = (ms: number) => Math.max(8, Math.min(height - 6, height - (ms / maxVal) * (height - 14)));
  const thresholdY = toY(thresholdMs);
  const p95Y = p95Ms && p95Ms > 0 ? toY(p95Ms) : null;

  const pts = samples.map((s, idx) => {
    const x = samples.length === 1 ? width / 2 : idx * stepX;
    const y = s.ok ? toY(s.latencyMs) : height - 6;
    return { x, y, s };
  });
  const lineStr = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaStr = `M${pts[0].x.toFixed(1)},${height} ${pts.map((p) => `L${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')} L${pts[pts.length - 1].x.toFixed(1)},${height} Z`;
  const allFailed = okSamples.length === 0;
  const strokeColor = allFailed ? '#9F2222' : highTailSpike ? '#8A530B' : '#0F6B4B';

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-[116px] block">
      <defs>
        <linearGradient id="amLatGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={strokeColor} stopOpacity="0.14" />
          <stop offset="100%" stopColor={strokeColor} stopOpacity="0" />
        </linearGradient>
      </defs>
      <line
        x1="0"
        y1={thresholdY}
        x2={width}
        y2={thresholdY}
        stroke="#C4E0D2"
        strokeDasharray="4 4"
      />
      {highTailSpike && p95Y !== null && (
        <>
          <line
            x1="0"
            y1={p95Y}
            x2={width}
            y2={p95Y}
            stroke="#E5B66E"
            strokeDasharray="5 4"
          />
          <text x="4" y={Math.max(11, p95Y - 4)} fontSize="10" fill="#8A530B">
            P95 = {p95Ms}ms
          </text>
        </>
      )}
      {!allFailed && <path d={areaStr} fill="url(#amLatGrad)" />}
      <polyline
        points={lineStr}
        fill="none"
        stroke={strokeColor}
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {pts.map((p) =>
        p.s.ok ? null : (
          <g key={p.s.index}>
            <circle cx={p.x} cy={p.y} r="4" fill="#9F2222" />
            {(p.s.statusCode === 429 || p.s.statusCode === 403) && (
              <text
                x={p.x}
                y={Math.max(12, p.y - 8)}
                textAnchor="middle"
                fontSize="10"
                fill="#9F2222"
              >
                {p.s.statusCode}
              </text>
            )}
          </g>
        ),
      )}
    </svg>
  );
};

const HeartbeatBarTimeline: React.FC<{ samples: NetworkHeartbeatSample[] }> = ({ samples }) => {
  if (samples.length === 0) {
    return (
      <div className="h-[26px] flex items-center text-xs text-slate-400">
        等待长连接心跳…
      </div>
    );
  }
  return (
    <div className="flex gap-[3px] h-[26px]">
      {samples.map((s) => {
        const timeStr = new Date(s.ts).toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        const color =
          s.kind === 'tls_drop'
            ? 'bg-rose-600'
            : s.kind === 'graceful_reconnect'
              ? 'bg-sky-400'
              : 'bg-emerald-500';
        const title =
          s.kind === 'tls_drop'
            ? `${timeStr} · 中途掉线重连 · ${s.error || '连接断开'}`
            : s.kind === 'graceful_reconnect'
              ? `${timeStr} · 服务端正常轮换（${s.rttMs}ms）`
              : `${timeStr} · 保持正常（${s.rttMs}ms）`;
        return (
          <div
            key={s.index}
            title={`#${s.index} ${title}`}
            className={`flex-1 min-w-[3px] rounded-[2px] ${color} transition-transform hover:scale-y-125 cursor-help`}
          />
        );
      })}
    </div>
  );
};

export const NetworkAuditView: React.FC<NetworkAuditViewProps> = ({
  config,
  onChangeConfig,
  presets,
  onSavePreset,
  onDeletePreset,
  running,
  progress,
  result,
  history,
  onStart,
  onCancel,
  onDeleteHistory,
  onClearHistory,
  onCopyMarkdown,
  onNotify,
}) => {
  const [moreOpen, setMoreOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const customSiteInputRef = useRef<HTMLInputElement | null>(null);

  const displayBursts = running
    ? progress?.burstSamples ?? []
    : result?.burstStats.samples ?? [];
  const displayBeats = running
    ? progress?.heartbeatSamples ?? []
    : result?.keepAliveStats.samples ?? [];

  const avgMs = running
    ? progress?.partialMetrics?.avgMs ?? 0
    : result?.burstStats.avgMs ?? 0;
  const p95Ms = running
    ? progress?.partialMetrics?.p95Ms ?? 0
    : result?.burstStats.p95Ms ?? 0;
  const jitterMs = running
    ? progress?.partialMetrics?.jitterMs ?? 0
    : result?.burstStats.jitterMs ?? 0;
  const failRatePct = running
    ? progress?.partialMetrics?.failRatePct ?? 0
    : result?.burstStats.failRatePct ?? 0;
  const dropCount = running
    ? progress?.partialMetrics?.realTlsDrops ?? 0
    : result?.keepAliveStats.realTlsDrops ?? 0;
  const rateLimitedCount = running ? 0 : result?.burstStats.rateLimitedCount ?? 0;
  const forbiddenCount = running ? 0 : result?.burstStats.forbiddenCount ?? 0;
  const riskBlockCount = running
    ? progress?.partialMetrics?.riskBlockCount ?? 0
    : rateLimitedCount + forbiddenCount;
  const highTailSpike = !running && Boolean(result?.burstStats.highTailSpike);
  const highJitter = !running && Boolean(result?.burstStats.highJitter);
  const dlSpeed = !running ? result?.downloadSpeed : undefined;
  const liveDlMbps = running ? progress?.partialMetrics?.downloadMbps : undefined;
  const liveDlMBps = running ? progress?.partialMetrics?.downloadMBps : undefined;
  const verdictReasons = !running ? result?.verdictReasons ?? [] : [];

  const comparedPair = useMemo(() => {
    if (compareIds.length !== 2) return null;
    const a = history.find((h) => h.id === compareIds[0]);
    const b = history.find((h) => h.id === compareIds[1]);
    if (!a || !b) return null;
    return [a, b] as const;
  }, [compareIds, history]);

  const toggleCompare = (id: string) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 2) return [prev[1], id];
      return [...prev, id];
    });
  };

  const gradeColor = !result
    ? 'text-slate-900'
    : result.overallGrade === 'good'
      ? 'text-emerald-700'
      : result.overallGrade === 'warn'
        ? 'text-amber-700'
        : 'text-rose-700';

  const heroTitle = running
    ? `${progress?.stepName ?? '正在测速…'}（${progress?.percent ?? 0}%）`
    : result
      ? result.overallLabel
      : '准备就绪';

  const heroPrefix =
    !running && result?.config.nodeLabel ? `${result.config.nodeLabel} · ` : '';

  const handleTargetChange = (val: NetworkTargetPreset) => {
    onChangeConfig({ ...config, targetPreset: val });
    if (val === 'custom') {
      setMoreOpen(true);
      setTimeout(() => customSiteInputRef.current?.focus(), 60);
    }
  };

  const handleSaveCurrent = async () => {
    const label = (config.nodeLabel || '').trim() || `${config.expectedRegion} ${config.targetPreset}`;
    await onSavePreset(label);
  };

  return (
    <div className="min-h-full bg-[#F7F7F5]">
      <div className="max-w-[920px] mx-auto px-8 pt-10 pb-16">
        {/* 安静聚焦的标题区 */}
        <header className="flex flex-wrap items-end justify-between gap-6 mb-7">
          <div className="min-w-0 flex-1">
            <h1 className="text-[24px] font-semibold tracking-tight text-[#141413] leading-tight">
              {heroPrefix}
              <span className={running ? 'text-[#141413]' : gradeColor}>{heroTitle}</span>
            </h1>
            <p className="text-[13px] text-[#76766F] mt-1.5 flex flex-wrap items-center gap-2">
              {running ? (
                <span>正在实测连通性、延迟、下载速度与长连接保持情况，切换其他页面不会中断。</span>
              ) : result ? (
                <>
                  <span>
                    {result.proxyTopology.effectiveRoute} · 出口 {result.exitIp.countryCode}（
                    {result.exitIp.maskedIp}）
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[11.5px] font-medium bg-[#F2F2EE] border border-[#E5E5DF] text-[#52524D]">
                    {result.isPeakHour
                      ? '20:00–23:00 晚高峰实测'
                      : '非晚高峰 · 建议 20:00–23:00 复测'}
                  </span>
                </>
              ) : (
                <span>选择想测的软件和地区，点右侧按钮即可开始（纯只读，不会改动你的代理）。</span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            {running ? (
              <button
                type="button"
                onClick={onCancel}
                className="h-9 px-5 rounded-lg bg-[#9F2222] hover:bg-[#821B1B] text-white text-[13px] font-medium cursor-pointer"
              >
                停止
              </button>
            ) : (
              <button
                type="button"
                onClick={onStart}
                className="h-9 px-5 rounded-lg bg-[#1A1A18] hover:bg-[#2E2E2A] text-white text-[13px] font-medium cursor-pointer"
              >
                开始测速
              </button>
            )}
          </div>
        </header>

        {/* 全大白话常驻一行配置条 */}
        <div className="rounded-xl bg-[#FFFFFF] border border-[#E5E5DF] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 mb-6 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">测哪个</span>
            <select
              value={config.targetPreset}
              disabled={running}
              onChange={(e) => handleTargetChange(e.target.value as NetworkTargetPreset)}
              className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white text-slate-800 text-[12.5px]"
            >
              {TARGET_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>

            <span className="text-xs text-slate-500 ml-1">希望出口在</span>
            <select
              value={config.expectedRegion}
              disabled={running}
              onChange={(e) =>
                onChangeConfig({
                  ...config,
                  expectedRegion: e.target.value,
                  greenLatencyMs: getDefaultGreenLatency(e.target.value),
                })
              }
              className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white text-slate-800 text-[12.5px]"
            >
              {REGION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>

            <span className="text-xs text-slate-500 ml-1">测多久</span>
            <select
              value={config.intensity}
              disabled={running}
              onChange={(e) => {
                const v = e.target.value as NetworkIntensity;
                const meta = INTENSITY_OPTIONS.find((x) => x.value === v);
                onChangeConfig({
                  ...config,
                  intensity: v,
                  burstCount: meta?.burst ?? config.burstCount,
                  keepAliveSeconds: meta?.sec ?? config.keepAliveSeconds,
                });
              }}
              className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white text-slate-800 text-[12.5px]"
            >
              {INTENSITY_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={() => setMoreOpen((v) => !v)}
            className="text-xs text-blue-600 hover:underline cursor-pointer"
          >
            {moreOpen ? '收起设置 ▴' : '更多设置 ▾'}
          </button>
        </div>

        {/* 展开的全大白话更多设置 */}
        {moreOpen && (
          <div className="mb-8 -mt-3 rounded-xl border border-slate-200 bg-white p-5 space-y-4 text-[13px]">
            {presets.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pb-3 border-b border-slate-100">
                <span className="text-xs text-slate-400">常用方案：</span>
                {presets.map((p) => (
                  <span
                    key={p.id}
                    className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 overflow-hidden text-xs"
                  >
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => {
                        const r = p.config.expectedRegion ?? config.expectedRegion;
                        const inten = p.config.intensity ?? config.intensity;
                        const meta = INTENSITY_OPTIONS.find((x) => x.value === inten);
                        onChangeConfig({
                          ...config,
                          ...p.config,
                          expectedRegion: r,
                          intensity: inten,
                          burstCount: p.config.burstCount ?? meta?.burst ?? config.burstCount,
                          keepAliveSeconds: p.config.keepAliveSeconds ?? meta?.sec ?? config.keepAliveSeconds,
                          greenLatencyMs: p.config.greenLatencyMs ?? getDefaultGreenLatency(r),
                        });
                        onNotify(`已套用方案：${p.name}`);
                      }}
                      className="px-2.5 py-1 text-slate-700 hover:bg-white cursor-pointer"
                    >
                      {p.name}
                    </button>
                    {!p.builtin && (
                      <button
                        type="button"
                        onClick={() => onDeletePreset(p.id)}
                        className="px-1.5 py-1 text-slate-400 hover:text-rose-600 cursor-pointer border-l border-slate-200"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {config.targetPreset === 'custom' && (
                <label className="space-y-1 md:col-span-2">
                  <span className="text-xs text-slate-500">想测的其他网站地址</span>
                  <input
                    ref={customSiteInputRef}
                    value={config.customUrl ?? ''}
                    disabled={running}
                    placeholder="例如：https://www.youtube.com"
                    onChange={(e) =>
                      onChangeConfig({ ...config, customUrl: e.target.value, customHostPort: '' })
                    }
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 text-[13px]"
                  />
                  <span className="block text-[11.5px] text-slate-400">
                    软件会自动检测打开速度和保持连接，不需要手动填端口。
                  </span>
                </label>
              )}

              <label className="space-y-1">
                <span className="text-xs text-slate-500">给这次测速起个名字（方便以后对比）</span>
                <input
                  value={config.nodeLabel ?? ''}
                  disabled={running}
                  placeholder="例如：东京晚高峰"
                  onChange={(e) => onChangeConfig({ ...config, nodeLabel: e.target.value })}
                  className="w-full h-9 px-3 rounded-lg border border-slate-200 text-[13px]"
                />
              </label>

              <label className="space-y-1">
                <span className="text-xs text-slate-500">怎么联网</span>
                <select
                  value={config.proxyMode}
                  disabled={running}
                  onChange={(e) =>
                    onChangeConfig({ ...config, proxyMode: e.target.value as NetworkProxyMode })
                  }
                  className="w-full h-9 px-2.5 rounded-lg border border-slate-200 bg-white text-[13px]"
                >
                  <option value="auto">自动识别（推荐）</option>
                  <option value="custom">手动填本地代理端口（如 127.0.0.1:7897）</option>
                  <option value="direct">不用代理直连</option>
                </select>
              </label>

              {config.proxyMode === 'custom' && (
                <label className="space-y-1">
                  <span className="text-xs text-slate-500">本地代理地址</span>
                  <input
                    value={config.customProxyUrl ?? ''}
                    disabled={running}
                    placeholder="127.0.0.1:7897"
                    onChange={(e) => onChangeConfig({ ...config, customProxyUrl: e.target.value })}
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 font-mono text-[13px]"
                  />
                </label>
              )}

              <label className="space-y-1">
                <span className="text-xs text-slate-500">多少延迟算快（毫秒）</span>
                <input
                  type="number"
                  min={50}
                  max={5000}
                  value={config.greenLatencyMs}
                  disabled={running}
                  onChange={(e) =>
                    onChangeConfig({ ...config, greenLatencyMs: Number(e.target.value) || 350 })
                  }
                  className="w-full h-9 px-3 rounded-lg border border-slate-200 font-mono text-[13px]"
                />
                <span className="block text-[11.5px] text-slate-400">
                  日本 / 新加坡一般填 350，美国一般填 550。
                </span>
              </label>
            </div>

            <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
              <div className="flex flex-wrap items-center gap-5">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.enableLocalBaseline}
                    disabled={running}
                    onChange={(e) =>
                      onChangeConfig({ ...config, enableLocalBaseline: e.target.checked })
                    }
                    className="accent-slate-900"
                  />
                  同时测一下自家宽带稳不稳
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.maskIpInUi}
                    disabled={running}
                    onChange={(e) => onChangeConfig({ ...config, maskIpInUi: e.target.checked })}
                    className="accent-slate-900"
                  />
                  界面隐藏真实 IP（历史和报告始终隐藏）
                </label>
              </div>
              <button
                type="button"
                onClick={handleSaveCurrent}
                className="h-8 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-medium cursor-pointer"
              >
                存成常用方案
              </button>
            </div>
          </div>
        )}

        {/* 4 列核心实测指标卡 */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 p-5 rounded-xl bg-[#FFFFFF] border border-[#E5E5DF] mb-4">
          <div>
            <div className="text-[32px] font-semibold tracking-tight leading-none tabular-nums text-[#141413]">
              {running || result ? avgMs : '—'}
              {(running || result) && (
                <span className="text-[13.5px] font-medium text-[#76766F] ml-1">ms</span>
              )}
            </div>
            <div className="text-[12.5px] font-semibold text-[#52524D] mt-2">平均延迟</div>
            <div
              className={`text-[11.5px] mt-0.5 tabular-nums ${
                highTailSpike || highJitter
                  ? 'text-[#8A530B] font-medium'
                  : 'text-[#76766F]'
              }`}
            >
              {running || result
                ? `P95 ${p95Ms}ms${highTailSpike ? ' 尖刺' : ''} · 抖动 ${jitterMs}ms`
                : '含 P95 与抖动监控'}
            </div>
          </div>

          <div>
            <div
              className={`text-[32px] font-semibold tracking-tight leading-none tabular-nums ${
                dlSpeed
                  ? !dlSpeed.ok
                    ? 'text-[#8A530B]'
                    : dlSpeed.light === 'green'
                      ? 'text-[#0F6B4B]'
                      : dlSpeed.light === 'yellow'
                        ? 'text-[#8A530B]'
                        : 'text-[#9F2222]'
                  : 'text-[#141413]'
              }`}
            >
              {running && typeof liveDlMbps === 'number'
                ? liveDlMbps.toFixed(1)
                : dlSpeed
                  ? dlSpeed.ok
                    ? dlSpeed.speedMbps.toFixed(1)
                    : '失败'
                  : '—'}
              {((running && typeof liveDlMbps === 'number') || dlSpeed?.ok) && (
                <span className="text-[13.5px] font-medium text-[#76766F] ml-1">Mbps</span>
              )}
            </div>
            <div className="text-[12.5px] font-semibold text-[#52524D] mt-2">下载速度（内存流）</div>
            <div className="text-[11.5px] text-[#76766F] mt-0.5 tabular-nums truncate">
              {running && typeof liveDlMBps === 'number'
                ? `${liveDlMBps.toFixed(2)} MB/s · 不落盘`
                : dlSpeed
                  ? dlSpeed.ok
                    ? `${dlSpeed.speedMBps.toFixed(2)} MB/s · 2MB 不落盘`
                    : dlSpeed.error ?? '测速节点不可达'
                  : running
                    ? '等待下载测速…'
                    : '2MB 内存流不落盘'}
            </div>
          </div>

          <div>
            <div
              className={`text-[32px] font-semibold tracking-tight leading-none tabular-nums ${
                !(running || result)
                  ? 'text-[#141413]'
                  : failRatePct === 0 && riskBlockCount === 0
                    ? 'text-[#0F6B4B]'
                    : failRatePct < 10 && riskBlockCount === 0
                      ? 'text-[#8A530B]'
                      : 'text-[#9F2222]'
              }`}
            >
              {running || result ? failRatePct : '—'}
              {(running || result) && (
                <span className="text-[13.5px] font-medium text-[#76766F] ml-0.5">%</span>
              )}
            </div>
            <div className="text-[12.5px] font-semibold text-[#52524D] mt-2">失败与风控</div>
            <div
              className={`text-[11.5px] mt-0.5 tabular-nums ${
                riskBlockCount > 0 ? 'text-[#9F2222] font-medium' : 'text-[#76766F]'
              }`}
            >
              {running || result
                ? riskBlockCount > 0
                  ? running
                    ? `含 403/429 风控 ${riskBlockCount} 次`
                    : `429 ${rateLimitedCount} 次 · 403 ${forbiddenCount} 次`
                  : '无 403/429 风控'
                : '严格计入 403/429'}
            </div>
          </div>

          <div>
            <div
              className={`text-[32px] font-semibold tracking-tight leading-none tabular-nums ${
                !(running || result)
                  ? 'text-[#141413]'
                  : dropCount === 0
                    ? 'text-[#0F6B4B]'
                    : dropCount === 1
                      ? 'text-[#8A530B]'
                      : 'text-[#9F2222]'
              }`}
            >
              {running || result ? dropCount : '—'}
              {(running || result) && (
                <span className="text-[13.5px] font-medium text-[#76766F] ml-1">次</span>
              )}
            </div>
            <div className="text-[12.5px] font-semibold text-[#52524D] mt-2">长连接掉线</div>
            <div className="text-[11.5px] text-[#76766F] mt-0.5 tabular-nums">
              {displayBeats.length > 0
                ? `${displayBeats.filter((b) => b.ok).length}/${displayBeats.length} 次心跳正常`
                : '尚未开始心跳'}
            </div>
          </div>
        </div>

        {/* 透明判定依据条 */}
        {!running && result && verdictReasons.length > 0 && (
          <div
            className={`mb-5 rounded-xl border px-4 py-3 text-[12.5px] leading-relaxed ${
              result.overallGrade === 'bad'
                ? 'bg-[#FBECEC] border-[#E7BABA] text-[#7D1A1A]'
                : 'bg-[#FBF3E4] border-[#ECD8B5] text-[#6E4108]'
            }`}
          >
            <div className="font-semibold mb-1">为何本次未判为「可用」？（判定依据）</div>
            <ul className="list-disc pl-5 space-y-0.5">
              {verdictReasons.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
          </div>
        )}
        {!running && result && verdictReasons.length === 0 && result.overallGrade === 'good' && (
          <div className="mb-5 rounded-xl border border-[#C4E0D2] bg-[#EBF5F0] px-4 py-2.5 text-[12.5px] text-[#0B533A]">
            <strong>时段提醒：</strong>
            {result.isPeakHour
              ? '本次晚高峰各项实测指标均达标，节点表现仍可能随线路波动变化。'
              : '当前为非晚高峰时段，本次指标良好仅供参考；建议在 20:00–23:00 晚高峰再复测一次。'}
          </div>
        )}

        {/* 平滑折线图 */}
        <div className="p-4 rounded-xl bg-[#FFFFFF] border border-[#E5E5DF] mb-4">
          <div className="flex flex-wrap justify-between gap-2 text-[12.5px] text-[#52524D] mb-3">
            <span>连续测速延迟变化（复用连接真实 RTT）</span>
            <span className="font-mono text-[11.5px] text-[#76766F] tabular-nums">
              {result && !running
                ? `中位 ${result.burstStats.p50Ms}ms · P95 ${result.burstStats.p95Ms}ms · 绿灯线 ${config.greenLatencyMs}ms`
                : `绿灯线 ${config.greenLatencyMs}ms`}
            </span>
          </div>
          <LatencyLineChart
            samples={displayBursts}
            thresholdMs={config.greenLatencyMs}
            p95Ms={p95Ms}
            highTailSpike={highTailSpike}
          />
        </div>

        {/* 无边框 60 格细绿条长连接时间轴 */}
        <div className="py-5 border-t border-slate-100">
          <div className="flex justify-between text-[12.5px] text-slate-500 mb-3">
            <span>保持连接稳定性（有没有中途断开）</span>
            <span className="font-mono text-slate-400">
              {displayBeats.length > 0
                ? `${displayBeats.filter((b) => b.ok).length} / ${displayBeats.length} 次心跳正常`
                : '尚未开始'}
            </span>
          </div>
          <HeartbeatBarTimeline samples={displayBeats} />
          <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-2">
            <span>开始</span>
            <span>结束</span>
          </div>
        </div>

        {/* 底部折叠：6 项明细 + 历史对比 + 导出报告 */}
        <button
          type="button"
          onClick={() => setDetailOpen((v) => !v)}
          className="mt-6 w-full px-4 py-3.5 rounded-xl bg-slate-50 hover:bg-slate-100 transition flex items-center justify-between text-[13px] text-slate-600 cursor-pointer"
        >
          <span>
            {result
              ? `完整 ${result.cards.length} 项结果 · 历史记录（${history.length} 条）与导出报告`
              : `历史记录（${history.length} 条）`}
          </span>
          <span>{detailOpen ? '收起 ▴' : '展开 ›'}</span>
        </button>

        {detailOpen && (
          <div className="mt-3 rounded-xl border border-slate-200 p-5 space-y-5 text-[13px]">
            {result && (
              <div className="space-y-1 divide-y divide-slate-100">
                <div className="pb-2 flex items-center justify-between">
                  <span className="font-semibold text-slate-900">本次完整结果</span>
                  <button
                    type="button"
                    onClick={() => onCopyMarkdown(result)}
                    className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" /> 复制脱敏报告
                  </button>
                </div>
                {result.cards.map((c) => (
                  <div key={c.id} className="py-2.5 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-slate-800">{c.title}</div>
                      <div className="text-xs text-slate-400 mt-0.5">{c.detail}</div>
                    </div>
                    <span
                      className={`text-xs font-medium shrink-0 ${
                        c.light === 'green'
                          ? 'text-emerald-700'
                          : c.light === 'yellow'
                            ? 'text-amber-700'
                            : 'text-rose-700'
                      }`}
                    >
                      {c.headline}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {comparedPair && (
              <div className="rounded-lg bg-slate-50 p-4 overflow-x-auto">
                <div className="text-xs font-semibold text-slate-700 mb-2">两次测速并排对比</div>
                <table className="w-full text-xs text-left">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-400">
                      <th className="py-1.5 pr-4">指标</th>
                      <th className="py-1.5 pr-4">
                        {comparedPair[0].config.nodeLabel ||
                          new Date(comparedPair[0].startedAt).toLocaleTimeString('zh-CN')}
                      </th>
                      <th className="py-1.5">
                        {comparedPair[1].config.nodeLabel ||
                          new Date(comparedPair[1].startedAt).toLocaleTimeString('zh-CN')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/70 font-mono text-slate-700">
                    <tr>
                      <td className="py-1.5 pr-4 font-sans">平均延迟</td>
                      <td className="py-1.5 pr-4">{comparedPair[0].burstStats.avgMs} ms</td>
                      <td className="py-1.5">{comparedPair[1].burstStats.avgMs} ms</td>
                    </tr>
                    <tr>
                      <td className="py-1.5 pr-4 font-sans">请求失败率</td>
                      <td className="py-1.5 pr-4">{comparedPair[0].burstStats.failRatePct}%</td>
                      <td className="py-1.5">{comparedPair[1].burstStats.failRatePct}%</td>
                    </tr>
                    <tr>
                      <td className="py-1.5 pr-4 font-sans">中途掉线</td>
                      <td className="py-1.5 pr-4">{comparedPair[0].keepAliveStats.realTlsDrops} 次</td>
                      <td className="py-1.5">{comparedPair[1].keepAliveStats.realTlsDrops} 次</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            <div className="space-y-1">
              <div className="flex items-center justify-between pb-1">
                <span className="font-semibold text-slate-900">历史记录（勾两条可对比）</span>
                {history.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCompareIds([]);
                      onClearHistory();
                    }}
                    className="text-xs text-slate-400 hover:text-rose-600 cursor-pointer"
                  >
                    清空
                  </button>
                )}
              </div>
              {history.length === 0 ? (
                <div className="py-4 text-xs text-slate-400">暂无历史记录。</div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {history.map((h) => (
                    <div key={h.id} className="py-2 flex items-center justify-between gap-3 text-xs">
                      <label className="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={compareIds.includes(h.id)}
                          onChange={() => toggleCompare(h.id)}
                          className="accent-slate-900"
                        />
                        <span className="text-slate-800 truncate">
                          {h.config.nodeLabel || h.exitIp.countryCode}
                          <span className="text-slate-400 ml-2 font-mono">
                            {h.burstStats.avgMs}ms · 失败 {h.burstStats.failRatePct}% · 掉线 {h.keepAliveStats.realTlsDrops} 次
                          </span>
                        </span>
                      </label>
                      <button
                        type="button"
                        onClick={() => onDeleteHistory(h.id)}
                        className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
