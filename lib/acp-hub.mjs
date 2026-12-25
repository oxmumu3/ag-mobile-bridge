import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolveIsolatedProxy, childProxyEnv } from './proxy.mjs';
import { decodeWorkspacePath } from './workspaces.mjs';

const INLINE_ACP_IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);
const ALLOWED_INLINE_IMAGE_MIME_SET = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
const MAX_INLINE_ACP_IMAGE_BYTES = 64 * 1024 * 1024;
export const MAX_INLINE_ACP_MEDIA_BYTES = 64 * 1024 * 1024;
const INLINE_ACP_AUDIO_MIMES = new Map([
  ['.m4a', 'audio/mp4'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.aac', 'audio/aac'],
  ['.flac', 'audio/flac'],
  ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/opus'],
]);
const NORMALIZED_AUDIO_MIME_MAP = new Map([
  ['audio/mp4', 'audio/mp4'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/m4a', 'audio/mp4'],
  ['audio/mpeg', 'audio/mpeg'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/wav', 'audio/wav'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/aac', 'audio/aac'],
  ['audio/flac', 'audio/flac'],
  ['audio/ogg', 'audio/ogg'],
  ['audio/opus', 'audio/opus'],
]);
const EMBEDDED_ACP_MEDIA_MIMES = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.pdf', 'application/pdf'],
]);
const NORMALIZED_EMBEDDED_MIME_MAP = new Map([
  ['video/mp4', 'video/mp4'],
  ['video/x-m4v', 'video/mp4'],
  ['video/quicktime', 'video/quicktime'],
  ['video/webm', 'video/webm'],
  ['application/pdf', 'application/pdf'],
]);
export const ATTACHMENT_FALLBACK_PROMPT = 'Please inspect the attached file(s).';

const MAX_AUDIT_LOG_BYTES = 2 * 1024 * 1024;
const DUPLICATE_PROMPT_COOLDOWN_MS = 30_000;
const CLIENT_MESSAGE_ID_DEDUP_TTL_MS = 180_000;
const ACCEPTED_CLIENT_MSG_TTL_MS = 24 * 60 * 60 * 1000;
const ACCEPTED_CLIENT_MSG_MAX_PER_SESSION = 64;

export function computePromptFingerprint(promptBlocks) {
  if (!Array.isArray(promptBlocks) || promptBlocks.length === 0) return '';
  const normalized = promptBlocks.map((b) => {
    if (!b || typeof b !== 'object') return null;
    if (b.type === 'text') {
      return { type: 'text', text: String(b.text || '').trim() };
    }
    if (b.type === 'resource_link') {
      return {
        type: 'resource_link',
        name: String(b.name || ''),
        mimeType: String(b.mimeType || ''),
        size: Number(b.size || 0),
      };
    }
    if (b.type === 'image') {
      const data = typeof b.data === 'string' ? b.data : '';
      return { type: 'image', mimeType: String(b.mimeType || ''), hash: crypto.createHash('sha256').update(data).digest('hex') };
    }
    if (b.type === 'audio') {
      const data = typeof b.data === 'string' ? b.data : '';
      const hash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
      return { type: 'audio', mimeType: String(b.mimeType || ''), len: data.length, hash };
    }
    if (b.type === 'resource') {
      const resObj = b.resource && typeof b.resource === 'object' ? b.resource : {};
      const blob = typeof resObj.blob === 'string' ? resObj.blob : '';
      const text = typeof resObj.text === 'string' ? resObj.text : '';
      const blobHash = blob ? crypto.createHash('sha256').update(blob).digest('hex').slice(0, 16) : '';
      return {
        type: 'resource',
        uri: String(resObj.uri || ''),
        mimeType: String(resObj.mimeType || ''),
        blobLen: blob.length,
        blobHash,
        text: text.slice(0, 128),
      };
    }
    return { type: String(b.type || 'other') };
  });
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 24);
}

export function extractAndStripClientMessageId(params) {
  if (!params || typeof params !== 'object') {
    return { clientMessageId: '', steer: false, forwardParams: params };
  }
  const metaId = typeof params._meta?.clientMessageId === 'string' ? params._meta.clientMessageId.trim() : '';
  const topId = typeof params.clientMessageId === 'string' ? params.clientMessageId.trim() : '';
  const rawId = (metaId || topId).slice(0, 128);
  const steer = params._meta?.steer === true || params.steer === true;
  if (
    !rawId &&
    !steer &&
    params.clientMessageId === undefined &&
    params.steer === undefined &&
    params._meta?.clientMessageId === undefined &&
    params._meta?.steer === undefined
  ) {
    return { clientMessageId: '', steer: false, forwardParams: params };
  }
  const cloned = { ...params };
  delete cloned.clientMessageId;
  delete cloned.steer;
  if (cloned._meta && typeof cloned._meta === 'object') {
    const nextMeta = { ...cloned._meta };
    delete nextMeta.clientMessageId;
    delete nextMeta.steer;
    if (Object.keys(nextMeta).length > 0) {
      cloned._meta = nextMeta;
    } else {
      delete cloned._meta;
    }
  }
  return { clientMessageId: rawId, steer, forwardParams: cloned };
}

const EFFORT_LABEL_MAP = new Map([
  ['none', 'none'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['extra', 'xhigh'],
  ['max', 'max'],
]);

export function parseModelLabelWithEffort(rawLabel) {
  const raw = String(rawLabel || '').trim();
  if (!raw) return { rawName: '', baseName: '', thoughtLevel: '' };
  const parenMatch = raw.match(/^(.+?)\s*\((None|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i);
  if (parenMatch) {
    return {
      rawName: raw,
      baseName: parenMatch[1].trim(),
      thoughtLevel: EFFORT_LABEL_MAP.get(parenMatch[2].toLowerCase()) || '',
    };
  }
  const dashMatch = raw.match(/^([a-z0-9][a-z0-9._-]+?)-(none|low|medium|high|xhigh|extra|max)$/i);
  if (dashMatch && !raw.includes(' ')) {
    return {
      rawName: raw,
      baseName: dashMatch[1].trim(),
      thoughtLevel: EFFORT_LABEL_MAP.get(dashMatch[2].toLowerCase()) || '',
    };
  }
  return { rawName: raw, baseName: raw, thoughtLevel: '' };
}

/**
 * Match a desired model identifier or display label (e.g. "gemini-pro-orchestrator-neon",
 * "Orchestrator (Neon)", or "Gemini 4 Neon (XHigh)") against ACP `configOptions`.
 */
export function matchModelConfigOption(configOptions, desiredModel, desiredThoughtLevel = '') {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return null;
  const modelOpt = configOptions.find((o) => o && (o.id === 'model' || o.category === 'model'));
  const options = Array.isArray(modelOpt?.options) ? modelOpt.options : [];
  if (options.length === 0) return null;

  const parsed = typeof desiredModel === 'string'
    ? parseModelLabelWithEffort(desiredModel)
    : (desiredModel && typeof desiredModel === 'object' ? desiredModel : null);
  const rawNeedle = String(parsed?.rawName || '').trim().toLowerCase();
  const baseNeedle = String(parsed?.baseName || rawNeedle).trim().toLowerCase();
  if (!rawNeedle && !baseNeedle) return null;

  const matched = options.find((o) => String(o?.value || '').trim().toLowerCase() === rawNeedle)
    || options.find((o) => String(o?.name || '').trim().toLowerCase() === rawNeedle)
    || options.find((o) => String(o?.value || '').trim().toLowerCase() === baseNeedle)
    || options.find((o) => String(o?.name || '').trim().toLowerCase() === baseNeedle);

  if (!matched?.value) return null;
  const explicitLevel = EFFORT_LABEL_MAP.get(String(desiredThoughtLevel || '').trim().toLowerCase()) || '';
  const level = explicitLevel || parsed?.thoughtLevel || '';
  return {
    modelValue: String(matched.value),
    modelName: String(matched.name || matched.value),
    currentModelValue: String(modelOpt.currentValue || ''),
    thoughtLevel: level,
  };
}

const desktopDefaultModelCache = new Map();

/**
 * Read Desktop's most recently selected model (strictly read-only) from recent Desktop-native
 * conversation transcripts, falling back to `~/.gemini/antigravity-cli/settings.json`.
 */
export function resolveDesktopDefaultModel({ homeDir = os.homedir(), cacheTtlMs = 30_000 } = {}) {
  const resolvedHome = homeDir || os.homedir();
  const now = Date.now();
  const cached = desktopDefaultModelCache.get(resolvedHome);
  if (cached && now < cached.expiresAtMs) {
    return cached.value;
  }

  let result = null;
  const sumDbPath = path.join(resolvedHome, '.gemini', 'antigravity', 'conversation_summaries.db');
  const brainDir = path.join(resolvedHome, '.gemini', 'antigravity', 'brain');
  if (fs.existsSync(sumDbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(sumDbPath, { open: true, readOnly: true, timeout: 200 });
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
      if (cols.has('project_id') && cols.has('last_modified_time')) {
        const rows = db.prepare(`
          SELECT conversation_id FROM conversation_summaries
          WHERE project_id IS NOT NULL AND project_id != '' AND project_id != 'default-cli-project'
          ORDER BY last_modified_time DESC LIMIT 8
        `).all();
        for (const row of rows) {
          const cid = String(row?.conversation_id || '').trim();
          if (!cid) continue;
          const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(tPath)) continue;
          let raw = '';
          try {
            const fd = fs.openSync(tPath, 'r');
            const buf = Buffer.alloc(65536);
            const n = fs.readSync(fd, buf, 0, buf.length, 0);
            fs.closeSync(fd);
            raw = buf.subarray(0, n).toString('utf8');
          } catch { continue; }
          const re = /Model Selection`\s+from\s+[^`.\n]+?\s+to\s+([^\n.]+?)(?:\.\s+No need|\n|$)/g;
          let m;
          let lastModel = '';
          while ((m = re.exec(raw)) !== null) {
            if (m[1]?.trim()) lastModel = m[1].trim();
          }
          if (lastModel) {
            result = parseModelLabelWithEffort(lastModel);
            break;
          }
        }
      }
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  if (!result) {
    const cliSettings = path.join(resolvedHome, '.gemini', 'antigravity-cli', 'settings.json');
    if (fs.existsSync(cliSettings)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cliSettings, 'utf8'));
        if (typeof parsed?.model === 'string' && parsed.model.trim()) {
          result = parseModelLabelWithEffort(parsed.model.trim());
        }
      } catch {}
    }
  }

  desktopDefaultModelCache.set(resolvedHome, { value: result, expiresAtMs: now + cacheTtlMs });
  return result;
}

export function extractTurnUsagePayload(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const candidate = obj._meta?.antigravity?.turnUsage
    || obj._meta?.turnUsage
    || obj.turnUsage
    || obj.usage
    || null;
  if (!candidate || typeof candidate !== 'object') return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const inputTokens = num(candidate.inputTokens ?? candidate.input_tokens ?? candidate.promptTokens ?? candidate.prompt_tokens);
  const outputTokens = num(candidate.outputTokens ?? candidate.output_tokens ?? candidate.completionTokens ?? candidate.completion_tokens);
  const cachedTokens = num(candidate.cachedTokens ?? candidate.cached_tokens ?? candidate.cacheReadTokens ?? candidate.cache_read_tokens);
  const totalTokens = num(candidate.totalTokens ?? candidate.total_tokens);
  const contextWindowSize = num(candidate.contextWindowSize ?? candidate.context_window_size ?? candidate.maxContextTokens ?? candidate.max_context_tokens);
  let contextUsedPercent = num(candidate.usedPercentage ?? candidate.used_percentage ?? candidate.contextUsedPercent ?? candidate.context_used_percent);
  if (contextUsedPercent === null) {
    const frac = num(candidate.usedFraction ?? candidate.used_fraction ?? candidate.contextUsedFraction);
    if (frac !== null) contextUsedPercent = Math.round(frac <= 1 ? frac * 100 : frac);
  }
  if (contextUsedPercent === null && contextWindowSize && contextWindowSize > 0) {
    const used = totalTokens ?? ((inputTokens || 0) + (outputTokens || 0));
    if (used > 0) contextUsedPercent = Math.min(100, Math.round((used / contextWindowSize) * 100));
  }
  if (
    inputTokens === null &&
    outputTokens === null &&
    cachedTokens === null &&
    totalTokens === null &&
    contextUsedPercent === null
  ) {
    return null;
  }
  return {
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(cachedTokens !== null ? { cachedTokens } : {}),
    ...(totalTokens !== null ? { totalTokens } : {}),
    ...(contextWindowSize !== null ? { contextWindowSize } : {}),
    ...(contextUsedPercent !== null ? { contextUsedPercent } : {}),
    updatedAtMs: Date.now(),
  };
}
const MAX_PARTIAL_ASSISTANT_CHARS = 32 * 1024;
const MAX_STDERR_TAIL_CHARS = 1200;

