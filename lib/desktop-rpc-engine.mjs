import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ATTACHMENT_FALLBACK_PROMPT,
  extractAndStripClientMessageId,
  isSafeReadOnlyToolCall,
  normalizeAdditionalDirectories,
  selectAllowPermissionOption,
} from './acp-hub.mjs';
import { resolveDesktopProjectForCwd } from './desktop-sync.mjs';

const SERVICE_PREFIX = 'exa.language_server_pb.LanguageServerService';
const PRODUCT_CONVERSATION_SERVICE_PREFIX = 'product.v1.ConversationService';
const HEALTH_CACHE_MS = 5_000;
const FAILURE_BACKOFF_MS = 10_000;
const MODELS_CACHE_MS = 120_000;
const SLASH_CACHE_MS = 120_000;
const ACTIVE_POLL_MS = 250;
const IDLE_EMPTY_POLL_THRESHOLD = 3;
const MIN_ACTIVE_GUARD_MS = 4_000;
const ACCEPTED_TTL_MS = 24 * 60 * 60 * 1000;
const ACCEPTED_MAX_PER_SESSION = 64;
const MAX_INLINE_MEDIA_BYTES = 64 * 1024 * 1024;
const OFFICE_DOC_EXTS = new Set(['.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.ods', '.odt', '.odp']);

const HIDDEN_SLASH_COMMANDS = new Set([
  'schedule', 'automation', 'browser', 'generative_ui', 'ui-extension',
  'plugin', 'migrate-workflows', 'agy-customizations', 'antigravity-guide',
]);

const TERMINAL_CASCADE_STATUSES = new Set([
  'CASCADE_RUN_STATUS_IDLE',
  'CASCADE_RUN_STATUS_ERROR',
  'CASCADE_RUN_STATUS_UNLOADED',
]);

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function toFileUri(absPath) {
  if (!absPath) return '';
  if (absPath.startsWith('file://')) return absPath;
  try {
    return pathToFileURL(path.resolve(absPath)).href;
  } catch {
    return '';
  }
}

/**
 * Build StartCascade payload dynamically mapped to the user's selected workspace project.
 * Antigravity Desktop language_server strictly requires `workspaceUris: []` whenever
 * `projectEnvConfig` is supplied; otherwise it returns invalid_argument (HTTP 400).
 */
export function buildStartCascadePayload({
  cwd,
  additionalDirectories = [],
  homeDir = os.homedir(),
  projectsDir,
  sourceSessionId = '',
} = {}) {
  const fileUri = toFileUri(cwd);
  const extraDirs = normalizeAdditionalDirectories(additionalDirectories, cwd);
  const extraUris = extraDirs.map(toFileUri).filter(Boolean);
  const allUris = [fileUri, ...extraUris].filter(Boolean);
  const proj = cwd
    ? resolveDesktopProjectForCwd(cwd, { homeDir, projectsDir })
    : { matched: false, projectId: '', projectName: '' };
  const base = {
    source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
    ...(sourceSessionId ? { baseTrajectoryIdentifier: { cascadeId: sourceSessionId } } : {}),
  };
  if (extraUris.length > 0) {
    return {
      primary: {
        ...base,
        ...(fileUri ? { workspaceFolderAbsoluteUri: fileUri } : {}),
        workspaceUris: allUris,
      },
      fallback: (proj.matched && proj.projectId)
        ? {
          ...base,
          projectEnvConfig: {
            projectId: proj.projectId,
            defaultProjectEnvironment: {},
          },
          workspaceUris: [],
        }
        : null,
      projectId: proj.projectId || '',
      projectName: proj.projectName || '',
      additionalDirectories: extraDirs,
    };
  }
  if (proj.matched && proj.projectId) {
    return {
      primary: {
        ...base,
        projectEnvConfig: {
          projectId: proj.projectId,
          defaultProjectEnvironment: {},
        },
        workspaceUris: [],
      },
      fallback: {
        ...base,
        ...(fileUri ? { workspaceFolderAbsoluteUri: fileUri, workspaceUris: [fileUri] } : {}),
      },
      projectId: proj.projectId,
      projectName: proj.projectName || '',
      additionalDirectories: [],
    };
  }
  return {
    primary: {
      ...base,
      ...(fileUri ? { workspaceFolderAbsoluteUri: fileUri, workspaceUris: [fileUri] } : {}),
    },
    fallback: null,
    projectId: '',
    projectName: '',
    additionalDirectories: [],
  };
}

function isTlsMismatchError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code.includes('ERR_SSL') ||
    code === 'EPROTO' ||
    msg.includes('wrong version number') ||
    msg.includes('ssl routines') ||
    msg.includes('http instead of https') ||
    msg.includes('tls')
  );
}

/**
 * Discover running Antigravity Desktop language_server instances from daemon JSON files.
 * Strictly reads ONLY `hub_*.json` and `ls_*.json` and excludes `cli_*.json` / `subclientType === 'cli'`
 * so the bridge never loops back onto its own `agy acp` workers.
 */
export function discoverDesktopInstances({
  homeDir = os.homedir(),
  daemonDir,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const dir = daemonDir || path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  if (!fs.existsSync(dir)) return [];

  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }

  const candidates = [];
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    if (name.startsWith('cli_')) continue;
    if (!name.startsWith('hub_') && !name.startsWith('ls_')) continue;

    const fullPath = path.join(dir, name);
    let st;
    let raw;
    try {
      st = fs.lstatSync(fullPath);
      if (!st.isFile() || st.size <= 0 || st.size > 65_536) continue;
      raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch {
      continue;
    }

    if (!raw || typeof raw !== 'object') continue;
    if (String(raw.subclientType || '').toLowerCase() === 'cli') continue;

    const pid = Number(raw.pid);
    const httpPort = Number(raw.httpPort || 0);
    const httpsPort = Number(raw.httpsPort || 0);
    const csrfToken = typeof raw.csrfToken === 'string' ? raw.csrfToken.trim() : '';

    if (!Number.isInteger(pid) || pid <= 0 || !csrfToken) continue;
    if (!(httpPort > 0 && httpPort <= 65535) && !(httpsPort > 0 && httpsPort <= 65535)) continue;
    if (!isPidAlive(pid)) continue;

    candidates.push({
      file: name,
      pid,
      httpPort: httpPort > 0 && httpPort <= 65535 ? httpPort : 0,
      httpsPort: httpsPort > 0 && httpsPort <= 65535 ? httpsPort : 0,
      lsVersion: typeof raw.lsVersion === 'string' ? raw.lsVersion : null,
      subclientType: typeof raw.subclientType === 'string' ? raw.subclientType : null,
      csrfToken,
      mtimeMs: st.mtimeMs || 0,
    });
  }

  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.pid - a.pid);
  return candidates;
}

