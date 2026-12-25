import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Decode file:// URIs or percent-encoded local filesystem paths returned by Antigravity / agy acp.
 */
export function decodeWorkspacePath(raw) {
  if (typeof raw !== 'string') return '';
  let candidate = raw.trim();
  if (!candidate) return '';

  if (candidate.startsWith('file://')) {
    try {
      const parsed = new URL(candidate);
      candidate = decodeURIComponent(parsed.pathname);
    } catch {
      candidate = candidate.replace(/^file:\/\//, '');
    }
  } else if (/%[0-9a-fA-F]{2}/.test(candidate)) {
    try {
      candidate = decodeURIComponent(candidate);
    } catch {}
  }

  // Collapse duplicate slashes without stripping leading slash
  candidate = candidate.replace(/\/{2,}/g, '/');
  if (candidate.length > 1 && candidate.endsWith('/')) {
    candidate = candidate.slice(0, -1);
  }
  return candidate;
}

export function parseWorkspaceUrisColumn(rawColumn) {
  if (typeof rawColumn !== 'string' || !rawColumn.trim()) return [];
  try {
    const parsed = JSON.parse(rawColumn);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(decodeWorkspacePath).filter(Boolean);
  } catch {
    const single = decodeWorkspacePath(rawColumn);
    return single ? [single] : [];
  }
}

/**
 * Pick the true project workspace from a session's `workspace_uris` list.
 * When `agy acp` inherits a process cwd (such as `~` / `/Users/<name>`) alongside the
 * requested project folder, prefer the specific non-home project directory over bare `/` or `~`.
 */
export function selectPrimaryWorkspacePath(workspacePaths, { homeDir = os.homedir() } = {}) {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) return '';
  const normalizedHome = decodeWorkspacePath(homeDir || '');
  const cleaned = workspacePaths
    .map(decodeWorkspacePath)
    .filter((p) => Boolean(p) && p !== '/');
  if (cleaned.length === 0) return '';

  const specific = cleaned.find((p) => p !== normalizedHome && !isEphemeralTmpWorkspace(p));
  if (specific) return specific;

  const nonHome = cleaned.find((p) => p !== normalizedHome);
  if (nonHome) return nonHome;

  return cleaned[0];
}

export function formatDisplayPath(absPath, homeDir = os.homedir()) {
  if (!absPath) return '';
  const icloudRoot = path.join(homeDir, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  if (absPath === icloudRoot) return '~/iCloud';
  if (absPath.startsWith(icloudRoot + path.sep)) {
    return '~/iCloud/' + absPath.slice(icloudRoot.length + 1);
  }
  if (absPath === homeDir) return '~';
  if (absPath.startsWith(homeDir + path.sep)) {
    return '~/' + absPath.slice(homeDir.length + 1);
  }
  return absPath;
}

export function makeWorkspaceId(absPath) {
  return 'ws-' + crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 10);
}

const lastGoodRowsByDbPath = new Map();
const projectFolderCacheByDir = new Map();

/**
 * Resolve a Desktop project UUID (e.g. from conversation_summaries.project_id)
 * back to its primary local folder path using ~/.gemini/config/projects/*.json.
 */
