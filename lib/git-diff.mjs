import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DENIED_DIR_SEGMENTS = [
  `${path.sep}.ssh`,
  `${path.sep}.gnupg`,
  `${path.sep}.aws`,
  `${path.sep}.kube`,
  `${path.sep}.appstoreconnect`,
  `${path.sep}.config${path.sep}gcloud`,
  `${path.sep}Library${path.sep}Keychains`,
];

function execGit(args, { cwd, timeout = 5000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout, maxBuffer }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

function isConfinedPath(realCandidate, realRoot) {
  return realCandidate === realRoot || realCandidate.startsWith(realRoot + path.sep);
}

function hasDeniedSegment(realPath) {
  for (const seg of DENIED_DIR_SEGMENTS) {
    if (realPath === seg || realPath.includes(seg + path.sep) || realPath.endsWith(seg)) {
      return true;
    }
  }
  return false;
}

export function resolveSafeWorkspaceDir(rawPath, { homeDir = os.homedir() } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { error: 'Missing workspace path', status: 400 };
  }
  const cleaned = rawPath.trim();
  if (!path.isAbsolute(cleaned) || cleaned.includes('\0')) {
    return { error: 'Workspace path must be an absolute path', status: 400 };
  }
  if (!fs.existsSync(cleaned)) {
    return { error: 'Workspace directory not found', status: 404 };
  }
  let realDir;
  let st;
  try {
    realDir = fs.realpathSync(cleaned);
    st = fs.statSync(realDir);
  } catch {
    return { error: 'Unable to access workspace directory', status: 404 };
  }
  if (!st.isDirectory()) {
    return { error: 'Workspace path is not a directory', status: 400 };
  }

  let realHome;
  try {
    realHome = fs.realpathSync(homeDir);
  } catch {
    return { error: 'Invalid home directory', status: 500 };
  }
  if (!isConfinedPath(realDir, realHome)) {
    return { error: 'Workspace outside allowed home directory', status: 403 };
  }
  if (hasDeniedSegment(realDir)) {
    return { error: 'Sensitive directory access denied', status: 403 };
  }
  return { realDir, realHome };
}

function parsePorcelainStatusZ(rawStdout) {
  const tokens = String(rawStdout || '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const code = `${x}${y}`;
    const relPath = rec.slice(3);
    if (!relPath) continue;

    let oldPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      if (i + 1 < tokens.length) {
        oldPath = tokens[i + 1] || null;
        i += 1;
      }
    }

    let status = 'modified';
    if (code === '??') {
      status = 'untracked';
    } else if (x === 'R' || y === 'R') {
      status = 'renamed';
    } else if (x === 'D' || y === 'D') {
      status = 'deleted';
    } else if (x === 'A' || y === 'A') {
      status = 'added';
    }

    entries.push({ path: relPath, oldPath, status, code });
  }
  return entries;
}

function truncatePatch(patchText, maxPatchBytes) {
  const buf = Buffer.from(patchText, 'utf8');
  if (buf.length <= maxPatchBytes) {
    return { patch: patchText, truncated: false };
  }
  const sliced = buf.subarray(0, maxPatchBytes).toString('utf8');
  const lastNewline = sliced.lastIndexOf('\n');
  const clean = lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced;
  return { patch: `${clean}\n... (truncated)`, truncated: true };
}

