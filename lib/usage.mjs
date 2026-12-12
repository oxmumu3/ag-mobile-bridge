import { execFile } from 'node:child_process';
import { resolveIsolatedProxy, childProxyEnv } from './proxy.mjs';

const cachedVersionByBin = new Map();

/**
 * Read `agy --version` once per binary path (cached in memory, never throws).
 */
export async function readAgyVersion(agyBin, { execFileImpl = execFile, timeoutMs = 3000 } = {}) {
  const bin = String(agyBin || 'agy').trim() || 'agy';
  if (cachedVersionByBin.has(bin)) {
    return cachedVersionByBin.get(bin);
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
    cachedVersionByBin.set(bin, version);
  }
  return version;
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
      const frac = clampFraction(b.remaining_fraction ?? b.remainingFraction);
      const remainingPercent = frac !== null ? Math.round(frac * 100) : 100;
      const windowStr = String(b.window || '').trim();
      const rawName = sanitizeText(String(b.name || windowStr || 'Quota'));
      const resetIso = typeof b.reset_time === 'string'
        ? b.reset_time
        : (typeof b.resetTime === 'string' ? b.resetTime : '');
      const resetShort = formatResetShort(resetIso);
      const status = remainingPercent <= 10
        ? 'critical'
        : (remainingPercent <= 25 ? 'low' : 'ok');

      items.push({
        id: String(b.id || `${gIdx}-${bIdx}`),
        groupName,
        label: rawName,
        window: windowStr,
        remainingPercent,
        usedText: `${Math.max(0, 100 - remainingPercent)}% used`,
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
  const fiveHour = pickItems.find((it) => it.window === '5h');
  const weekly = pickItems.find((it) => it.window === 'weekly');

  const summaryParts = [];
  if (fiveHour) summaryParts.push(`5h ${fiveHour.remainingPercent}%`);
  if (weekly) summaryParts.push(`7d ${weekly.remainingPercent}%`);
  if (summaryParts.length === 0 && pickItems[0]) {
    summaryParts.push(`${pickItems[0].remainingPercent}%`);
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
