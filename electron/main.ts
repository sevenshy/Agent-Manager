import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from 'electron';
import type {
  AgentId,
  AiSummaryConfig,
  AssetAuditOptions,
  NetworkAuditConfig,
  NetworkAuditResult,
  NetworkPresetTemplate,
  PurposeRequest,
  QuarantineMoveRequest,
  ScanItem,
  ScanResult,
  WorkspaceEntryKind,
} from '../src/shared/types';
import { isInsideAllowedRoots } from './scanners/fsUtils';
import { scanAllAgents, scanQuickAgents } from './scanners';
import {
  addAssetScanDir,
  addCustomWorkspaceEntry,
  getQuarantineDir,
  loadConfig,
  loadConfigSync,
  removeAssetScanDir,
  removeCustomWorkspaceEntry,
  sanitizeConfigForRenderer,
  setAiConfig,
  setAppDataDirOverride,
  setQuarantineDir,
} from './services/configStore';
import {
  buildAssetSemanticPrompt,
  runAssetHealthAudit,
  runAssetSemanticAudit,
} from './services/assetHealthAuditor';
import {
  buildNetworkAuditMarkdown,
  clearNetworkAuditHistory,
  deleteNetworkAuditHistory,
  deleteNetworkPreset,
  loadNetworkAuditHistory,
  loadNetworkPresets,
  runNetworkAudit,
  saveNetworkPreset,
} from './services/networkAuditor';
import {
  detectLocalOllama,
  fetchAiModels,
  reviewQuarantineItemsWithAi,
  summarizePurposeWithAi,
  testAiConnection,
} from './services/aiSummaryService';
import {
  analyzePurposeLocal,
  buildRedactedPromptForExternalAi,
} from './services/purposeAnalyzer';
import { getFilePreview } from './services/previewService';
import { getProcessSnapshot } from './services/processMonitor';
import {
  getDefaultAllowedSourceRoots,
  listQuarantineBatches,
  moveToQuarantine,
  purgeQuarantine,
  restoreQuarantineItem,
  setRuntimeAllowedSourceRoots,
} from './services/safeFsExecutor';
import { clearAllScanCaches, loadScanSnapshot } from './services/scanCache';
import {
  discoverWorkspaces,
  discoverWorkspacesWithReport,
  normalizeAgentId,
} from './services/workspaceDiscovery';

// For portable builds, keep app data alongside the executable
if (process.env.PORTABLE_EXECUTABLE_DIR) {
  const portableData = path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data');
  try {
    app.setPath('userData', portableData);
    setAppDataDirOverride(portableData);
  } catch {
    // Fallback to default Electron userData
  }
}

function sanitizeAssetAuditOptions(raw?: AssetAuditOptions): AssetAuditOptions | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: AssetAuditOptions = {};
  if (typeof raw.driftDays === 'number' && Number.isFinite(raw.driftDays)) {
    out.driftDays = raw.driftDays;
  }
  if (typeof raw.staleDays === 'number' && Number.isFinite(raw.staleDays)) {
    out.staleDays = raw.staleDays;
  }
  if (typeof raw.workspaceRuleMaxLines === 'number' && Number.isFinite(raw.workspaceRuleMaxLines)) {
    out.workspaceRuleMaxLines = raw.workspaceRuleMaxLines;
  }
  return out;
}

function hasSameOrigin(urlA?: string, urlB?: string): boolean {
  if (!urlA?.trim() || !urlB?.trim()) return false;
  try {
    return new URL(urlA.trim()).origin === new URL(urlB.trim()).origin;
  } catch {
    return false;
  }
}

let mainWindow: BrowserWindow | null = null;
let activeNetworkAbort: AbortController | null = null;
const lastDiscoveredPaths = new Set<string>();