const MUTATING_OR_EXEC_TOKENS = [
  'write',
  'edit',
  'delete',
  'remove',
  'create',
  'modify',
  'execute',
  'run_command',
  'shell',
  'bash',
  'terminal',
  'git push',
  'git reset',
  'git checkout',
  'git commit',
  'rm ',
  'mv ',
  'chmod',
  'install',
  'apply_patch',
  'multi_replace',
  'replace_file',
];

const READ_ONLY_TOOL_ALLOWLIST = [
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
  'search_web',
  'glob',
  'ls',
];

export function isSafeReadOnlyToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  const kind = String(toolCall.kind || '').toLowerCase().trim();
  const title = String(toolCall.title || '').toLowerCase().trim();

  for (const token of MUTATING_OR_EXEC_TOKENS) {
    if (kind.includes(token) || title.includes(token)) {
      return false;
    }
  }

  if (kind === 'read' || kind === 'search' || kind === 'think') {
    return true;
  }

  for (const allowed of READ_ONLY_TOOL_ALLOWLIST) {
    if (
      title === allowed ||
      title.startsWith(`${allowed} `) ||
      title.startsWith(`${allowed}:`) ||
      title.startsWith(`${allowed}(`) ||
      title.startsWith(`[${allowed}]`)
    ) {
      return true;
    }
  }
  return false;
}

export function selectAllowPermissionOption(options) {
  if (!Array.isArray(options)) return null;
  const rejectPattern = /reject|deny|cancel|decline/i;
  const allowPattern = /allow|approve|proceed/i;

  for (const opt of options) {
    if (!opt || typeof opt !== 'object' || !opt.optionId) continue;
    const kind = String(opt.kind || '').toLowerCase().trim();
    const optId = String(opt.optionId || '');
    if (rejectPattern.test(optId) || rejectPattern.test(kind)) continue;
    if (kind === 'allow_once' || kind === 'allow') {
      return opt;
    }
  }

  for (const opt of options) {
    if (!opt || typeof opt !== 'object' || !opt.optionId) continue;
    const kind = String(opt.kind || '').toLowerCase().trim();
    const optId = String(opt.optionId || '');
    if (rejectPattern.test(optId) || rejectPattern.test(kind)) continue;
    if (allowPattern.test(optId)) {
      return opt;
    }
  }

  return null;
}

export function resolveAgyBinary(overrideBin) {
  if (overrideBin) return overrideBin;
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  const candidate = path.join(os.homedir(), '.local', 'bin', 'agy');
  return fs.existsSync(candidate) ? candidate : 'agy';
}

export function resolveAppDataDir(surface) {
  return surface === 'cli' ? 'antigravity-cli' : 'antigravity';
}

function surfaceFromAppDataDir(appDataDir) {
  return appDataDir === 'antigravity-cli' ? 'cli' : 'desktop';
}

function buildSeedPrefix(handoffRec) {
  const meta = handoffRec || {};
  const parts = [
    `<DESKTOP_HANDOFF_CONTEXT source="#${meta.sourceShortId || ''}" title="${(meta.title || '').replace(/"/g, "'")}" workspace="${meta.workspacePath || ''}">`,
  ];
  if (meta.lastPrompt) {
    parts.push(`Original user request: ${meta.lastPrompt}`);
  }
  if (meta.seedContext) {
    parts.push(`Recent desktop output:\n${meta.seedContext}`);
  }
  parts.push('Continue seamlessly from the context above for the following follow-up instruction:');
  parts.push('</DESKTOP_HANDOFF_CONTEXT>');
  return parts.join('\n') + '\n\n';
}

/**
 * Decode %-encoded cwd fields returned by `agy acp` inside `session/list` responses.
 */
export function normalizeAcpOutboundLine(line) {
  if (!line || !line.includes('"cwd"')) return line;
  try {
    const obj = JSON.parse(line);
    if (Array.isArray(obj?.result?.sessions)) {
      let mutated = false;
      for (const s of obj.result.sessions) {
        if (s && typeof s.cwd === 'string' && s.cwd.includes('%')) {
          s.cwd = decodeWorkspacePath(s.cwd);
          mutated = true;
        }
      }
      if (mutated) return JSON.stringify(obj);
    }
  } catch {}
  return line;
}

