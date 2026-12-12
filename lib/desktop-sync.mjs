import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensurePrivateDir, resolveStateDir, writeJsonAtomic } from './config.mjs';
import { showMacNotification } from './notify.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function safeRealpath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function decodeFileUriToPath(uri) {
  const raw = String(uri || '').trim();
  if (!raw || !raw.startsWith('file://')) return '';
  try {
    return fileURLToPath(raw);
  } catch {
    const stripped = raw.replace(/^file:\/\//i, '');
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }
}

function collectProjectResourceUris(projectObj) {
  const resources = projectObj?.projectResources?.resources;
  if (!Array.isArray(resources)) return [];
  const uris = [];
  for (const res of resources) {
    if (res?.folderUri) uris.push(res.folderUri);
    if (res?.gitFolder?.folderUri) uris.push(res.gitFolder.folderUri);
  }
  return uris;
}

/**
 * Match a workspace directory against Desktop's ~/.gemini/config/projects/*.json registry.
 */
export function resolveDesktopProjectForCwd(
  cwd,
  { homeDir = os.homedir(), projectsDir } = {},
) {
  if (!cwd) {
    return { matched: false, projectId: '', projectName: '' };
  }
  const resolvedProjectsDir = projectsDir || path.join(homeDir, '.gemini', 'config', 'projects');
  const normalizedCwd = safeRealpath(cwd);
  if (!fs.existsSync(resolvedProjectsDir)) {
    return { matched: false, projectId: '', projectName: path.basename(normalizedCwd) };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(resolvedProjectsDir, { withFileTypes: true });
  } catch {
    return { matched: false, projectId: '', projectName: path.basename(normalizedCwd) };
  }

  const matches = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const filePath = path.join(resolvedProjectsDir, ent.name);
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.id === 'default-cli-project' || parsed.sidecar) continue;

    const projectId = String(parsed.id || ent.name.replace(/\.json$/i, '')).trim();
    if (!projectId) continue;

    let fileTimeMs = 0;
    try {
      const st = fs.statSync(filePath);
      fileTimeMs = st.birthtimeMs || st.mtimeMs || 0;
    } catch {}

    const isDesktopNative =
      typeof parsed.isWorkspaceOnly === 'boolean' ||
      Boolean(parsed.permissionGrants?.v2Migrated);

    for (const uri of collectProjectResourceUris(parsed)) {
      const rawPath = decodeFileUriToPath(uri);
      if (!rawPath) continue;
      const resPath = safeRealpath(rawPath);
      const exact = normalizedCwd === resPath;
      const nested = normalizedCwd.startsWith(
        resPath.endsWith(path.sep) ? resPath : resPath + path.sep,
      );
      if (!exact && !nested) continue;
      matches.push({
        id: projectId,
        name: String(parsed.name || path.basename(resPath)),
        resPath,
        isDesktopNative,
        fileTimeMs,
      });
    }
  }

  if (matches.length === 0) {
    return { matched: false, projectId: '', projectName: path.basename(normalizedCwd) };
  }

  matches.sort((a, b) => {
    if (b.resPath.length !== a.resPath.length) return b.resPath.length - a.resPath.length;
    if (a.isDesktopNative !== b.isDesktopNative) return a.isDesktopNative ? -1 : 1;
    if (a.fileTimeMs !== b.fileTimeMs) return a.fileTimeMs - b.fileTimeMs;
    return a.id.localeCompare(b.id);
  });

  return {
    matched: true,
    projectId: matches[0].id,
    projectName: matches[0].name,
  };
}

/**
 * Resolve the preferred macOS launcher .app bundle for reopening Antigravity Desktop
 * (honoring isolated per-app proxy wrapper bundles in ~/Applications when present).
 */
