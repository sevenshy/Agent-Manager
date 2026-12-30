export type AgentId = 'dsh' | 'antigravity' | 'codex' | 'shared';

export type RiskLevel = 'low' | 'medium' | 'high' | 'forbidden';

export type ImportanceLevel = 1 | 2 | 3 | 4 | 5;

export type CapabilityChip =
  | '可隔离还原'
  | '自动重建'
  | '在线可清'
  | '需关 DSH'
  | '官方接口'
  | '不可隔离还原'
  | '系统锁定';

export type ItemKind = 'image' | 'cache' | 'installer' | 'session' | 'protected' | 'other';

export type DeleteChannel = 'quarantine' | 'dsh_session_tx' | 'agy_api' | 'codex_api' | 'blocked';

export interface ScanItem {
  id: string;
  agent: AgentId;
  kind: ItemKind;
  name: string;
  origin: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  riskLevel: RiskLevel;
  importance: ImportanceLevel;
  chips: CapabilityChip[];
  whatIsIt: string;
  consequence: string;
  reversibility: string;
  evidence: string;
  technicalEvidence: string;
  suggestion: string;
  previewableImage?: boolean;
  requiresAppClosed?: boolean;
  deleteChannel: DeleteChannel;
  category?: string;
  cardBadge?: string;
  cardStat?: string;
  groupKey: string;
  groupTitle: string;
}

export interface AgentSummary {
  id: AgentId;
  name: string;
  rootPath: string;
  exists: boolean;
  totalBytes: number;
  accountedBytes: number;
  lowRiskBytes: number;
  mediumRiskBytes: number;
  forbiddenBytes: number;
  itemCount: number;
  lowRiskCount: number;
  mediumRiskCount: number;
  forbiddenCount: number;
  meta?: Record<string, string | number>;
  warnings: string[];
}

export type WorkspaceEntryKind = 'workspace' | 'container' | 'tool_root' | 'protected_dir';

export interface ScanResult {
  scannedAt: number;
  durationMs: number;
  totalBytes: number;
  totalLowRiskBytes: number;
  scanStage?: 'cached' | 'quick' | 'full';
  agents: Record<AgentId, AgentSummary>;
  items: ScanItem[];
}

export interface AgentProcessStats {
  agent: AgentId;
  running: boolean;
  processCount: number;
  totalMemoryBytes: number;
  pids: number[];
}

export interface ProcessSnapshot {
  capturedAt: number;
  totalMemoryBytes: number;
  agents: Record<AgentId, AgentProcessStats>;
  error?: string;
}

export interface DirPreviewEntry {
  name: string;
  isDir: boolean;
  sizeBytes: number;
}

export interface DirPreviewImage {
  name: string;
  path: string;
  dataUrl: string;
}

export interface PreviewPayload {
  kind: 'image' | 'text' | 'dir' | 'none' | 'error';
  dataUrl?: string;
  textSnippet?: string;
  mime?: string;
  width?: number;
  height?: number;
  truncated?: boolean;
  message?: string;
  dirEntries?: DirPreviewEntry[];
  dirSummary?: { subDirs: number; subFiles: number; truncated: boolean };
  dirImages?: DirPreviewImage[];
}

export type QuarantineItemStatus = 'quarantined' | 'restored' | 'purged';

export interface QuarantineItemRecord {
  itemId: string;
  batchId: string;
  agent: AgentId;
  name: string;
  category?: string;
  origPath: string;
  payloadRelPath: string;
  sizeBytes: number;
  sha256: string;
  isDir?: boolean;
  riskLevel: RiskLevel;
  reason: string;
  movedAt: number;
  status: QuarantineItemStatus;
  restoredAt?: number;
  purgedAt?: number;
}

export interface QuarantineBatch {
  batchId: string;
  createdAt: number;
  totalActiveBytes: number;
  activeCount: number;
  items: QuarantineItemRecord[];
}

export interface QuarantineMoveRequest {
  id: string;
  agent: AgentId;
  name: string;
  category?: string;
  path: string;
  riskLevel: RiskLevel;
  deleteChannel: DeleteChannel;
  evidence: string;
}

export interface QuarantineMoveResult {
  ok: boolean;
  batchId?: string;
  movedCount: number;
  movedBytes: number;
  failures: Array<{ path: string; reason: string }>;
}

export interface QuarantineRestoreResult {
  ok: boolean;
  conflict?: boolean;
  message: string;
}