function sendLoopbackRpcRequest({
  protocol,
  port,
  servicePrefix = SERVICE_PREFIX,
  method,
  body,
  csrfToken,
  timeoutMs = 6000,
}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const isHttps = protocol === 'https';
    const requester = isHttps ? https.request : http.request;
    const opts = {
      hostname: '127.0.0.1',
      port,
      path: `/${servicePrefix}/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrfToken,
        'x-antigravity-csrf-token': csrfToken,
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: timeoutMs,
      ...(isHttps ? { rejectUnauthorized: false } : {}),
    };

    const req = requester(opts, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 500;
        if (status >= 200 && status < 300) {
          if (!text.trim()) {
            resolve({});
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Desktop RPC ${method} returned invalid JSON`));
          }
        } else {
          let errMsg = `Desktop RPC ${method} HTTP ${status}`;
          try {
            const parsed = JSON.parse(text);
            if (parsed?.message) errMsg = String(parsed.message);
          } catch {}
          const err = new Error(errMsg);
          err.statusCode = status;
          err.rpcMethod = method;
          reject(err);
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error(`Desktop RPC ${method} timed out`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function normalizeAvailableModels(rawResp) {
  const container = rawResp?.response && typeof rawResp.response === 'object' ? rawResp.response : rawResp;
  const modelsMap = container?.models && typeof container.models === 'object' ? container.models : {};
  const defaultId = typeof container?.defaultAgentModelId === 'string' ? container.defaultAgentModelId : '';

  const sortOrder = [];
  if (Array.isArray(container?.agentModelSorts)) {
    for (const sortGroup of container.agentModelSorts) {
      if (!Array.isArray(sortGroup?.groups)) continue;
      for (const g of sortGroup.groups) {
        if (!Array.isArray(g?.modelIds)) continue;
        for (const id of g.modelIds) {
          if (typeof id === 'string' && !sortOrder.includes(id)) sortOrder.push(id);
        }
      }
    }
  }

  const orderedIds = sortOrder.length > 0
    ? sortOrder.filter((id) => modelsMap[id])
    : Object.keys(modelsMap);

  const items = [];
  const seenNames = new Set();
  const enumById = new Map();
  const idByEnum = new Map();

  for (const id of orderedIds) {
    const info = modelsMap[id];
    if (!info || typeof info !== 'object') continue;
    if (info.isInternal || id.startsWith('chat_')) continue;
    const tag = String(info.tagTitle || '').toLowerCase();
    if (tag.includes('leaving soon')) continue;
    if (sortOrder.length === 0 && info.recommended === false) continue;

    const name = String(info.displayName || id).trim();
    const enumValue = typeof info.model === 'string' ? info.model : '';
    if (enumValue) {
      enumById.set(id, enumValue);
      idByEnum.set(enumValue, id);
    }
    if (seenNames.has(name.toLowerCase())) continue;
    seenNames.add(name.toLowerCase());

    const quotaInfo = info.quotaInfo && typeof info.quotaInfo === 'object' ? info.quotaInfo : null;
    const remainingFraction = Number.isFinite(Number(quotaInfo?.remainingFraction))
      ? Math.max(0, Math.min(1, Number(quotaInfo.remainingFraction)))
      : null;

    items.push({
      id,
      name,
      enumValue,
      provider: String(info.modelProvider || info.apiProvider || '').toLowerCase(),
      supportsImages: Boolean(info.supportsImages),
      supportsThinking: Boolean(info.supportsThinking),
      maxTokens: Number(info.maxTokens || 0) || null,
      remainingFraction,
      resetTime: typeof quotaInfo?.resetTime === 'string' ? quotaInfo.resetTime : null,
      isDefault: id === defaultId,
    });
  }

  return {
    items,
    defaultModelId: defaultId || (items[0]?.id || ''),
    enumById,
    idByEnum,
  };
}

function extractStepText(step) {
  if (!step || typeof step !== 'object') return '';
  if (typeof step.plannerResponse?.response === 'string' && step.plannerResponse.response) {
    return step.plannerResponse.response;
  }
  if (typeof step.plannerResponse?.modifiedResponse === 'string' && step.plannerResponse.modifiedResponse) {
    return step.plannerResponse.modifiedResponse;
  }
  return '';
}

function extractStepThinking(step) {
  if (!step || typeof step !== 'object') return '';
  if (typeof step.plannerResponse?.thinking === 'string' && step.plannerResponse.thinking) {
    return step.plannerResponse.thinking;
  }
  return '';
}

function extractToolInfoFromStep(step, index) {
  const tc = step?.toolCall || step?.metadata?.toolCall || null;
  if (tc && (tc.name || tc.id)) {
    return {
      id: String(tc.id || `step-${index}`),
      name: String(tc.name || 'tool'),
      title: String(tc.name || 'tool'),
      kind: step?.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' ? 'execute' : (step?.type === 'CORTEX_STEP_TYPE_VIEW_FILE' ? 'read' : 'other'),
      args: tc.argumentsJson || '',
    };
  }
  if (step?.type === 'CORTEX_STEP_TYPE_RUN_COMMAND') {
    const cmd = String(step.runCommand?.commandLine || step.runCommand?.command || '').slice(0, 120);
    return {
      id: `step-${index}`,
      name: 'run_command',
      title: cmd ? `run_command: ${cmd}` : 'run_command',
      kind: 'execute',
      args: cmd,
    };
  }
  if (step?.type === 'CORTEX_STEP_TYPE_VIEW_FILE') {
    const p = String(step.viewFile?.absolutePathUri || step.viewFile?.path || '');
    return {
      id: `step-${index}`,
      name: 'read_file',
      title: p ? `read_file: ${path.basename(p)}` : 'read_file',
      kind: 'read',
      args: p,
    };
  }
  if (step?.type === 'CORTEX_STEP_TYPE_CODE_ACTION') {
    const p = String(step.codeAction?.actionResult?.edit?.absoluteUri || step.codeAction?.actionResult?.absoluteUri || '');
    return {
      id: `step-${index}`,
      name: 'edit_file',
      title: p ? `edit_file: ${path.basename(p)}` : 'edit_file',
      kind: 'edit',
      args: p,
    };
  }
  return null;
}

function buildAskQuestionElicitationParams(sessionId, trajectoryId, stepIndex, askQuestion) {
  const questions = Array.isArray(askQuestion?.questions) ? askQuestion.questions : [];
  const properties = {};
  const required = [];
  questions.forEach((q, idx) => {
    const key = `q_${idx}`;
    const opts = Array.isArray(q?.options) ? q.options : [];
    const enumVals = opts.map((o, i) => String(o?.id || o?.text || `${i + 1}`));
    const enumNames = opts.map((o) => String(o?.text || o?.id || ''));
    const entry = {
      title: String(q?.question || `Question ${idx + 1}`),
      type: q?.isMultiSelect ? 'array' : 'string',
    };
    if (q?.isMultiSelect) {
      entry.items = { type: 'string', enum: enumVals, enumNames };
    } else if (enumVals.length > 0) {
      entry.enum = enumVals;
      entry.enumNames = enumNames;
    }
    properties[key] = entry;
    required.push(key);
  });

  return {
    mode: 'form',
    message: String(questions[0]?.question || 'Input needed'),
    requestedSchema: {
      type: 'object',
      properties,
      required,
    },
    _meta: {
      antigravity: {
        kind: 'ask_question',
        sessionId,
        trajectoryId,
        stepIndex,
      },
    },
  };
}

function buildMediaBlocksFromPrompt(promptBlocks, stateDir) {
  const textParts = [];
  let uploadsReal = null;
  if (stateDir) {
    try {
      const up = path.join(stateDir, 'uploads');
      if (fs.existsSync(up)) uploadsReal = fs.realpathSync(up);
    } catch {}
  }

  const blocks = Array.isArray(promptBlocks) ? promptBlocks : [];
  let remainingBudget = MAX_INLINE_MEDIA_BYTES;
  const resolvedMediaReversed = [];
  const fallbackMentionsReversed = [];

  for (const b of blocks) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      const trimmed = b.text.trim();
      if (trimmed && trimmed !== ATTACHMENT_FALLBACK_PROMPT) {
        textParts.push(b.text);
      }
    }
  }

  // Resolve inline media newest-first within the 64 MiB per-request budget (agy 1.5.32 / 1.6.3);
  // keep Office docs (.xlsx/.docx/.pptx) and overflow attachments as @[absPath] for multimodal read_file.
  for (let idx = blocks.length - 1; idx >= 0; idx -= 1) {
    const b = blocks[idx];
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'image' && typeof b.data === 'string' && b.data) {
      const bytes = Buffer.byteLength(b.data, 'base64');
      if (bytes <= remainingBudget) {
        remainingBudget -= bytes;
        resolvedMediaReversed.push({
          mimeType: String(b.mimeType || 'image/jpeg'),
          inlineData: b.data,
        });
      }
      continue;
    }
    if (b.type === 'audio' && typeof b.data === 'string' && b.data) {
      const bytes = Buffer.byteLength(b.data, 'base64');
      if (bytes <= remainingBudget) {
        remainingBudget -= bytes;
        resolvedMediaReversed.push({
          mimeType: String(b.mimeType || 'audio/mp4'),
          inlineData: b.data,
        });
      }
      continue;
    }
    if (b.type === 'resource_link' && typeof b.uri === 'string' && b.uri.startsWith('file://') && uploadsReal) {
      try {
        const parsed = new URL(b.uri);
        const abs = decodeURIComponent(parsed.pathname);
        const real = fs.realpathSync(abs);
        if (real.startsWith(uploadsReal + path.sep)) {
          const ext = path.extname(real).toLowerCase();
          const st = fs.statSync(real);
          if (st.isFile() && st.size > 0 && !OFFICE_DOC_EXTS.has(ext) && st.size <= remainingBudget) {
            remainingBudget -= st.size;
            resolvedMediaReversed.push({
              mimeType: String(b.mimeType || 'application/octet-stream'),
              uri: b.uri,
              inlineData: fs.readFileSync(real).toString('base64'),
            });
          } else if (st.isFile() && st.size > 0) {
            fallbackMentionsReversed.push(`@[${real}]`);
          }
        }
      } catch {}
    }
  }

  const media = resolvedMediaReversed.reverse();
  for (const mention of fallbackMentionsReversed.reverse()) {
    textParts.push(mention);
  }
  return { text: textParts.join('\n').trim(), media };
}

