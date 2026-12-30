import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DeleteVerdict, PurposeRequest, PurposeSummary } from '../../src/shared/types';
import {
  detectImageFormatShort,
  formatBytesCompact,
  humanizeFileNameForCard,
  isInsideAllowedRoots,
  isSensitivePath,
  sanitizeCardTitle,
} from '../scanners/fsUtils';
import { loadConfigSync } from './configStore';

const MAX_CACHE_ENTRIES = 500;
const summaryCache = new Map<string, PurposeSummary>();

const CODE_LANG_MAP: Record<string, string> = {
  '.py': 'Python',
  '.ts': 'TypeScript',
  '.tsx': 'React / TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'React / JavaScript',
  '.mjs': 'JavaScript (ESM)',
  '.cjs': 'JavaScript (CommonJS)',
  '.ps1': 'PowerShell',
  '.bat': 'Windows 批处理',
  '.cmd': 'Windows 批处理',
  '.sh': 'Shell',
  '.go': 'Go',
  '.rs': 'Rust',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.c': 'C',
  '.h': 'C/C++ 头文件',
  '.cs': 'C#',
  '.java': 'Java',
  '.vue': 'Vue 组件',
  '.css': 'CSS 样式',
  '.scss': 'SCSS 样式',
};

export function getAllowedInspectRoots(): string[] {
  const home = os.homedir();
  const custom = loadConfigSync().customWorkspaces.map((c) => c.path);
  return [
    path.join(home, '.dsh'),
    path.join(home, '.gemini'),
    path.join(home, '.codex'),
    path.join(home, 'AppData', 'Local', 'antigravity-updater'),
    path.join(home, 'AppData', 'Roaming', 'Antigravity'),
    path.join(home, 'AppData', 'Roaming', '@deepseek-ai'),
    path.join(home, 'AppData', 'Roaming', 'gemini'),
    ...custom,
  ];
}

function setLru(key: string, value: PurposeSummary): void {
  if (summaryCache.has(key)) summaryCache.delete(key);
  summaryCache.set(key, value);
  if (summaryCache.size > MAX_CACHE_ENTRIES) {
    const first = summaryCache.keys().next().value;
    if (first) summaryCache.delete(first);
  }
}

