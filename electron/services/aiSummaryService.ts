import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiModelOption,
  AiSummaryConfig,
  DeleteVerdict,
  LocalAiDetection,
  PurposeRequest,
  PurposeSummary,
} from '../../src/shared/types';
import { formatBytesCompact, isInsideAllowedRoots, isSensitivePath } from '../scanners/fsUtils';
import { getAppDataDir, loadConfig } from './configStore';
import { analyzePurposeLocal, getAllowedInspectRoots } from './purposeAnalyzer';

const MAX_DISK_CACHE = 300;
const MAX_SNIPPET_BYTES = 3072;

type AiCacheMap = Record<string, PurposeSummary>;

function getAiCachePath(): string {
  return path.join(getAppDataDir(), 'ai-summary-cache.json');
}

function isLocalhostUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
}

function isOpenCodeEndpoint(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return (
      u.hostname === 'opencode.ai' ||
      u.hostname.endsWith('.opencode.ai') ||
      /\/(?:zen|inference)\/go\b/i.test(u.pathname)
    );
  } catch {
    return /opencode\.ai/i.test(urlStr);
  }
}

function buildAiRequestHeaders(ai: AiSummaryConfig, endpoint: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (ai.apiKey?.trim()) {
    headers.Authorization = `Bearer ${ai.apiKey.trim()}`;
  }
  if (isOpenCodeEndpoint(endpoint)) {
    const seed = crypto
      .createHash('sha256')
      .update(`${endpoint}|${ai.model.trim()}|agent-manager`)
      .digest('hex')
      .slice(0, 16);
    headers['x-opencode-session'] = `ses_am_${seed}`;
    headers['x-opencode-client'] = 'agent-manager';
  }
  return headers;
}

function normalizeEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function redactSensitiveText(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*["']?)[^\s"',}\r\n]{6,}/gi,
      '$1[REDACTED]',
    );
}

async function loadAiCache(): Promise<AiCacheMap> {
  try {
    const raw = await fs.promises.readFile(getAiCachePath(), 'utf8');
    const parsed = JSON.parse(raw) as AiCacheMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function saveAiCache(cache: AiCacheMap): Promise<void> {
  const keys = Object.keys(cache);
  if (keys.length > MAX_DISK_CACHE) {
    keys.sort((a, b) => (cache[a]?.generatedAt ?? 0) - (cache[b]?.generatedAt ?? 0));
    for (const k of keys.slice(0, keys.length - MAX_DISK_CACHE)) {
      delete cache[k];
    }
  }
  const target = getAiCachePath();
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(cache), 'utf8');
  await fs.promises.rename(tmp, target);
}

export function validateAiBaseUrl(rawUrl: string): { ok: boolean; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Base URL 格式无效' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Base URL 必须以 http:// 或 https:// 开头' };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    /^169\.254\./.test(host) ||
    /^::ffff:169\.254\./.test(host) ||
    /^::ffff:a9fe:/i.test(host) ||
    host === '100.100.100.200' ||
    host === '::ffff:100.100.100.200' ||
    host === '::ffff:6464:64c8' ||
    host === 'metadata.google.internal'
  ) {
    return { ok: false, error: '禁止访问云元数据地址' };
  }
  return { ok: true };
}

function validateAiConfig(ai: AiSummaryConfig | undefined): {
  ok: boolean;
  error?: string;
} {
  if (!ai || !ai.baseUrl?.trim() || !ai.model?.trim()) {
    return {
      ok: false,
      error: '尚未配置 AI 接口，请前往设置页填写 DeepSeek / OpenAI / Ollama 配置',
    };
  }
  const urlCheck = validateAiBaseUrl(ai.baseUrl);
  if (!urlCheck.ok) return urlCheck;
  if (!ai.apiKey?.trim() && ai.provider !== 'ollama' && !isLocalhostUrl(ai.baseUrl)) {
    return { ok: false, error: '请填写 API Key（本地 Ollama 可留空）' };
  }
  return { ok: true };
}

function buildShortRelPath(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  return parts.slice(-3).join('/');
}

