import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computePromptFingerprint,
  MAX_INLINE_ACP_MEDIA_BYTES,
  rewriteInboundAcpMessage,
} from '../lib/acp-hub.mjs';
import { BRIDGE_VERSION, startBridgeServer } from '../lib/server.mjs';

function makeMockAgyV1527Binary(dir, receivedPromptsPath) {
  const scriptPath = path.join(dir, 'mock-agy-v1527.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('1.5.27\\n');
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
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.92, reset_time: '2026-12-10T12:00:00Z' },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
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
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, load: {}, list: {}, fork: {} },
          _meta: { antigravity: { autoReview: true } },
        },
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/load' || method === 'session/resume' || method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { sessionId: params?.sessionId || 's-v1527' },
    }) + '\\n');
    return;
  }
  if (method === 'session/prompt') {
    fs.appendFileSync(${JSON.stringify(receivedPromptsPath)}, JSON.stringify(params) + '\\n');
    const firstText = (params?.prompt || []).find((b) => b?.type === 'text')?.text || '';
    if (firstText.includes('TRIGGER_32602')) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Media attachment exceeds maximum allowed size' },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn' },
    }) + '\\n');
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test('rewriteInboundAcpMessage hydrates audio/video/PDF only when enabled and respects confinement & size limits', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v060-rewrite-'));
  const stateDir = path.join(root, 'state');
  const uploadsDir = path.join(stateDir, 'uploads', 's1');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const m4aPath = path.join(uploadsDir, 'voice.m4a');
  const mp3Path = path.join(uploadsDir, 'clip.mp3');
  const wavPath = path.join(uploadsDir, 'tone.wav');
  const mp4Path = path.join(uploadsDir, 'screen.mp4');
  const movPath = path.join(uploadsDir, 'demo.mov');
  const pdfPath = path.join(uploadsDir, 'report.pdf');
  const bigPdfPath = path.join(uploadsDir, 'huge.pdf');
  const outsidePdfPath = path.join(outsideDir, 'secret.pdf');
  const pngPath = path.join(uploadsDir, 'shot.png');

  fs.writeFileSync(m4aPath, Buffer.from('m4a-bytes'));
  fs.writeFileSync(mp3Path, Buffer.from('mp3-bytes'));
  fs.writeFileSync(wavPath, Buffer.from('wav-bytes'));
  fs.writeFileSync(mp4Path, Buffer.from('mp4-bytes'));
  fs.writeFileSync(movPath, Buffer.from('mov-bytes'));
  fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.7-ok'));
  fs.writeFileSync(bigPdfPath, Buffer.from('%PDF-1.7-too-big-payload'));
  fs.writeFileSync(outsidePdfPath, Buffer.from('%PDF-outside'));
  fs.writeFileSync(pngPath, Buffer.from('png-bytes'));

  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: {
      sessionId: 's1',
      prompt: [
        { type: 'text', text: 'Analyze these' },
        { type: 'resource_link', uri: `file://${m4aPath}`, name: 'voice.m4a', mimeType: 'audio/x-m4a' },
        { type: 'resource_link', uri: `file://${mp3Path}`, name: 'clip.mp3', mimeType: 'audio/mpeg' },
        { type: 'resource_link', uri: `file://${wavPath}`, name: 'tone.wav', mimeType: 'audio/wav' },
        { type: 'resource_link', uri: `file://${mp4Path}`, name: 'screen.mp4', mimeType: 'video/mp4' },
        { type: 'resource_link', uri: `file://${movPath}`, name: 'demo.mov', mimeType: 'video/quicktime' },
        { type: 'resource_link', uri: `file://${pdfPath}`, name: 'report.pdf', mimeType: 'application/pdf' },
        { type: 'resource_link', uri: `file://${bigPdfPath}`, name: 'huge.pdf', mimeType: 'application/pdf' },
        { type: 'resource_link', uri: `file://${outsidePdfPath}`, name: 'secret.pdf', mimeType: 'application/pdf' },
        { type: 'resource_link', uri: `file://${pngPath}`, name: 'shot.png', mimeType: 'image/png' },
      ],
    },
  };

  // Disabled -> keeps audio/video/PDF as resource_link while hydrating image
  const disabledOut = JSON.parse(
    rewriteInboundAcpMessage(JSON.stringify(payload), {
      stateDir,
      enableMultimodalResources: false,
    }),
  );
  assert.equal(disabledOut.params.prompt[1].type, 'resource_link');
  assert.equal(disabledOut.params.prompt[4].type, 'resource_link');
  assert.equal(disabledOut.params.prompt[6].type, 'resource_link');
  assert.equal(disabledOut.params.prompt[9].type, 'image');

  // Enabled with custom maxMediaBytes=16 -> small media hydrated, big/outside kept as resource_link
  const enabledOut = JSON.parse(
    rewriteInboundAcpMessage(JSON.stringify(payload), {
      stateDir,
      enableMultimodalResources: true,
      maxMediaBytes: 16,
    }),
  );
  const prompt = enabledOut.params.prompt;
  assert.deepEqual(prompt[1], {
    type: 'audio',
    mimeType: 'audio/mp4',
    data: Buffer.from('m4a-bytes').toString('base64'),
  });
  assert.deepEqual(prompt[2], {
    type: 'audio',
    mimeType: 'audio/mpeg',
    data: Buffer.from('mp3-bytes').toString('base64'),
  });
  assert.deepEqual(prompt[3], {
    type: 'audio',
    mimeType: 'audio/wav',
    data: Buffer.from('wav-bytes').toString('base64'),
  });
  assert.deepEqual(prompt[4], {
    type: 'resource',
    resource: {
      uri: `file://${mp4Path}`,
      mimeType: 'video/mp4',
      blob: Buffer.from('mp4-bytes').toString('base64'),
    },
  });
  assert.deepEqual(prompt[5], {
    type: 'resource',
    resource: {
      uri: `file://${movPath}`,
      mimeType: 'video/quicktime',
      blob: Buffer.from('mov-bytes').toString('base64'),
    },
  });
  assert.deepEqual(prompt[6], {
    type: 'resource',
    resource: {
      uri: `file://${pdfPath}`,
      mimeType: 'application/pdf',
      blob: Buffer.from('%PDF-1.7-ok').toString('base64'),
    },
  });
  // Exceeds maxMediaBytes=16 -> stays resource_link
  assert.equal(prompt[7].type, 'resource_link');
  // Outside uploadsRoot -> stays resource_link
  assert.equal(prompt[8].type, 'resource_link');
  // Image always hydrated
  assert.equal(prompt[9].type, 'image');
  assert.equal(MAX_INLINE_ACP_MEDIA_BYTES, 64 * 1024 * 1024);
});

