import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcpSessionManager } from '../lib/acp-hub.mjs';
import { BRIDGE_VERSION, startBridgeServer } from '../lib/server.mjs';
import { createUsageCollector, parseAgyUsageOutput } from '../lib/usage.mjs';

function makeMockAgyBinary(dir) {
  const scriptPath = path.join(dir, 'mock-agy-v050.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('1.5.25\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.87, reset_time: '2026-12-13T07:33:26Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.77, reset_time: '2026-12-07T01:53:36Z' },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentModel = 'gemini-4-neon';

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, load: {}, list: {}, fork: {} },
          _meta: { antigravity: { autoReview: true } },
        },
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/load' || method === 'session/resume') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: params?.sessionId || 's-orig',
        configOptions: [
          { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
        ],
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/fork') {
    if (params?.sessionId === 'missing-fork') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'forked-' + (params?.sessionId || 's-orig'),
        cwd: params?.cwd || '/tmp',
        configOptions: [
          { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
        ],
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/set_config_option') {
    if (params?.configId === 'model' && params?.value) {
      currentModel = params.value;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: [
          { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
        ],
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/prompt') {
    const sid = params?.sessionId || 's-orig';
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'plan',
            entries: [
              { id: 'step-1', content: 'Inspect repo', status: 'completed', priority: 'high' },
              { id: 'step-2', content: 'Apply polish', status: 'in_progress', priority: 'medium' },
            ],
          },
        },
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', kind: 'execute', status: 'in_progress' },
        },
      }) + '\\n');
    }, 40);
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
        },
      }) + '\\n');
    }, 240);
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } }) + '\\n');
    }, 340);
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function makeFakePeer() {
  const sent = [];
  const listeners = new Map();
  return {
    closed: false,
    sent,
    sendText(raw) { sent.push(JSON.parse(raw)); },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    emit(ev, ...args) {
      for (const fn of listeners.get(ev) || []) fn(...args);
    },
  };
}

