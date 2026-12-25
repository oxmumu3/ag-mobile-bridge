import { execFile } from 'node:child_process';
import { childProxyEnv, resolveIsolatedProxy } from './proxy.mjs';

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,119}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripAnsi(raw) {
  return String(raw || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function runAgyExec(agyBin, args, { env = process.env, cwd = undefined, timeoutMs = 15_000, execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      agyBin,
      args,
      {
        env,
        ...(cwd ? { cwd } : {}),
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = stripAnsi(stderr || stdout || err.message || 'agy command failed').trim();
          const wrapped = new Error(msg.slice(0, 320) || 'agy command failed');
          wrapped.exitCode = typeof err.code === 'number' ? err.code : null;
          reject(wrapped);
          return;
        }
        resolve({
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      },
    );
  });
}

export function validateSafeCustomizationName(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!SAFE_NAME_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    const err = new Error('Invalid plugin or MCP server name.');
    err.statusCode = 400;
    throw err;
  }
  return trimmed;
}

export function parseAgyPluginListJson(rawStdout) {
  const trimmed = stripAnsi(rawStdout).trim();
  if (!trimmed) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.plugins) ? parsed.plugins : null);
  if (!list) return [];
  const items = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) continue;
    items.push({
      name,
      enabled: Boolean(entry.enabled),
      version: typeof entry.version === 'string' ? entry.version.trim() : '',
      source: typeof entry.source === 'string' ? entry.source.trim() : 'local',
      skillsCount: Array.isArray(entry.skills) ? entry.skills.length : 0,
      hooksCount: Array.isArray(entry.hooks) ? entry.hooks.length : 0,
    });
  }
  items.sort((a, b) => (Number(b.enabled) - Number(a.enabled)) || a.name.localeCompare(b.name));
  return items;
}

export function parseAgyMcpListOutput(rawStdout) {
  const lines = stripAnsi(rawStdout).replace(/\r/g, '\n').split('\n');
  const items = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^NAME\s+TYPE\s+STATUS/i.test(line) || /^No MCP servers/i.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._@-]*)\s+(stdio|http|sse|[A-Za-z0-9_-]+)\s+(enabled|disabled|[A-Za-z0-9_-]+)(?:\s+.*)?$/i);
    if (!match) continue;
    const name = match[1].trim();
    const type = match[2].trim().toLowerCase();
    const status = match[3].trim().toLowerCase();
    items.push({
      name,
      type,
      status,
      enabled: status === 'enabled' || status === 'connected' || status === 'active',
    });
  }
  items.sort((a, b) => (Number(b.enabled) - Number(a.enabled)) || a.name.localeCompare(b.name));
  return items;
}

export function parseAgyConversationsListOutput(rawStdout) {
  const text = stripAnsi(rawStdout).replace(/\r/g, '\n');
  const lines = text.split('\n');
  let totalCount = 0;
  let totalSizeText = '';
  const items = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const headerMatch = line.match(/^Saved conversations:\s*(\d+)\s*\(total\s+([^)]+)\)/i);
    if (headerMatch) {
      totalCount = Number(headerMatch[1]) || 0;
      totalSizeText = headerMatch[2].trim();
      continue;
    }
    if (/^ID\s+SIZE\s+MODIFIED/i.test(line) || /^Showing\s+\d+\s+of/i.test(line)) continue;
    const rowMatch = line.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+([0-9.]+\s*[KMGTP]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+([A-Za-z_-]+)\s*(.*)$/i,
    );
    if (!rowMatch) continue;
    items.push({
      id: rowMatch[1],
      shortId: rowMatch[1].slice(0, 8),
      sizeText: rowMatch[2].trim(),
      modifiedText: rowMatch[3].trim(),
      status: rowMatch[4].trim().toLowerCase(),
      title: (rowMatch[5] || '').trim() || rowMatch[1].slice(0, 8),
    });
  }

  return {
    totalCount: totalCount || items.length,
    totalSizeText: totalSizeText || (items.length === 0 ? '0 B' : ''),
    items,
  };
}

