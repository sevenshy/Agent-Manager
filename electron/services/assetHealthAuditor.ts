import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AssetAuditOptions,
  AssetAuditProgressEvent,
  AssetClientId,
  AssetEngineTrace,
  AssetFindingCategory,
  AssetHealthFinding,
  AssetHealthReport,
  AssetRole,
  AssetSemanticAuditResult,
  AssetSemanticFinding,
  CheckedAssetSource,
} from '../../src/shared/types';
import { detectLocalOllama, redactSensitiveText, validateAiBaseUrl } from './aiSummaryService';
import { loadConfig } from './configStore';

export interface AssetHealthAuditTestOptions extends AssetAuditOptions {
  homeDir?: string;
  managedDirs?: Array<{ path: string; kind?: string; label?: string }>;
  nowMs?: number;
}

const CLIENT_LABELS: Record<AssetClientId, string> = {
  gemini: 'Gemini / Antigravity',
  codex: 'Codex',
  dsh: 'DSH',
  custom: '自建目录',
};

const ROLE_LABELS: Record<AssetRole, string> = {
  global_rules: '全局规则',
  workspace_rules: '工作区规则',
  skills_repo: 'Skills 库',
  knowledge_base: '知识库',
  mcp_config: 'MCP 配置',
  plugin_config: '插件配置',
  hooks_config: 'Hooks 配置',
};

const CATEGORY_LABELS: Record<AssetFindingCategory, string> = {
  broken_path: '路径/配置断链',
  skill_health: 'Skill 健康度',
  rules_bloat: 'Rules 防膨胀',
  kb_index: '知识库与索引',
  sync_drift: '跨端漂移与超期',
  semantic: '语义冲突与过时',
};

const SECRET_KEY_RE = /(?:^|[_-])(?:env|headers?|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential|bearer)(?:$|[_-])/i;
const SECRET_VALUE_RE = /\bsk-[A-Za-z0-9_-]{10,}\b|\bgh[pousr]_[A-Za-z0-9]{12,}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;

const TRIGGER_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'when', 'user', 'asks', 'use', 'this', 'skill', 'that', 'from',
  'into', 'your', 'only', 'not', 'are', 'can', 'will', 'about', 'all', 'any', 'tool', 'file',
  'files', 'code', 'data', 'work', 'task', 'help', 'used', 'using', 'make', 'create', 'update',
  '用于', '当用户', '明确', '要求', '时候', '进行', '以及', '或者', '需要', '可以', '不要', '切勿',
  '触发', '调用', '本', '文件', '工具', '规则', '任务', '支持', '处理', '生成', '管理', '自动',
  '仅当', '用户', '点名', '使用', '不用于', '默认', '相关', '通用', '查看', '执行',
]);

function makeFindingId(ruleId: string, key: string): string {
  const hash = crypto.createHash('sha1').update(`${ruleId}|${key}`).digest('hex').slice(0, 12);
  return `af-${ruleId}-${hash}`;
}

function scrubSecrets(text: string): string {
  if (!text) return '';
  return redactSensitiveText(text).replace(SECRET_VALUE_RE, '[REDACTED]');
}

function scrubForExternalAi(text: string, homeDir: string): string {
  let out = scrubSecrets(text);
  const homeNorm = path.resolve(homeDir);
  if (homeNorm) {
    const escaped = homeNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), '~');
    const escapedFwd = homeNorm.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escapedFwd, 'gi'), '~');
  }
  const userBase = path.basename(homeDir);
  if (userBase && userBase.length >= 2) {
    out = out.replace(new RegExp(`([/\\\\]Users[/\\\\])${userBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi'), '$1[USER]');
  }
  out = out.replace(/\b[A-Za-z]:\\/g, '[DRIVE]\\');
  return out;
}

function buildFinding(
  params: {
    ruleId: string;
    severity: 'red' | 'yellow';
    category: AssetFindingCategory;
    client: AssetClientId;
    title: string;
    sourcePath: string;
    location: string;
    lineNumber?: number;
    targetPath?: string;
    diskStatus: string;
    detail: string;
    suggestion: string;
  },
  homeDir: string,
): AssetHealthFinding {
  const locText = params.lineNumber ? `${params.location}（第 ${params.lineNumber} 行）` : params.location;
  const fixPromptRaw = [
    `请帮我检查并修复以下 AI 资产健康度问题（当前为只读诊断结果，请先确认再修改）：`,
    `- 级别：${params.severity === 'red' ? '红灯（硬故障）' : '黄灯（提醒）'}`,
    `- 类别：${CATEGORY_LABELS[params.category]}`,
    `- 问题：${params.title}`,
    `- 来源文件：${params.sourcePath}`,
    `- 定位：${locText}`,
    ...(params.targetPath ? [`- 目标路径：${params.targetPath}`] : []),
    `- 磁盘实测状态：${params.diskStatus}`,
    `- 说明：${params.detail}`,
    `- 建议方向：${params.suggestion}`,
    `请给出最小改动方案，不要删除或覆盖未确认的重要内容。`,
  ].join('\n');

  const deepseekRaw = [
    `我在检查本地 AI 助手的规则/Skill/知识库/MCP 配置时发现一个问题（已隐去盘符、用户名和任何密钥）：`,
    `- 类别：${CATEGORY_LABELS[params.category]}（${params.severity === 'red' ? '硬故障' : '黄灯提醒'}）`,
    `- 问题：${params.title}`,
    `- 位置：${path.basename(params.sourcePath)} · ${locText}`,
    `- 实测状态：${params.diskStatus}`,
    `- 详情：${params.detail}`,
    `请用简洁的中文告诉我原因和最安全的修复步骤。`,
  ].join('\n');

  return {
    id: makeFindingId(params.ruleId, `${params.sourcePath}|${params.location}|${params.targetPath ?? ''}|${params.title}`),
    ruleId: params.ruleId,
    severity: params.severity,
    category: params.category,
    categoryLabel: CATEGORY_LABELS[params.category],
    client: params.client,
    clientLabel: CLIENT_LABELS[params.client],
    title: scrubSecrets(params.title),
    sourcePath: scrubSecrets(params.sourcePath),
    location: scrubSecrets(params.location),
    lineNumber: params.lineNumber,
    targetPath: params.targetPath ? scrubSecrets(params.targetPath) : undefined,
    diskStatus: scrubSecrets(params.diskStatus),
    detail: scrubSecrets(params.detail),
    suggestion: scrubSecrets(params.suggestion),
    fixPrompt: scrubSecrets(fixPromptRaw),
    deepseekPrompt: scrubForExternalAi(deepseekRaw, homeDir),
  };
}

function readUtf8Safe(filePath: string): { ok: true; content: string; stat: fs.Stats } | { ok: false; code: string } {
  try {
    const stat = fs.statSync(filePath);
    const content = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return { ok: true, content, stat };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
    return { ok: false, code };
  }
}

function checkDiskPath(targetPath: string): { exists: boolean; isSymlink: boolean; realPath?: string; status: string } {
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(targetPath);
        return { exists: true, isSymlink: true, realPath: real, status: `软链存在 → ${real}` };
      } catch {
        let linkTarget = '';
        try {
          linkTarget = fs.readlinkSync(targetPath);
        } catch {
          linkTarget = '未知';
        }
        return { exists: false, isSymlink: true, status: `悬空软链（指向不存在的目标：${linkTarget}）` };
      }
    }
    return {
      exists: true,
      isSymlink: false,
      realPath: targetPath,
      status: lst.isDirectory() ? '目录存在' : '文件存在',
    };
  } catch {
    return { exists: false, isSymlink: false, status: '磁盘缺失（不存在）' };
  }
}

function isPlaceholderOrUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  if (/^(?:https?|mailto|conversation|data|javascript|ftp):/i.test(s)) return true;
  if (s.startsWith('#') || s.startsWith('@')) return true;
  if (/[<>]|(?:\$\{[^}]+\})|\.\.\.|[*?"]/.test(s)) return true;
  if (/^~?\/(?:path\/to|your|example|foo|bar)/i.test(s)) return true;
  if (/(?:\\|\/)(?:path|example|placeholder|xxx)(?:\\|\/|$)/i.test(s)) return true;
  if (/%[A-Za-z_]+%/.test(s)) return true;
  return false;
}

function cleanTargetCandidate(raw: string, baseDir: string, homeDir: string): string | null {
  let s = raw.trim().replace(/^['"`]+|['"`]+$/g, '');
  if (!s) return null;
  if (/^file:\/\/\//i.test(s)) {
    try {
      const stripped = s.replace(/^file:\/\/\/+/i, '').split(/[?#]/)[0];
      const decoded = decodeURIComponent(stripped);
      s = /^[a-zA-Z]:/.test(decoded) ? decoded.replace(/\//g, '\\') : `/${decoded}`;
    } catch {
      return null;
    }
  }
  if (isPlaceholderOrUrl(s)) return null;
  // Strip line anchor (#L10-L20) and query string (?foo=bar)
  s = s.split('#')[0].split('?')[0].trim();
  if (!s || isPlaceholderOrUrl(s)) return null;
  // Trim trailing punctuation from prose
  s = s.replace(/[),.;:，。；：、]+$/, '').trim();
  if (!s) return null;

  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.resolve(homeDir, s.slice(2));
  }
  if (/^[a-zA-Z]:[\\/]/.test(s) || path.isAbsolute(s)) {
    return path.resolve(s);
  }
  return path.resolve(baseDir, s);
}

interface ExtractedLink {
  lineNumber: number;
  rawTarget: string;
  resolvedPath: string;
  kind: 'md_link' | 'abs_path' | 'home_path' | 'skill_rel';
}

function extractPathsFromMarkdown(
  content: string,
  sourcePath: string,
  homeDir: string,
  options?: { isSkillMd?: boolean },
): ExtractedLink[] {
  const baseDir = path.dirname(sourcePath);
  const lines = content.split(/\r?\n/);
  const out: ExtractedLink[] = [];
  let inFence = false;
  let inHtmlComment = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineNo = idx + 1;

    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    let line = rawLine;
    if (inHtmlComment) {
      const endIdx = line.indexOf('-->');
      if (endIdx === -1) continue;
      line = line.slice(endIdx + 3);
      inHtmlComment = false;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '');
    const openComment = line.indexOf('<!--');
    if (openComment !== -1) {
      line = line.slice(0, openComment);
      inHtmlComment = true;
    }
    if (!line.trim()) continue;

    const seenOnLine = new Set<string>();
    const pushLink = (rawTarget: string, kind: ExtractedLink['kind']) => {
      const resolved = cleanTargetCandidate(rawTarget, baseDir, homeDir);
      if (!resolved) return;
      const key = `${resolved.toLowerCase()}|${kind}`;
      if (seenOnLine.has(key)) return;
      seenOnLine.add(key);
      out.push({ lineNumber: lineNo, rawTarget, resolvedPath: resolved, kind });
    };

    // 1) Markdown links [label](target)
    const mdLinkRe = /\[[^\]]*\]\(([^)\s]+(?:\s+[^)"]*)?)\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdLinkRe.exec(line)) !== null) {
      const target = m[1].trim();
      if (/^file:\/\/\//i.test(target) || /^[a-zA-Z]:[\\/]/.test(target) || target.startsWith('~/') || target.startsWith('~\\') || /\.[A-Za-z0-9]{1,8}(?:[?#]|$)/.test(target) || target.endsWith('/')) {
        pushLink(target, 'md_link');
      }
    }

    // 2) Explicit Windows drive paths (strictly exclude whitespace & bracket/Chinese punctuation)
    const winRe = /(?<![A-Za-z0-9_\\/])[A-Za-z]:\\[^\s\\/:*?"<>|`'()[\]{}，。；：、！？（）【】「」『』《》]+(?:\\[^\s\\/:*?"<>|`'()[\]{}，。；：、！？（）【】「」『』《》]*)*\\?/g;
    while ((m = winRe.exec(line)) !== null) {
      const raw = m[0];
      // Skip bare drive roots like C:\
      if (/^[A-Za-z]:\\?$/.test(raw)) continue;
      // Skip obvious template examples
      if (isPlaceholderOrUrl(raw)) continue;
      pushLink(raw, 'abs_path');
    }

    // 3) SKILL.md relative script / reference links (require file extension to avoid prose slashes)
    if (options?.isSkillMd) {
      const relRe = /(?:^|[\s`'"(\[])((?:scripts|references|assets)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]{1,8})(?=$|[\s`'")\]，。；：、])/g;
      while ((m = relRe.exec(line)) !== null) {
        pushLink(m[1], 'skill_rel');
      }
    }
  }

  return out;
}

function isLikelyPathArg(arg: string): boolean {
  const s = arg.trim();
  if (!s || s.startsWith('-')) return false;
  if (isPlaceholderOrUrl(s)) return false;
  if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('~/') || s.startsWith('~\\')) return true;
  if (/[\\/]/.test(s) && /\.(?:js|mjs|cjs|ts|py|ps1|bat|cmd|sh|exe|json|toml|yaml|yml)$/i.test(s)) return true;
  return false;
}

function extractMcpJsonPaths(
  jsonText: string,
  sourcePath: string,
  homeDir: string,
): Array<{ fieldPath: string; lineNumber?: number; rawValue: string; resolvedPath: string }> {
  const results: Array<{ fieldPath: string; lineNumber?: number; rawValue: string; resolvedPath: string }> = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return results;
  }
  const lines = jsonText.split(/\r?\n/);
  const findLineForValue = (val: string): number | undefined => {
    const escaped = path.basename(val);
    const idx = lines.findIndex((l) => l.includes(escaped));
    return idx >= 0 ? idx + 1 : undefined;
  };
  const baseDir = path.dirname(sourcePath);

  const walk = (node: unknown, fieldPath: string, depth: number) => {
    if (depth > 8 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      let skipNext = false;
      for (let i = 0; i < node.length; i++) {
        const el = node[i];
        if (skipNext) {
          skipNext = false;
          continue;
        }
        if (typeof el === 'string' && /^--?(?:api[_-]?key|token|secret|password|auth)$/i.test(el)) {
          skipNext = true;
          continue;
        }
        if (typeof el === 'string' && isLikelyPathArg(el)) {
          const resolved = cleanTargetCandidate(el, baseDir, homeDir);
          if (resolved) {
            results.push({
              fieldPath: `${fieldPath}[${i}]`,
              lineNumber: findLineForValue(el),
              rawValue: el,
              resolvedPath: resolved,
            });
          }
        } else if (el && typeof el === 'object') {
          walk(el, `${fieldPath}[${i}]`, depth + 1);
        }
      }
      return;
    }

    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) continue; // Hard skip env, headers, tokens, apiKey, secrets
      const childPath = fieldPath ? `${fieldPath}.${k}` : k;
      if (
        (k === 'command' || k === 'cwd' || k === 'script' || k === 'path') &&
        typeof v === 'string' &&
        isLikelyPathArg(v)
      ) {
        const resolved = cleanTargetCandidate(v, baseDir, homeDir);
        if (resolved) {
          results.push({
            fieldPath: childPath,
            lineNumber: findLineForValue(v),
            rawValue: v,
            resolvedPath: resolved,
          });
        }
      } else if (k === 'args' && Array.isArray(v)) {
        walk(v, childPath, depth + 1);
      } else if (typeof v === 'string' && v.startsWith('file:')) {
        const fileTarget = v.slice(5).trim();
        const resolved = cleanTargetCandidate(fileTarget, baseDir, homeDir);
        if (resolved) {
          results.push({
            fieldPath: childPath,
            lineNumber: findLineForValue(fileTarget),
            rawValue: v,
            resolvedPath: resolved,
          });
        }
      } else if (v && typeof v === 'object') {
        walk(v, childPath, depth + 1);
      }
    }
  };

  walk(parsed, '', 0);
  return results;
}

