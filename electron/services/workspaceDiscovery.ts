import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentId,
  DiscoveredWorkspace,
  DiscoveryReport,
  DiscoverySourceStat,
} from '../../src/shared/types';
import { isInsideAllowedRoots, pathExists } from '../scanners/fsUtils';
import { loadConfig } from './configStore';

const WIN_DIR_RE = /^[a-zA-Z]:\\[^<>:"|?*\r\n]+$/;

function getExcludedRoots(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.dsh'),
    path.join(home, '.gemini'),
    path.join(home, '.codex'),
    path.join(home, 'AppData'),
  ];
}

async function isValidExternalDir(dirPath: string): Promise<boolean> {
  if (!dirPath || !WIN_DIR_RE.test(dirPath)) return false;
  const resolved = path.resolve(dirPath);
  if (/^[a-zA-Z]:\\?$/.test(resolved)) return false;
  if (isInsideAllowedRoots(resolved, getExcludedRoots())) return false;
  try {
    const st = await fs.promises.lstat(resolved);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function resolveEncodedDshSessionDir(encodedName: string): Promise<string | null> {
  // Format: --D-Folder-Subfolder-- or --C-Users-Name-Documents-...--
  const stripped = encodedName.replace(/^--|--$/g, '');
  const parts = stripped.split('-').filter(Boolean);
  if (parts.length < 2 || !/^[a-zA-Z]$/.test(parts[0])) return null;
  const drive = `${parts[0].toUpperCase()}:\\`;

  // Backtrack greedy directory matching against real filesystem
  async function match(current: string, idx: number): Promise<string | null> {
    if (idx >= parts.length) {
      return (await isValidExternalDir(current)) ? path.resolve(current) : null;
    }
    let best: string | null = null;
    // Try joining 1..4 consecutive tokens with '-' (handles hyphenated folder names)
    for (let end = Math.min(parts.length, idx + 4); end > idx; end--) {
      const segment = parts.slice(idx, end).join('-');
      const nextPath = path.join(current, segment);
      try {
        const st = await fs.promises.lstat(nextPath);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        best = await match(nextPath, end);
        if (best) return best;
      } catch {
        // try shorter segment
      }
    }
    return best;
  }

  return await match(drive, 1);
}

async function discoverFromDsh(): Promise<DiscoveredWorkspace[]> {
  const found: DiscoveredWorkspace[] = [];
  const wsJson = path.join(os.homedir(), '.dsh', 'workspace.json');
  const candidates = new Set<string>();

  if (await pathExists(wsJson)) {
    try {
      const raw = (await fs.promises.readFile(wsJson, 'utf8')).replace(/^\uFEFF/, '');
      const data = JSON.parse(raw) as unknown;
      const walk = (node: unknown) => {
        if (typeof node === 'string') {
          const trimmed = node.trim();
          if (WIN_DIR_RE.test(trimmed)) candidates.add(path.resolve(trimmed));
          return;
        }
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          for (const el of node) walk(el);
          return;
        }
        for (const v of Object.values(node as Record<string, unknown>)) walk(v);
      };
      walk(data);
    } catch {
      // Non-fatal
    }
  }

  // Also reverse-decode ~/.dsh/sessions/--<encoded-path>--
  const sessionsDir = path.join(os.homedir(), '.dsh', 'sessions');
  if (await pathExists(sessionsDir)) {
    try {
      const entries = await fs.promises.readdir(sessionsDir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink() || !e.name.startsWith('--')) continue;
        const resolved = await resolveEncodedDshSessionDir(e.name);
        if (resolved) candidates.add(resolved);
      }
    } catch {
      // Non-fatal
    }
  }

  for (const dir of candidates) {
    if (await isValidExternalDir(dir)) {
      found.push({
        path: dir,
        label: path.basename(dir) || dir,
        agent: 'dsh',
        source: 'DSH 历史会话',
        kind: 'workspace',
      });
    }
  }
  return found;
}

