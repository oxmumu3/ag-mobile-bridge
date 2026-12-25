import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function validateAlertWebhookUrl(rawUrl, { allowLocalForTest = false } = {}) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return { ok: true, url: '' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL is malformed.' };
  }
  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  if (protocol === 'http:') {
    if (!(allowLocalForTest && host === '127.0.0.1')) {
      return { ok: false, error: 'Webhook URL must use HTTPS.' };
    }
  } else if (protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use HTTPS.' };
  }

  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.startsWith('169.254.') ||
    host === '0.0.0.0'
  ) {
    return { ok: false, error: 'Webhook host is not allowed.' };
  }

  return { ok: true, url: parsed.toString() };
}

export function detectWeChatNotifierBin(homeDir = os.homedir()) {
  const candidate = process.env.AG_MOBILE_WECHAT_BIN || path.join(homeDir, '.local', 'bin', 'dsh-wechat');
  try {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  } catch {}
  return null;
}

export function detectDotSendBin(homeDir = os.homedir()) {
  const candidate = process.env.AG_MOBILE_DOT_SEND_BIN || path.join(homeDir, '.local', 'bin', 'dot-send');
  try {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  } catch {}
  return null;
}

export function createAlertEscalationManager({
  getSettings,
  getActiveClientCount,
  getSessionTitle,
  homeDir = os.homedir(),
  allowLocalWebhookForTest = false,
  onLog,
} = {}) {
  const pendingTimers = new Map();
  const sentKeys = new Set();

  const rememberSentKey = (key) => {
    sentKeys.add(key);
    if (sentKeys.size > 500) {
      const oldest = sentKeys.values().next().value;
      if (oldest !== undefined) sentKeys.delete(oldest);
    }
  };

  const dispatchAlert = async ({ title, body, sessionId = null, event = 'alert' }) => {
    const settings = getSettings?.() || {};
    const deliveredChannels = [];
    const errors = [];

    if (settings.alertUseDotSend !== false) {
      const dotSendBin = detectDotSendBin(homeDir);
      if (dotSendBin) {
        try {
          await new Promise((resolve, reject) => {
            execFile(dotSendBin, ['send', String(title || 'AG Mobile Bridge'), String(body || '')], { timeout: 10_000 }, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
          deliveredChannels.push('dot_send');
        } catch (err) {
          errors.push(`dot_send: ${err?.message || 'failed'}`);
        }
      }
    }

    if (settings.alertUseWeChat !== false) {
      const wechatBin = detectWeChatNotifierBin(homeDir);
      if (wechatBin) {
        try {
          await new Promise((resolve, reject) => {
            execFile(wechatBin, ['send', String(title || 'AG Mobile Bridge'), String(body || '')], { timeout: 10_000 }, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
          deliveredChannels.push('wechat');
        } catch (err) {
          errors.push(`wechat: ${err?.message || 'failed'}`);
        }
      }
    }

    const webhookRaw = typeof settings.alertWebhookUrl === 'string' ? settings.alertWebhookUrl.trim() : '';
    if (webhookRaw) {
      const validated = validateAlertWebhookUrl(webhookRaw, { allowLocalForTest: allowLocalWebhookForTest });
      if (!validated.ok) {
        errors.push(`webhook: ${validated.error}`);
      } else if (validated.url) {
        try {
          const resp = await fetch(validated.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'ag-mobile-bridge',
              event,
              sessionId,
              title: String(title || 'AG Mobile Bridge'),
              body: String(body || ''),
              ts: Date.now(),
            }),
            signal: AbortSignal.timeout(8000),
          });
          if (!resp.ok) {
            errors.push(`webhook: HTTP ${resp.status}`);
          } else {
            deliveredChannels.push('webhook');
          }
        } catch (err) {
          errors.push(`webhook: ${err?.message || 'request failed'}`);
        }
      }
    }

    onLog?.('alert_dispatched', {
      sessionId,
      detail: `event=${event} channels=${deliveredChannels.join(',') || 'none'} errors=${errors.join('; ')}`,
    });

    return {
      ok: deliveredChannels.length > 0 && errors.length === 0,
      deliveredChannels,
      errors,
    };
  };

  const formatAlertCopy = ({ sessionId, kind, detail }) => {
    const rawTitle = (sessionId && getSessionTitle?.(sessionId)) || (sessionId ? `#${sessionId.slice(0, 8)}` : 'Mac 会话');
    const cleanDetail = String(detail || '').trim().slice(0, 180);
    switch (kind) {
      case 'permission':
        return {
          title: `AG Mobile 待授权 · ${rawTitle}`,
          body: cleanDetail ? `需要你手机/电脑确认操作：${cleanDetail}` : '有一项操作等待确认，请打开 AG Mobile 处理。',
        };
      case 'elicitation':
        return {
          title: `AG Mobile 待回答 · ${rawTitle}`,
          body: cleanDetail ? `Agent 正在等你确认问题：${cleanDetail}` : '有一个问题等待你选择，请打开 AG Mobile 回复。',
        };
      case 'loop_warning':
        return {
          title: `AG Mobile 高频提醒 · ${rawTitle}`,
          body: cleanDetail || '检测到本轮工具调用次数较高或连续重复执行，请查看是否需要停止。',
        };
      case 'turn_error':
        return {
          title: `AG Mobile 任务异常 · ${rawTitle}`,
          body: cleanDetail || '当前会话执行异常中断，请打开 AG Mobile 查看详情。',
        };
      default:
        return {
          title: `AG Mobile 已完成 · ${rawTitle}`,
          body: cleanDetail || '后台任务已执行完成，可打开 AG Mobile 查看结果。',
        };
    }
  };

  const cancelForSession = (sessionId, kinds = null) => {
    if (!sessionId) return;
    const prefix = `${sessionId}:`;
    for (const [timerKey, timer] of pendingTimers.entries()) {
      if (!timerKey.startsWith(prefix)) continue;
      const kind = timerKey.slice(prefix.length);
      if (Array.isArray(kinds) && !kinds.includes(kind)) continue;
      clearTimeout(timer);
      pendingTimers.delete(timerKey);
    }
  };

  const schedule = ({
    sessionId,
    kind,
    eventId = '',
    detail = '',
    immediateIfDetached = false,
  } = {}) => {
    if (!sessionId || !kind) return;
    const settings = getSettings?.() || {};
    if (!settings.alertEscalationEnabled) return;

    const dedupeKey = `${sessionId}:${kind}:${eventId || ''}`;
    if (eventId && sentKeys.has(dedupeKey)) return;

    const clientCount = Number(getActiveClientCount?.() || 0);
    if (kind === 'turn_done' && clientCount > 0) {
      return;
    }

    const baseDelayMs = Math.max(1, Math.min(300, Number(settings.alertEscalationDelaySec) || 25)) * 1000;
    const delayMs = (immediateIfDetached && clientCount === 0 && (kind === 'turn_done' || kind === 'turn_error'))
      ? Math.min(baseDelayMs, 5000)
      : baseDelayMs;

    const timerKey = `${sessionId}:${kind}`;
    const prev = pendingTimers.get(timerKey);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      pendingTimers.delete(timerKey);
      const latest = getSettings?.() || {};
      if (!latest.alertEscalationEnabled) return;
      if ((kind === 'turn_done' || kind === 'turn_error') && Number(getActiveClientCount?.() || 0) > 0 && kind === 'turn_done') {
        return;
      }
      if (eventId) rememberSentKey(dedupeKey);
      const copy = formatAlertCopy({ sessionId, kind, detail });
      dispatchAlert({
        title: copy.title,
        body: copy.body,
        sessionId,
        event: kind,
      }).catch(() => {});
    }, delayMs);
    timer.unref?.();
    pendingTimers.set(timerKey, timer);
  };

  const sendTestAlert = async () => {
    return dispatchAlert({
      title: 'AG Mobile Bridge 测试提醒',
      body: '锁屏补推通道已连通：当任务卡在审批或后台完成后会按设定延迟提醒你。',
      sessionId: null,
      event: 'test_alert',
    });
  };

  const stop = () => {
    for (const timer of pendingTimers.values()) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
  };

  return {
    schedule,
    cancelForSession,
    dispatchAlert,
    sendTestAlert,
    stop,
  };
}