export function resolveDesktopLauncherApp({ overrideApp = '', homeDir = os.homedir() } = {}) {
  if (process.platform !== 'darwin') {
    return { supported: false, appPath: '', appName: '', isCustomLauncher: false };
  }

  const candidates = [];
  if (typeof overrideApp === 'string' && overrideApp.trim()) {
    candidates.push(overrideApp.trim());
  }
  if (process.env.AG_ISOLATED_LAUNCHER_APP) {
    candidates.push(process.env.AG_ISOLATED_LAUNCHER_APP.trim());
  }

  const userAppsDir = path.join(homeDir, 'Applications');
  if (fs.existsSync(userAppsDir)) {
    try {
      const entries = fs.readdirSync(userAppsDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || !ent.name.endsWith('.app')) continue;
        const fullPath = path.join(userAppsDir, ent.name);
        if (fs.existsSync(path.join(fullPath, 'Contents', 'Helpers', 'mihomo'))) {
          candidates.push(fullPath);
        }
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || !ent.name.endsWith('.app')) continue;
        if (/^antigravity/i.test(ent.name) && ent.name !== 'Antigravity.app') {
          candidates.push(path.join(userAppsDir, ent.name));
        }
      }
    } catch {}
  }

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) {
      const appName = path.basename(cand, '.app');
      return {
        supported: true,
        appPath: cand,
        appName,
        isCustomLauncher: cand !== '/Applications/Antigravity.app',
      };
    }
  }

  const standardApp = '/Applications/Antigravity.app';
  if (fs.existsSync(standardApp)) {
    return {
      supported: true,
      appPath: standardApp,
      appName: 'Antigravity',
      isCustomLauncher: false,
    };
  }

  return { supported: false, appPath: '', appName: '', isCustomLauncher: false };
}

let desktopProcCache = { atMs: 0, value: null };

/**
 * Inspect whether macOS Antigravity.app (and its hub language_server) is currently running
 * and when it started (`startedAtMs`).
 */