export interface QuarantinePurgeResult {
  ok: boolean;
  message: string;
  purgedCount: number;
}

export interface CustomWorkspaceEntry {
  id: string;
  agent: AgentId;
  path: string;
  label: string;
  kind?: WorkspaceEntryKind;
}

export type DeleteVerdict = 'safe' | 'caution' | 'keep';

export interface PurposeSummary {
  source: 'local' | 'ai';
  headline: string;
  detail: string;
  deleteAdvice: string;
  verdict: DeleteVerdict;
  confidence: 'high' | 'medium' | 'low';
  signals: string[];
  modelLabel?: string;
  generatedAt: number;
}

export interface PurposeRequest {
  id: string;
  agent: AgentId;
  kind: ItemKind;
  name: string;
  origin: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  riskLevel: RiskLevel;
  category?: string;
  cardBadge?: string;
  whatIsIt: string;
  consequence: string;
}

export type AiProviderPreset = 'deepseek' | 'openai' | 'ollama' | 'custom';

export interface AiSummaryConfig {
  enabled: boolean;
  provider: AiProviderPreset;
  baseUrl: string;
  apiKey: string;
  hasApiKey?: boolean;
  model: string;
}

export interface LocalAiDetection {
  available: boolean;
  baseUrl: string;
  models: string[];
  recommendedModel?: string;
}

export interface AiModelOption {
  id: string;
  label?: string;
}

export interface AppConfig {
  quarantineDir: string;
  customWorkspaces: CustomWorkspaceEntry[];
  ai?: AiSummaryConfig;
  assetScanDirs?: string[];
}

export interface DiscoveredWorkspace {
  path: string;
  label: string;
  agent: AgentId;
  source: string;
  kind: WorkspaceEntryKind;
}

export interface ScanProgressEvent {
  percent: number;
  stage: string;
  detail: string;
  currentPath?: string;
  scannedFiles?: number;
  scannedBytes?: number;
  elapsedMs?: number;
}

export interface DiscoverySourceStat {
  source: string;
  checkedTarget: string;
  foundCount: number;
  alreadyManagedCount: number;
  newCount: number;
}

export interface DiscoveryReport {
  sources: DiscoverySourceStat[];
  candidates: DiscoveredWorkspace[];
  scannedAt: number;
}

export type NetworkTargetPreset = 'gemini' | 'openai' | 'claude' | 'github' | 'custom';

export type NetworkExpectedRegion = 'JP' | 'US' | 'SG' | 'TW' | 'GB' | 'NON_CN_HK' | (string & {});

export type NetworkIntensity = 'quick' | 'standard' | 'deep';

export type NetworkProxyMode = 'auto' | 'custom' | 'direct';

export type TrafficLight = 'green' | 'yellow' | 'red';

export type NetworkOverallGrade = 'good' | 'warn' | 'bad';

export interface NetworkAuditConfig {
  targetPreset: NetworkTargetPreset;
  customUrl?: string;
  customHostPort?: string;
  expectedRegion: NetworkExpectedRegion;
  intensity: NetworkIntensity;
  nodeLabel?: string;
  proxyMode: NetworkProxyMode;
  customProxyUrl?: string;
  burstCount: number;
  timeoutMs: number;
  keepAliveSeconds: number;
  heartbeatIntervalMs: number;
  greenLatencyMs: number;
  yellowFailRatePct: number;
  yellowTlsDrops: number;
  enableLocalBaseline: boolean;
  maskIpInUi: boolean;
}

export interface NetworkPresetTemplate {
  id: string;
  name: string;
  builtin?: boolean;
  config: Partial<NetworkAuditConfig>;
}

export interface NetworkScoreCard {
  id: string;
  title: string;
  light: TrafficLight;
  headline: string;
  detail: string;
  metric?: string;
}

export interface NetworkBurstSample {
  index: number;
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  error?: string;
}

export interface NetworkHeartbeatSample {
  index: number;
  ts: number;
  ok: boolean;
  rttMs: number;
  kind: 'ok' | 'graceful_reconnect' | 'tls_drop';
  statusCode?: number;
  error?: string;
}

export interface NetworkProxyTopology {
  mode: 'tun_only' | 'sysproxy_only' | 'tun_and_sysproxy' | 'direct';
  sysProxyEnabled: boolean;
  sysProxyServer?: string;
  tunAdapters: string[];
  effectiveRoute: string;
  light: TrafficLight;
}

