import crypto from 'node:crypto';
import dns from 'node:dns';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import type {
  NetworkAuditConfig,
  NetworkAuditProgressEvent,
  NetworkAuditResult,
  NetworkBurstSample,
  NetworkBurstStats,
  NetworkDnsIpv6Check,
  NetworkDownloadSpeedStats,
  NetworkExitIpInfo,
  NetworkHeartbeatSample,
  NetworkIntensity,
  NetworkKeepAliveStats,
  NetworkLocalBaseline,
  NetworkOverallGrade,
  NetworkPresetTemplate,
  NetworkProxyTopology,
  NetworkScoreCard,
  NetworkTargetCheckItem,
  NetworkTargetPreset,
  TrafficLight,
} from '../../src/shared/types';
import { getAppDataDir } from './configStore';

const execFileAsync = promisify(execFile);

const HISTORY_LIMIT = 20;
const PROGRESS_THROTTLE_MS = 140;

const TARGET_PRESET_MAP: Record<
  Exclude<NetworkTargetPreset, 'custom'>,
  { label: string; urls: string[]; keepAliveHost: string; keepAlivePort: number }
> = {
  gemini: {
    label: 'Google / Gemini / Antigravity',
    urls: ['https://gemini.google.com', 'https://www.google.com'],
    keepAliveHost: 'gemini.google.com',
    keepAlivePort: 443,
  },
  openai: {
    label: 'OpenAI / ChatGPT / Codex',
    urls: ['https://chatgpt.com', 'https://api.openai.com'],
    keepAliveHost: 'api.openai.com',
    keepAlivePort: 443,
  },
  claude: {
    label: 'Anthropic / Claude',
    urls: ['https://claude.ai', 'https://api.anthropic.com'],
    keepAliveHost: 'api.anthropic.com',
    keepAlivePort: 443,
  },
  github: {
    label: 'GitHub / 开发套件',
    urls: ['https://github.com', 'https://api.github.com'],
    keepAliveHost: 'api.github.com',
    keepAlivePort: 443,
  },
};

export const BUILTIN_NETWORK_PRESETS: NetworkPresetTemplate[] = [
  {
    id: 'builtin-jp-gemini',
    name: '日区 Antigravity + Gemini',
    builtin: true,
    config: {
      targetPreset: 'gemini',
      expectedRegion: 'JP',
      intensity: 'standard',
      burstCount: 20,
      keepAliveSeconds: 60,
      heartbeatIntervalMs: 3000,
      greenLatencyMs: 350,
    },
  },
  {
    id: 'builtin-us-codex',
    name: '美区 ChatGPT + Codex',
    builtin: true,
    config: {
      targetPreset: 'openai',
      expectedRegion: 'US',
      intensity: 'standard',
      burstCount: 20,
      keepAliveSeconds: 60,
      heartbeatIntervalMs: 3000,
      greenLatencyMs: 550,
    },
  },
  {
    id: 'builtin-us-claude',
    name: '美区 Claude',
    builtin: true,
    config: {
      targetPreset: 'claude',
      expectedRegion: 'US',
      intensity: 'standard',
      burstCount: 20,
      keepAliveSeconds: 60,
      heartbeatIntervalMs: 3000,
      greenLatencyMs: 550,
    },
  },
];

export interface NetworkAuditTestHooks {
  dataDir?: string;
  allowInsecureTls?: boolean;
  skipHistoryPersist?: boolean;
  skipSystemProbe?: boolean;
  traceUrl?: string;
  geoUrls?: string[];
  ipv6TraceUrl?: string;
  baselineHost?: string;
  baselinePort?: number;
  baselineCount?: number;
  keepAliveUsePlainHttp?: boolean;
  downloadTestUrl?: string;
  skipDownloadTest?: boolean;
}

interface ParsedProxySpec {
  protocol: 'http' | 'socks5';
  host: string;
  port: number;
  rawMasked: string;
}

function getDefaultGreenLatency(region: string): number {
  const code = region.trim().toUpperCase();
  if (code === 'JP' || code === 'SG' || code === 'TW') return 350;
  return 550;
}

export function getIntensityDefaults(intensity: NetworkIntensity): {
  burstCount: number;
  keepAliveSeconds: number;
} {
  if (intensity === 'quick') return { burstCount: 10, keepAliveSeconds: 15 };
  if (intensity === 'deep') return { burstCount: 30, keepAliveSeconds: 180 };
  return { burstCount: 20, keepAliveSeconds: 60 };
}

export function defaultNetworkAuditConfig(): NetworkAuditConfig {
  return {
    targetPreset: 'gemini',
    expectedRegion: 'JP',
    intensity: 'standard',
    nodeLabel: '',
    proxyMode: 'auto',
    customProxyUrl: '',
    burstCount: 20,
    timeoutMs: 8000,
    keepAliveSeconds: 60,
    heartbeatIntervalMs: 3000,
    greenLatencyMs: 350,
    yellowFailRatePct: 10,
    yellowTlsDrops: 1,
    enableLocalBaseline: true,
    maskIpInUi: true,
  };
}

function normalizeProxyUrlForStorage(raw?: string): string {
  if (!raw || !raw.trim()) return '';
  try {
    const candidate = /^https?:\/\/|^socks5h?:\/\//i.test(raw.trim())
      ? raw.trim()
      : `http://${raw.trim()}`;
    const u = new URL(candidate);
    if (u.username || u.password) {
      u.username = '***';
      u.password = '***';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return raw.trim().replace(/\/\/[^@/]+@/, '//***@');
  }
}

export function sanitizeNetworkConfig(raw: Partial<NetworkAuditConfig>): NetworkAuditConfig {
  const def = defaultNetworkAuditConfig();
  const intensity: NetworkIntensity =
    raw.intensity === 'quick' || raw.intensity === 'standard' || raw.intensity === 'deep'
      ? raw.intensity
      : def.intensity;
  const expectedRegion = (raw.expectedRegion || def.expectedRegion).trim().toUpperCase();
  const burstCount = Math.max(1, Math.min(100, Math.round(Number(raw.burstCount ?? def.burstCount))));
  const timeoutMs = Math.max(300, Math.min(30000, Math.round(Number(raw.timeoutMs ?? def.timeoutMs))));
  const keepAliveSeconds = Math.max(
    1,
    Math.min(600, Math.round(Number(raw.keepAliveSeconds ?? def.keepAliveSeconds))),
  );
  const heartbeatIntervalMs = Math.max(
    100,
    Math.min(30000, Math.round(Number(raw.heartbeatIntervalMs ?? def.heartbeatIntervalMs))),
  );
  const greenLatencyMs = Math.max(
    50,
    Math.min(5000, Math.round(Number(raw.greenLatencyMs ?? getDefaultGreenLatency(expectedRegion)))),
  );
  const yellowFailRatePct = Math.max(
    1,
    Math.min(100, Number(raw.yellowFailRatePct ?? def.yellowFailRatePct)),
  );
  const yellowTlsDrops = Math.max(
    0,
    Math.min(20, Math.round(Number(raw.yellowTlsDrops ?? def.yellowTlsDrops))),
  );

  return {
    targetPreset:
      raw.targetPreset === 'gemini' ||
      raw.targetPreset === 'openai' ||
      raw.targetPreset === 'claude' ||
      raw.targetPreset === 'github' ||
      raw.targetPreset === 'custom'
        ? raw.targetPreset
        : def.targetPreset,
    customUrl: typeof raw.customUrl === 'string' ? raw.customUrl.trim() : undefined,
    customHostPort: typeof raw.customHostPort === 'string' ? raw.customHostPort.trim() : undefined,
    expectedRegion,
    intensity,
    nodeLabel: typeof raw.nodeLabel === 'string' ? raw.nodeLabel.trim().slice(0, 64) : '',
    proxyMode:
      raw.proxyMode === 'auto' || raw.proxyMode === 'custom' || raw.proxyMode === 'direct'
        ? raw.proxyMode
        : def.proxyMode,
    customProxyUrl: normalizeProxyUrlForStorage(raw.customProxyUrl),
    burstCount,
    timeoutMs,
    keepAliveSeconds,
    heartbeatIntervalMs,
    greenLatencyMs,
    yellowFailRatePct,
    yellowTlsDrops,
    enableLocalBaseline:
      typeof raw.enableLocalBaseline === 'boolean' ? raw.enableLocalBaseline : def.enableLocalBaseline,
    maskIpInUi: typeof raw.maskIpInUi === 'boolean' ? raw.maskIpInUi : def.maskIpInUi,
  };
}

export function maskIpAddress(ip: string): string {
  const clean = ip.trim().replace(/^\[|\]$/g, '');
  if (!clean) return '未知';
  if (/^\d{1,3}\.\d{1,3}\.\*\.\*$/.test(clean) || /^[0-9a-fA-F]{1,4}:[0-9a-fA-F]{1,4}:\*\*\*\*$/.test(clean)) {
    return clean;
  }
  // IPv4-mapped IPv6 ::ffff:A.B.C.D
  const mapped = clean.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (mapped) {
    return maskIpAddress(mapped[1]);
  }
  if (net.isIPv4(clean)) {
    const parts = clean.split('.');
    return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (net.isIPv6(clean)) {
    const [left] = clean.split('%');
    const rawParts = left.split(':');
    const nonEmptyFirstTwo =
      left.startsWith('::') ? ['0', rawParts.find(Boolean) || '0'] : rawParts.slice(0, 2);
    const g1 = nonEmptyFirstTwo[0] || '0';
    const g2 = nonEmptyFirstTwo[1] || '0';
    return `${g1}:${g2}:****`;
  }
  return '已隐藏';
}

function isExemptIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '127.0.0.1' || lower === '0.0.0.0' || lower === '::1') return true;
  if (lower === '223.5.5.5' || lower === '223.6.6.6') return true;
  if (lower.startsWith('198.18.') || lower.startsWith('198.19.')) return true;
  return false;
}

export function redactIpsInText(text: string): string {
  if (!text) return text;
  // IPv6 full/compressed (avoid matching timestamps like 20:30:00)
  let out = text.replace(
    /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4}(?:::[0-9a-fA-F]{0,4})?\b|\b[0-9a-fA-F]{1,4}::[0-9a-fA-F:]{0,20}\b/g,
    (match) => {
      if (match.includes('****')) return match;
      const candidate = match.replace(/[^0-9a-fA-F:]/g, '');
      if (net.isIPv6(candidate) && !isExemptIp(candidate)) {
        return maskIpAddress(candidate);
      }
      return match;
    },
  );
  // IPv4 (use lookbehind/lookahead so trailing/leading non-alphanum like * or : works cleanly)
  out = out.replace(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/g, (match) => {
    if (isExemptIp(match)) return match;
    if (net.isIPv4(match)) return maskIpAddress(match);
    return match;
  });
  return out;
}

