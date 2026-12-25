import { execFile } from 'node:child_process';
import { resolveIsolatedProxy, childProxyEnv } from './proxy.mjs';

const cachedVersionByBin = new Map();
const VERSION_CACHE_TTL_MS = 60_000;

/**
 * Read `agy --version` per binary path (cached in memory with 60s TTL, never throws).
 */
export async function readAgyVersion(
  agyBin,
  { execFileImpl = execFile, timeoutMs = 3000, cacheTtlMs = VERSION_CACHE_TTL_MS, force = false } = {},
) {
  const bin = String(agyBin || 'agy').trim() || 'agy';
  const now = Date.now();
  const cached = cachedVersionByBin.get(bin);
  if (!force && cached && now < cached.expiresAtMs) {
    return cached.version;
  }
  const version = await new Promise((resolve) => {
    try {
      execFileImpl(bin, ['--version'], { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout) => {
        if (err) {
          resolve('');
          return;
        }
        const raw = String(stdout || '').trim().split(/\r?\n/)[0] || '';
        const match = raw.match(/(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?)/);
        resolve(match ? match[1] : raw.slice(0, 40));
      });
    } catch {
      resolve('');
    }
  });
  if (version) {
    cachedVersionByBin.set(bin, { version, expiresAtMs: Date.now() + cacheTtlMs });
    return version;
  }
  return cached?.version || '';
}

function clampFraction(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  if (n < 0) return 0;
  if (n > 1 && n <= 100) return n / 100;
  if (n > 1) return 1;
  return n;
}

function formatResetShort(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts <= 86_400_000) return '';
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return 'now';
  const totalMin = Math.ceil(diffMs / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function sanitizeText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '').trim();
}

/**
 * Normalize `agy usage --json` stdout into a stable, PII-free payload for mobile clients.
 */
export function parseAgyUsageOutput(rawStdout, { agyVersion = '' } = {}) {
  const fetchedAtMs = Date.now();
  const trimmed = String(rawStdout || '').trim();
  if (!trimmed) {
    return {
      ok: true,
      supported: false,
      agyVersion,
      fetchedAtMs,
      summaryText: '',
      items: [],
      reason: 'empty_output',
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: true,
      supported: false,
      agyVersion,
      fetchedAtMs,
      summaryText: '',
      items: [],
      reason: 'invalid_json',
    };
  }

  const groups = Array.isArray(parsed?.command?.data?.groups)
    ? parsed.command.data.groups
    : (Array.isArray(parsed?.groups) ? parsed.groups : []);

  if (groups.length === 0) {
    return {
      ok: true,
      supported: false,
      agyVersion,
      fetchedAtMs,
      summaryText: '',
      items: [],
      reason: parsed?.error ? String(parsed.error) : 'no_usage_groups',
    };
  }

  const items = [];
  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const group = groups[gIdx];
    if (!group || typeof group !== 'object') continue;
    const groupName = sanitizeText(String(group.name || `Group ${gIdx + 1}`));
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (let bIdx = 0; bIdx < buckets.length; bIdx += 1) {
      const b = buckets[bIdx];
      if (!b || typeof b !== 'object') continue;
      const rawFrac = b.remaining_fraction ?? b.remainingFraction;
      const rawAmount = b.remaining_amount ?? b.remainingAmount;
      const frac = rawFrac !== undefined && rawFrac !== null && rawFrac !== ''
        ? clampFraction(rawFrac)
        : null;
      const parsedAmount = rawAmount !== undefined && rawAmount !== null && rawAmount !== '' && Number.isFinite(Number(rawAmount))
        ? Math.max(0, Math.round(Number(rawAmount)))
        : null;
      const unavailable = frac === null && parsedAmount === null;
      const remainingPercent = frac !== null ? Math.round(frac * 100) : -1;
      const windowStr = String(b.window || '').trim();
      const rawName = sanitizeText(String(b.name || windowStr || 'Quota'));
      const resetIso = typeof b.reset_time === 'string'
        ? b.reset_time
        : (typeof b.resetTime === 'string' ? b.resetTime : '');
      const resetShort = formatResetShort(resetIso);
      let status = 'ok';
      let usedText = '';
      if (unavailable) {
        status = 'unknown';
        usedText = 'Quota info unavailable';
      } else if (frac !== null) {
        status = remainingPercent <= 10 ? 'critical' : (remainingPercent <= 25 ? 'low' : 'ok');
        usedText = `${Math.max(0, 100 - remainingPercent)}% used`;
      } else {
        status = parsedAmount <= 0 ? 'critical' : 'ok';
        usedText = `${parsedAmount} remaining`;
      }

      items.push({
        id: String(b.id || `${gIdx}-${bIdx}`),
        groupName,
        label: rawName,
        window: windowStr,
        remainingPercent,
        ...(parsedAmount !== null ? { remainingAmount: parsedAmount } : {}),
        ...(unavailable ? { unavailable: true } : {}),
        usedText,
        resetAtText: resetShort,
        resetAtIso: resetShort ? resetIso : '',
        description: sanitizeText(String(b.description || '')),
        status,
      });
    }
  }

  const primaryGroupName = sanitizeText(String(groups[0]?.name || ''));
  const primaryItems = items.filter((it) => it.groupName === primaryGroupName);
  const pickItems = primaryItems.length > 0 ? primaryItems : items;
  const fiveHour = pickItems.find((it) => it.window === '5h' && it.remainingPercent >= 0);
  const weekly = pickItems.find((it) => it.window === 'weekly' && it.remainingPercent >= 0);

  const summaryParts = [];
  if (fiveHour) summaryParts.push(`5h ${fiveHour.remainingPercent}%`);
  if (weekly) summaryParts.push(`7d ${weekly.remainingPercent}%`);
  if (summaryParts.length === 0) {
    const firstMetered = pickItems.find((it) => it.remainingPercent >= 0);
    const firstCounted = pickItems.find((it) => typeof it.remainingAmount === 'number');
    if (firstMetered) {
      summaryParts.push(`${firstMetered.remainingPercent}%`);
    } else if (firstCounted) {
      summaryParts.push(`${firstCounted.remainingAmount} left`);
    }
  }

  return {
    ok: true,
    supported: items.length > 0,
    agyVersion,
    fetchedAtMs,
    summaryText: summaryParts.join(' · '),
    items,
    reason: items.length > 0 ? '' : 'no_buckets',
  };
}