function waitReply(peer, id, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const hit = peer.sent.find((m) => m.id === id);
      if (hit) {
        clearInterval(timer);
        resolve(hit);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for reply id=${id}`));
      }
    }, 15);
  });
}

test('acp-hub handles session/fork, live plan entries, phase transitions, mid-turn model switch, and capabilities summary', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v050-acp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mockAgy = makeMockAgyBinary(root);

  const mgr = createAcpSessionManager({
    agyBin: mockAgy,
    stateDir: root,
    idleTtlMs: 10_000,
  });
  t.after(() => mgr.shutdown());

  const peer = makeFakePeer();
  const detach = mgr.attachPeer(peer, { appDataDir: 'antigravity' });
  t.after(() => detach());

  peer.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await waitReply(peer, 1);

  const caps = mgr.getCapabilitiesSummary();
  assert.equal(caps.agyVersion, '1.5.25');
  assert.equal(caps.supportsFork, true);
  assert.equal(caps.supportsResume, true);
  assert.equal(caps.supportsAutoReview, true);

  peer.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 's-orig', cwd: root } }));
  await waitReply(peer, 2);

  // Trigger prompt and inspect in-flight planEntries + phase transitions + mid-turn set_config_option
  peer.emit('text', JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: 's-orig', prompt: [{ type: 'text', text: 'Polish UI' }] },
  }));

  await new Promise((r) => setTimeout(r, 120));
  const midStates = mgr.getSessionStates();
  assert.equal(midStates['s-orig'].inFlight, true);
  assert.equal(midStates['s-orig'].turnTelemetry.activePhase, 'tool');
  assert.equal(midStates['s-orig'].turnTelemetry.planEntries.length, 2);
  assert.equal(midStates['s-orig'].turnTelemetry.planEntries[1].status, 'in_progress');

  // Switch model mid-turn while prompt is in-flight
  peer.emit('text', JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/set_config_option',
    params: { sessionId: 's-orig', configId: 'model', value: 'gemini-4-carbon' },
  }));
  const cfgReply = await waitReply(peer, 4);
  assert.equal(cfgReply.result.configOptions[0].currentValue, 'gemini-4-carbon');

  const promptReply = await waitReply(peer, 3);
  assert.equal(promptReply.result.stopReason, 'end_turn');

  // Fork session cleanly without displacing original worker
  peer.emit('text', JSON.stringify({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/fork',
    params: { sessionId: 's-orig', cwd: root },
  }));
  const forkReply = await waitReply(peer, 5);
  assert.equal(forkReply.result.sessionId, 'forked-s-orig');
  assert.ok(mgr.getActiveWorkerSessionIds().has('s-orig'));
  assert.ok(mgr.getActiveWorkerSessionIds().has('forked-s-orig'));

  // Fork failure returns RPC error cleanly
  peer.emit('text', JSON.stringify({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/fork',
    params: { sessionId: 'missing-fork', cwd: root },
  }));
  const forkErr = await waitReply(peer, 6);
  assert.equal(forkErr.error.code, -32002);
});

test('parseAgyUsageOutput and createUsageCollector normalize valid output, redact emails, and handle unsupported CLIs', async () => {
  const sample = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models (user@example.com)',
            buckets: [
              { id: 'g-w', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.874, reset_time: '2026-12-13T07:33:26Z' },
              { id: 'g-5', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.22, reset_time: '2026-12-07T01:53:36Z' },
            ],
          },
        ],
      },
    },
  });
  const parsed = parseAgyUsageOutput(sample, { agyVersion: '1.5.25' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.supported, true);
  assert.equal(parsed.agyVersion, '1.5.25');
  assert.equal(parsed.summaryText, '5h 22% · 7d 87%');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[1].status, 'low');
  assert.ok(!JSON.stringify(parsed).includes('user@example.com'));

  const bad = parseAgyUsageOutput('not-json', { agyVersion: '1.5.9' });
  assert.equal(bad.ok, true);
  assert.equal(bad.supported, false);
  assert.equal(bad.reason, 'invalid_json');

  const collector = createUsageCollector({
    agyBin: 'agy',
    resolveProxy: async () => ({ proxyUrl: null, cleanup: async () => {} }),
    execFileImpl: (_bin, args, _opts, cb) => {
      if (args[0] === '--version') return cb(null, '1.5.9\n');
      return cb(new Error('unknown command "usage" for "agy"'), '', 'unknown command "usage" for "agy"');
    },
  });
  const res = await collector.getUsage();
  assert.equal(res.ok, true);
  assert.equal(res.supported, false);
  assert.equal(res.agyVersion, '1.5.9');
  assert.equal(res.reason, 'unsupported_cli');
});

test('startBridgeServer exposes v0.5.0 health fields and GET /api/usage', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v050-srv-'));
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mockAgy = makeMockAgyBinary(root);
  const srv = await startBridgeServer({
    port: 0,
    stateDir,
    homeDir,
    agyBin: mockAgy,
    enableWatch: false,
    enableBonjour: false,
    enableQuickTunnel: false,
    enableRendezvous: false,
  });
  t.after(() => srv.stop());

  const base = `http://127.0.0.1:${srv.port}`;

  const unauthUsage = await fetch(`${base}/api/usage`);
  assert.equal(unauthUsage.status, 401);

  const usageRes = await fetch(`${base}/api/usage?force=1`, {
    headers: { Authorization: `Bearer ${srv.config.bearerToken}` },
  });
  assert.equal(usageRes.status, 200);
  const usage = await usageRes.json();
  assert.equal(usage.ok, true);
  assert.equal(usage.supported, true);
  assert.equal(usage.summaryText, '5h 77% · 7d 87%');

  const healthRes = await fetch(`${base}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.version, BRIDGE_VERSION);
  assert.equal(health.supportsUsage, true);
  assert.equal(health.agyVersion, '1.5.25');
});
