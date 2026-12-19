#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyBinary, resolveDesktopDefaultModel } from '../lib/acp-hub.mjs';
import {
  buildPairUri,
  DEFAULT_PORT,
  detectPrimaryLanIPv4,
  detectTailscaleFunnelUrl,
  detectTailscaleIPv4,
  encodeCloudflareTunnelTokenFromCredFile,
  ensurePrivateDir,
  LAUNCH_AGENT_LABEL,
  loadOrCreateConfig,
  resolveStateDir,
  rotatePin,
  updateBridgeSettings,
  writeJsonAtomic,
} from '../lib/config.mjs';
import { resolveDesktopLauncherApp } from '../lib/desktop-sync.mjs';
import { discoverDesktopInstances } from '../lib/desktop-rpc-engine.mjs';
import { showMacPinNotification } from '../lib/notify.mjs';
import { resolveIsolatedProxy } from '../lib/proxy.mjs';
import { generateQrMatrix, renderQrHalfBlocks } from '../lib/qr-terminal.mjs';
import { deriveRendezvousTopic } from '../lib/rendezvous.mjs';
import { startBridgeServer } from '../lib/server.mjs';
import { checkAgyAuthStatus, readAgyVersion } from '../lib/usage.mjs';
import { readConversationDbMetadata } from '../lib/workspaces.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_ENTRY = path.resolve(__filename);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { cmd: positional[0] || 'status', args: positional.slice(1), flags };
}

function getSystemdUnitPath() {
  return path.join(os.homedir(), '.config', 'systemd', 'user', 'ag-mobile-bridge.service');
}

export function buildSystemdUserUnit({ nodeBin, entryScript, port, stateDir }) {
  const logsDir = path.join(stateDir, 'logs');
  ensurePrivateDir(logsDir);
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const pathEnv = `${localBin}:/usr/local/bin:/usr/bin:/bin`;
  return `[Unit]
Description=Antigravity Mobile Bridge (Linux Remote Host)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${entryScript} serve --port ${port}
Restart=always
RestartSec=3
Environment=PATH=${pathEnv}
Environment=AG_MOBILE_STATE_DIR=${stateDir}
StandardOutput=append:${path.join(logsDir, 'stdout.log')}
StandardError=append:${path.join(logsDir, 'stderr.log')}

[Install]
WantedBy=default.target
`;
}

function getPlistPath() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

function getGuiDomain() {
  return `gui/${process.getuid()}`;
}

function buildLaunchAgentPlist({ nodeBin, entryScript, port, stateDir }) {
  const logsDir = path.join(stateDir, 'logs');
  ensurePrivateDir(logsDir);
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const pathEnv = `${localBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${entryScript}</string>
    <string>serve</string>
    <string>--port</string>
    <string>${port}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${pathEnv}</string>
    <key>AG_MOBILE_STATE_DIR</key>
    <string>${stateDir}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${path.join(logsDir, 'stdout.log')}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logsDir, 'stderr.log')}</string>
</dict>
</plist>
`;
}