export function resolveFolderForDesktopProjectId(
  projectId,
  { homeDir = os.homedir(), projectsDir } = {},
) {
  const pid = String(projectId || '').trim();
  if (!pid || pid === 'default-cli-project') return '';
  const resolvedDir = projectsDir || path.join(homeDir, '.gemini', 'config', 'projects');
  if (!fs.existsSync(resolvedDir)) return '';

  let dirMtimeMs = 0;
  try {
    dirMtimeMs = fs.statSync(resolvedDir).mtimeMs || 0;
  } catch {
    return '';
  }

  let cached = projectFolderCacheByDir.get(resolvedDir);
  if (!cached || cached.dirMtimeMs !== dirMtimeMs || Date.now() - cached.loadedAtMs > 15_000) {
    const map = new Map();
    let entries = [];
    try {
      entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch {
      return '';
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(fs.readFileSync(path.join(resolvedDir, ent.name), 'utf8'));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const id = String(parsed.id || ent.name.replace(/\.json$/i, '')).trim();
      if (!id || id === 'default-cli-project') continue;
      const resources = parsed?.projectResources?.resources;
      if (!Array.isArray(resources)) continue;
      let folderPath = '';
      for (const res of resources) {
        const uri = res?.folderUri || res?.gitFolder?.folderUri || '';
        const decoded = decodeWorkspacePath(uri);
        if (decoded) {
          folderPath = decoded;
          break;
        }
      }
      if (folderPath) map.set(id, folderPath);
    }
    cached = { dirMtimeMs, loadedAtMs: Date.now(), map };
    projectFolderCacheByDir.set(resolvedDir, cached);
  }
  return cached.map.get(pid) || '';
}

/**
 * Query conversation_summaries.db strictly read-only (`open: true, readOnly: true`).
 * Never writes or alters WAL locks owned by running desktop Antigravity.
 */
export function readConversationDbMetadata(dbPaths, { homeDir = os.homedir() } = {}) {
  const byId = new Map();
  for (const entry of dbPaths) {
    const dbPath = typeof entry === 'string' ? entry : entry?.path;
    const defaultSurface = typeof entry === 'string' ? 'desktop' : (entry?.surface || 'desktop');
    if (!dbPath || !fs.existsSync(dbPath)) continue;
    let db;
    let rows = [];
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 3000 });
      try {
        rows = db.prepare(`
          SELECT conversation_id, title, workspace_uris, project_id, status, source, agent_name,
                 parent_conversation_id, nesting_depth, not_fully_idle, killed, non_top_level, has_waiting_steps, last_modified_time
          FROM conversation_summaries
        `).all();
      } catch {
        try {
          rows = db.prepare(`
            SELECT conversation_id, title, workspace_uris, project_id, status, source,
                   parent_conversation_id, nesting_depth, not_fully_idle, killed, last_modified_time
            FROM conversation_summaries
          `).all();
        } catch {
          rows = db.prepare(`
            SELECT conversation_id, title, workspace_uris, status, source,
                   parent_conversation_id, nesting_depth, not_fully_idle, killed, last_modified_time
            FROM conversation_summaries
          `).all();
        }
      }
      lastGoodRowsByDbPath.set(dbPath, rows);
    } catch {
      // Gracefully tolerate transiently locked/missing SQLite DBs using last-known rows
      rows = lastGoodRowsByDbPath.get(dbPath) || [];
    } finally {
      try { db?.close(); } catch {}
    }
    for (const row of rows) {
      let workspacePaths = parseWorkspaceUrisColumn(row.workspace_uris);
      const projectId = typeof row.project_id === 'string' ? row.project_id : '';
      let workspacePath = selectPrimaryWorkspacePath(workspacePaths, { homeDir });
      if (!workspacePath && projectId) {
        const mapped = resolveFolderForDesktopProjectId(projectId, { homeDir });
        if (mapped) {
          workspacePaths = [mapped];
          workspacePath = mapped;
        }
      }
      const normalizedHome = decodeWorkspacePath(homeDir || '');
      const additionalWorkspacePaths = workspacePaths.filter(
        (p) => Boolean(p) && p !== '/' && p !== workspacePath && (workspacePath === normalizedHome || p !== normalizedHome) && !isEphemeralTmpWorkspace(p),
      );
      const existing = byId.get(row.conversation_id);
      const lastModifiedMs = row.last_modified_time ? Date.parse(row.last_modified_time) : 0;
      if (!existing || lastModifiedMs >= (existing.lastModifiedMs || 0)) {
        byId.set(row.conversation_id, {
          conversationId: row.conversation_id,
          title: typeof row.title === 'string' ? row.title : '',
          workspacePaths,
          workspacePath,
          additionalWorkspacePaths,
          projectId,
          dbStatus: typeof row.status === 'string' ? row.status : '',
          source: typeof row.source === 'string' ? row.source : '',
          agentName: typeof row.agent_name === 'string' ? row.agent_name.trim() : '',
          parentConversationId: typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '',
          nestingDepth: Number(row.nesting_depth || 0),
          notFullyIdle: Boolean(row.not_fully_idle),
          killed: Boolean(row.killed),
          nonTopLevel: Boolean(row.non_top_level),
          hasWaitingSteps: Boolean(row.has_waiting_steps),
          lastModifiedMs: Number.isFinite(lastModifiedMs) ? lastModifiedMs : 0,
          surface: defaultSurface,
        });
      }
    }
  }
  return byId;
}

export function isEphemeralTmpWorkspace(absPath) {
  return typeof absPath === 'string' && (
    absPath.startsWith('/private/tmp/') ||
    absPath.startsWith('/tmp/') ||
    absPath.startsWith('/var/folders/')
  );
}