export function isPeakHour(tsMs: number): boolean {
  const hour = new Date(tsMs).getHours();
  return hour >= 20 && hour < 23;
}

function parseProxySpec(rawUrl?: string): ParsedProxySpec | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  let text = rawUrl.trim();
  if (!/^https?:\/\/|^socks5h?:\/\//i.test(text)) {
    // Handle Windows ProxyServer format like "http=127.0.0.1:7897;https=127.0.0.1:7897"
    const httpsEntry = text.match(/https=([^;]+)/i);
    const httpEntry = text.match(/http=([^;]+)/i);
    const socksEntry = text.match(/socks=([^;]+)/i);
    if (httpsEntry) text = `http://${httpsEntry[1].trim()}`;
    else if (httpEntry) text = `http://${httpEntry[1].trim()}`;
    else if (socksEntry) text = `socks5://${socksEntry[1].trim()}`;
    else text = `http://${text}`;
  }
  try {
    const u = new URL(text);
    const port = Number(u.port || (u.protocol.startsWith('socks') ? 1080 : 80));
    if (!u.hostname || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
    const protocol: 'http' | 'socks5' = u.protocol.startsWith('socks') ? 'socks5' : 'http';
    return {
      protocol,
      host: u.hostname,
      port,
      rawMasked: `${protocol}://${u.hostname}:${port}`,
    };
  } catch {
    return null;
  }
}

function getHistoryPath(dataDir?: string): string {
  return path.join(dataDir ?? getAppDataDir(), 'network-audit-history.json');
}

function getPresetsPath(dataDir?: string): string {
  return path.join(dataDir ?? getAppDataDir(), 'network-presets.json');
}

function sanitizeUrlForStorage(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  try {
    const u = new URL(trimmed);
    u.username = '';
    u.password = '';
    for (const key of Array.from(u.searchParams.keys())) {
      if (/(token|key|secret|auth|password|passwd|pwd|sig|signature|credential)/i.test(key)) {
        u.searchParams.set(key, '[REDACTED]');
      }
    }
    return u.toString();
  } catch {
    return redactIpsInText(trimmed);
  }
}

export function sanitizeResultForPersistence(res: NetworkAuditResult): NetworkAuditResult {
  const cloned = JSON.parse(JSON.stringify(res)) as NetworkAuditResult;
  delete cloned.exitIp.uiDisplayIp;
  cloned.exitIp.maskedIp = maskIpAddress(cloned.exitIp.maskedIp);
  if (cloned.dnsIpv6Check.maskedIpv6) {
    cloned.dnsIpv6Check.maskedIpv6 = maskIpAddress(cloned.dnsIpv6Check.maskedIpv6);
  }
  cloned.config.customProxyUrl = normalizeProxyUrlForStorage(cloned.config.customProxyUrl);
  if (cloned.config.customUrl) {
    cloned.config.customUrl = sanitizeUrlForStorage(cloned.config.customUrl);
  }
  if (Array.isArray(cloned.targetCheck?.items)) {
    cloned.targetCheck.items = cloned.targetCheck.items.map((item) => ({
      ...item,
      url: sanitizeUrlForStorage(item.url) ?? item.url,
      redirectTo: item.redirectTo ? sanitizeUrlForStorage(item.redirectTo) : item.redirectTo,
    }));
  }
  cloned.overallSummary = redactIpsInText(cloned.overallSummary);
  if (Array.isArray(cloned.verdictReasons)) {
    cloned.verdictReasons = cloned.verdictReasons.map((r) => redactIpsInText(r));
  }
  cloned.advices = cloned.advices.map((a) => redactIpsInText(a));
  cloned.cards = cloned.cards.map((c) => ({
    ...c,
    headline: redactIpsInText(c.headline),
    detail: redactIpsInText(c.detail),
    metric: c.metric ? redactIpsInText(c.metric) : undefined,
  }));
  cloned.dnsIpv6Check.summary = redactIpsInText(cloned.dnsIpv6Check.summary);
  return cloned;
}

export async function loadNetworkAuditHistory(dataDir?: string): Promise<NetworkAuditResult[]> {
  try {
    const raw = await fs.promises.readFile(getHistoryPath(dataDir), 'utf8');
    const arr = JSON.parse(raw) as NetworkAuditResult[];
    if (!Array.isArray(arr)) return [];
    return arr.slice(0, HISTORY_LIMIT);
  } catch {
    return [];
  }
}

export async function saveNetworkAuditRecord(
  record: NetworkAuditResult,
  dataDir?: string,
): Promise<NetworkAuditResult[]> {
  const safe = sanitizeResultForPersistence(record);
  const existing = await loadNetworkAuditHistory(dataDir);
  const merged = [safe, ...existing.filter((r) => r.id !== safe.id)].slice(0, HISTORY_LIMIT);
  const filePath = getHistoryPath(dataDir);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(merged, null, 2), 'utf8');
  await fs.promises.rename(tmp, filePath);
  return merged;
}

export async function deleteNetworkAuditHistory(
  id: string,
  dataDir?: string,
): Promise<NetworkAuditResult[]> {
  const existing = await loadNetworkAuditHistory(dataDir);
  const next = existing.filter((r) => r.id !== id);
  const filePath = getHistoryPath(dataDir);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  await fs.promises.rename(tmp, filePath);
  return next;
}

export async function clearNetworkAuditHistory(dataDir?: string): Promise<void> {
  const filePath = getHistoryPath(dataDir);
  await fs.promises.rm(filePath, { force: true }).catch(() => {});
}

export async function loadNetworkPresets(dataDir?: string): Promise<NetworkPresetTemplate[]> {
  let custom: NetworkPresetTemplate[] = [];
  try {
    const raw = await fs.promises.readFile(getPresetsPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw) as NetworkPresetTemplate[];
    if (Array.isArray(parsed)) {
      custom = parsed.filter(
        (p) => p && typeof p.id === 'string' && typeof p.name === 'string' && p.config && !p.builtin,
      );
    }
  } catch {
    custom = [];
  }
  return [...BUILTIN_NETWORK_PRESETS, ...custom];
}

export async function saveNetworkPreset(
  preset: NetworkPresetTemplate,
  dataDir?: string,
): Promise<{ ok: boolean; presets: NetworkPresetTemplate[]; error?: string }> {
  const name = (preset.name || '').trim();
  if (!name) {
    return { ok: false, presets: await loadNetworkPresets(dataDir), error: '预设名称不能为空' };
  }
  const existing = (await loadNetworkPresets(dataDir)).filter((p) => !p.builtin);
  const id =
    preset.id && !preset.id.startsWith('builtin-')
      ? preset.id
      : `custom-${crypto.randomBytes(4).toString('hex')}`;
  const cleanConfig = { ...preset.config };
  if (cleanConfig.customProxyUrl) {
    cleanConfig.customProxyUrl = normalizeProxyUrlForStorage(cleanConfig.customProxyUrl);
  }
  if (cleanConfig.customUrl) {
    cleanConfig.customUrl = sanitizeUrlForStorage(cleanConfig.customUrl);
  }
  const entry: NetworkPresetTemplate = {
    id,
    name: name.slice(0, 40),
    builtin: false,
    config: cleanConfig,
  };
  const next = [...existing.filter((p) => p.id !== id), entry];
  const filePath = getPresetsPath(dataDir);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  await fs.promises.rename(tmp, filePath);
  return { ok: true, presets: [...BUILTIN_NETWORK_PRESETS, ...next] };
}

export async function deleteNetworkPreset(
  id: string,
  dataDir?: string,
): Promise<NetworkPresetTemplate[]> {
  if (id.startsWith('builtin-')) return await loadNetworkPresets(dataDir);
  const existing = (await loadNetworkPresets(dataDir)).filter((p) => !p.builtin && p.id !== id);
  const filePath = getPresetsPath(dataDir);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(existing, null, 2), 'utf8');
  await fs.promises.rename(tmp, filePath);
  return [...BUILTIN_NETWORK_PRESETS, ...existing];
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('ABORTED');
    err.name = 'AbortError';
    throw err;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('ABORTED');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('ABORTED');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function openProxiedTcpSocket(
  targetHost: string,
  targetPort: number,
  proxySpec: ParsedProxySpec | null,
  timeoutMs: number,
  signal?: AbortSignal,
  family?: 4 | 6,
): Promise<net.Socket> {
  throwIfAborted(signal);
  return await new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, sock?: net.Socket) => {
      if (settled) {
        if (sock && err) sock.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        sock?.destroy();
        reject(err);
      } else if (sock) {
        resolve(sock);
      }
    };

    const connectHost = proxySpec ? proxySpec.host : targetHost;
    const connectPort = proxySpec ? proxySpec.port : targetPort;
    const sock = net.connect({
      host: connectHost,
      port: connectPort,
      ...(family && !proxySpec ? { family } : {}),
    });

    const timer = setTimeout(() => {
      finish(new Error(`连接超时 (${timeoutMs}ms)`), sock);
    }, timeoutMs);

    const onAbort = () => {
      const err = new Error('ABORTED');
      err.name = 'AbortError';
      finish(err, sock);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    sock.once('error', (err) => finish(err, sock));

    sock.once('connect', () => {
      if (!proxySpec) {
        finish(null, sock);
        return;
      }
      if (proxySpec.protocol === 'http') {
        const hostHeader = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
        sock.write(`CONNECT ${hostHeader} HTTP/1.1\r\nHost: ${hostHeader}\r\nProxy-Connection: keep-alive\r\n\r\n`);
        let buf = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) {
            if (buf.length > 8192) {
              sock.removeListener('data', onData);
              finish(new Error('HTTP 代理响应头异常'), sock);
            }
            return;
          }
          sock.removeListener('data', onData);
          const head = buf.subarray(0, idx).toString('latin1');
          const statusLine = head.split('\r\n')[0] || '';
          const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
          if (!m || m[1] !== '200') {
            finish(new Error(`HTTP 代理建隧失败: ${statusLine || '未知响应'}`), sock);
            return;
          }
          finish(null, sock);
        };
        sock.on('data', onData);
      } else {
        // SOCKS5 no-auth handshake + CONNECT domain
        sock.write(Buffer.from([0x05, 0x01, 0x00]));
        let stage: 'greeting' | 'connect' = 'greeting';
        let buf = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (stage === 'greeting') {
            if (buf.length < 2) return;
            if (buf[0] !== 0x05 || buf[1] !== 0x00) {
              sock.removeListener('data', onData);
              finish(new Error('SOCKS5 代理握手失败或需要认证'), sock);
              return;
            }
            buf = buf.subarray(2);
            stage = 'connect';
            const hostBuf = Buffer.from(targetHost, 'utf8');
            if (hostBuf.length > 255) {
              sock.removeListener('data', onData);
              finish(new Error('SOCKS5 目标域名过长'), sock);
              return;
            }
            const req = Buffer.alloc(7 + hostBuf.length);
            req[0] = 0x05;
            req[1] = 0x01; // CONNECT
            req[2] = 0x00;
            req[3] = 0x03; // DOMAIN
            req[4] = hostBuf.length;
            hostBuf.copy(req, 5);
            req.writeUInt16BE(targetPort, 5 + hostBuf.length);
            sock.write(req);
            if (buf.length === 0) return;
          }
          if (stage === 'connect') {
            if (buf.length < 4) return;
            if (buf[0] !== 0x05 || buf[1] !== 0x00) {
              sock.removeListener('data', onData);
              finish(new Error(`SOCKS5 CONNECT 失败 (code=${buf[1]})`), sock);
              return;
            }
            const atyp = buf[3];
            const needed =
              atyp === 0x01 ? 10 : atyp === 0x04 ? 22 : atyp === 0x03 && buf.length >= 5 ? 7 + buf[4] : 9999;
            if (buf.length < needed) return;
            sock.removeListener('data', onData);
            finish(null, sock);
          }
        };
        sock.on('data', onData);
      }
    });
  });
}

