import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export function childProxyEnv(proxy, source = process.env) {
  const env = { ...source, AG_MOBILE_BRIDGE_CHILD: '1' };
  for (const key of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key];
  }
  if (proxy?.proxyUrl) env.HTTP_PROXY = env.HTTPS_PROXY = proxy.proxyUrl;
  return env;
}

function optionalLauncher() {
  if (process.env.AG_ISOLATED_LAUNCHER_APP) return process.env.AG_ISOLATED_LAUNCHER_APP;
  const root = path.join(os.homedir(), 'Applications');
  try {
    const candidates = fs.readdirSync(root).filter(name => /^Antigravity.+\.app$/i.test(name)
      && fs.existsSync(path.join(root, name, 'Contents/Helpers/mihomo'))
      && fs.existsSync(path.join(root, name, 'Contents/Resources/ProxyConfig.rb')));
    if (candidates.length === 1) return path.join(root, candidates[0]);
  } catch {}
  return path.join(root, 'Antigravity.app');
}

export const LAUNCHER_APP = optionalLauncher();
export const MIHOMO_BIN = path.join(LAUNCHER_APP, 'Contents/Helpers/mihomo');
export const PROXY_CONFIG_SCRIPT = path.join(LAUNCHER_APP, 'Contents/Resources/ProxyConfig.rb');

export const DEFAULT_PROBE_HOST = 'daily-cloudcode-pa.googleapis.com';
export const DEFAULT_PROBE_PORT = 443;
export const DEFAULT_PROBE_TIMEOUT_MS = 2500;
export const PROBE_CACHE_TTL_MS = 30_000;

const probeCache = new Map();

export function resetProxyProbeCache() {
  probeCache.clear();
}

async function runCachedProbe(cacheKey, fn, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache) {
    const cached = probeCache.get(cacheKey);
    if (cached && now - cached.atMs < PROBE_CACHE_TTL_MS) {
      return cached.result;
    }
  }
  if (bypassCache) return fn();
  const result = Promise.resolve().then(fn);
  probeCache.set(cacheKey, { atMs: now, result });
  try { return await result; }
  catch (error) {
    if (probeCache.get(cacheKey)?.result === result) probeCache.delete(cacheKey);
    throw error;
  }
}

export function parseScutilProxyEnabled(output) {
  const text = String(output || '');
  return /\b(?:HTTPEnable|HTTPSEnable|SOCKSEnable|ProxyAutoConfigEnable)\s*:\s*1\b/.test(text);
}

export function parseScutilHttpProxyUrl(output) {
  const text = String(output || '');
  const httpsEn = /\bHTTPSEnable\s*:\s*1\b/.test(text);
  const httpsHost = text.match(/\bHTTPSProxy\s*:\s*([^\s\r\n]+)/)?.[1]?.trim() || '';
  const httpsPort = Number(text.match(/\bHTTPSPort\s*:\s*(\d+)/)?.[1] || 0);
  if (httpsEn && (httpsHost === '127.0.0.1' || httpsHost === 'localhost') && httpsPort > 0 && httpsPort <= 65535) {
    return `http://${httpsHost}:${httpsPort}`;
  }
  const httpEn = /\bHTTPEnable\s*:\s*1\b/.test(text);
  const httpHost = text.match(/\bHTTPProxy\s*:\s*([^\s\r\n]+)/)?.[1]?.trim() || '';
  const httpPort = Number(text.match(/\bHTTPPort\s*:\s*(\d+)/)?.[1] || 0);
  if (httpEn && (httpHost === '127.0.0.1' || httpHost === 'localhost') && httpPort > 0 && httpPort <= 65535) {
    return `http://${httpHost}:${httpPort}`;
  }
  return null;
}

export function detectSystemHttpProxyUrl() {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 1500,
    });
    return parseScutilHttpProxyUrl(out);
  } catch {
    return null;
  }
}

export function detectSystemProxyEnabled() {
  if (process.platform !== 'darwin') return false;
  try {
    const out = execFileSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 1500,
    });
    return parseScutilProxyEnabled(out);
  } catch {
    return false;
  }
}