export interface NetworkLocalBaseline {
  enabled: boolean;
  total: number;
  lossCount: number;
  lossRatePct: number;
  avgMs: number;
  jitterMs: number;
  localUnstable: boolean;
}

export interface NetworkExitIpInfo {
  maskedIp: string;
  uiDisplayIp?: string;
  countryCode: string;
  cityOrColo: string;
  asnOrOrg: string;
  cfShieldTriggered: boolean;
  regionMatched: boolean;
  geoConsistent: boolean;
  sources: string[];
  light: TrafficLight;
}

export interface NetworkTargetCheckItem {
  url: string;
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  redirectTo?: string;
  regionBlocked?: boolean;
  shieldDetected?: boolean;
  error?: string;
}

export interface NetworkBurstStats {
  total: number;
  successCount: number;
  failCount: number;
  failRatePct: number;
  rateLimitedCount?: number;
  forbiddenCount?: number;
  highTailSpike?: boolean;
  highJitter?: boolean;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  jitterMs: number;
  handshakeMs?: number;
  samples: NetworkBurstSample[];
  light: TrafficLight;
}

export interface NetworkKeepAliveStats {
  targetHostPort: string;
  durationSec: number;
  totalHeartbeats: number;
  okHeartbeats: number;
  gracefulReconnects: number;
  realTlsDrops: number;
  connectionReused: boolean;
  samples: NetworkHeartbeatSample[];
  light: TrafficLight;
}

export interface NetworkDnsIpv6Check {
  dnsServers: string[];
  hasFakeIpOrLocalDns: boolean;
  ipv6Reachable: boolean;
  maskedIpv6?: string;
  ipv6Country?: string;
  ipv6LeakRisk: boolean;
  light: TrafficLight;
  summary: string;
}

export interface NetworkDownloadSpeedStats {
  ok: boolean;
  bytesReceived: number;
  elapsedMs: number;
  speedMbps: number;
  speedMBps: number;
  sourceLabel: string;
  error?: string;
  light: TrafficLight;
}

export interface NetworkAuditProgressEvent {
  runId: string;
  stepIndex: number;
  stepName: string;
  percent: number;
  cards: NetworkScoreCard[];
  burstSamples: NetworkBurstSample[];
  heartbeatSamples: NetworkHeartbeatSample[];
  partialMetrics?: {
    avgMs?: number;
    p95Ms?: number;
    jitterMs?: number;
    failRatePct?: number;
    riskBlockCount?: number;
    realTlsDrops?: number;
    gracefulReconnects?: number;
    downloadMbps?: number;
    downloadMBps?: number;
  };
}

export interface NetworkAuditResult {
  id: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  isPeakHour: boolean;
  cancelled?: boolean;
  config: NetworkAuditConfig;
  proxyTopology: NetworkProxyTopology;
  localBaseline?: NetworkLocalBaseline;
  exitIp: NetworkExitIpInfo;
  targetCheck: {
    items: NetworkTargetCheckItem[];
    light: TrafficLight;
  };
  burstStats: NetworkBurstStats;
  keepAliveStats: NetworkKeepAliveStats;
  dnsIpv6Check: NetworkDnsIpv6Check;
  downloadSpeed?: NetworkDownloadSpeedStats;
  cards: NetworkScoreCard[];
  overallGrade: NetworkOverallGrade;
  overallLabel: string;
  overallSummary: string;
  verdictReasons?: string[];
  advices: string[];
}

export type AssetClientId = 'gemini' | 'codex' | 'dsh' | 'custom';

export type AssetRole =
  | 'global_rules'
  | 'workspace_rules'
  | 'skills_repo'
  | 'knowledge_base'
  | 'mcp_config'
  | 'plugin_config'
  | 'hooks_config';

export interface AssetAuditOptions {
  driftDays?: number;
  staleDays?: number;
  workspaceRuleMaxLines?: number;
  extraDirs?: string[];
}

export interface CheckedAssetSource {
  id: string;
  client: AssetClientId;
  clientLabel: string;
  role: AssetRole;
  roleLabel: string;
  path: string;
  status: 'hit' | 'skipped_not_installed' | 'permission_denied' | 'read_error';
  fingerprint: string;
  detail: string;
}

export type AssetFindingCategory =
  | 'broken_path'
  | 'skill_health'
  | 'rules_bloat'
  | 'kb_index'
  | 'sync_drift'
  | 'semantic';