test('computePromptFingerprint distinguishes different audio and embedded resource payloads', () => {
  const fpAudioA = computePromptFingerprint([
    { type: 'text', text: 'check' },
    { type: 'audio', mimeType: 'audio/mp4', data: Buffer.from('audio-1').toString('base64') },
  ]);
  const fpAudioB = computePromptFingerprint([
    { type: 'text', text: 'check' },
    { type: 'audio', mimeType: 'audio/mp4', data: Buffer.from('audio-2').toString('base64') },
  ]);
  assert.notEqual(fpAudioA, fpAudioB);

  const sharedHead = '%PDF-1.7-' + 'A'.repeat(120);
  const fpPdfA = computePromptFingerprint([
    { type: 'text', text: 'read' },
    {
      type: 'resource',
      resource: {
        uri: 'file:///uploads/doc.pdf',
        mimeType: 'application/pdf',
        blob: Buffer.from(sharedHead + '1').toString('base64'),
      },
    },
  ]);
  const fpPdfB = computePromptFingerprint([
    { type: 'text', text: 'read' },
    {
      type: 'resource',
      resource: {
        uri: 'file:///uploads/doc.pdf',
        mimeType: 'application/pdf',
        blob: Buffer.from(sharedHead + '2').toString('base64'),
      },
    },
  ]);
  assert.notEqual(fpPdfA, fpPdfB);
});

