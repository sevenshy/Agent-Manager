import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentId,
  AiProviderPreset,
  AiSummaryConfig,
  AppConfig,
  CustomWorkspaceEntry,
  WorkspaceEntryKind,
} from '../../src/shared/types';

let cachedElectronAppDataDir: string | null = null;

export function setAppDataDirOverride(dirPath: string): void {
  if (dirPath && typeof dirPath === 'string') {
    cachedElectronAppDataDir = path.resolve(dirPath);
  }
}

export function getAppDataDir(): string {
  if (cachedElectronAppDataDir) return cachedElectronAppDataDir;
  if (process.env.AGENT_MANAGER_DATA_DIR) {
    return path.resolve(process.env.AGENT_MANAGER_DATA_DIR);
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data');
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as { app?: { getPath?: (k: string) => string } };
    if (electron?.app?.getPath) {
      return electron.app.getPath('userData');
    }
  } catch {
    // Running outside Electron (e.g. CLI verification script)
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'agent-manager');
}

export function getConfigPath(): string {
  return path.join(getAppDataDir(), 'config.json');
}

export function getDefaultQuarantineDir(): string {
  return path.join(getAppDataDir(), 'quarantine');
}

export function getAuditLogPath(): string {
  return path.join(getAppDataDir(), 'audit.jsonl');
}

const VALID_AI_PROVIDERS: AiProviderPreset[] = ['deepseek', 'openai', 'ollama', 'custom'];

export function defaultAiConfig(): AiSummaryConfig {
  return {
    enabled: false,
    provider: 'custom',
    baseUrl: '',
    apiKey: '',
    model: '',
  };
}

const ENC_KEY_PREFIX = 'enc:v1:';

function getSafeStorage(): {
  isEncryptionAvailable: () => boolean;
  encryptString: (plain: string) => Buffer;
  decryptString: (buf: Buffer) => string;
} | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as {
      safeStorage?: {
        isEncryptionAvailable?: () => boolean;
        encryptString?: (plain: string) => Buffer;
        decryptString?: (buf: Buffer) => string;
      };
    };
    const ss = electron?.safeStorage;
    if (
      ss &&
      typeof ss.isEncryptionAvailable === 'function' &&
      typeof ss.encryptString === 'function' &&
      typeof ss.decryptString === 'function' &&
      ss.isEncryptionAvailable()
    ) {
      return {
        isEncryptionAvailable: ss.isEncryptionAvailable.bind(ss),
        encryptString: ss.encryptString.bind(ss),
        decryptString: ss.decryptString.bind(ss),
      };
    }
  } catch {
    // Non-Electron runtime (e.g. CLI verification scripts)
  }
  return null;
}

function encryptSecret(plain: string): string {
  const trimmed = plain.trim();
  if (!trimmed || trimmed.startsWith(ENC_KEY_PREFIX)) return trimmed;
  const ss = getSafeStorage();
  if (!ss) return trimmed;
  try {
    return `${ENC_KEY_PREFIX}${ss.encryptString(trimmed).toString('base64')}`;
  } catch {
    return trimmed;
  }
}

function decryptSecret(stored: string): string {
  const trimmed = stored.trim();
  if (!trimmed || !trimmed.startsWith(ENC_KEY_PREFIX)) return trimmed;
  const ss = getSafeStorage();
  if (!ss) return '';
  try {
    const raw = Buffer.from(trimmed.slice(ENC_KEY_PREFIX.length), 'base64');
    return ss.decryptString(raw).trim();
  } catch {
    return '';
  }
}

function normalizeAiConfig(raw: unknown): AiSummaryConfig {
  const def = defaultAiConfig();
  if (!raw || typeof raw !== 'object') return def;
  const obj = raw as Partial<AiSummaryConfig>;
  const provider: AiProviderPreset =
    typeof obj.provider === 'string' && VALID_AI_PROVIDERS.includes(obj.provider as AiProviderPreset)
      ? (obj.provider as AiProviderPreset)
      : def.provider;
  return {
    enabled: Boolean(obj.enabled),
    provider,
    baseUrl: typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : def.baseUrl,
    apiKey: typeof obj.apiKey === 'string' ? decryptSecret(obj.apiKey) : '',
    model: typeof obj.model === 'string' ? obj.model.trim() : def.model,
  };
}

function normalizeAssetScanDirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const resolved = path.resolve(item.trim());
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function defaultConfig(): AppConfig {
  return {
    quarantineDir: getDefaultQuarantineDir(),
    customWorkspaces: [],
    ai: defaultAiConfig(),
    assetScanDirs: [],
  };
}

function normalizeConfig(parsed: Partial<AppConfig> | null | undefined): AppConfig {
  if (!parsed || typeof parsed !== 'object') return defaultConfig();
  const quarantineDir =
    typeof parsed.quarantineDir === 'string' && parsed.quarantineDir.trim()
      ? path.resolve(parsed.quarantineDir.trim())
      : getDefaultQuarantineDir();
  const customWorkspaces = Array.isArray(parsed.customWorkspaces)
    ? parsed.customWorkspaces.filter(
        (e): e is CustomWorkspaceEntry =>
          Boolean(e) &&
          typeof e.id === 'string' &&
          typeof e.path === 'string' &&
          typeof e.label === 'string' &&
          ['dsh', 'antigravity', 'codex', 'shared'].includes(e.agent),
      )
    : [];
  const ai = normalizeAiConfig(parsed.ai);
  const assetScanDirs = normalizeAssetScanDirs(parsed.assetScanDirs);
  return { quarantineDir, customWorkspaces, ai, assetScanDirs };
}

export async function loadConfig(configPath = getConfigPath()): Promise<AppConfig> {
  try {
    const raw = await fs.promises.readFile(configPath, 'utf8');
    return normalizeConfig(JSON.parse(raw.replace(/^\uFEFF/, '')) as Partial<AppConfig>);
  } catch {
    return defaultConfig();
  }
}

export function loadConfigSync(configPath = getConfigPath()): AppConfig {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    return normalizeConfig(JSON.parse(raw.replace(/^\uFEFF/, '')) as Partial<AppConfig>);
  } catch {
    return defaultConfig();
  }
}

export function getQuarantineDir(): string {
  return loadConfigSync().quarantineDir;
}