function extractTomlMcpPaths(
  tomlText: string,
  sourcePath: string,
  homeDir: string,
): Array<{ fieldPath: string; lineNumber: number; rawValue: string; resolvedPath: string }> {
  const results: Array<{ fieldPath: string; lineNumber: number; rawValue: string; resolvedPath: string }> = [];
  const baseDir = path.dirname(sourcePath);
  const lines = tomlText.split(/\r?\n/);
  let currentSection = '';
  let skipSection = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;

    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      skipSection = /(?:^|\.)(?:env|auth|credentials?|secrets?)(?:\.|$)/i.test(currentSection);
      continue;
    }
    if (skipSection) continue;
    if (!/(?:mcp|plugin|hook|server)/i.test(currentSection)) continue;

    const kvMatch = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    const rawRhs = kvMatch[2].trim();
    if (SECRET_KEY_RE.test(key)) continue;

    if (key === 'command' || key === 'cwd' || key === 'path' || key === 'script') {
      const strMatch = rawRhs.match(/^["']([^"']+)["']/);
      if (strMatch && isLikelyPathArg(strMatch[1])) {
        const val = strMatch[1].replace(/\\\\/g, '\\');
        const resolved = cleanTargetCandidate(val, baseDir, homeDir);
        if (resolved) {
          results.push({
            fieldPath: `${currentSection}.${key}`,
            lineNumber: i + 1,
            rawValue: val,
            resolvedPath: resolved,
          });
        }
      }
    } else if (key === 'args' && rawRhs.startsWith('[')) {
      const strRe = /["']([^"']+)["']/g;
      let sm: RegExpExecArray | null;
      let argIdx = 0;
      let skipNext = false;
      while ((sm = strRe.exec(rawRhs)) !== null) {
        const val = sm[1].replace(/\\\\/g, '\\');
        if (skipNext) {
          skipNext = false;
          argIdx += 1;
          continue;
        }
        if (/^--?(?:api[_-]?key|token|secret|password|auth)$/i.test(val)) {
          skipNext = true;
          argIdx += 1;
          continue;
        }
        if (isLikelyPathArg(val)) {
          const resolved = cleanTargetCandidate(val, baseDir, homeDir);
          if (resolved) {
            results.push({
              fieldPath: `${currentSection}.args[${argIdx}]`,
              lineNumber: i + 1,
              rawValue: val,
              resolvedPath: resolved,
            });
          }
        }
        argIdx += 1;
      }
    }
  }
  return results;
}

interface ParsedSkill {
  client: AssetClientId;
  scopeKey: string;
  scopeLabel: string;
  repoDir: string;
  skillDirName: string;
  skillDirPath: string;
  skillMdPath: string;
  isSymlink: boolean;
  symlinkTarget?: string;
  symlinkBroken?: boolean;
  hasFrontmatter: boolean;
  name: string;
  description: string;
  content: string;
  mtimeMs: number;
  headings: string[];
}

function parseYamlFrontmatter(content: string): { hasFrontmatter: boolean; name: string; description: string } {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { hasFrontmatter: false, name: '', description: '' };
  const fm = m[1];
  const lines = fm.split(/\r?\n/);
  let name = '';
  let description = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (val === '|' || val === '>' || val === '|-' || val === '>-') {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s+/.test(lines[j])) {
          parts.push(lines[j].trim());
          i = j;
        } else {
          break;
        }
      }
      val = parts.join(' ');
    } else {
      val = val.replace(/^['"]|['"]$/g, '');
    }
    if (key === 'name') name = val.trim();
    if (key === 'description') description = val.trim();
  }
  return { hasFrontmatter: true, name, description };
}

function extractTriggerKeywords(description: string): Set<string> {
  const terms = new Set<string>();
  const lower = description.toLowerCase();
  // English words (>= 4 chars)
  const enWords = lower.match(/[a-z][a-z0-9_-]{3,}/g) ?? [];
  for (const w of enWords) {
    if (!TRIGGER_STOP_WORDS.has(w)) terms.add(w);
  }
  // Quoted Chinese/English trigger phrases
  const quoted = description.match(/[“"「『']([^”"」』']{2,16})[”"」』']/g) ?? [];
  for (const q of quoted) {
    const clean = q.replace(/^[“"「『']+|[”"」』']+$/g, '').trim().toLowerCase();
    if (clean && !TRIGGER_STOP_WORDS.has(clean)) terms.add(clean);
  }
  // Chinese bigrams/chunks split by punctuation
  const zhChunks = description.split(/[\s，。；：、！？（）()[\]/|]+/);
  for (const c of zhChunks) {
    if (/[\u4e00-\u9fa5]{2,8}/.test(c) && !TRIGGER_STOP_WORDS.has(c)) {
      terms.add(c);
    }
  }
  return terms;
}

function extractMarkdownHeadings(content: string): string[] {
  const headings: string[] = [];
  let inFence = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,2})\s+(.+)$/);
    if (m) {
      headings.push(m[2].replace(/\s+/g, ' ').trim().toLowerCase());
    }
  }
  return headings;
}