async function openTargetStream(
  targetHost: string,
  targetPort: number,
  useTls: boolean,
  proxySpec: ParsedProxySpec | null,
  timeoutMs: number,
  signal?: AbortSignal,
  allowInsecureTls = false,
  family?: 4 | 6,
): Promise<net.Socket | tls.TLSSocket> {
  const tcpSock = await openProxiedTcpSocket(
    targetHost,
    targetPort,
    proxySpec,
    timeoutMs,
    signal,
    family,
  );
  if (!useTls) return tcpSock;

  return await new Promise<tls.TLSSocket>((resolve, reject) => {
    let settled = false;
    const isIp = net.isIP(targetHost) !== 0;
    const tlsSock = tls.connect({
      socket: tcpSock,
      ...(isIp ? {} : { servername: targetHost }),
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: !allowInsecureTls,
    });
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        tlsSock.destroy();
        reject(err);
      } else {
        resolve(tlsSock);
      }
    };
    const timer = setTimeout(() => finish(new Error(`TLS 握手超时 (${timeoutMs}ms)`)), timeoutMs);
    const onAbort = () => {
      const err = new Error('ABORTED');
      err.name = 'AbortError';
      finish(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    tlsSock.once('secureConnect', () => finish(null));
    tlsSock.once('error', (err) => finish(err));
  });
}

interface HttpProbeResponse {
  ok: boolean;
  statusCode?: number;
  headers: Record<string, string>;
  body: string;
  latencyMs: number;
  error?: string;
}

async function performHttpRequest(
  urlStr: string,
  method: 'HEAD' | 'GET',
  proxySpec: ParsedProxySpec | null,
  timeoutMs: number,
  signal?: AbortSignal,
  options?: { allowInsecureTls?: boolean; maxBodyBytes?: number; family?: 4 | 6 },
): Promise<HttpProbeResponse> {
  throwIfAborted(signal);
  const started = Date.now();
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { ok: false, headers: {}, body: '', latencyMs: 0, error: '无效的 URL' };
  }
  const useTls = parsed.protocol === 'https:';
  const port = Number(parsed.port || (useTls ? 443 : 80));
  const reqPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
  const maxBodyBytes = options?.maxBodyBytes ?? 16384;

  // Direct fast-path using native http/https
  if (!proxySpec) {
    return await new Promise<HttpProbeResponse>((resolve) => {
      let settled = false;
      const done = (res: HttpProbeResponse) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(res);
      };
      const lib = useTls ? https : http;
      const req = lib.request(
        {
          hostname: parsed.hostname,
          port,
          path: reqPath,
          method,
          timeout: timeoutMs,
          maxHeaderSize: 131072,
          ...(useTls ? { rejectUnauthorized: !options?.allowInsecureTls } : {}),
          ...(options?.family ? { family: options.family } : {}),
          headers: {
            'User-Agent': 'AgentManager/3.0',
            Connection: 'close',
          },
        },
        (res) => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
          }
          if (method === 'HEAD') {
            res.resume();
            done({
              ok: true,
              statusCode: res.statusCode,
              headers,
              body: '',
              latencyMs: Date.now() - started,
            });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c: Buffer) => {
            if (total < maxBodyBytes) {
              chunks.push(c.subarray(0, maxBodyBytes - total));
              total += c.length;
            }
            if (total >= maxBodyBytes) {
              res.destroy();
            }
          });
          res.on('end', () => {
            done({
              ok: true,
              statusCode: res.statusCode,
              headers,
              body: Buffer.concat(chunks).toString('utf8'),
              latencyMs: Date.now() - started,
            });
          });
          res.on('close', () => {
            done({
              ok: true,
              statusCode: res.statusCode,
              headers,
              body: Buffer.concat(chunks).toString('utf8'),
              latencyMs: Date.now() - started,
            });
          });
        },
      );
      const onAbort = () => {
        req.destroy(new Error('ABORTED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('timeout', () => req.destroy(new Error(`请求超时 (${timeoutMs}ms)`)));
      req.on('error', (err) => {
        if (signal?.aborted) {
          done({ ok: false, headers: {}, body: '', latencyMs: Date.now() - started, error: 'ABORTED' });
        } else {
          done({
            ok: false,
            headers: {},
            body: '',
            latencyMs: Date.now() - started,
            error: err.message || '网络请求失败',
          });
        }
      });
      req.end();
    });
  }

  // Proxied request over CONNECT / SOCKS5 tunnel
  let sock: net.Socket | tls.TLSSocket | null = null;
  try {
    sock = await openTargetStream(
      parsed.hostname,
      port,
      useTls,
      proxySpec,
      timeoutMs,
      signal,
      options?.allowInsecureTls,
      options?.family,
    );
    const reqText = `${method} ${reqPath} HTTP/1.1\r\nHost: ${parsed.host}\r\nUser-Agent: AgentManager/3.0\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`;
    const raw = await new Promise<{ head: string; body: string }>((resolve, reject) => {
      let buf = Buffer.alloc(0);
      let headEnd = -1;
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        sock?.destroy();
        reject(new Error('ABORTED'));
      };

      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (headEnd === -1) {
          headEnd = buf.indexOf('\r\n\r\n');
          if (headEnd !== -1 && method === 'HEAD') {
            sock?.destroy();
            finish();
          }
        } else if (buf.length >= headEnd + 4 + maxBodyBytes) {
          sock?.destroy();
          finish();
        }
      };

      const onError = (err: Error) => {
        if (settled) return;
        if (headEnd !== -1) {
          finish();
        } else {
          settled = true;
          cleanup();
          reject(err);
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        sock?.destroy();
        reject(new Error(`响应超时 (${timeoutMs}ms)`));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        sock?.removeListener('data', onData);
        sock?.removeListener('end', finish);
        sock?.removeListener('error', onError);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (headEnd === -1) {
          reject(new Error('未收到完整 HTTP 响应头'));
          return;
        }
        const head = buf.subarray(0, headEnd).toString('latin1');
        const body = method === 'HEAD' ? '' : buf.subarray(headEnd + 4, headEnd + 4 + maxBodyBytes).toString('utf8');
        resolve({ head, body });
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      sock!.on('data', onData);
      sock!.once('end', finish);
      sock!.once('error', onError);
      sock!.write(reqText);
    });

    const lines = raw.head.split('\r\n');
    const statusMatch = (lines[0] || '').match(/^HTTP\/\d\.\d\s+(\d{3})/i);
    const statusCode = statusMatch ? Number(statusMatch[1]) : undefined;
    const headers: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
    }
    return {
      ok: statusCode !== undefined,
      statusCode,
      headers,
      body: raw.body,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      headers: {},
      body: '',
      latencyMs: Date.now() - started,
      error: signal?.aborted ? 'ABORTED' : err instanceof Error ? err.message : '代理请求失败',
    };
  } finally {
    sock?.destroy();
  }
}

async function detectProxyTopology(
  config: NetworkAuditConfig,
  skipSystemProbe = false,
): Promise<{ topology: NetworkProxyTopology; effectiveProxy: ParsedProxySpec | null }> {
  let sysProxyEnabled = false;
  let sysProxyServer = '';
  const tunAdapters: string[] = [];

  if (!skipSystemProbe) {
    if (process.platform === 'win32') {
      try {
        const { stdout } = await execFileAsync(
          'reg.exe',
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
          { timeout: 3000, windowsHide: true },
        );
        const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
        if (enableMatch) {
          const val = enableMatch[1].startsWith('0x')
            ? parseInt(enableMatch[1], 16)
            : Number(enableMatch[1]);
          sysProxyEnabled = val === 1;
        }
        const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
        if (serverMatch?.[1]) sysProxyServer = serverMatch[1].trim();
      } catch {
        // Ignore registry read failures
      }
    }

    const ifaces = os.networkInterfaces();
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!addrs || addrs.length === 0) continue;
      const hasNonInternal = addrs.some((a) => !a.internal);
      if (!hasNonInternal) continue;
      const isTunName = /(?:meta|tun|wintun|mihomo|clash|sing-box|wireguard|tailscale)/i.test(name);
      const isFakeIpSubnet = addrs.some(
        (a) => a.family === 'IPv4' && (a.address.startsWith('198.18.') || a.address.startsWith('198.19.')),
      );
      if (isTunName || isFakeIpSubnet) {
        tunAdapters.push(name);
      }
    }
  }

  let mode: NetworkProxyTopology['mode'] = 'direct';
  let light: TrafficLight = 'green';
  let effectiveProxy: ParsedProxySpec | null = null;
  let effectiveRoute = '直连（无系统代理）';

  if (tunAdapters.length > 0 && sysProxyEnabled) {
    mode = 'tun_and_sysproxy';
    light = 'yellow';
    effectiveRoute = `检测到双开（${tunAdapters[0]} + 系统代理）`;
  } else if (tunAdapters.length > 0) {
    mode = 'tun_only';
    light = 'green';
    effectiveRoute = `纯 TUN 虚拟网卡（${tunAdapters[0]}）`;
  } else if (sysProxyEnabled) {
    mode = 'sysproxy_only';
    light = 'green';
    effectiveRoute = `纯系统代理（${sysProxyServer || '未知端口'}）`;
  } else {
    mode = 'direct';
    light = config.proxyMode === 'direct' ? 'green' : 'yellow';
    effectiveRoute = '未检测到 TUN 或系统代理（直连）';
  }

  if (config.proxyMode === 'custom') {
    const parsed = parseProxySpec(config.customProxyUrl);
    effectiveProxy = parsed;
    effectiveRoute = parsed ? `自定义代理（${parsed.rawMasked}）` : '自定义代理地址格式无效';
    if (!parsed) light = 'red';
  } else if (config.proxyMode === 'direct') {
    effectiveProxy = null;
    effectiveRoute = '强制直连模式（忽略系统代理）';
  } else {
    // auto: prefer TUN direct route; if only sysProxy is on, connect via sysProxy
    if (mode === 'sysproxy_only' || mode === 'tun_and_sysproxy') {
      effectiveProxy = parseProxySpec(sysProxyServer);
    } else {
      effectiveProxy = null;
    }
  }

  return {
    topology: {
      mode,
      sysProxyEnabled,
      sysProxyServer: sysProxyServer || undefined,
      tunAdapters,
      effectiveRoute,
      light,
    },
    effectiveProxy,
  };
}