export function detectRunningDesktopApp({ forceFresh = false } = {}) {
  if (process.platform !== 'darwin') {
    return { supported: false, running: false, pid: null, hubPid: null, startedAtMs: 0 };
  }
  const now = Date.now();
  if (!forceFresh && desktopProcCache.value && now - desktopProcCache.atMs < 5_000) {
    return desktopProcCache.value;
  }

  let mainPid = null;
  let hubPid = null;
  let startedAtMs = 0;

  try {
    let out = '';
    if (fs.existsSync('/usr/bin/pgrep')) {
      try {
        const pgrepOut = execFileSync('/usr/bin/pgrep', ['-f', '/Antigravity.app/'], {
          encoding: 'utf8',
          timeout: 1200,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const pids = Array.from(
          new Set(
            pgrepOut
              .split(/\r?\n/)
              .map((line) => Number(line.trim()))
              .filter((pid) => Number.isInteger(pid) && pid > 0),
          ),
        );
        if (pids.length === 0) {
          const emptyValue = { supported: true, running: false, pid: null, hubPid: null, startedAtMs: 0 };
          desktopProcCache = { atMs: now, value: emptyValue };
          return emptyValue;
        }
        out = execFileSync('/bin/ps', ['-p', pids.join(','), '-o', 'pid=,lstart=,command='], {
          env: { ...process.env, LC_ALL: 'C' },
          encoding: 'utf8',
          timeout: 2000,
        });
      } catch (err) {
        if (err?.status === 1) {
          const emptyValue = { supported: true, running: false, pid: null, hubPid: null, startedAtMs: 0 };
          desktopProcCache = { atMs: now, value: emptyValue };
          return emptyValue;
        }
        out = execFileSync('/bin/ps', ['-axo', 'pid=,lstart=,command='], {
          env: { ...process.env, LC_ALL: 'C' },
          encoding: 'utf8',
          timeout: 2500,
        });
      }
    } else {
      out = execFileSync('/bin/ps', ['-axo', 'pid=,lstart=,command='], {
        env: { ...process.env, LC_ALL: 'C' },
        encoding: 'utf8',
        timeout: 2500,
      });
    }
    const lineRe = /^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/;
    for (const rawLine of out.split('\n')) {
      const m = rawLine.trim().match(lineRe);
      if (!m) continue;
      const pid = Number(m[1]);
      const lstart = m[2];
      const cmd = m[3];
      if (
        cmd.includes('/Antigravity.app/Contents/MacOS/Antigravity') &&
        !cmd.includes('--type=') &&
        !cmd.includes('Helper')
      ) {
        mainPid = pid;
        const parsed = Date.parse(lstart);
        if (Number.isFinite(parsed) && parsed > 0) {
          startedAtMs = startedAtMs ? Math.min(startedAtMs, parsed) : parsed;
        }
      } else if (
        cmd.includes('/Antigravity.app/Contents/Resources/bin/language_server') &&
        cmd.includes('--subclient_type hub')
      ) {
        hubPid = pid;
        const parsed = Date.parse(lstart);
        if (!startedAtMs && Number.isFinite(parsed) && parsed > 0) {
          startedAtMs = parsed;
        }
      }
    }
  } catch {}

  const value = {
    supported: true,
    running: Boolean(mainPid || hubPid),
    pid: mainPid,
    hubPid,
    startedAtMs,
  };
  desktopProcCache = { atMs: now, value };
  return value;
}

export function isMacScreenLocked() {
  if (process.platform !== 'darwin') return false;
  try {
    const out = execFileSync('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out);
  } catch {
    return false;
  }
}

export function deriveShortTitle(prompt, maxLen = 36) {
  let text = String(prompt || '');
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1];
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<DESKTOP_HANDOFF_CONTEXT[\s\S]*?<\/DESKTOP_HANDOFF_CONTEXT>/gi, ' ')
    .replace(/\r\n/g, '\n')
    .trim();
  const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
  const sentence = (firstLine.split(/[。！？!?\n]/).find((s) => s.trim()) || firstLine).trim();
  if (!sentence) return '';
  return sentence.length > maxLen ? `${sentence.slice(0, maxLen - 1).trimEnd()}…` : sentence;
}

/**
 * Inspect step count and max step index of `conversations/<id>.db` read-only.
 */
export function inspectTrajectoryDbStats(convDbPath) {
  if (!convDbPath || !fs.existsSync(convDbPath)) {
    return { exists: false, stepCount: 0, maxIdx: -1, source: 0 };
  }
  let db = null;
  try {
    db = new DatabaseSync(convDbPath, { open: true, readOnly: true, timeout: 200 });
    const row = db.prepare('SELECT count(*) AS c, max(idx) AS m FROM steps').get();
    let source = 0;
    try {
      const mRow = db.prepare('SELECT source FROM trajectory_meta LIMIT 1').get();
      source = Number(mRow?.source || 0);
    } catch {}
    const stepCount = Number(row?.c || 0);
    const maxIdx = row?.m === null || row?.m === undefined ? -1 : Number(row.m);
    return { exists: true, stepCount, maxIdx, source };
  } catch {
    return { exists: true, stepCount: -1, maxIdx: -1, source: 0 };
  } finally {
    try { db?.close(); } catch {}
  }
}

// VACUUM INTO uses a consistent SQLite read transaction, including committed WAL pages.
// The only writable destination is a new file in the bridge's private backup directory.
function snapshotDatabase(src, dest, record) {
  const previous = inspectTrajectoryDbStats(dest);
  const minIdx = Math.max(previous.maxIdx, record?.maxStepIdx ?? -1);
  const minCount = Math.max(previous.stepCount, record?.stepCount ?? 0);
  const live = inspectTrajectoryDbStats(src);
  if (!live.exists || live.maxIdx < minIdx || live.stepCount < minCount) return null;
  const tmp = dest + '.tmp-' + process.pid + '-' + Date.now();
  let db;
  try {
    db = new DatabaseSync(src, { readOnly: true, timeout: 200 });
    db.prepare('VACUUM INTO ?').run(tmp);
    const copy = inspectTrajectoryDbStats(tmp);
    if (!copy.exists || copy.maxIdx < minIdx || copy.stepCount < minCount) return null;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, dest);
    return copy;
  } catch {
    return null;
  } finally {
    db?.close();
    fs.rmSync(tmp, { force: true });
  }
}

// Compatibility with older callers. Metadata belongs to the desktop application.
export function promoteConversationForDesktop() {
  return { ok: false, error: 'Desktop storage is read-only.' };
}

/**
 * Coordinate mobile -> Desktop synchronization, anti-overwrite backups, and 1-tap safe Desktop reload.
 */