function normalizeRuleLines(content: string): Set<string> {
  const set = new Set<string>();
  let inFence = false;
  for (const raw of content.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = raw
      .replace(/^\s*[-*+]\s+/, '')
      .replace(/^\s*\d+\.\s+/, '')
      .replace(/[`*_>#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (trimmed.length >= 16) set.add(trimmed);
  }
  return set;
}

function parseAnnotatedDateMs(content: string): number | null {
  const m = content.match(/(?:更新|最后更新|Updated)\s*[:：]\s*(20\d{2})[-/](\d{1,2})[-/](\d{1,2})/i);
  if (!m) return null;
  const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Number.isFinite(ts) ? ts : null;
}

function hasSkillDirs(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.some((e) => {
      if (!e.isDirectory() && !e.isSymbolicLink()) return false;
      return fs.existsSync(path.join(dirPath, e.name, 'SKILL.md'));
    });
  } catch {
    return false;
  }
}

export async function runAssetHealthAudit(
  options?: AssetHealthAuditTestOptions,
  hooks?: {
    onProgress?: (ev: AssetAuditProgressEvent) => void;
    stepDelayMs?: number;
  },
): Promise<AssetHealthReport> {
  const startedAt = Date.now();
  const nowMs = options?.nowMs ?? startedAt;
  const homeDir = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const driftDays = Math.max(1, Math.round(options?.driftDays ?? 7));
  const staleDays = Math.max(7, Math.round(options?.staleDays ?? 60));
  const workspaceRuleMaxLines = Math.max(30, Math.round(options?.workspaceRuleMaxLines ?? 100));
  const stepDelayMs = Math.max(0, Math.min(800, hooks?.stepDelayMs ?? 0));
  const sleepStep = async () => {
    if (stepDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, stepDelayMs));
    }
  };
  const engineStates: AssetAuditProgressEvent['engineStates'] = {
    rules: { status: 'pending', targetCount: 0, findingCount: 0 },
    skills: { status: 'pending', targetCount: 0, findingCount: 0 },
    kb: { status: 'pending', targetCount: 0, findingCount: 0 },
    tools: { status: 'pending', targetCount: 0, findingCount: 0 },
  };
  const emitAuditProgress = (
    percent: number,
    activeEngine: AssetAuditProgressEvent['activeEngine'],
    stageLabel: string,
    currentPath?: string,
  ) => {
    hooks?.onProgress?.({
      percent,
      activeEngine,
      stageLabel,
      currentPath,
      checkedCount: checkedSources.filter((s) => s.status === 'hit').length,
      engineStates: {
        rules: { ...engineStates.rules },
        skills: { ...engineStates.skills },
        kb: { ...engineStates.kb },
        tools: { ...engineStates.tools },
      },
    });
  };

  const checkedSources: CheckedAssetSource[] = [];
  const findings: AssetHealthFinding[] = [];
  const seenSourcePaths = new Set<string>();

  const registerSource = (
    client: AssetClientId,
    role: AssetRole,
    filePath: string,
    fingerprint: string,
    status: CheckedAssetSource['status'],
    detail: string,
  ) => {
    const key = `${client}|${role}|${path.resolve(filePath).toLowerCase()}`;
    if (seenSourcePaths.has(key)) return;
    seenSourcePaths.add(key);
    checkedSources.push({
      id: makeFindingId('src', key),
      client,
      clientLabel: CLIENT_LABELS[client],
      role,
      roleLabel: ROLE_LABELS[role],
      path: filePath,
      status,
      fingerprint,
      detail,
    });
  };

  // 1) Standard client configuration sources (dynamic from homeDir)
  const standardProbes: Array<{ client: AssetClientId; role: AssetRole; rel: string; fp: string }> = [
    { client: 'gemini', role: 'global_rules', rel: path.join('.gemini', 'config', 'AGENTS.md'), fp: 'AGENTS.md' },
    { client: 'gemini', role: 'mcp_config', rel: path.join('.gemini', 'config', 'mcp_config.json'), fp: 'mcp_config.json' },
    { client: 'gemini', role: 'hooks_config', rel: path.join('.gemini', 'config', 'hooks.json'), fp: 'hooks.json' },
    { client: 'codex', role: 'global_rules', rel: path.join('.codex', 'AGENTS.md'), fp: 'AGENTS.md' },
    { client: 'codex', role: 'mcp_config', rel: path.join('.codex', 'config.toml'), fp: 'config.toml' },
    { client: 'codex', role: 'skills_repo', rel: path.join('.codex', 'skills'), fp: '*/SKILL.md' },
    { client: 'dsh', role: 'global_rules', rel: path.join('.dsh', 'AGENTS.md'), fp: 'AGENTS.md' },
    { client: 'dsh', role: 'skills_repo', rel: path.join('.dsh', 'skills'), fp: '*/SKILL.md' },
    { client: 'dsh', role: 'plugin_config', rel: path.join('.dsh', 'profiles', 'desktop', 'package.json'), fp: 'package.json' },
  ];

  // Optional Antigravity legacy/alt MCP path & Skills paths (only register if present)
  const agyAltMcp = path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
  if (fs.existsSync(agyAltMcp)) {
    standardProbes.push({
      client: 'gemini',
      role: 'mcp_config',
      rel: path.join('.gemini', 'antigravity', 'mcp_config.json'),
      fp: 'mcp_config.json',
    });
  }
  for (const agySkillRel of [
    path.join('.gemini', 'skills'),
    path.join('.gemini', 'antigravity', 'skills'),
    path.join('.gemini', 'antigravity', 'builtin', 'skills'),
  ]) {
    const abs = path.join(homeDir, agySkillRel);
    if (fs.existsSync(abs) && hasSkillDirs(abs)) {
      standardProbes.push({
        client: 'gemini',
        role: 'skills_repo',
        rel: agySkillRel,
        fp: '*/SKILL.md',
      });
    }
  }

  const globalRulesRecords: Array<{ client: AssetClientId; filePath: string; content: string; lines: number; bytes: number; mtimeMs: number; headings: string[]; normLines: Set<string> }> = [];
  const workspaceRuleFiles: Array<{ filePath: string; content: string; lines: number; bytes: number; mtimeMs: number; normLines: Set<string> }> = [];
  const skillRepos: Array<{ client: AssetClientId; dirPath: string }> = [];
  const kbDirs: Array<{ dirPath: string }> = [];
  const mcpFiles: Array<{ client: AssetClientId; filePath: string; type: 'json' | 'toml' | 'pkg' }> = [];

  for (const probe of standardProbes) {
    const full = path.join(homeDir, probe.rel);
    if (!fs.existsSync(full)) {
      registerSource(probe.client, probe.role, full, probe.fp, 'skipped_not_installed', '未检测到该客户端配置，已自动跳过');
      continue;
    }
    try {
      const st = fs.statSync(full);
      if (probe.role === 'global_rules' && st.isFile()) {
        const read = readUtf8Safe(full);
        if (!read.ok) {
          registerSource(probe.client, probe.role, full, probe.fp, read.code === 'EACCES' ? 'permission_denied' : 'read_error', `无法读取 (${read.code})`);
          continue;
        }
        const lineCount = read.content.split(/\r?\n/).length;
        globalRulesRecords.push({
          client: probe.client,
          filePath: full,
          content: read.content,
          lines: lineCount,
          bytes: Buffer.byteLength(read.content, 'utf8'),
          mtimeMs: read.stat.mtimeMs,
          headings: extractMarkdownHeadings(read.content),
          normLines: normalizeRuleLines(read.content),
        });
        registerSource(probe.client, probe.role, full, probe.fp, 'hit', `已命中（${lineCount} 行）`);
      } else if (probe.role === 'skills_repo' && st.isDirectory()) {
        skillRepos.push({ client: probe.client, dirPath: full });
        registerSource(probe.client, probe.role, full, probe.fp, 'hit', '已命中 Skills 目录');
      } else if (probe.role === 'mcp_config' && st.isFile()) {
        mcpFiles.push({
          client: probe.client,
          filePath: full,
          type: full.endsWith('.toml') ? 'toml' : 'json',
        });
        registerSource(probe.client, probe.role, full, probe.fp, 'hit', '已命中（仅解析结构字段，跳过凭据）');
      } else if (probe.role === 'hooks_config' && st.isFile()) {
        mcpFiles.push({ client: probe.client, filePath: full, type: 'json' });
        registerSource(probe.client, probe.role, full, probe.fp, 'hit', '已命中 Hooks 配置');
      } else if (probe.role === 'plugin_config' && st.isFile()) {
        mcpFiles.push({ client: probe.client, filePath: full, type: 'pkg' });
        registerSource(probe.client, probe.role, full, probe.fp, 'hit', '已命中插件清单');
      }
    } catch {
      registerSource(probe.client, probe.role, full, probe.fp, 'permission_denied', '访问受限，已跳过');
    }
  }

  // 2) Managed / user-added directories with automatic role fingerprint claiming
  const managedList: Array<{ path: string; kind?: string }> = [];
  if (options?.managedDirs) {
    managedList.push(...options.managedDirs);
  } else {
    const cfg = await loadConfig();
    for (const cw of cfg.customWorkspaces ?? []) {
      managedList.push({ path: cw.path, kind: cw.kind });
    }
    for (const d of cfg.assetScanDirs ?? []) {
      managedList.push({ path: d, kind: 'custom' });
    }
    // Generic discovery: pick up local Knowledge Base / Skills dirs referenced in global AGENTS.md
    const refPaths = new Set<string>();
    const winRefRe = /[a-zA-Z]:\\[^\s<>"'|?*\r\n`\]\[(){},;，；。！？]+/g;
    for (const rec of globalRulesRecords) {
      const read = readUtf8Safe(rec.filePath);
      if (!read.ok) continue;
      const matches = read.content.match(winRefRe) ?? [];
      for (const raw of matches) {
        const cleaned = raw.trim().replace(/[),;:`"'\]}>\\]+$/, '');
        if (!cleaned || cleaned.length > 180) continue;
        if (/(knowledge|知识库|vault|obsidian|notes|wiki|skill)/i.test(cleaned)) {
          refPaths.add(cleaned);
        }
      }
    }
    for (const rp of refPaths) {
      try {
        const st = fs.lstatSync(rp);
        if (st.isSymbolicLink()) continue;
        const dir = st.isDirectory() ? rp : path.dirname(rp);
        if (dir && !/^[a-zA-Z]:\\?$/.test(dir)) {
          managedList.push({ path: dir, kind: 'custom' });
        }
      } catch {
        // ignore missing refs
      }
    }
  }
  for (const extra of options?.extraDirs ?? []) {
    managedList.push({ path: extra, kind: 'custom' });
  }

  const claimDirectoryRole = (dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (!fs.existsSync(resolved)) {
      registerSource('custom', 'workspace_rules', resolved, '目录特征指纹', 'skipped_not_installed', '目录不存在，已跳过');
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      registerSource('custom', 'workspace_rules', resolved, '目录特征指纹', 'permission_denied', '无法访问该目录');
      return;
    }
    if (!st.isDirectory()) return;

    let claimedAny = false;
    // Knowledge base fingerprint: INDEX.md at root
    const indexMd = path.join(resolved, 'INDEX.md');
    if (fs.existsSync(indexMd)) {
      claimedAny = true;
      kbDirs.push({ dirPath: resolved });
      registerSource('custom', 'knowledge_base', resolved, 'INDEX.md', 'hit', '特征指纹识别为知识库');
    }

    // Skills repo fingerprint: direct child contains SKILL.md
    if (hasSkillDirs(resolved)) {
      claimedAny = true;
      skillRepos.push({ client: 'custom', dirPath: resolved });
      registerSource('custom', 'skills_repo', resolved, '*/SKILL.md', 'hit', '特征指纹识别为 Skills 库');
    }
    // Also check .agents/skills inside workspaces
    const dotSkills = path.join(resolved, '.agents', 'skills');
    if (fs.existsSync(dotSkills) && hasSkillDirs(dotSkills)) {
      claimedAny = true;
      skillRepos.push({ client: 'custom', dirPath: dotSkills });
      registerSource('custom', 'skills_repo', dotSkills, '.agents/skills/*/SKILL.md', 'hit', '发现工作区内 Skills 目录');
    }

    // Workspace rules fingerprint: AGENTS.md / GEMINI.md / CLAUDE.md
    for (const ruleName of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md']) {
      const ruleFile = path.join(resolved, ruleName);
      if (fs.existsSync(ruleFile)) {
        claimedAny = true;
        const read = readUtf8Safe(ruleFile);
        if (read.ok) {
          const lineCount = read.content.split(/\r?\n/).length;
          workspaceRuleFiles.push({
            filePath: ruleFile,
            content: read.content,
            lines: lineCount,
            bytes: Buffer.byteLength(read.content, 'utf8'),
            mtimeMs: read.stat.mtimeMs,
            normLines: normalizeRuleLines(read.content),
          });
          registerSource('custom', 'workspace_rules', ruleFile, ruleName, 'hit', `特征指纹识别为工作区规则（${lineCount} 行）`);
        }
      }
    }

    // Workspace rules sub-folder: 规则/*.md (handovers &专项规则)
    const rulesSubDir = path.join(resolved, '规则');
    if (fs.existsSync(rulesSubDir)) {
      try {
        const subEntries = fs.readdirSync(rulesSubDir, { withFileTypes: true });
        for (const se of subEntries) {
          if (!se.isFile() || !se.name.toLowerCase().endsWith('.md')) continue;
          const sf = path.join(rulesSubDir, se.name);
          const read = readUtf8Safe(sf);
          if (!read.ok) continue;
          claimedAny = true;
          const lineCount = read.content.split(/\r?\n/).length;
          workspaceRuleFiles.push({
            filePath: sf,
            content: read.content,
            lines: lineCount,
            bytes: Buffer.byteLength(read.content, 'utf8'),
            mtimeMs: read.stat.mtimeMs,
            normLines: normalizeRuleLines(read.content),
          });
          registerSource('custom', 'workspace_rules', sf, '规则/*.md', 'hit', `交接/规范文档（${lineCount} 行）`);
        }
      } catch {
        // ignore unreadable subdir
      }
    }

    // Check optional workspace MCP config
    const wsMcp = path.join(resolved, '.agents', 'mcp_config.json');
    if (fs.existsSync(wsMcp)) {
      claimedAny = true;
      mcpFiles.push({ client: 'custom', filePath: wsMcp, type: 'json' });
      registerSource('custom', 'mcp_config', wsMcp, '.agents/mcp_config.json', 'hit', '发现工作区 MCP 配置');
    }

    if (!claimedAny) {
      // One level down check for container directories
      try {
        const subs = fs.readdirSync(resolved, { withFileTypes: true });
        for (const s of subs) {
          if (!s.isDirectory() || s.isSymbolicLink() || s.name === 'node_modules' || s.name.startsWith('.')) continue;
          const subPath = path.join(resolved, s.name);
          if (
            fs.existsSync(path.join(subPath, 'INDEX.md')) ||
            fs.existsSync(path.join(subPath, 'AGENTS.md')) ||
            hasSkillDirs(subPath)
          ) {
            claimDirectoryRole(subPath);
          }
        }
      } catch {
        // ignore
      }
    }
  };

  for (const m of managedList) {
    if (!m?.path) continue;
    claimDirectoryRole(m.path);
  }

  // Generic sibling fingerprint probe: discover Skills/Knowledge dirs living alongside managed roots (zero hardcoding)
  if (!options?.managedDirs) {
    const parentDirs = new Set<string>();
    const homeNorm = path.resolve(homeDir).toLowerCase();
    for (const s of checkedSources) {
      if (s.status !== 'hit' || s.client !== 'custom') continue;
      const parent = path.dirname(path.resolve(s.path));
      if (!parent || /^[a-zA-Z]:\\?$/.test(parent)) continue;
      if (parent.toLowerCase() === homeNorm) continue;
      parentDirs.add(parent);
    }
    for (const parent of parentDirs) {
      try {
        const subs = fs.readdirSync(parent, { withFileTypes: true });
        for (const sub of subs) {
          if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name === 'node_modules' || sub.name.startsWith('.')) continue;
          const subPath = path.join(parent, sub.name);
          if (fs.existsSync(path.join(subPath, 'INDEX.md')) || hasSkillDirs(subPath)) {
            claimDirectoryRole(subPath);
          }
        }
      } catch {
        // ignore unreadable parent dir
      }
    }
  }

  const ruleTargetsCount = globalRulesRecords.length + workspaceRuleFiles.length;
  engineStates.rules = { status: 'running', targetCount: ruleTargetsCount, findingCount: 0 };
  emitAuditProgress(
    18,
    'rules',
    '正在核查 AGENTS 规则（行数、本地断链与跨端重复）',
    globalRulesRecords[0]?.filePath ?? workspaceRuleFiles[0]?.filePath,
  );
  await sleepStep();

  // Rule 1a: Broken paths in global & workspace rules
  const checkMarkdownLinks = (client: AssetClientId, filePath: string, content: string, isSkillMd = false) => {
    const links = extractPathsFromMarkdown(content, filePath, homeDir, { isSkillMd });
    for (const lk of links) {
      const disk = checkDiskPath(lk.resolvedPath);
      if (!disk.exists) {
        findings.push(
          buildFinding(
            {
              ruleId: 'broken-md-link',
              severity: 'red',
              category: 'broken_path',
              client,
              title: isSkillMd ? `Skill 引用文件缺失：${path.basename(lk.resolvedPath)}` : `规则文档引用路径失效：${path.basename(lk.resolvedPath)}`,
              sourcePath: filePath,
              location: `引用 "${lk.rawTarget}"`,
              lineNumber: lk.lineNumber,
              targetPath: lk.resolvedPath,
              diskStatus: disk.status,
              detail: `文件第 ${lk.lineNumber} 行引用了「${lk.rawTarget}」，实测磁盘上不存在对应文件或目录。`,
              suggestion: '更新为当前真实有效路径，或移除已失效的历史引用。',
            },
            homeDir,
          ),
        );
      }
    }
  };

  for (const gr of globalRulesRecords) {
    checkMarkdownLinks(gr.client, gr.filePath, gr.content);
  }
  for (const wr of workspaceRuleFiles) {
    checkMarkdownLinks('custom', wr.filePath, wr.content);
  }
  const rulesFindingsBeforeTools = findings.length;
  engineStates.rules = { status: 'done', targetCount: ruleTargetsCount, findingCount: rulesFindingsBeforeTools };

  // Rule 1b: Broken paths in MCP / Hooks / Plugin configs (ZERO secret extraction)
  engineStates.tools = { status: 'running', targetCount: mcpFiles.length, findingCount: 0 };
  emitAuditProgress(
    36,
    'tools',
    '正在核查 MCP / 插件 / Hooks 配置与启动路径（跳过凭据）',
    mcpFiles[0]?.filePath,
  );
  await sleepStep();
  const findingsBeforeTools = findings.length;
  for (const mf of mcpFiles) {
    const read = readUtf8Safe(mf.filePath);
    if (!read.ok) continue;
    const refs =
      mf.type === 'toml'
        ? extractTomlMcpPaths(read.content, mf.filePath, homeDir)
        : extractMcpJsonPaths(read.content, mf.filePath, homeDir);
    for (const ref of refs) {
      const disk = checkDiskPath(ref.resolvedPath);
      if (!disk.exists) {
        findings.push(
          buildFinding(
            {
              ruleId: 'broken-mcp-path',
              severity: 'red',
              category: 'broken_path',
              client: mf.client,
              title: `配置脚本/路径失效：${path.basename(ref.resolvedPath)}`,
              sourcePath: mf.filePath,
              location: `字段 ${ref.fieldPath}`,
              lineNumber: ref.lineNumber,
              targetPath: ref.resolvedPath,
              diskStatus: disk.status,
              detail: `配置字段「${ref.fieldPath}」指向「${ref.rawValue}」，实测目标不存在，对应 MCP/插件/Hook 可能无法启动。`,
              suggestion: '核对可执行脚本或插件目录是否已移动，并在配置中修正路径（或停用该条目）。',
            },
            homeDir,
          ),
        );
      }
    }
  }

  // Rule 2: Skills health (duplicates, cross-client symlinks, missing frontmatter/scripts, trigger overlap)
  engineStates.tools = {
    status: 'done',
    targetCount: mcpFiles.length,
    findingCount: findings.length - findingsBeforeTools,
  };
  engineStates.skills = { status: 'running', targetCount: skillRepos.length, findingCount: 0 };
  emitAuditProgress(
    58,
    'skills',
    '正在核查 Skills 引擎（SKILL.md 元数据、软链与重名冲突）',
    skillRepos[0]?.dirPath,
  );
  await sleepStep();
  const findingsBeforeSkills = findings.length;
  const allSkills: ParsedSkill[] = [];
  const allSkillDirsSeen = new Set<string>();
  for (const repo of skillRepos) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(repo.dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const skillDir = path.join(repo.dirPath, e.name);
      const key = `${repo.client}|${path.resolve(skillDir).toLowerCase()}`;
      if (allSkillDirsSeen.has(key)) continue;
      allSkillDirsSeen.add(key);

      let isSymlink = false;
      let symlinkTarget: string | undefined;
      let symlinkBroken = false;
      try {
        const lst = fs.lstatSync(skillDir);
        if (lst.isSymbolicLink()) {
          isSymlink = true;
          try {
            symlinkTarget = fs.realpathSync(skillDir);
          } catch {
            symlinkBroken = true;
            try {
              symlinkTarget = fs.readlinkSync(skillDir);
            } catch {
              symlinkTarget = '未知目标';
            }
          }
        }
      } catch {
        continue;
      }

      if (isSymlink) {
        findings.push(
          buildFinding(
            {
              ruleId: 'skill-symlink',
              severity: symlinkBroken ? 'red' : 'yellow',
              category: 'skill_health',
              client: repo.client,
              title: symlinkBroken
                ? `Skill 软链/目录联结已失效：${e.name}`
                : `检测到跨目录 Skill 软链/联结：${e.name}`,
              sourcePath: skillDir,
              location: '目录属性 (lstatSync.isSymbolicLink)',
              targetPath: symlinkTarget,
              diskStatus: symlinkBroken
                ? `悬空软链 → ${symlinkTarget}`
                : `软链指向 → ${symlinkTarget}`,
              detail: symlinkBroken
                ? `Skill 目录「${e.name}」是符号链接/目录联结，但其目标路径已不存在。`
                : `不同客户端的工具名与权限约定不同，使用跨端软链（指向 ${symlinkTarget}）容易导致规则互相污染或改一处坏两端。`,
              suggestion: '建议改用独立实体目录副本，按各自客户端的工具约定分别维护。',
            },
            homeDir,
          ),
        );
        if (symlinkBroken) continue;
      }

      const skillMd = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const read = readUtf8Safe(skillMd);
      if (!read.ok) continue;
      const fm = parseYamlFrontmatter(read.content);
      if (!fm.hasFrontmatter || !fm.name || !fm.description) {
        findings.push(
          buildFinding(
            {
              ruleId: 'skill-frontmatter-missing',
              severity: 'red',
              category: 'skill_health',
              client: repo.client,
              title: `Skill 缺少必要 Frontmatter：${e.name}`,
              sourcePath: skillMd,
              location: 'YAML Frontmatter',
              lineNumber: 1,
              diskStatus: `frontmatter=${fm.hasFrontmatter ? '有' : '缺'}，name=${fm.name ? '有' : '缺'}，description=${fm.description ? '有' : '缺'}`,
              detail: 'SKILL.md 顶部必须包含有效的 name 和 description 字段，否则客户端无法正确索引或按意图触发。',
              suggestion: '在 SKILL.md 文件第 1 行补齐 --- name / description --- 头部声明。',
            },
            homeDir,
          ),
        );
      }

      // Check local links inside SKILL.md
      checkMarkdownLinks(repo.client, skillMd, read.content, true);

      const scopeKey =
        repo.client === 'custom'
          ? `custom:${path.resolve(repo.dirPath).toLowerCase()}`
          : repo.client;
      const scopeLabel =
        repo.client === 'custom'
          ? `自建目录 (${path.basename(repo.dirPath)})`
          : CLIENT_LABELS[repo.client];

      allSkills.push({
        client: repo.client,
        scopeKey,
        scopeLabel,
        repoDir: repo.dirPath,
        skillDirName: e.name,
        skillDirPath: skillDir,
        skillMdPath: skillMd,
        isSymlink,
        symlinkTarget,
        symlinkBroken,
        hasFrontmatter: fm.hasFrontmatter,
        name: fm.name || e.name,
        description: fm.description,
        content: read.content,
        mtimeMs: read.stat.mtimeMs,
        headings: extractMarkdownHeadings(read.content),
      });
    }
  }

  // Same-repo/client duplicate Skill name & trigger overlap (grouped by scopeKey)
  const byScope = new Map<string, ParsedSkill[]>();
  for (const s of allSkills) {
    const arr = byScope.get(s.scopeKey) ?? [];
    arr.push(s);
    byScope.set(s.scopeKey, arr);
  }
  for (const [, list] of byScope.entries()) {
    const client = list[0]?.client ?? 'custom';
    const nameMap = new Map<string, ParsedSkill[]>();
    for (const s of list) {
      const k = s.name.trim().toLowerCase();
      if (!k) continue;
      const arr = nameMap.get(k) ?? [];
      arr.push(s);
      nameMap.set(k, arr);
    }
    for (const [, dupes] of nameMap.entries()) {
      if (dupes.length >= 2) {
        findings.push(
          buildFinding(
            {
              ruleId: 'skill-duplicate-name',
              severity: 'red',
              category: 'skill_health',
              client,
              title: `同端存在重复名称的 Skill：${dupes[0].name}`,
              sourcePath: dupes[0].skillMdPath,
              location: `name: ${dupes[0].name}`,
              lineNumber: 2,
              targetPath: dupes[1].skillMdPath,
              diskStatus: `${dupes[0].scopeLabel} 发现 ${dupes.length} 个同名定义`,
              detail: `以下目录声明了相同的 Skill 名称：${dupes.map((d) => d.skillDirName).join('、')}，会导致加载覆盖或行为不稳定。`,
              suggestion: '保留一份主版本，重命名或归档重复的 Skill 目录。',
            },
            homeDir,
          ),
        );
      }
    }

    // Trigger description keyword overlap (yellow)
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a.description || a.isSymlink) continue;
      const kwA = extractTriggerKeywords(a.description);
      if (kwA.size < 3) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (!b.description || b.isSymlink) continue;
        if (a.name.toLowerCase() === b.name.toLowerCase()) continue;
        const kwB = extractTriggerKeywords(b.description);
        if (kwB.size < 3) continue;
        const shared: string[] = [];
        for (const t of kwA) {
          if (kwB.has(t)) shared.push(t);
        }
        const unionSize = kwA.size + kwB.size - shared.length;
        const ratio = unionSize > 0 ? shared.length / unionSize : 0;
        if (shared.length >= 3 && ratio >= 0.35) {
          findings.push(
            buildFinding(
              {
                ruleId: 'skill-trigger-overlap',
                severity: 'yellow',
                category: 'skill_health',
                client,
                title: `Skill 触发词高重合：${a.name} ↔ ${b.name}`,
                sourcePath: a.skillMdPath,
                location: 'YAML description',
                targetPath: b.skillMdPath,
                diskStatus: `重合 ${shared.length} 个关键词（${Math.round(ratio * 100)}%）`,
                detail: `两个 Skill 的描述存在较多共同关键词（${shared.slice(0, 6).join('、')}），模型可能误触发另一个 Skill。`,
                suggestion: '在两个 description 中明确区分各自“仅当…时触发”与“不用于…”的边界。',
              },
              homeDir,
            ),
          );
        }
      }
    }
  }

  // Rule 3: Rules bloat & duplicate copying
  const globalUnion = new Set<string>();
  for (const gr of globalRulesRecords) {
    for (const l of gr.normLines) globalUnion.add(l);
    if (gr.bytes >= 20 * 1024 || gr.lines > 250) {
      findings.push(
        buildFinding(
          {
            ruleId: 'rules-global-bloat',
            severity: 'yellow',
            category: 'rules_bloat',
            client: gr.client,
            title: `全局规则体量偏大：${path.basename(gr.filePath)}`,
            sourcePath: gr.filePath,
            location: '全文体量',
            diskStatus: `实测 ${gr.lines} 行 / ${(gr.bytes / 1024).toFixed(1)} KB`,
            detail: '全局规则每次会话都会自动注入上下文，过长会稀释关键约束并浪费上下文窗口。',
            suggestion: '将仅特定场景用到的细则下沉到独立 Skill 或工作区 RULES，保持全局规则精炼。',
          },
          homeDir,
        ),
      );
    }
  }

  for (const wr of workspaceRuleFiles) {
    if (wr.lines > workspaceRuleMaxLines || wr.bytes >= 20 * 1024) {
      findings.push(
        buildFinding(
          {
            ruleId: 'rules-workspace-bloat',
            severity: 'yellow',
            category: 'rules_bloat',
            client: 'custom',
            title: `工作区规则超过建议行数：${path.basename(path.dirname(wr.filePath))}/${path.basename(wr.filePath)}`,
            sourcePath: wr.filePath,
            location: '全文体量',
            diskStatus: `实测 ${wr.lines} 行（上限 ${workspaceRuleMaxLines} 行）/ ${(wr.bytes / 1024).toFixed(1)} KB`,
            detail: `当前工作区规则文件已达 ${wr.lines} 行，超过推荐阈值 ${workspaceRuleMaxLines} 行，建议保持精简。`,
            suggestion: '把历史细节移到「规则/」子文档按需读取，主 AGENTS.md 仅保留高频硬约束与路标。',
          },
          homeDir,
        ),
      );
    }

    if (globalUnion.size > 0 && wr.normLines.size >= 5) {
      let dupCount = 0;
      for (const l of wr.normLines) {
        if (globalUnion.has(l)) dupCount += 1;
      }
      const ratio = dupCount / wr.normLines.size;
      if (dupCount >= 5 && ratio >= 0.3) {
        findings.push(
          buildFinding(
            {
              ruleId: 'rules-duplicate-global',
              severity: 'yellow',
              category: 'rules_bloat',
              client: 'custom',
              title: `工作区规则大量重复抄写全局规则：${path.basename(path.dirname(wr.filePath))}`,
              sourcePath: wr.filePath,
              location: '规则正文重合度',
              diskStatus: `${dupCount}/${wr.normLines.size} 条与全局规则重复（${Math.round(ratio * 100)}%）`,
              detail: '工作区 AGENTS.md 重复抄写了全局已自动注入的准则，后续修改容易产生双份不一致。',
              suggestion: '删除与全局 AGENTS.md 重复的段落，仅保留本项目独有的路径、命令与禁区。',
            },
            homeDir,
          ),
        );
      }
    }
  }

  // Rule 4: Knowledge Base size limits & bidirectional INDEX.md reconciliation
  engineStates.skills = {
    status: 'done',
    targetCount: skillRepos.length,
    findingCount: findings.length - findingsBeforeSkills,
  };
  engineStates.kb = { status: 'running', targetCount: kbDirs.length, findingCount: 0 };
  emitAuditProgress(
    80,
    'kb',
    '正在核查知识库引擎（INDEX.md 死链、漏登与超长单篇）',
    kbDirs[0]?.dirPath,
  );
  await sleepStep();
  const findingsBeforeKb = findings.length;
  for (const kb of kbDirs) {
    const indexPath = path.join(kb.dirPath, 'INDEX.md');
    const indexRead = readUtf8Safe(indexPath);
    if (!indexRead.ok) continue;

    // 4a) Check INDEX.md table row summaries (> 2 lines)
    const indexLines = indexRead.content.split(/\r?\n/);
    const referencedFiles = new Set<string>();
    for (let i = 0; i < indexLines.length; i++) {
      const line = indexLines[i];
      if (line.trim().startsWith('|') && line.includes('|')) {
        const brCount = (line.match(/<br\s*\/?>/gi) ?? []).length;
        if (brCount >= 2 || line.length > 260) {
          findings.push(
            buildFinding(
              {
                ruleId: 'kb-index-row-long',
                severity: 'yellow',
                category: 'kb_index',
                client: 'custom',
                title: `INDEX.md 表格单行摘要过长（第 ${i + 1} 行）`,
                sourcePath: indexPath,
                location: `INDEX.md 表格行`,
                lineNumber: i + 1,
                diskStatus: brCount >= 2 ? `含 ${brCount} 个换行符` : `单行长度 ${line.length} 字符`,
                detail: '索引摘要超过 2 行会降低检索密度，应仅保留一句话定位标签。',
                suggestion: '将该条摘要压缩为 1~2 行，把具体细节移回对应笔记正文。',
              },
              homeDir,
            ),
          );
        }
      }

      // Extract local .md links in INDEX.md
      const mdLinkRe = /\[[^\]]*\]\(([^)#?\s]+)(?:[?#][^)\s]*)?\)/g;
      let lm: RegExpExecArray | null;
      while ((lm = mdLinkRe.exec(line)) !== null) {
        const raw = lm[1].trim();
        if (isPlaceholderOrUrl(raw)) continue;
        const resolved = cleanTargetCandidate(raw, kb.dirPath, homeDir);
        if (!resolved || !resolved.toLowerCase().endsWith('.md')) continue;
        referencedFiles.add(resolved.toLowerCase());
        const disk = checkDiskPath(resolved);
        if (!disk.exists) {
          findings.push(
            buildFinding(
              {
                ruleId: 'kb-index-dead-link',
                severity: 'red',
                category: 'kb_index',
                client: 'custom',
                title: `知识库 INDEX.md 存在死链：${path.basename(resolved)}`,
                sourcePath: indexPath,
                location: `索引链接 "${raw}"`,
                lineNumber: i + 1,
                targetPath: resolved,
                diskStatus: disk.status,
                detail: `INDEX.md 第 ${i + 1} 行登记了「${raw}」，但磁盘上已找不到该笔记文件。`,
                suggestion: '确认笔记是否已改名/删除，并同步更新或清理 INDEX.md 对应条目。',
              },
              homeDir,
            ),
          );
        }
      }
    }

    // 4b) Walk actual .md notes in KB for size check, missing from INDEX.md, and stale date
    const walkKb = (dir: string, depth: number) => {
      if (depth > 4) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory() && !e.isSymbolicLink()) {
          walkKb(full, depth + 1);
        } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
          if (path.resolve(full).toLowerCase() === path.resolve(indexPath).toLowerCase()) continue;
          const read = readUtf8Safe(full);
          if (!read.ok) continue;
          const lineCount = read.content.split(/\r?\n/).length;

          // Missing from INDEX.md
          if (!referencedFiles.has(path.resolve(full).toLowerCase())) {
            findings.push(
              buildFinding(
                {
                  ruleId: 'kb-index-missing-entry',
                  severity: 'yellow',
                  category: 'kb_index',
                  client: 'custom',
                  title: `知识库笔记漏登 INDEX.md：${path.relative(kb.dirPath, full)}`,
                  sourcePath: full,
                  location: '磁盘真实文件（未在 INDEX.md 登记）',
                  targetPath: indexPath,
                  diskStatus: `文件存在（${lineCount} 行），索引未收录`,
                  detail: `磁盘上存在「${path.relative(kb.dirPath, full)}」，但在根 INDEX.md 中未找到指向它的链接。`,
                  suggestion: '在 INDEX.md 对应分类补登一句话摘要与链接，或确认是否为临时草稿。',
                },
                homeDir,
              ),
            );
          }

          // Size limits (> 200 red, > 150 yellow)
          if (lineCount > 200) {
            findings.push(
              buildFinding(
                {
                  ruleId: 'kb-note-too-long',
                  severity: 'red',
                  category: 'kb_index',
                  client: 'custom',
                  title: `知识库单篇笔记超 200 行红线：${e.name}`,
                  sourcePath: full,
                  location: '全文行数',
                  diskStatus: `实测 ${lineCount} 行（红线 > 200 行）`,
                  detail: `原子化笔记「${e.name}」已达 ${lineCount} 行，单篇过长会增加检索噪声和上下文负担。`,
                  suggestion: '按独立主题拆分为 2 篇 ≤150 行的原子笔记，并同步更新 INDEX.md。',
                },
                homeDir,
              ),
            );
          } else if (lineCount > 150) {
            findings.push(
              buildFinding(
                {
                  ruleId: 'kb-note-long-warn',
                  severity: 'yellow',
                  category: 'kb_index',
                  client: 'custom',
                  title: `知识库笔记接近体量上限：${e.name}`,
                  sourcePath: full,
                  location: '全文行数',
                  diskStatus: `实测 ${lineCount} 行（黄线 > 150 行）`,
                  detail: `笔记「${e.name}」已超过 150 行预警线，建议提前拆分。`,
                  suggestion: '精简冗余描述或拆出子主题，保持单篇短小精悍。',
                },
                homeDir,
              ),
            );
          }

          // Also check internal links & paths inside KB note body
          checkMarkdownLinks('custom', full, read.content);

          // Stale check (Rule 5)
          const annotatedMs = parseAnnotatedDateMs(read.content);
          const refMs = annotatedMs ?? read.stat.mtimeMs;
          const ageDays = Math.floor((nowMs - refMs) / (24 * 60 * 60 * 1000));
          if (ageDays > staleDays) {
            findings.push(
              buildFinding(
                {
                  ruleId: 'doc-stale',
                  severity: 'yellow',
                  category: 'sync_drift',
                  client: 'custom',
                  title: `知识库笔记超期未复核（${ageDays} 天）：${e.name}`,
                  sourcePath: full,
                  location: annotatedMs ? '文档标注更新日期' : '文件修改时间 (mtime)',
                  diskStatus: `距今 ${ageDays} 天（阈值 ${staleDays} 天）`,
                  detail: `该笔记超过 ${staleDays} 天未更新，内部命令、路径或约定可能已过期。`,
                  suggestion: '快速抽查是否仍然适用；若仍有效可刷新更新日期，已过期则归档或修订。',
                },
                homeDir,
              ),
            );
          }
        }
      }
    };
    walkKb(kb.dirPath, 0);
  }

  // Rule 5a: Cross-client sync drift (ONLY when >= 2 clients have global AGENTS.md or shared Skill)
  engineStates.kb = {
    status: 'done',
    targetCount: kbDirs.length,
    findingCount: findings.length - findingsBeforeKb,
  };
  if (globalRulesRecords.length >= 2) {
    const sorted = [...globalRulesRecords].sort((a, b) => b.mtimeMs - a.mtimeMs);
    const newest = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const older = sorted[i];
      const diffDays = Math.round((newest.mtimeMs - older.mtimeMs) / (24 * 60 * 60 * 1000));
      const hNew = new Set(newest.headings);
      const hOld = new Set(older.headings);
      let overlap = 0;
      for (const h of hNew) {
        if (hOld.has(h)) overlap += 1;
      }
      const union = hNew.size + hOld.size - overlap;
      const headingRatio = union > 0 ? overlap / union : 1;

      if (diffDays > driftDays || (union >= 2 && headingRatio < 0.6)) {
        findings.push(
          buildFinding(
            {
              ruleId: 'cross-client-rules-drift',
              severity: 'yellow',
              category: 'sync_drift',
              client: older.client,
              title: `跨端全局规则疑似同步漂移：${CLIENT_LABELS[newest.client]} ↔ ${CLIENT_LABELS[older.client]}`,
              sourcePath: older.filePath,
              location: 'mtime 与标题结构对比',
              targetPath: newest.filePath,
              diskStatus: `修改时间相差 ${diffDays} 天（阈值 ${driftDays} 天），标题一致率 ${Math.round(headingRatio * 100)}%`,
              detail: `${CLIENT_LABELS[newest.client]} 的全局 AGENTS.md 更新于较近时间，而 ${CLIENT_LABELS[older.client]} 版本滞后或章节结构明显不同。`,
              suggestion: '对照较新版本核对通用准则是否需要适配同步（保留各端工具名差异，不跨端软链）。',
            },
            homeDir,
          ),
        );
      }
    }
  }

  // Cross-client / cross-repo shared Skill drift (non-symlink same name across >= 2 scopes)
  const skillsByNameGlobal = new Map<string, ParsedSkill[]>();
  for (const s of allSkills) {
    if (s.isSymlink) continue;
    const k = s.name.trim().toLowerCase();
    if (!k) continue;
    const arr = skillsByNameGlobal.get(k) ?? [];
    arr.push(s);
    skillsByNameGlobal.set(k, arr);
  }
  for (const [, list] of skillsByNameGlobal.entries()) {
    const distinctScopes = new Set(list.map((x) => x.scopeKey));
    if (distinctScopes.size < 2) continue;
    const sorted = [...list].sort((a, b) => b.mtimeMs - a.mtimeMs);
    const newest = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const older = sorted[i];
      if (older.scopeKey === newest.scopeKey) continue;
      const diffDays = Math.round((newest.mtimeMs - older.mtimeMs) / (24 * 60 * 60 * 1000));
      if (diffDays > driftDays) {
        findings.push(
          buildFinding(
            {
              ruleId: 'cross-client-skill-drift',
              severity: 'yellow',
              category: 'sync_drift',
              client: older.client,
              title: `跨端共用 Skill 时间漂移：${older.name}（${newest.scopeLabel} ↔ ${older.scopeLabel}）`,
              sourcePath: older.skillMdPath,
              location: 'mtime 跨端对比',
              targetPath: newest.skillMdPath,
              diskStatus: `修改时间相差 ${diffDays} 天（阈值 ${driftDays} 天）`,
              detail: `同名共用 Skill「${older.name}」在两个目录均以独立副本存在，但更新时间相差 ${diffDays} 天。`,
              suggestion: '比对两端 SKILL.md 差异，将通用逻辑更新适配同步到滞后端。',
            },
            homeDir,
          ),
        );
      }
    }
  }

  // Sort findings: red first, then category
  findings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'red' ? -1 : 1;
    return a.category.localeCompare(b.category);
  });

  const redCount = findings.filter((f) => f.severity === 'red').length;
  const yellowCount = findings.filter((f) => f.severity === 'yellow').length;
  const hitSources = checkedSources.filter((s) => s.status === 'hit');
  const totalSourcesHit = hitSources.length;
  const totalSourcesSkipped = checkedSources.filter((s) => s.status === 'skipped_not_installed').length;
  const findingSourceLower = findings.map((f) => path.resolve(f.sourcePath).toLowerCase());
  const healthyCount = hitSources.filter((s) => {
    const sp = path.resolve(s.path).toLowerCase();
    return !findingSourceLower.some((fp) => fp === sp || fp.startsWith(sp + path.sep));
  }).length;

  const engineDefs: Array<{
    key: 'rules' | 'skills' | 'kb' | 'tools';
    title: string;
    roles: AssetRole[];
  }> = [
    { key: 'rules', title: '规则引擎', roles: ['global_rules', 'workspace_rules'] },
    { key: 'skills', title: 'Skills 引擎', roles: ['skills_repo'] },
    { key: 'kb', title: '知识库引擎', roles: ['knowledge_base'] },
    { key: 'tools', title: 'MCP / 插件 / Hooks', roles: ['mcp_config', 'plugin_config', 'hooks_config'] },
  ];
  const auditTrace: AssetEngineTrace[] = engineDefs.map((def) => {
    const matchedSources = hitSources.filter((s) => def.roles.includes(s.role));
    const matchedFindings = findings.filter((f) => {
      const fp = path.resolve(f.sourcePath).toLowerCase();
      return matchedSources.some((s) => {
        const sp = path.resolve(s.path).toLowerCase();
        return fp === sp || fp.startsWith(sp + path.sep);
      });
    });
    return {
      engineKey: def.key,
      engineTitle: def.title,
      targetCount: matchedSources.length,
      findingCount: matchedFindings.length,
      samplePaths: matchedSources.slice(0, 8).map((s) => s.path),
    };
  });

  for (const t of auditTrace) {
    engineStates[t.engineKey] = {
      status: 'done',
      targetCount: t.targetCount,
      findingCount: t.findingCount,
    };
  }
  emitAuditProgress(100, 'done', `核查完成：共 ${totalSourcesHit} 个来源`);

  return {
    auditedAt: startedAt,
    durationMs: Date.now() - startedAt,
    options: { driftDays, staleDays, workspaceRuleMaxLines },
    checkedSources,
    findings,
    auditTrace,
    summary: {
      totalSourcesHit,
      totalSourcesSkipped,
      redCount,
      yellowCount,
      healthyCount,
    },
  };
}

function buildSemanticDigest(
  report: AssetHealthReport,
  homeDir: string,
): { fileCount: number; digest: string } {
  const MAX_FILES = 18;
  const MAX_CHARS_PER_FILE = 1400;
  const MAX_TOTAL_CHARS = 18000;

  const textSources = report.checkedSources.filter(
    (s) =>
      s.status === 'hit' &&
      (s.role === 'global_rules' ||
        s.role === 'workspace_rules' ||
        s.role === 'skills_repo' ||
        s.role === 'knowledge_base'),
  );

  const chunks: string[] = [];
  let totalChars = 0;
  let fileCount = 0;
  const seenFiles = new Set<string>();

  const pushFile = (label: string, filePath: string) => {
    if (fileCount >= MAX_FILES || totalChars >= MAX_TOTAL_CHARS) return;
    const key = path.resolve(filePath).toLowerCase();
    if (seenFiles.has(key)) return;
    const read = readUtf8Safe(filePath);
    if (!read.ok) return;
    seenFiles.add(key);

    const scrubbed = scrubForExternalAi(read.content, homeDir).trim();
    if (!scrubbed) return;
    const snippet =
      scrubbed.length > MAX_CHARS_PER_FILE
        ? `${scrubbed.slice(0, MAX_CHARS_PER_FILE)}\n...（已截断）`
        : scrubbed;
    const block = `### [${label}] ${scrubForExternalAi(filePath, homeDir)}\n${snippet}`;
    if (totalChars + block.length > MAX_TOTAL_CHARS && fileCount > 0) return;
    chunks.push(block);
    totalChars += block.length;
    fileCount += 1;
  };

  for (const s of textSources) {
    if (s.role === 'global_rules' || s.role === 'workspace_rules') {
      pushFile(s.roleLabel, s.path);
    } else if (s.role === 'knowledge_base') {
      const idx = path.join(s.path, 'INDEX.md');
      if (fs.existsSync(idx)) pushFile('知识库索引', idx);
    } else if (s.role === 'skills_repo') {
      try {
        const subs = fs.readdirSync(s.path, { withFileTypes: true });
        for (const sub of subs) {
          if (!sub.isDirectory()) continue;
          const sm = path.join(s.path, sub.name, 'SKILL.md');
          if (fs.existsSync(sm)) pushFile(`Skill:${sub.name}`, sm);
        }
      } catch {
        // ignore
      }
    }
  }

  return { fileCount, digest: chunks.join('\n\n') };
}

export async function buildAssetSemanticPrompt(
  options?: AssetHealthAuditTestOptions,
): Promise<{ ok: boolean; prompt?: string; fileCount?: number; error?: string }> {
  const homeDir = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const report = await runAssetHealthAudit(options);
  const { fileCount, digest } = buildSemanticDigest(report, homeDir);
  if (fileCount === 0 || !digest) {
    return { ok: false, error: '未发现可供通读检查的规则、Skill 或知识库文档。' };
  }

  const prompt = [
    '下面是我本机 AI 助手资产（全局规则、工作区规则、交接单、Skills、知识库索引）的脱敏摘要（已隐去用户名、盘符和任何密钥）。',
    '请你作为严谨的架构审校者，帮我通读并找出以下 4 类语义问题（没有就直说没有，不要硬凑）：',
    '1. **逻辑冲突**：两份文档说法打架（例如一边说先确认再做，另一边说直接做）；',
    '2. **换说法重复**：不同文件用不同措辞重复写了同一条规则；',
    '3. **内容过时**：与最新规则/命令矛盾的旧写法或废弃流程；',
    '4. **明显错误**：逻辑漏洞、前后自相矛盾。',
    '',
    '请按条目给出：问题类型、涉及哪两份文件、简短原文依据、为什么有问题、以及最小改动建议。',
    '',
    '---',
    digest,
  ].join('\n');

  return { ok: true, prompt, fileCount };
}

function isOpenCodeGoUrl(urlStr: string): boolean {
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

function normalizeChatEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

const SEMANTIC_KIND_LABELS: Record<AssetSemanticFinding['kind'], string> = {
  conflict: '说法冲突',
  duplicate: '重复表述',
  outdated: '内容过时',
  error: '疑似有错',
};

export async function runAssetSemanticAudit(
  options?: AssetHealthAuditTestOptions,
): Promise<AssetSemanticAuditResult> {
  const homeDir = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const cfg = await loadConfig();
  let ai = cfg.ai;
  let source: 'ai' | 'ollama' = 'ai';

  const hasValidCustomAi = Boolean(
    ai?.enabled &&
      ai.baseUrl?.trim() &&
      ai.model?.trim() &&
      (ai.apiKey?.trim() ||
        ai.provider === 'ollama' ||
        /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(ai.baseUrl)),
  );

  if (!hasValidCustomAi) {
    const localOllama = await detectLocalOllama();
    if (localOllama.available && localOllama.recommendedModel) {
      source = 'ollama';
      ai = {
        enabled: true,
        provider: 'ollama',
        baseUrl: localOllama.baseUrl,
        apiKey: '',
        model: localOllama.recommendedModel,
      };
    } else {
      return {
        ok: false,
        needsConfig: true,
        findings: [],
        error: '尚未配置 AI 接口且未检测到本机 Ollama；你可以点「去 DeepSeek 免费问」粘贴脱敏检查包。',
      };
    }
  }

  const report = await runAssetHealthAudit(options);
  const { fileCount, digest } = buildSemanticDigest(report, homeDir);
  if (fileCount === 0 || !digest) {
    return { ok: false, findings: [], error: '未发现可供通读检查的规则或文档。' };
  }

  // Deterministic grouping of local hard findings so AI always investigates real issues
  const buildHardFindingClusters = () => {
    const groups = new Map<
      string,
      {
        priority: 'fix' | 'drift' | 'ignore';
        priorityLabel: string;
        targetAgent: string;
        title: string;
        items: AssetHealthFinding[];
      }
    >();
    const classify = (
      f: AssetHealthFinding,
    ): { priority: 'fix' | 'drift' | 'ignore'; label: string; agent: string } => {
      const sp = f.sourcePath.toLowerCase();
      if (
        sp.includes('备份') ||
        sp.includes('backup') ||
        sp.includes('模板') ||
        sp.includes('template') ||
        sp.includes('交接') ||
        sp.includes('handoff')
      ) {
        return { priority: 'ignore', label: '可忽略', agent: '无需修改' };
      }
      if (
        f.ruleId.includes('drift') ||
        f.ruleId.includes('dup') ||
        f.ruleId.includes('sync') ||
        f.ruleId.includes('symlink') ||
        f.ruleId.includes('overlap') ||
        f.category === 'skill_health'
      ) {
        return { priority: 'drift', label: '按需对齐', agent: '三端 Agent' };
      }
      const agent =
        f.client === 'gemini'
          ? 'Antigravity'
          : f.client === 'dsh'
            ? 'DSH'
            : f.client === 'codex'
              ? 'Codex'
              : 'Antigravity';
      return { priority: 'fix', label: '优先处理', agent };
    };

    for (const f of report.findings) {
      const c = classify(f);
      const key = `${c.priority}|${c.agent}|${f.category}`;
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          priority: c.priority,
          priorityLabel: c.label,
          targetAgent: c.agent,
          title:
            c.priority === 'ignore'
              ? '历史交接单、备份或模板中的占位/旧路径引用'
              : c.priority === 'drift'
                ? `${f.categoryLabel}存在跨端同步差异或重名`
                : `${f.categoryLabel}（实测路径失效或索引漏登）`,
          items: [],
        };
        groups.set(key, entry);
      }
      entry.items.push(f);
    }
    return [...groups.values()];
  };

  const hardClusters = buildHardFindingClusters();
  const buildFallbackRootCauseGroups = () =>
    hardClusters.map((cl, idx) => {
      const samples = cl.items
        .slice(0, 8)
        .map((it) => `- ${scrubForExternalAi(it.sourcePath, homeDir)}：${it.title}`)
        .join('\n');
      const more = cl.items.length > 8 ? `\n- …以及另外 ${cl.items.length - 8} 处同类项` : '';
      const actionPrompt =
        cl.priority === 'ignore'
          ? `以下是本地核查识别出的 ${cl.items.length} 处历史/备份/模板路径提醒（通常无需修改，仅供复核）：\n${samples}${more}\n\n请只读确认其中是否包含仍在使用的正式文档；若均为历史归档或模板示例则无需改动。`
          : `请帮我只读核查以下 ${cl.items.length} 处 AI 资产告警，先确认磁盘真实情况再判断是否需要修正（不要盲改，改前先列清单等我确认）：\n${samples}${more}\n\n处理要求：\n1. 对死链/失效路径，先确认是已改名/移动还是已废弃；\n2. 对跨端差异或重名项，保留各端专属工具名约定后提出最小对齐方案。`;
      return {
        id: makeFindingId('rcg', `${idx}|${cl.priority}|${cl.title}`),
        priority: cl.priority,
        priorityLabel: cl.priorityLabel,
        targetAgent: cl.targetAgent,
        count: cl.items.length,
        title: cl.title,
        rootCause:
          cl.priority === 'ignore'
            ? '这些告警集中在历史交接单、备份目录或模板文件中，引用的是示例占位路径或已结案的旧产物路径，一般并非真实运行故障。'
            : cl.priority === 'drift'
              ? '多端规则或 Skills 目录在迭代后存在时间差、重名副本或触发词重叠，建议由对应 Agent 对比后做最小同步。'
              : '文档、索引或配置中引用的本地路径在磁盘上未找到（或存在漏登），建议交给对应 Agent 核实是否已移动或需要补录。',
        actionPrompt,
      };
    });

  const hardFindingsSummaryText =
    report.findings.length > 0
      ? `\n\n## 本地 4 套引擎实测发现（共 ${report.findings.length} 处，已按根因初聚）\n` +
        hardClusters
          .map(
            (cl) =>
              `### [${cl.priority}|${cl.targetAgent}] ${cl.title}（${cl.items.length} 处）\n` +
              cl.items
                .slice(0, 6)
                .map((it) => `- ${scrubForExternalAi(it.sourcePath, homeDir)} | ${it.title} | ${it.diskStatus}`)
                .join('\n'),
          )
          .join('\n\n')
      : '';

  const systemPrompt =
    '你是资深 AI 资产架构审校助手。用户会同时提供【脱敏文档摘要】与【本地 4 套引擎实测发现清单】。请务必彻查所有发现的根因，绝不要说“未发现问题但请用户自行展开处理”。只输出严格 JSON，不要包含 Markdown 代码块。格式：{"summary":"一句话总结","findings":[{"kind":"conflict|duplicate|outdated|error","title":"≤24字大白话标题","sources":["文件1","文件2"],"quotes":[{"source":"文件1","text":"简短原话"}],"reason":"为什么有问题","suggestion":"最小改动建议"}],"rootCauseGroups":[{"priority":"fix|drift|ignore","targetAgent":"Antigravity|DSH|Codex|三端 Agent|无需修改","count":数字,"title":"根因一句话标题","rootCause":"大白话解释为什么会出现这些问题","actionPrompt":"直接给用户复制发给对应 Agent 的核查与修正指令（要求先只读核实再确认是否修改）"}]}';

  const urlCheck = validateAiBaseUrl(ai!.baseUrl);
  if (!urlCheck.ok) {
    return { ok: false, findings: [], error: urlCheck.error };
  }

  const endpoint = normalizeChatEndpoint(ai!.baseUrl);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (ai!.apiKey?.trim()) {
    headers.Authorization = `Bearer ${ai!.apiKey.trim()}`;
  }
  if (isOpenCodeGoUrl(endpoint)) {
    const seed = crypto
      .createHash('sha256')
      .update(`${endpoint}|${ai!.model.trim()}|agent-manager-semantic`)
      .digest('hex')
      .slice(0, 16);
    headers['x-opencode-session'] = `ses_am_${seed}`;
    headers['x-opencode-client'] = 'agent-manager';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({
        model: ai!.model.trim(),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `${digest}${hardFindingsSummaryText}` },
        ],
        temperature: 0.15,
        max_tokens: 1800,
      }),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const safeErr = scrubSecrets(errBody).slice(0, 140);
      return {
        ok: false,
        findings: [],
        error: `AI 请求失败（HTTP ${res.status}）：${safeErr || res.statusText}`,
      };
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    const fallbackGroups = buildFallbackRootCauseGroups();
    const makeTriageSummary = (groups: typeof fallbackGroups) => ({
      totalHardFindings: report.findings.length,
      realFix: groups.filter((g) => g.priority === 'fix').reduce((s, g) => s + g.count, 0),
      drift: groups.filter((g) => g.priority === 'drift').reduce((s, g) => s + g.count, 0),
      ignorable: groups.filter((g) => g.priority === 'ignore').reduce((s, g) => s + g.count, 0),
    });

    if (!jsonMatch) {
      return {
        ok: true,
        source,
        modelLabel: ai!.model.trim(),
        checkedFileCount: fileCount,
        findings: [],
        rootCauseGroups: fallbackGroups,
        rootCauseSource: 'local_fallback',
        triageSummary: makeTriageSummary(fallbackGroups),
        rawSummary: scrubSecrets(cleaned).slice(0, 400),
      };
    }
    let parsed: {
      summary?: string;
      findings?: Array<{
        kind?: string;
        title?: string;
        sources?: string[];
        quotes?: Array<{ source?: string; text?: string }>;
        reason?: string;
        suggestion?: string;
      }>;
      rootCauseGroups?: Array<{
        priority?: string;
        targetAgent?: string;
        count?: number;
        title?: string;
        rootCause?: string;
        actionPrompt?: string;
      }>;
    };
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      return {
        ok: true,
        source,
        modelLabel: ai!.model.trim(),
        checkedFileCount: fileCount,
        findings: [],
        rootCauseGroups: fallbackGroups,
        rootCauseSource: 'local_fallback',
        triageSummary: makeTriageSummary(fallbackGroups),
        rawSummary: scrubSecrets(cleaned).slice(0, 400),
      };
    }

    const findings: AssetSemanticFinding[] = (parsed.findings ?? [])
      .filter((f) => f && f.title)
      .slice(0, 20)
      .map((f, idx) => {
        const kind: AssetSemanticFinding['kind'] =
          f.kind === 'conflict' || f.kind === 'duplicate' || f.kind === 'outdated' || f.kind === 'error'
            ? f.kind
            : 'conflict';
        const title = scrubSecrets(String(f.title)).slice(0, 80);
        const sources = Array.isArray(f.sources) ? f.sources.map((x) => scrubSecrets(String(x))) : [];
        const quotes = Array.isArray(f.quotes)
          ? f.quotes
              .filter((q) => q && q.text)
              .slice(0, 3)
              .map((q) => ({ source: scrubSecrets(String(q.source ?? '')), text: scrubSecrets(String(q.text)) }))
          : undefined;
        const reason = scrubSecrets(String(f.reason ?? ''));
        const suggestion = scrubSecrets(String(f.suggestion ?? ''));
        const fixPrompt = [
          `请帮我核对并修复以下 AI 通读检查发现的问题（先确认再改）：`,
          `- 类型：${SEMANTIC_KIND_LABELS[kind]}`,
          `- 问题：${title}`,
          `- 涉及文件：${sources.join('、') || '未指定'}`,
          `- 说明：${reason}`,
          `- 建议：${suggestion}`,
        ].join('\n');
        return {
          id: makeFindingId('sem', `${idx}|${title}|${sources.join('|')}`),
          kind,
          kindLabel: SEMANTIC_KIND_LABELS[kind],
          title,
          sources,
          quotes,
          reason,
          suggestion,
          fixPrompt,
          deepseekPrompt: scrubForExternalAi(fixPrompt, homeDir),
        };
      });

    const parsedGroups = Array.isArray(parsed.rootCauseGroups)
      ? parsed.rootCauseGroups
          .filter((g) => g && g.title && g.rootCause)
          .slice(0, 12)
          .map((g, idx) => {
            const priority: 'fix' | 'drift' | 'ignore' =
              g.priority === 'fix' || g.priority === 'drift' || g.priority === 'ignore'
                ? g.priority
                : 'drift';
            const priorityLabel =
              priority === 'fix' ? '优先处理' : priority === 'drift' ? '按需对齐' : '可忽略';
            return {
              id: makeFindingId('ai-rcg', `${idx}|${priority}|${g.title}`),
              priority,
              priorityLabel,
              targetAgent: scrubSecrets(String(g.targetAgent || '三端 Agent')).slice(0, 24),
              count: Math.max(1, Number(g.count) || 1),
              title: scrubSecrets(String(g.title)).slice(0, 80),
              rootCause: scrubSecrets(String(g.rootCause)).slice(0, 320),
              actionPrompt: scrubSecrets(
                String(
                  g.actionPrompt ||
                    `请帮我只读核查「${g.title}」，确认真实原因后再判断是否需要修正。`,
                ),
              ).slice(0, 1200),
            };
          })
      : [];

    const rootCauseGroups = parsedGroups.length > 0 ? parsedGroups : fallbackGroups;
    const rootCauseSource: 'ai' | 'local_fallback' =
      parsedGroups.length > 0 ? 'ai' : 'local_fallback';

    return {
      ok: true,
      source,
      modelLabel: ai!.model.trim(),
      checkedFileCount: fileCount,
      findings,
      rootCauseGroups,
      rootCauseSource,
      triageSummary: makeTriageSummary(rootCauseGroups),
      rawSummary: parsed.summary ? scrubSecrets(String(parsed.summary)) : undefined,
    };
  } catch (err) {
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? 'AI 通读检查超时（45 秒），可改用「去 DeepSeek 免费问」粘贴脱敏包。'
        : scrubSecrets(err instanceof Error ? err.message : 'AI 通读检查失败');
    return { ok: false, findings: [], error: msg };
  } finally {
    clearTimeout(timer);
  }
}