async function readHeadUtf8(filePath: string, maxBytes: number): Promise<string> {
  try {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

function cleanSingleLine(input: string, maxLen = 36): string {
  const s = input
    .replace(/[#*`<>[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function isInTempFolder(filePath: string, allowedRoots: string[] = []): boolean {
  let checkPath = filePath;
  const lowerFull = filePath.toLowerCase();
  for (const root of allowedRoots) {
    const lowerRoot = path.resolve(root).toLowerCase();
    if (lowerFull.startsWith(lowerRoot + path.sep)) {
      checkPath = filePath.slice(lowerRoot.length);
      break;
    }
  }
  const lower = checkPath.toLowerCase();
  return (
    lower.includes(`${path.sep}中间产物${path.sep}`) ||
    lower.includes(`${path.sep}temp${path.sep}`) ||
    lower.includes(`${path.sep}tmp${path.sep}`) ||
    lower.includes(`${path.sep}cache${path.sep}`) ||
    lower.includes(`${path.sep}caches${path.sep}`) ||
    lower.includes(`${path.sep}.tmp${path.sep}`) ||
    lower.includes(`${path.sep}__pycache__${path.sep}`)
  );
}

function isInBackupFolder(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.includes(`${path.sep}备份${path.sep}`) || lower.includes(`${path.sep}backup${path.sep}`);
}

function isInDeliverableFolder(filePath: string): boolean {
  return filePath.includes(`${path.sep}交付物${path.sep}`) || filePath.endsWith(`${path.sep}交付物`);
}

function extractMarkdownTitle(text: string): string {
  const m = text.match(/^#{1,3}\s+(.+)$/m);
  if (!m?.[1]) return '';
  return cleanSingleLine(m[1], 34);
}

function extractHtmlTitle(text: string): string {
  const m = text.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (!m?.[1]) return '';
  return cleanSingleLine(m[1], 34);
}

function extractCodeComment(text: string, ext: string): string {
  if (ext === '.py') {
    const doc = text.match(/^\s*(?:"""|''')\s*([^\r\n"']+)/);
    if (doc?.[1]) return cleanSingleLine(doc[1], 36);
    const hash = text.match(/^\s*#\s*(?!coding|!|-\*-)([^\r\n]+)/m);
    if (hash?.[1]) return cleanSingleLine(hash[1], 36);
    return '';
  }
  const block = text.match(/^\s*\/\*\*?\s*\*?\s*([^\r\n*]+)/);
  if (block?.[1]) return cleanSingleLine(block[1], 36);
  const line = text.match(/^\s*(?:\/\/|#)\s*([^\r\n]+)/m);
  if (line?.[1]) return cleanSingleLine(line[1], 36);
  return '';
}

function formatDateShort(ms: number): string {
  if (!ms) return '未知日期';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function verdictFromRisk(risk: PurposeRequest['riskLevel']): DeleteVerdict {
  if (risk === 'low') return 'safe';
  if (risk === 'forbidden') return 'keep';
  return 'caution';
}

function isHardCredentialSecret(req: PurposeRequest): boolean {
  if (isSensitivePath(req.path)) return true;
  const badge = req.cardBadge ?? '';
  return badge.includes('密钥') || badge.includes('凭据');
}

function isProtectedSecretOrCore(req: PurposeRequest): boolean {
  if (isHardCredentialSecret(req)) return true;
  if (req.riskLevel === 'forbidden') {
    const badge = req.cardBadge ?? '';
    if (badge.includes('核心锁')) {
      return true;
    }
  }
  return false;
}

async function analyzeBrainSessionDir(
  dirPath: string,
  req: PurposeRequest,
): Promise<PurposeSummary> {
  const signals = ['会话产物目录'];
  let title = '';
  let doneCount = 0;
  let todoCount = 0;
  let docCount = 0;
  let imgCount = 0;
  let otherCount = 0;

  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile()) continue;
      const lower = e.name.toLowerCase();
      if (lower.endsWith('.md')) docCount += 1;
      else if (/\.(png|jpg|jpeg|webp|gif)$/i.test(lower)) imgCount += 1;
      else otherCount += 1;
    }

    for (const candidate of ['task.md', 'walkthrough.md', 'implementation_plan.md']) {
      if (entries.some((e) => e.isFile() && e.name.toLowerCase() === candidate)) {
        const text = await readHeadUtf8(path.join(dirPath, candidate), 4096);
        if (!title) title = extractMarkdownTitle(text);
        if (candidate === 'task.md') {
          doneCount = (text.match(/^\s*-\s*\[[xX]\]/gm) ?? []).length;
          todoCount = (text.match(/^\s*-\s*\[ \]/gm) ?? []).length;
        }
      }
    }
  } catch {
    // ignore read failures
  }

  const totalTasks = doneCount + todoCount;
  const parts: string[] = [];
  if (docCount > 0) parts.push(`${docCount} 份文档`);
  if (imgCount > 0) parts.push(`${imgCount} 张图片`);
  if (otherCount > 0) parts.push(`${otherCount} 个其他文件`);

  let progressText = '';
  if (totalTasks > 0) {
    const finished = todoCount === 0;
    progressText = `；任务清单已完成 ${doneCount}/${totalTasks} 项（${finished ? '已基本完结' : '可能仍在进行中'}）`;
    signals.push(finished ? '清单已完成' : '有未完成项');
  }

  return {
    source: 'local',
    headline: title
      ? `Antigravity 对话产物：围绕「${title}」的工作记录`
      : `Antigravity 对话产物目录（${formatDateShort(req.mtimeMs)}）`,
    detail: `内含 ${parts.join('、') || '过程记录'}${progressText}。体积 ${formatBytesCompact(req.sizeBytes)}。`,
    deleteAdvice:
      todoCount === 0 && totalTasks > 0
        ? '该对话任务清单已全部勾完，如需释放空间，请先在 Antigravity 客户端内删除对应旧对话，再回来清理残留。'
        : '这是历史对话的文档与附图记录，请先确认是否还需回查，并优先在官方客户端内删除旧对话。',
    verdict: 'caution',
    confidence: title ? 'high' : 'medium',
    signals,
    generatedAt: Date.now(),
  };
}

async function analyzeSessionFile(
  filePath: string,
  req: PurposeRequest,
): Promise<PurposeSummary> {
  const agentName = req.agent === 'dsh' ? 'DSH' : req.agent === 'codex' ? 'Codex' : 'Antigravity';
  const ext = path.extname(filePath).toLowerCase();
  const signals = [`${agentName} 会话`];
  let projectHint = '';

  if (req.agent === 'codex' && ext === '.jsonl') {
    const head = await readHeadUtf8(filePath, 8192);
    const cwdMatch = head.match(/"cwd"\s*:\s*"([^"]+)"/);
    if (cwdMatch?.[1]) {
      const normalized = cwdMatch[1].replace(/\\\\/g, '\\');
      projectHint = path.basename(normalized) || normalized;
      signals.push(`项目:${projectHint}`);
    }
  }

  return {
    source: 'local',
    headline: projectHint
      ? `${agentName} 历史对话记录（关联项目：${projectHint}）`
      : `${agentName} 历史对话记录（${formatDateShort(req.mtimeMs)}）`,
    detail: `记录了你与 ${agentName} 的对话上下文与执行轨迹，大小 ${formatBytesCompact(req.sizeBytes)}。`,
    deleteAdvice: `为避免破坏客户端索引，如需清理请优先在 ${agentName} 客户端内删除旧对话，不建议直接手删原始文件。`,
    verdict: 'caution',
    confidence: projectHint ? 'high' : 'medium',
    signals,
    generatedAt: Date.now(),
  };
}

export async function analyzePurposeLocal(
  req: PurposeRequest,
  options?: { allowedRoots?: string[] },
): Promise<PurposeSummary> {
  const cacheKey = `${req.path}|${req.sizeBytes}|${req.mtimeMs}`;
  const cached = summaryCache.get(cacheKey);
  if (cached) {
    setLru(cacheKey, cached);
    return cached;
  }

  const now = Date.now();
  if (isProtectedSecretOrCore(req)) {
    const res: PurposeSummary = {
      source: 'local',
      headline: '敏感凭据或核心系统文件（已锁定保护）',
      detail: req.whatIsIt || '包含登录态、密钥或程序运行必需的核心配置，软件已跳过内容读取。',
      deleteAdvice: '永久禁止删除，删除会导致登录失效、配置丢失或程序无法启动。',
      verdict: 'keep',
      confidence: 'high',
      signals: ['安全锁定', '未读内容'],
      generatedAt: now,
    };
    setLru(cacheKey, res);
    return res;
  }

  const allowedRoots = options?.allowedRoots ?? getAllowedInspectRoots();
  const canInspectFs = isInsideAllowedRoots(req.path, allowedRoots);
  let isDir = false;
  let isFile = false;
  let isSymlink = false;

  if (canInspectFs) {
    try {
      const lst = await fs.promises.lstat(req.path);
      if (lst.isSymbolicLink()) {
        isSymlink = true;
      } else {
        const real = await fs.promises.realpath(req.path);
        if (isInsideAllowedRoots(real, allowedRoots) && !isSensitivePath(real)) {
          isDir = lst.isDirectory();
          isFile = lst.isFile();
        }
      }
    } catch {
      // File may have been moved or unavailable
    }
  }

  if (isSymlink) {
    const res: PurposeSummary = {
      source: 'local',
      headline: '符号链接或快捷跳转项（未跟踪读取）',
      detail: '出于安全考虑，软件不会跟随符号链接读取目标文件内容。',
      deleteAdvice: '请先在资源管理器确认它指向的目标位置，再决定是否处理。',
      verdict: 'caution',
      confidence: 'medium',
      signals: ['符号链接'],
      generatedAt: now,
    };
    setLru(cacheKey, res);
    return res;
  }

  const fileName = path.basename(req.path);
  const lowerName = fileName.toLowerCase();
  const ext = path.extname(fileName).toLowerCase();
  const inTemp = isInTempFolder(req.path, allowedRoots);
  const inBackup = isInBackupFolder(req.path);
  const inDeliverable = isInDeliverableFolder(req.path);
  const signals: string[] = [];
  if (inTemp) signals.push('位于临时目录');
  if (inBackup) signals.push('位于备份目录');
  if (inDeliverable) signals.push('位于交付物目录');

  let result: PurposeSummary | null = null;

  // 1) Conversations
  if (req.kind === 'session') {
    if (isDir && req.agent === 'antigravity') {
      result = await analyzeBrainSessionDir(req.path, req);
    } else {
      result = await analyzeSessionFile(req.path, req);
    }
  }

  // 2) Installers
  if (!result && req.kind === 'installer') {
    result = {
      source: 'local',
      headline: '旧版软件自动升级残留的安装包',
      detail: `软件自动更新完成后留在升级缓存里的安装文件（${formatBytesCompact(req.sizeBytes)}），新版早已安装完毕。`,
      deleteAdvice: '可安心移入隔离区，不会影响当前软件运行或历史对话记录。',
      verdict: 'safe',
      confidence: 'high',
      signals: ['升级残留', ...signals],
      generatedAt: now,
    };
  }

  // 3) Temp / Office junk / Cache files
  if (
    !result &&
    ((lowerName.startsWith('~$') && /\.(doc|docx|xls|xlsx|ppt|pptx)$/.test(lowerName)) ||
      lowerName === 'thumbs.db' ||
      lowerName === '.ds_store' ||
      ext === '.tmp' ||
      ext === '.bak' ||
      ext === '.old')
  ) {
    result = {
      source: 'local',
      headline: '软件运行或编辑留下的临时/残留文件',
      detail: `属于 Office 锁定临时文件、系统缩略图缓存或旧备份后缀（${ext || fileName}），非正式资料。`,
      deleteAdvice: '可安心移入隔离区清理，几乎没有副作用。',
      verdict: 'safe',
      confidence: 'high',
      signals: ['临时残留', ...signals],
      generatedAt: now,
    };
  }

  // 4) Directory rules
  if (!result && isDir) {
    const daysIdle = req.mtimeMs
      ? Math.max(0, Math.floor((now - req.mtimeMs) / (24 * 60 * 60 * 1000)))
      : 0;
    if (
      ['node_modules', '.next', '.nuxt', 'dist', 'dist-electron', 'build', 'target', '__pycache__', '.pytest_cache', '.venv', 'venv'].includes(
        lowerName,
      )
    ) {
      const dormant = daysIdle >= 30;
      result = {
        source: 'local',
        headline: dormant
          ? `休眠项目的可重建构建/依赖目录（${daysIdle} 天未改）`
          : '项目开发用的可重建依赖或编译产物目录',
        detail: `属于「${fileName}」目录，可通过安装或构建命令重新生成，不包含你的手写源码。`,
        deleteAdvice: dormant
          ? '长期未动的休眠项目，可右键打开文件夹手动删除以释放大空间。'
          : '活跃项目建议保留；如果以后不再跑该项目，再清理即可。',
        verdict: dormant ? 'safe' : 'caution',
        confidence: 'high',
        signals: [dormant ? `休眠${daysIdle}天` : '可重建缓存'],
        generatedAt: now,
      };
    } else if (lowerName === '交付物' || inDeliverable) {
      result = {
        source: 'local',
        headline: '最终成品与正式交付文档目录',
        detail: req.whatIsIt || '存放项目的最终成品、设计稿或正式文档。',
        deleteAdvice: '属于重要成果资产，默认建议保留不动。',
        verdict: 'keep',
        confidence: 'high',
        signals: ['正式成品'],
        generatedAt: now,
      };
    } else if (lowerName === '规则') {
      result = {
        source: 'local',
        headline: '工作区协作规则与交接文档目录',
        detail: '存放 AGENTS.md、交接单等指导 Agent 工作的规范文件。',
        deleteAdvice: '建议保留，避免丢失项目背景与协作约定。',
        verdict: 'keep',
        confidence: 'high',
        signals: ['规则交接'],
        generatedAt: now,
      };
    }
  }

  // 5) Speech / Audio / NumPy numeric cache
  if (
    !result &&
    (['.npy', '.npz', '.pcm'].includes(ext) || /16k|audio_.*\.npy/i.test(lowerName))
  ) {
    result = {
      source: 'local',
      headline: '语音转文字或科学计算生成的数值音频缓存',
      detail: `通常是 Whisper/Python 等工具把音视频重采样（如 16kHz）后的临时数值数组文件，体积 ${formatBytesCompact(req.sizeBytes)}。`,
      deleteAdvice: inTemp
        ? '转写或计算完成后即可安心移入隔离区，随时可从原视频/音频重新生成。'
        : '确认对应转写或计算任务已经完成后，可考虑移入隔离区释放空间。',
      verdict: inTemp ? 'safe' : 'caution',
      confidence: 'high',
      signals: ['音频/数值缓存', ...signals],
      generatedAt: now,
    };
  }

  // 6) PDF / Image Base64 / DataURL intermediate transfer
  if (
    !result &&
    (/dataurl/i.test(lowerName) ||
      /base64/i.test(lowerName) ||
      /_b64/i.test(lowerName) ||
      /^pdf\d+.*\.json$/i.test(lowerName))
  ) {
    result = {
      source: 'local',
      headline: 'PDF 或图片转 Base64 编码的临时数据中转文件',
      detail: '通常是文档/图片识别脚本生成的中间传输 JSON，体积往往比原图大一截。',
      deleteAdvice: '任务识别或发送完成后即可安心删除，随时可从原文件重新生成。',
      verdict: 'safe',
      confidence: 'high',
      signals: ['Base64中转', ...signals],
      generatedAt: now,
    };
  }

  // 7) Subtitles / Transcripts
  if (
    !result &&
    (['.srt', '.vtt', '.ass', '.lrc'].includes(ext) || /transcript|逐字稿|字幕/.test(lowerName))
  ) {
    result = {
      source: 'local',
      headline: '音视频转写生成的字幕或逐字稿文本',
      detail: `用于阅读、检索或挂载播放器的时间轴/转写文本（${formatBytesCompact(req.sizeBytes)}）。`,
      deleteAdvice: inTemp
        ? '如果最终笔记已经整理完毕，该过程稿可移入隔离区；否则建议先留存。'
        : '建议确认是否还需要核对原视频内容后再决定删留。',
      verdict: 'caution',
      confidence: 'high',
      signals: ['字幕/逐字稿', ...signals],
      generatedAt: now,
    };
  }

  // 8) 3D / CAD models
  if (
    !result &&
    ['.stl', '.obj', '.step', '.stp', '.3mf', '.fbx', '.glb', '.gltf', '.blend', '.dwg', '.dxf'].includes(
      ext,
    )
  ) {
    result = {
      source: 'local',
      headline: `3D 建模或 CAD 工程零件网格模型（${ext.toUpperCase().slice(1)}）`,
      detail: `用于 3D 打印、渲染或机械结构设计的模型文件（${formatBytesCompact(req.sizeBytes)}）。`,
      deleteAdvice: inTemp
        ? '位于临时目录中，如果是导出测试副本可确认后清理；若为唯一模型请先备份。'
        : '属于创作或工程资产，通常建议保留。',
      verdict: inTemp ? 'caution' : 'keep',
      confidence: 'high',
      signals: ['3D/CAD模型', ...signals],
      generatedAt: now,
    };
  }

  // 9) AI Model weights
  if (
    !result &&
    (['.pt', '.pth', '.onnx', '.safetensors', '.ckpt', '.gguf'].includes(ext) ||
      (ext === '.bin' && req.sizeBytes >= 20 * 1024 * 1024))
  ) {
    result = {
      source: 'local',
      headline: 'AI 模型权重或本地推理参数文件',
      detail: `本地运行识别、语音或大模型所需的权重文件（${formatBytesCompact(req.sizeBytes)}），体积较大但重新下载耗时。`,
      deleteAdvice: '如果以后不再使用对应本地模型，确认后可删除；否则建议保留。',
      verdict: 'caution',
      confidence: 'high',
      signals: ['模型权重', ...signals],
      generatedAt: now,
    };
  }

  // 10) Video / Audio media
  if (
    !result &&
    ['.mp4', '.mkv', '.mov', '.webm', '.avi', '.mp3', '.wav', '.m4a', '.flac', '.aac'].includes(ext)
  ) {
    result = {
      source: 'local',
      headline: '音视频录屏或媒体素材文件',
      detail: `可能是网课录屏、会议录音或提取出来的临时音轨（${formatBytesCompact(req.sizeBytes)}）。`,
      deleteAdvice: inTemp
        ? '如果只是从原视频拆出来的临时音轨/片段，用完可安心移入隔离区。'
        : '若为原始素材或唯一录屏，请先确认已备份或转写完毕再决定去留。',
      verdict: inTemp ? 'safe' : 'caution',
      confidence: 'medium',
      signals: ['音视频媒体', ...signals],
      generatedAt: now,
    };
  }

  // 11) Images (含无扩展名的 DSH 哈希缓存图)
  if (
    !result &&
    (req.kind === 'image' ||
      ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.psd', '.fig'].includes(ext))
  ) {
    const cat = `${req.category ?? ''} ${req.cardBadge ?? ''} ${req.name}`;
    const isChatResidue =
      cat.includes('未引用') || cat.includes('残留') || cat.includes('已删');
    const isTempSend = cat.includes('发图临时') || cat.includes('临时缓存');
    const isInUse = cat.includes('使用中') || cat.includes('对话配图');
    if (isChatResidue) {
      result = {
        source: 'local',
        headline: '已删对话留下的附图缓存残留',
        detail: `扫描未在当前有效历史对话中找到对该图片的引用（${formatBytesCompact(req.sizeBytes)}），属于历史遗留缓存。`,
        deleteAdvice: '可安心移入隔离区释放空间；如需核对可先点击上方缩略图放大预览。',
        verdict: 'safe',
        confidence: 'high',
        signals: ['未引用图片', '已删对话残留', ...signals],
        generatedAt: now,
      };
    } else if (isTempSend) {
      result = {
        source: 'local',
        headline: '发送图片时产生的临时缓存',
        detail: `发图过程中生成的临时副本（${formatBytesCompact(req.sizeBytes)}），不会影响已发出的对话记录。`,
        deleteAdvice: '可安心移入隔离区释放空间，随时可一键还原。',
        verdict: 'safe',
        confidence: 'high',
        signals: ['发图临时缓存', ...signals],
        generatedAt: now,
      };
    } else if (isInUse) {
      result = {
        source: 'local',
        headline: '现存聊天记录正在引用的配图',
        detail: `当前仍有未删除的历史对话在使用这张图片（${formatBytesCompact(req.sizeBytes)}）。`,
        deleteAdvice: '建议保留；如需清理，请先在对应客户端删除引用该图的历史对话。',
        verdict: 'keep',
        confidence: 'high',
        signals: ['对话引用中', ...signals],
        generatedAt: now,
      };
    } else if (['.psd', '.fig', '.svg'].includes(ext)) {
      result = {
        source: 'local',
        headline: `设计源文件或矢量图形（${ext.toUpperCase().slice(1)}）`,
        detail: `可编辑的设计素材或图标资源（${formatBytesCompact(req.sizeBytes)}）。`,
        deleteAdvice: inTemp ? '请先确认是否为临时副本，再决定删留。' : '建议保留原设计文件。',
        verdict: inTemp ? 'caution' : 'keep',
        confidence: 'high',
        signals: ['设计源文件', ...signals],
        generatedAt: now,
      };
    } else {
      result = {
        source: 'local',
        headline: inTemp ? '抽帧、截图或图片处理过程产物' : '图片素材或截图文件',
        detail: `可在上方缩略图/大图预览确认画面内容（${formatBytesCompact(req.sizeBytes)}）。`,
        deleteAdvice: inTemp
          ? '通常是分析视频或排版时产生的临时图，任务结束后可移入隔离区。'
          : '请结合预览图判断是否仍需保存。',
        verdict: inTemp ? 'safe' : 'caution',
        confidence: 'medium',
        signals: ['图片文件', ...signals],
        generatedAt: now,
      };
    }
  }

  // 12) Markdown / Text
  if (!result && ['.md', '.txt'].includes(ext)) {
    const title = isFile ? extractMarkdownTitle(await readHeadUtf8(req.path, 2048)) : '';
    result = {
      source: 'local',
      headline: title ? `文档/笔记：主题「${title}」` : `文本文档（${fileName}）`,
      detail: inTemp
        ? '位于临时/中间产物目录中的草稿、提纲或导出文本。'
        : `用于记录说明、笔记或报告的文档文件（${formatBytesCompact(req.sizeBytes)}）。`,
      deleteAdvice: inTemp
        ? '如果正式版本已存入交付物或知识库，该草稿可移入隔离区。'
        : '文本通常很占空间不大，建议确认内容无误后再决定是否归档。',
      verdict: inTemp ? 'caution' : 'keep',
      confidence: title ? 'high' : 'medium',
      signals: [title ? '已识别标题' : '文本文档', ...signals],
      generatedAt: now,
    };
  }

  // 13) HTML prototype / report
  if (!result && ['.html', '.htm'].includes(ext)) {
    const title = isFile ? extractHtmlTitle(await readHeadUtf8(req.path, 2048)) : '';
    result = {
      source: 'local',
      headline: title ? `网页原型或可视化页面：「${title}」` : '本地 HTML 页面或导出报表',
      detail: `浏览器可直接打开的静态网页文件（${formatBytesCompact(req.sizeBytes)}）。`,
      deleteAdvice: inDeliverable
        ? '位于交付物目录，属于正式展示成果，建议保留。'
        : inTemp
          ? '临时预览页面，确认定稿后可移入隔离区。'
          : '请确认是否还需要打开查看再决定删留。',
      verdict: inTemp ? 'caution' : inDeliverable ? 'keep' : 'caution',
      confidence: title ? 'high' : 'medium',
      signals: [title ? '已识别网页标题' : 'HTML页面', ...signals],
      generatedAt: now,
    };
  }

  // 14) Code / Scripts
  if (!result && CODE_LANG_MAP[ext]) {
    const lang = CODE_LANG_MAP[ext];
    const comment = isFile ? extractCodeComment(await readHeadUtf8(req.path, 1536), ext) : '';
    result = {
      source: 'local',
      headline: inTemp
        ? `任务过程中编写的临时辅助脚本（${lang}）`
        : `项目源代码或脚本文件（${lang}）`,
      detail: comment
        ? `头部注释提示用途：${comment}（${formatBytesCompact(req.sizeBytes)}）。`
        : `属于 ${lang} 代码文件（${formatBytesCompact(req.sizeBytes)}）。`,
      deleteAdvice: inTemp
        ? '任务已经完成且以后无需重跑时，可移入隔离区；如需复用建议留存。'
        : '项目源码文件，默认建议保留。',
      verdict: inTemp ? 'safe' : 'keep',
      confidence: comment ? 'high' : 'medium',
      signals: [lang, ...signals],
      generatedAt: now,
    };
  }

  // 15) Logs
  if (!result && ext === '.log') {
    result = {
      source: 'local',
      headline: '程序运行或脚本调试日志文件',
      detail: `记录了历史执行过程与报错信息（${formatBytesCompact(req.sizeBytes)}），便于排障。`,
      deleteAdvice: '当前无故障需要排查时，通常可以安心清理或移入隔离区。',
      verdict: 'safe',
      confidence: 'high',
      signals: ['运行日志', ...signals],
      generatedAt: now,
    };
  }

  // 16) Archives
  if (!result && ['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz'].includes(ext)) {
    result = {
      source: 'local',
      headline: '压缩归档包（备份、素材或分发包）',
      detail: `可能包含多份文件打包（${formatBytesCompact(req.sizeBytes)}），常用于归档或转移。`,
      deleteAdvice: inBackup
        ? '位于备份目录，确认当前新版稳定后可考虑移入隔离区。'
        : '删除前请确认压缩包内文件已有其他副本。',
      verdict: 'caution',
      confidence: 'medium',
      signals: ['压缩包', ...signals],
      generatedAt: now,
    };
  }

  // 17) Office / PDF / Data / Config (含 JSON 顶层结构深度识别)
  if (
    !result &&
    ['.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.csv', '.parquet', '.sqlite', '.db', '.ipynb', '.json', '.jsonl', '.yaml', '.yml', '.toml'].includes(
      ext,
    )
  ) {
    const friendlyName = humanizeFileNameForCard(fileName, req.mtimeMs);
    if (ext === '.json' && isFile) {
      const jsonHead = await readHeadUtf8(req.path, 2048);
      if (/data:image\/[a-z]+;base64,/i.test(jsonHead)) {
        result = {
          source: 'local',
          headline: '图片转 Base64 编码的临时数据中转文件',
          detail: `内容包含内嵌图片 Base64 字符串（${formatBytesCompact(req.sizeBytes)}），通常是识别/传输过程中的临时文件。`,
          deleteAdvice: '识别或传输完成后即可安心移入隔离区。',
          verdict: 'safe',
          confidence: 'high',
          signals: ['Base64图片数据', ...signals],
          generatedAt: now,
        };
      } else if (/"dependencies"\s*:|"devDependencies"\s*:|"scripts"\s*:/.test(jsonHead)) {
        result = {
          source: 'local',
          headline: 'Node.js / 前端项目依赖与脚本配置',
          detail: '记录项目名称、启动命令与依赖包清单，属于工程核心配置。',
          deleteAdvice: '建议保留，删除会导致项目无法安装依赖或启动。',
          verdict: 'keep',
          confidence: 'high',
          signals: ['Node配置', ...signals],
          generatedAt: now,
        };
      } else if (/"compilerOptions"\s*:/.test(jsonHead)) {
        result = {
          source: 'local',
          headline: 'TypeScript 编译配置（tsconfig）',
          detail: '控制代码类型检查与编译输出规则。',
          deleteAdvice: '建议保留，属于工程配置文件。',
          verdict: 'keep',
          confidence: 'high',
          signals: ['TS配置', ...signals],
          generatedAt: now,
        };
      } else if (/"messages"\s*:|"conversation"\s*:/.test(jsonHead)) {
        result = {
          source: 'local',
          headline: inBackup ? '历史对话备份记录（JSON）' : '对话数据记录文件（JSON）',
          detail: `保存对话消息结构（${formatBytesCompact(req.sizeBytes)}），便于回溯或迁移。`,
          deleteAdvice: inBackup
            ? '确认当前不需要回查该旧对话时，可移入隔离区。'
            : '建议先确认是否还需保留这段对话内容。',
          verdict: 'caution',
          confidence: 'high',
          signals: ['对话数据', ...signals],
          generatedAt: now,
        };
      } else if (/"items"\s*:|"batches"\s*:/.test(jsonHead)) {
        result = {
          source: 'local',
          headline: '清单或索引缓存数据（JSON）',
          detail: `包含条目或批次列表（${formatBytesCompact(req.sizeBytes)}），常用于缓存或记录。`,
          deleteAdvice: inTemp ? '位于临时目录中，用完可移入隔离区。' : '建议先确认是否被程序读取再决定去留。',
          verdict: inTemp ? 'safe' : 'caution',
          confidence: 'medium',
          signals: ['清单/索引', ...signals],
          generatedAt: now,
        };
      }
    }

    if (!result) {
      const labelMap: Record<string, string> = {
        '.pdf': 'PDF 文档',
        '.docx': 'Word 文档',
        '.doc': 'Word 文档',
        '.xlsx': 'Excel 表格',
        '.xls': 'Excel 表格',
        '.pptx': 'PPT 演示文稿',
        '.ppt': 'PPT 演示文稿',
        '.csv': 'CSV 数据表',
        '.parquet': 'Parquet 列式数据文件',
        '.sqlite': 'SQLite 数据库',
        '.db': '数据库文件',
        '.ipynb': 'Jupyter 交互笔记本',
        '.json': 'JSON 结构化数据/配置',
        '.jsonl': 'JSONL 逐行日志/数据',
        '.yaml': 'YAML 配置文件',
        '.yml': 'YAML 配置文件',
        '.toml': 'TOML 配置文件',
      };
      const kindLabel = labelMap[ext] ?? '数据文件';
      result = {
        source: 'local',
        headline: inTemp ? `临时导出的 ${kindLabel}` : `${kindLabel}（${friendlyName}）`,
        detail: req.whatIsIt || `文件体积 ${formatBytesCompact(req.sizeBytes)}，修改于 ${formatDateShort(req.mtimeMs)}。`,
        deleteAdvice: inTemp
          ? '位于临时目录中，确认结果已转存或不再需要后可移入隔离区。'
          : inBackup
            ? '属于历史备份副本，确认当前版本正常后再决定清理。'
            : '建议先确认是否仍被项目或文档引用；如需更深入分析，可点击「复制脱敏说明去问 AI」。',
        verdict: inTemp ? 'caution' : verdictFromRisk(req.riskLevel),
        confidence: 'medium',
        signals: [kindLabel, ...signals],
        generatedAt: now,
      };
    }
  }

  // 18) Fallback using existing ScanItem plain-Chinese metadata (always humanized)
  if (!result) {
    const verdict = verdictFromRisk(req.riskLevel);
    const friendlyName = humanizeFileNameForCard(fileName, req.mtimeMs, req.category || '文件');
    result = {
      source: 'local',
      headline: req.category ? `${req.category}：${friendlyName}` : humanizeFileNameForCard(req.name, req.mtimeMs),
      detail: req.whatIsIt || req.origin,
      deleteAdvice:
        verdict === 'safe'
          ? '可先移入隔离区，随时可一键原位还原。'
          : verdict === 'keep'
            ? '当前已锁定保护，建议保留不动。'
            : req.consequence || '请结合上方来源与大小确认用途后再决定去留。',
      verdict,
      confidence: 'low',
      signals: ['基础规则', ...signals],
      generatedAt: now,
    };
  }

  // 统一兜底净化标题，彻底杜绝 UUID / 长十六进制哈希泄漏
  result.headline = sanitizeCardTitle(result.headline, req.mtimeMs);
  setLru(cacheKey, result);
  return result;
}

function redactSnippetLocally(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*["']?)[^\s"',}\r\n]{6,}/gi,
      '$1[REDACTED]',
    );
}

export async function buildRedactedPromptForExternalAi(
  req: PurposeRequest,
  options?: { allowedRoots?: string[] },
): Promise<{ ok: boolean; prompt?: string; error?: string }> {
  if (isHardCredentialSecret(req)) {
    return { ok: false, error: '敏感凭据文件已硬锁定，禁止导出内容摘要。' };
  }

  const local = await analyzePurposeLocal(req, options);
  const friendlyName = humanizeFileNameForCard(path.basename(req.path), req.mtimeMs, req.category || '文件');
  const shortRel = req.path.split(/[\\/]+/).filter(Boolean).slice(-2).join('/');
  const allowedRoots = options?.allowedRoots ?? getAllowedInspectRoots();

  let safeSnippet = '';
  let dirListing = '';
  let siblingContext = '';
  let formatHint = '';

  if (isInsideAllowedRoots(req.path, allowedRoots) && !isSensitivePath(req.path)) {
    try {
      const lst = await fs.promises.lstat(req.path);
      if (!lst.isSymbolicLink()) {
        const real = await fs.promises.realpath(req.path);
        if (isInsideAllowedRoots(real, allowedRoots) && !isSensitivePath(real)) {
          if (lst.isDirectory()) {
            const entries = await fs.promises.readdir(req.path, { withFileTypes: true });
            const items: string[] = [];
            for (const e of entries.slice(0, 20)) {
              if (e.isSymbolicLink() || isSensitivePath(path.join(req.path, e.name))) continue;
              if (e.isDirectory()) {
                items.push(`[目录] ${e.name}`);
              } else if (e.isFile()) {
                const st = await fs.promises.stat(path.join(req.path, e.name)).catch(() => null);
                items.push(`${e.name} (${formatBytesCompact(st?.size ?? 0)})`);
              }
            }
            dirListing = items.join('、');
            for (const docName of ['README.md', 'AGENTS.md', 'package.json', 'task.md', 'walkthrough.md']) {
              const found = entries.find((e) => e.isFile() && e.name.toLowerCase() === docName.toLowerCase());
              if (found) {
                const head = await readHeadUtf8(path.join(req.path, found.name), 1600);
                safeSnippet = `（来自 ${found.name} 开头）\n${redactSnippetLocally(head).slice(0, 800)}`;
                break;
              }
            }
          } else if (lst.isFile()) {
            const ext = path.extname(req.path).toLowerCase();
            const textExts = [
              '.md', '.txt', '.json', '.jsonl', '.html', '.htm', '.csv', '.log',
              '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.ps1', '.bat', '.sh',
              '.yaml', '.yml', '.toml', '.srt', '.vtt',
            ];
            if (textExts.includes(ext)) {
              safeSnippet = redactSnippetLocally(await readHeadUtf8(req.path, 4096)).slice(0, 2000);
            } else {
              const imgFmt = await detectImageFormatShort(req.path);
              formatHint = imgFmt
                ? `图片文件（真实格式：${imgFmt}）`
                : `非纯文本/二进制文件（扩展名：${ext || '无'}）`;
              const parentDir = path.dirname(req.path);
              if (isInsideAllowedRoots(parentDir, allowedRoots)) {
                const sibs = await fs.promises.readdir(parentDir, { withFileTypes: true }).catch(() => []);
                const sibNames = sibs
                  .filter((e) => !e.isSymbolicLink() && e.name !== path.basename(req.path))
                  .slice(0, 10)
                  .map((e) => (e.isDirectory() ? `[目录]${e.name}` : e.name));
                if (sibNames.length > 0) siblingContext = sibNames.join('、');
              }
            }
          }
        }
      }
    } catch {
      // 忽略读取异常，仅输出元数据摘要
    }
  }

  const sanitizeMeta = (s: string) =>
    redactSnippetLocally(s).replace(/([A-Za-z]:\\Users\\)[^\\/\r\n]+/gi, '$1<USER>');

  const lines = [
    '下面是我电脑上一个文件/目录的脱敏摘要（注意：网页版 AI 无法直接读取本地路径，请仅根据我粘贴的脱敏信息与内容摘要帮我判断；已隐去盘符、用户名和密钥）：',
    `- 友好名称：${sanitizeMeta(friendlyName)}`,
    `- 所在相对位置：${sanitizeMeta(shortRel)}`,
    `- 大小 / 修改日期：${formatBytesCompact(req.sizeBytes)} / ${formatDateShort(req.mtimeMs)}`,
    `- 所属来源说明：${sanitizeMeta(req.origin)}`,
    `- 本地工具初判：${sanitizeMeta(local.headline)}（${sanitizeMeta(local.detail)}）`,
  ];
  if (formatHint) lines.push(`- 文件类型识别：${sanitizeMeta(formatHint)}`);
  if (dirListing) lines.push(`- 目录内前 20 项：${sanitizeMeta(dirListing)}`);
  if (siblingContext) lines.push(`- 同级其他文件（参考上下文）：${sanitizeMeta(siblingContext)}`);
  if (safeSnippet) {
    lines.push(`- 脱敏内容摘要：\n\`\`\`\n${safeSnippet}\n\`\`\``);
  }
  lines.push('', '请用 2~3 句大白话告诉我：这个文件/目录具体是干什么用的？用完能不能安全删除、删了有什么影响？');

  return { ok: true, prompt: lines.join('\n') };
}