function calcBurstStats(samples: NetworkBurstSample[], config: NetworkAuditConfig): NetworkBurstStats {
  const total = samples.length;
  const okSamples = samples.filter((s) => s.ok);
  const successCount = okSamples.length;
  const failCount = total - successCount;
  const failRatePct = total > 0 ? Number(((failCount / total) * 100).toFixed(1)) : 0;
  const rateLimitedCount = samples.filter((s) => s.statusCode === 429).length;
  const forbiddenCount = samples.filter((s) => s.statusCode === 403).length;

  const rtts = okSamples.map((s) => s.latencyMs).sort((a, b) => a - b);
  const minMs = rtts.length > 0 ? rtts[0] : 0;
  const maxMs = rtts.length > 0 ? rtts[rtts.length - 1] : 0;
  const avgMs = rtts.length > 0 ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : 0;
  const percentile = (p: number) => {
    if (rtts.length === 0) return 0;
    const idx = Math.min(rtts.length - 1, Math.max(0, Math.ceil(rtts.length * p) - 1));
    return rtts[idx];
  };
  const p50Ms = percentile(0.5);
  const p95Ms = percentile(0.95);
  let jitterSum = 0;
  for (let i = 1; i < okSamples.length; i++) {
    jitterSum += Math.abs(okSamples[i].latencyMs - okSamples[i - 1].latencyMs);
  }
  const jitterMs = okSamples.length > 1 ? Math.round(jitterSum / (okSamples.length - 1)) : 0;

  let light: TrafficLight = 'green';
  const highTailSpike =
    okSamples.length >= 3 &&
    p95Ms > Math.max(config.greenLatencyMs * 1.8, avgMs * 2.2) &&
    p95Ms > 250;
  const highJitter =
    okSamples.length >= 3 &&
    jitterMs > Math.max(120, Math.round(config.greenLatencyMs * 0.4));
  if (total === 0 || failCount === total || failRatePct >= config.yellowFailRatePct) {
    light = 'red';
  } else if (
    failCount > 0 ||
    rateLimitedCount > 0 ||
    forbiddenCount > 0 ||
    avgMs > config.greenLatencyMs ||
    highTailSpike ||
    highJitter
  ) {
    light = 'yellow';
  }

  return {
    total,
    successCount,
    failCount,
    failRatePct,
    rateLimitedCount,
    forbiddenCount,
    highTailSpike,
    highJitter,
    minMs,
    avgMs,
    p50Ms,
    p95Ms,
    maxMs,
    jitterMs,
    samples,
    light,
  };
}

async function runLocalBaselineProbe(
  host: string,
  port: number,
  count: number,
  signal?: AbortSignal,
): Promise<NetworkLocalBaseline> {
  const rtts: number[] = [];
  let lossCount = 0;
  for (let i = 0; i < count; i++) {
    throwIfAborted(signal);
    const started = Date.now();
    try {
      const sock = await openProxiedTcpSocket(host, port, null, 2000, signal);
      rtts.push(Date.now() - started);
      sock.destroy();
    } catch (err) {
      if (signal?.aborted) throw err;
      lossCount += 1;
    }
    if (i < count - 1) await sleepAbortable(60, signal);
  }
  const lossRatePct = count > 0 ? Number(((lossCount / count) * 100).toFixed(1)) : 0;
  const avgMs = rtts.length > 0 ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : 0;
  let jitterSum = 0;
  for (let i = 1; i < rtts.length; i++) jitterSum += Math.abs(rtts[i] - rtts[i - 1]);
  const jitterMs = rtts.length > 1 ? Math.round(jitterSum / (rtts.length - 1)) : 0;
  return {
    enabled: true,
    total: count,
    lossCount,
    lossRatePct,
    avgMs,
    jitterMs,
    localUnstable: lossRatePct > 5,
  };
}

function isRegionMatch(countryCode: string, expectedRegion: string): boolean {
  const cc = countryCode.trim().toUpperCase();
  const exp = expectedRegion.trim().toUpperCase();
  if (!cc || cc === 'UNKNOWN') return false;
  if (exp === 'NON_CN_HK') return cc !== 'CN' && cc !== 'HK';
  return cc === exp;
}

function parseCfTrace(text: string): { ip?: string; loc?: string; colo?: string } {
  const out: { ip?: string; loc?: string; colo?: string } = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k === 'ip') out.ip = v;
    else if (k === 'loc') out.loc = v.toUpperCase();
    else if (k === 'colo') out.colo = v.toUpperCase();
  }
  return out;
}

function isCfShieldResponse(res: HttpProbeResponse): boolean {
  if (res.headers['cf-mitigated']?.toLowerCase().includes('challenge')) return true;
  if (/just a moment|attention required|cf-chl-/i.test(res.body)) return true;
  if ((res.statusCode === 403 || res.statusCode === 503) && /cloudflare/i.test(res.headers.server || res.body)) {
    return true;
  }
  return false;
}

function parseHostPort(input: string): { host: string; port: number } {
  const cleaned = input.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const idx = cleaned.lastIndexOf(':');
  if (idx > 0) {
    const host = cleaned.slice(0, idx).replace(/^\[|\]$/g, '');
    const port = Number(cleaned.slice(idx + 1));
    if (host && Number.isFinite(port) && port > 0 && port <= 65535) {
      return { host, port };
    }
  }
  return { host: cleaned || 'gemini.google.com', port: 443 };
}

function resolveTargets(config: NetworkAuditConfig): {
  urls: string[];
  keepAliveHost: string;
  keepAlivePort: number;
  keepAlivePath: string;
  usePlainHttpKeepAlive: boolean;
} {
  if (config.targetPreset === 'custom') {
    const urlStr = (config.customUrl || 'https://www.google.com').trim();
    let host = 'www.google.com';
    let port = 443;
    let usePlain = false;
    let kaPath = '/robots.txt';
    try {
      const u = new URL(urlStr);
      host = u.hostname;
      usePlain = u.protocol === 'http:';
      port = Number(u.port || (usePlain ? 80 : 443));
      kaPath = u.pathname && u.pathname !== '/' ? u.pathname : '/robots.txt';
    } catch {
      // fallback
    }
    if (config.customHostPort?.trim()) {
      const hp = parseHostPort(config.customHostPort);
      host = hp.host;
      port = hp.port;
    }
    return {
      urls: [urlStr],
      keepAliveHost: host,
      keepAlivePort: port,
      keepAlivePath: kaPath,
      usePlainHttpKeepAlive: usePlain,
    };
  }
  const preset = TARGET_PRESET_MAP[config.targetPreset] ?? TARGET_PRESET_MAP.gemini;
  return {
    urls: preset.urls,
    keepAliveHost: preset.keepAliveHost,
    keepAlivePort: preset.keepAlivePort,
    keepAlivePath: '/robots.txt',
    usePlainHttpKeepAlive: false,
  };
}