async function probeLocalHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function cmdServe(flags) {
  process.on('uncaughtException', (err) => {
    console.error('[ag-mobile-bridge] uncaughtException:', err?.stack || err?.message || err);
  });
  process.on('unhandledRejection', (err) => {
    console.error('[ag-mobile-bridge] unhandledRejection:', err?.stack || err?.message || err);
  });

  const port = flags.port ? Number(flags.port) : undefined;
  const host = typeof flags.host === 'string' ? flags.host : '0.0.0.0';

  let caffeinateChild = null;
  if (process.platform === 'darwin' && !flags['allow-sleep'] && fs.existsSync('/usr/bin/caffeinate')) {
    try {
      caffeinateChild = spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], {
        stdio: 'ignore',
      });
      caffeinateChild.unref?.();
    } catch {}
  }

  const instance = await startBridgeServer({
    port,
    host,
    enableQuickTunnel: !flags['no-tunnel'],
    enableRendezvous: !flags['no-rendezvous'],
  });
  const urls = instance.hostUrls();
  console.log(`[ag-mobile-bridge] listening on ${host}:${instance.port}`);
  console.log(`[ag-mobile-bridge] LAN URL: ${urls.lanUrl}`);
  if (urls.funnelUrl) console.log(`[ag-mobile-bridge] Remote HTTPS URL: ${urls.funnelUrl}`);

  const shutdown = async () => {
    if (caffeinateChild && caffeinateChild.exitCode === null) {
      try {
        caffeinateChild.kill('SIGTERM');
      } catch {}
    }
    await instance.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdPair(flags) {
  if (flags.rotate) {
    rotatePin();
  }
  const { config, stateDir } = loadOrCreateConfig();
  const health = await probeLocalHealth(config.port);
  const lanIp = detectPrimaryLanIPv4();
  const lanUrl = health?.lanUrl || `http://${lanIp}:${config.port}`;
  const tsIp = detectTailscaleIPv4();
  const tailscaleUrl = health?.tailscaleUrl || (tsIp ? `http://${tsIp}:${config.port}` : null);
  const funnelUrl = health?.funnelUrl || detectTailscaleFunnelUrl(config.funnelUrlOverride, stateDir);
  const pairUri = buildPairUri({
    instanceId: config.instanceId,
    hostName: config.hostName,
    lanUrl,
    tailscaleUrl,
    funnelUrl,
    token: config.bearerToken,
  });

  if (flags.notify) {
    showMacPinNotification(config.pin6, config.hostName);
  }

  if (flags.json) {
    console.log(JSON.stringify({
      ok: true,
      daemonRunning: Boolean(health),
      hostName: config.hostName,
      port: config.port,
      pin6: config.pin6,
      lanUrl,
      funnelUrl,
      token: config.bearerToken,
      pairUri,
      stateDir,
    }, null, 2));
    return;
  }

  console.log('');
  console.log(`Antigravity Mac Unified Bridge · 配对信息 / Pairing (${config.hostName})`);
  console.log(`守护状态 / Daemon: ${health ? `🟢 运行中 (${lanUrl})` : '⚠️ 未检测到后台进程，请先运行 ag-mobile-bridge install-agent'}`);
  console.log('');
  console.log('1) 手机和 Mac 在同一 Wi-Fi（推荐直接输数字，不用扫码）：');
  console.log(`   6 位数字配对码 / Same Wi-Fi PIN:  \x1b[1;32m${config.pin6}\x1b[0m`);
  console.log('');
  console.log('2) 异地 / 跨网首次绑定（用 iPhone 扫描下方二维码 / Scan QR with iPhone）：');
  console.log('');

  try {
    const matrix = generateQrMatrix(pairUri);
    console.log(renderQrHalfBlocks(matrix, { quietZone: 2 }));
  } catch (err) {
    console.log(`(二维码渲染跳过: ${err.message})`);
  }

  console.log('');
  console.log('3) 备用配对链接 / Fallback Pair URI:');
  console.log(`   ${pairUri}`);
  console.log('');
  if (!funnelUrl) {
    console.log('💡 提示：如需出门 5G 远程直连（手机零 VPN），可运行 ag-mobile-bridge install-agent 自动启动 cloudflared 加密隧道，或安装 Tailscale 开启 tailscale funnel 58470');
  } else {
    console.log(`🌐 已就绪异地 5G 公网加密入口 (HTTPS/WSS)：${funnelUrl}`);
  }
  console.log('');
}

async function cmdPin(flags) {
  const cfg = flags.rotate ? rotatePin() : loadOrCreateConfig().config;
  if (flags.notify) {
    showMacPinNotification(cfg.pin6, cfg.hostName);
  }
  console.log(cfg.pin6);
}

async function cmdDoctor() {
  const { config, stateDir } = loadOrCreateConfig();
  const health = await probeLocalHealth(config.port);
  const agyBin = resolveAgyBinary();
  const agyExists = fs.existsSync(agyBin);
  const proxy = await resolveIsolatedProxy({ allowEphemeral: false, bypassCache: true });
  const dbPath = path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  const dbMeta = readConversationDbMetadata([{ surface: 'desktop', path: dbPath }]);
  const funnelUrl = detectTailscaleFunnelUrl(config.funnelUrlOverride, stateDir);
  const lanIp = detectPrimaryLanIPv4();
  const tsIp = detectTailscaleIPv4();
  const launcher = resolveDesktopLauncherApp({ overrideApp: config.desktopLauncherApp });
  const agyVersion = agyExists ? await readAgyVersion(agyBin) : '';
  const agyAuth = agyExists ? await checkAgyAuthStatus(agyBin, { force: true }) : { supported: false, authenticated: false };
  const desktopDefaultModel = resolveDesktopDefaultModel();
  const desktopInstances = discoverDesktopInstances();

  const report = {
    ok: Boolean(agyExists && agyAuth.authenticated),
    platform: process.platform,
    daemonRunning: Boolean(health),
    launchAgentInstalled: process.platform === 'linux'
      ? fs.existsSync(getSystemdUnitPath())
      : fs.existsSync(getPlistPath()),
    stateDir,
    port: config.port,
    lanUrl: `http://${lanIp}:${config.port}`,
    tailscaleUrl: tsIp ? `http://${tsIp}:${config.port}` : null,
    funnelUrl,
    namedTunnelConfigured: Boolean(config.cloudflareTunnelToken && config.funnelUrlOverride),
    desktopLauncher: launcher.supported ? launcher.appName : null,
    engineMode: config.engineMode || 'desktop_rpc',
    desktopRpcInstances: desktopInstances.map((d) => ({ file: d.file, pid: d.pid, lsVersion: d.lsVersion, httpPort: d.httpPort, httpsPort: d.httpsPort })),
    rendezvousTopicPrefix: `${deriveRendezvousTopic(config.bearerToken).slice(0, 14)}...`,
    agyBin,
    agyExists,
    agyVersion: agyVersion || null,
    agyAuthOk: agyAuth.authenticated,
    defaultModel: config.defaultModel || 'auto',
    desktopDefaultModel: desktopDefaultModel?.rawName || null,
    proxyMode: proxy.mode,
    proxyUrl: proxy.proxyUrl,
    proxyRejected: proxy.rejectedProxy || null,
    sqliteReadonlyCount: dbMeta.size,
  };
  console.log(JSON.stringify(report, null, 2));
}

async function cmdSetModel(args, flags) {
  const target = (flags.model || args[0] || '').trim();
  const level = flags.effort || flags.level;
  if (!target && level === undefined) {
    const { config } = loadOrCreateConfig();
    const desktopDefault = resolveDesktopDefaultModel();
    console.log(JSON.stringify({
      defaultModel: config.defaultModel || 'auto',
      defaultThoughtLevel: config.defaultThoughtLevel || 'auto',
      resolvedDesktopDefaultModel: desktopDefault?.rawName || null,
    }, null, 2));
    return;
  }
  const patch = {};
  if (target) patch.defaultModel = target;
  if (level !== undefined) patch.defaultThoughtLevel = String(level);
  const updated = updateBridgeSettings(undefined, patch);
  console.log(JSON.stringify({
    ok: true,
    defaultModel: updated.defaultModel || 'auto',
    defaultThoughtLevel: updated.defaultThoughtLevel || 'auto',
  }, null, 2));
}

async function cmdSetEngine(args, flags) {
  const target = (flags.engine || args[0] || '').trim().toLowerCase();
  if (!target) {
    const { config } = loadOrCreateConfig();
    const instances = discoverDesktopInstances();
    console.log(JSON.stringify({
      engineMode: config.engineMode || 'desktop_rpc',
      desktopRpcAvailable: instances.length > 0,
      instances: instances.map((d) => ({ file: d.file, pid: d.pid, lsVersion: d.lsVersion })),
    }, null, 2));
    return;
  }
  const updated = updateBridgeSettings(undefined, { engineMode: target });
  console.log(JSON.stringify({ ok: true, engineMode: updated.engineMode }, null, 2));
}

async function cmdSetTunnel(flags) {
  const loaded = loadOrCreateConfig();
  if (flags.clear) {
    loaded.config.cloudflareTunnelToken = '';
    loaded.config.funnelUrlOverride = '';
    writeJsonAtomic(loaded.configPath, loaded.config, 0o600);
    console.log('[ag-mobile-bridge] Cleared custom Named Tunnel; reverted to automatic free Quick Tunnel. Run "ag-mobile-bridge restart" to apply.');
    return;
  }
  const credFile = typeof flags['cred-file'] === 'string' ? flags['cred-file'].trim() : '';
  const token = credFile
    ? encodeCloudflareTunnelTokenFromCredFile(credFile)
    : (typeof flags.token === 'string' ? flags.token.trim() : '');
  const url = typeof flags.url === 'string' ? flags.url.trim().replace(/\/+$/, '') : '';
  if (!url || !/^https:\/\/.+/.test(url)) {
    throw new Error('Usage: ag-mobile-bridge set-tunnel --url https://ag.yourdomain.com [--token <CLOUDFLARE_TUNNEL_TOKEN> | --cred-file ~/.cloudflared/<id>.json] | --clear');
  }
  loaded.config.funnelUrlOverride = url;
  if (token) {
    loaded.config.cloudflareTunnelToken = token;
  }
  writeJsonAtomic(loaded.configPath, loaded.config, 0o600);
  console.log(`[ag-mobile-bridge] Saved permanent HTTPS tunnel URL: ${url} (Named Tunnel token: ${token ? 'configured' : 'unchanged'}). Run "ag-mobile-bridge restart" to apply.`);
}

async function reloadLaunchAgentNow(plistPath) {
  const domain = getGuiDomain();
  const target = `${domain}/${LAUNCH_AGENT_LABEL}`;
  try {
    execFileSync('/bin/launchctl', ['bootout', target], { stdio: 'ignore' });
  } catch {}

  let lastBootstrapErr = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 250));
    }
    try {
      execFileSync('/bin/launchctl', ['bootstrap', domain, plistPath], { stdio: 'pipe' });
      lastBootstrapErr = null;
      break;
    } catch (err) {
      lastBootstrapErr = err;
    }
  }
  if (lastBootstrapErr) {
    throw lastBootstrapErr;
  }

  execFileSync('/bin/launchctl', ['kickstart', target], { stdio: 'ignore' });
}