/**
 * Cached, single-flight collector for `agy usage --json` using the isolated proxy.
 */
export function createUsageCollector({
  agyBin = 'agy',
  resolveProxy = () => resolveIsolatedProxy({ allowEphemeral: false }),
  cacheTtlMs = 60_000,
  timeoutMs = 10_000,
  execFileImpl = execFile,
} = {}) {
  let cachedPayload = null;
  let cacheExpiresAtMs = 0;
  let inFlightPromise = null;

  const fetchFresh = async () => {
    const agyVersion = await readAgyVersion(agyBin, { execFileImpl });
    let proxy = { proxyUrl: null, cleanup: async () => {} };
    try {
      proxy = await resolveProxy();
    } catch {
      proxy = { proxyUrl: null, cleanup: async () => {} };
    }

    const env = childProxyEnv(proxy);

    try {
      const stdout = await new Promise((resolve, reject) => {
        execFileImpl(
          agyBin,
          ['usage', '--json'],
          { env, timeout: timeoutMs, encoding: 'utf8' },
          (err, out, stderr) => {
            if (err) {
              const msg = String(stderr || err.message || 'usage_failed').trim();
              reject(new Error(msg));
              return;
            }
            resolve(String(out || ''));
          },
        );
      });
      const payload = parseAgyUsageOutput(stdout, { agyVersion });
      cachedPayload = payload;
      cacheExpiresAtMs = Date.now() + cacheTtlMs;
      return payload;
    } catch (err) {
      const msg = String(err?.message || 'usage_unavailable');
      const unsupported = /unknown command|unknown flag|not found/i.test(msg);
      const fallback = {
        ok: true,
        supported: false,
        agyVersion,
        fetchedAtMs: Date.now(),
        summaryText: '',
        items: [],
        reason: unsupported ? 'unsupported_cli' : msg.slice(0, 160),
      };
      if (!cachedPayload) {
        cachedPayload = fallback;
        cacheExpiresAtMs = Date.now() + Math.min(cacheTtlMs, 15_000);
      }
      return cachedPayload || fallback;
    } finally {
      try {
        await proxy?.cleanup?.();
      } catch {}
    }
  };

  const getUsage = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && cachedPayload && now < cacheExpiresAtMs) {
      return cachedPayload;
    }
    if (!inFlightPromise) {
      inFlightPromise = fetchFresh().finally(() => {
        inFlightPromise = null;
      });
    }
    return inFlightPromise;
  };

  return {
    getUsage,
    getAgyVersion: () => readAgyVersion(agyBin, { execFileImpl }),
  };
}

const authStatusCacheByBin = new Map();

