import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseRunningLauncherMihomoPids,
  parseScutilProxyEnabled,
  probeHttpProxyTls,
  resetProxyProbeCache,
  resolveIsolatedProxy,
} from '../lib/proxy.mjs';
import { startBridgeServer } from '../lib/server.mjs';
import { WebSocketPeer } from '../lib/ws-rfc6455.mjs';

test('WebSocketPeer.sendPing sends RFC 6455 0x89 ping frame', async (t) => {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const { port } = srv.address();

  const serverPeerPromise = new Promise((resolve) => {
    srv.once('connection', (sock) => {
      resolve(new WebSocketPeer(sock));
    });
  });

  const clientSock = net.connect(port, '127.0.0.1');
  await new Promise((resolve) => clientSock.once('connect', resolve));
  t.after(() => clientSock.destroy());

  const serverPeer = await serverPeerPromise;
  t.after(() => serverPeer.close());

  const received = [];
  clientSock.on('data', (chunk) => received.push(chunk));

  const sent = serverPeer.sendPing(Buffer.from('ka'));
  assert.equal(sent, true);

  await new Promise((resolve) => setTimeout(resolve, 40));
  const raw = Buffer.concat(received);
  assert.ok(raw.length >= 4);
  assert.equal(raw[0], 0x89);
  assert.equal(raw[1], 2);
  assert.equal(raw.subarray(2, 4).toString('utf8'), 'ka');
});

test('/acp/ws server keepalive timer emits periodic 0x89 WebSocket ping frames', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ws-ka-test-'));
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeAgy = path.join(root, 'fake-agy');
  fs.writeFileSync(fakeAgy, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });

  const srv = await startBridgeServer({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    homeDir,
    agyBin: fakeAgy,
    enableBonjour: false,
    enableWatch: false,
    enableQuickTunnel: false,
    enableRendezvous: false,
    keepaliveMs: 25,
  });
  t.after(() => srv.stop());

  const sock = net.connect(srv.port, '127.0.0.1');
  await new Promise((resolve) => sock.once('connect', resolve));
  t.after(() => sock.destroy());

  const wsKey = crypto.randomBytes(16).toString('base64');
  sock.write([
    `GET /acp/ws?surface=desktop HTTP/1.1`,
    `Host: 127.0.0.1:${srv.port}`,
    `Authorization: Bearer ${srv.config.bearerToken}`,
    `Upgrade: websocket`,
    `Connection: Upgrade`,
    `Sec-WebSocket-Key: ${wsKey}`,
    `Sec-WebSocket-Version: 13`,
    '',
    '',
  ].join('\r\n'));

  const frames = [];
  let sawUpgrade = false;
  let leftover = Buffer.alloc(0);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS ping frame')), 2000);
    sock.on('data', (chunk) => {
      leftover = Buffer.concat([leftover, chunk]);
      if (!sawUpgrade) {
        const hdrEnd = leftover.indexOf('\r\n\r\n');
        if (hdrEnd < 0) return;
        const headerText = leftover.subarray(0, hdrEnd).toString('utf8');
        assert.match(headerText, /101 Switching Protocols/);
        sawUpgrade = true;
        leftover = leftover.subarray(hdrEnd + 4);
      }
      while (leftover.length >= 2) {
        const opcode = leftover[0] & 0x0f;
        const len = leftover[1] & 0x7f;
        if (leftover.length < 2 + len) break;
        frames.push({ opcode, fin: (leftover[0] & 0x80) !== 0 });
        leftover = leftover.subarray(2 + len);
        if (frames.some((f) => f.opcode === 0x9)) {
          clearTimeout(timer);
          resolve();
          return;
        }
      }
    });
  });

  assert.ok(frames.some((f) => f.opcode === 0x9 && f.fin));
});