async function performDetachedReload({ stateDir, plistPath, port, waitForIdle, token }) {
  // Ignore termination signals from a retiring LaunchAgent process group between bootout & bootstrap.
  process.on('SIGTERM', () => {});
  process.on('SIGHUP', () => {});

  const pendingPath = path.join(stateDir, 'reload-pending.json');
  const maxWaitMs = 45 * 60 * 1000;
  const startedAt = Date.now();

  if (!token || process.env.AG_MOBILE_BRIDGE_CHILD === '1') return;
  const ownsRequest = () => {
    try { return JSON.parse(fs.readFileSync(pendingPath, 'utf8')).token === token; }
    catch { return false; }
  };
  const idle = h => h?.ok === true && h.service === 'ag-mobile-bridge'
    && h.inFlightCount === 0 && h.backgroundTaskCount === 0;
  while (ownsRequest() && Date.now() - startedAt < maxWaitMs) {
    if (idle(await probeLocalHealth(port)) && ownsRequest() &&
        idle(await probeLocalHealth(port)) && Date.now() - startedAt < maxWaitMs && ownsRequest()) {
      fs.unlinkSync(pendingPath);
      await reloadLaunchAgentNow(plistPath);
      return;
    }
    if (!waitForIdle || !ownsRequest()) return;
    await new Promise(r => setTimeout(r, 2000));
  }
}