/**
 * Probe `agy login --status` (introduced in CLI 1.5.28; exit 0 = signed in, exit 1 = signed out).
 * Gracefully degrades to `{ supported: false, authenticated: true }` on older CLI binaries.
 */
export async function checkAgyAuthStatus(
  agyBin,
  { execFileImpl = execFile, timeoutMs = 3000, cacheTtlMs = 60_000, force = false } = {},
) {
  const bin = String(agyBin || 'agy').trim() || 'agy';
  const now = Date.now();
  const cached = authStatusCacheByBin.get(bin);
  if (!force && cached && now < cached.expiresAtMs) {
    return cached.value;
  }
  const value = await new Promise((resolve) => {
    try {
      execFileImpl(bin, ['login', '--status'], { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout, stderr) => {
        const combined = `${stdout || ''}\n${stderr || ''}`.trim();
        if (!err) {
          resolve({ supported: true, authenticated: true, detail: sanitizeText(combined).slice(0, 120) });
          return;
        }
        if (/unknown command|unknown flag|not found|ENOENT/i.test(`${err.message || ''} ${combined}`)) {
          resolve({ supported: false, authenticated: true, detail: '' });
          return;
        }
        const exitCode = typeof err.code === 'number' ? err.code : (typeof err.status === 'number' ? err.status : null);
        if (exitCode === 1 || /not signed in|signed out|unauthenticated|login required/i.test(combined)) {
          resolve({ supported: true, authenticated: false, detail: sanitizeText(combined).slice(0, 120) });
          return;
        }
        resolve({ supported: false, authenticated: true, detail: '' });
      });
    } catch {
      resolve({ supported: false, authenticated: true, detail: '' });
    }
  });
  authStatusCacheByBin.set(bin, { value, expiresAtMs: Date.now() + cacheTtlMs });
  return value;
}

const EFFORT_ID_SUFFIX_RE = /-(?:none|low|medium|high|xhigh|extra|max)$/i;
const EFFORT_NAME_SUFFIX_RE = /\s*\((?:None|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;

/**
 * Parse `agy models` text output into unique base model entries aligned with ACP `configOptions[model]`.
 */
export function parseAgyModelsOutput(rawStdout) {
  const text = String(rawStdout || '').replace(/\r/g, '\n');
  const seen = new Map();
  for (const rawLine of text.split('\n')) {
    // Strip ANSI escape codes & spinner lines
    const line = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    if (!line || /^fetching/i.test(line)) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._-]{2,})\s{2,}(.+)$/i);
    if (!match) continue;
    const rawId = match[1].trim();
    const rawName = match[2].trim();
    const hasEffortSuffix = EFFORT_ID_SUFFIX_RE.test(rawId) && EFFORT_NAME_SUFFIX_RE.test(rawName);
    const id = hasEffortSuffix ? rawId.replace(EFFORT_ID_SUFFIX_RE, '') : rawId;
    const name = hasEffortSuffix ? rawName.replace(EFFORT_NAME_SUFFIX_RE, '').trim() : rawName;
    if (!seen.has(id)) {
      seen.set(id, { id, name });
    }
  }
  return Array.from(seen.values());
}

const modelsCacheByBin = new Map();

export async function readAgyModels(
  agyBin,
  {
    resolveProxy = () => resolveIsolatedProxy({ allowEphemeral: false }),
    execFileImpl = execFile,
    timeoutMs = 8000,
    cacheTtlMs = 5 * 60_000,
    force = false,
  } = {},
) {
  const bin = String(agyBin || 'agy').trim() || 'agy';
  const now = Date.now();
  const cached = modelsCacheByBin.get(bin);
  if (!force && cached && now < cached.expiresAtMs) {
    return cached.value;
  }
  let proxy = { proxyUrl: null, cleanup: async () => {} };
  try {
    proxy = await resolveProxy();
  } catch {}
  const env = childProxyEnv(proxy);
  try {
    const stdout = await new Promise((resolve, reject) => {
      execFileImpl(bin, ['models'], { env, timeout: timeoutMs, encoding: 'utf8' }, (err, out) => {
        if (err) reject(err);
        else resolve(String(out || ''));
      });
    });
    const parsed = parseAgyModelsOutput(stdout);
    if (parsed.length > 0) {
      modelsCacheByBin.set(bin, { value: parsed, expiresAtMs: Date.now() + cacheTtlMs });
      return parsed;
    }
    return cached?.value || [];
  } catch {
    return cached?.value || [];
  } finally {
    try { await proxy?.cleanup?.(); } catch {}
  }
}