export function createDesktopSyncManager({
  stateDir,
  homeDir = os.homedir(),
  getConfig,
  getActiveWorkerSessionIds = () => new Set(),
  terminateIdleWorkers = async () => {},
  getRunningSessions = () => [],
  onChanged = () => {},
} = {}) {
  const resolvedStateDir = resolveStateDir(stateDir);
  const stateFilePath = path.join(resolvedStateDir, 'desktop-sync.json');
  const backupsRoot = path.join(resolvedStateDir, 'mobile-backups');

  const loadState = () => {
    if (!fs.existsSync(stateFilePath)) {
      return { autoReloadWhenLocked: false, sessions: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      return {
        autoReloadWhenLocked: Boolean(parsed?.autoReloadWhenLocked),
        sessions: parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      };
    } catch {
      return { autoReloadWhenLocked: false, sessions: {} };
    }
  };

  let state = loadState();
  let reloadInFlightPromise = null;
  let autoReloadTimer = null;
  let lastMacRemindAtMs = 0;

  const saveState = () => {
    writeJsonAtomic(stateFilePath, state, 0o600);
  };

  const snapshotSessionFiles = (sessionId) => {
    const cleanId = String(sessionId || '').trim();
    if (!UUID_RE.test(cleanId)) return null;

    const desktopDir = path.join(homeDir, '.gemini', 'antigravity');
    const convDbPath = path.join(desktopDir, 'conversations', `${cleanId}.db`);
    const convPbPath = path.join(desktopDir, 'conversations', `${cleanId}.pb`);
    const annPath = path.join(desktopDir, 'annotations', `${cleanId}.pbtxt`);
    const logsDir = path.join(desktopDir, 'brain', cleanId, '.system_generated', 'logs');

    const destDir = path.join(backupsRoot, cleanId);
    ensurePrivateDir(destDir);

    const stats = snapshotDatabase(convDbPath, path.join(destDir, 'conversation.db'), state.sessions[cleanId]);
    if (!stats) return null;
    if (fs.existsSync(convPbPath)) {
      try {
        fs.copyFileSync(convPbPath, path.join(destDir, 'conversation.pb'));
      } catch {}
    }
    if (fs.existsSync(annPath)) {
      try {
        fs.copyFileSync(annPath, path.join(destDir, 'annotation.pbtxt'));
      } catch {}
    }
    for (const logName of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const srcLog = path.join(logsDir, logName);
      if (fs.existsSync(srcLog)) {
        try {
          fs.copyFileSync(srcLog, path.join(destDir, logName));
        } catch {}
      }
    }
    return stats;
  };

  const scheduleAutoReloadIfLocked = () => {
    if (!state.autoReloadWhenLocked || process.platform !== 'darwin') return;
    if (autoReloadTimer) clearTimeout(autoReloadTimer);
    autoReloadTimer = setTimeout(async () => {
      autoReloadTimer = null;
      if (!state.autoReloadWhenLocked || !isMacScreenLocked()) return;
      const app = detectRunningDesktopApp({ forceFresh: true });
      if (!app.running) return;
      try {
        await reloadDesktopSafely({ force: false });
      } catch {}
    }, 5_000);
    autoReloadTimer.unref?.();
  };

  const recordMobileTurn = (sessionId, { workspacePath = '', title = '', prompt = '' } = {}) => {
    const cleanId = String(sessionId || '').trim();
    if (!UUID_RE.test(cleanId)) return;

    const nowMs = Date.now();
    const prev = state.sessions[cleanId] || {};
    const effectiveWs = workspacePath || prev.workspacePath || '';
    const projectRes = effectiveWs ? resolveDesktopProjectForCwd(effectiveWs, { homeDir }) : { projectId: '' };
    const projectId = projectRes.projectId || prev.projectId || '';
    const effectiveTitle = title || prev.title || deriveShortTitle(prompt) || '';

    const dbStats = snapshotSessionFiles(cleanId);
    const maxStepIdx = dbStats && dbStats.maxIdx >= 0
      ? Math.max(prev.maxStepIdx ?? -1, dbStats.maxIdx)
      : (prev.maxStepIdx ?? -1);
    const stepCount = dbStats && dbStats.stepCount >= 0
      ? Math.max(prev.stepCount ?? 0, dbStats.stepCount)
      : (prev.stepCount ?? 0);

    state.sessions[cleanId] = {
      updatedAtMs: nowMs,
      maxStepIdx,
      stepCount,
      workspacePath: effectiveWs,
      projectId,
      title: effectiveTitle,
      prompt: prompt ? String(prompt).slice(0, 240) : (prev.prompt || ''),
      promotedAtMs: 0,
    };
    saveState();

    const desktop = detectRunningDesktopApp();
    if (desktop.running) {
      if (state.autoReloadWhenLocked && isMacScreenLocked()) {
        scheduleAutoReloadIfLocked();
      } else if (nowMs - lastMacRemindAtMs > 10 * 60_000) {
        lastMacRemindAtMs = nowMs;
        showMacNotification({
          title: 'AG Mobile · 手机端有新进展',
          subtitle: effectiveTitle || `#${cleanId.slice(0, 8)}`,
          body: '回电脑继续操作前，请在手机点「同步到电脑桌面」防覆盖。',
        });
      }
    }

    onChanged('mobile_turn_recorded');
  };

  const promoteDetachedSessionIfTracked = (sessionId) => {
    const cleanId = String(sessionId || '').trim();
    const rec = state.sessions[cleanId];
    if (!rec) return;
    const dbStats = snapshotSessionFiles(cleanId);
    if (dbStats && dbStats.maxIdx > (rec.maxStepIdx ?? -1)) {
      rec.maxStepIdx = dbStats.maxIdx;
      rec.stepCount = Math.max(rec.stepCount || 0, dbStats.stepCount);
    }
    saveState();
  };

  const evaluateSyncStatus = () => {
    const cfg = typeof getConfig === 'function' ? getConfig() : {};
    const launcher = resolveDesktopLauncherApp({
      overrideApp: cfg?.desktopLauncherApp || '',
      homeDir,
    });
    const desktop = detectRunningDesktopApp();
    const pendingSessionIds = [];
    const overwrittenSessionIds = [];
    const desktopDir = path.join(homeDir, '.gemini', 'antigravity');
    const nowMs = Date.now();
    let mutated = false;

    for (const [sid, rec] of Object.entries(state.sessions)) {
      if (!UUID_RE.test(sid) || !rec || typeof rec !== 'object') continue;
      const convDbPath = path.join(desktopDir, 'conversations', `${sid}.db`);
      const backupDbPath = path.join(backupsRoot, sid, 'conversation.db');
      const hasBackup = fs.existsSync(backupDbPath);

      if (hasBackup && (rec.maxStepIdx ?? -1) >= 0) {
        const liveStats = inspectTrajectoryDbStats(convDbPath);
        if (!liveStats.exists || (liveStats.stepCount >= 0 && (liveStats.maxIdx < rec.maxStepIdx || liveStats.stepCount < (rec.stepCount ?? 0)))) {
          overwrittenSessionIds.push(sid);
          continue;
        }
      }

      if (desktop.running) {
        if ((rec.updatedAtMs || 0) > (desktop.startedAtMs || 0)) {
          pendingSessionIds.push(sid);
        } else if (nowMs - (rec.updatedAtMs || 0) > 7 * 86_400_000) {
          delete state.sessions[sid];
          mutated = true;
        }
      }
    }

    if (mutated) saveState();

    return {
      supported: launcher.supported,
      desktopRunning: desktop.running,
      desktopStartedAtMs: desktop.startedAtMs || 0,
      launcherName: launcher.appName || 'Antigravity',
      isCustomLauncher: launcher.isCustomLauncher,
      pendingCount: pendingSessionIds.length,
      pendingSessionIds,
      overwrittenCount: overwrittenSessionIds.length,
      overwrittenSessionIds,
      autoReloadWhenLocked: Boolean(state.autoReloadWhenLocked),
    };
  };

  const annotateOverview = (overview) => {
    const sync = evaluateSyncStatus();
    const pendingSet = new Set(sync.pendingSessionIds);
    const overwrittenSet = new Set(sync.overwrittenSessionIds);
    const sessions = (overview.sessions || []).map((s) => ({
      ...s,
      pendingDesktopReload: pendingSet.has(s.id),
      overwrittenByDesktop: overwrittenSet.has(s.id),
    }));
    return {
      ...overview,
      sessions,
      desktopSync: sync,
    };
  };

  const annotateSessionDetail = (detail) => {
    if (!detail) return detail;
    const sync = evaluateSyncStatus();
    return {
      ...detail,
      pendingDesktopReload: sync.pendingSessionIds.includes(detail.id),
      overwrittenByDesktop: sync.overwrittenSessionIds.includes(detail.id),
    };
  };

  const restoreBackupToDesktop = () => ({
    ok: false, error: 'Desktop storage is read-only. Review the snapshot under mobile-backups on your Mac.',
  });

  const reloadDesktopSafely = async ({ force = false } = {}) => {
    if (process.platform !== 'darwin') {
      return {
        ok: false,
        reloaded: false,
        busy: false,
        runningTitles: [],
        message: 'Desktop app reload is only applicable on macOS.',
      };
    }
    if (reloadInFlightPromise) {
      return reloadInFlightPromise;
    }

    const cfg = typeof getConfig === 'function' ? getConfig() : {};
    const launcher = resolveDesktopLauncherApp({
      overrideApp: cfg?.desktopLauncherApp || '',
      homeDir,
    });
    if (!launcher.supported || !launcher.appPath) {
      return {
        ok: false,
        reloaded: false,
        busy: false,
        runningTitles: [],
        message: 'Antigravity.app not found on this Mac.',
      };
    }

    const runningList = getRunningSessions() || [];
    if (runningList.length > 0) {
      const runningTitles = runningList.slice(0, 3).map((s) => s.title || s.shortId || s.id);
      return {
        ok: false,
        reloaded: false,
        busy: true,
        runningTitles,
        launcherName: launcher.appName,
        message: `电脑端当前有 ${runningList.length} 个任务正在执行（${runningTitles.join('、')}），请等执行完成后再安全刷新。`,
      };
    }

    const run = (async () => {
      // 1. Flush and close idle bridge ACP workers so SQLite WAL is cleanly closed
      await terminateIdleWorkers();

      // 2. Take fresh pre-quit snapshots of all tracked mobile sessions
      const syncBefore = evaluateSyncStatus();
      const targetIds = Array.from(new Set([
        ...syncBefore.pendingSessionIds,
        ...Object.keys(state.sessions),
      ]));
      for (const sid of targetIds) {
        const stats = snapshotSessionFiles(sid);
        if (stats && stats.maxIdx >= 0 && state.sessions[sid]) {
          state.sessions[sid].maxStepIdx = Math.max(state.sessions[sid].maxStepIdx ?? -1, stats.maxIdx);
          state.sessions[sid].stepCount = Math.max(state.sessions[sid].stepCount ?? 0, stats.stepCount);
        }
      }

      // 3. Gracefully quit running Antigravity.app and wait for hub language_server exit
      const beforeProc = detectRunningDesktopApp({ forceFresh: true });
      if ((getRunningSessions() || []).length > 0) return { ok: false, busy: true, reloaded: false };
      if (beforeProc.running) {
        try {
          execFileSync('/usr/bin/osascript', ['-e', 'tell application "Antigravity" to quit'], {
            timeout: 4000,
            stdio: 'ignore',
          });
        } catch {
          return { ok: false, reloaded: false, message: '电脑端未能正常退出，请稍后重试。' };
        }
        const quitDeadline = Date.now() + 7_500;
        while (Date.now() < quitDeadline) {
          const cur = detectRunningDesktopApp({ forceFresh: true });
          if (!cur.running) break;
          await new Promise((r) => setTimeout(r, 250));
        }
      }

      if (detectRunningDesktopApp({ forceFresh: true }).running) {
        return { ok: false, reloaded: false, message: '电脑端仍在运行，已停止刷新。' };
      }
      const syncedCount = 0;
      const openChild = spawn('/usr/bin/open', ['-a', launcher.appPath], {
        detached: true,
        stdio: 'ignore',
      });
      openChild.unref();

      let afterProc = detectRunningDesktopApp({ forceFresh: true });
      const launchDeadline = Date.now() + 5_000;
      while (Date.now() < launchDeadline) {
        await new Promise((r) => setTimeout(r, 300));
        afterProc = detectRunningDesktopApp({ forceFresh: true });
        if (afterProc.running && (!beforeProc.pid || afterProc.pid !== beforeProc.pid)) {
          break;
        }
      }

      if (!afterProc.running || (beforeProc.pid && beforeProc.pid === afterProc.pid)) {
        return { ok: false, reloaded: false, message: '请在电脑端确认应用是否已重新启动。' };
      }
      saveState();
      onChanged('desktop_reloaded');

      return {
        ok: true,
        reloaded: true,
        busy: false,
        runningTitles: [],
        syncedCount: syncBefore.pendingCount || syncedCount,
        launcherName: launcher.appName,
        newPid: afterProc.pid || null,
        message: `已通过「${launcher.appName}」安全刷新电脑端`,
      };
    })();

    const tracked = run.finally(() => {
      if (reloadInFlightPromise === tracked) {
        reloadInFlightPromise = null;
      }
    });
    reloadInFlightPromise = tracked;
    return tracked;
  };

  const setAutoReloadWhenLocked = (enabled) => {
    state.autoReloadWhenLocked = Boolean(enabled);
    saveState();
    onChanged('desktop_sync_settings');
    return {
      ok: true,
      autoReloadWhenLocked: state.autoReloadWhenLocked,
    };
  };

  return {
    recordMobileTurn,
    promoteDetachedSessionIfTracked,
    evaluateSyncStatus,
    annotateOverview,
    annotateSessionDetail,
    reloadDesktopSafely,
    restoreBackupToDesktop,
    setAutoReloadWhenLocked,
  };
}