async function cmdInstallAgent(flags) {
  const stateDir = resolveStateDir();
  const { config } = loadOrCreateConfig({
    stateDir,
    port: flags.port ? Number(flags.port) : DEFAULT_PORT,
  });

  if (process.platform === 'linux') {
    const unitPath = getSystemdUnitPath();
    ensurePrivateDir(path.dirname(unitPath));
    const unitBody = buildSystemdUserUnit({
      nodeBin: process.execPath,
      entryScript: BRIDGE_ENTRY,
      port: config.port,
      stateDir,
    });
    fs.writeFileSync(unitPath, unitBody, { mode: 0o644 });
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
      execFileSync('systemctl', ['--user', 'enable', '--now', 'ag-mobile-bridge.service'], { stdio: 'inherit' });
      execFileSync('systemctl', ['--user', 'restart', 'ag-mobile-bridge.service'], { stdio: 'inherit' });
    } catch (err) {
      throw new Error(`Failed to enable systemd user service (${unitPath}): ${err.message}. Tip: run "loginctl enable-linger $USER" on headless servers.`);
    }
    console.log(`[ag-mobile-bridge] systemd user service installed and started: ${unitPath} (port ${config.port})`);
    console.log('[ag-mobile-bridge] Tip: for 24/7 headless Linux SSH servers, run: loginctl enable-linger $USER');
    return;
  }

  const plistPath = getPlistPath();
  ensurePrivateDir(path.dirname(plistPath));
  const logsDir = path.join(stateDir, 'logs');
  ensurePrivateDir(logsDir);

  if (flags['perform-reload-now'] || flags['perform-reload-when-idle'] || flags['perform-reload-daemon']) {
    await performDetachedReload({
      stateDir,
      plistPath,
      port: config.port,
      waitForIdle: Boolean(flags['perform-reload-when-idle']),
      token: typeof flags['reload-token'] === 'string' ? flags['reload-token'] : '',
    });
    return;
  }

  const plistXml = buildLaunchAgentPlist({
    nodeBin: process.execPath,
    entryScript: BRIDGE_ENTRY,
    port: config.port,
    stateDir,
  });
  fs.writeFileSync(plistPath, plistXml, { mode: 0o644 });

  const health = await probeLocalHealth(config.port);
  const insideChild = process.env.AG_MOBILE_BRIDGE_CHILD === '1';
  if (!health && !insideChild) {
    const domain = getGuiDomain();
    try {
      execFileSync('/bin/launchctl', ['print', domain + '/' + LAUNCH_AGENT_LABEL], {stdio:'ignore'});
    } catch {
      // Bootstrap is non-destructive if the service already exists.
      execFileSync('/bin/launchctl', ['bootstrap', domain, plistPath], {stdio:'pipe'});
      return;
    }
  }
  const deferUntilIdle = true;

  const reloadToken = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const pendingPath = path.join(stateDir, 'reload-pending.json');
  fs.writeFileSync(pendingPath, JSON.stringify({ token: reloadToken, requestedAtMs: Date.now(), port: config.port }), { mode: 0o600 });

  const childArgs = [
    BRIDGE_ENTRY,
    'install-agent',
    deferUntilIdle ? '--perform-reload-when-idle' : '--perform-reload-now',
    '--port',
    String(config.port),
    '--reload-token',
    reloadToken,
  ];
  const reloadEnv = { ...process.env, AG_MOBILE_BRIDGE_CHILD: '0' };
  const logFd = fs.openSync(path.join(logsDir, 'reload.log'), 'a');
  try {
    const helper = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: reloadEnv,
    });
    helper.unref();
  } finally {
    fs.closeSync(logFd);
  }

  if (deferUntilIdle) {
    console.log(
      `[ag-mobile-bridge] LaunchAgent plist updated (${plistPath}); deferred restart until active ACP turns/background tasks finish (inFlight=${health?.inFlightCount ?? 0}, bgTasks=${health?.backgroundTaskCount ?? 0}, childEnv=${insideChild}).`,
    );
    return;
  }

  const waitStart = Date.now();
  let ready = false;
  while (Date.now() - waitStart < 25_000) {
    await new Promise((r) => setTimeout(r, 250));
    const h = await probeLocalHealth(config.port);
    if (h?.ok) {
      ready = true;
      break;
    }
  }
  if (!ready) {
    throw new Error(`Timed out waiting for ag-mobile-bridge to come online on port ${config.port}`);
  }
  console.log(`[ag-mobile-bridge] LaunchAgent installed and started: ${plistPath} (port ${config.port})`);
}