function getAllowedRevealRoots(): string[] {
  const home = os.homedir();
  const cfg = loadConfigSync();
  const custom = cfg.customWorkspaces.map((c) => c.path);
  const assetDirs = cfg.assetScanDirs ?? [];
  return [
    path.join(home, '.dsh'),
    path.join(home, '.gemini'),
    path.join(home, '.codex'),
    path.join(home, 'AppData', 'Local', 'antigravity-updater'),
    path.join(home, 'AppData', 'Roaming', 'Antigravity'),
    path.join(home, 'AppData', 'Roaming', '@deepseek-ai'),
    path.join(home, 'AppData', 'Roaming', 'gemini'),
    cfg.quarantineDir,
    ...getDefaultAllowedSourceRoots(),
    ...custom,
    ...assetDirs,
  ];
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.agentmanager.app');
}

function resolveWindowIcon(): string | Electron.NativeImage | undefined {
  const candidates: Array<{ p: string; isIco: boolean }> = [];
  if (process.resourcesPath) {
    candidates.push(
      { p: path.join(process.resourcesPath, 'build', 'icon.ico'), isIco: true },
      { p: path.join(process.resourcesPath, 'build', 'icon.png'), isIco: false },
    );
  }
  candidates.push(
    { p: path.join(__dirname, '..', '..', 'build', 'icon.ico'), isIco: true },
    { p: path.join(__dirname, '..', '..', 'build', 'icon.png'), isIco: false },
  );

  for (const c of candidates) {
    if (c.isIco && c.p.includes('app.asar')) continue;
    if (!fs.existsSync(c.p)) continue;
    if (c.isIco) return c.p;
    const img = nativeImage.createFromPath(c.p);
    if (!img.isEmpty()) return img;
  }
  return undefined;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'Agent Manager',
    icon: resolveWindowIcon(),
    backgroundColor: '#f8fafc',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#FFFFFF',
      symbolColor: '#52524D',
      height: 42,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const cur = mainWindow?.webContents.getURL();
    if (cur && targetUrl !== cur) {
      event.preventDefault();
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }

  const smokeExitMs = Number(process.env.AGENT_MANAGER_SMOKE_EXIT_MS ?? 0);
  if (smokeExitMs > 0) {
    mainWindow.webContents.once('did-finish-load', () => {
      console.log('[SMOKE_OK] renderer loaded');
      setTimeout(() => app.quit(), smokeExitMs);
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const latestScanItemsByPath = new Map<string, ScanItem>();

function indexScanItems(result: ScanResult | null | undefined): void {
  if (!result || !Array.isArray(result.items)) return;
  latestScanItemsByPath.clear();
  const dynamicRoots = new Set<string>();
  const homeLower = path.resolve(os.homedir()).toLowerCase();
  for (const item of result.items) {
    const resolved = path.resolve(item.path);
    latestScanItemsByPath.set(resolved.toLowerCase(), item);
    if (
      (item.riskLevel === 'low' || item.riskLevel === 'medium') &&
      item.deleteChannel === 'quarantine'
    ) {
      const parent = path.dirname(resolved);
      if (!/^[a-zA-Z]:\\?$/.test(parent) && parent.toLowerCase() !== homeLower) {
        dynamicRoots.add(parent);
      }
    }
  }
  setRuntimeAllowedSourceRoots([...dynamicRoots]);
}

function registerIpcHandlers(): void {
  ipcMain.handle('scan:cached', async () => {
    const res = await loadScanSnapshot();
    indexScanItems(res);
    return res;
  });

  ipcMain.handle('scan:quick', async () => {
    const res = await scanQuickAgents();
    indexScanItems(res);
    return res;
  });

  ipcMain.handle('scan:all', async () => {
    const res = await scanAllAgents((ev) => {
      mainWindow?.webContents.send('scan:progress', ev);
    });
    indexScanItems(res);
    return res;
  });

  ipcMain.handle('preview:get', async (_event, filePath: string, mode: 'thumb' | 'full') => {
    return await getFilePreview(filePath, mode === 'full' ? 'full' : 'thumb');
  });

  ipcMain.handle('process:snapshot', async () => {
    return await getProcessSnapshot();
  });

  ipcMain.handle('shell:reveal', async (_event, filePath: string) => {
    if (!filePath || !isInsideAllowedRoots(filePath, getAllowedRevealRoots())) {
      return { ok: false, error: '路径不在允许定位的范围内' };
    }
    try {
      shell.showItemInFolder(filePath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '定位失败' };
    }
  });

  ipcMain.handle('quarantine:list', async () => {
    return await listQuarantineBatches();
  });

  ipcMain.handle('quarantine:move', async (_event, items: QuarantineMoveRequest[]) => {
    if (!Array.isArray(items)) {
      return { ok: false, movedCount: 0, movedBytes: 0, failures: [{ path: '', reason: '请求格式无效' }] };
    }
    const verifiedItems: QuarantineMoveRequest[] = items.map((req) => {
      const normalizedKey = path.resolve(String(req.path ?? '')).toLowerCase();
      const trusted = latestScanItemsByPath.get(normalizedKey);
      if (trusted) {
        return {
          ...req,
          agent: trusted.agent,
          riskLevel: trusted.riskLevel,
          deleteChannel: trusted.deleteChannel,
        };
      }
      // 主进程无扫描记录时，绝不接受渲染层自称的低风险或可删除授权
      return {
        ...req,
        riskLevel: 'forbidden',
        deleteChannel: 'blocked',
      };
    });
    return await moveToQuarantine(verifiedItems);
  });

  ipcMain.handle(
    'quarantine:restore',
    async (_event, batchId: string, itemId: string, overwrite?: boolean) => {
      try {
        return await restoreQuarantineItem(batchId, itemId, Boolean(overwrite));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : '还原失败';
        return {
          ok: false,
          message: errMsg,
          error: errMsg,
        };
      }
    },
  );

  ipcMain.handle('quarantine:purge', async (_event, batchId: string, itemId?: string) => {
    return await purgeQuarantine(batchId, itemId);
  });

  ipcMain.handle('quarantine:review', async () => {
    const listed = await listQuarantineBatches();
    const activeItems = listed.batches.flatMap((b) =>
      b.items
        .filter((i) => i.status === 'quarantined')
        .map((i) => ({
          itemId: i.itemId,
          name: i.name,
          agent: i.agent,
          category: i.category ?? '未分类',
          sizeBytes: i.sizeBytes,
          reason: i.reason,
        })),
    );
    return await reviewQuarantineItemsWithAi(activeItems);
  });

  ipcMain.handle('quarantine:openDir', async () => {
    const qDir = getQuarantineDir();
    try {
      await fs.promises.mkdir(qDir, { recursive: true });
      const errMsg = await shell.openPath(qDir);
      return errMsg ? { ok: false, error: errMsg } : { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '打开隔离目录失败' };
    }
  });

  ipcMain.handle('config:get', async () => {
    return sanitizeConfigForRenderer(await loadConfig());
  });

  ipcMain.handle('config:pickQuarantineDir', async () => {
    const win = mainWindow ?? undefined;
    const picked = win
      ? await dialog.showOpenDialog(win, {
          title: '选择隔离区存放目录',
          properties: ['openDirectory', 'createDirectory'],
        })
      : await dialog.showOpenDialog({
          title: '选择隔离区存放目录',
          properties: ['openDirectory', 'createDirectory'],
        });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, cancelled: true };
    }
    try {
      const config = await setQuarantineDir(picked.filePaths[0]);
      return { ok: true, config: sanitizeConfigForRenderer(config) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '保存隔离区目录失败' };
    }
  });

  ipcMain.handle(
    'config:addWorkspace',
    async (_event, agent: AgentId, kind?: WorkspaceEntryKind) => {
      const win = mainWindow ?? undefined;
      const picked = win
        ? await dialog.showOpenDialog(win, {
            title: '选择要纳入扫描的目录',
            properties: ['openDirectory'],
          })
        : await dialog.showOpenDialog({
            title: '选择要纳入扫描的目录',
            properties: ['openDirectory'],
          });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { ok: false, cancelled: true };
      }
      try {
        const entry = await addCustomWorkspaceEntry(agent, picked.filePaths[0], kind ?? 'workspace');
        return { ok: true, entry };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '保存目录失败' };
      }
    },
  );

  ipcMain.handle('config:removeWorkspace', async (_event, id: string) => {
    const config = await removeCustomWorkspaceEntry(id);
    return { ok: true, config: sanitizeConfigForRenderer(config) };
  });

  ipcMain.handle('cache:clear', async () => {
    await clearAllScanCaches();
    return { ok: true };
  });

  ipcMain.handle('discovery:scan', async () => {
    const list = await discoverWorkspaces();
    lastDiscoveredPaths.clear();
    for (const c of list) {
      lastDiscoveredPaths.add(path.resolve(c.path).toLowerCase());
    }
    return list;
  });

  ipcMain.handle('discovery:report', async () => {
    const report = await discoverWorkspacesWithReport();
    lastDiscoveredPaths.clear();
    for (const c of report.candidates) {
      lastDiscoveredPaths.add(path.resolve(c.path).toLowerCase());
    }
    return report;
  });

  ipcMain.handle('shell:openExternal', async (_event, urlStr: string) => {
    if (typeof urlStr !== 'string') {
      return { ok: false, error: '仅允许打开安全的 https:// 链接' };
    }
    let parsed: URL;
    try {
      parsed = new URL(urlStr.trim());
    } catch {
      return { ok: false, error: '链接格式无效' };
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return { ok: false, error: '仅允许打开安全的 https:// 链接' };
    }
    try {
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '打开浏览器失败' };
    }
  });

  ipcMain.handle(
    'discovery:import',
    async (
      _event,
      entries: Array<{ agent: AgentId; path: string; kind: WorkspaceEntryKind }>,
    ) => {
      let addedCount = 0;
      for (const e of entries ?? []) {
        if (!e || typeof e.path !== 'string') continue;
        const resolvedKey = path.resolve(e.path).toLowerCase();
        if (!lastDiscoveredPaths.has(resolvedKey)) continue;
        await addCustomWorkspaceEntry(normalizeAgentId(e.agent), e.path, e.kind ?? 'workspace');
        addedCount += 1;
      }
      const config = await loadConfig();
      return { ok: true, addedCount, config: sanitizeConfigForRenderer(config) };
    },
  );

  ipcMain.handle('purpose:local', async (_event, req: PurposeRequest) => {
    return await analyzePurposeLocal(req);
  });

  ipcMain.handle(
    'purpose:ai',
    async (_event, req: PurposeRequest, forceRefresh?: boolean) => {
      return await summarizePurposeWithAi(req, Boolean(forceRefresh));
    },
  );

  ipcMain.handle('config:saveAi', async (_event, ai: AiSummaryConfig) => {
    try {
      const config = await setAiConfig(ai);
      return { ok: true, config: sanitizeConfigForRenderer(config) };
    } catch (err) {
      const config = await loadConfig();
      return {
        ok: false,
        config: sanitizeConfigForRenderer(config),
        error: err instanceof Error ? err.message : '保存 AI 配置失败',
      };
    }
  });

  ipcMain.handle('ai:test', async (_event, ai: AiSummaryConfig) => {
    const resolved: AiSummaryConfig = { ...ai };
    if (!resolved.apiKey?.trim()) {
      const stored = await loadConfig();
      if (stored.ai?.apiKey && hasSameOrigin(resolved.baseUrl, stored.ai.baseUrl)) {
        resolved.apiKey = stored.ai.apiKey;
      }
    }
    return await testAiConnection(resolved);
  });

  ipcMain.handle('ai:models', async (_event, ai: AiSummaryConfig) => {
    const resolved: AiSummaryConfig = { ...ai };
    if (!resolved.apiKey?.trim()) {
      const stored = await loadConfig();
      if (stored.ai?.apiKey && hasSameOrigin(resolved.baseUrl, stored.ai.baseUrl)) {
        resolved.apiKey = stored.ai.apiKey;
      }
    }
    return await fetchAiModels(resolved);
  });

  ipcMain.handle('purpose:sharePrompt', async (_event, req: PurposeRequest) => {
    return await buildRedactedPromptForExternalAi(req);
  });

  ipcMain.handle('ai:detectLocal', async () => {
    return await detectLocalOllama();
  });

  // v3.0 模块 A：网络与节点稳定性测评
  ipcMain.handle('network:start', async (_event, cfg: NetworkAuditConfig) => {
    if (activeNetworkAbort) {
      activeNetworkAbort.abort();
      activeNetworkAbort = null;
    }
    const controller = new AbortController();
    activeNetworkAbort = controller;
    try {
      const result = await runNetworkAudit(cfg, {
        signal: controller.signal,
        onProgress: (ev) => {
          mainWindow?.webContents.send('network:progress', ev);
        },
      });
      return { ok: true, result };
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return { ok: false, cancelled: true };
      }
      return { ok: false, error: err instanceof Error ? err.message : '网络测评失败' };
    } finally {
      if (activeNetworkAbort === controller) {
        activeNetworkAbort = null;
      }
    }
  });

  ipcMain.handle('network:cancel', async () => {
    if (activeNetworkAbort) {
      activeNetworkAbort.abort();
      activeNetworkAbort = null;
    }
    return { ok: true };
  });

  ipcMain.handle('network:history', async () => {
    return await loadNetworkAuditHistory();
  });

  ipcMain.handle('network:historyDelete', async (_event, id: string) => {
    const history = await deleteNetworkAuditHistory(id);
    return { ok: true, history };
  });

  ipcMain.handle('network:historyClear', async () => {
    await clearNetworkAuditHistory();
    return { ok: true };
  });

  ipcMain.handle('network:presets', async () => {
    return await loadNetworkPresets();
  });

  ipcMain.handle('network:presetSave', async (_event, preset: NetworkPresetTemplate) => {
    return await saveNetworkPreset(preset);
  });

  ipcMain.handle('network:presetDelete', async (_event, id: string) => {
    const presets = await deleteNetworkPreset(id);
    return { ok: true, presets };
  });

  ipcMain.handle('network:exportMarkdown', async (_event, result: NetworkAuditResult) => {
    return { ok: true, markdown: buildNetworkAuditMarkdown(result) };
  });

  // v3.0 模块 B：通用 AI 资产健康度与过期巡检
  ipcMain.handle('asset:audit', async (_event, options?: AssetAuditOptions) => {
    return await runAssetHealthAudit(sanitizeAssetAuditOptions(options), {
      stepDelayMs: 220,
      onProgress: (ev) => {
        mainWindow?.webContents.send('asset:progress', ev);
      },
    });
  });

  ipcMain.handle('asset:semanticPrompt', async (_event, options?: AssetAuditOptions) => {
    return await buildAssetSemanticPrompt(sanitizeAssetAuditOptions(options));
  });

  ipcMain.handle('asset:semanticAudit', async (_event, options?: AssetAuditOptions) => {
    return await runAssetSemanticAudit(sanitizeAssetAuditOptions(options));
  });

  ipcMain.handle('asset:addDir', async () => {
    const win = mainWindow ?? undefined;
    const picked = win
      ? await dialog.showOpenDialog(win, {
          title: '选择要加入资产健康巡检的目录',
          properties: ['openDirectory'],
        })
      : await dialog.showOpenDialog({
          title: '选择要加入资产健康巡检的目录',
          properties: ['openDirectory'],
        });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, cancelled: true };
    }
    try {
      const config = await addAssetScanDir(picked.filePaths[0]);
      return { ok: true, config: sanitizeConfigForRenderer(config) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '添加巡检目录失败' };
    }
  });

  ipcMain.handle('asset:removeDir', async (_event, dirPath: string) => {
    const config = await removeAssetScanDir(dirPath);
    return { ok: true, config: sanitizeConfigForRenderer(config) };
  });
}

app.whenReady().then(() => {
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