export function probeHttpProxyTls(
  proxyUrl,
  { host = DEFAULT_PROBE_HOST, port = DEFAULT_PROBE_PORT, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {},
) {
  const startedAt = Date.now();
  let parsed;
  try {
    parsed = new URL(proxyUrl);
  } catch (err) {
    return Promise.resolve({
      ok: false,
      reason: `invalid_proxy_url:${err?.message || 'parse_error'}`,
      latencyMs: Date.now() - startedAt,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let connectReq = null;
    let rawSock = null;
    let tlsSock = null;

    const cleanupSockets = () => {
      try { connectReq?.destroy(); } catch {}
      try { tlsSock?.destroy(); } catch {}
      try { rawSock?.destroy(); } catch {}
    };

    const finish = (ok, reason = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSockets();
      resolve({
        ok,
        ...(reason ? { reason } : {}),
        latencyMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      finish(false, `timeout_${timeoutMs}ms`);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      connectReq = http.request({
        host: parsed.hostname,
        port: Number(parsed.port),
        method: 'CONNECT',
        path: `${host}:${port}`,
      });
    } catch (err) {
      finish(false, `request_error:${err?.message || 'unknown'}`);
      return;
    }

    connectReq.on('error', (err) => {
      finish(false, `connect_error:${err?.code || err?.message || 'unknown'}`);
    });

    connectReq.on('connect', (res, socket) => {
      rawSock = socket;
      if (res.statusCode !== 200) {
        finish(false, `connect_status_${res.statusCode}`);
        return;
      }

      try {
        tlsSock = tls.connect({
          socket,
          servername: host,
          rejectUnauthorized: true,
        });
      } catch (err) {
        finish(false, `tls_init_error:${err?.message || 'unknown'}`);
        return;
      }

      tlsSock.once('secureConnect', () => {
        finish(true);
      });
      tlsSock.once('error', (err) => {
        finish(false, `tls_error:${err?.code || err?.message || 'unknown'}`);
      });
      tlsSock.once('end', () => {
        finish(false, 'tls_eof');
      });
      tlsSock.once('close', (hadError) => {
        finish(false, hadError ? 'tls_close_error' : 'tls_closed');
      });
    });

    connectReq.end();
  });
}

export function probeDirectUpstreamTls({
  host = DEFAULT_PROBE_HOST,
  port = DEFAULT_PROBE_PORT,
  timeoutMs = 2000,
} = {}) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;

    const finish = (ok, reason = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock?.destroy(); } catch {}
      resolve({
        ok,
        ...(reason ? { reason } : {}),
        latencyMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      finish(false, `timeout_${timeoutMs}ms`);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      sock = tls.connect({
        host,
        port,
        servername: host,
        rejectUnauthorized: true,
      });
    } catch (err) {
      finish(false, `tls_init_error:${err?.message || 'unknown'}`);
      return;
    }

    sock.once('secureConnect', () => {
      finish(true);
    });
    sock.once('error', (err) => {
      finish(false, `tls_error:${err?.code || err?.message || 'unknown'}`);
    });
    sock.once('end', () => {
      finish(false, 'tls_eof');
    });
    sock.once('close', (hadError) => {
      finish(false, hadError ? 'tls_close_error' : 'tls_closed');
    });
  });
}

function readLogTail(dirPath, maxBytes = 4096) {
  try {
    const logPath = path.join(dirPath, 'proxy.log');
    if (!fs.existsSync(logPath)) return '';
    const st = fs.statSync(logPath);
    if (!st.isFile() || st.size === 0) return '';
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(logPath, 'r');
    try {
      const len = st.size - start;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function isStaleRetiredProxyLog(logTail, excludedNodes) {
  if (!logTail) return false;
  const lines = logTail.split('\n').filter((line) => line.includes(' using '));
  if (lines.length === 0) return false;
  const recent = lines.slice(-6);
  const lastLine = recent[recent.length - 1] || '';
  return excludedNodes.some(name => name && lastLine.includes(name));
}

/**
 * Parse `/bin/ps -axo pid=,ppid=,command=` output and return active launcher mihomo PIDs sorted newest-first.
 * Handles macOS `ps` escaping non-ASCII app paths (`M-fM^W...`) by matching `-d` state dir markers instead.
 */
export function parseRunningLauncherMihomoPids(psOutput, { readDirLogTail = readLogTail, excludedNodes = (process.env.AG_MOBILE_EXCLUDE_NODES || '').split(',').map(x => x.trim()) } = {}) {
  const candidates = [];
  for (const rawLine of String(psOutput || '').split('\n')) {
    const m = rawLine.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const cmd = m[3];
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || ppid <= 1) continue;
    if (!cmd.includes('/Contents/Helpers/mihomo')) continue;
    if (!/antigravity-(?:[a-z0-9]+-)*launcher-/i.test(cmd) || cmd.includes('ag-mobile-mihomo-')) continue;

    const dirMatch = cmd.match(/\s-d\s+(.+?)(?:\s+-f\s|\s*$)/);
    const stateDir = dirMatch ? dirMatch[1].trim() : '';
    if (stateDir) {
      const logTail = readDirLogTail(stateDir);
      if (isStaleRetiredProxyLog(logTail, excludedNodes)) continue;
    }
    candidates.push(pid);
  }
  candidates.sort((a, b) => b - a);
  return candidates.map(String);
}

async function findRunningMihomoPids() {
  if (process.platform !== 'darwin') return [];
  try {
    const { stdout: out } = await execute('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 2500 });
    return parseRunningLauncherMihomoPids(out);
  } catch {
    return [];
  }
}

async function getListeningLoopbackPort(pid) {
  try {
    const { stdout: out } = await execute(
      '/usr/sbin/lsof',
      ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN'],
      { encoding: 'utf8', timeout: 2500 },
    );
    const m = out.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate loopback port'));
      });
    });
  });
}