function cmdUninstallAgent() {
  if (process.platform === 'linux') {
    const unitPath = getSystemdUnitPath();
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', 'ag-mobile-bridge.service'], { stdio: 'ignore' });
    } catch {}
    if (fs.existsSync(unitPath)) {
      fs.unlinkSync(unitPath);
    }
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    } catch {}
    console.log('[ag-mobile-bridge] systemd user service removed.');
    return;
  }

  const plistPath = getPlistPath();
  const domain = getGuiDomain();
  try {
    execFileSync('/bin/launchctl', ['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
  } catch {}
  if (fs.existsSync(plistPath)) {
    fs.unlinkSync(plistPath);
  }
  console.log('[ag-mobile-bridge] LaunchAgent removed.');
}

async function cmdPushWechat() {
  const dshWechatBin = process.env.AG_MOBILE_WECHAT_BIN || path.join(os.homedir(), '.local', 'bin', 'dsh-wechat');
  if (!fs.existsSync(dshWechatBin)) {
    throw new Error(`dsh-wechat binary not found at ${dshWechatBin}`);
  }
  const { config, stateDir } = loadOrCreateConfig();
  const health = await probeLocalHealth(config.port);
  const lanIp = detectPrimaryLanIPv4();
  const lanUrl = health?.lanUrl || `http://${lanIp}:${config.port}`;
  const tsIp = detectTailscaleIPv4();
  const tailscaleUrl = health?.tailscaleUrl || (tsIp ? `http://${tsIp}:${config.port}` : null);
  const funnelUrl = health?.funnelUrl || detectTailscaleFunnelUrl(config.funnelUrlOverride, stateDir);
  const pairUri = buildPairUri({
    instanceId: config.instanceId,
    hostName: config.hostName,
    lanUrl,
    tailscaleUrl,
    funnelUrl,
    token: config.bearerToken,
  });

  const statusLine = health ? `🟢 运行中 (${config.hostName})` : `⚠️ 守护进程未运行 (${config.hostName})`;
  const remoteLine = funnelUrl ? `公网加密隧道: ${funnelUrl}` : '公网加密隧道: 尚未就绪';
  const msgText = [
    `[Antigravity Mobile Bridge] ${statusLine}`,
    `局域网: ${lanUrl}`,
    remoteLine,
    '',
    '点击或复制下方配对链接，在 iPhone 上用 Antigravity 打开即可一键恢复/同步连接：',
    pairUri,
  ].join('\n');

  execFileSync(dshWechatBin, ['send', msgText], { stdio: 'inherit', timeout: 15_000 });
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || flags.h || cmd === 'help') {
    console.log('Usage: ag-mobile-bridge <serve|pair|pin|doctor|set-engine|set-model|set-tunnel|push-wechat|install-agent|restart|reload|uninstall-agent>');
    return;
  }
  if (cmd === 'serve') return cmdServe(flags);
  if (cmd === 'pair') return cmdPair(flags);
  if (cmd === 'pin') return cmdPin(flags);
  if (cmd === 'doctor' || cmd === 'status') return cmdDoctor();
  if (cmd === 'set-engine') return cmdSetEngine(args, flags);
  if (cmd === 'set-model') return cmdSetModel(args, flags);
  if (cmd === 'set-tunnel') return cmdSetTunnel(flags);
  if (cmd === 'push-wechat') return cmdPushWechat();
  if (cmd === 'install-agent' || cmd === 'restart' || cmd === 'reload') return cmdInstallAgent(flags);
  if (cmd === 'uninstall-agent') return cmdUninstallAgent();

  console.log('Usage: ag-mobile-bridge <serve|pair|pin|doctor|set-engine|set-model|set-tunnel|push-wechat|install-agent|restart|reload|uninstall-agent>');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