export async function getSharedCliServerStatus({ agyBin, execFileImpl = execFile } = {}) {
  try {
    const { stdout, stderr } = await runAgyExec(agyBin, ['server', 'status'], {
      timeoutMs: 4000,
      execFileImpl,
    });
    const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
    const running = /\brunning\b|\bactive\b|\bpid\b/i.test(combined) && !/\bnot running\b|\binactive\b|\bstopped\b/i.test(combined);
    return {
      supported: true,
      running,
      detail: combined.split('\n')[0]?.slice(0, 160) || '',
    };
  } catch (err) {
    const msg = String(err?.message || '');
    if (/unknown command|not found/i.test(msg)) {
      return { supported: false, running: false, detail: '' };
    }
    const inactive = /\bnot running\b|\binactive\b|\bstopped\b/i.test(msg);
    return {
      supported: true,
      running: false,
      detail: inactive ? msg.split('\n')[0].slice(0, 160) : msg.slice(0, 160),
    };
  }
}

export async function manageSharedCliServer({ agyBin, action = 'status', execFileImpl = execFile } = {}) {
  const cleanAction = String(action || 'status').trim().toLowerCase();
  if (!['start', 'stop', 'restart', 'status'].includes(cleanAction)) {
    const err = new Error(`Unsupported CLI server action: ${cleanAction}`);
    err.statusCode = 400;
    throw err;
  }
  if (cleanAction === 'status') {
    return { ok: true, ...(await getSharedCliServerStatus({ agyBin, execFileImpl })) };
  }
  const args = cleanAction === 'restart' ? ['server', 'restart', '--wait'] : ['server', cleanAction];
  await runAgyExec(agyBin, args, { timeoutMs: 12_000, execFileImpl }).catch((err) => {
    if (cleanAction === 'stop' && /not running|inactive/i.test(err.message)) return;
    throw err;
  });
  const status = await getSharedCliServerStatus({ agyBin, execFileImpl });
  return { ok: true, ...status };
}

export async function listCustomizations({ agyBin, execFileImpl = execFile } = {}) {
  const [pluginsRes, mcpRes, serverStatus] = await Promise.all([
    runAgyExec(agyBin, ['plugin', 'list', '--json'], { timeoutMs: 8000, execFileImpl }).catch(() => ({ stdout: '[]' })),
    runAgyExec(agyBin, ['mcp', 'list'], { timeoutMs: 8000, execFileImpl }).catch(() => ({ stdout: '' })),
    getSharedCliServerStatus({ agyBin, execFileImpl }),
  ]);
  return {
    ok: true,
    plugins: parseAgyPluginListJson(pluginsRes.stdout),
    mcpServers: parseAgyMcpListOutput(mcpRes.stdout),
    cliServer: serverStatus,
  };
}

export async function togglePlugin({ agyBin, name, enabled, execFileImpl = execFile } = {}) {
  const target = validateSafeCustomizationName(name);
  const sub = enabled ? 'enable' : 'disable';
  await runAgyExec(agyBin, ['plugin', sub, target], { timeoutMs: 12_000, execFileImpl });
  return { ok: true, name: target, enabled: Boolean(enabled) };
}

export async function toggleMcpServer({ agyBin, name, enabled, execFileImpl = execFile } = {}) {
  const target = validateSafeCustomizationName(name);
  const sub = enabled ? 'enable' : 'disable';
  await runAgyExec(agyBin, ['mcp', sub, target], { timeoutMs: 12_000, execFileImpl });
  return { ok: true, name: target, enabled: Boolean(enabled) };
}

export async function listConversationStorage({ agyBin, limit = 30, execFileImpl = execFile } = {}) {
  const clamped = Math.max(1, Math.min(100, Number(limit) || 30));
  const { stdout } = await runAgyExec(
    agyBin,
    ['conversations', 'list', '--limit', String(clamped), '--sort', 'size'],
    { timeoutMs: 10_000, execFileImpl },
  );
  return {
    ok: true,
    ...parseAgyConversationsListOutput(stdout),
  };
}