async function buildSafeSnippet(req: PurposeRequest): Promise<string> {
  const allowedRoots = getAllowedInspectRoots();
  if (!isInsideAllowedRoots(req.path, allowedRoots) || isSensitivePath(req.path)) {
    return '';
  }

  try {
    const lst = await fs.promises.lstat(req.path);
    if (lst.isSymbolicLink()) return '';
    const real = await fs.promises.realpath(req.path);
    if (!isInsideAllowedRoots(real, allowedRoots) || isSensitivePath(real)) return '';

    if (lst.isDirectory()) {
      const entries = await fs.promises.readdir(req.path, { withFileTypes: true });
      const names = entries.slice(0, 15).map((e) => `${e.isDirectory() ? '[目录]' : ''}${e.name}`);
      let noteHead = '';
      for (const candidate of ['task.md', 'walkthrough.md', 'implementation_plan.md']) {
        if (entries.some((e) => e.isFile() && e.name.toLowerCase() === candidate)) {
          const fh = await fs.promises.open(path.join(req.path, candidate), 'r');
          try {
            const buf = Buffer.alloc(1200);
            const { bytesRead } = await fh.read(buf, 0, 1200, 0);
            noteHead = `\n${candidate} 开头:\n${redactSensitiveText(buf.subarray(0, bytesRead).toString('utf8'))}`;
          } finally {
            await fh.close();
          }
          break;
        }
      }
      return `目录内前 ${names.length} 项：${names.join(', ')}${noteHead}`;
    }

    const ext = path.extname(req.path).toLowerCase();
    const isTextLike = [
      '.md', '.txt', '.json', '.jsonl', '.html', '.htm', '.csv', '.log',
      '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.ps1', '.bat', '.sh',
      '.yaml', '.yml', '.toml', '.go', '.rs', '.cpp', '.c', '.cs', '.srt', '.vtt',
    ].includes(ext);

    if (!isTextLike) return '';

    const fh = await fs.promises.open(req.path, 'r');
    try {
      const buf = Buffer.alloc(MAX_SNIPPET_BYTES);
      const { bytesRead } = await fh.read(buf, 0, MAX_SNIPPET_BYTES, 0);
      return redactSensitiveText(buf.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

function parseAiJson(rawText: string, fallback: PurposeSummary, modelLabel: string): PurposeSummary {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        headline?: string;
        detail?: string;
        deleteAdvice?: string;
        verdict?: string;
      };
      const v: DeleteVerdict =
        parsed.verdict === 'safe' || parsed.verdict === 'caution' || parsed.verdict === 'keep'
          ? parsed.verdict
          : fallback.verdict;
      if (parsed.headline && parsed.deleteAdvice) {
        return {
          source: 'ai',
          headline: redactSensitiveText(String(parsed.headline).slice(0, 60)),
          detail: redactSensitiveText(String(parsed.detail || fallback.detail).slice(0, 220)),
          deleteAdvice: redactSensitiveText(String(parsed.deleteAdvice).slice(0, 180)),
          verdict: v,
          confidence: 'high',
          signals: ['AI深度分析', modelLabel],
          modelLabel,
          generatedAt: Date.now(),
        };
      }
    } catch {
      // Fall through to plain text fallback
    }
  }

  return {
    source: 'ai',
    headline: redactSensitiveText(cleaned.split(/\r?\n/)[0]?.slice(0, 48) || fallback.headline),
    detail: redactSensitiveText(cleaned.slice(0, 220) || fallback.detail),
    deleteAdvice: fallback.deleteAdvice,
    verdict: fallback.verdict,
    confidence: 'medium',
    signals: ['AI文本总结', modelLabel],
    modelLabel,
    generatedAt: Date.now(),
  };
}

function normalizeModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/models$/i, '');
  return `${trimmed}/models`;
}