export function createDesktopRpcEngine({
  homeDir = os.homedir(),
  daemonDir,
  stateDir,
  isPidAlive = defaultIsPidAlive,
  getEngineMode = () => 'desktop_rpc',
  getPermissionPolicy = () => 'manual',
  getDefaultModel = () => '',
  getDefaultThoughtLevel = () => '',
  onStateChange,
  onActivity,
  onTurnEvent,
  onLoopWarning,
} = {}) {
  const protocolHintByEndpoint = new Map();
  let healthCache = { checkedAtMs: 0, available: false, instance: null, reason: 'unchecked' };
  let failureBackoffUntilMs = 0;
  let modelsCache = { fetchedAtMs: 0, data: null };
  let slashCache = { fetchedAtMs: 0, options: [], infoByName: new Map(), systemNames: new Set() };

  const sessionConfigs = new Map(); // cascadeId -> { modelId, modeId, thoughtLevel, workspacePath }
  const sessionStates = new Map();  // cascadeId -> runtime tracking
  const acceptedBySession = new Map(); // cascadeId -> Map<clientMessageId, timestampMs>
  const subscribersBySession = new Map(); // cascadeId -> Set<wsPeer>
  const activePollers = new Map(); // cascadeId -> { timer, stop }
  let internalRpcSeq = 1;
  let stopped = false;

  const recordAccepted = (sessionId, clientMessageId) => {
    if (!sessionId || !clientMessageId) return;
    let map = acceptedBySession.get(sessionId);
    if (!map) {
      map = new Map();
      acceptedBySession.set(sessionId, map);
    }
    const now = Date.now();
    for (const [k, ts] of map.entries()) {
      if (now - ts >= ACCEPTED_TTL_MS) map.delete(k);
    }
    map.set(clientMessageId, now);
    while (map.size > ACCEPTED_MAX_PER_SESSION) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const getAcceptedIds = (sessionId) => {
    const map = acceptedBySession.get(sessionId);
    if (!map) return [];
    const now = Date.now();
    for (const [k, ts] of map.entries()) {
      if (now - ts >= ACCEPTED_TTL_MS) map.delete(k);
    }
    return Array.from(map.keys());
  };

  const callRpc = async (inst, method, body = {}, { timeoutMs = 8000, servicePrefix = SERVICE_PREFIX } = {}) => {
    const endpoints = [];
    const hintKey = `${inst.pid}:${inst.httpsPort || 0}:${inst.httpPort || 0}`;
    const hinted = protocolHintByEndpoint.get(hintKey);
    if (hinted === 'http' && inst.httpPort > 0) endpoints.push({ protocol: 'http', port: inst.httpPort });
    if (hinted === 'https' && inst.httpsPort > 0) endpoints.push({ protocol: 'https', port: inst.httpsPort });
    if (inst.httpsPort > 0 && !endpoints.some((e) => e.protocol === 'https')) {
      endpoints.push({ protocol: 'https', port: inst.httpsPort });
    }
    if (inst.httpPort > 0 && !endpoints.some((e) => e.protocol === 'http')) {
      endpoints.push({ protocol: 'http', port: inst.httpPort });
    }

    let lastErr = null;
    for (let i = 0; i < endpoints.length; i += 1) {
      const ep = endpoints[i];
      try {
        const res = await sendLoopbackRpcRequest({
          protocol: ep.protocol,
          port: ep.port,
          servicePrefix,
          method,
          body,
          csrfToken: inst.csrfToken,
          timeoutMs,
        });
        protocolHintByEndpoint.set(hintKey, ep.protocol);
        return res;
      } catch (err) {
        lastErr = err;
        if (i + 1 < endpoints.length && (isTlsMismatchError(err) || err?.code === 'ECONNREFUSED')) {
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error(`No reachable loopback port for Desktop LS pid=${inst.pid}`);
  };

  const callProductRpc = (inst, method, body = {}, opts = {}) => callRpc(inst, method, body, {
    ...opts,
    servicePrefix: PRODUCT_CONVERSATION_SERVICE_PREFIX,
  });

  const updateConversationAnnotations = async (
    sessionId,
    { pinned, archived, title, markedAsUnread, markViewed } = {},
  ) => {
    const inst = await getLiveInstance({ force: false });
    if (!inst) {
      const err = new Error('Antigravity Desktop is not running. Open it on your Mac to update conversation metadata.');
      err.statusCode = 503;
      throw err;
    }
    const annotations = {};
    if (typeof pinned === 'boolean') annotations.pinned = pinned;
    if (typeof archived === 'boolean') annotations.archived = archived;
    if (typeof title === 'string' && title.trim()) annotations.title = title.trim();
    if (typeof markedAsUnread === 'boolean') {
      annotations.markedAsUnread = markedAsUnread;
      if (!markedAsUnread) {
        annotations.lastUserViewTime = new Date().toISOString();
      }
    } else if (markViewed === true) {
      annotations.markedAsUnread = false;
      annotations.lastUserViewTime = new Date().toISOString();
    }
    try {
      const resp = await callProductRpc(inst, 'UpdateConversation', {
        conversationId: sessionId,
        annotations,
      }, { timeoutMs: 6000 });
      return { ok: true, conversation: resp?.conversation || null };
    } catch (err) {
      if (isTransientOrUnavailableError(err)) {
        tripFailureBackoff(err?.code || 'annotations_rpc_failed');
        const wrapped = new Error('Antigravity Desktop is unreachable. Please retry when Desktop is running.');
        wrapped.statusCode = 503;
        throw wrapped;
      }
      throw err;
    }
  };

  const deleteConversation = async (sessionId) => {
    const inst = await getLiveInstance({ force: false });
    if (!inst) {
      const err = new Error('Antigravity Desktop is not running.');
      err.statusCode = 503;
      throw err;
    }
    await callProductRpc(inst, 'DeleteConversation', {
      conversationId: sessionId,
    }, { timeoutMs: 8000 });
    stopPoller(sessionId);
    sessionStates.delete(sessionId);
    sessionConfigs.delete(sessionId);
    acceptedBySession.delete(sessionId);
    return { ok: true, sessionId, engine: 'desktop_rpc' };
  };

  const setAdditionalDirectoriesForSession = (sessionId, directories = [], fallbackCwd = '') => {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) return [];
    const cur = sessionConfigs.get(cleanId) || {};
    const primary = cur.workspacePath || fallbackCwd || '';
    const normalized = normalizeAdditionalDirectories(directories, primary);
    cur.additionalDirectories = normalized;
    sessionConfigs.set(cleanId, cur);
    const st = ensureSessionState(cleanId);
    st.additionalDirectories = normalized;
    return normalized;
  };

  /**
   * Execute an ephemeral `/btw` side question forked from `sessionId` without interrupting
   * any active turn on `sessionId`, auto-approving read-only tools, auto-denying mutating
   * permissions (agy 1.6.1 semantics), and deleting the ephemeral fork on completion.
   */
  const runSideQuestion = async (sessionId, { question, cwd = '', timeoutMs = 45_000 } = {}) => {
    const cleanQ = String(question || '').trim();
    if (!cleanQ) {
      const err = new Error('Side question cannot be empty.');
      err.statusCode = 400;
      throw err;
    }
    const inst = await getLiveInstance({ force: false });
    if (!inst) {
      const err = new Error('Antigravity Desktop is not running.');
      err.statusCode = 503;
      throw err;
    }

    const startedAt = Date.now();
    const resolvedCwd = cwd || sessionConfigs.get(sessionId)?.workspacePath || homeDir;
    const { primary, fallback } = buildStartCascadePayload({
      cwd: resolvedCwd,
      homeDir,
      sourceSessionId: sessionId,
    });

    let forkRes;
    try {
      forkRes = await callRpc(inst, 'StartCascade', primary, { timeoutMs: 10_000 });
    } catch (err) {
      if (fallback && Number(err?.statusCode) === 400) {
        forkRes = await callRpc(inst, 'StartCascade', fallback, { timeoutMs: 10_000 });
      } else {
        throw err;
      }
    }
    const sideCascadeId = String(forkRes?.cascadeId || '').trim();
    if (!sideCascadeId) {
      throw new Error('Failed to start temporary side-question cascade.');
    }

    try {
      const preSteps = await callRpc(inst, 'GetCascadeTrajectorySteps', {
        cascadeId: sideCascadeId,
        startIndex: 0,
      }, { timeoutMs: 5000 }).catch(() => null);
      const baseline = Array.isArray(preSteps?.steps) ? preSteps.steps.length : 0;

      const models = await getAvailableModels().catch(() => null);
      const cfg = sessionConfigs.get(sessionId) || {};
      const selectedModelId = cfg.modelId || String(getDefaultModel() || '').trim() || models?.defaultModelId || '';
      const modelEnum = models?.enumById?.get(selectedModelId) || '';

      await callRpc(inst, 'SendUserCascadeMessage', {
        metadata: { ideName: 'ag-mobile-bridge', ideVersion: '0.9.0', extensionVersion: '0.9.0' },
        cascadeId: sideCascadeId,
        items: [{
          text: `[Side Question (/btw) — answer concisely in the user's language using read-only inspection only; do not modify files or alter ongoing tasks]\n${cleanQ}`,
        }],
        ...(modelEnum
          ? {
            cascadeConfig: {
              plannerConfig: {
                plannerTypeConfig: { conversational: {} },
                requestedModel: { model: modelEnum },
              },
            },
          }
          : {}),
      }, { timeoutMs: 10_000 });

      const deadline = Date.now() + timeoutMs;
      const handledKeys = new Set();
      let latestAnswer = '';
      let toolCallCount = 0;
      const seenTools = new Set();
      let idleTicks = 0;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        const [allTraj, stepsResp] = await Promise.all([
          callRpc(inst, 'GetAllCascadeTrajectories', {}, { timeoutMs: 4000 }).catch(() => null),
          callRpc(inst, 'GetCascadeTrajectorySteps', { cascadeId: sideCascadeId, startIndex: 0 }, { timeoutMs: 5000 }).catch(() => null),
        ]);
        const summary = allTraj?.trajectorySummaries?.[sideCascadeId] || null;
        const trajectoryId = String(summary?.trajectoryId || '');
        const runStatus = String(summary?.status || '');
        const steps = Array.isArray(stepsResp?.steps) ? stepsResp.steps : [];

        for (let i = baseline; i < steps.length; i += 1) {
          const s = steps[i];
          if (!s) continue;
          const toolInfo = extractToolInfoFromStep(s, i);
          if (toolInfo && !seenTools.has(toolInfo.id)) {
            seenTools.add(toolInfo.id);
            toolCallCount += 1;
          }
          const txt = extractStepText(s);
          if (txt) latestAnswer = txt.trim();

          if (s.status === 'CORTEX_STEP_STATUS_WAITING' && s.requestedInteraction) {
            const key = `${trajectoryId}:${i}`;
            if (!handledKeys.has(key)) {
              handledKeys.add(key);
              const req = s.requestedInteraction;
              if (req.askQuestion) {
                await callRpc(inst, 'HandleCascadeUserInteraction', {
                  cascadeId: sideCascadeId,
                  interaction: { trajectoryId, stepIndex: i, askQuestion: { responses: [], cancelled: true } },
                }, { timeoutMs: 4000 }).catch(() => {});
              } else {
                const allow = isSafeReadOnlyToolCall(toolInfo || {});
                const interaction = req.filePermission
                  ? { trajectoryId, stepIndex: i, filePermission: { allow, scope: 1, absolutePathUri: req.filePermission.absolutePathUri || '' } }
                  : { trajectoryId, stepIndex: i, permission: { allow } };
                await callRpc(inst, 'HandleCascadeUserInteraction', {
                  cascadeId: sideCascadeId,
                  interaction,
                }, { timeoutMs: 4000 }).catch(() => {});
              }
            }
          }
        }

        if (Date.now() - startedAt >= 1500 && (!runStatus || TERMINAL_CASCADE_STATUSES.has(runStatus))) {
          idleTicks += 1;
          if (idleTicks >= 2 && (latestAnswer || runStatus === 'CASCADE_RUN_STATUS_IDLE' || runStatus === 'CASCADE_RUN_STATUS_ERROR')) {
            break;
          }
        } else {
          idleTicks = 0;
        }
      }

      return {
        ok: true,
        question: cleanQ,
        answer: latestAnswer || '（该旁路问题需要主对话交互权限，请在主输入框直接提问）',
        toolCallCount,
        engine: 'desktop_rpc',
        elapsedMs: Date.now() - startedAt,
      };
    } finally {
      await callRpc(inst, 'CancelCascadeInvocation', { cascadeId: sideCascadeId }, { timeoutMs: 3000 }).catch(() => {});
      await callProductRpc(inst, 'DeleteConversation', { conversationId: sideCascadeId }, { timeoutMs: 5000 }).catch(() => {});
    }
  };

  const getLiveInstance = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && now < failureBackoffUntilMs) {
      return null;
    }
    if (!force && now - healthCache.checkedAtMs < HEALTH_CACHE_MS) {
      return healthCache.available ? healthCache.instance : null;
    }

    const candidates = discoverDesktopInstances({ homeDir, daemonDir, isPidAlive });
    if (candidates.length === 0) {
      healthCache = { checkedAtMs: now, available: false, instance: null, reason: 'desktop_not_running' };
      return null;
    }

    let lastReason = 'unreachable';
    for (const inst of candidates) {
      try {
        await callRpc(inst, 'GetWorkspaceInfos', {}, { timeoutMs: 2500 });
        healthCache = { checkedAtMs: now, available: true, instance: inst, reason: 'ok' };
        failureBackoffUntilMs = 0;
        return inst;
      } catch (err) {
        lastReason = err?.code || err?.statusCode || 'rpc_probe_failed';
      }
    }

    healthCache = { checkedAtMs: now, available: false, instance: null, reason: String(lastReason) };
    failureBackoffUntilMs = now + FAILURE_BACKOFF_MS;
    return null;
  };

  const getHealthStatus = async ({ force = false } = {}) => {
    if (getEngineMode() !== 'desktop_rpc') {
      return { available: false, pid: null, lsVersion: null, reason: 'disabled_by_config' };
    }
    const inst = await getLiveInstance({ force });
    if (!inst) {
      return { available: false, pid: null, lsVersion: null, reason: healthCache.reason || 'desktop_not_running' };
    }
    return { available: true, pid: inst.pid, lsVersion: inst.lsVersion, reason: 'ok' };
  };

  const getAvailableModels = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && modelsCache.data && now - modelsCache.fetchedAtMs < MODELS_CACHE_MS) {
      return modelsCache.data;
    }
    const inst = await getLiveInstance();
    if (!inst) return null;
    const raw = await callRpc(inst, 'GetAvailableModels', {}, { timeoutMs: 5000 });
    const parsed = normalizeAvailableModels(raw);
    modelsCache = { fetchedAtMs: now, data: parsed };
    return parsed;
  };

  const getSlashCommands = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && slashCache.options.length > 0 && now - slashCache.fetchedAtMs < SLASH_CACHE_MS) {
      return slashCache;
    }
    const inst = await getLiveInstance();
    if (!inst) return { options: [], infoByName: new Map(), systemNames: new Set() };
    const models = await getAvailableModels().catch(() => null);
    const defaultEnum = models?.enumById?.get(models.defaultModelId) || '';
    const body = defaultEnum
      ? { cascadeConfig: { plannerConfig: { requestedModel: { model: defaultEnum } } } }
      : {};
    const raw = await callRpc(inst, 'GetSlashCommands', body, { timeoutMs: 6000 });
    const list = Array.isArray(raw?.commands) ? raw.commands : [];
    const options = [];
    const infoByName = new Map();
    const systemNames = new Set();

    for (const entry of list) {
      const info = entry?.info;
      const name = typeof info?.name === 'string' ? info.name.trim() : '';
      if (!name || infoByName.has(name)) continue;
      infoByName.set(name, info);
      if (HIDDEN_SLASH_COMMANDS.has(name)) continue;
      const kind = String(info.type || '').toLowerCase().includes('skill') ? 'skill' : 'system';
      if (kind === 'system') systemNames.add(name.toLowerCase());
      options.push({
        name,
        command: `/${name}`,
        title: String(entry.title || name),
        description: String(entry.description || '').slice(0, 140),
        kind,
      });
    }
    slashCache = { fetchedAtMs: now, options, infoByName, systemNames };
    return slashCache;
  };

  const getQuotaFallbackItems = async () => {
    try {
      const models = await getAvailableModels();
      if (!models || !Array.isArray(models.items)) return [];
      const seen = new Set();
      const out = [];
      for (const m of models.items) {
        if (m.remainingFraction === null) continue;
        const pool = m.provider.includes('anthropic') ? 'claude' : (m.provider.includes('google') ? 'gemini' : m.id);
        if (seen.has(pool)) continue;
        seen.add(pool);
        const pct = Math.round(m.remainingFraction * 100);
        out.push({
          id: `desktop-${pool}`,
          groupName: pool === 'claude' ? 'Claude Pool' : (pool === 'gemini' ? 'Gemini Pool' : m.name),
          label: pool === 'claude' ? 'Claude Remaining' : (pool === 'gemini' ? 'Gemini Remaining' : m.name),
          window: '5h',
          remainingPercent: pct,
          usedText: `${100 - pct}% used`,
          resetAtText: m.resetTime || '',
          status: pct <= 15 ? 'low' : 'ok',
        });
      }
      return out;
    } catch {
      return [];
    }
  };

  const buildConfigOptionsPayload = async (sessionId) => {
    const models = await getAvailableModels().catch(() => null);
    const cfg = sessionConfigs.get(sessionId) || {};
    const preferredExplicit = String(getDefaultModel() || '').trim();
    const chosenModelId = cfg.modelId
      || (preferredExplicit && models?.items?.some((m) => m.id === preferredExplicit) ? preferredExplicit : '')
      || models?.defaultModelId
      || 'gemini-4-neon-high';
    const modelOptions = (models?.items || []).map((m) => ({ value: m.id, name: m.name }));
    const configOptions = [];
    if (modelOptions.length > 0) {
      configOptions.push({
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: chosenModelId,
        options: modelOptions,
      });
    }
    const level = cfg.thoughtLevel || String(getDefaultThoughtLevel() || '').trim() || 'high';
    configOptions.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      currentValue: level,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    });
    return { configOptions, chosenModelId, models };
  };

  const broadcastToSession = (sessionId, frameObj) => {
    const peers = subscribersBySession.get(sessionId);
    if (!peers || peers.size === 0) return;
    const text = JSON.stringify(frameObj);
    for (const p of peers) {
      if (!p.closed) {
        try { p.sendText(text); } catch {}
      }
    }
  };

  const replySuccess = (peer, id, result) => {
    if (id === undefined || id === null || !peer || peer.closed) return;
    try { peer.sendText(JSON.stringify({ jsonrpc: '2.0', id, result })); } catch {}
  };

  const replyError = (peer, id, code, message) => {
    if (id === undefined || id === null || !peer || peer.closed) return;
    try { peer.sendText(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })); } catch {}
  };

  const emitSessionUpdate = (sessionId, update) => {
    broadcastToSession(sessionId, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    });
    onActivity?.();
  };

  const tripFailureBackoff = (reason = 'rpc_call_failed') => {
    healthCache = { checkedAtMs: Date.now(), available: false, instance: null, reason: String(reason) };
    failureBackoffUntilMs = Date.now() + FAILURE_BACKOFF_MS;
  };

  const isTransientOrUnavailableError = (err) => {
    const code = String(err?.code || '');
    const status = Number(err?.statusCode || 0);
    if (status >= 500) return true;
    return [
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EPIPE',
    ].includes(code);
  };

  const extractTurnUsageFromStep = (step) => {
    const mu = step?.metadata?.modelUsage;
    if (!mu || typeof mu !== 'object') return null;
    const inputTokens = Number.isFinite(Number(mu.inputTokens)) ? Number(mu.inputTokens) : null;
    const outputTokens = Number.isFinite(Number(mu.outputTokens)) ? Number(mu.outputTokens) : null;
    const cachedTokens = Number.isFinite(Number(mu.cacheReadTokens ?? mu.cachedTokens))
      ? Number(mu.cacheReadTokens ?? mu.cachedTokens)
      : null;
    const totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
    const modelName = String(mu.model || '').toLowerCase();
    const contextWindowSize = modelName.includes('claude') ? 200_000 : 1_000_000;
    const contextUsedPercent = totalTokens > 0
      ? Math.min(100, Math.round(((inputTokens ?? 0) + (outputTokens ?? 0)) / contextWindowSize * 100))
      : null;
    if (inputTokens === null && outputTokens === null && cachedTokens === null) return null;
    return {
      ...(inputTokens !== null ? { inputTokens } : {}),
      ...(outputTokens !== null ? { outputTokens } : {}),
      ...(cachedTokens !== null ? { cachedTokens } : {}),
      totalTokens,
      contextWindowSize,
      ...(contextUsedPercent !== null ? { contextUsedPercent } : {}),
      updatedAtMs: Date.now(),
    };
  };

  const ensureSessionState = (sessionId) => {
    let st = sessionStates.get(sessionId);
    if (!st) {
      st = {
        inFlight: false,
        status: 'warm',
        surface: 'desktop',
        workspacePath: sessionConfigs.get(sessionId)?.workspacePath || '',
        createdAtMs: Date.now(),
        activeTool: '',
        startedAtMs: 0,
        updatedAtMs: 0,
        lastPrompt: '',
        lastTurnUsage: null,
        partialAssistantText: '',
        inFlightClientMessageId: null,
        pendingPermission: null,
        pendingElicitation: null,
        pendingInteractionsByRpcId: new Map(),
        waiters: [],
        toolCallCount: 0,
        autoApprovedCount: 0,
        handledInteractionKeys: new Set(),
        emittedTextByStep: new Map(),
        emittedThinkingByStep: new Map(),
        emittedToolStepIds: new Set(),
      };
      sessionStates.set(sessionId, st);
    }
    return st;
  };

  const emitPendingInteraction = async (inst, sessionId, trajectoryId, stepIndex, step) => {
    const st = ensureSessionState(sessionId);
    const req = step?.requestedInteraction;
    if (!req) return;
    const dedupKey = `${trajectoryId}:${stepIndex}`;
    if (st.handledInteractionKeys.has(dedupKey)) return;

    if (req.askQuestion && Array.isArray(req.askQuestion.questions) && req.askQuestion.questions.length > 0) {
      const rpcId = `desk-elicit-${internalRpcSeq++}`;
      const params = buildAskQuestionElicitationParams(sessionId, trajectoryId, stepIndex, req.askQuestion);
      st.handledInteractionKeys.add(dedupKey);
      st.status = 'question';
      st.pendingElicitation = { jsonrpc: '2.0', id: rpcId, method: 'elicitation/create', params };
      st.pendingInteractionsByRpcId.set(String(rpcId), { kind: 'ask_question', trajectoryId, stepIndex, askQuestion: req.askQuestion });
      broadcastToSession(sessionId, st.pendingElicitation);
      onStateChange?.('elicitation', { sessionId, eventId: dedupKey, detail: params.message });
      return;
    }

    if (req.permission || req.filePermission || req.runCommand) {
      const toolInfo = extractToolInfoFromStep(step, stepIndex) || { title: 'Tool execution', kind: 'execute', name: 'tool' };
      const policy = String(getPermissionPolicy() || 'manual');
      const isReadOnly = isSafeReadOnlyToolCall(toolInfo);
      if (policy === 'auto_all' || (policy === 'read_only_auto' && isReadOnly)) {
        st.handledInteractionKeys.add(dedupKey);
        st.autoApprovedCount += 1;
        const interaction = req.filePermission
          ? { trajectoryId, stepIndex, filePermission: { allow: true, scope: 1, absolutePathUri: req.filePermission.absolutePathUri || '' } }
          : { trajectoryId, stepIndex, permission: { allow: true } };
        await callRpc(inst, 'HandleCascadeUserInteraction', { cascadeId: sessionId, interaction }, { timeoutMs: 5000 }).catch(() => {});
        return;
      }

      const rpcId = `desk-perm-${internalRpcSeq++}`;
      const target = String(
        req.permission?.resource?.target ||
        req.filePermission?.absolutePathUri ||
        req.runCommand?.commandLine ||
        toolInfo.args ||
        '',
      );
      const options = [
        { optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ];
      st.handledInteractionKeys.add(dedupKey);
      st.status = 'question';
      st.pendingPermission = {
        jsonrpc: '2.0',
        id: rpcId,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: toolInfo.id, title: toolInfo.title, kind: toolInfo.kind, rawInput: target ? { target } : {} },
          options,
        },
      };
      st.pendingInteractionsByRpcId.set(String(rpcId), {
        kind: req.filePermission ? 'file_permission' : 'permission',
        trajectoryId,
        stepIndex,
        absolutePathUri: req.filePermission?.absolutePathUri || '',
      });
      broadcastToSession(sessionId, st.pendingPermission);
      onStateChange?.('permission', { sessionId, eventId: dedupKey, detail: toolInfo.title });
    }
  };

  const handleClientRpcResponse = async (sessionId, msg) => {
    const st = sessionStates.get(sessionId);
    if (!st) return false;
    const key = String(msg.id);
    const pending = st.pendingInteractionsByRpcId.get(key);
    if (!pending) return false;
    st.pendingInteractionsByRpcId.delete(key);

    const inst = await getLiveInstance();
    if (!inst) return false;

    if (pending.kind === 'ask_question') {
      st.pendingElicitation = null;
      st.status = st.inFlight ? 'running' : 'warm';
      const action = msg.result?.action || 'decline';
      const content = msg.result?.content && typeof msg.result.content === 'object' ? msg.result.content : {};
      const questions = Array.isArray(pending.askQuestion?.questions) ? pending.askQuestion.questions : [];
      const responses = [];
      if (action === 'accept') {
        questions.forEach((q, idx) => {
          const val = content[`q_${idx}`];
          const values = Array.isArray(val) ? val.map(String) : (val !== undefined && val !== null && String(val) ? [String(val)] : []);
          const opts = Array.isArray(q?.options) ? q.options : [];
          const selectedIds = [];
          const freeText = [];
          for (const v of values) {
            const matchOpt = opts.find((o, i) => String(o?.id || o?.text || `${i + 1}`) === v || String(o?.text || '') === v);
            if (matchOpt) selectedIds.push(String(matchOpt.id || matchOpt.text || v));
            else freeText.push(v);
          }
          responses.push({
            selectedOptionIds: selectedIds,
            ...(freeText.length > 0 ? { customResponse: freeText.join(', ') } : {}),
          });
        });
      }
      await callRpc(inst, 'HandleCascadeUserInteraction', {
        cascadeId: sessionId,
        interaction: {
          trajectoryId: pending.trajectoryId,
          stepIndex: pending.stepIndex,
          askQuestion: { responses, cancelled: action !== 'accept' },
        },
      }, { timeoutMs: 8000 }).catch(() => {});
      onStateChange?.('elicitation_resolved', { sessionId });
      return true;
    }

    st.pendingPermission = null;
    st.status = st.inFlight ? 'running' : 'warm';
    const selectedId = String(msg.result?.outcome?.optionId || '');
    const allow = selectedId === 'allow_once' || selectedId === 'allow_always' || Boolean(selectAllowPermissionOption([{ optionId: selectedId, kind: selectedId }]));
    const interaction = pending.kind === 'file_permission'
      ? { trajectoryId: pending.trajectoryId, stepIndex: pending.stepIndex, filePermission: { allow, scope: 1, absolutePathUri: pending.absolutePathUri || '' } }
      : { trajectoryId: pending.trajectoryId, stepIndex: pending.stepIndex, permission: { allow } };
    await callRpc(inst, 'HandleCascadeUserInteraction', { cascadeId: sessionId, interaction }, { timeoutMs: 8000 }).catch(() => {});
    onStateChange?.('permission_resolved', { sessionId });
    return true;
  };

  const stopPoller = (sessionId) => {
    const existing = activePollers.get(sessionId);
    if (existing) {
      existing.stop();
      activePollers.delete(sessionId);
    }
  };

  const startActivePoller = (sessionId, { baselineStepCount = 0 } = {}) => {
    if (activePollers.has(sessionId) || stopped) return;
    const st = ensureSessionState(sessionId);
    let cancelled = false;
    let emptyTicks = 0;
    let prevStepCount = baselineStepCount;
    const minActiveUntil = Date.now() + MIN_ACTIVE_GUARD_MS;
    let timer = null;

    const finishTurn = (stopReason = 'end_turn', errorMessage = null) => {
      stopPoller(sessionId);
      const waiters = st.waiters.splice(0, st.waiters.length);
      st.inFlight = false;
      st.inFlightClientMessageId = null;
      st.activeTool = '';
      st.pendingPermission = null;
      st.pendingElicitation = null;
      st.status = errorMessage ? 'error' : 'warm';
      st.updatedAtMs = Date.now();
      for (const w of waiters) {
        if (errorMessage) replyError(w.wsPeer, w.rpcId, -32000, errorMessage);
        else replySuccess(w.wsPeer, w.rpcId, { stopReason });
      }
      onTurnEvent?.({ type: errorMessage ? 'turn_error' : 'turn_done', sessionId, detail: errorMessage || '' });
      onStateChange?.('prompt_completed', { sessionId });
    };

    const tick = async () => {
      if (cancelled || stopped) return;
      try {
        const inst = await getLiveInstance();
        if (!inst) {
          finishTurn('end_turn', 'Antigravity Desktop closed during turn');
          return;
        }
        const [allTraj, stepsResp] = await Promise.all([
          callRpc(inst, 'GetAllCascadeTrajectories', {}, { timeoutMs: 4000 }).catch(() => null),
          callRpc(inst, 'GetCascadeTrajectorySteps', { cascadeId: sessionId, startIndex: 0 }, { timeoutMs: 6000 }).catch(() => null),
        ]);
        if (cancelled || stopped) return;

        const summary = allTraj?.trajectorySummaries?.[sessionId] || null;
        const trajectoryId = String(summary?.trajectoryId || '');
        const runStatus = String(summary?.status || '');
        const steps = Array.isArray(stepsResp?.steps) ? stepsResp.steps : [];

        // Scan all unseen steps since baseline (with 20-step trailing overlap for in-place transitions)
        const startIdx = Math.max(baselineStepCount, Math.max(0, prevStepCount - 20));
        for (let i = startIdx; i < steps.length; i += 1) {
          const s = steps[i];
          if (!s) continue;
          const think = extractStepThinking(s);
          if (think) {
            const prev = st.emittedThinkingByStep.get(i) || '';
            if (think.length > prev.length) {
              const delta = think.slice(prev.length);
              st.emittedThinkingByStep.set(i, think);
              emitSessionUpdate(sessionId, {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: delta },
              });
            }
          }

          const toolInfo = extractToolInfoFromStep(s, i);
          if (toolInfo) {
            st.activeTool = toolInfo.name;
            if (!st.emittedToolStepIds.has(toolInfo.id)) {
              st.emittedToolStepIds.add(toolInfo.id);
              st.toolCallCount += 1;
              emitSessionUpdate(sessionId, {
                sessionUpdate: 'tool_call',
                toolCallId: toolInfo.id,
                title: toolInfo.title,
                kind: toolInfo.kind,
                status: s.status === 'CORTEX_STEP_STATUS_RUNNING' ? 'in_progress' : 'completed',
              });
              if (st.toolCallCount === 25) {
                onLoopWarning?.({ sessionId, reason: 'high_step_count:25', toolCallCount: 25, activeTool: toolInfo.name });
              }
            }
          }

          const text = extractStepText(s);
          if (text) {
            const prev = st.emittedTextByStep.get(i) || '';
            if (text.length > prev.length) {
              const delta = text.slice(prev.length);
              st.emittedTextByStep.set(i, text);
              st.partialAssistantText = text;
              emitSessionUpdate(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: delta },
              });
            }
          }

          const usage = extractTurnUsageFromStep(s);
          if (usage) {
            st.lastTurnUsage = usage;
            broadcastToSession(sessionId, {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'usage_update',
                  _meta: { antigravity: { turnUsage: usage } },
                },
              },
            });
          }

          if (s.status === 'CORTEX_STEP_STATUS_WAITING' && s.requestedInteraction) {
            await emitPendingInteraction(inst, sessionId, trajectoryId, i, s);
          }
        }

        st.updatedAtMs = Date.now();
        const grew = steps.length > prevStepCount;
        prevStepCount = steps.length;
        if (grew || st.pendingPermission || st.pendingElicitation) {
          emptyTicks = 0;
        } else if (Date.now() >= minActiveUntil && (!runStatus || TERMINAL_CASCADE_STATUSES.has(runStatus))) {
          emptyTicks += 1;
          if (emptyTicks >= IDLE_EMPTY_POLL_THRESHOLD) {
            if (runStatus === 'CASCADE_RUN_STATUS_ERROR') {
              finishTurn('end_turn', 'Desktop turn reported an error');
            } else {
              finishTurn('end_turn', null);
            }
            return;
          }
        }
      } catch {
        // Keep polling across transient hiccups; backoff happens inside getLiveInstance
      }
      if (!cancelled && !stopped) {
        timer = setTimeout(tick, ACTIVE_POLL_MS);
        timer.unref?.();
      }
    };

    activePollers.set(sessionId, {
      stop: () => {
        cancelled = true;
        if (timer) clearTimeout(timer);
      },
    });
    timer = setTimeout(tick, 120);
    timer.unref?.();
  };

  const attachPeer = (wsPeer, { fallbackAttach }) => {
    let detached = false;
    let currentSessionId = null;
    let delegateToFallback = null;
    let fallbackBound = false;

    const bindFallback = () => {
      if (!fallbackBound && typeof fallbackAttach === 'function') {
        fallbackBound = true;
        delegateToFallback = fallbackAttach(wsPeer);
      }
      return delegateToFallback;
    };

    const subscribe = (sid) => {
      if (currentSessionId && currentSessionId !== sid) {
        subscribersBySession.get(currentSessionId)?.delete(wsPeer);
      }
      currentSessionId = sid;
      let set = subscribersBySession.get(sid);
      if (!set) {
        set = new Set();
        subscribersBySession.set(sid, set);
      }
      set.add(wsPeer);
    };

    const handleFrame = async (parsed) => {
      if (detached || wsPeer.closed || !parsed || typeof parsed !== 'object') return;
      if (fallbackBound) return;

      // Client response to Desktop RPC permission / ask_question request
      if (parsed.id !== undefined && parsed.id !== null && !parsed.method) {
        if (currentSessionId && await handleClientRpcResponse(currentSessionId, parsed)) {
          return;
        }
        return;
      }

      const method = parsed.method;
      if (!method) return;

      if (method === 'initialize') {
        const inst = getEngineMode() === 'desktop_rpc' ? await getLiveInstance() : null;
        if (!inst) {
          replyError(wsPeer, parsed.id, -32000, 'Desktop ConnectRPC unavailable; reconnect to fall back to ACP');
          return;
        }
        const models = await getAvailableModels().catch(() => null);
        replySuccess(wsPeer, parsed.id, {
          protocolVersion: 1,
          agentInfo: {
            name: 'Antigravity Desktop',
            version: inst.lsVersion || '2.42.0',
          },
          agentCapabilities: {
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { resume: {}, fork: {}, additionalDirectories: {} },
            _meta: {
              antigravity: {
                autoReview: true,
                turnUsage: true,
                steer: true,
                tier: true,
                engine: 'desktop_rpc',
                modelCount: models?.items?.length || 0,
              },
            },
          },
        });
        return;
      }

      const inst = getEngineMode() === 'desktop_rpc' ? await getLiveInstance() : null;
      if (!inst) {
        replyError(wsPeer, parsed.id, -32000, 'Desktop ConnectRPC unavailable; reconnect to fall back to ACP');
        return;
      }

      if (method === 'session/new') {
        const cwd = String(parsed.params?.cwd || homeDir).trim();
        const extraDirs = normalizeAdditionalDirectories(parsed.params?.additionalDirectories, cwd);
        const { primary, fallback } = buildStartCascadePayload({ cwd, additionalDirectories: extraDirs, homeDir });
        let res;
        try {
          res = await callRpc(inst, 'StartCascade', primary, { timeoutMs: 10_000 });
        } catch (err) {
          if (fallback && Number(err?.statusCode) === 400) {
            res = await callRpc(inst, 'StartCascade', fallback, { timeoutMs: 10_000 });
          } else {
            if (isTransientOrUnavailableError(err)) {
              tripFailureBackoff(err?.code || err?.statusCode || 'start_cascade_failed');
            }
            throw err;
          }
        }
        const cascadeId = String(res?.cascadeId || '');
        if (!cascadeId) {
          replyError(wsPeer, parsed.id, -32000, 'Desktop StartCascade returned empty cascadeId');
          return;
        }
        const { configOptions, chosenModelId, models } = await buildConfigOptionsPayload(cascadeId);
        sessionConfigs.set(cascadeId, {
          modelId: chosenModelId,
          modeId: 'auto',
          thoughtLevel: String(getDefaultThoughtLevel() || '').trim() || 'high',
          workspacePath: cwd,
          additionalDirectories: extraDirs,
        });
        const st = ensureSessionState(cascadeId);
        st.workspacePath = cwd;
        st.additionalDirectories = extraDirs;
        subscribe(cascadeId);
        onStateChange?.('session_new', { sessionId: cascadeId, engine: 'desktop_rpc' });
        replySuccess(wsPeer, parsed.id, {
          sessionId: cascadeId,
          cwd,
          configOptions,
          models: {
            currentModelId: chosenModelId,
            availableModels: (models?.items || []).map((m) => ({ modelId: m.id, name: m.name })),
          },
        });
        return;
      }

      if (method === 'session/fork') {
        const sourceSessionId = String(parsed.params?.sessionId || currentSessionId || '').trim();
        if (!sourceSessionId) {
          replyError(wsPeer, parsed.id, -32602, 'Missing source sessionId for fork');
          return;
        }
        const cwd = String(parsed.params?.cwd || sessionConfigs.get(sourceSessionId)?.workspacePath || homeDir).trim();
        const { primary, fallback } = buildStartCascadePayload({ cwd, homeDir, sourceSessionId });
        let res;
        try {
          res = await callRpc(inst, 'StartCascade', primary, { timeoutMs: 10_000 });
        } catch (err) {
          if (fallback && Number(err?.statusCode) === 400) {
            res = await callRpc(inst, 'StartCascade', fallback, { timeoutMs: 10_000 });
          } else {
            if (isTransientOrUnavailableError(err)) {
              tripFailureBackoff(err?.code || err?.statusCode || 'fork_cascade_failed');
            }
            throw err;
          }
        }
        const newCascadeId = String(res?.cascadeId || '');
        if (!newCascadeId) {
          replyError(wsPeer, parsed.id, -32000, 'Desktop StartCascade fork returned empty cascadeId');
          return;
        }
        const { configOptions, chosenModelId, models } = await buildConfigOptionsPayload(newCascadeId);
        sessionConfigs.set(newCascadeId, {
          modelId: chosenModelId,
          modeId: sessionConfigs.get(sourceSessionId)?.modeId || 'auto',
          thoughtLevel: sessionConfigs.get(sourceSessionId)?.thoughtLevel || String(getDefaultThoughtLevel() || '').trim() || 'high',
          workspacePath: cwd,
        });
        const st = ensureSessionState(newCascadeId);
        st.workspacePath = cwd;
        subscribe(newCascadeId);
        onStateChange?.('session_fork', { sessionId: newCascadeId, sourceSessionId, engine: 'desktop_rpc' });
        replySuccess(wsPeer, parsed.id, {
          sessionId: newCascadeId,
          cwd,
          configOptions,
          models: {
            currentModelId: chosenModelId,
            availableModels: (models?.items || []).map((m) => ({ modelId: m.id, name: m.name })),
          },
        });
        return;
      }

      if (method === 'session/load' || method === 'session/resume') {
        const sessionId = String(parsed.params?.sessionId || '').trim();
        if (!sessionId) {
          replyError(wsPeer, parsed.id, -32602, 'Missing sessionId');
          return;
        }
        const cwd = String(parsed.params?.cwd || '');
        const existingCfg = sessionConfigs.get(sessionId) || {};
        sessionConfigs.set(sessionId, { ...existingCfg, workspacePath: cwd || existingCfg.workspacePath || '' });
        const st = ensureSessionState(sessionId);
        if (cwd) st.workspacePath = cwd;
        subscribe(sessionId);

        const { configOptions, chosenModelId, models } = await buildConfigOptionsPayload(sessionId);
        replySuccess(wsPeer, parsed.id, {
          sessionId,
          configOptions,
          modes: { currentModeId: existingCfg.modeId || 'auto', availableModes: [] },
          models: {
            currentModelId: chosenModelId,
            availableModels: (models?.items || []).map((m) => ({ modelId: m.id, name: m.name })),
          },
        });

        // Re-emit any pending Desktop interaction immediately
        if (st.pendingPermission) wsPeer.sendText(JSON.stringify(st.pendingPermission));
        if (st.pendingElicitation) wsPeer.sendText(JSON.stringify(st.pendingElicitation));
        return;
      }

      if (method === 'session/set_config_option') {
        const sid = String(parsed.params?.sessionId || currentSessionId || '');
        const cfgId = String(parsed.params?.configId || '');
        const value = String(parsed.params?.value || '');
        if (sid) {
          const cur = sessionConfigs.get(sid) || {};
          if (cfgId === 'model') {
            cur.modelId = value;
            // Honor model family embedded effort suffix on switch (agy 1.5.31)
            const effortMatch = value.match(/-(none|low|medium|high|xhigh)$/i);
            if (effortMatch) {
              cur.thoughtLevel = effortMatch[1].toLowerCase();
            }
          }
          if (cfgId === 'thought_level') cur.thoughtLevel = value;
          sessionConfigs.set(sid, cur);
        }
        const { configOptions } = await buildConfigOptionsPayload(sid);
        replySuccess(wsPeer, parsed.id, { configOptions });
        return;
      }

      if (method === 'session/set_mode') {
        const sid = String(parsed.params?.sessionId || currentSessionId || '');
        const modeId = String(parsed.params?.modeId || '');
        if (sid && modeId) {
          const cur = sessionConfigs.get(sid) || {};
          cur.modeId = modeId;
          sessionConfigs.set(sid, cur);
        }
        replySuccess(wsPeer, parsed.id, { currentModeId: modeId });
        return;
      }

      if (method === 'session/cancel') {
        const sid = String(parsed.params?.sessionId || currentSessionId || '');
        if (sid) {
          await callRpc(inst, 'CancelCascadeInvocation', { cascadeId: sid }, { timeoutMs: 5000 }).catch(() => {});
        }
        replySuccess(wsPeer, parsed.id, { cancelled: Boolean(sid) });
        return;
      }

      if (method === 'session/prompt') {
        const sessionId = String(parsed.params?.sessionId || currentSessionId || '').trim();
        if (!sessionId) {
          replyError(wsPeer, parsed.id, -32602, 'Missing sessionId');
          return;
        }
        const { clientMessageId, steer, forwardParams } = extractAndStripClientMessageId(parsed.params || {});
        const st = ensureSessionState(sessionId);
        subscribe(sessionId);

        if (clientMessageId && acceptedBySession.get(sessionId)?.has(clientMessageId)) {
          try {
            wsPeer.sendText(JSON.stringify({
              jsonrpc: '2.0',
              method: 'ag/prompt_accepted',
              params: { sessionId, clientMessageId, engine: 'desktop_rpc', acceptedAtMs: Date.now(), deduplicated: true },
            }));
          } catch {}
          if (st.inFlight) {
            st.waiters.push({ wsPeer, rpcId: parsed.id });
            return;
          }
          replySuccess(wsPeer, parsed.id, { stopReason: 'end_turn', deduplicated: true });
          return;
        }

        const { text, media } = buildMediaBlocksFromPrompt(forwardParams?.prompt, stateDir);
        const items = [];
        let cleanText = text;
        if (text.startsWith('/')) {
          const firstSpace = text.search(/\s/);
          const cmdName = (firstSpace === -1 ? text.slice(1) : text.slice(1, firstSpace)).trim();
          const slashData = await getSlashCommands().catch(() => null);
          const cmdInfo = slashData?.infoByName?.get(cmdName);
          if (cmdInfo) {
            items.push({ item: { slashCommand: { info: cmdInfo } } });
            const rest = firstSpace === -1 ? '' : text.slice(firstSpace).trim();
            cleanText = rest ? ` ${rest}` : '';
          }
        }
        if (cleanText) {
          items.push({ text: cleanText });
        } else if (items.length === 0 && media.length === 0) {
          items.push({ text: ATTACHMENT_FALLBACK_PROMPT });
        }

        const models = await getAvailableModels().catch(() => null);
        const cfg = sessionConfigs.get(sessionId) || {};
        const extraDirs = Array.isArray(cfg.additionalDirectories) ? cfg.additionalDirectories : [];
        if (extraDirs.length > 0 && items.length > 0 && typeof items[0]?.text === 'string' && !st.emittedExtraDirsHint) {
          st.emittedExtraDirsHint = true;
          items[0].text = `[Additional mounted workspace directories: ${extraDirs.join(', ')}]\n${items[0].text}`;
        }
        const selectedModelId = cfg.modelId || String(getDefaultModel() || '').trim() || models?.defaultModelId || '';
        const modelEnum = models?.enumById?.get(selectedModelId) || '';

        const preTraj = await callRpc(inst, 'GetAllCascadeTrajectories', {}, { timeoutMs: 4000 }).catch(() => null);
        const existingSummary = preTraj?.trajectorySummaries?.[sessionId] || null;
        let baselineStepCount = Number(existingSummary?.stepCount || 0);
        // Warm-load disk-only conversations into Desktop LS memory before sending.
        if (!existingSummary) {
          await callRpc(inst, 'GetCascadeTrajectorySteps', { cascadeId: sessionId, startIndex: 999999 }, { timeoutMs: 6000 }).catch(() => null);
          const refreshed = await callRpc(inst, 'GetCascadeTrajectorySteps', { cascadeId: sessionId, startIndex: 0 }, { timeoutMs: 4000 }).catch(() => null);
          if (Array.isArray(refreshed?.steps)) baselineStepCount = refreshed.steps.length;
        }

        const body = {
          metadata: { ideName: 'ag-mobile-bridge', ideVersion: '0.9.0', extensionVersion: '0.9.0' },
          cascadeId: sessionId,
          items,
          ...(media.length > 0 ? { media } : {}),
          ...(clientMessageId ? { clientMessageId } : {}),
          ...(steer && st.inFlight ? { deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION' } : {}),
          ...(modelEnum
            ? {
              cascadeConfig: {
                plannerConfig: {
                  plannerTypeConfig: cfg.modeId === 'plan' ? { planning: {} } : { conversational: {} },
                  requestedModel: { model: modelEnum },
                },
              },
            }
            : {}),
        };

        try {
          await callRpc(inst, 'SendUserCascadeMessage', body, { timeoutMs: 12_000 });
        } catch (err) {
          if (isTransientOrUnavailableError(err)) {
            tripFailureBackoff(err?.code || err?.statusCode || 'send_message_failed');
          }
          throw err;
        }

        // Accepted by Desktop LS immediately! Emit instant receipt BEFORE awaiting the full turn.
        if (clientMessageId) {
          recordAccepted(sessionId, clientMessageId);
          try {
            wsPeer.sendText(JSON.stringify({
              jsonrpc: '2.0',
              method: 'ag/prompt_accepted',
              params: { sessionId, clientMessageId, engine: 'desktop_rpc', acceptedAtMs: Date.now() },
            }));
          } catch {}
        }

        st.inFlight = true;
        st.status = 'running';
        st.lastPrompt = cleanText || text;
        st.inFlightClientMessageId = clientMessageId || null;
        st.startedAtMs = st.startedAtMs || Date.now();
        st.updatedAtMs = Date.now();
        st.waiters.push({ wsPeer, rpcId: parsed.id });
        onStateChange?.('prompt_started', { sessionId, engine: 'desktop_rpc' });
        startActivePoller(sessionId, { baselineStepCount });
        return;
      }

      replyError(wsPeer, parsed.id, -32601, `Unsupported method on Desktop RPC engine: ${method}`);
    };

    const handleRawText = (text) => {
      if (fallbackBound) return;
      const lines = String(text || '').split('\n');
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        let parsed;
        try { parsed = JSON.parse(trimmed); } catch { continue; }
        handleFrame(parsed).catch((err) => {
          if (parsed?.id !== undefined && parsed?.id !== null) {
            replyError(wsPeer, parsed.id, -32000, err?.message || 'Desktop RPC error');
          }
        });
      }
    };

    const _unusedBind = bindFallback;
    void _unusedBind;

    wsPeer.on('text', handleRawText);
    wsPeer.on('close', () => {
      detached = true;
      if (currentSessionId) {
        subscribersBySession.get(currentSessionId)?.delete(wsPeer);
        currentSessionId = null;
      }
    });

    return () => {
      detached = true;
      if (currentSessionId) {
        subscribersBySession.get(currentSessionId)?.delete(wsPeer);
        currentSessionId = null;
      }
      delegateToFallback?.();
    };
  };

  const getSessionStates = () => {
    const out = {};
    for (const [sid, st] of sessionStates.entries()) {
      out[sid] = {
        inFlight: Boolean(st.inFlight),
        backgroundActive: false,
        status: st.status || 'warm',
        surface: 'desktop',
        engine: 'desktop_rpc',
        workspacePath: st.workspacePath || '',
        ...(Array.isArray(st.additionalDirectories) && st.additionalDirectories.length > 0
          ? { additionalDirectories: st.additionalDirectories }
          : {}),
        createdAtMs: st.createdAtMs || 0,
        activeTool: st.activeTool || '',
        startedAtMs: st.startedAtMs || 0,
        updatedAtMs: st.updatedAtMs || 0,
        lastPrompt: st.lastPrompt || '',
        lastTurnUsage: st.lastTurnUsage || null,
        partialAssistantText: st.partialAssistantText || '',
        inFlightClientMessageId: st.inFlightClientMessageId || null,
        acceptedClientMessageIds: getAcceptedIds(sid),
        pendingPermission: st.pendingPermission || null,
        pendingElicitation: st.pendingElicitation || null,
        turnTelemetry: st.inFlight
          ? {
            toolCallCount: st.toolCallCount || 0,
            autoApprovedCount: st.autoApprovedCount || 0,
            elapsedSec: Math.max(0, Math.floor((Date.now() - (st.startedAtMs || Date.now())) / 1000)),
            consecutiveSameToolCount: 0,
            loopWarning: false,
            loopWarningReason: '',
            activePhase: st.activeTool ? 'tool' : (st.partialAssistantText ? 'responding' : 'thinking'),
            activePhaseStartedAtMs: st.updatedAtMs || st.startedAtMs || 0,
            planEntries: [],
          }
          : null,
      };
    }
    for (const [sid] of acceptedBySession.entries()) {
      const ids = getAcceptedIds(sid);
      if (ids.length === 0) continue;
      if (!out[sid]) {
        out[sid] = {
          inFlight: false,
          status: 'done',
          engine: 'desktop_rpc',
          activeTool: '',
          startedAtMs: 0,
          updatedAtMs: 0,
          partialAssistantText: '',
          inFlightClientMessageId: null,
          acceptedClientMessageIds: ids,
        };
      } else {
        out[sid].acceptedClientMessageIds = ids;
      }
    }
    return out;
  };

  const getSubscriberCount = () => {
    let count = 0;
    for (const set of subscribersBySession.values()) {
      for (const peer of set) {
        if (!peer.closed) count += 1;
      }
    }
    return count;
  };

  const getRuntimeStats = () => {
    const inFlightSessionIds = [];
    for (const [sid, st] of sessionStates.entries()) {
      if (st.inFlight) inFlightSessionIds.push(sid);
    }
    return {
      desktopRpcInFlightCount: inFlightSessionIds.length,
      desktopRpcInFlightSessionIds: inFlightSessionIds,
    };
  };

  const shutdown = async () => {
    stopped = true;
    for (const sid of Array.from(activePollers.keys())) {
      stopPoller(sid);
    }
    subscribersBySession.clear();
  };

  return {
    getHealthStatus,
    getLiveInstance,
    getAvailableModels,
    getSlashCommands,
    getQuotaFallbackItems,
    updateConversationAnnotations,
    deleteConversation,
    setAdditionalDirectoriesForSession,
    runSideQuestion,
    callRpcForTesting: (inst, method, body, opts) => callRpc(inst, method, body, opts),
    attachPeer,
    getSessionStates,
    getSubscriberCount,
    getRuntimeStats,
    shutdown,
  };
}