/**
 * Aggregate known workspaces from discovered sessions + default fallbacks (e.g. ~/Repos, ~/iCloud/Agent).
 */
export function buildWorkspaceSummaries(sessions, { homeDir = os.homedir(), extraPaths = [] } = {}) {
  const map = new Map();

  const ensureWs = (rawPath) => {
    const absPath = decodeWorkspacePath(rawPath);
    if (!absPath) return null;
    if (!map.has(absPath)) {
      const exists = fs.existsSync(absPath);
      const hasAgentsMd = exists && (
        fs.existsSync(path.join(absPath, 'AGENTS.md')) ||
        fs.existsSync(path.join(absPath, '.agent', 'policy.md'))
      );
      map.set(absPath, {
        id: makeWorkspaceId(absPath),
        name: path.basename(absPath) || absPath,
        path: absPath,
        displayPath: formatDisplayPath(absPath, homeDir),
        hasAgentsMd,
        exists,
        sessionCount: 0,
        activeCount: 0,
        lastModifiedMs: 0,
      });
    }
    return map.get(absPath);
  };

  for (const s of sessions) {
    if (!s.workspacePath) continue;
    if (isEphemeralTmpWorkspace(s.workspacePath) && s.status !== 'running' && s.status !== 'question') {
      continue;
    }
    const ws = ensureWs(s.workspacePath);
    if (!ws) continue;
    ws.sessionCount += 1;
    if (s.status === 'running' || s.status === 'question') {
      ws.activeCount += 1;
    }
    if ((s.updatedAtMs || 0) > ws.lastModifiedMs) {
      ws.lastModifiedMs = s.updatedAtMs || 0;
    }
  }

  for (const p of extraPaths) {
    if (p && fs.existsSync(p)) ensureWs(p);
  }

  const list = Array.from(map.values()).filter((w) => w.sessionCount > 0 || w.exists);
  list.sort((a, b) => {
    if (b.sessionCount !== a.sessionCount) return b.sessionCount - a.sessionCount;
    return a.name.localeCompare(b.name);
  });
  return list;
}

/**
 * Safely browse child directories within `homeDir` for the remote Workspace Picker sheet.
 */
export function browseWorkspaceDir(requestedPath, { homeDir = os.homedir() } = {}) {
  const realHome = fs.realpathSync(homeDir);
  const candidate = requestedPath ? decodeWorkspacePath(requestedPath) : realHome;
  const targetAbs = path.resolve(candidate);

  if (!fs.existsSync(targetAbs)) {
    const err = new Error('Directory does not exist');
    err.statusCode = 404;
    throw err;
  }

  const realTarget = fs.realpathSync(targetAbs);
  if (realTarget !== realHome && !realTarget.startsWith(realHome + path.sep)) {
    const err = new Error('Access outside home directory is forbidden');
    err.statusCode = 403;
    throw err;
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isDirectory()) {
    const err = new Error('Path is not a directory');
    err.statusCode = 400;
    throw err;
  }

  const shortcuts = [];
  const candidates = [
    { name: 'Home', path: realHome },
    { name: 'Repos', path: path.join(realHome, 'Repos') },
    { name: 'Agent', path: path.join(realHome, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Agent') },
    { name: 'iCloud Drive', path: path.join(realHome, 'Library', 'Mobile Documents', 'com~apple~CloudDocs') },
  ];
  for (const sc of candidates) {
    if (fs.existsSync(sc.path)) {
      shortcuts.push({
        name: sc.name,
        path: sc.path,
        displayPath: formatDisplayPath(sc.path, realHome),
      });
    }
  }

  let entries = [];
  try {
    const dirents = fs.readdirSync(realTarget, { withFileTypes: true });
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      if (d.name.startsWith('.') || d.name === 'node_modules' || d.name === 'DerivedData') continue;
      const full = path.join(realTarget, d.name);
      let hasAgentsMd = false;
      let isGitRepo = false;
      try {
        hasAgentsMd = fs.existsSync(path.join(full, 'AGENTS.md')) || fs.existsSync(path.join(full, '.agent', 'policy.md'));
        isGitRepo = fs.existsSync(path.join(full, '.git'));
      } catch {}
      entries.push({
        name: d.name,
        path: full,
        displayPath: formatDisplayPath(full, realHome),
        hasAgentsMd,
        isGitRepo,
      });
    }
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      const err = new Error('Permission denied reading directory');
      err.statusCode = 403;
      throw err;
    }
    throw e;
  }

  entries.sort((a, b) => {
    if (a.hasAgentsMd !== b.hasAgentsMd) return a.hasAgentsMd ? -1 : 1;
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const parentPath = realTarget === realHome ? null : path.dirname(realTarget);

  return {
    currentPath: realTarget,
    displayPath: formatDisplayPath(realTarget, realHome),
    parentPath,
    hasAgentsMd: fs.existsSync(path.join(realTarget, 'AGENTS.md')),
    shortcuts,
    directories: entries.slice(0, 120),
  };
}

const SKIP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '.build',
  'Pods',
  'DerivedData',
  '.next',
  'dist',
  '.cache',
  '__pycache__',
  '.venv',
]);