async function sendKeepAliveHeartbeat(
  sock: net.Socket | tls.TLSSocket,
  hostHeader: string,
  reqPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ statusCode?: number; connectionClose: boolean; error?: string }> {
  return await new Promise((resolve) => {
    let settled = false;
    let buf = Buffer.alloc(0);

    const cleanup = () => {
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('end', onEnd);
      sock.removeListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const done = (res: { statusCode?: number; connectionClose: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = buf.subarray(0, idx).toString('latin1');
      const firstLine = head.split('\r\n')[0] || '';
      const sm = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
      const connectionClose = /\r\nconnection\s*:\s*close\b/i.test(head);
      done({ statusCode: sm ? Number(sm[1]) : undefined, connectionClose });
    };

    const onError = (err: Error) => {
      done({ connectionClose: false, error: err.message || 'TLS/Socket 错误' });
    };
    const onEnd = () => done({ connectionClose: false, error: '连接被对端关闭 (EOF)' });
    const onClose = () => done({ connectionClose: false, error: '连接已断开' });
    const onAbort = () => done({ connectionClose: false, error: 'ABORTED' });

    const timer = setTimeout(() => {
      done({ connectionClose: false, error: `心跳超时 (${timeoutMs}ms)` });
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });
    sock.on('data', onData);
    sock.once('error', onError);
    sock.once('end', onEnd);
    sock.once('close', onClose);

    try {
      sock.write(
        `HEAD ${reqPath} HTTP/1.1\r\nHost: ${hostHeader}\r\nUser-Agent: AgentManager/3.0\r\nConnection: keep-alive\r\n\r\n`,
      );
    } catch (err) {
      done({ connectionClose: false, error: err instanceof Error ? err.message : '写入失败' });
    }
  });
}

export function buildNetworkAuditMarkdown(result: NetworkAuditResult): string {
  const safe = sanitizeResultForPersistence(result);
  const dt = new Date(safe.startedAt).toLocaleString('zh-CN');
  const lines = [
    `# 网络与代理节点稳定性测评报告（脱敏）`,
    '',
    `- **综合评级**：${safe.overallLabel}`,
    `- **测试时间**：${dt}${safe.isPeakHour ? '（20:00–23:00 晚高峰）' : ''}`,
    `- **节点备注**：${safe.config.nodeLabel || '未填写'}`,
    `- **目标服务**：${safe.config.targetPreset === 'custom' ? safe.config.customUrl : TARGET_PRESET_MAP[safe.config.targetPreset]?.label}`,
    `- **期望地区**：${safe.config.expectedRegion} | **实际出口**：${safe.exitIp.countryCode || '未知'}（${safe.exitIp.cityOrColo || '—'}）`,
    `- **出口 IP（强制脱敏）**：\`${safe.exitIp.maskedIp}\``,
    `- **代理拓扑**：${safe.proxyTopology.effectiveRoute}`,
    '',
    `## 分项指标`,
    '',
    `| 检查项 | 状态 | 结论 | 关键指标 |`,
    `| :--- | :---: | :--- | :--- |`,
    ...safe.cards.map((c) => {
      const icon = c.light === 'green' ? '🟢' : c.light === 'yellow' ? '🟡' : '🔴';
      return `| ${c.title} | ${icon} | ${c.headline} | ${c.metric ?? '—'} |`;
    }),
    '',
    `## 延迟与长连接`,
    '',
    `- **连续压测（${safe.burstStats.total} 次）**：成功 ${safe.burstStats.successCount} / 失败 ${safe.burstStats.failCount}（失败率 ${safe.burstStats.failRatePct}%），Min ${safe.burstStats.minMs}ms / Avg ${safe.burstStats.avgMs}ms / P50 ${safe.burstStats.p50Ms}ms / P95 ${safe.burstStats.p95Ms}ms / Max ${safe.burstStats.maxMs}ms / Jitter ${safe.burstStats.jitterMs}ms`,
    `- **长连接保活（${safe.keepAliveStats.targetHostPort}）**：心跳 ${safe.keepAliveStats.totalHeartbeats} 次，正常 ${safe.keepAliveStats.okHeartbeats} 次，服务端轮换重连 ${safe.keepAliveStats.gracefulReconnects} 次，真实 TLS 断流 ${safe.keepAliveStats.realTlsDrops} 次`,
    ...(safe.downloadSpeed
      ? [
          `- **下载速度（内存流，不落盘）**：${
            safe.downloadSpeed.ok
              ? `${safe.downloadSpeed.speedMbps.toFixed(1)} Mbps（${safe.downloadSpeed.speedMBps.toFixed(2)} MB/s）· 实收 ${(safe.downloadSpeed.bytesReceived / 1024 / 1024).toFixed(2)} MB / ${(safe.downloadSpeed.elapsedMs / 1000).toFixed(2)}s`
              : `测速失败（${safe.downloadSpeed.error ?? '网络异常'}）`
          }`,
        ]
      : []),
    '',
    `## 排障建议`,
    '',
    ...safe.advices.map((a) => `- ${a}`),
  ];
  return redactIpsInText(lines.join('\n'));
}

async function fetchDownloadStream(
  parsed: URL,
  proxySpec: ParsedProxySpec | null,
  maxDurationMs: number,
  maxBytes: number,
  signal?: AbortSignal,
  allowInsecureTls = false,
): Promise<{
  ok: boolean;
  bytesReceived: number;
  elapsedMs: number;
  steadyBytes: number;
  steadyElapsedMs: number;
  error?: string;
}> {
  const useTls = parsed.protocol === 'https:';
  const port = parsed.port ? Number(parsed.port) : useTls ? 443 : 80;
  const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const reqPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
  const warmupBytes = 256 * 1024;
  const warmupMs = 350;

  let sock: net.Socket | tls.TLSSocket | null = null;
  try {
    sock = await openTargetStream(
      parsed.hostname,
      port,
      useTls,
      proxySpec,
      maxDurationMs,
      signal,
      allowInsecureTls,
    );
    return await new Promise((resolve) => {
      let settled = false;
      let headerParsed = false;
      let headerBuf = Buffer.alloc(0);
      let statusCode = 0;
      let bodyBytes = 0;
      let bodyStartAt = 0;
      let steadyStartAt = 0;
      let steadyStartBytes = 0;

      const finish = (ok: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        try {
          sock?.destroy();
        } catch {
          // ignore
        }
        const now = Date.now();
        const elapsedMs = bodyStartAt > 0 ? Math.max(1, now - bodyStartAt) : 0;
        const steadyElapsedMs = steadyStartAt > 0 ? Math.max(0, now - steadyStartAt) : 0;
        const steadyBytes = steadyStartAt > 0 ? Math.max(0, bodyBytes - steadyStartBytes) : 0;
        resolve({
          ok: ok && bodyBytes > 0 && elapsedMs > 0,
          bytesReceived: bodyBytes,
          elapsedMs,
          steadyBytes,
          steadyElapsedMs,
          error: ok && bodyBytes > 0 ? undefined : error || '未收到有效测速数据',
        });
      };

      const onAbort = () => finish(false, 'ABORTED');
      if (signal) {
        if (signal.aborted) {
          finish(false, 'ABORTED');
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        if (bodyBytes > 64 * 1024) {
          finish(true);
        } else {
          finish(false, '测速超时');
        }
      }, maxDurationMs);

      sock!.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (!headerParsed) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const sep = headerBuf.indexOf('\r\n\r\n');
          if (sep === -1) {
            if (headerBuf.length > 131072) finish(false, '响应头过大');
            return;
          }
          const headText = headerBuf.subarray(0, sep).toString('latin1');
          const firstLine = headText.split('\r\n')[0] || '';
          const m = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
          statusCode = m ? Number(m[1]) : 0;
          if (statusCode < 200 || statusCode >= 300) {
            finish(false, `HTTP ${statusCode || '异常'}`);
            return;
          }
          headerParsed = true;
          bodyStartAt = Date.now();
          bodyBytes += headerBuf.length - (sep + 4);
          headerBuf = Buffer.alloc(0);
        } else {
          bodyBytes += chunk.length;
        }

        if (
          steadyStartAt === 0 &&
          bodyStartAt > 0 &&
          (bodyBytes >= warmupBytes || Date.now() - bodyStartAt >= warmupMs)
        ) {
          steadyStartAt = Date.now();
          steadyStartBytes = bodyBytes;
        }

        if (bodyBytes >= maxBytes) {
          finish(true);
        }
      });

      sock!.on('end', () => finish(bodyBytes > 0, bodyBytes > 0 ? undefined : '连接提前关闭'));
      sock!.on('close', () => finish(bodyBytes > 0, bodyBytes > 0 ? undefined : '连接被断开'));
      sock!.on('error', (err: Error) => {
        if (bodyBytes > 64 * 1024) finish(true);
        else finish(false, err.message);
      });

      sock!.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          `User-Agent: AgentManager/3.2\r\n` +
          `Accept: */*\r\n` +
          `Connection: close\r\n\r\n`,
      );
    });
  } catch (err) {
    try {
      sock?.destroy();
    } catch {
      // ignore
    }
    return {
      ok: false,
      bytesReceived: 0,
      elapsedMs: 0,
      steadyBytes: 0,
      steadyElapsedMs: 0,
      error: err instanceof Error ? err.message : '连接测速节点失败',
    };
  }
}

async function measureDownloadSpeed(
  urlStr: string,
  proxySpec: ParsedProxySpec | null,
  timeoutMs: number,
  signal?: AbortSignal,
  allowInsecureTls = false,
): Promise<NetworkDownloadSpeedStats> {
  const maxDurationMs = Math.min(8000, Math.max(3000, timeoutMs));
  const perStreamMaxBytes = 2 * 1024 * 1024; // 2 MB x 2 streams = 4 MB cap, memory only
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return {
      ok: false,
      bytesReceived: 0,
      elapsedMs: 0,
      speedMbps: 0,
      speedMBps: 0,
      sourceLabel: urlStr,
      error: '测速地址无效',
      light: 'yellow',
    };
  }

  const streamCount = 2;
  const results = await Promise.all(
    Array.from({ length: streamCount }, () =>
      fetchDownloadStream(parsed, proxySpec, maxDurationMs, perStreamMaxBytes, signal, allowInsecureTls),
    ),
  );
  if (results.some((r) => r.error === 'ABORTED')) {
    return {
      ok: false,
      bytesReceived: 0,
      elapsedMs: 0,
      speedMbps: 0,
      speedMBps: 0,
      sourceLabel: parsed.hostname,
      error: 'ABORTED',
      light: 'yellow',
    };
  }
  const okResults = results.filter((r) => r.ok && r.bytesReceived > 0 && r.elapsedMs > 0);
  if (okResults.length === 0) {
    return {
      ok: false,
      bytesReceived: 0,
      elapsedMs: 0,
      speedMbps: 0,
      speedMBps: 0,
      sourceLabel: parsed.hostname,
      error: results[0]?.error || '未收到有效测速数据',
      light: 'yellow',
    };
  }

  // Sum throughput across concurrent streams; prefer post-warmup steady window when meaningful
  let totalBytes = 0;
  let maxElapsedMs = 0;
  let totalBps = 0;
  for (const r of okResults) {
    totalBytes += r.bytesReceived;
    maxElapsedMs = Math.max(maxElapsedMs, r.elapsedMs);
    if (r.steadyBytes >= 128 * 1024 && r.steadyElapsedMs >= 120) {
      totalBps += r.steadyBytes / (r.steadyElapsedMs / 1000);
    } else {
      totalBps += r.bytesReceived / (r.elapsedMs / 1000);
    }
  }
  const speedMBps = totalBps / (1024 * 1024);
  const speedMbps = (totalBps * 8) / 1_000_000;
  // Download speed is advisory for AI chat/coding agents: never red-veto an otherwise healthy node.
  const light: TrafficLight = speedMbps >= 15 ? 'green' : 'yellow';
  return {
    ok: true,
    bytesReceived: totalBytes,
    elapsedMs: maxElapsedMs,
    speedMbps: Math.round(speedMbps * 10) / 10,
    speedMBps: Math.round(speedMBps * 100) / 100,
    sourceLabel: parsed.hostname,
    light,
  };
}