function countDiffStats(patchText) {
  let additions = 0;
  let deletions = 0;
  for (const line of patchText.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

function buildUntrackedFilePatch(realRepoRoot, relPath, maxPatchBytes) {
  const candidate = path.resolve(realRepoRoot, relPath);
  if (!candidate.startsWith(realRepoRoot + path.sep) || !fs.existsSync(candidate)) {
    return { isBinary: false, truncated: false, patch: '', additions: 0, deletions: 0 };
  }
  let realFile;
  let st;
  try {
    realFile = fs.realpathSync(candidate);
    st = fs.statSync(realFile);
  } catch {
    return { isBinary: false, truncated: false, patch: '', additions: 0, deletions: 0 };
  }
  if (!realFile.startsWith(realRepoRoot + path.sep) || !st.isFile()) {
    return { isBinary: false, truncated: false, patch: '', additions: 0, deletions: 0 };
  }

  const maxReadBytes = Math.min(st.size, Math.max(4096, maxPatchBytes * 2));
  const fd = fs.openSync(realFile, 'r');
  let buf;
  try {
    buf = Buffer.alloc(maxReadBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxReadBytes, 0);
    buf = buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }

  const probe = buf.subarray(0, Math.min(4096, buf.length));
  if (probe.includes(0)) {
    return {
      isBinary: true,
      truncated: false,
      patch: `Binary file ${relPath} (${st.size} bytes)`,
      additions: 0,
      deletions: 0,
    };
  }

  const text = buf.toString('utf8').replace(/\r\n/g, '\n');
  const lines = text.length === 0 ? [] : (text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n'));
  const body = lines.map((l) => `+${l}`).join('\n');
  const header = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@`;
  const rawPatch = body ? `${header}\n${body}` : header;
  const { patch, truncated: patchTruncated } = truncatePatch(rawPatch, maxPatchBytes);
  const { additions, deletions } = countDiffStats(patch);
  return {
    isBinary: false,
    truncated: patchTruncated || st.size > maxReadBytes,
    patch,
    additions,
    deletions,
  };
}

export async function collectWorkspaceGitDiff(
  workspacePath,
  { homeDir = os.homedir(), maxFiles = 80, maxPatchBytes = 32_768 } = {},
) {
  const safe = resolveSafeWorkspaceDir(workspacePath, { homeDir });
  if (safe.error) {
    const err = new Error(safe.error);
    err.statusCode = safe.status;
    throw err;
  }

  let repoRoot = '';
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], { cwd: safe.realDir, timeout: 4000 });
    repoRoot = fs.realpathSync(stdout.trim());
  } catch {
    return {
      ok: true,
      isGitRepo: false,
      repoRoot: '',
      branch: '',
      summary: {
        filesChanged: 0,
        additions: 0,
        deletions: 0,
        totalFilesChanged: 0,
        filesTruncated: false,
      },
      files: [],
    };
  }

  if (!isConfinedPath(repoRoot, safe.realHome) || hasDeniedSegment(repoRoot)) {
    const err = new Error('Git repository outside allowed directory');
    err.statusCode = 403;
    throw err;
  }

  let branch = 'HEAD';
  try {
    const { stdout } = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, timeout: 3000 });
    if (stdout.trim()) branch = stdout.trim();
  } catch {}

  let hasHead = false;
  try {
    await execGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot, timeout: 3000 });
    hasHead = true;
  } catch {}

  const { stdout: statusStdout } = await execGit(
    ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall', '-z'],
    { cwd: repoRoot, timeout: 5000 },
  );
  const allEntries = parsePorcelainStatusZ(statusStdout);
  const entries = allEntries.slice(0, Math.max(1, maxFiles));

  const files = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const entry of entries) {
    if (entry.status === 'untracked') {
      const built = buildUntrackedFilePatch(repoRoot, entry.path, maxPatchBytes);
      totalAdditions += built.additions;
      totalDeletions += built.deletions;
      files.push({
        path: entry.path,
        status: entry.status,
        additions: built.additions,
        deletions: built.deletions,
        isBinary: built.isBinary,
        truncated: built.truncated,
        patch: built.patch,
      });
      continue;
    }

    let rawDiff = '';
    try {
      const args = hasHead
        ? ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--', entry.path]
        : ['-c', 'core.quotepath=false', 'diff', '--', entry.path];
      const res = await execGit(args, { cwd: repoRoot, timeout: 5000 });
      rawDiff = res.stdout;
      if (!rawDiff.trim() && entry.oldPath) {
        const renameRes = await execGit(
          hasHead
            ? ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--', entry.path, entry.oldPath]
            : ['-c', 'core.quotepath=false', 'diff', '--', entry.path, entry.oldPath],
          { cwd: repoRoot, timeout: 5000 },
        );
        rawDiff = renameRes.stdout;
      }
      if (!rawDiff.trim()) {
        const cachedRes = await execGit(
          ['-c', 'core.quotepath=false', 'diff', '--cached', '--', entry.path],
          { cwd: repoRoot, timeout: 5000 },
        );
        rawDiff = cachedRes.stdout;
      }
    } catch {
      rawDiff = '';
    }

    const isBinary = /(^|\n)Binary files .* differ/i.test(rawDiff) || rawDiff.includes('GIT binary patch');
    if (isBinary) {
      files.push({
        path: entry.path,
        status: entry.status,
        additions: 0,
        deletions: 0,
        isBinary: true,
        truncated: false,
        patch: `Binary file ${entry.path} modified`,
      });
      continue;
    }

    const { patch, truncated } = truncatePatch(rawDiff.trimEnd(), maxPatchBytes);
    const { additions, deletions } = countDiffStats(patch);
    totalAdditions += additions;
    totalDeletions += deletions;
    files.push({
      path: entry.path,
      status: entry.status,
      additions,
      deletions,
      isBinary: false,
      truncated,
      patch,
    });
  }

  return {
    ok: true,
    isGitRepo: true,
    repoRoot,
    branch,
    summary: {
      filesChanged: files.length,
      additions: totalAdditions,
      deletions: totalDeletions,
      totalFilesChanged: allEntries.length,
      filesTruncated: allEntries.length > entries.length,
    },
    files,
  };
}

export async function revertWorkspaceFile(
  workspacePath,
  relFilePath,
  { homeDir = os.homedir() } = {},
) {
  if (typeof relFilePath !== 'string' || !relFilePath.trim()) {
    const err = new Error('Missing filePath');
    err.statusCode = 400;
    throw err;
  }
  const cleanRel = relFilePath.trim();
  if (path.isAbsolute(cleanRel) || cleanRel.includes('\0')) {
    const err = new Error('filePath must be a relative path inside the repository');
    err.statusCode = 400;
    throw err;
  }
  const segments = cleanRel.split(/[\\/]+/);
  if (segments.some((s) => s === '..' || s === '.') || segments[0] === '.git') {
    const err = new Error('Invalid or forbidden repository filePath');
    err.statusCode = 400;
    throw err;
  }

  const safe = resolveSafeWorkspaceDir(workspacePath, { homeDir });
  if (safe.error) {
    const err = new Error(safe.error);
    err.statusCode = safe.status;
    throw err;
  }

  let repoRoot = '';
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], { cwd: safe.realDir, timeout: 4000 });
    repoRoot = fs.realpathSync(stdout.trim());
  } catch {
    const err = new Error('Workspace is not a Git repository');
    err.statusCode = 400;
    throw err;
  }
  if (!isConfinedPath(repoRoot, safe.realHome) || hasDeniedSegment(repoRoot)) {
    const err = new Error('Git repository outside allowed directory');
    err.statusCode = 403;
    throw err;
  }

  const targetAbs = path.resolve(repoRoot, cleanRel);
  if (!targetAbs.startsWith(repoRoot + path.sep)) {
    const err = new Error('Path traversal outside repository forbidden');
    err.statusCode = 403;
    throw err;
  }

  const { stdout: statusOut } = await execGit(
    ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--', cleanRel],
    { cwd: repoRoot, timeout: 4000 },
  );
  const parsed = parsePorcelainStatusZ(statusOut);
  const match = parsed.find((e) => e.path === cleanRel) || parsed[0];
  if (!match) {
    const err = new Error('No uncommitted changes found for this file');
    err.statusCode = 404;
    throw err;
  }

  if (match.status === 'untracked') {
    if (fs.existsSync(targetAbs)) {
      const parentReal = fs.realpathSync(path.dirname(targetAbs));
      if (!isConfinedPath(parentReal, repoRoot)) {
        const err = new Error('Target parent directory outside repository');
        err.statusCode = 403;
        throw err;
      }
      const lst = fs.lstatSync(targetAbs);
      if (lst.isDirectory()) {
        const err = new Error('Refusing to unlink a directory');
        err.statusCode = 400;
        throw err;
      }
      fs.unlinkSync(targetAbs);
    }
    return { ok: true, revertedPath: cleanRel };
  }

  let hasHead = false;
  try {
    await execGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot, timeout: 3000 });
    hasHead = true;
  } catch {}

  try {
    await execGit(['restore', '--staged', '--worktree', '--', cleanRel], { cwd: repoRoot, timeout: 5000 });
  } catch {
    if (!hasHead || match.code[0] === 'A') {
      await execGit(['rm', '-f', '--cached', '--', cleanRel], { cwd: repoRoot, timeout: 5000 });
      if (fs.existsSync(targetAbs) && !fs.lstatSync(targetAbs).isDirectory()) {
        fs.unlinkSync(targetAbs);
      }
    } else {
      await execGit(['checkout', 'HEAD', '--', cleanRel], { cwd: repoRoot, timeout: 5000 });
    }
  }

  return { ok: true, revertedPath: cleanRel };
}

function validateSafeRelGitPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const cleaned = rawPath.trim().replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('-') || path.isAbsolute(cleaned)) {
    return null;
  }
  const normalized = path.posix.normalize(cleaned);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null;
  }
  return normalized;
}

export async function commitWorkspaceChanges(
  workspacePath,
  { message, filePaths, homeDir = os.homedir() } = {},
) {
  const commitMsg = String(message || '').trim();
  if (!commitMsg) {
    const err = new Error('Commit message is required');
    err.statusCode = 400;
    throw err;
  }
  if (commitMsg.length > 2000) {
    const err = new Error('Commit message exceeds 2000 characters');
    err.statusCode = 400;
    throw err;
  }

  const safe = resolveSafeWorkspaceDir(workspacePath, { homeDir });
  if (safe.error) {
    const err = new Error(safe.error);
    err.statusCode = safe.status;
    throw err;
  }

  let repoRoot = '';
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], { cwd: safe.realDir, timeout: 4000 });
    repoRoot = fs.realpathSync(stdout.trim());
  } catch {
    const err = new Error('Workspace is not a Git repository');
    err.statusCode = 400;
    throw err;
  }
  if (!isConfinedPath(repoRoot, safe.realHome) || hasDeniedSegment(repoRoot)) {
    const err = new Error('Git repository outside allowed directory');
    err.statusCode = 403;
    throw err;
  }

  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const execOpts = { cwd: repoRoot, timeout: 10_000, env: gitEnv };
  const statusRes = await new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall', '-z'],
      execOpts,
      (err, stdout, stderr) => {
        if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
        else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
  const entries = parsePorcelainStatusZ(statusRes.stdout);
  if (entries.length === 0) {
    const err = new Error('No uncommitted changes to commit');
    err.statusCode = 400;
    throw err;
  }
  const allowedPaths = new Set(entries.map((e) => e.path));

  const requestedPaths = Array.isArray(filePaths) && filePaths.length > 0 ? filePaths : null;
  if (requestedPaths) {
    const validated = [];
    for (const raw of requestedPaths) {
      const safeRel = validateSafeRelGitPath(raw);
      if (!safeRel || !allowedPaths.has(safeRel)) {
        const err = new Error(`Invalid or unmodified file path: ${String(raw)}`);
        err.statusCode = 400;
        throw err;
      }
      validated.push(safeRel);
    }
    await new Promise((resolve, reject) => {
      execFile('git', ['add', '--', ...validated], execOpts, (err, stdout, stderr) => {
        if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
        else resolve({ stdout: String(stdout || '') });
      });
    });
  } else {
    await new Promise((resolve, reject) => {
      execFile('git', ['add', '-A'], execOpts, (err, stdout, stderr) => {
        if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
        else resolve({ stdout: String(stdout || '') });
      });
    });
  }

  let commitOut = '';
  try {
    const res = await new Promise((resolve, reject) => {
      execFile('git', ['commit', '-m', commitMsg], execOpts, (err, stdout, stderr) => {
        if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
        else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
    commitOut = res.stdout.trim();
  } catch (err) {
    const msg = String(err.stderr || err.stdout || err.message || 'git commit failed').trim();
    const outErr = new Error(msg);
    outErr.statusCode = 400;
    throw outErr;
  }

  let commitHash = '';
  let branch = 'HEAD';
  try {
    commitHash = (await execGit(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, timeout: 3000 })).stdout.trim();
    branch = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, timeout: 3000 })).stdout.trim();
  } catch {}

  return {
    ok: true,
    commitHash,
    branch,
    summary: commitOut.split('\n')[0] || `Committed ${commitHash}`,
  };
}

export async function pushWorkspaceBranch(workspacePath, { homeDir = os.homedir() } = {}) {
  const safe = resolveSafeWorkspaceDir(workspacePath, { homeDir });
  if (safe.error) {
    const err = new Error(safe.error);
    err.statusCode = safe.status;
    throw err;
  }

  let repoRoot = '';
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], { cwd: safe.realDir, timeout: 4000 });
    repoRoot = fs.realpathSync(stdout.trim());
  } catch {
    const err = new Error('Workspace is not a Git repository');
    err.statusCode = 400;
    throw err;
  }
  if (!isConfinedPath(repoRoot, safe.realHome) || hasDeniedSegment(repoRoot)) {
    const err = new Error('Git repository outside allowed directory');
    err.statusCode = 403;
    throw err;
  }

  let branch = '';
  try {
    branch = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, timeout: 3000 })).stdout.trim();
  } catch {}
  if (!branch || branch === 'HEAD') {
    const err = new Error('Cannot push from detached HEAD');
    err.statusCode = 400;
    throw err;
  }

  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  try {
    const res = await new Promise((resolve, reject) => {
      // Strictly never pass --force or user-supplied remote/refspec.
      execFile('git', ['push'], { cwd: repoRoot, timeout: 20_000, env: gitEnv, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
        else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
    const output = (res.stdout + '\n' + res.stderr).trim().slice(0, 800);
    return { ok: true, branch, output: output || `Pushed ${branch}` };
  } catch (err) {
    const msg = String(err.stderr || err.stdout || err.message || 'git push failed').trim().slice(0, 800);
    const outErr = new Error(msg);
    outErr.statusCode = 400;
    throw outErr;
  }
}