export interface AssetSemanticFinding {
  id: string;
  kind: 'conflict' | 'duplicate' | 'outdated' | 'error';
  kindLabel: string;
  title: string;
  sources: string[];
  quotes?: Array<{ source: string; text: string }>;
  reason: string;
  suggestion: string;
  fixPrompt: string;
  deepseekPrompt: string;
}

export interface AssetRootCauseGroup {
  id: string;
  priority: 'fix' | 'drift' | 'ignore';
  priorityLabel: string;
  targetAgent: string;
  count: number;
  title: string;
  rootCause: string;
  actionPrompt: string;
}

export interface AssetSemanticAuditResult {
  ok: boolean;
  source?: 'ai' | 'ollama';
  modelLabel?: string;
  checkedFileCount?: number;
  findings: AssetSemanticFinding[];
  rootCauseGroups?: AssetRootCauseGroup[];
  rootCauseSource?: 'ai' | 'local_fallback';
  triageSummary?: {
    totalHardFindings: number;
    realFix: number;
    drift: number;
    ignorable: number;
  };
  rawSummary?: string;
  needsConfig?: boolean;
  error?: string;
}

export interface AssetHealthFinding {
  id: string;
  ruleId: string;
  severity: 'red' | 'yellow';
  category: AssetFindingCategory;
  categoryLabel: string;
  client: AssetClientId;
  clientLabel: string;
  title: string;
  sourcePath: string;
  location: string;
  lineNumber?: number;
  targetPath?: string;
  diskStatus: string;
  detail: string;
  suggestion: string;
  fixPrompt: string;
  deepseekPrompt: string;
}

export interface AssetEngineTrace {
  engineKey: 'rules' | 'skills' | 'kb' | 'tools';
  engineTitle: string;
  targetCount: number;
  findingCount: number;
  samplePaths: string[];
}

export interface AssetAuditProgressEvent {
  percent: number;
  activeEngine: 'discover' | 'rules' | 'skills' | 'kb' | 'tools' | 'done';
  stageLabel: string;
  currentPath?: string;
  checkedCount: number;
  engineStates: Record<
    'rules' | 'skills' | 'kb' | 'tools',
    { status: 'pending' | 'running' | 'done'; targetCount: number; findingCount: number }
  >;
}

export interface AssetHealthReport {
  auditedAt: number;
  durationMs: number;
  options: Required<Omit<AssetAuditOptions, 'extraDirs'>>;
  checkedSources: CheckedAssetSource[];
  findings: AssetHealthFinding[];
  auditTrace?: AssetEngineTrace[];
  summary: {
    totalSourcesHit: number;
    totalSourcesSkipped: number;
    redCount: number;
    yellowCount: number;
    healthyCount: number;
  };
}

export type QuarantineReviewVerdict = 'delete' | 'keep' | 'restore';

export interface QuarantineReviewItem {
  itemId: string;
  name: string;
  verdict: QuarantineReviewVerdict;
  reason: string;
}

export interface QuarantineReviewResult {
  ok: boolean;
  source: 'ai' | 'local_fallback';
  modelLabel?: string;
  summary: {
    deleteCount: number;
    keepCount: number;
    restoreCount: number;
  };
  items: QuarantineReviewItem[];
  promptText?: string;
  error?: string;
}