test('startBridgeServer exposes v0.6.0 multimodal flags, hydrates m4a/pdf over WS, and propagates -32602', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v060-e2e-'));
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const promptsLog = path.join(root, 'prompts.jsonl');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mockAgy = makeMockAgyV1527Binary(root, promptsLog);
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
  const token = srv.config.bearerToken;

  const upM4a = await fetch(`${base}/api/uploads?filename=note.m4a&mimeType=audio/x-m4a&sessionId=s-v1527`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: Buffer.from('voice-clip-binary'),
  });
  assert.equal(upM4a.status, 200);
  const { upload: m4aItem } = await upM4a.json();
  assert.ok(m4aItem?.fileUri);

  const upPdf = await fetch(`${base}/api/uploads?filename=spec.pdf&mimeType=application/pdf&sessionId=s-v1527`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: Buffer.from('%PDF-1.7-spec'),
  });
  assert.equal(upPdf.status, 200);
  const { upload: pdfItem } = await upPdf.json();
  assert.ok(pdfItem?.fileUri);

  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/acp/ws?surface=desktop&token=${encodeURIComponent(token)}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  t.after(() => ws.close());

  const rpcCall = (id, method, params) => new Promise((resolve) => {
    const onMessage = (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id === id) {
        ws.removeEventListener('message', onMessage);
        resolve(msg);
      }
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });

  const initResp = await rpcCall(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(initResp.result.agentInfo.version, '1.5.27');
  assert.equal(initResp.result.agentCapabilities.promptCapabilities.audio, true);

  const healthRes = await fetch(`${base}/api/health`);
  const health = await healthRes.json();
  assert.equal(health.version, BRIDGE_VERSION);
  assert.equal(health.agyVersion, '1.5.27');
  assert.equal(health.supportsAudioPrompt, true);
  assert.equal(health.supportsMultimodalResources, true);

  const overviewRes = await fetch(`${base}/api/overview`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const overview = await overviewRes.json();
  assert.equal(overview.host.supportsAudioPrompt, true);
  assert.equal(overview.host.supportsMultimodalResources, true);

  await rpcCall(2, 'session/load', { sessionId: 's-v1527', cwd: root, mcpServers: [] });
  const promptResp = await rpcCall(3, 'session/prompt', {
    sessionId: 's-v1527',
    prompt: [
      { type: 'text', text: 'Inspect voice and pdf' },
      { type: 'resource_link', uri: m4aItem.fileUri, name: m4aItem.name, mimeType: m4aItem.mimeType, size: m4aItem.sizeBytes },
      { type: 'resource_link', uri: pdfItem.fileUri, name: pdfItem.name, mimeType: pdfItem.mimeType, size: pdfItem.sizeBytes },
    ],
  });
  assert.equal(promptResp.result.stopReason, 'end_turn');

  const logged = fs.readFileSync(promptsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logged.length, 1);
  assert.equal(logged[0].prompt[1].type, 'audio');
  assert.equal(logged[0].prompt[1].mimeType, 'audio/mp4');
  assert.equal(logged[0].prompt[2].type, 'resource');
  assert.equal(logged[0].prompt[2].resource.mimeType, 'application/pdf');

  const errResp = await rpcCall(4, 'session/prompt', {
    sessionId: 's-v1527',
    prompt: [{ type: 'text', text: 'TRIGGER_32602' }],
  });
  assert.equal(errResp.error.code, -32602);
  assert.match(errResp.error.message, /exceeds maximum/i);
});