const DENIED_FILE_BASENAMES = new Set([
  '.env',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const DENIED_FILE_EXTENSIONS = new Set(['.p8', '.pem', '.key', '.p12', '.mobileprovision', '.keystore']);
const DENIED_PATH_MARKERS = [
  `${path.sep}.ssh`,
  `${path.sep}.gnupg`,
  `${path.sep}.aws`,
  `${path.sep}.kube`,
  `${path.sep}.appstoreconnect`,
  `${path.sep}.config${path.sep}gcloud`,
  `${path.sep}Library${path.sep}Keychains`,
];

function isDeniedEntryName(name) {
  const lower = String(name || '').toLowerCase();
  if (DENIED_FILE_BASENAMES.has(lower) || lower.startsWith('.env.')) return true;
  if (DENIED_FILE_EXTENSIONS.has(path.extname(lower))) return true;
  return false;
}

function isDeniedAbsPath(realPath) {
  for (const m of DENIED_PATH_MARKERS) {
    if (realPath === m || realPath.includes(m + path.sep) || realPath.endsWith(m)) return true;
  }
  return false;
}

function inferWorkspaceEntryKind(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.heic'].includes(ext)) return 'image';
  if (['.mp4', '.mov', '.m4v', '.webm'].includes(ext)) return 'video';
  if (['.mp3', '.m4a', '.wav', '.aac', '.flac', '.ogg', '.opus'].includes(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.txt' || ext === '.log') return 'text';
  if (ext === '.zip' || ext === '.gz' || ext === '.tgz' || ext === '.tar') return 'archive';
  if (['.swift', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.py', '.go', '.rs', '.java', '.kt', '.c', '.cc', '.cpp', '.h', '.sh', '.zsh', '.json', '.yaml', '.yml', '.toml', '.css', '.sql', '.rb', '.xml', '.csv'].includes(ext)) return 'code';
  return 'file';
}

function resolveConfinedWorkspaceRoot(workspacePath, homeDir) {
  const decoded = decodeWorkspacePath(workspacePath || '');
  if (!decoded || !path.isAbsolute(decoded) || decoded.includes('\0') || !fs.existsSync(decoded)) {
    const err = new Error('Workspace directory not found');
    err.statusCode = 404;
    throw err;
  }
  const realHome = fs.realpathSync(homeDir);
  const realRoot = fs.realpathSync(decoded);
  if (realRoot !== realHome && !realRoot.startsWith(realHome + path.sep)) {
    const err = new Error('Access outside home directory is forbidden');
    err.statusCode = 403;
    throw err;
  }
  if (isDeniedAbsPath(realRoot)) {
    const err = new Error('Sensitive directory access denied');
    err.statusCode = 403;
    throw err;
  }
  if (!fs.statSync(realRoot).isDirectory()) {
    const err = new Error('Workspace path is not a directory');
    err.statusCode = 400;
    throw err;
  }
  return realRoot;
}

/**
 * Bounded BFS search of workspace files for `@` composer mention autocomplete.
 */
export function searchWorkspaceFiles(workspacePath, query = '', { homeDir = os.homedir(), limit = 30, maxVisited = 3000 } = {}) {
  const realRoot = resolveConfinedWorkspaceRoot(workspacePath, homeDir);
  const needle = String(query || '').trim().toLowerCase();
  const cappedLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const matches = [];
  const queue = [''];
  let visited = 0;

  while (queue.length > 0 && visited < maxVisited && matches.length < cappedLimit * 3) {
    const relDir = queue.shift();
    const absDir = relDir ? path.join(realRoot, relDir) : realRoot;
    let dirents = [];
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (visited >= maxVisited) break;
      visited += 1;
      if (d.name.startsWith('.') && d.name !== '.github') {
        if (isDeniedEntryName(d.name) || SKIP_SCAN_DIRS.has(d.name) || d.isDirectory()) continue;
      }
      if (d.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(d.name)) continue;
        const nextRel = relDir ? `${relDir}/${d.name}` : d.name;
        const absSub = path.join(realRoot, nextRel);
        try {
          if (isDeniedAbsPath(fs.realpathSync(absSub))) continue;
        } catch { continue; }
        queue.push(nextRel);
        continue;
      }
      if (!d.isFile() || isDeniedEntryName(d.name)) continue;
      const relFile = relDir ? `${relDir}/${d.name}` : d.name;
      if (!needle || relFile.toLowerCase().includes(needle) || d.name.toLowerCase().includes(needle)) {
        const lowerName = d.name.toLowerCase();
        const score = !needle
          ? relFile.split('/').length
          : (lowerName.startsWith(needle) ? 0 : (lowerName.includes(needle) ? 1 : 2));
        matches.push({
          score,
          relativePath: relFile,
          name: d.name,
          absolutePath: path.join(realRoot, relFile),
          kind: inferWorkspaceEntryKind(d.name),
        });
      }
    }
  }

  matches.sort((a, b) => (a.score - b.score) || (a.relativePath.length - b.relativePath.length) || a.relativePath.localeCompare(b.relativePath));
  return matches.slice(0, cappedLimit).map(({ score: _score, ...rest }) => rest);
}

/**
 * Safe read-only directory listing inside a workspace for mobile file browsing.
 */
export function listWorkspaceTree(workspacePath, relSubpath = '', { homeDir = os.homedir(), limit = 200 } = {}) {
  const realRoot = resolveConfinedWorkspaceRoot(workspacePath, homeDir);
  const rawSub = String(relSubpath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const cleanSub = rawSub ? path.posix.normalize(rawSub) : '';
  if (cleanSub === '..' || cleanSub.startsWith('../') || cleanSub.includes('\0')) {
    const err = new Error('Path traversal outside workspace forbidden');
    err.statusCode = 403;
    throw err;
  }
  const absTarget = cleanSub && cleanSub !== '.' ? path.resolve(realRoot, cleanSub) : realRoot;
  if (!fs.existsSync(absTarget)) {
    const err = new Error('Subdirectory not found');
    err.statusCode = 404;
    throw err;
  }
  const realTarget = fs.realpathSync(absTarget);
  if ((realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) || isDeniedAbsPath(realTarget)) {
    const err = new Error('Access outside workspace or sensitive path denied');
    err.statusCode = 403;
    throw err;
  }
  if (!fs.statSync(realTarget).isDirectory()) {
    const err = new Error('Target is not a directory');
    err.statusCode = 400;
    throw err;
  }

  const effectiveRel = realTarget === realRoot ? '' : path.relative(realRoot, realTarget).split(path.sep).join('/');
  const cappedLimit = Math.max(1, Math.min(500, Number(limit) || 200));
  const entries = [];
  let dirents = [];
  try {
    dirents = fs.readdirSync(realTarget, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      const err = new Error('Permission denied reading directory');
      err.statusCode = 403;
      throw err;
    }
    throw e;
  }

  for (const d of dirents) {
    if (d.name === '.git' || SKIP_SCAN_DIRS.has(d.name)) continue;
    if (isDeniedEntryName(d.name)) continue;
    const absItem = path.join(realTarget, d.name);
    let st;
    try {
      const realItem = fs.realpathSync(absItem);
      if (!realItem.startsWith(realRoot + path.sep) || isDeniedAbsPath(realItem)) continue;
      st = fs.statSync(realItem);
    } catch { continue; }
    const relItem = effectiveRel ? `${effectiveRel}/${d.name}` : d.name;
    entries.push({
      name: d.name,
      relativePath: relItem,
      absolutePath: absItem,
      isDirectory: st.isDirectory(),
      sizeBytes: st.isDirectory() ? 0 : st.size,
      kind: st.isDirectory() ? 'directory' : inferWorkspaceEntryKind(d.name),
    });
  }

  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const parentPath = effectiveRel ? (path.posix.dirname(effectiveRel) === '.' ? '' : path.posix.dirname(effectiveRel)) : null;
  return {
    ok: true,
    workspacePath: realRoot,
    relativePath: effectiveRel,
    parentRelativePath: parentPath,
    entries: entries.slice(0, cappedLimit),
  };
}