test('parseRunningLauncherMihomoPids handles macOS escaped ps lines and skips orphans and excluded nodes', () => {
  const psOutput = [
    ' 1517     1 /Users/test/.local/share/other-app/mihomo -d /Users/test/.local/share/other-app',
    '96722     1 /Users/test/Applications/Antigravity M-fM^WM-%M-fM^\\M-,M-eM^GM-:M-eM^OM-#.app/Contents/Helpers/mihomo -d /tmp/antigravity-test-launcher-ORPHAN -f /dev/stdin',
    '14739 60691 /Users/test/Applications/Antigravity M-fM^WM-%M-fM^\\M-,M-eM^GM-:M-eM^OM-#.app/Contents/Helpers/mihomo -d /tmp/ag-mobile-mihomo-bQFRZs -f /dev/stdin',
    '12001 12000 /Users/test/Applications/Antigravity M-fM^WM-%M-fM^\\M-,M-eM^GM-:M-eM^OM-#.app/Contents/Helpers/mihomo -d /tmp/antigravity-test-launcher-STALE -f /dev/stdin',
    '13484 13477 /Users/test/Applications/Antigravity M-fM^WM-%M-fM^\\M-,M-eM^GM-:M-eM^OM-#.app/Contents/Helpers/mihomo -d /tmp/antigravity-test-launcher-OLDMAX -f /dev/stdin',
    '24500 24499 /Users/test/Applications/Antigravity M-fM^WM-%M-fM^\\M-,M-eM^GM-:M-eM^OM-#.app/Contents/Helpers/mihomo -d /tmp/antigravity-test-launcher-NEWMAX -f /dev/stdin',
  ].join('\n');

  const logs = {
    '/tmp/antigravity-test-launcher-STALE': 'time="2026-11-24T22:00:00Z" level=info msg="[TCP] --> oauth2.googleapis.com:443 match Match using retired-node"\n',
    '/tmp/antigravity-test-launcher-OLDMAX': 'time="2026-11-24T22:00:00Z" level=info msg="[TCP] --> daily-cloudcode-pa.googleapis.com:443 match Match using active-node"\n',
    '/tmp/antigravity-test-launcher-NEWMAX': '',
  };

  const pids = parseRunningLauncherMihomoPids(psOutput, {
    excludedNodes: ['retired-node'],
    readDirLogTail: (dir) => logs[dir] ?? '',
  });
  assert.deepEqual(pids, ['24500', '13484']);
});