export async function compactConversations({
  agyBin,
  sessionIds = [],
  dryRun = false,
  undo = false,
  execFileImpl = execFile,
} = {}) {
  const cleanIds = [];
  for (const rawId of Array.isArray(sessionIds) ? sessionIds : []) {
    const trimmed = String(rawId || '').trim();
    if (!trimmed) continue;
    if (!UUID_RE.test(trimmed)) {
      const err = new Error(`Invalid conversation UUID: ${trimmed}`);
      err.statusCode = 400;
      throw err;
    }
    cleanIds.push(trimmed);
  }
  const args = ['conversations', 'compact'];
  if (undo) {
    if (cleanIds.length === 0) {
      const err = new Error('Undo requires at least one conversation UUID.');
      err.statusCode = 400;
      throw err;
    }
    args.push('--undo');
  } else if (dryRun) {
    args.push('--dry-run');
  } else {
    args.push('--yes');
  }
  args.push(...cleanIds);
  const { stdout, stderr } = await runAgyExec(agyBin, args, { timeoutMs: 30_000, execFileImpl });
  const message = stripAnsi(`${stdout}\n${stderr}`).trim().slice(0, 600);
  const refreshed = await listConversationStorage({ agyBin, limit: 30, execFileImpl }).catch(() => null);
  return {
    ok: true,
    dryRun: Boolean(dryRun),
    undo: Boolean(undo),
    message,
    ...(refreshed ? { storage: refreshed } : {}),
  };
}

export async function deleteConversationViaCli({ agyBin, sessionId, execFileImpl = execFile } = {}) {
  const cleanId = String(sessionId || '').trim();
  if (!UUID_RE.test(cleanId)) {
    const err = new Error('Invalid conversation UUID.');
    err.statusCode = 400;
    throw err;
  }
  await runAgyExec(agyBin, ['conversations', 'clean', '--yes', cleanId], {
    timeoutMs: 12_000,
    execFileImpl,
  });
  return { ok: true, sessionId: cleanId, engine: 'cli' };
}

export async function runSideQuestionViaCli({
  agyBin,
  cwd,
  sessionTitle = '',
  recentContext = '',
  question = '',
  resolveProxy = () => resolveIsolatedProxy({ allowEphemeral: false }),
  timeoutMs = 55_000,
  execFileImpl = execFile,
} = {}) {
  const cleanQ = String(question || '').trim();
  if (!cleanQ) {
    const err = new Error('Side question cannot be empty.');
    err.statusCode = 400;
    throw err;
  }
  const startedAt = Date.now();
  let proxy = { proxyUrl: null, cleanup: async () => {} };
  try {
    proxy = await resolveProxy();
  } catch {}
  const env = childProxyEnv(proxy);
  const promptParts = [
    'You are answering a quick side question (/btw) alongside an active coding session.',
    'Rules: Answer concisely in the language of the question. Read-only inspection only; never edit, write, or delete files.',
  ];
  if (sessionTitle) promptParts.push(`Session title: ${sessionTitle}`);
  if (recentContext) promptParts.push(`Recent session context:\n${String(recentContext).slice(0, 2400)}`);
  promptParts.push(`Side question:\n${cleanQ}`);

  try {
    const { stdout } = await runAgyExec(
      agyBin,
      ['--no-server', '--sandbox', '--output-format', 'json', '-p', promptParts.join('\n\n')],
      { env, cwd, timeoutMs, execFileImpl },
    );
    let answer = stripAnsi(stdout).trim();
    let toolCallCount = 0;
    try {
      const parsed = JSON.parse(answer);
      if (typeof parsed?.response === 'string') {
        answer = parsed.response.trim();
      }
      if (Number.isFinite(Number(parsed?.num_turns))) {
        toolCallCount = Math.max(0, Number(parsed.num_turns) - 1);
      }
    } catch {}
    return {
      ok: true,
      question: cleanQ,
      answer: answer || '(No response)',
      toolCallCount,
      engine: 'cli',
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    try { await proxy?.cleanup?.(); } catch {}
  }
}
