import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computePromptFingerprint,
  createAcpSessionManager,
  extractAndStripClientMessageId,
} from '../lib/acp-hub.mjs';

function makeMockAgyScript(dir) {
  const countFile = path.join(dir, 'prompt-count.txt');
  const scriptPath = path.join(dir, 'mock-agy.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const countFile = ${JSON.stringify(countFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + '\\n');
    return;
  }
  if (method === 'session/load' || method === 'session/resume') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: params?.sessionId || 's1' } }) + '\\n');
    return;
  }
  if (method === 'session/prompt') {
    const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8') || '0') : 0;
    fs.writeFileSync(countFile, String(prev + 1));
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params?.sessionId || 's1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok-' + (prev + 1) } },
        },
      }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } }) + '\\n');
    }, 180);
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return { scriptPath, countFile };
}

function makeFakePeer() {
  const sent = [];
  const listeners = new Map();
  return {
    closed: false,
    sent,
    sendText(raw) {
      sent.push(JSON.parse(raw));
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    emit(ev, ...args) {
      for (const fn of listeners.get(ev) || []) fn(...args);
    },
  };
}

test('acp-hub coalesces identical in-flight prompts, rejects distinct concurrent prompts, and deduplicates immediate replays', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-prompt-dedup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { scriptPath, countFile } = makeMockAgyScript(root);

  assert.equal(
    computePromptFingerprint([{ type: 'text', text: '  hello  ' }]),
    computePromptFingerprint([{ type: 'text', text: 'hello' }]),
  );

  const mgr = createAcpSessionManager({
    agyBin: scriptPath,
    stateDir: root,
    idleTimeoutMs: 10_000,
  });
  t.after(() => mgr.shutdown());

  const peer1 = makeFakePeer();
  const peer2 = makeFakePeer();
  const detach1 = mgr.attachPeer(peer1, { appDataDir: 'antigravity' });
  const detach2 = mgr.attachPeer(peer2, { appDataDir: 'antigravity' });
  t.after(() => { detach1(); detach2(); });

  const waitReply = (peer, id, timeoutMs = 4000) => new Promise((resolve, reject) => {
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

  peer1.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await waitReply(peer1, 1);
  peer1.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'sess-dedup-1', cwd: root } }));
  await waitReply(peer1, 2);

  peer2.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: 1 } }));
  await waitReply(peer2, 10);

  // Send same prompt twice while in-flight, plus a distinct prompt
  const sameBlocks = [{ type: 'text', text: '帮我查一下状态' }];
  peer1.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess-dedup-1', prompt: sameBlocks } }));
  await new Promise((r) => setTimeout(r, 30));
  peer2.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: 'sess-dedup-1', prompt: sameBlocks } }));
  peer2.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'session/prompt', params: { sessionId: 'sess-dedup-1', prompt: [{ type: 'text', text: '另一条不同消息' }] } }));

  const [r1, r2, rDiff] = await Promise.all([
    waitReply(peer1, 3),
    waitReply(peer2, 11),
    waitReply(peer2, 12),
  ]);

  assert.equal(r1.result?.stopReason, 'end_turn');
  assert.equal(r2.result?.stopReason, 'end_turn');
  assert.ok(rDiff.error?.message?.includes('already running'), `Expected distinct prompt error, got ${JSON.stringify(rDiff)}`);
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1, 'Worker must execute the coalesced prompt exactly once');

  // Immediate replay right after completion is deduplicated without re-running worker
  peer1.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess-dedup-1', prompt: sameBlocks } }));
  const rReplay = await waitReply(peer1, 4);
  assert.equal(rReplay.result?.stopReason, 'end_turn');
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1, 'Immediate replay must not re-run worker');

  // resource_link fingerprint ignores random upload URI prefixes
  const fpA = computePromptFingerprint([
    { type: 'text', text: 'check file' },
    { type: 'resource_link', uri: 'file:///tmp/1796102130868_4858cf_report.pdf', name: 'report.pdf', mimeType: 'application/pdf', size: 1024 },
  ]);
  const fpB = computePromptFingerprint([
    { type: 'text', text: 'check file' },
    { type: 'resource_link', uri: 'file:///tmp/1796102166314_2ebd85_report.pdf', name: 'report.pdf', mimeType: 'application/pdf', size: 1024 },
  ]);
  assert.equal(fpA, fpB);

  // _meta.clientMessageId is extracted, stripped before forwarding, and deduplicates replays cleanly
  const stripped = extractAndStripClientMessageId({
    sessionId: 'sess-dedup-1',
    prompt: [{ type: 'text', text: 'hi' }],
    _meta: { clientMessageId: 'cid-abc-1' },
  });
  assert.equal(stripped.clientMessageId, 'cid-abc-1');
  assert.equal(stripped.forwardParams._meta, undefined);

  peer1.emit('text', JSON.stringify({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: {
      sessionId: 'sess-dedup-1',
      prompt: [{ type: 'text', text: '带 ID 的消息' }],
      _meta: { clientMessageId: 'cid-unique-1' },
    },
  }));
  const rCid1 = await waitReply(peer1, 5);
  assert.equal(rCid1.result?.stopReason, 'end_turn');
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 2);

  // Replaying exact same clientMessageId returns cached success without re-executing worker
  peer2.emit('text', JSON.stringify({
    jsonrpc: '2.0',
    id: 13,
    method: 'session/prompt',
    params: {
      sessionId: 'sess-dedup-1',
      prompt: [{ type: 'text', text: '带 ID 的消息' }],
      _meta: { clientMessageId: 'cid-unique-1' },
    },
  }));
  const rCidReplay = await waitReply(peer2, 13);
  assert.equal(rCidReplay.result?.stopReason, 'end_turn');
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 2, 'Same clientMessageId replay must not re-run worker');
});