function resolveConfinedUploadMediaBlock(
  block,
  uploadsRootReal,
  { enableMultimodalResources = false, embedded = true, maxMediaBytes = MAX_INLINE_ACP_MEDIA_BYTES } = {},
) {
  if (!uploadsRootReal || !block || block.type !== 'resource_link' || typeof block.uri !== 'string') {
    return null;
  }
  if (!block.uri.startsWith('file://')) return null;

  let filePath;
  try {
    filePath = fileURLToPath(block.uri);
  } catch {
    return null;
  }

  const ext = path.extname(filePath).toLowerCase();
  const declaredMime = typeof block.mimeType === 'string' ? block.mimeType.split(';')[0].trim().toLowerCase() : '';

  const resolvedImageMime = ALLOWED_INLINE_IMAGE_MIME_SET.has(declaredMime)
    ? declaredMime
    : (INLINE_ACP_IMAGE_MIMES.get(ext) || '');
  const resolvedAudioMime = enableMultimodalResources
    ? (NORMALIZED_AUDIO_MIME_MAP.get(declaredMime) || INLINE_ACP_AUDIO_MIMES.get(ext) || '')
    : '';
  const resolvedEmbeddedMime = embedded && enableMultimodalResources && !resolvedAudioMime
    ? (NORMALIZED_EMBEDDED_MIME_MAP.get(declaredMime) || EMBEDDED_ACP_MEDIA_MIMES.get(ext) || '')
    : '';

  if (!resolvedImageMime && !resolvedAudioMime && !resolvedEmbeddedMime) {
    return null;
  }

  try {
    if (!fs.existsSync(filePath)) return null;
    const realFile = fs.realpathSync(filePath);
    if (!realFile.startsWith(uploadsRootReal + path.sep)) {
      return null;
    }
    const st = fs.statSync(realFile);
    if (!st.isFile() || st.size <= 0) {
      return null;
    }

    if (resolvedImageMime) {
      if (st.size > Math.min(MAX_INLINE_ACP_IMAGE_BYTES, maxMediaBytes)) return null;
      const base64 = fs.readFileSync(realFile).toString('base64');
      return {
        type: 'image',
        mimeType: resolvedImageMime,
        data: base64,
      };
    }

    if (st.size > maxMediaBytes) {
      return null;
    }
    const base64 = fs.readFileSync(realFile).toString('base64');
    if (resolvedAudioMime) {
      return {
        type: 'audio',
        mimeType: resolvedAudioMime,
        data: base64,
      };
    }
    if (resolvedEmbeddedMime) {
      return {
        type: 'resource',
        resource: {
          uri: block.uri,
          mimeType: resolvedEmbeddedMime,
          blob: base64,
        },
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Inspect outbound client JSON-RPC requests:
 *  - Normalize `cwd` in session/new, session/load, session/resume
 *  - Hydrate local uploaded image `resource_link` blocks (inside `<stateDir>/uploads/`) into native ACP `image` blocks,
 *    and when `enableMultimodalResources` is enabled, hydrate audio/video/PDF uploads into native `audio` or embedded `resource` blocks
 *  - Ensure attachment-only prompts always include a non-empty `text` block so `agy acp` never stalls
 *  - On the first `session/prompt` of a `mobile_handoff` session, prepend desktop seed context once.
 */
function isVersionAtLeast(rawVersion, [maj, min, pat]) {
  const m = String(rawVersion || '').trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  if (a !== maj) return a > maj;
  if (b !== min) return b > min;
  return c >= pat;
}

export function normalizeAdditionalDirectories(rawList, primaryCwd = '') {
  if (!Array.isArray(rawList)) return [];
  const primary = decodeWorkspacePath(primaryCwd || '');
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const decoded = decodeWorkspacePath(typeof item === 'string' ? item : '');
    if (!decoded || !path.isAbsolute(decoded) || decoded === '/' || decoded === primary || seen.has(decoded)) continue;
    seen.add(decoded);
    out.push(decoded);
  }
  return out;
}

export function rewriteInboundAcpMessage(
  rawText,
  {
    handoffStore,
    stateDir,
    enableMultimodalResources = false,
    embedded = true,
    allowMediaOnlyPrompts = false,
    maxMediaBytes = MAX_INLINE_ACP_MEDIA_BYTES,
    totalBudgetBytes = MAX_INLINE_ACP_MEDIA_BYTES,
  } = {},
) {
  let obj;
  try {
    obj = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  } catch {
    return rawText;
  }
  if (!obj || typeof obj !== 'object') return rawText;

  if (obj.params && typeof obj.params.cwd === 'string') {
    obj.params.cwd = decodeWorkspacePath(obj.params.cwd);
  }
  if (obj.params && Array.isArray(obj.params.additionalDirectories)) {
    obj.params.additionalDirectories = normalizeAdditionalDirectories(obj.params.additionalDirectories, obj.params.cwd);
  }

  if (obj.method === 'session/prompt' && Array.isArray(obj.params?.prompt) && obj.params.prompt.length > 0) {
    let uploadsRootReal = null;
    if (stateDir) {
      try {
        const upDir = path.join(stateDir, 'uploads');
        if (fs.existsSync(upDir)) {
          uploadsRootReal = fs.realpathSync(upDir);
        }
      } catch {}
    }

    // Resolve inline media newest-first within the 64 MiB per-request budget (agy 1.5.32 / 1.6.3),
    // while honoring per-item `maxMediaBytes`.
    let remaining = Math.max(0, totalBudgetBytes);
    const hydratedBlocks = new Array(obj.params.prompt.length);
    for (let idx = obj.params.prompt.length - 1; idx >= 0; idx -= 1) {
      const b = obj.params.prompt[idx];
      const hydrated = resolveConfinedUploadMediaBlock(b, uploadsRootReal, {
        enableMultimodalResources,
        embedded,
        maxMediaBytes: Math.max(0, Math.min(remaining, maxMediaBytes)),
      });
      if (hydrated) {
        remaining -= Buffer.byteLength(hydrated.data || hydrated.resource?.blob || '', 'base64');
        hydratedBlocks[idx] = hydrated;
      } else {
        hydratedBlocks[idx] = b;
      }
    }
    obj.params.prompt = hydratedBlocks;

    const hasMediaBlock = obj.params.prompt.some(
      (b) => b && (b.type === 'image' || b.type === 'audio' || b.type === 'resource' || b.type === 'resource_link'),
    );
    if (allowMediaOnlyPrompts && hasMediaBlock) {
      obj.params.prompt = obj.params.prompt.filter((b) => {
        if (!b || b.type !== 'text') return true;
        const t = typeof b.text === 'string' ? b.text.trim() : '';
        return t.length > 0 && t !== ATTACHMENT_FALLBACK_PROMPT;
      });
    } else {
      const hasNonEmptyText = obj.params.prompt.some(
        (b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0,
      );
      if (!hasNonEmptyText) {
        const emptyTextBlock = obj.params.prompt.find((b) => b && b.type === 'text');
        if (emptyTextBlock) {
          emptyTextBlock.text = ATTACHMENT_FALLBACK_PROMPT;
        } else {
          obj.params.prompt.unshift({ type: 'text', text: ATTACHMENT_FALLBACK_PROMPT });
        }
      }
    }

    if (obj.params?.sessionId && typeof handoffStore?.consumeSeedForPrompt === 'function') {
      const rec = handoffStore.consumeSeedForPrompt(obj.params.sessionId);
      if (rec) {
        const prefix = buildSeedPrefix(rec);
        const firstTextBlock = obj.params.prompt.find((b) => b && b.type === 'text' && typeof b.text === 'string');
        if (firstTextBlock) {
          firstTextBlock.text = prefix + firstTextBlock.text;
        } else {
          obj.params.prompt.unshift({ type: 'text', text: prefix });
        }
      }
    }
  }

  return typeof rawText === 'string' ? JSON.stringify(obj) : obj;
}

function createAuditLogger(stateDir) {
  if (!stateDir) return () => {};
  const logsDir = path.join(stateDir, 'logs');
  const logPath = path.join(logsDir, 'acp-audit.log');
  return (event, { surface = 'desktop', sessionId = null, pid = null, detail = '' } = {}) => {
    try {
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      }
      if (fs.existsSync(logPath)) {
        const st = fs.statSync(logPath);
        if (st.size > MAX_AUDIT_LOG_BYTES) {
          fs.renameSync(logPath, `${logPath}.1`);
        }
      }
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        event,
        surface,
        sessionId: sessionId || null,
        pid: pid || null,
        detail: detail ? String(detail).slice(0, 800) : '',
      });
      fs.appendFileSync(logPath, `${line}\n`, { mode: 0o600 });
    } catch {}
  };
}

const KNOWN_MCP_CHILD_PATTERN = /\bmcp\b|mcp_proxy_bundle|mcp-server|mcp-email-server|dsh-taskboard-mcp|dot-iphone-mcp|dot-memory-mcp|notebook-mcp/i;
const BG_PROBE_CACHE_TTL_MS = 1_500;
const BG_DEFER_LOG_COOLDOWN_MS = 60_000;

/**
 * Inspect `ps -eo pid=,ppid=,pgid=,tty=,stat=,command=` output and return active
 * non-MCP background child processes of `workerPid` (e.g., `run_command` PTY jobs
 * or detached process-group jobs). Idle stdio MCP servers stay in the same PGID
 * with `tty=??` and are excluded.
 */
export function parseActiveBackgroundChildrenFromPs(psOutput, workerPid) {
  const targetPid = Number(workerPid);
  if (!Number.isInteger(targetPid) || targetPid <= 0 || typeof psOutput !== 'string' || !psOutput.trim()) {
    return { active: false, children: [] };
  }
  const rows = [];
  let workerRow = null;
  for (const rawLine of psOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const row = {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      tty: m[4],
      stat: m[5],
      command: m[6] || '',
    };
    if (row.pid === targetPid) workerRow = row;
    rows.push(row);
  }
  if (!workerRow) {
    return { active: false, children: [] };
  }

  const matched = [];
  for (const row of rows) {
    if (row.ppid !== targetPid) continue;
    if (row.stat.includes('Z') || row.command.includes('<defunct>')) continue;
    const hasRealTty = Boolean(row.tty && row.tty !== '??' && row.tty !== '?' && row.tty !== '-');
    const inOwnProcessGroup = Boolean(workerRow.pgid > 0 && row.pgid > 0 && row.pgid !== workerRow.pgid);
    if (hasRealTty || (inOwnProcessGroup && !KNOWN_MCP_CHILD_PATTERN.test(row.command))) {
      matched.push(row);
    }
  }
  return { active: matched.length > 0, children: matched };
}

export function hasActiveBackgroundChildProcess(workerPid) {
  const targetPid = Number(workerPid);
  if (!Number.isInteger(targetPid) || targetPid <= 0 || process.platform === 'win32') {
    return { active: false, children: [] };
  }
  const pgrepBin = fs.existsSync('/usr/bin/pgrep') ? '/usr/bin/pgrep' : 'pgrep';
  const psBin = fs.existsSync('/bin/ps') ? '/bin/ps' : 'ps';
  try {
    const pgrepOut = execFileSync(pgrepBin, ['-P', String(targetPid)], {
      encoding: 'utf8',
      timeout: 800,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const childPids = pgrepOut
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    if (childPids.length === 0) {
      return { active: false, children: [] };
    }
    const pids = Array.from(new Set([targetPid, ...childPids]));
    const out = execFileSync(psBin, ['-p', pids.join(','), '-o', 'pid=,ppid=,pgid=,tty=,stat=,command='], {
      encoding: 'utf8',
      timeout: 1200,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseActiveBackgroundChildrenFromPs(out, targetPid);
  } catch (err) {
    if (err?.status === 1) {
      return { active: false, children: [] };
    }
    if (err?.code === 'ENOENT') {
      try {
        const out = execFileSync(psBin, ['-eo', 'pid=,ppid=,pgid=,tty=,stat=,command='], {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        return parseActiveBackgroundChildrenFromPs(out, targetPid);
      } catch {
        return { active: false, children: [] };
      }
    }
    return { active: false, children: [] };
  }
}

/**
 * Read-only SQLite check for Antigravity live active steps (`status IN (1,2,8,10)`:
 * PENDING/RUNNING/GENERATING/QUEUED), covering background `run_command`, subagents,
 * workflows, and `schedule` timers that live inside `agy acp` after `prompt_done`.
 * `sinceMs` guards against orphaned rows left by older crashed servers.
 */
export function hasActiveSqliteBackgroundSteps({
  homeDir = os.homedir(),
  appDataDir = 'antigravity',
  sessionId = '',
  sinceMs = 0,
} = {}) {
  if (!sessionId || typeof sessionId !== 'string') {
    return { active: false, activeStepCount: 0, dbMtimeMs: 0 };
  }
  const convDbPath = path.join(homeDir || os.homedir(), '.gemini', appDataDir || 'antigravity', 'conversations', `${sessionId}.db`);
  if (!fs.existsSync(convDbPath)) {
    return { active: false, activeStepCount: 0, dbMtimeMs: 0 };
  }
  let dbMtimeMs = 0;
  try { dbMtimeMs = Math.max(dbMtimeMs, Math.round(fs.statSync(convDbPath).mtimeMs)); } catch {}
  try { dbMtimeMs = Math.max(dbMtimeMs, Math.round(fs.statSync(`${convDbPath}-wal`).mtimeMs)); } catch {}
  if (sinceMs > 0 && dbMtimeMs > 0 && dbMtimeMs < sinceMs - 15_000) {
    return { active: false, activeStepCount: 0, dbMtimeMs, stale: true };
  }

  let db = null;
  try {
    db = new DatabaseSync(convDbPath, { open: true, readOnly: true, timeout: 150 });
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE status IN (1, 2, 8, 10)').get();
    const activeStepCount = Number(row?.cnt || 0);
    return { active: activeStepCount > 0, activeStepCount, dbMtimeMs };
  } catch {
    return { active: false, activeStepCount: 0, dbMtimeMs };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function detectWorkerBackgroundActivity(worker, { homeDir = os.homedir() } = {}) {
  if (!worker || worker.exited || worker.terminating) {
    return { active: false, reason: '' };
  }
  if (worker.loadedSessionId) {
    const dbRes = hasActiveSqliteBackgroundSteps({
      homeDir,
      appDataDir: worker.appDataDir,
      sessionId: worker.loadedSessionId,
      sinceMs: worker.spawnedAtMs || worker.createdAtMs || 0,
    });
    if (dbRes.active) {
      return { active: true, reason: `sqlite_active_steps:${dbRes.activeStepCount}` };
    }
  }
  if (worker.pid) {
    const psRes = hasActiveBackgroundChildProcess(worker.pid);
    if (psRes.active) {
      const first = psRes.children[0];
      return { active: true, reason: `child_process:${first.pid}:${first.tty}` };
    }
  }
  return { active: false, reason: '' };
}

function resolveWorkerSpawnCwd(rawCwd) {
  const decoded = decodeWorkspacePath(rawCwd || '');
  if (decoded) {
    try {
      const st = fs.statSync(decoded);
      if (st.isDirectory()) return decoded;
    } catch {}
  }
  const safeHome = os.homedir();
  return fs.existsSync(safeHome) ? safeHome : undefined;
}

class AcpWorker {
  constructor({
    bin,
    appDataDir,
    spawnCwd = '',
    idleTtlMs,
    getPermissionPolicy,
    detectBackgroundActivity,
    onLoopWarning,
    onLog,
    onStateChange,
    onActivity,
    onWorkerExit,
  }) {
    this.bin = bin;
    this.appDataDir = appDataDir;
    this.spawnCwd = resolveWorkerSpawnCwd(spawnCwd);
    this.surface = surfaceFromAppDataDir(appDataDir);
    this.idleTtlMs = idleTtlMs;
    this.getPermissionPolicy = typeof getPermissionPolicy === 'function' ? getPermissionPolicy : (() => 'manual');
    this.detectBackgroundActivity = typeof detectBackgroundActivity === 'function'
      ? detectBackgroundActivity
      : (() => ({ active: false, reason: '' }));
    this.onLoopWarning = onLoopWarning;
    this.onLog = onLog;
    this.onStateChange = onStateChange;
    this.onActivity = onActivity;
    this.onWorkerExit = onWorkerExit;

    this.child = null;
    this.pid = null;
    this.spawnedAtMs = Date.now();
    this.spawnedPermissionPolicy = 'manual';
    this.proxy = { proxyUrl: '', cleanup: async () => {} };
    this.stdoutBuf = '';
    this.stderrBuf = '';
    this.stderrTail = '';
    this.internalSeq = 0;
    this.pendingRpc = new Map();
    this.pendingServerRequests = new Map();
    this.pendingPermission = null;
    this.pendingElicitation = null;
    this.subscribers = new Set();
    this.loadedSessionId = null;
    this.workspacePath = '';
    this.createdAtMs = 0;
    this.lastLoadResult = null;
    this.initResult = null;
    this.initPromise = null;
    this.inFlightPrompt = null;
    this.lastTurnUsage = null;
    this.activeTool = '';
    this.wasCancelled = false;
    this.exited = false;
    this.terminating = false;
    this.idleTimer = null;
    this.lastUsedAtMs = Date.now();
    this.lastActivityEmitMs = 0;
    this.lastBgProbeAtMs = 0;
    this.lastBgProbeResult = { active: false, reason: '' };
    this.lastBgDeferLogAtMs = 0;

    this.spawnPromise = this.#spawnProcess();
  }

  async #spawnProcess() {
    this.proxy = await resolveIsolatedProxy({ allowEphemeral: true });
    if (this.terminating || this.exited) {
      await this.proxy.cleanup();
      throw new Error('ACP worker cancelled during startup');
    }

    const env = childProxyEnv(this.proxy);

    const policy = this.getPermissionPolicy();
    this.spawnedPermissionPolicy = policy;
    const args = ['acp', '--app-data-dir', this.appDataDir];
    if (policy === 'auto_all') {
      args.push('--dangerously-skip-permissions');
    }

    const spawnCwd = this.spawnCwd;
    const child = spawn(
      this.bin,
      args,
      { env, stdio: ['pipe', 'pipe', 'pipe'], ...(spawnCwd ? { cwd: spawnCwd } : {}) },
    );
    this.child = child;
    this.pid = child.pid || null;
    const proxyDetail = this.proxy?.rejectedProxy?.reason
      ? `proxy=${this.proxy?.mode || 'direct'} rejected=${this.proxy.rejectedProxy.mode}(${this.proxy.rejectedProxy.reason})`
      : `proxy=${this.proxy?.mode || 'direct'}`;
    this.onLog('worker_spawn', {
      surface: this.surface,
      sessionId: this.loadedSessionId,
      pid: this.pid,
      detail: `appDataDir=${this.appDataDir} cwd=${spawnCwd || ''} ${proxyDetail}`,
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const rawLine = this.stdoutBuf.slice(0, nlIdx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
        if (!rawLine) continue;
        if (Buffer.byteLength(rawLine) > 32 * 1024 * 1024) {
          this.terminate('oversized_frame').catch(() => {});
          return;
        }
        this.#handleStdoutLine(rawLine);
      }
      if (this.stdoutBuf.length > 32 * 1024 * 1024) {
        this.stdoutBuf = '';
        this.terminate('unterminated_frame').catch(() => {});
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
      this.stderrBuf = (this.stderrBuf + text).slice(-MAX_STDERR_TAIL_CHARS);
      let nlIdx;
      while ((nlIdx = this.stderrBuf.indexOf('\n')) !== -1) {
        const line = this.stderrBuf.slice(0, nlIdx).trim();
        this.stderrBuf = this.stderrBuf.slice(nlIdx + 1);
        if (line) {
          this.onLog('worker_stderr', {
            surface: this.surface,
            sessionId: this.loadedSessionId,
            pid: this.pid,
            detail: line,
          });
        }
      }
    });

    child.on('exit', (code, signal) => {
      this.#handleExit({ code, signal, errMsg: '' });
    });

    child.on('error', (err) => {
      this.#handleExit({ code: null, signal: null, errMsg: err?.message || 'spawn error' });
    });

    return child;
  }

  #emitActivityThrottled() {
    const now = Date.now();
    if (now - this.lastActivityEmitMs >= 1000) {
      this.lastActivityEmitMs = now;
      if (typeof this.onActivity === 'function') this.onActivity();
    }
  }

  #handleStdoutLine(rawLine) {
    const normalized = normalizeAcpOutboundLine(rawLine);
    let msg;
    try {
      msg = JSON.parse(normalized);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = this.pendingRpc.get(msg.id);
      if (entry) {
        this.pendingRpc.delete(msg.id);
        entry.resolve({ result: msg.result, error: msg.error });
      }
      this.#emitActivityThrottled();
      return;
    }

    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      // Different subprocesses can issue the very same JSON-RPC id.
      const localId = msg.id;
      msg.id = crypto.randomUUID();
      this.pendingServerRequests.set(String(msg.id), localId);
      if (msg.method === 'session/request_permission') {
        const autoReviewMeta = msg.params?.toolCall?._meta?.antigravity?.autoReview
          ?? msg.params?._meta?.antigravity?.autoReview
          ?? null;
        const policy = this.getPermissionPolicy();
        if (policy === 'read_only_auto' && isSafeReadOnlyToolCall(msg.params?.toolCall)) {
          const chosen = selectAllowPermissionOption(msg.params?.options);
          if (chosen?.optionId && !this.exited && this.child?.stdin?.writable) {
            try {
              const autoResp = {
                jsonrpc: '2.0',
                id: localId,
                result: {
                  outcome: {
                    outcome: 'selected',
                    optionId: chosen.optionId,
                  },
                },
              };
              this.child.stdin.write(JSON.stringify(autoResp) + '\n');
              this.pendingServerRequests.delete(String(msg.id));
              if (this.inFlightPrompt) {
                this.inFlightPrompt.autoApprovedCount += 1;
              }
              this.onLog('permission_auto_approved', {
                surface: this.surface,
                sessionId: this.loadedSessionId,
                pid: this.pid,
                detail: msg.params?.toolCall?.title || msg.params?.toolCall?.kind || '',
              });
              this.#emitActivityThrottled();
              return;
            } catch {}
          }
        }

        this.pendingPermission = msg;
        const permDetail = msg.params?.toolCall?.title || msg.params?.toolCall?.kind || '';
        const autoReviewSuffix = autoReviewMeta && typeof autoReviewMeta === 'object' && autoReviewMeta.reason
          ? ` [autoReview:${autoReviewMeta.reason}]`
          : '';
        this.onLog('permission_request', {
          surface: this.surface,
          sessionId: this.loadedSessionId,
          pid: this.pid,
          detail: `${permDetail}${autoReviewSuffix}`,
        });
        this.onStateChange?.('permission', {
          sessionId: this.loadedSessionId,
          eventId: String(msg.id),
          detail: permDetail,
        });
      } else if (msg.method === 'elicitation/create') {
        this.pendingElicitation = msg;
        this.onLog('elicitation_request', {
          surface: this.surface,
          sessionId: this.loadedSessionId,
          pid: this.pid,
          detail: String(msg.params?.message || '').slice(0, 120),
        });
        this.onStateChange?.('elicitation', {
          sessionId: this.loadedSessionId,
          eventId: String(msg.id),
          detail: String(msg.params?.message || '').slice(0, 120),
        });
      }
      for (const peer of this.subscribers) {
        if (!peer.closed) peer.sendText(JSON.stringify(msg));
      }
      this.#emitActivityThrottled();
      return;
    }

    if (typeof msg.method === 'string') {
      const now = Date.now();
      this.lastUsedAtMs = now;
      if (this.inFlightPrompt) {
        this.inFlightPrompt.updatedAtMs = now;
      } else if (this.idleTimer && this.subscribers.size === 0) {
        // Outbound reactive update (e.g. background task wakeup): reset idle countdown.
        this.armIdleTimer();
      }
      if (msg.method === 'session/update') {
        const upd = msg.params?.update;
        const turnUsage = extractTurnUsagePayload(upd) || extractTurnUsagePayload(msg.params);
        if (turnUsage) {
          this.lastTurnUsage = turnUsage;
        }
        const kind = upd?.sessionUpdate;
        if (kind === 'plan') {
          if (this.inFlightPrompt && Array.isArray(upd?.entries)) {
            this.inFlightPrompt.planEntries = upd.entries.map((e, idx) => ({
              id: String(e?.id || idx),
              content: String(e?.content || ''),
              status: String(e?.status || 'pending'),
              priority: e?.priority ? String(e.priority) : null,
            }));
          }
          this.onStateChange?.('plan_update', { sessionId: this.loadedSessionId });
        } else if (kind === 'agent_thought_chunk') {
          if (this.inFlightPrompt && this.inFlightPrompt.phase !== 'thinking') {
            this.inFlightPrompt.phase = 'thinking';
            this.inFlightPrompt.phaseStartedAtMs = now;
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          if (this.inFlightPrompt) {
            if (this.inFlightPrompt.phase === 'thinking') {
              this.inFlightPrompt.thinkingDurationMs = (this.inFlightPrompt.thinkingDurationMs || 0)
                + Math.max(0, now - (this.inFlightPrompt.phaseStartedAtMs || now));
            }
            if (kind === 'tool_call' || this.inFlightPrompt.phase !== 'tool') {
              this.inFlightPrompt.phase = 'tool';
              this.inFlightPrompt.phaseStartedAtMs = now;
            }
          }
          const toolName = String(upd.title || upd.kind || '');
          if (toolName) {
            this.activeTool = toolName;
          }
          if (kind === 'tool_call') {
            if (this.inFlightPrompt) {
              this.inFlightPrompt.toolCallCount += 1;
              const sig = toolName.toLowerCase().trim();
              if (sig && sig === this.inFlightPrompt.lastToolSignature) {
                this.inFlightPrompt.consecutiveSameToolCount += 1;
              } else {
                this.inFlightPrompt.lastToolSignature = sig;
                this.inFlightPrompt.consecutiveSameToolCount = sig ? 1 : 0;
              }
              if (
                !this.inFlightPrompt.loopWarning &&
                (this.inFlightPrompt.consecutiveSameToolCount >= 6 || this.inFlightPrompt.toolCallCount >= 25)
              ) {
                const reason = this.inFlightPrompt.consecutiveSameToolCount >= 6
                  ? `repeated_tool:${toolName}:${this.inFlightPrompt.consecutiveSameToolCount}`
                  : `high_step_count:${this.inFlightPrompt.toolCallCount}`;
                this.inFlightPrompt.loopWarning = true;
                this.inFlightPrompt.loopWarningReason = reason;
                this.onLog('loop_warning', {
                  surface: this.surface,
                  sessionId: this.loadedSessionId,
                  pid: this.pid,
                  detail: reason,
                });
                this.onLoopWarning?.({
                  sessionId: this.loadedSessionId,
                  reason,
                  toolCallCount: this.inFlightPrompt.toolCallCount,
                  consecutiveSameToolCount: this.inFlightPrompt.consecutiveSameToolCount,
                  activeTool: toolName,
                });
                this.onStateChange?.('loop_warning', {
                  sessionId: this.loadedSessionId,
                  eventId: reason,
                  detail: reason,
                });
              }
            }
            this.onStateChange?.('tool_call', { sessionId: this.loadedSessionId });
          }
        } else if (kind === 'agent_message_chunk' && this.inFlightPrompt) {
          if (this.inFlightPrompt.phase === 'thinking') {
            this.inFlightPrompt.thinkingDurationMs = (this.inFlightPrompt.thinkingDurationMs || 0)
              + Math.max(0, now - (this.inFlightPrompt.phaseStartedAtMs || now));
          }
          if (this.inFlightPrompt.phase !== 'responding') {
            this.inFlightPrompt.phase = 'responding';
            this.inFlightPrompt.phaseStartedAtMs = now;
          }
          const text = upd?.content?.text;
          if (typeof text === 'string' && text.length > 0) {
            const combined = this.inFlightPrompt.partialAssistantText + text;
            this.inFlightPrompt.partialAssistantText = combined.length > MAX_PARTIAL_ASSISTANT_CHARS
              ? combined.slice(-MAX_PARTIAL_ASSISTANT_CHARS)
              : combined;
          }
        }
      }
      for (const peer of this.subscribers) {
        if (!peer.closed) peer.sendText(normalized);
      }
      this.#emitActivityThrottled();
    }
  }

  #handleExit({ code, signal, errMsg }) {
    if (this.exited) return;
    this.exited = true;
    this.disarmIdleTimer();

    const rem = this.stderrBuf.trim();
    if (rem) {
      this.onLog('worker_stderr', {
        surface: this.surface,
        sessionId: this.loadedSessionId,
        pid: this.pid,
        detail: rem,
      });
      this.stderrBuf = '';
    }

    const hadInFlight = Boolean(this.inFlightPrompt);
    const wasCancelled = this.wasCancelled;
    const failureRecord = (hadInFlight && !wasCancelled && !this.terminating && this.loadedSessionId)
      ? {
          exitCode: code,
          signal: signal || null,
          stderrTail: this.stderrTail || errMsg || `ACP exited cleanly or with code ${code ?? signal ?? 'unknown'} before turn completed`,
          atMs: Date.now(),
        }
      : null;

    this.onLog('worker_exit', {
      surface: this.surface,
      sessionId: this.loadedSessionId,
      pid: this.pid,
      detail: `code=${code ?? 'null'} signal=${signal ?? 'null'} err=${errMsg || ''} hadInFlight=${hadInFlight}`,
    });

    this.inFlightPrompt = null;
    this.pendingPermission = null;
    this.pendingElicitation = null;
    this.activeTool = '';
    this.pendingServerRequests.clear();

    const exitErr = new Error(errMsg || `ACP worker exited (${code ?? signal ?? 'signal'})`);
    for (const entry of this.pendingRpc.values()) {
      entry.reject(exitErr);
    }
    this.pendingRpc.clear();

    this.proxy.cleanup().catch(() => {});
    this.onWorkerExit?.(this, { failureRecord });
  }

  subscribe(peer) {
    this.subscribers.add(peer);
    this.lastUsedAtMs = Date.now();
    this.disarmIdleTimer();
  }

  unsubscribe(peer) {
    this.subscribers.delete(peer);
    this.lastUsedAtMs = Date.now();
    this.armIdleTimer();
  }

  probeBackgroundActivity({ force = false } = {}) {
    if (this.exited || this.terminating) {
      return { active: false, reason: '' };
    }
    const now = Date.now();
    if (!force && (now - this.lastBgProbeAtMs) < BG_PROBE_CACHE_TTL_MS) {
      return this.lastBgProbeResult;
    }
    let res = { active: false, reason: '' };
    try {
      const raw = this.detectBackgroundActivity(this);
      if (raw && typeof raw === 'object') {
        res = { active: Boolean(raw.active), reason: String(raw.reason || '') };
      } else {
        res = { active: Boolean(raw), reason: raw ? 'background_active' : '' };
      }
    } catch {
      res = { active: false, reason: '' };
    }
    this.lastBgProbeAtMs = now;
    this.lastBgProbeResult = res;
    return res;
  }

  hasActiveBackgroundWork({ force = false } = {}) {
    return this.probeBackgroundActivity({ force }).active;
  }

  disarmIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  armIdleTimer() {
    if (this.exited || this.terminating || this.inFlightPrompt || this.subscribers.size > 0 || !this.idleTtlMs) {
      return;
    }
    this.disarmIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlightPrompt || this.subscribers.size > 0 || this.exited || this.terminating) {
        return;
      }
      const bg = this.probeBackgroundActivity({ force: true });
      if (bg.active) {
        const now = Date.now();
        this.lastUsedAtMs = now;
        if (now - this.lastBgDeferLogAtMs >= BG_DEFER_LOG_COOLDOWN_MS) {
          this.lastBgDeferLogAtMs = now;
          this.onLog('idle_ttl_deferred', {
            surface: this.surface,
            sessionId: this.loadedSessionId,
            pid: this.pid,
            detail: bg.reason || 'background_active',
          });
        }
        this.armIdleTimer();
        return;
      }
      this.terminate('idle_ttl').catch(() => {});
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  async ensureInitialized(clientInitParams) {
    if (this.initResult) return this.initResult;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      await this.spawnPromise;
      const baseCaps = (clientInitParams?.clientCapabilities && typeof clientInitParams.clientCapabilities === 'object')
        ? clientInitParams.clientCapabilities
        : {};
      const params = {
        protocolVersion: 1,
        ...(clientInitParams || {}),
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          ...baseCaps,
          elicitation: {
            form: {},
            ...(baseCaps.elicitation && typeof baseCaps.elicitation === 'object' ? baseCaps.elicitation : {}),
          },
        },
        clientInfo: clientInitParams?.clientInfo || { name: 'ag-mobile-bridge', version: '0.1.0' },
      };
      const { result, error } = await this.call('initialize', params);
      if (error) {
        throw new Error(error.message || 'ACP initialize failed');
      }
      this.initResult = result || {};
      return this.initResult;
    })();

    try {
      return await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  async call(method, params) {
    await this.spawnPromise;
    if (this.exited || !this.child || this.child.exitCode !== null || !this.child.stdin?.writable) {
      throw new Error('ACP worker process is not running');
    }

    const internalId = ++this.internalSeq;
    const payload = { jsonrpc: '2.0', id: internalId, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      // A long prompt can outlive the phone connection. Bound setup and control RPCs separately.
      const timer = method === 'session/prompt' ? null : setTimeout(() => {
        if (!this.pendingRpc.delete(internalId)) return;
        reject(new Error(method + ' timed out'));
        if (!this.inFlightPrompt && !this.loadedSessionId) this.terminate('setup_timeout').catch(() => {});
      }, 25_000);
      timer?.unref?.();
      this.pendingRpc.set(internalId, { method,
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try {
        this.child.stdin.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(internalId);
        reject(err);
      }
    });
  }

  sendRawNotification(method, params) {
    if (this.exited || !this.child || this.child.exitCode !== null || !this.child.stdin?.writable) {
      return false;
    }
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    try {
      this.child.stdin.write(JSON.stringify(payload) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  sendClientResponse(msg) {
    const key = String(msg.id);
    const localId = this.pendingServerRequests.get(key);
    if (!this.pendingServerRequests.delete(key)) return false;
    msg = { ...msg, id: localId };
    let resolvedEvent = 'permission_resolved';
    if (this.pendingPermission && String(this.pendingPermission.id) === key) {
      this.pendingPermission = null;
    }
    if (this.pendingElicitation && String(this.pendingElicitation.id) === key) {
      this.pendingElicitation = null;
      resolvedEvent = 'elicitation_resolved';
    }
    if (this.exited || !this.child || this.child.exitCode !== null || !this.child.stdin?.writable) {
      return false;
    }
    try {
      this.child.stdin.write(JSON.stringify(msg) + '\n');
      this.onLog(resolvedEvent, {
        surface: this.surface,
        sessionId: this.loadedSessionId,
        pid: this.pid,
      });
      this.onStateChange?.(resolvedEvent, { sessionId: this.loadedSessionId });
      return true;
    } catch {
      return false;
    }
  }

  async terminate(reason = 'shutdown') {
    if (this.terminating) return;
    this.terminating = true;
    this.disarmIdleTimer();
    this.onLog('worker_terminate', {
      surface: this.surface,
      sessionId: this.loadedSessionId,
      pid: this.pid,
      detail: reason,
    });
    try {
      await this.spawnPromise.catch(() => {});
      const supportsClose = Boolean(
        this.initResult?.agentCapabilities?.sessionCapabilities?.close ||
        this.initResult?.agentCapabilities?.session_capabilities?.close,
      );
      if (
        supportsClose &&
        this.loadedSessionId &&
        !this.inFlightPrompt &&
        this.child &&
        this.child.exitCode === null &&
        this.child.stdin?.writable
      ) {
        try {
          const closeId = `close-${++this.internalSeq}`;
          this.child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            id: closeId,
            method: 'session/close',
            params: { sessionId: this.loadedSessionId },
          }) + '\n');
          await new Promise((r) => setTimeout(r, 80));
        } catch {}
      }
      if (this.child && this.child.exitCode === null && !this.child.killed) {
        this.child.kill('SIGTERM');
        const c = this.child;
        const killer = setTimeout(() => {
          try { if (c.exitCode === null) c.kill('SIGKILL'); } catch {}
        }, 400);
        killer.unref?.();
      }
    } catch {}
    await this.proxy.cleanup().catch(() => {});
  }
}

/**
 * Shared manager of detached `agy acp` workers across reconnecting mobile WebSockets.
 * Active prompts survive WebSocket disconnects and re-attach seamlessly on reconnect.
 */
export function createAcpSessionManager({
  agyBin,
  stateDir,
  homeDir = os.homedir(),
  handoffStore,
  idleTtlMs = 600_000,
  maxIdleSessionWorkers = 2,
  getPermissionPolicy,
  getDefaultModel,
  getDefaultThoughtLevel,
  detectBackgroundActivity,
  onLoopWarning,
  onTurnEvent,
  onStateChange,
  onActivity,
  onMobileTurnCompleted,
  onWorkerSessionExit,
} = {}) {
  const bin = resolveAgyBinary(agyBin);
  const resolvedGetPolicy = typeof getPermissionPolicy === 'function' ? getPermissionPolicy : (() => 'manual');
  const resolvedGetDefaultModel = typeof getDefaultModel === 'function' ? getDefaultModel : (() => '');
  const resolvedGetDefaultThoughtLevel = typeof getDefaultThoughtLevel === 'function' ? getDefaultThoughtLevel : (() => '');
  let cachedModelOptions = [];
  const captureModelOptions = (configOptions) => {
    if (!Array.isArray(configOptions)) return;
    const modelOpt = configOptions.find((o) => o && (o.id === 'model' || o.category === 'model'));
    if (Array.isArray(modelOpt?.options) && modelOpt.options.length > 0) {
      cachedModelOptions = modelOpt.options
        .filter((o) => o && typeof o.value === 'string' && o.value)
        .map((o) => ({ id: String(o.value), name: String(o.name || o.value) }));
    }
  };
  const resolvedDetectBg = typeof detectBackgroundActivity === 'function'
    ? detectBackgroundActivity
    : ((worker) => detectWorkerBackgroundActivity(worker, { homeDir }));
  const appendAudit = createAuditLogger(stateDir);
  const workersBySession = new Map();
  const sessionOperations = new Map();
  const serializeSession = async (key, action) => {
    const previous = sessionOperations.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    sessionOperations.set(key, next);
    try { await next; }
    finally { if (sessionOperations.get(key) === next) sessionOperations.delete(key); }
  };
  const idleWorkersByDir = new Map();
  const lastInitParamsByDir = new Map();
  const lastInitResultByDir = new Map();
  const recentFailures = new Map();
  const recentClientMessagesBySession = new Map();
  const acceptedClientMessagesBySession = new Map();
  const allWorkers = new Set();
  let isShuttingDown = false;

  const pruneAcceptedClientMessages = (map, now = Date.now()) => {
    for (const [k, ts] of map.entries()) {
      if (now - (ts || 0) >= ACCEPTED_CLIENT_MSG_TTL_MS) {
        map.delete(k);
      }
    }
  };

  const recordAcceptedClientMessage = (sid, clientMessageId) => {
    if (!sid || !clientMessageId) return;
    let map = acceptedClientMessagesBySession.get(sid);
    if (!map) {
      map = new Map();
      acceptedClientMessagesBySession.set(sid, map);
    }
    const now = Date.now();
    pruneAcceptedClientMessages(map, now);
    map.set(clientMessageId, now);
    while (map.size > ACCEPTED_CLIENT_MSG_MAX_PER_SESSION) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  };

  const getAcceptedClientMessageIds = (sid) => {
    if (!sid) return [];
    const map = acceptedClientMessagesBySession.get(sid);
    if (!map) return [];
    pruneAcceptedClientMessages(map);
    if (map.size === 0) {
      acceptedClientMessagesBySession.delete(sid);
      return [];
    }
    return Array.from(map.keys());
  };

  const sendPromptAcceptedNotification = (peer, sessionId, clientMessageId, engine = 'acp') => {
    if (!peer || peer.closed || !sessionId || !clientMessageId) return;
    try {
      peer.sendText(JSON.stringify({
        jsonrpc: '2.0',
        method: 'ag/prompt_accepted',
        params: {
          sessionId,
          clientMessageId,
          engine,
          acceptedAtMs: Date.now(),
        },
      }));
    } catch {}
  };

  const lookupRecentClientMessage = (sid, clientMessageId) => {
    if (!sid || !clientMessageId) return null;
    const map = recentClientMessagesBySession.get(sid);
    if (!map) return null;
    const now = Date.now();
    for (const [k, entry] of map.entries()) {
      if (now - (entry.completedAtMs || 0) >= CLIENT_MESSAGE_ID_DEDUP_TTL_MS) {
        map.delete(k);
      }
    }
    return map.get(clientMessageId) || null;
  };

  const recordCompletedClientMessage = (sid, clientMessageId, result) => {
    if (!sid || !clientMessageId) return;
    let map = recentClientMessagesBySession.get(sid);
    if (!map) {
      map = new Map();
      recentClientMessagesBySession.set(sid, map);
    }
    map.set(clientMessageId, { completedAtMs: Date.now(), result });
    if (map.size > 32) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
  };

  const sessionKey = (appDataDir, sessionId) => `${appDataDir}:${sessionId}`;

  const enforceIdleSessionWorkerCap = () => {
    if (!(maxIdleSessionWorkers > 0)) return;
    const idleLoaded = [];
    for (const w of allWorkers) {
      if (
        !w.exited &&
        !w.terminating &&
        w.loadedSessionId !== null &&
        !w.inFlightPrompt &&
        w.subscribers.size === 0 &&
        !w.hasActiveBackgroundWork({ force: true })
      ) {
        idleLoaded.push(w);
      }
    }
    if (idleLoaded.length <= maxIdleSessionWorkers) return;
    idleLoaded.sort((a, b) => (a.lastUsedAtMs || 0) - (b.lastUsedAtMs || 0));
    const excess = idleLoaded.length - maxIdleSessionWorkers;
    for (let i = 0; i < excess; i += 1) {
      idleLoaded[i].terminate('lru_idle_evict').catch(() => {});
    }
  };

  const removeFromIdle = (worker) => {
    const list = idleWorkersByDir.get(worker.appDataDir);
    if (!list) return;
    const idx = list.indexOf(worker);
    if (idx !== -1) list.splice(idx, 1);
  };

  const addToIdle = (worker) => {
    if (isShuttingDown || worker.exited || worker.loadedSessionId !== null) return;
    let list = idleWorkersByDir.get(worker.appDataDir);
    if (!list) {
      list = [];
      idleWorkersByDir.set(worker.appDataDir, list);
    }
    if (!list.includes(worker)) {
      list.push(worker);
    }
    worker.armIdleTimer();
  };

  const spawnWorker = (appDataDir, { spawnCwd = '' } = {}) => {
    const worker = new AcpWorker({
      bin,
      appDataDir,
      spawnCwd,
      idleTtlMs,
      getPermissionPolicy: resolvedGetPolicy,
      detectBackgroundActivity: resolvedDetectBg,
      onLoopWarning,
      onLog: appendAudit,
      onStateChange,
      onActivity,
      onWorkerExit: (w, { failureRecord }) => {
        allWorkers.delete(w);
        removeFromIdle(w);
        if (w.loadedSessionId) {
          const k = sessionKey(w.appDataDir, w.loadedSessionId);
          if (workersBySession.get(k) === w) {
            workersBySession.delete(k);
          }
          if (failureRecord) {
            recentFailures.set(w.loadedSessionId, failureRecord);
            onTurnEvent?.({
              type: 'turn_error',
              sessionId: w.loadedSessionId,
              detail: failureRecord.stderrTail || '',
            });
          }
          try {
            onWorkerSessionExit?.({
              sessionId: w.loadedSessionId,
              surface: w.surface,
              workspacePath: w.workspacePath || '',
            });
          } catch {}
          onStateChange?.('worker_exit', { sessionId: w.loadedSessionId });
        }
      },
    });
    allWorkers.add(worker);
    return worker;
  };

  const peekAliveIdleWorker = (appDataDir) => {
    const list = idleWorkersByDir.get(appDataDir);
    if (!list) return null;
    const expectedPolicy = resolvedGetPolicy();
    while (list.length > 0) {
      const candidate = list[list.length - 1];
      if (!candidate.exited && !candidate.terminating && candidate.loadedSessionId === null) {
        if (candidate.spawnedPermissionPolicy !== expectedPolicy) {
          list.pop();
          candidate.terminate('policy_changed').catch(() => {});
          continue;
        }
        return candidate;
      }
      list.pop();
    }
    return null;
  };

  const popAliveIdleWorker = (appDataDir, desiredSpawnCwd = null) => {
    const list = idleWorkersByDir.get(appDataDir);
    if (!list) return null;
    const expectedPolicy = resolvedGetPolicy();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const candidate = list[i];
      if (candidate.exited || candidate.terminating || candidate.loadedSessionId !== null) {
        list.splice(i, 1);
        continue;
      }
      if (candidate.spawnedPermissionPolicy !== expectedPolicy) {
        list.splice(i, 1);
        candidate.disarmIdleTimer();
        candidate.terminate('policy_changed').catch(() => {});
        continue;
      }
      if (desiredSpawnCwd && candidate.spawnCwd !== desiredSpawnCwd) {
        continue;
      }
      list.splice(i, 1);
      candidate.disarmIdleTimer();
      return candidate;
    }
    return null;
  };

  const acquireInitializedWorker = async (appDataDir, { cwd = '' } = {}) => {
    const desiredSpawnCwd = cwd ? resolveWorkerSpawnCwd(cwd) : null;
    let worker = popAliveIdleWorker(appDataDir, desiredSpawnCwd);
    if (!worker) {
      worker = spawnWorker(appDataDir, { spawnCwd: desiredSpawnCwd || '' });
    }
    const initResult = await worker.ensureInitialized(lastInitParamsByDir.get(appDataDir));
    lastInitResultByDir.set(appDataDir, initResult);
    return worker;
  };

  const findAnyAliveWorkerForDir = (appDataDir) => {
    const idle = peekAliveIdleWorker(appDataDir);
    if (idle) return idle;
    for (const w of allWorkers) {
      if (w.appDataDir === appDataDir && !w.exited && !w.terminating) {
        return w;
      }
    }
    return null;
  };

  const replySuccess = (peer, id, result) => {
    if (id === undefined || id === null || peer.closed) return;
    peer.sendText(JSON.stringify({ jsonrpc: '2.0', id, result }));
  };

  const replyError = (peer, id, code, message, rawError = null) => {
    if (id === undefined || id === null || peer.closed) return;
    peer.sendText(JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: rawError || { code, message },
    }));
  };

  const attachPeer = (wsPeer, { appDataDir = 'antigravity' } = {}) => {
    wsPeer.on('error', () => {});
    const surface = surfaceFromAppDataDir(appDataDir);
    let detached = false;
    let currentWorker = null;
    let chain = Promise.resolve();

    const switchSubscriber = (nextWorker) => {
      if (detached || wsPeer.closed) {
        nextWorker?.armIdleTimer();
        return;
      }
      if (currentWorker && currentWorker !== nextWorker) {
        currentWorker.unsubscribe(wsPeer);
        enforceIdleSessionWorkerCap();
      }
      currentWorker = nextWorker;
      if (nextWorker) {
        nextWorker.subscribe(wsPeer);
      }
    };

    const handleQueuedMessage = async (rawLine) => {
      if (detached || wsPeer.closed) return;
      const activeInit = currentWorker?.initResult || lastInitResultByDir.get(appDataDir) || null;
      const promptCaps = activeInit?.agentCapabilities?.promptCapabilities
        || activeInit?.agentCapabilities?.prompt_capabilities
        || {};
      const enableMultimodalResources = Boolean(promptCaps.audio);
      const allowMediaOnlyPrompts = isVersionAtLeast(activeInit?.agentInfo?.version, [1, 6, 1]);
      const msg = rewriteInboundAcpMessage(rawLine, {
        handoffStore, stateDir, enableMultimodalResources, allowMediaOnlyPrompts,
        embedded: promptCaps.embeddedContext !== false && promptCaps.embedded_context !== false,
      });
      if (!msg || typeof msg !== 'object') return;

      const method = msg.method;
      if (!method) return;

      // Notification without id
      if (msg.id === undefined || msg.id === null) {
        if (currentWorker && !currentWorker.exited) {
          currentWorker.sendRawNotification(method, msg.params);
        }
        return;
      }

      if (method === 'initialize') {
        lastInitParamsByDir.set(appDataDir, msg.params);
        const cachedInit = lastInitResultByDir.get(appDataDir);
        if (cachedInit && findAnyAliveWorkerForDir(appDataDir)) {
          replySuccess(wsPeer, msg.id, cachedInit);
          return;
        }
        let worker = peekAliveIdleWorker(appDataDir);
        const createdNew = !worker;
        if (!worker) {
          worker = spawnWorker(appDataDir);
          addToIdle(worker);
        }
        try {
          const result = await worker.ensureInitialized(msg.params);
          lastInitResultByDir.set(appDataDir, result);
          replySuccess(wsPeer, msg.id, result);
        } catch (err) {
          if (createdNew) removeFromIdle(worker);
          replyError(wsPeer, msg.id, -32000, err.message || 'Initialize failed');
        }
        return;
      }

      if (method === 'session/new') {
        let worker;
        try {
          const requestedCwd = decodeWorkspacePath(msg.params?.cwd || '');
          worker = await acquireInitializedWorker(appDataDir, { cwd: requestedCwd });
          const { result, error } = await worker.call('session/new', msg.params);
          if (error) {
            addToIdle(worker);
            replyError(wsPeer, msg.id, error.code || -32000, error.message || 'session/new failed', error);
            return;
          }
          if (result?.sessionId) {
            captureModelOptions(result.configOptions);
            // Apply configured or Desktop-synced default model on newly created sessions
            const explicitModel = String(resolvedGetDefaultModel() || '').trim();
            const explicitLevel = String(resolvedGetDefaultThoughtLevel() || '').trim();
            const desiredTarget = explicitModel
              ? parseModelLabelWithEffort(explicitModel)
              : (surface === 'desktop' ? resolveDesktopDefaultModel({ homeDir }) : null);
            const matchedModel = desiredTarget
              ? matchModelConfigOption(result.configOptions, desiredTarget, explicitLevel)
              : null;
            if (matchedModel) {
              if (matchedModel.modelValue && matchedModel.modelValue !== matchedModel.currentModelValue) {
                try {
                  const setRes = await worker.call('session/set_config_option', {
                    sessionId: result.sessionId,
                    configId: 'model',
                    value: matchedModel.modelValue,
                  });
                  if (!setRes.error && Array.isArray(setRes.result?.configOptions) && setRes.result.configOptions.length > 0) {
                    result.configOptions = setRes.result.configOptions;
                    captureModelOptions(result.configOptions);
                  }
                  if (!setRes.error && result.models && typeof result.models === 'object') {
                    result.models.currentModelId = matchedModel.modelValue;
                  }
                  appendAudit('session_default_model_applied', {
                    surface,
                    sessionId: result.sessionId,
                    pid: worker.pid,
                    detail: `${matchedModel.currentModelValue || 'default'} -> ${matchedModel.modelValue} (${explicitModel ? 'config' : 'desktop'})`,
                  });
                } catch {}
              }
              if (matchedModel.thoughtLevel) {
                const tlOpt = Array.isArray(result.configOptions)
                  ? result.configOptions.find((o) => o && (o.id === 'thought_level' || o.category === 'thought_level'))
                  : null;
                const tlValues = Array.isArray(tlOpt?.options) ? tlOpt.options.map((o) => String(o?.value || '')) : [];
                if (tlValues.includes(matchedModel.thoughtLevel) && String(tlOpt?.currentValue || '') !== matchedModel.thoughtLevel) {
                  try {
                    const tlRes = await worker.call('session/set_config_option', {
                      sessionId: result.sessionId,
                      configId: 'thought_level',
                      value: matchedModel.thoughtLevel,
                    });
                    if (!tlRes.error && Array.isArray(tlRes.result?.configOptions) && tlRes.result.configOptions.length > 0) {
                      result.configOptions = tlRes.result.configOptions;
                    }
                  } catch {}
                }
              }
            }
            worker.loadedSessionId = result.sessionId;
            worker.workspacePath = decodeWorkspacePath(msg.params?.cwd || result?.cwd || '');
            worker.additionalDirectories = normalizeAdditionalDirectories(msg.params?.additionalDirectories, worker.workspacePath);
            worker.createdAtMs = Date.now();
            worker.lastLoadResult = result;
            workersBySession.set(sessionKey(appDataDir, result.sessionId), worker);
            switchSubscriber(worker);
            appendAudit('session_new', { surface, sessionId: result.sessionId, pid: worker.pid });
            onStateChange?.('session_new', { sessionId: result.sessionId });
          } else {
            addToIdle(worker);
          }
          replySuccess(wsPeer, msg.id, result);
        } catch (err) {
          replyError(wsPeer, msg.id, -32000, err.message || 'session/new failed');
        }
        return;
      }

      if (method === 'session/load' || method === 'session/resume') {
        const sessionId = msg.params?.sessionId;
        if (!sessionId) {
          replyError(wsPeer, msg.id, -32602, 'Missing sessionId');
          return;
        }
        const key = sessionKey(appDataDir, sessionId);
        const existing = workersBySession.get(key);
        if (existing && !existing.exited && existing.loadedSessionId === sessionId) {
          switchSubscriber(existing);
          appendAudit('session_reattach', {
            surface,
            sessionId,
            pid: existing.pid,
            detail: existing.inFlightPrompt ? 'in_flight' : 'warm',
          });
          replySuccess(wsPeer, msg.id, existing.lastLoadResult || { sessionId });
          for (const pendingMsg of [existing.pendingPermission, existing.pendingElicitation]) {
            if (!pendingMsg) continue;
            const pendingFrame = JSON.stringify(pendingMsg);
            const resendTimer = setTimeout(() => {
              const stillPending = (
                (existing.pendingPermission && String(existing.pendingPermission.id) === String(pendingMsg.id)) ||
                (existing.pendingElicitation && String(existing.pendingElicitation.id) === String(pendingMsg.id))
              );
              if (!detached && !wsPeer.closed && currentWorker === existing && stillPending) {
                wsPeer.sendText(pendingFrame);
              }
            }, 60);
            resendTimer.unref?.();
          }
          return;
        }

        try {
          const requestedCwd = decodeWorkspacePath(msg.params?.cwd || '');
          const worker = await acquireInitializedWorker(appDataDir, { cwd: requestedCwd });
          const supportsResume = Boolean(
            worker.initResult?.agentCapabilities?.sessionCapabilities?.resume ||
            worker.initResult?.agentCapabilities?.session_capabilities?.resume,
          );
          let callMethod = (method === 'session/resume' && supportsResume) ? 'session/resume' : 'session/load';
          let rpcRes = await worker.call(callMethod, msg.params);
          if (rpcRes.error && callMethod === 'session/resume') {
            callMethod = 'session/load';
            rpcRes = await worker.call('session/load', msg.params);
          }
          const { result, error } = rpcRes;
          if (error) {
            addToIdle(worker);
            replyError(wsPeer, msg.id, error.code || -32000, error.message || `${callMethod} failed`, error);
            return;
          }
          captureModelOptions(result?.configOptions);
          worker.loadedSessionId = sessionId;
          if (msg.params?.cwd) {
            worker.workspacePath = decodeWorkspacePath(msg.params.cwd);
          }
          if (Array.isArray(msg.params?.additionalDirectories) && msg.params.additionalDirectories.length > 0) {
            worker.additionalDirectories = normalizeAdditionalDirectories(msg.params.additionalDirectories, worker.workspacePath);
          }
          if (!worker.createdAtMs) {
            worker.createdAtMs = Date.now();
          }
          worker.lastLoadResult = result || { sessionId };
          workersBySession.set(key, worker);
          switchSubscriber(worker);
          appendAudit(callMethod === 'session/resume' ? 'session_resume' : 'session_load', { surface, sessionId, pid: worker.pid });
          replySuccess(wsPeer, msg.id, result || { sessionId });
        } catch (err) {
          replyError(wsPeer, msg.id, -32000, err.message || `${method} failed`);
        }
        return;
      }

      if (method === 'session/fork') {
        const sourceSessionId = msg.params?.sessionId;
        if (!sourceSessionId) {
          replyError(wsPeer, msg.id, -32602, 'Missing sessionId');
          return;
        }
        try {
          const existingSource = workersBySession.get(sessionKey(appDataDir, sourceSessionId));
          const requestedCwd = decodeWorkspacePath(msg.params?.cwd || existingSource?.workspacePath || '');
          const worker = await acquireInitializedWorker(appDataDir, { cwd: requestedCwd });
          const { result, error } = await worker.call('session/fork', msg.params);
          if (error) {
            addToIdle(worker);
            replyError(wsPeer, msg.id, error.code || -32000, error.message || 'session/fork failed', error);
            return;
          }
          if (result?.sessionId) {
            worker.loadedSessionId = result.sessionId;
            worker.workspacePath = decodeWorkspacePath(msg.params?.cwd || result?.cwd || requestedCwd || '');
            worker.createdAtMs = Date.now();
            worker.lastLoadResult = result;
            workersBySession.set(sessionKey(appDataDir, result.sessionId), worker);
            switchSubscriber(worker);
            const forkMsgId = msg.params?._meta?.jetbrains?.air?.fork?.messageId;
            appendAudit('session_fork', {
              surface,
              sessionId: result.sessionId,
              pid: worker.pid,
              detail: forkMsgId ? `from:${sourceSessionId}@${forkMsgId}` : `from:${sourceSessionId}`,
            });
            onStateChange?.('session_fork', {
              sessionId: result.sessionId,
              sourceSessionId,
            });
          } else {
            addToIdle(worker);
          }
          replySuccess(wsPeer, msg.id, result);
        } catch (err) {
          replyError(wsPeer, msg.id, -32000, err.message || 'session/fork failed');
        }
        return;
      }

      if (method === 'session/prompt') {
        const sessionId = msg.params?.sessionId || currentWorker?.loadedSessionId;
        if (!sessionId) {
          replyError(wsPeer, msg.id, -32602, 'Missing sessionId');
          return;
        }
        const key = sessionKey(appDataDir, sessionId);
        let worker = workersBySession.get(key);
        const prevWorkspacePath = worker?.workspacePath || '';
        if (
          worker &&
          !worker.exited &&
          !worker.inFlightPrompt &&
          worker.spawnedPermissionPolicy !== resolvedGetPolicy() &&
          !worker.hasActiveBackgroundWork({ force: true })
        ) {
          workersBySession.delete(key);
          if (currentWorker === worker) {
            currentWorker.unsubscribe(wsPeer);
            currentWorker = null;
          }
          worker.terminate('policy_changed').catch(() => {});
          worker = null;
        }
        if (!worker || worker.exited) {
          try {
            worker = await acquireInitializedWorker(appDataDir, { cwd: prevWorkspacePath });
            worker.loadedSessionId = sessionId;
            if (prevWorkspacePath) {
              worker.workspacePath = prevWorkspacePath;
            }
            workersBySession.set(key, worker);
          } catch (err) {
            replyError(wsPeer, msg.id, -32000, err.message || 'Failed to acquire worker for prompt');
            return;
          }
        }

        if (detached || wsPeer.closed) { worker.armIdleTimer(); return; }
        if (worker.spawnedPermissionPolicy !== resolvedGetPolicy()) {
          replyError(wsPeer, msg.id, -32002, 'Permission policy changed. Wait for background work and reconnect.');
          return;
        }
        const { clientMessageId, steer, forwardParams } = extractAndStripClientMessageId(msg.params);
        const promptFingerprint = computePromptFingerprint(forwardParams?.prompt);

        if (worker.inFlightPrompt) {
          const sameClientMsg = Boolean(clientMessageId && worker.inFlightPrompt.clientMessageId === clientMessageId);
          const sameFingerprint = Boolean(promptFingerprint && worker.inFlightPrompt.promptFingerprint === promptFingerprint);
          if (sameClientMsg || (sameFingerprint && !(clientMessageId && worker.inFlightPrompt.clientMessageId))) {
            switchSubscriber(worker);
            if (!Array.isArray(worker.inFlightPrompt.waiters)) {
              worker.inFlightPrompt.waiters = [];
            }
            worker.inFlightPrompt.waiters.push({ wsPeer, rpcId: msg.id });
            if (clientMessageId) {
              recordAcceptedClientMessage(sessionId, clientMessageId);
              sendPromptAcceptedNotification(wsPeer, sessionId, clientMessageId, 'acp');
            }
            appendAudit('prompt_coalesced', {
              surface,
              sessionId,
              pid: worker.pid,
              detail: sameClientMsg ? `client_msg:${clientMessageId}` : 'fingerprint',
            });
            return;
          }
          if (steer) {
            switchSubscriber(worker);
            worker.inFlightPrompt.updatedAtMs = Date.now();
            if (clientMessageId) {
              recordAcceptedClientMessage(sessionId, clientMessageId);
              sendPromptAcceptedNotification(wsPeer, sessionId, clientMessageId, 'acp');
            }
            appendAudit('prompt_steered', {
              surface,
              sessionId,
              pid: worker.pid,
              detail: clientMessageId ? `client_msg:${clientMessageId}` : 'live_steer',
            });
            onStateChange?.('prompt_steered', { sessionId });
            worker.call('session/prompt', forwardParams).then(
              ({ result, error }) => {
                const turnUsage = extractTurnUsagePayload(result);
                if (turnUsage) worker.lastTurnUsage = turnUsage;
                if (error) {
                  replyError(wsPeer, msg.id, error.code || -32000, error.message || 'Steer failed', error);
                } else {
                  if (clientMessageId) {
                    recordCompletedClientMessage(sessionId, clientMessageId, result);
                  }
                  replySuccess(wsPeer, msg.id, result || { stopReason: 'steered' });
                }
              },
              (err) => {
                replyError(wsPeer, msg.id, -32001, err?.message || 'ACP worker terminated while steering');
              },
            );
            return;
          }
          replyError(wsPeer, msg.id, -32000, 'Another prompt is already running for this session');
          return;
        }

        const priorClientMsg = lookupRecentClientMessage(sessionId, clientMessageId);
        if (priorClientMsg) {
          if (clientMessageId) {
            recordAcceptedClientMessage(sessionId, clientMessageId);
            sendPromptAcceptedNotification(wsPeer, sessionId, clientMessageId, 'acp');
          }
          appendAudit('prompt_deduped', {
            surface,
            sessionId,
            pid: worker.pid,
            detail: `client_msg:${clientMessageId}`,
          });
          replySuccess(wsPeer, msg.id, priorClientMsg.result || { stopReason: 'end_turn', deduplicated: true });
          return;
        }

        const sameLastFingerprint = Boolean(
          promptFingerprint && worker.lastCompletedPrompt?.fingerprint === promptFingerprint,
        );
        const lastElapsedMs = Date.now() - (worker.lastCompletedPrompt?.completedAtMs || 0);
        const hasDistinctClientMsgId = Boolean(
          clientMessageId &&
          worker.lastCompletedPrompt?.clientMessageId &&
          worker.lastCompletedPrompt.clientMessageId !== clientMessageId,
        );
        const fingerprintCooldownMs = hasDistinctClientMsgId
          ? 0
          : DUPLICATE_PROMPT_COOLDOWN_MS;
        if (sameLastFingerprint && lastElapsedMs < fingerprintCooldownMs) {
          appendAudit('prompt_deduped', {
            surface,
            sessionId,
            pid: worker.pid,
            detail: hasDistinctClientMsgId ? 'rapid_repeat' : 'fingerprint',
          });
          replySuccess(wsPeer, msg.id, worker.lastCompletedPrompt.result || { stopReason: 'end_turn', deduplicated: true });
          return;
        }

        switchSubscriber(worker);
        recentFailures.delete(sessionId);
        worker.wasCancelled = false;
        const startedAtMs = Date.now();
        const promptWaiters = [{ wsPeer, rpcId: msg.id }];
        worker.inFlightPrompt = {
          startedAtMs,
          updatedAtMs: startedAtMs,
          clientMessageId,
          promptFingerprint,
          waiters: promptWaiters,
          partialAssistantText: '',
          toolCallCount: 0,
          autoApprovedCount: 0,
          lastToolSignature: '',
          consecutiveSameToolCount: 0,
          loopWarning: false,
          loopWarningReason: '',
          planEntries: [],
          phase: 'thinking',
          phaseStartedAtMs: startedAtMs,
          thinkingDurationMs: 0,
        };
        worker.activeTool = '';
        worker.disarmIdleTimer();
        if (clientMessageId) {
          recordAcceptedClientMessage(sessionId, clientMessageId);
          sendPromptAcceptedNotification(wsPeer, sessionId, clientMessageId, 'acp');
        }
        appendAudit('prompt_start', { surface, sessionId, pid: worker.pid });
        onStateChange?.('prompt_started', { sessionId });

        const firstPromptText = Array.isArray(forwardParams?.prompt)
          ? (forwardParams.prompt.find((b) => b?.type === 'text' && typeof b.text === 'string')?.text || '')
          : '';

        // Do NOT block the peer setup/control queue while prompt executes; cancel and permission replies must pass freely.
        worker.call('session/prompt', forwardParams).then(
          ({ result, error }) => {
            const waiters = worker.inFlightPrompt?.waiters || promptWaiters;
            worker.inFlightPrompt = null;
            worker.activeTool = '';
            worker.pendingPermission = null;
            worker.pendingElicitation = null;
            worker.lastUsedAtMs = Date.now();
            worker.armIdleTimer();
            enforceIdleSessionWorkerCap();
            appendAudit('prompt_done', {
              surface,
              sessionId,
              pid: worker.pid,
              detail: error ? (error.message || 'rpc_error') : (result?.stopReason || 'end_turn'),
            });
            if (error) {
              for (const waiter of waiters) {
                replyError(waiter.wsPeer, waiter.rpcId, error.code || -32000, error.message || 'Prompt failed', error);
              }
              onTurnEvent?.({
                type: 'turn_error',
                sessionId,
                detail: error.message || 'Prompt failed',
              });
            } else {
              const turnUsage = extractTurnUsagePayload(result);
              if (turnUsage) {
                worker.lastTurnUsage = turnUsage;
              }
              if (!worker.wasCancelled) {
                if (clientMessageId) {
                  recordCompletedClientMessage(sessionId, clientMessageId, result);
                }
                if (promptFingerprint) {
                  worker.lastCompletedPrompt = {
                    clientMessageId,
                    fingerprint: promptFingerprint,
                    completedAtMs: Date.now(),
                    result,
                  };
                }
              }
              for (const waiter of waiters) {
                replySuccess(waiter.wsPeer, waiter.rpcId, result);
              }
              onTurnEvent?.({
                type: 'turn_done',
                sessionId,
                detail: firstPromptText.slice(0, 120),
              });
              if (surface === 'desktop') {
                try {
                  onMobileTurnCompleted?.({
                    sessionId,
                    surface,
                    workspacePath: worker.workspacePath || '',
                    prompt: firstPromptText,
                  });
                } catch {}
              }
            }
            onStateChange?.('prompt_completed', { sessionId });
          },
          (err) => {
            const waiters = worker.inFlightPrompt?.waiters || promptWaiters;
            worker.inFlightPrompt = null;
            worker.activeTool = '';
            worker.pendingPermission = null;
            worker.pendingElicitation = null;
            appendAudit('prompt_crashed', {
              surface,
              sessionId,
              pid: worker.pid,
              detail: err?.message || 'worker_terminated',
            });
            for (const waiter of waiters) {
              replyError(waiter.wsPeer, waiter.rpcId, -32001, err?.message || 'ACP worker terminated unexpectedly');
            }
            onTurnEvent?.({
              type: 'turn_error',
              sessionId,
              detail: err?.message || 'ACP worker terminated unexpectedly',
            });
            onStateChange?.('prompt_completed', { sessionId });
          },
        );
        return;
      }

      // session/list, session/set_mode, session/set_config_option, or other JSON-RPC requests
      const targetSid = msg.params?.sessionId;
      let targetWorker = targetSid ? workersBySession.get(sessionKey(appDataDir, targetSid)) : null;
      let borrowedIdle = false;
      if (!targetWorker || targetWorker.exited) {
        if (currentWorker && !currentWorker.exited) {
          targetWorker = currentWorker;
        } else {
          targetWorker = popAliveIdleWorker(appDataDir);
          if (!targetWorker) {
            try {
              targetWorker = await acquireInitializedWorker(appDataDir);
            } catch (err) {
              replyError(wsPeer, msg.id, -32000, err.message || 'ACP worker unavailable');
              return;
            }
          }
          borrowedIdle = true;
        }
      }

      try {
        const { result, error } = await targetWorker.call(method, msg.params);
        if (borrowedIdle && targetWorker.loadedSessionId === null) {
          addToIdle(targetWorker);
        }
        if (error) {
          replyError(wsPeer, msg.id, error.code || -32000, error.message || `${method} failed`, error);
        } else {
          if (targetWorker.loadedSessionId && result) {
            if (method === 'session/set_config_option' && Array.isArray(result.configOptions)) {
              targetWorker.lastLoadResult = {
                ...(targetWorker.lastLoadResult || { sessionId: targetWorker.loadedSessionId }),
                configOptions: result.configOptions,
              };
            } else if (method === 'session/set_mode') {
              const nextModeId = result.currentModeId || msg.params?.modeId;
              if (nextModeId) {
                const prev = targetWorker.lastLoadResult || { sessionId: targetWorker.loadedSessionId };
                targetWorker.lastLoadResult = {
                  ...prev,
                  modes: prev.modes
                    ? { ...prev.modes, currentModeId: nextModeId }
                    : { currentModeId: nextModeId, availableModes: [] },
                };
              }
            }
          }
          replySuccess(wsPeer, msg.id, result);
        }
      } catch (err) {
        replyError(wsPeer, msg.id, -32000, err.message || `${method} failed`);
      }
    };

    wsPeer.on('error', () => {});
    wsPeer.on('text', (text) => {
      const lines = text.split('\n');
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        // 1. Client JSON-RPC response (e.g. permission approval): route exclusively to the attached session worker.
        if (parsed && parsed.id !== undefined && parsed.id !== null && !parsed.method) {
          if (currentWorker && !currentWorker.exited) {
            currentWorker.sendClientResponse(parsed);
          }
          continue;
        }

        // 2. session/cancel: dispatch immediately so it can interrupt an in-flight turn.
        if (parsed && parsed.method === 'session/cancel') {
          const sid = parsed.params?.sessionId;
          const target = sid ? workersBySession.get(sessionKey(appDataDir, sid)) : currentWorker;
          if (target && !target.exited) {
            target.wasCancelled = true;
            appendAudit('session_cancel', { surface, sessionId: sid || target.loadedSessionId, pid: target.pid });
            target.call('session/cancel', parsed.params).then(
              ({ result, error }) => {
                if (parsed.id !== undefined && parsed.id !== null) {
                  if (error) replyError(wsPeer, parsed.id, error.code || -32000, error.message || 'Cancel failed', error);
                  else replySuccess(wsPeer, parsed.id, result ?? { cancelled: true });
                }
              },
              (err) => {
                if (parsed.id !== undefined && parsed.id !== null) {
                  replyError(wsPeer, parsed.id, -32000, err?.message || 'Cancel failed');
                }
              },
            );
          } else if (parsed.id !== undefined && parsed.id !== null) {
            replySuccess(wsPeer, parsed.id, { cancelled: false });
          }
          continue;
        }

        // 3. Serialize setup / load / prompt initiation strictly in arrival order per WebSocket.
        chain = chain
          .then(() => {
            const sid = parsed?.params?.sessionId;
            if (sid && ['session/load', 'session/resume', 'session/prompt'].includes(parsed.method)) {
              return serializeSession(sessionKey(appDataDir, sid), () => handleQueuedMessage(parsed));
            }
            return handleQueuedMessage(parsed);
          })
          .catch(() => {});
      }
    });

    wsPeer.on('close', () => {
      detached = true;
      if (currentWorker) {
        const sid = currentWorker.loadedSessionId;
        const pid = currentWorker.pid;
        const inFlight = Boolean(currentWorker.inFlightPrompt);
        currentWorker.unsubscribe(wsPeer);
        currentWorker = null;
        enforceIdleSessionWorkerCap();
        appendAudit('ws_close', {
          surface,
          sessionId: sid,
          pid,
          detail: inFlight ? 'detached_while_running' : 'detached_idle',
        });
      }
    });

    return () => {
      detached = true;
      if (currentWorker) {
        currentWorker.unsubscribe(wsPeer);
        currentWorker = null;
      }
    };
  };

  const getSessionStates = () => {
    const out = {};
    for (const [sessionId, failure] of recentFailures.entries()) {
      out[sessionId] = {
        inFlight: false,
        status: 'error',
        activeTool: '',
        startedAtMs: failure.atMs,
        updatedAtMs: failure.atMs,
        partialAssistantText: '',
        lastFailure: failure,
      };
    }
    for (const worker of allWorkers) {
      if (worker.exited || !worker.loadedSessionId) continue;
      const inFlight = worker.inFlightPrompt;
      const bg = !inFlight ? worker.probeBackgroundActivity() : { active: false, reason: '' };
      out[worker.loadedSessionId] = {
        inFlight: Boolean(inFlight),
        backgroundActive: Boolean(bg.active),
        status: (worker.pendingPermission || worker.pendingElicitation) ? 'question' : (inFlight ? 'running' : 'warm'),
        surface: worker.surface,
        workspacePath: worker.workspacePath || '',
        ...(Array.isArray(worker.additionalDirectories) && worker.additionalDirectories.length > 0
          ? { additionalDirectories: worker.additionalDirectories }
          : {}),
        createdAtMs: worker.createdAtMs || 0,
        activeTool: worker.activeTool || '',
        startedAtMs: inFlight?.startedAtMs || 0,
        updatedAtMs: inFlight?.updatedAtMs || 0,
        partialAssistantText: inFlight?.partialAssistantText || '',
        inFlightClientMessageId: inFlight?.clientMessageId || null,
        acceptedClientMessageIds: getAcceptedClientMessageIds(worker.loadedSessionId),
        pendingPermission: worker.pendingPermission || null,
        pendingElicitation: worker.pendingElicitation || null,
        lastFailure: recentFailures.get(worker.loadedSessionId) || null,
        lastTurnUsage: worker.lastTurnUsage || null,
        turnTelemetry: inFlight
          ? {
            toolCallCount: inFlight.toolCallCount || 0,
            autoApprovedCount: inFlight.autoApprovedCount || 0,
            elapsedSec: Math.max(0, Math.floor((Date.now() - (inFlight.startedAtMs || Date.now())) / 1000)),
            consecutiveSameToolCount: inFlight.consecutiveSameToolCount || 0,
            loopWarning: Boolean(inFlight.loopWarning),
            loopWarningReason: inFlight.loopWarningReason || '',
            activePhase: inFlight.phase || 'thinking',
            activePhaseStartedAtMs: inFlight.phaseStartedAtMs || inFlight.startedAtMs || 0,
            planEntries: Array.isArray(inFlight.planEntries) ? inFlight.planEntries : [],
          }
          : null,
      };
    }
    for (const [sid] of acceptedClientMessagesBySession.entries()) {
      const ids = getAcceptedClientMessageIds(sid);
      if (ids.length === 0) continue;
      if (out[sid]) {
        if (!Array.isArray(out[sid].acceptedClientMessageIds) || out[sid].acceptedClientMessageIds.length === 0) {
          out[sid].acceptedClientMessageIds = ids;
        }
      } else {
        out[sid] = {
          inFlight: false,
          status: 'done',
          activeTool: '',
          startedAtMs: 0,
          updatedAtMs: 0,
          partialAssistantText: '',
          inFlightClientMessageId: null,
          acceptedClientMessageIds: ids,
        };
      }
    }
    return out;
  };

  const getSubscriberCount = () => {
    let count = 0;
    for (const worker of allWorkers) {
      if (worker.exited || worker.terminating) continue;
      for (const peer of worker.subscribers) {
        if (!peer.closed) count += 1;
      }
    }
    return count;
  };

  const recycleIdleWorkersForPolicyChange = async () => {
    await terminateIdleWorkers();
  };

  const getRuntimeStats = () => {
    let activeWorkers = 0;
    const inFlightSessionIds = [];
    const backgroundSessionIds = [];
    for (const worker of allWorkers) {
      if (worker.exited || worker.terminating) continue;
      activeWorkers += 1;
      if (worker.inFlightPrompt || worker.pendingRpc.size) {
        inFlightSessionIds.push(worker.loadedSessionId || 'pending');
      } else if (worker.hasActiveBackgroundWork()) {
        backgroundSessionIds.push(worker.loadedSessionId || 'pending');
      }
    }
    return {
      activeWorkers,
      inFlightCount: inFlightSessionIds.length,
      inFlightSessionIds,
      backgroundTaskCount: backgroundSessionIds.length,
      backgroundSessionIds,
      busyCount: inFlightSessionIds.length + backgroundSessionIds.length,
    };
  };

  const getActiveWorkerSessionIds = () => {
    const ids = new Set();
    for (const worker of allWorkers) {
      if (!worker.exited && !worker.terminating && worker.loadedSessionId) {
        ids.add(worker.loadedSessionId);
      }
    }
    return ids;
  };

  const terminateIdleWorkers = async () => {
    const targets = [];
    for (const worker of allWorkers) {
      if (!worker.exited && !worker.terminating && !worker.inFlightPrompt && !worker.hasActiveBackgroundWork({ force: true })) {
        targets.push(worker);
      }
    }
    await Promise.all(targets.map((w) => w.terminate('desktop_sync_flush').catch(() => {})));
  };

  const shutdown = async () => {
    isShuttingDown = true;
    const workers = Array.from(allWorkers);
    await Promise.all(workers.map((w) => w.terminate('manager_shutdown')));
    allWorkers.clear();
    workersBySession.clear();
    idleWorkersByDir.clear();
  };

  const getCapabilitiesSummary = () => {
    const init = lastInitResultByDir.get('antigravity') || null;
    const caps = init?.agentCapabilities || {};
    const sessionCaps = caps.sessionCapabilities || caps.session_capabilities || {};
    const promptCaps = caps.promptCapabilities || caps.prompt_capabilities || {};
    const antigravityMeta = caps?._meta?.antigravity || {};
    return {
      agyVersion: init?.agentInfo?.version || null,
      supportsFork: Boolean(sessionCaps.fork),
      supportsMessageFork: Boolean(sessionCaps.fork),
      supportsResume: Boolean(sessionCaps.resume),
      supportsAutoReview: Boolean(antigravityMeta.autoReview),
      supportsTurnUsage: Boolean(antigravityMeta.turnUsage),
      supportsSteer: true,
      supportsAudioPrompt: Boolean(promptCaps.audio),
      supportsMultimodalResources: Boolean(promptCaps.audio && promptCaps.embeddedContext !== false),
      supportsAdditionalDirectories: Boolean(sessionCaps.additionalDirectories),
      maxInlineMediaBytes: MAX_INLINE_ACP_MEDIA_BYTES,
      availableModels: cachedModelOptions,
    };
  };

  return {
    attachPeer,
    getSessionStates,
    getRuntimeStats,
    getCapabilitiesSummary,
    getSubscriberCount,
    getActiveWorkerSessionIds,
    terminateIdleWorkers,
    recycleIdleWorkersForPolicyChange,
    shutdown,
  };
}

/**
 * Compatibility helper for standalone WebSocket-to-ACP bridging outside shared server manager.
 */
export async function bridgeWebSocketToAcp(wsPeer, { agyBin, appDataDir = 'antigravity', handoffStore, onActivity, stateDir } = {}) {
  const manager = createAcpSessionManager({ agyBin, stateDir, handoffStore, onActivity });
  const detach = manager.attachPeer(wsPeer, { appDataDir });
  return async () => {
    detach();
    await manager.shutdown();
  };
}

/**
 * Spawn a fast one-shot `agy acp` process to allocate a new persistent CLI session bound to `cwd`
 * (zero model tokens consumed).
 */
export async function createHeadlessAcpSession({ cwd, agyBin, appDataDir = 'antigravity', timeoutMs = 10000 } = {}) {
  const proxy = await resolveIsolatedProxy({ allowEphemeral: true });
  const env = childProxyEnv(proxy);

  const bin = resolveAgyBinary(agyBin);
  const resolvedCwd = decodeWorkspacePath(cwd || os.homedir());
  const spawnCwd = resolveWorkerSpawnCwd(resolvedCwd);

  return new Promise((resolve, reject) => {
    const child = spawn(
      bin,
      ['acp', '--app-data-dir', appDataDir, '--dangerously-skip-permissions'],
      { env, stdio: ['pipe', 'pipe', 'pipe'], ...(spawnCwd ? { cwd: spawnCwd } : {}) },
    );
    let buf = '';
    let stderr = '';
    let finished = false;
    let timer = null;

    const finish = async (err, value) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      try { if (child.exitCode === null) child.kill('SIGTERM'); } catch {}
      await proxy.cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    timer = setTimeout(() => {
      finish(new Error(`Timed out creating ACP session (${stderr.slice(0, 200)})`));
    }, timeoutMs);

    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => finish(err));
    child.on('exit', (code) => {
      if (!finished) {
        finish(new Error(`agy acp exited prematurely with code ${code}: ${stderr.slice(0, 200)}`));
      }
    });

    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(msg.error.message || 'ACP initialize failed'));
            return;
          }
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/new',
            params: { cwd: resolvedCwd, mcpServers: [] },
          }) + '\n');
        } else if (msg.id === 2) {
          if (msg.error) {
            finish(new Error(msg.error.message || 'ACP session/new failed'));
            return;
          }
          const result = msg.result || {};
          if (!result.sessionId) {
            finish(new Error('ACP session/new response missing sessionId'));
            return;
          }
          finish(null, {
            sessionId: result.sessionId,
            cwd: resolvedCwd,
            models: result.models || null,
            modes: result.modes || null,
            configOptions: result.configOptions || [],
          });
        }
      }
    });

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: 'ag-mobile-bridge', version: '0.1.0' },
      },
    }) + '\n');
  });
}