async function saveConfig(config: AppConfig, configPath = getConfigPath()): Promise<void> {
  await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
  const toPersist: AppConfig = {
    ...config,
    ai: config.ai
      ? {
          ...config.ai,
          apiKey: config.ai.apiKey ? encryptSecret(config.ai.apiKey) : '',
        }
      : undefined,
  };
  const tmp = `${configPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(toPersist, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
    });
    await fs.promises.rename(tmp, configPath);
  } catch (err) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw err;
  }
}

function validateSafeQuarantineDir(dirPath: string): string {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error('隔离区目录路径无效');
  }
  const resolved = path.resolve(dirPath);
  if (/^[a-zA-Z]:\\?$/.test(resolved)) {
    throw new Error('安全限制：禁止将磁盘根目录设为隔离区');
  }
  const lower = resolved.toLowerCase();
  const home = path.resolve(os.homedir()).toLowerCase();
  if (lower === home) {
    throw new Error('安全限制：禁止将用户主目录直接设为隔离区');
  }
  const winDir = path.resolve(process.env.WINDIR || 'C:\\Windows').toLowerCase();
  if (lower === winDir || lower.startsWith(winDir + path.sep)) {
    throw new Error('安全限制：禁止将系统目录设为隔离区');
  }
  for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (!pf) continue;
    const pfLow = path.resolve(pf).toLowerCase();
    if (lower === pfLow || lower.startsWith(pfLow + path.sep)) {
      throw new Error('安全限制：禁止将程序安装目录设为隔离区');
    }
  }
  for (const protectedRoot of [
    path.join(home, '.dsh'),
    path.join(home, '.gemini'),
    path.join(home, '.codex'),
  ]) {
    const pLow = protectedRoot.toLowerCase();
    if (lower === pLow || lower.startsWith(pLow + path.sep)) {
      throw new Error('安全限制：禁止将受保护的 Agent 核心目录设为隔离区');
    }
  }
  return resolved;
}

export async function setQuarantineDir(
  dirPath: string,
  configPath = getConfigPath(),
): Promise<AppConfig> {
  const safeDir = validateSafeQuarantineDir(dirPath);
  const cfg = await loadConfig(configPath);
  cfg.quarantineDir = safeDir;
  await saveConfig(cfg, configPath);
  return cfg;
}

export async function addCustomWorkspaceEntry(
  agent: AgentId,
  dirPath: string,
  kind: WorkspaceEntryKind = 'workspace',
  configPath = getConfigPath(),
): Promise<CustomWorkspaceEntry> {
  const cfg = await loadConfig(configPath);
  const resolved = path.resolve(dirPath);
  const existing = cfg.customWorkspaces.find(
    (e) => e.path.toLowerCase() === resolved.toLowerCase(),
  );
  if (existing) {
    existing.agent = agent;
    existing.kind = kind;
    await saveConfig(cfg, configPath);
    return existing;
  }

  const entry: CustomWorkspaceEntry = {
    id: crypto.randomBytes(6).toString('hex'),
    agent,
    path: resolved,
    label: path.basename(resolved) || resolved,
    kind,
  };
  cfg.customWorkspaces.push(entry);
  await saveConfig(cfg, configPath);
  return entry;
}

export async function removeCustomWorkspaceEntry(
  id: string,
  configPath = getConfigPath(),
): Promise<AppConfig> {
  const cfg = await loadConfig(configPath);
  cfg.customWorkspaces = cfg.customWorkspaces.filter((e) => e.id !== id);
  await saveConfig(cfg, configPath);
  return cfg;
}

function hasSameOrigin(urlA?: string, urlB?: string): boolean {
  if (!urlA?.trim() || !urlB?.trim()) return false;
  try {
    return new URL(urlA.trim()).origin === new URL(urlB.trim()).origin;
  } catch {
    return false;
  }
}

export async function setAiConfig(
  ai: AiSummaryConfig,
  configPath = getConfigPath(),
): Promise<AppConfig> {
  const cfg = await loadConfig(configPath);
  const next = normalizeAiConfig(ai);
  if (
    !next.apiKey &&
    ai.hasApiKey !== false &&
    cfg.ai?.apiKey &&
    hasSameOrigin(next.baseUrl, cfg.ai.baseUrl)
  ) {
    next.apiKey = cfg.ai.apiKey;
  }
  cfg.ai = next;
  await saveConfig(cfg, configPath);
  return cfg;
}

export function sanitizeConfigForRenderer(cfg: AppConfig): AppConfig {
  const ai = cfg.ai ?? defaultAiConfig();
  return {
    ...cfg,
    ai: {
      enabled: ai.enabled,
      provider: ai.provider,
      baseUrl: ai.baseUrl,
      apiKey: '',
      hasApiKey: Boolean(ai.apiKey && ai.apiKey.trim().length > 0),
      model: ai.model,
    },
  };
}

export async function addAssetScanDir(
  dirPath: string,
  configPath = getConfigPath(),
): Promise<AppConfig> {
  const cfg = await loadConfig(configPath);
  const resolved = path.resolve(dirPath.trim());
  const list = cfg.assetScanDirs ?? [];
  if (!list.some((d) => d.toLowerCase() === resolved.toLowerCase())) {
    cfg.assetScanDirs = [...list, resolved];
    await saveConfig(cfg, configPath);
  }
  return cfg;
}

export async function removeAssetScanDir(
  dirPath: string,
  configPath = getConfigPath(),
): Promise<AppConfig> {
  const cfg = await loadConfig(configPath);
  const resolved = path.resolve(dirPath.trim()).toLowerCase();
  cfg.assetScanDirs = (cfg.assetScanDirs ?? []).filter(
    (d) => path.resolve(d).toLowerCase() !== resolved,
  );
  await saveConfig(cfg, configPath);
  return cfg;
}