test('probeHttpProxyTls returns ok:false when CONNECT returns 200 and drops TCP before TLS handshake', async (t) => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  srv.on('connect', (_req, clientSocket) => {
    clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    clientSocket.once('data', () => {
      clientSocket.destroy();
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const { port } = srv.address();

  const res = await probeHttpProxyTls(`http://127.0.0.1:${port}`, {
    host: 'example.com',
    port: 443,
    timeoutMs: 1500,
  });
  assert.equal(res.ok, false);
  assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
});

test('parseScutilProxyEnabled accurately detects macOS system proxy state', () => {
  assert.equal(
    parseScutilProxyEnabled(`
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 0
}
    `),
    false,
  );
  assert.equal(
    parseScutilProxyEnabled(`
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
}
    `),
    true,
  );
  assert.equal(parseScutilProxyEnabled('ProxyAutoConfigEnable : 1'), true);
});

test('resolveIsolatedProxy rejects dead attached-launcher proxy and falls back to direct without spawning mihomo', async () => {
  resetProxyProbeCache();
  let spawnCount = 0;
  const res = await resolveIsolatedProxy({
    allowEphemeral: true,
    env: {},
    findPids: () => ['4321'],
    getPort: () => 3128,
    probeProxy: async () => ({ ok: false, reason: 'tls_eof', latencyMs: 12 }),
    hasEphemeralAssets: () => true,
    isSystemProxyEnabled: () => false,
    probeDirect: async () => ({ ok: true, latencyMs: 18 }),
    spawnEphemeral: async () => {
      spawnCount += 1;
      return null;
    },
    bypassCache: true,
  });

  assert.equal(spawnCount, 0);
  assert.equal(res.proxyUrl, null);
  assert.equal(res.mode, 'direct-fallback');
  assert.deepEqual(res.rejectedProxy, {
    mode: 'attached-launcher',
    proxyUrl: 'http://127.0.0.1:3128',
    reason: 'tls_eof',
  });
});

test('resolveIsolatedProxy uses attached-launcher when its TLS handshake probe succeeds', async () => {
  resetProxyProbeCache();
  const res = await resolveIsolatedProxy({
    allowEphemeral: true,
    env: {},
    findPids: () => ['4321'],
    getPort: () => 3128,
    probeProxy: async () => ({ ok: true, latencyMs: 25 }),
    hasEphemeralAssets: () => true,
    bypassCache: true,
  });

  assert.equal(res.proxyUrl, 'http://127.0.0.1:3128');
  assert.equal(res.mode, 'attached-launcher');
  assert.equal(res.pid, 4321);
  assert.equal(res.rejectedProxy, null);
});

test('resolveIsolatedProxy in China mode spawns ephemeral-mihomo when healthy and cleans it up if dead', async () => {
  resetProxyProbeCache();
  let cleanedUpHealthy = false;
  const healthyRes = await resolveIsolatedProxy({
    allowEphemeral: true,
    env: {},
    findPids: () => [],
    hasEphemeralAssets: () => true,
    isSystemProxyEnabled: () => true,
    spawnEphemeral: async () => ({
      proxyUrl: 'http://127.0.0.1:59001',
      pid: 99001,
      cleanup: async () => { cleanedUpHealthy = true; },
    }),
    probeProxy: async () => ({ ok: true, latencyMs: 30 }),
    bypassCache: true,
  });

  assert.equal(healthyRes.mode, 'ephemeral-mihomo');
  assert.equal(healthyRes.proxyUrl, 'http://127.0.0.1:59001');
  assert.equal(healthyRes.pid, 99001);
  assert.equal(cleanedUpHealthy, false);
  await healthyRes.cleanup();
  assert.equal(cleanedUpHealthy, true);

  resetProxyProbeCache();
  let cleanedUpDead = false;
  const deadRes = await resolveIsolatedProxy({
    allowEphemeral: true,
    env: {},
    findPids: () => [],
    hasEphemeralAssets: () => true,
    isSystemProxyEnabled: () => false,
    probeDirect: async () => ({ ok: false, reason: 'tls_timeout', latencyMs: 2000 }),
    spawnEphemeral: async () => ({
      proxyUrl: 'http://127.0.0.1:59002',
      pid: 99002,
      cleanup: async () => { cleanedUpDead = true; },
    }),
    probeProxy: async () => ({ ok: false, reason: 'tls_error:ECONNRESET', latencyMs: 15 }),
    bypassCache: true,
  });

  assert.equal(cleanedUpDead, true);
  assert.equal(deadRes.proxyUrl, null);
  assert.equal(deadRes.mode, 'direct-fallback');
  assert.deepEqual(deadRes.rejectedProxy, {
    mode: 'ephemeral-mihomo',
    proxyUrl: 'http://127.0.0.1:59002',
    reason: 'tls_error:ECONNRESET',
  });
});

test('resolveIsolatedProxy honors AG_MOBILE_PROXY_MODE=direct with zero probes', async () => {
  resetProxyProbeCache();
  let probed = false;
  let spawned = false;
  const res = await resolveIsolatedProxy({
    allowEphemeral: true,
    env: { AG_MOBILE_PROXY_MODE: 'direct' },
    findPids: () => ['4321'],
    getPort: () => 3128,
    probeProxy: async () => {
      probed = true;
      return { ok: true };
    },
    probeDirect: async () => {
      probed = true;
      return { ok: true };
    },
    spawnEphemeral: async () => {
      spawned = true;
      return null;
    },
  });

  assert.equal(probed, false);
  assert.equal(spawned, false);
  assert.equal(res.proxyUrl, null);
  assert.equal(res.mode, 'direct-override');
  assert.equal(res.rejectedProxy, null);
});

test('child process does not inherit a rejected proxy or modify the caller', async () => {
  const {childProxyEnv} = await import('../lib/proxy.mjs');
  const original = {http_proxy:'old',HTTPS_PROXY:'old',ALL_PROXY:'old',NO_PROXY:'*',LANG:'C'};
  assert.deepEqual(childProxyEnv(null, original), {LANG:'C',AG_MOBILE_BRIDGE_CHILD:'1'});
  assert.equal(childProxyEnv({proxyUrl:'new'}, original).HTTPS_PROXY, 'new');
  assert.equal(original.HTTPS_PROXY, 'old');
});