export async function runNetworkAudit(
  rawConfig: NetworkAuditConfig,
  options?: {
    signal?: AbortSignal;
    onProgress?: (ev: NetworkAuditProgressEvent) => void;
    _testHooks?: NetworkAuditTestHooks;
  },
): Promise<NetworkAuditResult> {
  const config = sanitizeNetworkConfig(rawConfig);
  const hooks = options?._testHooks;
  const signal = options?.signal;
  const runId = `net-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = Date.now();
  const isPeak = isPeakHour(startedAt);

  const cards: NetworkScoreCard[] = [];
  const burstSamples: NetworkBurstSample[] = [];
  const heartbeatSamples: NetworkHeartbeatSample[] = [];
  let lastEmit = 0;

  const emitProgress = (
    stepIndex: number,
    stepName: string,
    percent: number,
    force = false,
    partialMetrics?: NetworkAuditProgressEvent['partialMetrics'],
  ) => {
    if (!options?.onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < PROGRESS_THROTTLE_MS) return;
    lastEmit = now;
    options.onProgress({
      runId,
      stepIndex,
      stepName,
      percent: Math.min(100, Math.max(0, Math.round(percent))),
      cards: [...cards],
      burstSamples: [...burstSamples],
      heartbeatSamples: [...heartbeatSamples],
      partialMetrics,
    });
  };

  // Step 1: Proxy topology + local baseline
  emitProgress(1, '探测代理形态与本地宽带基线', 8, true);
  const { topology, effectiveProxy } = await detectProxyTopology(config, hooks?.skipSystemProbe);
  let localBaseline: NetworkLocalBaseline | undefined;
  if (config.enableLocalBaseline) {
    localBaseline = await runLocalBaselineProbe(
      hooks?.baselineHost ?? '223.5.5.5',
      hooks?.baselinePort ?? 443,
      hooks?.baselineCount ?? 10,
      signal,
    );
  }
  const topoDetail = localBaseline
    ? `${topology.effectiveRoute}；本地基线丢包 ${localBaseline.lossRatePct}%（均 ${localBaseline.avgMs}ms）`
    : topology.effectiveRoute;
  cards.push({
    id: 'proxy-topology',
    title: '代理形态与本地基线',
    light: localBaseline?.localUnstable ? 'yellow' : topology.light,
    headline: localBaseline?.localUnstable
      ? '本地 Wi-Fi/宽带本身存在丢包抖动'
      : topology.mode === 'tun_and_sysproxy'
        ? 'TUN 与系统代理双开预警'
        : topology.mode === 'tun_only'
          ? '纯 TUN 模式'
          : topology.mode === 'sysproxy_only'
            ? '纯系统代理模式'
            : '直连模式',
    detail: topoDetail,
    metric: localBaseline ? `基线丢包 ${localBaseline.lossRatePct}%` : topology.mode,
  });
  emitProgress(1, '已完成代理形态与本地基线探测', 15, true);

  // Step 2: Exit IP + Geo + CF Shield
  throwIfAborted(signal);
  emitProgress(2, '检测出口 IP 定位与弹盾状态', 20, true);
  const traceUrl = hooks?.traceUrl ?? 'https://www.cloudflare.com/cdn-cgi/trace';
  const geoUrls = hooks?.geoUrls ?? ['https://ipapi.co/json/', 'https://ipinfo.io/json'];

  const traceRes = await performHttpRequest(traceUrl, 'GET', effectiveProxy, config.timeoutMs, signal, {
    allowInsecureTls: hooks?.allowInsecureTls,
  });
  const traceData = traceRes.ok ? parseCfTrace(traceRes.body) : {};
  let cfShieldTriggered = isCfShieldResponse(traceRes);
  const sources: string[] = [];
  if (traceRes.ok && (traceData.ip || traceData.loc)) sources.push('Cloudflare Trace');

  let geoIp = '';
  let geoCountry = '';
  let geoCity = '';
  let geoAsn = '';
  for (const gUrl of geoUrls) {
    throwIfAborted(signal);
    const gRes = await performHttpRequest(gUrl, 'GET', effectiveProxy, config.timeoutMs, signal, {
      allowInsecureTls: hooks?.allowInsecureTls,
    });
    if (isCfShieldResponse(gRes)) cfShieldTriggered = true;
    if (gRes.ok && gRes.statusCode && gRes.statusCode >= 200 && gRes.statusCode < 300) {
      try {
        const j = JSON.parse(gRes.body) as Record<string, unknown>;
        geoIp = String(j.ip || '');
        geoCountry = String(j.country_code || j.country || '').toUpperCase();
        geoCity = String(j.city || j.region || '');
        geoAsn = String(j.org || j.asn || '');
        sources.push(new URL(gUrl).hostname);
        if (geoCountry) break;
      } catch {
        // fallback next geo source
      }
    }
  }

  const rawExitIp = geoIp || traceData.ip || '';
  const maskedIp = maskIpAddress(rawExitIp);
  const countryCode = (traceData.loc || geoCountry || 'UNKNOWN').toUpperCase();
  const cityOrColo = [geoCity, traceData.colo].filter(Boolean).join(' / ') || '未知机房';
  const geoConsistent =
    !traceData.loc || !geoCountry || traceData.loc.toUpperCase() === geoCountry.toUpperCase();
  const regionMatched = isRegionMatch(countryCode, config.expectedRegion);

  let exitLight: TrafficLight = 'green';
  if (!rawExitIp && countryCode === 'UNKNOWN') exitLight = 'red';
  else if (!regionMatched || cfShieldTriggered) exitLight = 'red';
  else if (!geoConsistent) exitLight = 'yellow';

  const exitIp: NetworkExitIpInfo = {
    maskedIp,
    ...(!config.maskIpInUi && rawExitIp ? { uiDisplayIp: rawExitIp } : {}),
    countryCode,
    cityOrColo,
    asnOrOrg: redactIpsInText(geoAsn || '未知运营商'),
    cfShieldTriggered,
    regionMatched,
    geoConsistent,
    sources,
    light: exitLight,
  };
  cards.push({
    id: 'exit-ip',
    title: '出口地区与弹盾检测',
    light: exitLight,
    headline: cfShieldTriggered
      ? '触发 Cloudflare 人机验证盾'
      : regionMatched
        ? `命中期望地区（${countryCode}）`
        : countryCode === 'UNKNOWN'
          ? '无法获取出口定位'
          : `地区不符（实出 ${countryCode} / 期望 ${config.expectedRegion}）`,
    detail: `出口 ${config.maskIpInUi ? maskedIp : rawExitIp || maskedIp} · ${cityOrColo} · ${sources.join(' + ') || '无响应'}`,
    metric: countryCode,
  });
  emitProgress(2, '已完成出口 IP 与弹盾检测', 28, true);

  // Step 3: Target service availability & region compliance
  throwIfAborted(signal);
  emitProgress(3, '检测目标服务可用性与锁区特征', 32, true);
  const targets = resolveTargets(config);
  const targetItems: NetworkTargetCheckItem[] = [];
  for (const url of targets.urls) {
    throwIfAborted(signal);
    const res = await performHttpRequest(url, 'GET', effectiveProxy, config.timeoutMs, signal, {
      allowInsecureTls: hooks?.allowInsecureTls,
    });
    const redirectTo = res.headers.location;
    const shieldDetected = isCfShieldResponse(res);
    const regionBlocked =
      res.statusCode === 451 ||
      /unsupported[-_ ]?(?:country|region)|not available in your country/i.test(
        `${redirectTo || ''} ${res.body}`,
      );
    const ok = Boolean(
      res.ok &&
        res.statusCode &&
        res.statusCode >= 200 &&
        res.statusCode < 400 &&
        !regionBlocked &&
        !shieldDetected,
    );
    targetItems.push({
      url,
      ok,
      statusCode: res.statusCode,
      latencyMs: res.latencyMs,
      redirectTo,
      regionBlocked,
      shieldDetected,
      error: res.error,
    });
  }
  const anyBlocked = targetItems.some((i) => i.regionBlocked || i.shieldDetected);
  const anyRateLimitOrDeny = targetItems.some((i) => i.statusCode === 403 || i.statusCode === 429);
  const allOk = targetItems.length > 0 && targetItems.every((i) => i.ok);
  const targetLight: TrafficLight =
    anyBlocked || targetItems.every((i) => !i.ok)
      ? 'red'
      : allOk && !anyRateLimitOrDeny
        ? 'green'
        : 'yellow';
  cards.push({
    id: 'target-check',
    title: '目标服务可用性',
    light: targetLight,
    headline: anyBlocked
      ? '存在锁区或人机验证拦截'
      : anyRateLimitOrDeny
        ? '部分目标返回 403/429（疑似风控或限流）'
        : allOk
          ? `${targetItems.length} 个目标全部可达`
          : '部分目标异常或状态码非 2xx/3xx',
    detail: targetItems
      .map((t) => `${new URL(t.url).hostname}: ${t.statusCode ?? t.error ?? '失败'} (${t.latencyMs}ms)`)
      .join(' · '),
    metric: targetItems[0]?.statusCode ? `HTTP ${targetItems[0].statusCode}` : '异常',
  });
  emitProgress(3, '已完成目标服务可用性检测', 38, true);

  // Step 4: Real reused-connection network RTT & jitter (separately record TCP+TLS handshakeMs)
  throwIfAborted(signal);
  const burstHostHeader =
    targets.keepAlivePort === 443 || targets.keepAlivePort === 80
      ? targets.keepAliveHost
      : `${targets.keepAliveHost}:${targets.keepAlivePort}`;
  let burstHandshakeMs: number | undefined;
  let burstSock = null as (net.Socket | tls.TLSSocket | null);
  const useTlsBurst = !(targets.usePlainHttpKeepAlive || hooks?.keepAliveUsePlainHttp);
  const openBurstSocket = async () => {
    const hsStart = Date.now();
    const sock = await openTargetStream(
      targets.keepAliveHost,
      targets.keepAlivePort,
      useTlsBurst,
      effectiveProxy,
      config.timeoutMs,
      signal,
      hooks?.allowInsecureTls,
    );
    if (burstHandshakeMs === undefined) {
      burstHandshakeMs = Date.now() - hsStart;
    }
    return sock;
  };

  emitProgress(4, `连续延迟压测（0/${config.burstCount}）`, 40, true);
  try {
    for (let i = 0; i < config.burstCount; i++) {
      throwIfAborted(signal);
      const reqStart = Date.now();
      let isOk = false;
      let statusCode: number | undefined;
      let errMsg: string | undefined;

      try {
        if (!burstSock || burstSock.destroyed) {
          burstSock = await openBurstSocket();
        }
        const hb = await sendKeepAliveHeartbeat(
          burstSock,
          burstHostHeader,
          targets.keepAlivePath,
          config.timeoutMs,
          signal,
        );
        if (hb.error === 'ABORTED' || signal?.aborted) {
          const e = new Error('ABORTED');
          e.name = 'AbortError';
          throw e;
        }
        statusCode = hb.statusCode;
        if (hb.error) {
          errMsg = hb.error;
          burstSock.destroy();
          burstSock = null;
        } else {
          isOk = Boolean(
            statusCode && statusCode < 500 && statusCode !== 403 && statusCode !== 429,
          );
          if (!isOk) {
            errMsg =
              statusCode === 429
                ? 'HTTP 429 限流'
                : statusCode === 403
                  ? 'HTTP 403 风控拒绝'
                  : statusCode
                    ? `HTTP ${statusCode}`
                    : '请求失败';
          }
          if (hb.connectionClose) {
            burstSock.destroy();
            burstSock = null;
          }
        }
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        errMsg = err instanceof Error ? err.message : '请求失败';
        burstSock?.destroy();
        burstSock = null;
      }

      const latencyMs = Date.now() - reqStart;
      burstSamples.push({
        index: i + 1,
        ok: isOk,
        latencyMs,
        statusCode,
        error: isOk ? undefined : errMsg,
      });
      const partial = calcBurstStats(burstSamples, config);
      emitProgress(
        4,
        `连续延迟压测（${i + 1}/${config.burstCount}）`,
        40 + ((i + 1) / config.burstCount) * 25,
        i === config.burstCount - 1,
        {
          avgMs: partial.avgMs,
          p95Ms: partial.p95Ms,
          jitterMs: partial.jitterMs,
          failRatePct: partial.failRatePct,
          riskBlockCount: (partial.rateLimitedCount ?? 0) + (partial.forbiddenCount ?? 0),
        },
      );
      if (i < config.burstCount - 1) await sleepAbortable(60, signal);
    }
  } finally {
    burstSock?.destroy();
    burstSock = null;
  }

  const burstStats = calcBurstStats(burstSamples, config);
  if (burstHandshakeMs !== undefined) {
    burstStats.handshakeMs = burstHandshakeMs;
  }
  cards.push({
    id: 'burst-latency',
    title: '连续延迟与抖动压测',
    light: burstStats.light,
    headline:
      burstStats.failCount > 0
        ? `失败 ${burstStats.failCount}/${burstStats.total} 次（${burstStats.failRatePct}%）`
        : burstStats.avgMs <= config.greenLatencyMs
          ? `零失败 · 均延迟 ${burstStats.avgMs}ms`
          : `零失败 · 偏慢（均 ${burstStats.avgMs}ms）`,
    detail: `复用连接真实 RTT${burstHandshakeMs !== undefined ? ` · 首次握手 ${burstHandshakeMs}ms` : ''} · Min ${burstStats.minMs} / P50 ${burstStats.p50Ms} / P95 ${burstStats.p95Ms} / Max ${burstStats.maxMs}ms · 抖动 ${burstStats.jitterMs}ms`,
    metric: `Avg ${burstStats.avgMs}ms`,
  });
  emitProgress(4, '已完成连续延迟压测', 66, true);

  // Step 5: Persistent Keep-Alive TCP + TLS Heartbeat
  throwIfAborted(signal);
  const kaHostPort = `${targets.keepAliveHost}:${targets.keepAlivePort}`;
  const expectedBeats = Math.max(
    1,
    Math.floor((config.keepAliveSeconds * 1000) / config.heartbeatIntervalMs),
  );
  let activeSock = null as (net.Socket | tls.TLSSocket | null);
  let idleDropped = false;
  let idleDropError = '';
  let connectionReused = false;
  let okHeartbeats = 0;
  let gracefulReconnects = 0;
  let realTlsDrops = 0;
  const hostHeader = targets.keepAlivePort === 443 || targets.keepAlivePort === 80
    ? targets.keepAliveHost
    : `${targets.keepAliveHost}:${targets.keepAlivePort}`;

  const onIdleClose = () => {
    if (!idleDropped) {
      idleDropped = true;
      idleDropError = '空闲保活期间连接被断开';
    }
  };
  const onIdleError = (err: Error) => {
    idleDropped = true;
    idleDropError = err.message || 'TLS/Socket 空闲异常';
  };

  const ensureSocket = async () => {
    idleDropped = false;
    idleDropError = '';
      activeSock = await openTargetStream(
        targets.keepAliveHost,
        targets.keepAlivePort,
        !(targets.usePlainHttpKeepAlive || hooks?.keepAliveUsePlainHttp),
        effectiveProxy,
        config.timeoutMs,
        signal,
        hooks?.allowInsecureTls,
      );
    activeSock.once('close', onIdleClose);
    activeSock.once('error', onIdleError);
  };

  try {
    emitProgress(5, `长连接保活心跳（0/${expectedBeats}）`, 68, true);
    for (let i = 0; i < expectedBeats; i++) {
      throwIfAborted(signal);
      const beatStart = Date.now();
      let needReconnect = false;
      let beatKind: NetworkHeartbeatSample['kind'] = 'ok';
      let beatErr: string | undefined;
      let beatStatus: number | undefined;

      if (!activeSock || activeSock.destroyed || idleDropped) {
        if (i > 0 && idleDropped) {
          realTlsDrops += 1;
          beatKind = 'tls_drop';
          beatErr = idleDropError || '保活期间断流重连';
        }
        try {
          await ensureSocket();
        } catch (err) {
          if (signal?.aborted) throw err;
          realTlsDrops += 1;
          beatKind = 'tls_drop';
          beatErr = err instanceof Error ? err.message : '建连失败';
          heartbeatSamples.push({
            index: i + 1,
            ts: Date.now(),
            ok: false,
            rttMs: Date.now() - beatStart,
            kind: 'tls_drop',
            error: beatErr,
          });
          emitProgress(
            5,
            `长连接保活心跳（${i + 1}/${expectedBeats}）`,
            68 + ((i + 1) / expectedBeats) * 20,
            true,
            { realTlsDrops, gracefulReconnects },
          );
          if (i < expectedBeats - 1) await sleepAbortable(config.heartbeatIntervalMs, signal);
          continue;
        }
      } else if (i > 0) {
        connectionReused = true;
      }

      if (activeSock) {
        activeSock.removeListener('close', onIdleClose);
        activeSock.removeListener('error', onIdleError);
        const hb = await sendKeepAliveHeartbeat(
          activeSock,
          hostHeader,
          targets.keepAlivePath,
          config.timeoutMs,
          signal,
        );
        beatStatus = hb.statusCode;
        if (hb.error === 'ABORTED' || signal?.aborted) {
          const e = new Error('ABORTED');
          e.name = 'AbortError';
          throw e;
        }
        if (hb.error) {
          realTlsDrops += 1;
          beatKind = 'tls_drop';
          beatErr = hb.error;
          activeSock.destroy();
          activeSock = null;
          needReconnect = true;
        } else if (hb.connectionClose) {
          gracefulReconnects += 1;
          beatKind = 'graceful_reconnect';
          okHeartbeats += 1;
          activeSock.destroy();
          activeSock = null;
          needReconnect = false;
        } else {
          okHeartbeats += 1;
          activeSock.once('close', onIdleClose);
          activeSock.once('error', onIdleError);
        }
      }

      heartbeatSamples.push({
        index: i + 1,
        ts: Date.now(),
        ok: beatKind !== 'tls_drop',
        rttMs: Date.now() - beatStart,
        kind: beatKind,
        statusCode: beatStatus,
        error: beatErr,
      });

      emitProgress(
        5,
        `长连接保活心跳（${i + 1}/${expectedBeats}）`,
        68 + ((i + 1) / expectedBeats) * 20,
        needReconnect || i === expectedBeats - 1,
        { realTlsDrops, gracefulReconnects },
      );

      if (i < expectedBeats - 1) {
        await sleepAbortable(config.heartbeatIntervalMs, signal);
      }
    }
  } finally {
    if (activeSock) {
      activeSock.removeListener('close', onIdleClose);
      activeSock.removeListener('error', onIdleError);
      activeSock.destroy();
      activeSock = null;
    }
  }

  const kaLight: TrafficLight =
    realTlsDrops === 0 ? 'green' : realTlsDrops <= config.yellowTlsDrops ? 'yellow' : 'red';
  const keepAliveStats: NetworkKeepAliveStats = {
    targetHostPort: kaHostPort,
    durationSec: config.keepAliveSeconds,
    totalHeartbeats: heartbeatSamples.length,
    okHeartbeats,
    gracefulReconnects,
    realTlsDrops,
    connectionReused,
    samples: heartbeatSamples,
    light: kaLight,
  };
  cards.push({
    id: 'keep-alive',
    title: '真实长连接 TLS 保活',
    light: kaLight,
    headline:
      realTlsDrops === 0
        ? `稳定保活 · 0 次真实断流`
        : `发生 ${realTlsDrops} 次真实断流重连`,
    detail: `心跳 ${keepAliveStats.totalHeartbeats} 次 · 正常 ${okHeartbeats} · 服务端轮换 ${gracefulReconnects} 次 · ${connectionReused ? '已复用单连接' : '单次建连'}`,
    metric: `断流 ${realTlsDrops} 次`,
  });
  emitProgress(5, '已完成长连接保活测试', 90, true);

  // Step 6: DNS & IPv6 leak check
  throwIfAborted(signal);
  emitProgress(6, '检查 DNS 与 IPv6 泄漏风险', 93, true);
  let dnsServers: string[] = [];
  try {
    dnsServers = dns.getServers();
  } catch {
    dnsServers = [];
  }
  const hasFakeIpOrLocalDns = dnsServers.some(
    (s) => s.startsWith('198.18.') || s.startsWith('198.19.') || s === '127.0.0.1' || s === '::1',
  );
  let ipv6Reachable = false;
  let maskedIpv6: string | undefined;
  let ipv6Country: string | undefined;
  let ipv6LeakRisk = false;
  if (!hooks?.skipSystemProbe || hooks?.ipv6TraceUrl) {
    const v6Res = await performHttpRequest(
      hooks?.ipv6TraceUrl ?? 'https://www.cloudflare.com/cdn-cgi/trace',
      'GET',
      null,
      Math.min(3500, config.timeoutMs),
      signal,
      { allowInsecureTls: hooks?.allowInsecureTls, family: 6 },
    );
    if (v6Res.ok && v6Res.body) {
      const parsed6 = parseCfTrace(v6Res.body);
      if (parsed6.ip && net.isIPv6(parsed6.ip)) {
        ipv6Reachable = true;
        maskedIpv6 = maskIpAddress(parsed6.ip);
        ipv6Country = parsed6.loc;
        if (parsed6.loc && !isRegionMatch(parsed6.loc, config.expectedRegion)) {
          ipv6LeakRisk = true;
        }
      }
    }
  }
  const dnsLight: TrafficLight = ipv6LeakRisk ? 'yellow' : 'green';
  const dnsSummary = ipv6LeakRisk
    ? `检测到 IPv6 出口（${maskedIpv6} / ${ipv6Country}）与期望地区不一致，可能存在绕过代理风险`
    : ipv6Reachable
      ? `IPv6 可达（${maskedIpv6} / ${ipv6Country || '未知'}），未见地区异常`
      : hasFakeIpOrLocalDns
        ? '未见 IPv6 泄漏，当前使用本地/Fake-IP DNS 接管'
        : '未见 IPv6 泄漏（当前无公网 IPv6 直出）';
  const dnsIpv6Check: NetworkDnsIpv6Check = {
    dnsServers,
    hasFakeIpOrLocalDns,
    ipv6Reachable,
    maskedIpv6,
    ipv6Country,
    ipv6LeakRisk,
    light: dnsLight,
    summary: dnsSummary,
  };
  cards.push({
    id: 'dns-ipv6',
    title: 'DNS 与 IPv6 泄漏检查',
    light: dnsLight,
    headline: ipv6LeakRisk ? '疑似 IPv6 分流泄漏' : '未发现泄漏风险',
    detail: dnsSummary,
    metric: ipv6Reachable ? `IPv6 ${ipv6Country || ''}`.trim() : '无 IPv6 泄漏',
  });

  // Step 7: Lightweight concurrent streaming download speed test (up to 4 MB in memory, never touches disk)
  let downloadSpeed: NetworkDownloadSpeedStats | undefined;
  const shouldRunDownload = !hooks?.skipDownloadTest && (!hooks?.skipSystemProbe || Boolean(hooks?.downloadTestUrl));
  if (shouldRunDownload) {
    throwIfAborted(signal);
    emitProgress(7, '正在测试稳态下载速度（双连接内存流，不落盘）', 95, true);
    const dlCandidates = hooks?.downloadTestUrl
      ? [hooks.downloadTestUrl]
      : [
          'https://speed.cloudflare.com/__down?bytes=2097152',
          'https://cachefly.cachefly.net/10mb.test',
        ];
    for (const dlUrl of dlCandidates) {
      throwIfAborted(signal);
      downloadSpeed = await measureDownloadSpeed(
        dlUrl,
        effectiveProxy,
        config.timeoutMs,
        signal,
        hooks?.allowInsecureTls,
      );
      if (downloadSpeed.ok || downloadSpeed.error === 'ABORTED') break;
    }
    if (downloadSpeed) {
      cards.push({
        id: 'download-speed',
        title: '下载速度（参考）',
        light: downloadSpeed.light,
        headline: downloadSpeed.ok
          ? `${downloadSpeed.speedMBps.toFixed(2)} MB/s（${downloadSpeed.speedMbps.toFixed(1)} Mbps）`
          : '下载测速未完成',
        detail: downloadSpeed.ok
          ? `双连接稳态测速（${downloadSpeed.sourceLabel}，实收 ${(downloadSpeed.bytesReceived / 1024 / 1024).toFixed(2)} MB，不写磁盘）；AI 对话主要看延迟与长连接稳定，此项仅供参考`
          : `${downloadSpeed.sourceLabel}：${downloadSpeed.error ?? '网络异常'}（不影响延迟与长连接判定）`,
        metric: downloadSpeed.ok ? `${downloadSpeed.speedMbps.toFixed(1)} Mbps` : '失败',
      });
      emitProgress(7, '已完成下载速度测试', 98, true, {
        downloadMbps: downloadSpeed.ok ? downloadSpeed.speedMbps : undefined,
        downloadMBps: downloadSpeed.ok ? downloadSpeed.speedMBps : undefined,
      });
    }
  }

  // Step 8: Overall verdict & advices
  const anyRed = cards.some((c) => c.light === 'red');
  const anyYellow = cards.some((c) => c.light === 'yellow');
  let overallGrade: NetworkOverallGrade = 'good';
  let overallLabel = '本次实测可用';
  if (anyRed) {
    overallGrade = 'bad';
    overallLabel = '不建议请换节点';
  } else if (anyYellow) {
    overallGrade = 'warn';
    overallLabel = '勉强可用需观察';
  }

  const advices: string[] = [];
  const verdictReasons: string[] = [];
  if (localBaseline?.localUnstable) {
    const msg = '本地 Wi-Fi/宽带对 223.5.5.5 出现 >5% 丢包，建议优先排查路由器/Wi-Fi 信号，不要直接误判为代理节点故障。';
    advices.push(msg);
    verdictReasons.push(`本地宽带基线丢包 ${localBaseline.lossRatePct}%，存在本地网络抖动。`);
  }
  if (topology.mode === 'tun_and_sysproxy') {
    const msg = '检测到 TUN 虚拟网卡与系统代理同时开启，建议二选一避免规则打架或重复转发。';
    advices.push(msg);
    verdictReasons.push('TUN 与系统代理双开，可能出现规则冲突。');
  }
  if (cfShieldTriggered) {
    const msg = '当前出口 IP 触发了 Cloudflare 人机验证盾，该节点 IP 污点较高，建议切换住宅或低风控节点。';
    advices.push(msg);
    verdictReasons.push('出口 IP 触发 Cloudflare 人机验证盾。');
  }
  if (anyRateLimitOrDeny) {
    const msg = '有目标站点返回 HTTP 403/429，说明节点出口可能触发了限流或风控，实际对话时可能出现报错。';
    advices.push(msg);
    verdictReasons.push('目标站点探测返回 HTTP 403/429（风控或限流）。');
  }
  if (!regionMatched && countryCode !== 'UNKNOWN') {
    const msg = `实际出口地区为 ${countryCode}，与期望地区 ${config.expectedRegion} 不符，请检查节点标签与分流规则。`;
    advices.push(msg);
    verdictReasons.push(`出口地区 ${countryCode} 与期望地区 ${config.expectedRegion} 不符。`);
  }
  if ((burstStats.rateLimitedCount ?? 0) > 0 || (burstStats.forbiddenCount ?? 0) > 0) {
    const rl = burstStats.rateLimitedCount ?? 0;
    const fb = burstStats.forbiddenCount ?? 0;
    verdictReasons.push(
      `连续压测出现 ${rl > 0 ? `HTTP 429 限流 ${rl} 次` : ''}${rl > 0 && fb > 0 ? '、' : ''}${fb > 0 ? `HTTP 403 风控 ${fb} 次` : ''}，已计入失败率。`,
    );
  }
  if (burstStats.failCount > 0) {
    advices.push(`连续压测失败率 ${burstStats.failRatePct}%，建议避开晚高峰或更换更稳定的线路。`);
    verdictReasons.push(`连续压测失败 ${burstStats.failCount}/${burstStats.total} 次（失败率 ${burstStats.failRatePct}%）。`);
  }
  if (burstStats.highTailSpike) {
    advices.push(`存在明显尾部延迟尖刺（平均 ${burstStats.avgMs}ms，但 P95 达 ${burstStats.p95Ms}ms），实际使用可能偶发卡顿。`);
    verdictReasons.push(`尾部延迟尖刺明显（平均 ${burstStats.avgMs}ms，P95 达 ${burstStats.p95Ms}ms）。`);
  }
  if (burstStats.highJitter) {
    advices.push(`连续延迟抖动偏高（jitter ${burstStats.jitterMs}ms），线路稳定性一般。`);
    verdictReasons.push(`连续延迟抖动偏高（Jitter ${burstStats.jitterMs}ms）。`);
  }
  if (realTlsDrops > 0) {
    advices.push(`真实长连接发生 ${realTlsDrops} 次异常断流，可能影响对话流式输出与编辑器连接稳定性。`);
    verdictReasons.push(`长连接保活发生 ${realTlsDrops} 次异常断流。`);
  }
  if (ipv6LeakRisk) {
    advices.push('存在 IPv6 绕过代理直连迹象，可在代理客户端中关闭 IPv6 或开启 IPv6 接管。');
    verdictReasons.push('检测到 IPv6 出口与期望地区不一致，存在分流泄漏风险。');
  }
  if (downloadSpeed) {
    if (!downloadSpeed.ok) {
      advices.push(`下载测速未完成（${downloadSpeed.error ?? '网络异常'}），可能仅是测速源受限；AI 对话仍以延迟与长连接稳定为准。`);
      verdictReasons.push(`参考项下载测速未完成（${downloadSpeed.error ?? '网络异常'}）。`);
    } else if (downloadSpeed.speedMbps < 15) {
      advices.push(`参考下载速度为 ${downloadSpeed.speedMbps.toFixed(1)} Mbps（${downloadSpeed.speedMBps.toFixed(2)} MB/s），低于 15 Mbps 舒适线；但若延迟低且无断流，日常 AI 对话仍可流畅使用。`);
      verdictReasons.push(`参考项下载速度 ${downloadSpeed.speedMbps.toFixed(1)} Mbps（低于 15 Mbps 建议线，仅作提示不判红灯）。`);
    }
  }
  if (advices.length === 0) {
    advices.push(
      isPeak
        ? '本次晚高峰实测指标均在健康区间；节点表现仍可能随线路调整变化。'
        : '本次非晚高峰实测指标良好，仅供参考；建议在晚高峰（20:00-23:00）用标准或深度模式再复测一次。',
    );
  }

  const overallSummary = localBaseline?.localUnstable
    ? `优先提示：本地宽带基线抖动（丢包 ${localBaseline.lossRatePct}%）。${advices[1] ?? ''}`.trim()
    : `本次实测：出口 ${countryCode}（${maskedIp}），均延迟 ${burstStats.avgMs}ms / P95 ${burstStats.p95Ms}ms / 抖动 ${burstStats.jitterMs}ms${
        downloadSpeed?.ok ? `，下载 ${downloadSpeed.speedMBps.toFixed(2)} MB/s（${downloadSpeed.speedMbps.toFixed(1)} Mbps）` : ''
      }，失败率 ${burstStats.failRatePct}%，真实断流 ${realTlsDrops} 次。`;

  const finishedAt = Date.now();
  const result: NetworkAuditResult = {
    id: runId,
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    isPeakHour: isPeak,
    config,
    proxyTopology: topology,
    localBaseline,
    exitIp,
    targetCheck: { items: targetItems, light: targetLight },
    burstStats,
    keepAliveStats,
    dnsIpv6Check,
    downloadSpeed,
    cards,
    overallGrade,
    overallLabel,
    overallSummary,
    verdictReasons,
    advices,
  };

  if (!hooks?.skipHistoryPersist) {
    await saveNetworkAuditRecord(result, hooks?.dataDir);
  }
  emitProgress(7, '测评完成', 100, true);
  return result;
}