function isLocalHttpProxyUrl(val) {
  return typeof val === 'string' && /^https?:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(val.trim());
}

async function spawnEphemeralMihomo() {
  if (!fs.existsSync(MIHOMO_BIN) || !fs.existsSync(PROXY_CONFIG_SCRIPT)) {
    return null;
  }

  let port;
  let configYaml;
  try {
    port = await allocateLoopbackPort();
    configYaml = (await execute('/usr/bin/ruby', [PROXY_CONFIG_SCRIPT, String(port)], {
      encoding: 'utf8',
      timeout: 5000,
    })).stdout;
  } catch {
    return null;
  }
  if (!configYaml.trim()) {
    return null;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mobile-mihomo-'));
  fs.chmodSync(tmpDir, 0o700);
  const logPath = path.join(tmpDir, 'proxy.log');
  const logFd = fs.openSync(logPath, 'a', 0o600);

  const child = spawn(MIHOMO_BIN, ['-d', tmpDir, '-f', '/dev/stdin'], {
    stdio: ['pipe', logFd, logFd],
    detached: false,
  });
  fs.closeSync(logFd);
  child.stdin.write(configYaml);
  child.stdin.end();

  const cleanup = async () => {
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 250));
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    } catch {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  };

  const marker = `listening at: 127.0.0.1:${port}`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await cleanup();
      return null;
    }
    try {
      if (fs.readFileSync(logPath, 'utf8').includes(marker)) {
        return {
          proxyUrl: `http://127.0.0.1:${port}`,
          pid: child.pid ?? null,
          cleanup,
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  await cleanup();
  return null;
}

/**
 * Resolve the isolated loopback proxy for `agy acp` without altering system proxy settings.
 * Probes candidate proxies with a real HTTP CONNECT + TLS handshake before adopting them, and cleanly
 * falls back to direct mode when overseas direct works or when proxy nodes are dead.
 */
export async function resolveIsolatedProxy({
  allowEphemeral = true,
  env = process.env,
  findPids = findRunningMihomoPids,
  getPort = getListeningLoopbackPort,
  probeProxy = probeHttpProxyTls,
  probeDirect = probeDirectUpstreamTls,
  spawnEphemeral = spawnEphemeralMihomo,
  hasEphemeralAssets = () => fs.existsSync(MIHOMO_BIN) && fs.existsSync(PROXY_CONFIG_SCRIPT),
  isSystemProxyEnabled = detectSystemProxyEnabled,
  getSystemProxyUrl = undefined,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  skipProbe = false,
  bypassCache = false,
} = {}) {
  const resolvedGetSystemProxyUrl = getSystemProxyUrl !== undefined
    ? getSystemProxyUrl
    : (isSystemProxyEnabled === detectSystemProxyEnabled ? detectSystemHttpProxyUrl : () => null);
  const noopCleanup = async () => {};
  const modeOverride = String(env?.AG_MOBILE_PROXY_MODE || '').trim().toLowerCase();
  if (modeOverride === 'direct' || modeOverride === 'off' || modeOverride === 'none') {
    return {
      proxyUrl: null,
      mode: 'direct-override',
      pid: null,
      rejectedProxy: null,
      cleanup: noopCleanup,
    };
  }
  const forceProxy = modeOverride === 'proxy' || modeOverride === 'force';

  let rejectedProxy = null;

  for (const pid of await findPids()) {
    const port = await getPort(pid);
    if (!port) continue;
    const proxyUrl = `http://127.0.0.1:${port}`;
    const probeRes = skipProbe
      ? { ok: true }
      : await runCachedProbe(
          `proxy:${proxyUrl}`,
          () => probeProxy(proxyUrl, { timeoutMs: probeTimeoutMs }),
          { bypassCache },
        );
    if (probeRes?.ok) {
      return {
        proxyUrl,
        mode: 'attached-launcher',
        pid: Number(pid),
        rejectedProxy: null,
        cleanup: noopCleanup,
      };
    }
    if (!rejectedProxy) {
      rejectedProxy = {
        mode: 'attached-launcher',
        proxyUrl,
        reason: probeRes?.reason || 'probe_failed',
      };
    }
  }

  const envCandidate = env?.AG_MOBILE_UPSTREAM_PROXY
    || env?.HTTPS_PROXY
    || env?.https_proxy
    || env?.HTTP_PROXY
    || env?.http_proxy;

  if (isLocalHttpProxyUrl(envCandidate)) {
    const proxyUrl = envCandidate.trim().replace(/\/+$/, '');
    const probeRes = skipProbe
      ? { ok: true }
      : await runCachedProbe(
          `proxy:${proxyUrl}`,
          () => probeProxy(proxyUrl, { timeoutMs: probeTimeoutMs }),
          { bypassCache },
        );
    if (probeRes?.ok) {
      return {
        proxyUrl,
        mode: 'env-local-proxy',
        pid: null,
        rejectedProxy,
        cleanup: noopCleanup,
      };
    }
    if (!rejectedProxy) {
      rejectedProxy = {
        mode: 'env-local-proxy',
        proxyUrl,
        reason: probeRes?.reason || 'probe_failed',
      };
    }
  }

  const sysProxyCandidate = typeof resolvedGetSystemProxyUrl === 'function' ? resolvedGetSystemProxyUrl() : null;
  if (isLocalHttpProxyUrl(sysProxyCandidate)) {
    const proxyUrl = sysProxyCandidate.trim().replace(/\/+$/, '');
    const probeRes = skipProbe
      ? { ok: true }
      : await runCachedProbe(
          `proxy:${proxyUrl}`,
          () => probeProxy(proxyUrl, { timeoutMs: probeTimeoutMs }),
          { bypassCache },
        );
    if (probeRes?.ok) {
      return {
        proxyUrl,
        mode: 'system-http-proxy',
        pid: null,
        rejectedProxy,
        cleanup: noopCleanup,
      };
    }
    if (!rejectedProxy) {
      rejectedProxy = {
        mode: 'system-http-proxy',
        proxyUrl,
        reason: probeRes?.reason || 'probe_failed',
      };
    }
  }

  if (!allowEphemeral || !hasEphemeralAssets()) {
    return {
      proxyUrl: null,
      mode: rejectedProxy ? 'direct-fallback' : 'direct',
      pid: null,
      rejectedProxy,
      cleanup: noopCleanup,
    };
  }

  const systemProxyEnabled = Boolean(isSystemProxyEnabled());
  if (!forceProxy && !systemProxyEnabled) {
    const directRes = skipProbe
      ? { ok: true }
      : await runCachedProbe(
          'direct',
          () => probeDirect({ timeoutMs: Math.min(probeTimeoutMs, 2000) }),
          { bypassCache },
        );
    if (directRes?.ok) {
      return {
        proxyUrl: null,
        mode: rejectedProxy ? 'direct-fallback' : 'direct',
        pid: null,
        rejectedProxy,
        cleanup: noopCleanup,
      };
    }
  }

  const ephemeral = await spawnEphemeral();
  if (!ephemeral || !ephemeral.proxyUrl) {
    return {
      proxyUrl: null,
      mode: rejectedProxy ? 'direct-fallback' : 'direct',
      pid: null,
      rejectedProxy,
      cleanup: noopCleanup,
    };
  }

  const ephProbe = skipProbe
    ? { ok: true }
    : await probeProxy(ephemeral.proxyUrl, { timeoutMs: probeTimeoutMs });
  if (ephProbe?.ok) {
    return {
      proxyUrl: ephemeral.proxyUrl,
      mode: 'ephemeral-mihomo',
      pid: ephemeral.pid ?? null,
      rejectedProxy,
      cleanup: ephemeral.cleanup || noopCleanup,
    };
  }

  await (ephemeral.cleanup || noopCleanup)();
  return {
    proxyUrl: null,
    mode: 'direct-fallback',
    pid: null,
    rejectedProxy: {
      mode: 'ephemeral-mihomo',
      proxyUrl: ephemeral.proxyUrl,
      reason: ephProbe?.reason || 'probe_failed',
    },
    cleanup: noopCleanup,
  };
}
