import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startBridgeServer } from '../lib/server.mjs';

function makeMediaFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-media-dl-test-'));
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const convId = 'conv-media-001';
  const convBrain = path.join(brainDir, convId);
  const logsDir = path.join(convBrain, '.system_generated', 'logs');
  const workspaceDir = path.join(homeDir, 'workspace-media');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const mp3File = path.join(convBrain, '配音样本.mp3');
  const m4aFile = path.join(convBrain, 'narration.m4a');
  const videoFile = path.join(workspaceDir, '成片演示.m4v');
  const pngFile = path.join(workspaceDir, '封面图.png');
  const audioFile = path.join(workspaceDir, '人声.flac');

  fs.writeFileSync(mp3File, Buffer.from('ID3-mock-mp3-payload'));
  fs.writeFileSync(m4aFile, Buffer.from('ftypM4A-mock-m4a'));
  fs.writeFileSync(videoFile, Buffer.from('ftypM4V-mock-video-bytes'));
  fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(audioFile, Buffer.from('fLaC-mock-audio-bytes'));

  const now = new Date().toISOString();
  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>导出音视频和封面</USER_REQUEST>',
      created_at: now,
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: '已完成导出，见附件与链接。',
      tool_calls: [],
      media: [
        { mime_type: 'image/png', uri: pngFile },
        { mime_type: 'audio/flac', uri: audioFile },
        { mime_type: 'video/x-m4v', uri: videoFile },
      ],
      created_at: now,
    },
  ];
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), steps.map((s) => JSON.stringify(s)).join('\n') + '\n');

  return {
    root,
    homeDir,
    stateDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [],
    convId,
    mp3File,
    m4aFile,
    videoFile,
    pngFile,
    audioFile,
  };
}

test('Bridge exposes audio artifacts, extracts PLANNER_RESPONSE media attachments, and supports HEAD + ?download=1 Content-Disposition', async (t) => {
  const fx = makeMediaFixture();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));

  const srv = await startBridgeServer({
    stateDir: fx.stateDir,
    port: 0,
    host: '127.0.0.1',
    homeDir: fx.homeDir,
    brainRoots: fx.brainRoots,
    dbPaths: fx.dbPaths,
    enableBonjour: false,
    enableWatch: false,
  });
  t.after(() => srv.stop());

  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const authHeaders = {
    Authorization: `Bearer ${srv.config.bearerToken}`,
    'Content-Type': 'application/json',
  };

  // 1. Session detail lists audio artifacts (.mp3, .m4a) and assistant step.media attachments
  const detRes = await fetch(`${baseUrl}/api/sessions/${fx.convId}`, { headers: authHeaders });
  assert.equal(detRes.status, 200);
  const det = await detRes.json();

  const mp3Art = det.artifacts.find((a) => a.name === '配音样本.mp3');
  const m4aArt = det.artifacts.find((a) => a.name === 'narration.m4a');
  assert.ok(mp3Art, 'Expected .mp3 in artifacts');
  assert.equal(mp3Art.kind, 'audio');
  assert.ok(mp3Art.previewPath?.startsWith('/api/artifacts/file/'));
  assert.ok(m4aArt, 'Expected .m4a in artifacts');
  assert.equal(m4aArt.kind, 'audio');

  const assistantMsg = det.messages.find((m) => m.role === 'assistant');
  assert.ok(assistantMsg, 'Expected assistant message');
  assert.equal(assistantMsg.attachments?.length, 3);
  assert.equal(assistantMsg.attachments[0].kind, 'image');
  assert.equal(assistantMsg.attachments[1].kind, 'audio');
  assert.equal(assistantMsg.attachments[2].kind, 'video');
  assert.ok(assistantMsg.attachments[1].previewPath?.startsWith('/api/artifacts/file/'));

  // 2. ?download=1 returns Content-Disposition attachment with RFC 5987 UTF-8 filename
  const dlRes = await fetch(`${baseUrl}${mp3Art.previewPath}?download=1`);
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('content-type'), 'audio/mpeg');
  const cd = dlRes.headers.get('content-disposition') || '';
  assert.ok(cd.startsWith('attachment;'), `Expected attachment disposition, got: ${cd}`);
  assert.ok(cd.includes(`filename*=UTF-8''${encodeURIComponent('配音样本.mp3')}`), `Missing UTF-8 filename in ${cd}`);
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), Buffer.from('ID3-mock-mp3-payload'));

  // 3. HEAD returns headers with zero body
  const headRes = await fetch(`${baseUrl}${mp3Art.previewPath}`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get('content-length')), Buffer.byteLength('ID3-mock-mp3-payload'));
  assert.equal(headRes.headers.get('content-disposition'), null);
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // 4. POST /api/files/sign signs .m4v and .flac with proper kind & MIME
  const signFlacRes = await fetch(`${baseUrl}/api/files/sign`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ path: fx.audioFile }),
  });
  assert.equal(signFlacRes.status, 200);
  const signFlac = await signFlacRes.json();
  assert.equal(signFlac.artifact.kind, 'audio');

  const flacResp = await fetch(`${baseUrl}${signFlac.artifact.previewPath}?download=1`);
  assert.equal(flacResp.status, 200);
  assert.equal(flacResp.headers.get('content-type'), 'audio/flac');
  assert.ok((flacResp.headers.get('content-disposition') || '').startsWith('attachment;'));

  const signVideoRes = await fetch(`${baseUrl}/api/files/sign`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ path: fx.videoFile }),
  });
  assert.equal(signVideoRes.status, 200);
  const signVideo = await signVideoRes.json();
  assert.equal(signVideo.artifact.kind, 'video');
  const videoResp = await fetch(`${baseUrl}${signVideo.artifact.previewPath}`);
  assert.equal(videoResp.status, 200);
  assert.equal(videoResp.headers.get('content-type'), 'video/x-m4v');
});