async function discoverFromCodex(): Promise<DiscoveredWorkspace[]> {
  const found: DiscoveredWorkspace[] = [];
  const candidates = new Set<string>();
  const codexRoot = path.join(os.homedir(), '.codex');
  const cfgToml = path.join(codexRoot, 'config.toml');

  if (await pathExists(cfgToml)) {
    try {
      const text = (await fs.promises.readFile(cfgToml, 'utf8')).replace(/^\uFEFF/, '');
      const re = /^\s*\[projects\.["']([^"']+)["']\]/gm;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const rawPath = m[1].replace(/\\\\/g, '\\').replace(/^\\\\\?\\/, '');
        if (WIN_DIR_RE.test(rawPath)) candidates.add(path.resolve(rawPath));
      }
    } catch {
      // Non-fatal
    }
  }

  // Fallback / primary for newer Codex: extract payload.cwd from first line of session jsonl files
  const sessionsDir = path.join(codexRoot, 'sessions');
  if (await pathExists(sessionsDir)) {
    let seenFiles = 0;
    const walkSessions = async (dir: string, depth: number) => {
      if (depth > 4 || seenFiles >= 120) return;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (seenFiles >= 120) return;
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walkSessions(full, depth + 1);
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          seenFiles += 1;
          let fh: fs.promises.FileHandle | null = null;
          try {
            fh = await fs.promises.open(full, 'r');
            const buf = Buffer.alloc(4096);
            const { bytesRead } = await fh.read(buf, 0, 4096, 0);
            const firstLine = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)[0] ?? '';
            const jsonMatch = firstLine.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/);
            if (jsonMatch) {
              const decoded = JSON.parse(`"${jsonMatch[1]}"`) as string;
              if (WIN_DIR_RE.test(decoded)) candidates.add(path.resolve(decoded));
            }
          } catch {
            // Non-fatal
          } finally {
            await fh?.close().catch(() => {});
          }
        }
      }
    };
    await walkSessions(sessionsDir, 0);
  }

  for (const resolved of candidates) {
    if (await isValidExternalDir(resolved)) {
      found.push({
        path: resolved,
        label: path.basename(resolved) || resolved,
        agent: 'codex',
        source: 'Codex 会话与配置',
        kind: 'workspace',
      });
    }
  }
  return found;
}

function normalizeFileUriToWinPath(uri: string): string | null {
  try {
    const stripped = uri.replace(/^file:\/\/\/+/i, '');
    const decoded = decodeURIComponent(stripped);
    const cleaned = decoded
      .replace(/^([a-zA-Z]):\/+/, (_, d: string) => `${d.toUpperCase()}:\\`)
      .replace(/\//g, '\\')
      .replace(/[\\.,;)\]]+$/, '');
    return WIN_DIR_RE.test(cleaned) ? path.resolve(cleaned) : null;
  } catch {
    return null;
  }
}

