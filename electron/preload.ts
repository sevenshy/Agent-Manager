import { contextBridge, ipcRenderer } from 'electron';
import type {
  AgentManagerApi,
  NetworkAuditProgressEvent,
  ScanProgressEvent,
} from '../src/shared/types';

const api: AgentManagerApi = {
  getCachedScan: () => ipcRenderer.invoke('scan:cached'),
  scanQuick: () => ipcRenderer.invoke('scan:quick'),
  scanAll: () => ipcRenderer.invoke('scan:all'),
  getPreview: (filePath, mode) => ipcRenderer.invoke('preview:get', filePath, mode),
  getProcessSnapshot: () => ipcRenderer.invoke('process:snapshot'),
  revealInFolder: (filePath) => ipcRenderer.invoke('shell:reveal', filePath),
  listQuarantine: () => ipcRenderer.invoke('quarantine:list'),
  moveToQuarantine: (items) => ipcRenderer.invoke('quarantine:move', items),
  restoreQuarantine: (batchId, itemId, overwrite) =>
    ipcRenderer.invoke('quarantine:restore', batchId, itemId, overwrite),
  purgeQuarantine: (batchId, itemId) => ipcRenderer.invoke('quarantine:purge', batchId, itemId),
  reviewQuarantineWithAi: () => ipcRenderer.invoke('quarantine:review'),
  openQuarantineDir: () => ipcRenderer.invoke('quarantine:openDir'),
  getConfig: () => ipcRenderer.invoke('config:get'),
  pickQuarantineDir: () => ipcRenderer.invoke('config:pickQuarantineDir'),
  addCustomWorkspace: (agent, kind) => ipcRenderer.invoke('config:addWorkspace', agent, kind),
  removeCustomWorkspace: (id) => ipcRenderer.invoke('config:removeWorkspace', id),
  clearScanCache: () => ipcRenderer.invoke('cache:clear'),
  discoverWorkspaces: () => ipcRenderer.invoke('discovery:scan'),
  discoverWorkspacesReport: () => ipcRenderer.invoke('discovery:report'),
  openExternalUrl: (url) => ipcRenderer.invoke('shell:openExternal', url),
  importWorkspaces: (entries) => ipcRenderer.invoke('discovery:import', entries),
  analyzePurposeLocal: (item) => ipcRenderer.invoke('purpose:local', item),
  summarizePurposeAi: (item, forceRefresh) =>
    ipcRenderer.invoke('purpose:ai', item, forceRefresh),
  saveAiConfig: (ai) => ipcRenderer.invoke('config:saveAi', ai),
  testAiConfig: (ai) => ipcRenderer.invoke('ai:test', ai),
  fetchAiModels: (ai) => ipcRenderer.invoke('ai:models', ai),
  buildSharePrompt: (item) => ipcRenderer.invoke('purpose:sharePrompt', item),
  detectLocalAi: () => ipcRenderer.invoke('ai:detectLocal'),
  onScanProgress: (cb) => {
    const handler = (_event: Electron.IpcRendererEvent, ev: ScanProgressEvent) => cb(ev);
    ipcRenderer.on('scan:progress', handler);
    return () => ipcRenderer.removeListener('scan:progress', handler);
  },

  // v3.0 模块 A：可配置化网络与代理节点稳定性测评
  startNetworkAudit: (config) => ipcRenderer.invoke('network:start', config),
  cancelNetworkAudit: () => ipcRenderer.invoke('network:cancel'),
  getNetworkAuditHistory: () => ipcRenderer.invoke('network:history'),
  deleteNetworkAuditHistory: (id) => ipcRenderer.invoke('network:historyDelete', id),
  clearNetworkAuditHistory: () => ipcRenderer.invoke('network:historyClear'),
  getNetworkPresets: () => ipcRenderer.invoke('network:presets'),
  saveNetworkPreset: (preset) => ipcRenderer.invoke('network:presetSave', preset),
  deleteNetworkPreset: (id) => ipcRenderer.invoke('network:presetDelete', id),
  exportNetworkMarkdown: (result) => ipcRenderer.invoke('network:exportMarkdown', result),
  onNetworkAuditProgress: (cb) => {
    const handler = (_event: Electron.IpcRendererEvent, ev: NetworkAuditProgressEvent) => cb(ev);
    ipcRenderer.on('network:progress', handler);
    return () => ipcRenderer.removeListener('network:progress', handler);
  },

  // v3.0 模块 B：通用 AI 资产健康度与过期巡检
  runAssetHealthAudit: (options) => ipcRenderer.invoke('asset:audit', options),
  onAssetAuditProgress: (cb) => {
    const handler = (_event: Electron.IpcRendererEvent, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on('asset:progress', handler);
    return () => ipcRenderer.removeListener('asset:progress', handler);
  },
  buildAssetSemanticPrompt: (options) => ipcRenderer.invoke('asset:semanticPrompt', options),
  runAssetSemanticAudit: (options) => ipcRenderer.invoke('asset:semanticAudit', options),
  addAssetScanDir: () => ipcRenderer.invoke('asset:addDir'),
  removeAssetScanDir: (dirPath) => ipcRenderer.invoke('asset:removeDir', dirPath),
};

contextBridge.exposeInMainWorld('agentManager', api);