export async function fetchAiModels(
  ai: AiSummaryConfig,
): Promise<{ ok: boolean; models: AiModelOption[]; message?: string }> {
  const baseUrl = ai?.baseUrl?.trim() ?? '';
  if (!baseUrl) {
    return { ok: false, models: [], message: '请先填写以 http:// 或 https:// 开头的 Base URL' };
  }
  const urlCheck = validateAiBaseUrl(baseUrl);
  if (!urlCheck.ok) {
    return { ok: false, models: [], message: urlCheck.error };
  }
  const needsKey = ai.provider !== 'ollama' && !isLocalhostUrl(baseUrl);
  if (needsKey && !ai.apiKey?.trim()) {
    return { ok: false, models: [], message: '请先填写 API Key 再获取可用模型' };
  }

  const endpoint = normalizeModelsEndpoint(baseUrl);
  const headers = buildAiRequestHeaders({ ...ai, model: ai.model || 'models' }, endpoint);
  delete headers['Content-Type'];

  const parseModelsPayload = (data: unknown): AiModelOption[] => {
    const rawList: unknown[] = Array.isArray(data)
      ? data
      : data && typeof data === 'object'
        ? Array.isArray((data as Record<string, unknown>).data)
          ? ((data as Record<string, unknown>).data as unknown[])
          : Array.isArray((data as Record<string, unknown>).models)
            ? ((data as Record<string, unknown>).models as unknown[])
            : []
        : [];
    const seen = new Set<string>();
    const out: AiModelOption[] = [];
    for (const item of rawList) {
      let id = '';
      let label: string | undefined;
      if (typeof item === 'string') {
        id = item.trim();
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        id = String(obj.id || obj.name || '').trim();
        const display = String(obj.display_name || obj.displayName || obj.name || '').trim();
        if (display && display !== id) label = display;
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(label ? { id, label } : { id });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      // Fallback for local Ollama /api/tags
      if (isLocalhostUrl(baseUrl) && baseUrl.includes('11434')) {
        const ollama = await detectLocalOllama();
        if (ollama.available) {
          const models = ollama.models.map((id) => ({ id }));
          return { ok: true, models, message: `已从本机 Ollama 获取到 ${models.length} 个可用模型` };
        }
      }
      const errBody = await res.text().catch(() => '');
      return {
        ok: false,
        models: [],
        message: `HTTP ${res.status}：${redactSensitiveText(errBody.slice(0, 140)) || res.statusText}`,
      };
    }
    const json = (await res.json()) as unknown;
    const models = parseModelsPayload(json);
    if (models.length === 0) {
      return { ok: false, models: [], message: '接口返回成功，但未解析到可用模型列表' };
    }
    return {
      ok: true,
      models,
      message: `已获取到 ${models.length} 个可用模型，点击即可选用`,
    };
  } catch (err) {
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? '获取模型超时（12 秒），请检查网络或 Base URL'
        : redactSensitiveText(err instanceof Error ? err.message : '获取模型列表失败');
    return { ok: false, models: [], message: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function testAiConnection(
  ai: AiSummaryConfig,
): Promise<{ ok: boolean; latencyMs?: number; message: string }> {
  const valid = validateAiConfig(ai);
  if (!valid.ok) {
    return { ok: false, message: valid.error ?? '配置无效' };
  }

  const endpoint = normalizeEndpoint(ai.baseUrl);
  const headers = buildAiRequestHeaders(ai, endpoint);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const started = Date.now();
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({
        model: ai.model.trim(),
        messages: [{ role: 'user', content: '请只回复 OK' }],
        max_tokens: 16,
        temperature: 0,
      }),
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const safeErr = redactSensitiveText(errBody).slice(0, 140);
      const hint =
        isOpenCodeEndpoint(endpoint) && (res.status === 400 || res.status === 404)
          ? '（提示：OpenCode Go 模型名称需填账号实际可用的 ID，如 glm-5、kimi-k2.5、minimax-m2.5，勿填 Opencodego）'
          : '';
      return {
        ok: false,
        latencyMs,
        message: `HTTP ${res.status}：${safeErr || res.statusText}${hint}`,
      };
    }
    return {
      ok: true,
      latencyMs,
      message: `连接成功（${latencyMs} ms），模型 ${ai.model.trim()} 可用`,
    };
  } catch (err) {
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? '请求超时（15 秒），请检查网络或 Base URL'
        : redactSensitiveText(err instanceof Error ? err.message : '连接失败');
    return { ok: false, message: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function detectLocalOllama(): Promise<LocalAiDetection> {
  const baseUrl = 'http://127.0.0.1:11434/v1';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: controller.signal });
    if (!res.ok) return { available: false, baseUrl, models: [] };
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (data.models ?? [])
      .map((m) => m.name?.trim())
      .filter((n): n is string => Boolean(n));
    if (models.length === 0) {
      return { available: false, baseUrl, models: [] };
    }
    const preferred =
      models.find((n) => /qwen|deepseek|llama|gemma/i.test(n)) ?? models[0];
    return { available: true, baseUrl, models, recommendedModel: preferred };
  } catch {
    return { available: false, baseUrl, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

export async function summarizePurposeWithAi(
  req: PurposeRequest,
  forceRefresh = false,
): Promise<{ ok: boolean; summary?: PurposeSummary; error?: string; needsConfig?: boolean }> {
  const cfg = await loadConfig();
  let ai = cfg.ai;
  let valid = validateAiConfig(ai);
  if (!valid.ok || !ai || !ai.enabled) {
    const localOllama = await detectLocalOllama();
    if (localOllama.available && localOllama.recommendedModel) {
      ai = {
        enabled: true,
        provider: 'ollama',
        baseUrl: localOllama.baseUrl,
        apiKey: '',
        model: localOllama.recommendedModel,
      };
      valid = { ok: true };
    } else {
      return {
        ok: false,
        needsConfig: true,
        error: !valid.ok ? valid.error : 'AI 接口未启用，请在设置页保存配置',
      };
    }
  }

  // Hard security refusal for secrets & locked credentials
  const badge = req.cardBadge ?? '';
  if (
    isSensitivePath(req.path) ||
    (req.riskLevel === 'forbidden' && (badge.includes('密钥') || badge.includes('凭据')))
  ) {
    return {
      ok: false,
      error: '敏感凭据或密钥文件已硬锁定，禁止发送给 AI 接口分析。',
    };
  }

  const cacheKey = `${req.path}|${req.sizeBytes}|${req.mtimeMs}|${ai.model.trim()}`;
  const diskCache = await loadAiCache();
  if (!forceRefresh && diskCache[cacheKey]) {
    return { ok: true, summary: diskCache[cacheKey] };
  }

  const localBaseline = await analyzePurposeLocal(req);
  const snippet = await buildSafeSnippet(req);
  const relPath = buildShortRelPath(req.path);

  const systemPrompt =
    '你是桌面磁盘整理助手。请用最通俗的简体中文，告诉普通用户这个文件/目录具体用来干什么、用完能不能删。只输出严格 JSON，不要包含 Markdown 代码块或多余解释。格式：{"headline":"≤28字大白话用途","detail":"1-2句具体背景","deleteAdvice":"明确说明用完能不能删及影响","verdict":"safe|caution|keep"}';

  const userPrompt = [
    `名称：${req.name}`,
    `相对位置：${relPath}`,
    `大小：${formatBytesCompact(req.sizeBytes)}`,
    `来源：${req.origin}`,
    `风险分级：${req.riskLevel}`,
    `本地初判：${localBaseline.headline} | ${localBaseline.detail}`,
    snippet ? `脱敏内容摘要：\n${snippet}` : '（二进制或无文本片段，请结合名称与目录判断）',
  ].join('\n');

  const endpoint = normalizeEndpoint(ai.baseUrl);
  const headers = buildAiRequestHeaders(ai, endpoint);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({
        model: ai.model.trim(),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.2,
        max_tokens: 320,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const safeErr = redactSensitiveText(errBody).slice(0, 120);
      return {
        ok: false,
        error: `AI 请求失败（HTTP ${res.status}）：${safeErr || res.statusText}`,
      };
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content?.trim();
    if (!content) {
      return { ok: false, error: 'AI 返回内容为空，请稍后重试' };
    }

    const summary = parseAiJson(content, localBaseline, ai.model.trim());
    diskCache[cacheKey] = summary;
    await saveAiCache(diskCache).catch(() => {});
    return { ok: true, summary };
  } catch (err) {
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? 'AI 请求超时（20 秒）'
        : redactSensitiveText(err instanceof Error ? err.message : 'AI 请求失败');
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function reviewQuarantineItemsWithAi(
  activeItems: Array<{
    itemId: string;
    name: string;
    agent: string;
    category: string;
    sizeBytes: number;
    reason: string;
  }>,
): Promise<import('../../src/shared/types').QuarantineReviewResult> {
  const buildLocalFallback = (): import('../../src/shared/types').QuarantineReviewItem[] =>
    activeItems.map((it) => {
      const lower = `${it.name} ${it.category} ${it.reason}`.toLowerCase();
      if (/安装包|updater|installer|nupkg|blockmap|临时图片|图片缓存|request-images/.test(lower)) {
        return {
          itemId: it.itemId,
          name: it.name,
          verdict: 'delete',
          reason: '自动更新残留或可重建的临时缓存，不影响当前软件与对话，可放心彻底删除。',
        };
      }
      if (/agents\.md|gemini\.md|claude\.md|备份|backup|规则/.test(lower)) {
        return {
          itemId: it.itemId,
          name: it.name,
          verdict: 'keep',
          reason: '历史规则备份副本；若近期刚修改过规则，建议先暂留观察几天再彻底删除。',
        };
      }
      if (/源码|交付物|数据库|配置|skill|knowledge/.test(lower)) {
        return {
          itemId: it.itemId,
          name: it.name,
          verdict: 'restore',
          reason: '疑似重要资产或交付文件，建议优先原位还原后再人工核查。',
        };
      }
      return {
        itemId: it.itemId,
        name: it.name,
        verdict: 'keep',
        reason: '暂未匹配到高确定性垃圾特征，建议暂留观察或先人工确认内容。',
      };
    });

  const makeSummary = (items: import('../../src/shared/types').QuarantineReviewItem[]) => ({
    deleteCount: items.filter((x) => x.verdict === 'delete').length,
    keepCount: items.filter((x) => x.verdict === 'keep').length,
    restoreCount: items.filter((x) => x.verdict === 'restore').length,
  });

  if (activeItems.length === 0) {
    return {
      ok: true,
      source: 'local_fallback',
      summary: { deleteCount: 0, keepCount: 0, restoreCount: 0 },
      items: [],
    };
  }

  const redactedList = activeItems.map((it, idx) => ({
    idx: idx + 1,
    itemId: it.itemId,
    name: redactSensitiveText(it.name),
    agent: it.agent,
    category: redactSensitiveText(it.category),
    size: formatBytesCompact(it.sizeBytes),
    reason: redactSensitiveText(it.reason).slice(0, 100),
  }));

  const promptText = [
    '请帮我复检以下已放入安全隔离区的文件清单（仅含脱敏元数据，不含任何文件内容），判断每一项是「放心删除 / 暂留观察 / 建议还原」，并用一句大白话说明理由：',
    '',
    ...redactedList.map(
      (x) => `${x.idx}. [${x.agent}] ${x.name}（${x.category} · ${x.size}）— 隔离原因：${x.reason}`,
    ),
  ].join('\n');

  const cfg = await loadConfig();
  const ai = cfg.ai;
  const check = validateAiConfig(ai);
  if (!ai?.enabled || !check.ok) {
    const localItems = buildLocalFallback();
    return {
      ok: true,
      source: 'local_fallback',
      modelLabel: '本地规则复检兜底（未启用外部 AI）',
      summary: makeSummary(localItems),
      items: localItems,
      promptText,
    };
  }

  const endpoint = normalizeEndpoint(ai.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: buildAiRequestHeaders(ai, endpoint),
      signal: controller.signal,
      body: JSON.stringify({
        model: ai.model.trim(),
        temperature: 0.2,
        max_tokens: 900,
        messages: [
          {
            role: 'system',
            content:
              '你是谨慎的桌面清理复检助手。只输出 JSON 对象，格式：{"items":[{"itemId":"...","verdict":"delete|keep|restore","reason":"一句大白话中文理由"}]}。不确定时优先选 keep，疑似重要文档/代码/规则选 restore，明确旧安装包/临时缓存选 delete。',
          },
          {
            role: 'user',
            content: JSON.stringify(redactedList),
          },
        ],
      }),
    });
    if (!res.ok) {
      const localItems = buildLocalFallback();
      return {
        ok: true,
        source: 'local_fallback',
        modelLabel: '本地规则复检兜底（AI 接口请求失败）',
        summary: makeSummary(localItems),
        items: localItems,
        promptText,
      };
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) {
      const localItems = buildLocalFallback();
      return {
        ok: true,
        source: 'local_fallback',
        modelLabel: '本地规则复检兜底（AI 返回格式异常）',
        summary: makeSummary(localItems),
        items: localItems,
        promptText,
      };
    }
    const parsed = JSON.parse(match[0]) as {
      items?: Array<{ itemId?: string; verdict?: string; reason?: string }>;
    };
    const fallbackMap = new Map(buildLocalFallback().map((x) => [x.itemId, x]));
    const aiMap = new Map(
      (parsed.items ?? []).filter((x) => x && x.itemId).map((x) => [String(x.itemId), x]),
    );
    const merged: import('../../src/shared/types').QuarantineReviewItem[] = activeItems.map((it) => {
      const aiRow = aiMap.get(it.itemId);
      const fb = fallbackMap.get(it.itemId)!;
      const v = aiRow?.verdict;
      if (v === 'delete' || v === 'keep' || v === 'restore') {
        return {
          itemId: it.itemId,
          name: it.name,
          verdict: v,
          reason: redactSensitiveText(String(aiRow?.reason || fb.reason)).slice(0, 120),
        };
      }
      return fb;
    });
    return {
      ok: true,
      source: 'ai',
      modelLabel: ai.model.trim(),
      summary: makeSummary(merged),
      items: merged,
      promptText,
    };
  } catch {
    const localItems = buildLocalFallback();
    return {
      ok: true,
      source: 'local_fallback',
      modelLabel: '本地规则复检兜底（AI 请求超时或异常）',
      summary: makeSummary(localItems),
      items: localItems,
      promptText,
    };
  } finally {
    clearTimeout(timer);
  }
}