export interface AgentManagerApi {
  getCachedScan: () => Promise<ScanResult | null>;
  scanQuick: () => Promise<ScanResult>;
  scanAll: () => Promise<ScanResult>;
  getPreview: (filePath: string, mode: 'thumb' | 'full') => Promise<PreviewPayload>;
  getProcessSnapshot: () => Promise<ProcessSnapshot>;
  revealInFolder: (filePath: string) => Promise<{ ok: boolean; error?: string }>;
  listQuarantine: () => Promise<{ rootDir: string; batches: QuarantineBatch[] }>;
  moveToQuarantine: (items: QuarantineMoveRequest[]) => Promise<QuarantineMoveResult>;
  restoreQuarantine: (
    batchId: string,
    itemId: string,
    overwrite?: boolean,
  ) => Promise<QuarantineRestoreResult>;
  purgeQuarantine: (batchId: string, itemId?: string) => Promise<QuarantinePurgeResult>;
  reviewQuarantineWithAi: () => Promise<QuarantineReviewResult>;
  openQuarantineDir: () => Promise<{ ok: boolean; error?: string }>;
  getConfig: () => Promise<AppConfig>;
  pickQuarantineDir: () => Promise<{
    ok: boolean;
    config?: AppConfig;
    cancelled?: boolean;
    error?: string;
  }>;
  addCustomWorkspace: (
    agent: AgentId,
    kind?: WorkspaceEntryKind,
  ) => Promise<{ ok: boolean; entry?: CustomWorkspaceEntry; cancelled?: boolean; error?: string }>;
  removeCustomWorkspace: (id: string) => Promise<{ ok: boolean; config: AppConfig }>;
  clearScanCache: () => Promise<{ ok: boolean }>;
  discoverWorkspaces: () => Promise<DiscoveredWorkspace[]>;
  discoverWorkspacesReport: () => Promise<DiscoveryReport>;
  openExternalUrl: (url: string) => Promise<{ ok: boolean; error?: string }>;
  importWorkspaces: (
    entries: Array<{ agent: AgentId; path: string; kind: WorkspaceEntryKind }>,
  ) => Promise<{ ok: boolean; addedCount: number; config: AppConfig }>;
  analyzePurposeLocal: (item: PurposeRequest) => Promise<PurposeSummary>;
  summarizePurposeAi: (
    item: PurposeRequest,
    forceRefresh?: boolean,
  ) => Promise<{ ok: boolean; summary?: PurposeSummary; error?: string; needsConfig?: boolean }>;
  saveAiConfig: (
    ai: AiSummaryConfig,
  ) => Promise<{ ok: boolean; config: AppConfig; error?: string }>;
  testAiConfig: (
    ai: AiSummaryConfig,
  ) => Promise<{ ok: boolean; latencyMs?: number; message: string }>;
  fetchAiModels: (
    ai: AiSummaryConfig,
  ) => Promise<{ ok: boolean; models: AiModelOption[]; message?: string }>;
  buildSharePrompt: (
    item: PurposeRequest,
  ) => Promise<{ ok: boolean; prompt?: string; error?: string }>;
  detectLocalAi: () => Promise<LocalAiDetection>;
  onScanProgress: (cb: (ev: ScanProgressEvent) => void) => () => void;

  // v3.0 模块 A：可配置化网络与代理节点稳定性测评
  startNetworkAudit: (
    config: NetworkAuditConfig,
  ) => Promise<{ ok: boolean; result?: NetworkAuditResult; cancelled?: boolean; error?: string }>;
  cancelNetworkAudit: () => Promise<{ ok: boolean }>;
  getNetworkAuditHistory: () => Promise<NetworkAuditResult[]>;
  deleteNetworkAuditHistory: (id: string) => Promise<{ ok: boolean; history: NetworkAuditResult[] }>;
  clearNetworkAuditHistory: () => Promise<{ ok: boolean }>;
  getNetworkPresets: () => Promise<NetworkPresetTemplate[]>;
  saveNetworkPreset: (
    preset: NetworkPresetTemplate,
  ) => Promise<{ ok: boolean; presets: NetworkPresetTemplate[]; error?: string }>;
  deleteNetworkPreset: (
    id: string,
  ) => Promise<{ ok: boolean; presets: NetworkPresetTemplate[] }>;
  exportNetworkMarkdown: (result: NetworkAuditResult) => Promise<{ ok: boolean; markdown: string }>;
  onNetworkAuditProgress: (cb: (ev: NetworkAuditProgressEvent) => void) => () => void;

  // v3.0 模块 B：通用 AI 资产健康度与过期巡检
  runAssetHealthAudit: (options?: AssetAuditOptions) => Promise<AssetHealthReport>;
  onAssetAuditProgress: (cb: (ev: AssetAuditProgressEvent) => void) => () => void;
  buildAssetSemanticPrompt: (
    options?: AssetAuditOptions,
  ) => Promise<{ ok: boolean; prompt?: string; fileCount?: number; error?: string }>;
  runAssetSemanticAudit: (options?: AssetAuditOptions) => Promise<AssetSemanticAuditResult>;
  addAssetScanDir: () => Promise<{
    ok: boolean;
    config?: AppConfig;
    cancelled?: boolean;
    error?: string;
  }>;
  removeAssetScanDir: (dirPath: string) => Promise<{ ok: boolean; config: AppConfig }>;
}

declare global {
  interface Window {
    agentManager?: AgentManagerApi;
  }
}