async function discoverFromAntigravity(): Promise<DiscoveredWorkspace[]> {
  const found: DiscoveredWorkspace[] = [];
  const baseDir = path.join(os.homedir(), '.gemini', 'antigravity');
  const candidates = new Set<string>();

  // 1) Newer Antigravity: parse file:/// workspace URIs from agyhub_summaries_proto.pb
  const pbFile = path.join(baseDir, 'agyhub_summaries_proto.pb');
  if (await pathExists(pbFile)) {
    try {
      const st = await fs.promises.stat(pbFile);
      if (st.size <= 16 * 1024 * 1024) {
        const raw = (await fs.promises.readFile(pbFile)).toString('latin1');
        const uris = raw.match(/file:\/\/\/[a-zA-Z](?:%3A|:)\/[A-Za-z0-9_.%\-\/]+/gi) ?? [];
        for (const u of uris) {
          // Trim trailing protobuf tag letters glued onto path end when decoding fails
          const trimmed = u.replace(/B[0-9*+;:=?]?$/, '');
          const winPath = normalizeFileUriToWinPath(trimmed) ?? normalizeFileUriToWinPath(u);
          if (winPath && winPath.length <= 160) candidates.add(winPath);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // 2) Legacy fallback: code_tracker or projects top-level text files
  const probeDirs = [path.join(baseDir, 'code_tracker'), path.join(baseDir, 'projects')];
  for (const pd of probeDirs) {
    if (!(await pathExists(pd))) continue;
    try {
      const entries = await fs.promises.readdir(pd, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile() || !/\.(json|txt|md)$/i.test(e.name)) continue;
        const full = path.join(pd, e.name);
        const st = await fs.promises.stat(full).catch(() => null);
        if (!st || st.size > 512 * 1024) continue;
        const content = await fs.promises.readFile(full, 'utf8').catch(() => '');
        const matches = content.match(/[a-zA-Z]:\\\\[^<>:"|?*\r\n\t"]+/g) ?? [];
        for (const raw of matches) {
          const cleaned = raw.replace(/\\\\/g, '\\').replace(/[,;)]+$/, '');
          if (cleaned.length <= 160) candidates.add(path.resolve(cleaned));
        }
      }
    } catch {
      // Non-fatal
    }
  }

  for (const dir of candidates) {
    if (await isValidExternalDir(dir)) {
      found.push({
        path: dir,
        label: path.basename(dir) || dir,
        agent: 'antigravity',
        source: 'Antigravity 项目记录',
        kind: 'workspace',
      });
    }
  }
  return found;
}

function isSystemPath(dirPath: string): boolean {
  const norm = path.resolve(dirPath).toLowerCase();
  const sysRoots = [
    process.env.SystemRoot || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  ].map((p) => path.resolve(p).toLowerCase());
  if (sysRoots.some((r) => norm === r || norm.startsWith(r + path.sep))) return true;
  if (/[\\/](\$recycle\.bin|system volume information)([\\/]|$)/i.test(norm)) return true;
  return false;
}

function classifySharedKind(dirPath: string): 'protected_dir' | 'tool_root' | 'workspace' {
  const base = path.basename(dirPath);
  if (/(knowledge|知识库|vault|obsidian|notes|wiki|skill)/i.test(base)) {
    return 'protected_dir';
  }
  if (/(tool|mcp|kit|shared|script|plugin|bin)/i.test(base)) {
    return 'tool_root';
  }
  return 'workspace';
}

function normalizeCandidateDir(rawPath: string): string | null {
  const cleaned = rawPath
    .trim()
    .replace(/\\\\/g, '\\')
    .replace(/^\\\\\?\\/, '')
    .replace(/[),;:`"'\]}>]+$/, '')
    .replace(/[\\/]+$/, '');
  if (!cleaned || !WIN_DIR_RE.test(cleaned)) return null;
  const resolved = path.resolve(cleaned);
  if (/^[a-zA-Z]:\\?$/.test(resolved)) return null;
  return resolved;
}

function dedupeNestedDirs(items: DiscoveredWorkspace[]): DiscoveredWorkspace[] {
  const sorted = [...items].sort((a, b) => a.path.length - b.path.length);
  const kept: DiscoveredWorkspace[] = [];
  for (const item of sorted) {
    const norm = path.resolve(item.path).toLowerCase();
    const covered = kept.some((p) => {
      const pNorm = path.resolve(p.path).toLowerCase();
      return norm === pNorm || norm.startsWith(pNorm + path.sep);
    });
    if (!covered) kept.push(item);
  }
  return kept;
}

export async function discoverSharedFromRulesAndMcp(): Promise<DiscoveredWorkspace[]> {
  const home = os.homedir();
  const candidates = new Map<
    string,
    { path: string; kind: 'protected_dir' | 'tool_root' | 'workspace'; source: string }
  >();

  const registerDir = async (
    raw: string,
    source: string,
    preferredKind?: 'protected_dir' | 'tool_root' | 'workspace',
    promoteParentForBuildDir = false,
  ) => {
    const norm = normalizeCandidateDir(raw);
    if (!norm) return;
    let targetDir = norm;
    try {
      const st = await fs.promises.lstat(targetDir);
      if (st.isSymbolicLink()) return;
      if (st.isFile()) {
        targetDir = path.dirname(targetDir);
      } else if (!st.isDirectory()) {
        return;
      }
    } catch {
      return;
    }

    if (promoteParentForBuildDir) {
      let guard = 0;
      while (guard < 4) {
        const base = path.basename(targetDir).toLowerCase();
        if (['dist', 'build', 'src', 'scripts', 'bin', 'cmd', '.venv', 'venv'].includes(base)) {
          const parent = path.dirname(targetDir);
          if (!parent || /^[a-zA-Z]:\\?$/.test(parent) || parent === targetDir) break;
          targetDir = parent;
          guard += 1;
          continue;
        }
        break;
      }
      // If MCP project lives inside a dedicated `mcp` / `mcp-servers` container under an Agent toolbox root, promote to toolbox root
      const parentDir = path.dirname(targetDir);
      const parentBase = path.basename(parentDir).toLowerCase();
      if (['mcp', 'mcp-servers', 'mcp_servers', 'plugins'].includes(parentBase)) {
        const grandParent = path.dirname(parentDir);
        const gpBase = path.basename(grandParent);
        if (
          grandParent &&
          !/^[a-zA-Z]:\\?$/.test(grandParent) &&
          /(?:agent|ai[-_]|llm|mcp|harness|copilot|dev[-_]?tools)/i.test(gpBase)
        ) {
          targetDir = grandParent;
        }
      }
    }

    if (!(await isValidExternalDir(targetDir)) || isSystemPath(targetDir)) return;
    const key = targetDir.toLowerCase();
    if (!candidates.has(key)) {
      candidates.set(key, {
        path: targetDir,
        kind: preferredKind ?? classifySharedKind(targetDir),
        source,
      });
    }
  };

  // 1) Read-only scan of standard global AGENTS.md files for local directory references
  const globalRules = [
    path.join(home, '.gemini', 'config', 'AGENTS.md'),
    path.join(home, '.dsh', 'AGENTS.md'),
    path.join(home, '.codex', 'AGENTS.md'),
  ];
  const winPathRe = /[a-zA-Z]:\\[^\s<>"'|?*\r\n`\]\[(){},;，；。！？]+/g;
  for (const ruleFile of globalRules) {
    if (!(await pathExists(ruleFile))) continue;
    try {
      const st = await fs.promises.stat(ruleFile);
      if (st.size > 512 * 1024) continue;
      const content = await fs.promises.readFile(ruleFile, 'utf8');
      const matches = content.match(winPathRe) ?? [];
      for (const m of matches) {
        if (m.length > 200) continue;
        await registerDir(m, '全局规则引用');
      }
    } catch {
      // Non-fatal
    }
  }

  // 2) Read-only scan of MCP config command/args ONLY (never read env/headers/secrets)
  const mcpFiles = [
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.dsh', 'mcp.json'),
  ];
  for (const mcpFile of mcpFiles) {
    if (!(await pathExists(mcpFile))) continue;
    try {
      const raw = (await fs.promises.readFile(mcpFile, 'utf8')).replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
      const servers = parsed?.mcpServers;
      if (!servers || typeof servers !== 'object') continue;
      for (const entry of Object.values(servers)) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as { command?: unknown; args?: unknown };
        if (typeof rec.command === 'string' && WIN_DIR_RE.test(rec.command.trim())) {
          await registerDir(rec.command, 'MCP 工具配置', 'tool_root', true);
        }
        if (Array.isArray(rec.args)) {
          for (const arg of rec.args) {
            if (typeof arg !== 'string') continue;
            const trimmed = arg.trim();
            if (WIN_DIR_RE.test(trimmed)) {
              await registerDir(trimmed, 'MCP 工具配置', 'tool_root', true);
            }
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // 2b) Codex config.toml MCP command/args only (never read env/token/bearer lines)
  const codexToml = path.join(home, '.codex', 'config.toml');
  if (await pathExists(codexToml)) {
    try {
      const text = (await fs.promises.readFile(codexToml, 'utf8')).replace(/^\uFEFF/, '');
      let inMcpSection = false;
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('[')) {
          inMcpSection = /^\[mcp_servers\./i.test(line) && !/\.env\b/i.test(line);
          continue;
        }
        if (!inMcpSection || line.startsWith('#')) continue;
        if (!/^(?:command|args)\s*=/i.test(line)) continue;
        const matches = line.match(/[a-zA-Z]:\\[^"'<>\r\n\]]+/g) ?? [];
        for (const m of matches) {
          await registerDir(m, 'Codex MCP 配置', 'tool_root', true);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // 3) Generic sibling fingerprint fallback for Knowledge Base / Skills dirs (zero hardcoding)
  const homeNorm = path.resolve(home).toLowerCase();
  const parentDirs = new Set<string>();
  const discoveredSkillRoots = new Set<string>();
  for (const meta of candidates.values()) {
    const parent = path.dirname(path.resolve(meta.path));
    if (!parent || /^[a-zA-Z]:\\?$/.test(parent)) continue;
    if (parent.toLowerCase() === homeNorm || isSystemPath(parent)) continue;
    parentDirs.add(parent);
    if (/skill/i.test(path.basename(meta.path))) {
      discoveredSkillRoots.add(path.resolve(meta.path));
    }
  }
  for (const parent of parentDirs) {
    try {
      const subs = await fs.promises.readdir(parent, { withFileTypes: true });
      for (const sub of subs) {
        if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name === 'node_modules' || sub.name.startsWith('.')) {
          continue;
        }
        const subPath = path.join(parent, sub.name);
        const hasIndexMd = await pathExists(path.join(subPath, 'INDEX.md'));
        let hasSkills = false;
        if (!hasIndexMd) {
          try {
            const inner = await fs.promises.readdir(subPath, { withFileTypes: true });
            for (const ie of inner) {
              if (!ie.isDirectory() || ie.isSymbolicLink()) continue;
              if (await pathExists(path.join(subPath, ie.name, 'SKILL.md'))) {
                hasSkills = true;
                break;
              }
            }
          } catch {
            // ignore
          }
        }
        if (hasIndexMd || hasSkills) {
          await registerDir(subPath, '同级特征指纹识别', 'protected_dir');
          if (hasSkills) discoveredSkillRoots.add(path.resolve(subPath));
        }
      }
    } catch {
      // ignore
    }
  }

  // 4) Read-only scan of discovered SKILL.md files (plus standard ~/.dsh/skills, ~/.codex/skills) for local Agent tool paths
  for (const stdSkillRoot of [
    path.join(home, '.dsh', 'skills'),
    path.join(home, '.codex', 'skills'),
    path.join(home, '.gemini', 'antigravity', 'skills'),
  ]) {
    if (await pathExists(stdSkillRoot)) discoveredSkillRoots.add(path.resolve(stdSkillRoot));
  }
  for (const skillRoot of discoveredSkillRoots) {
    try {
      const entries = await fs.promises.readdir(skillRoot, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const skillMd = path.join(skillRoot, e.name, 'SKILL.md');
        if (!(await pathExists(skillMd))) continue;
        const st = await fs.promises.stat(skillMd).catch(() => null);
        if (!st || st.size > 256 * 1024) continue;
        const content = await fs.promises.readFile(skillMd, 'utf8').catch(() => '');
        const matches = content.match(winPathRe) ?? [];
        for (const m of matches) {
          if (m.length > 200) continue;
          await registerDir(m, 'Skill 工具引用', undefined, true);
        }
      }
    } catch {
      // ignore
    }
  }

  // 5) Read-only scan of user PATH env for dedicated Agent/AI/MCP toolbox roots (zero hardcoding, excludes system dirs)
  const rawPathEnv = process.env.PATH || process.env.Path || '';
  const agentSegRe = /(?:^|[-_.\s])(agent|ai[-_]|mcp|ollama|whisper|deepseek|antigravity|codex)(?:$|[-_.\s])/i;
  for (const seg of rawPathEnv.split(';')) {
    const trimmed = seg.trim().replace(/^"|"$/g, '');
    if (!trimmed || !WIN_DIR_RE.test(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    if (isSystemPath(resolved) || isInsideAllowedRoots(resolved, getExcludedRoots())) continue;
    const parts = resolved.split(path.sep).filter(Boolean);
    if (parts.length < 2) continue;
    for (let i = 1; i < parts.length; i++) {
      if (agentSegRe.test(parts[i])) {
        const rootCandidate = parts.slice(0, i + 1).join(path.sep);
        await registerDir(rootCandidate, '环境变量 PATH Agent 工具箱', 'tool_root', false);
        break;
      }
    }
  }

  const rawList: DiscoveredWorkspace[] = [];
  for (const meta of candidates.values()) {
    const resolved = path.resolve(meta.path);
    rawList.push({
      path: resolved,
      label: path.basename(resolved) || resolved,
      agent: 'shared',
      source: meta.source,
      kind: meta.kind,
    });
  }
  return dedupeNestedDirs(rawList);
}

export async function discoverWorkspacesWithReport(): Promise<DiscoveryReport> {
  const cfg = await loadConfig();
  const alreadyCovered = cfg.customWorkspaces.map((c) => path.resolve(c.path));

  const [dshList, codexList, agyList, sharedList] = await Promise.all([
    discoverFromDsh(),
    discoverFromCodex(),
    discoverFromAntigravity(),
    discoverSharedFromRulesAndMcp(),
  ]);

  const dedupeList = (list: DiscoveredWorkspace[]): DiscoveredWorkspace[] => {
    const localSeen = new Set<string>();
    const out: DiscoveredWorkspace[] = [];
    for (const item of list) {
      const k = item.path.toLowerCase();
      if (localSeen.has(k)) continue;
      localSeen.add(k);
      out.push(item);
    }
    return out;
  };

  const dshUnique = dedupeList(dshList);
  const codexUnique = dedupeList(codexList);
  const agyUnique = dedupeList(agyList);
  const sharedUnique = dedupeList(sharedList);

  const buildStat = (
    source: string,
    checkedTarget: string,
    list: DiscoveredWorkspace[],
  ): DiscoverySourceStat => {
    let alreadyManagedCount = 0;
    let newCount = 0;
    for (const item of list) {
      if (isInsideAllowedRoots(item.path, alreadyCovered)) alreadyManagedCount += 1;
      else newCount += 1;
    }
    return {
      source,
      checkedTarget,
      foundCount: list.length,
      alreadyManagedCount,
      newCount,
    };
  };

  const sources: DiscoverySourceStat[] = [
    buildStat('DSH', '~/.dsh/workspace.json & sessions/', dshUnique),
    buildStat('Codex', '~/.codex/config.toml & sessions/', codexUnique),
    buildStat('Antigravity', '~/.gemini/antigravity/agyhub_summaries_proto.pb', agyUnique),
    buildStat('共用工具与知识库', '全局 AGENTS.md 与 MCP 配置引用', sharedUnique),
  ];

  const seen = new Set<string>();
  const candidates: DiscoveredWorkspace[] = [];

  for (const item of [...dshUnique, ...codexUnique, ...agyUnique, ...sharedUnique]) {
    const key = item.path.toLowerCase();
    if (seen.has(key)) continue;
    if (isInsideAllowedRoots(item.path, alreadyCovered)) continue;
    seen.add(key);
    candidates.push(item);
  }

  return { sources, candidates, scannedAt: Date.now() };
}

export async function discoverWorkspaces(): Promise<DiscoveredWorkspace[]> {
  const report = await discoverWorkspacesWithReport();
  return report.candidates;
}

export function normalizeAgentId(val: unknown): AgentId {
  if (val === 'dsh' || val === 'antigravity' || val === 'codex' || val === 'shared') {
    return val;
  }
  return 'antigravity';
}
