import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildStartCascadePayload, createDesktopRpcEngine, discoverDesktopInstances } from '../lib/desktop-rpc-engine.mjs';
import { collectWorkspaceGitDiff } from '../lib/git-diff.mjs';
import { BRIDGE_VERSION, startBridgeServer } from '../lib/server.mjs';
import { collectOverview, getSessionDetail, parseAnnotationPbtxt } from '../lib/sessions.mjs';
import { readConversationDbMetadata, resolveFolderForDesktopProjectId } from '../lib/workspaces.mjs';

function makeTmpDir(prefix = 'ag-v080-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockAgySlowBinary(dir) {
  const scriptPath = path.join(dir, 'mock-agy-v080.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('1.6.1\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }));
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
        agentInfo: { name: 'Antigravity', version: '1.6.1' },
        agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } },
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/load' || method === 'session/resume' || method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: params?.sessionId || 'acp-sess-1',
        configOptions: [],
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/prompt') {
    const sid = params?.sessionId || 'acp-sess-1';
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP reply ok' } },
        },
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn' },
      }) + '\\n');
    }, 350);
    return;
  }
  if (id !== undefined && id !== null) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function writeTranscript(brainDir, sessionId, steps) {
  const logsDir = path.join(brainDir, sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const content = steps.map((s) => JSON.stringify(s)).join('\n') + '\n';
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), content, 'utf8');
}

function waitForWsEvent(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      reject(new Error('Timed out waiting for WS event'));
    }, timeoutMs);
    const onMsg = (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve(msg);
      }
    };
    ws.addEventListener('message', onMsg);
  });
}

test('P0: ACP emits immediate ag/prompt_accepted before turn finishes and exposes receipt IDs on /api/sessions/:id', async () => {
  const root = makeTmpDir('ag-v080-p0-');
  const homeDir = path.join(root, 'home');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(brainDir, { recursive: true });
  const sid = 'sess-p0-receipt';
  writeTranscript(brainDir, sid, [
    { step_index: 0, type: 'USER_INPUT', content: 'hi', created_at: new Date().toISOString() },
  ]);
  const agyBin = makeMockAgySlowBinary(root);
  const srv = await startBridgeServer({
    stateDir,
    port: 0,
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [],
    agyBin,
    enableBonjour: false,
    enableWatch: false,
  });

  try {
    // Force ACP mode so this test deterministically hits the ACP receipt path.
    const base = `http://127.0.0.1:${srv.port}`;
    const headers = { Authorization: `Bearer ${srv.config.bearerToken}`, 'Content-Type': 'application/json' };
    const setRes = await fetch(`${base}/api/bridge/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ engineMode: 'acp' }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.settings.engineMode, 'acp');

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.version, BRIDGE_VERSION);
    assert.equal(health.engineMode, 'acp');
    assert.equal(health.activeEngine, 'acp');

    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/acp/ws`, {
      headers: { Authorization: `Bearer ${srv.config.bearerToken}` },
    });
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
    await waitForWsEvent(ws, (m) => m.id === 1);

    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: sid, cwd: homeDir } }));
    await waitForWsEvent(ws, (m) => m.id === 2);

    const acceptedPromise = waitForWsEvent(ws, (m) => m.method === 'ag/prompt_accepted');
    const donePromise = waitForWsEvent(ws, (m) => m.id === 3);
    const t0 = Date.now();
    ws.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'check receipts' }],
        _meta: { clientMessageId: 'msg-receipt-001' },
      },
    }));

    const accepted = await acceptedPromise;
    const acceptedElapsed = Date.now() - t0;
    assert.equal(accepted.params.clientMessageId, 'msg-receipt-001');
    assert.equal(accepted.params.sessionId, sid);
    assert.ok(acceptedElapsed < 300, `Expected immediate receipt before 350ms turn end, got ${acceptedElapsed}ms`);

    const detailInFlight = await (await fetch(`${base}/api/sessions/${sid}`, { headers })).json();
    assert.equal(detailInFlight.inFlightClientMessageId, 'msg-receipt-001');
    assert.ok(detailInFlight.acceptedClientMessageIds.includes('msg-receipt-001'));

    const done = await donePromise;
    assert.equal(done.result.stopReason, 'end_turn');
    ws.close();
  } finally {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P2: discoverDesktopInstances strictly excludes cli_*.json and subclientType=cli', () => {
  const dir = makeTmpDir('ag-v080-disc-');
  try {
    fs.writeFileSync(path.join(dir, 'cli_111.json'), JSON.stringify({
      pid: process.pid, httpPort: 11111, httpsPort: 0, csrfToken: 'tok-cli', subclientType: 'cli',
    }));
    fs.writeFileSync(path.join(dir, 'hub_spoof.json'), JSON.stringify({
      pid: process.pid, httpPort: 22222, httpsPort: 0, csrfToken: 'tok-spoof', subclientType: 'cli',
    }));
    const oldHub = path.join(dir, 'hub_33333.json');
    fs.writeFileSync(oldHub, JSON.stringify({
      pid: process.pid, httpPort: 33333, httpsPort: 0, csrfToken: 'tok-old', lsVersion: '2.39.0', subclientType: 'hub',
    }));
    fs.utimesSync(oldHub, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

    const newHub = path.join(dir, 'hub_44444.json');
    fs.writeFileSync(newHub, JSON.stringify({
      pid: process.pid, httpPort: 44444, httpsPort: 0, csrfToken: 'tok-new', lsVersion: '2.42.0', subclientType: 'hub',
    }));
    fs.utimesSync(newHub, new Date(1_750_000_000_000), new Date(1_750_000_000_000));

    const list = discoverDesktopInstances({ daemonDir: dir, isPidAlive: () => true });
    assert.equal(list.length, 2);
    assert.equal(list[0].httpPort, 44444);
    assert.equal(list[0].lsVersion, '2.42.0');
    assert.equal(list[1].httpPort, 33333);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: Desktop RPC engine end-to-end (warm-up, receipt, streaming, usage, askQuestion, permission, fork, cancel) and offline ACP fallback', async () => {
  const root = makeTmpDir('ag-v080-rpc-');
  const homeDir = path.join(root, 'home');
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const calls = [];
  const interactions = [];
  let activeCascadeId = '';
  let stepSeq = [];
  let cascadeStatus = 'CASCADE_RUN_STATUS_IDLE';

  const rpcServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const method = (req.url || '').split('/').pop();
      calls.push({ method, body });
      res.setHeader('Content-Type', 'application/json');

      if (req.headers['x-codeium-csrf-token'] !== 'mock-csrf-secret') {
        res.statusCode = 401;
        res.end(JSON.stringify({ message: 'bad csrf' }));
        return;
      }

      if (method === 'GetWorkspaceInfos') {
        res.end(JSON.stringify({ workspaceInfos: [] }));
        return;
      }
      if (method === 'GetAvailableModels') {
        res.end(JSON.stringify({
          defaultAgentModelId: 'gemini-4-neon-high',
          models: {
            'gemini-4-neon-high': {
              displayName: 'Gemini 4 Neon High',
              model: 'MODEL_GEMINI_4_NEON_HIGH',
              provider: 'google',
              quotaInfo: { remainingFraction: 0.85, resetTime: '2026-12-20T00:00:00Z' },
            },
          },
          agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon-high'] }] }],
        }));
        return;
      }
      if (method === 'GetSlashCommands') {
        res.end(JSON.stringify({
          commands: [
            { info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' }, title: 'Compact', description: 'Summarize context' },
          ],
        }));
        return;
      }
      if (method === 'StartCascade') {
        const isFork = Boolean(body?.baseTrajectoryIdentifier?.cascadeId);
        activeCascadeId = isFork ? 'desk-fork-1' : 'desk-new-1';
        res.end(JSON.stringify({ cascadeId: activeCascadeId }));
        return;
      }
      if (method === 'GetAllCascadeTrajectories') {
        // Deliberately omit 'disk-only-99' to test warm-up path.
        const summaries = {};
        if (activeCascadeId && activeCascadeId !== 'disk-only-99') {
          summaries[activeCascadeId] = {
            trajectoryId: 'traj-1',
            status: cascadeStatus,
            stepCount: stepSeq.length,
          };
        }
        res.end(JSON.stringify({ trajectorySummaries: summaries }));
        return;
      }
      if (method === 'SendUserCascadeMessage') {
        activeCascadeId = body.cascadeId;
        cascadeStatus = 'CASCADE_RUN_STATUS_RUNNING';
        stepSeq = [
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_RUNNING',
            plannerResponse: { thinking: 'Checking...', response: 'Working on it' },
            metadata: { modelUsage: { model: 'claude-4', inputTokens: 12000, outputTokens: 800, cacheReadTokens: 4000 } },
          },
          {
            type: 'CORTEX_STEP_TYPE_USER_INPUT',
            status: 'CORTEX_STEP_STATUS_WAITING',
            requestedInteraction: {
              askQuestion: {
                questions: [{ question: 'Pick mode?', options: [{ id: 'a', text: 'Fast' }, { id: 'b', text: 'Safe' }] }],
              },
            },
          },
        ];
        res.end(JSON.stringify({}));
        return;
      }
      if (method === 'GetCascadeTrajectorySteps') {
        if (body.startIndex === 999999) {
          res.end(JSON.stringify({ steps: [] }));
          return;
        }
        res.end(JSON.stringify({ steps: stepSeq }));
        return;
      }
      if (method === 'HandleCascadeUserInteraction') {
        interactions.push(body.interaction);
        // After askQuestion is answered, trigger a permission wait, then complete
        if (body.interaction?.askQuestion) {
          stepSeq = [
            ...stepSeq.map((s) => ({ ...s, status: 'CORTEX_STEP_STATUS_DONE' })),
            {
              type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
              status: 'CORTEX_STEP_STATUS_WAITING',
              runCommand: { commandLine: 'rm -rf /tmp/demo' },
              requestedInteraction: { permission: { resource: { target: 'rm -rf /tmp/demo' } } },
            },
          ];
        } else if (body.interaction?.permission) {
          stepSeq = stepSeq.map((s) => ({ ...s, status: 'CORTEX_STEP_STATUS_DONE' }));
          cascadeStatus = 'CASCADE_RUN_STATUS_IDLE';
        }
        res.end(JSON.stringify({}));
        return;
      }
      if (method === 'CancelCascadeInvocation') {
        cascadeStatus = 'CASCADE_RUN_STATUS_IDLE';
        res.end(JSON.stringify({}));
        return;
      }
      res.end(JSON.stringify({}));
    });
  });

  await new Promise((r) => rpcServer.listen(0, '127.0.0.1', r));
  const rpcPort = rpcServer.address().port;
  fs.writeFileSync(path.join(daemonDir, `hub_${rpcPort}.json`), JSON.stringify({
    pid: process.pid,
    httpPort: rpcPort,
    httpsPort: 0,
    lsVersion: '2.42.0',
    subclientType: 'hub',
    csrfToken: 'mock-csrf-secret',
  }));

  const engine = createDesktopRpcEngine({
    homeDir,
    daemonDir,
    stateDir,
    getEngineMode: () => 'desktop_rpc',
    getPermissionPolicy: () => 'manual',
    isPidAlive: () => true,
  });

  const sentFrames = [];
  const listeners = new Map();
  const mockPeer = {
    closed: false,
    sendText: (t) => {
      try { sentFrames.push(JSON.parse(t)); } catch {}
    },
    on: (ev, fn) => listeners.set(ev, fn),
  };

  try {
    const health = await engine.getHealthStatus({ force: true });
    assert.equal(health.available, true);
    assert.equal(health.lsVersion, '2.42.0');

    const slash = await engine.getSlashCommands({ force: true });
    assert.equal(slash.options.length, 1);
    assert.equal(slash.options[0].command, '/compact');

    const quota = await engine.getQuotaFallbackItems();
    assert.equal(quota.length, 1);
    assert.equal(quota[0].remainingPercent, 85);

    const detach = engine.attachPeer(mockPeer, {});
    const send = (obj) => listeners.get('text')(JSON.stringify(obj));

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await new Promise((r) => setTimeout(r, 80));
    const initResp = sentFrames.find((f) => f.id === 1);
    assert.equal(initResp.result.agentCapabilities._meta.antigravity.engine, 'desktop_rpc');

    // Fork test
    send({ jsonrpc: '2.0', id: 10, method: 'session/fork', params: { sessionId: 'src-1', cwd: homeDir } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentFrames.find((f) => f.id === 10).result.sessionId, 'desk-fork-1');
    assert.ok(calls.some((c) => c.method === 'StartCascade' && c.body?.baseTrajectoryIdentifier?.cascadeId === 'src-1'));

    // Disk-only warm-up + prompt + instant receipt + streaming + askQuestion + permission
    send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
      sessionId: 'disk-only-99',
      prompt: [{ type: 'text', text: 'hello disk' }],
      _meta: { clientMessageId: 'desk-msg-1' },
    } });
    await new Promise((r) => setTimeout(r, 500));

    assert.ok(calls.some((c) => c.method === 'GetCascadeTrajectorySteps' && c.body.cascadeId === 'disk-only-99' && c.body.startIndex === 999999));
    assert.ok(sentFrames.some((f) => f.method === 'ag/prompt_accepted' && f.params.clientMessageId === 'desk-msg-1'));
    assert.ok(sentFrames.some((f) => f.method === 'session/update' && f.params.update.sessionUpdate === 'agent_message_chunk'));
    assert.ok(sentFrames.some((f) => f.method === 'session/update' && f.params.update.sessionUpdate === 'usage_update' && f.params.update._meta.antigravity.turnUsage.contextWindowSize === 200_000));

    const elicitReq = sentFrames.find((f) => f.method === 'elicitation/create');
    assert.ok(elicitReq, 'Expected askQuestion to emit elicitation/create');
    send({ jsonrpc: '2.0', id: elicitReq.id, result: { action: 'accept', content: { q_0: 'Fast' } } });
    await new Promise((r) => setTimeout(r, 600));

    const permReq = sentFrames.find((f) => f.method === 'session/request_permission');
    assert.ok(permReq, 'Expected permission wait to emit session/request_permission');
    send({ jsonrpc: '2.0', id: permReq.id, result: { outcome: { optionId: 'allow_once' } } });
    await new Promise((r) => setTimeout(r, 200));

    assert.ok(interactions.some((i) => i.askQuestion?.responses?.[0]?.selectedOptionIds?.includes('a')));
    assert.ok(interactions.some((i) => i.permission?.allow === true));

    // Verify states expose lastPrompt & lastTurnUsage
    const st = engine.getSessionStates()['disk-only-99'];
    assert.equal(st.lastPrompt, 'hello disk');
    assert.equal(st.lastTurnUsage.inputTokens, 12000);

    send({ jsonrpc: '2.0', id: 11, method: 'session/cancel', params: { sessionId: 'disk-only-99' } });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(calls.some((c) => c.method === 'CancelCascadeInvocation'));

    detach();
    await engine.shutdown();

    // Verify server falls back to ACP transparently when Desktop RPC is offline
    fs.rmSync(daemonDir, { recursive: true, force: true });
    const agyBin = makeMockAgySlowBinary(root);
    const srv = await startBridgeServer({
      stateDir,
      port: 0,
      homeDir,
      brainRoots: [{ surface: 'desktop', dir: brainDir }],
      dbPaths: [],
      agyBin,
      enableBonjour: false,
      enableWatch: false,
    });
    try {
      const h = await (await fetch(`http://127.0.0.1:${srv.port}/api/health`)).json();
      assert.equal(h.engineMode, 'desktop_rpc');
      assert.equal(h.activeEngine, 'acp');
      assert.equal(h.desktopRpcConnected, false);
    } finally {
      await srv.stop();
    }
  } finally {
    await new Promise((r) => rpcServer.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1: Git commit/push confinement, workspace file search/tree security, slash-commands, and subagents extraction', async () => {
  const root = makeTmpDir('ag-v080-p1-');
  const homeDir = path.join(root, 'home');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const wsDir = path.join(homeDir, 'repo');
  const bareRemote = path.join(homeDir, 'remote.git');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(bareRemote, { recursive: true });

  execFileSync('git', ['init', '--bare', bareRemote]);
  execFileSync('git', ['init', '-b', 'main'], { cwd: wsDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: wsDir });
  execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: wsDir });
  fs.writeFileSync(path.join(wsDir, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(wsDir, 'src', 'app.swift'), 'let x = 1\n');
  fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(wsDir, 'key.p8'), 'PRIVATE\n');
  execFileSync('git', ['add', 'README.md'], { cwd: wsDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir });
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: wsDir });

  // Modify README.md for commit test
  fs.writeFileSync(path.join(wsDir, 'README.md'), 'hello v2\n');

  const sid = 'sess-p1-parent';
  const childId = 'sess-p1-child';
  const dbPath = path.join(homeDir, '.gemini', 'antigravity', 'conversations.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT "",
    workspace_uris TEXT NOT NULL DEFAULT "[]",
    status TEXT NOT NULL DEFAULT "",
    source TEXT NOT NULL DEFAULT "",
    parent_conversation_id TEXT NOT NULL DEFAULT "",
    nesting_depth INTEGER NOT NULL DEFAULT 0,
    not_fully_idle NUMERIC NOT NULL DEFAULT 0,
    killed NUMERIC NOT NULL DEFAULT 0,
    last_modified_time DATETIME NOT NULL DEFAULT ""
  )`);
  const insertRow = db.prepare(`INSERT INTO conversation_summaries (
    conversation_id, title, workspace_uris, status, source, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_modified_time
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const nowIso = new Date().toISOString();
  insertRow.run(sid, 'Parent Task', JSON.stringify([`file://${wsDir}`]), 'CASCADE_RUN_STATUS_IDLE', 'desktop', '', 0, 0, 0, nowIso);
  insertRow.run(childId, 'Child Worker', JSON.stringify([`file://${wsDir}`]), 'CASCADE_RUN_STATUS_RUNNING', 'desktop', sid, 1, 1, 0, nowIso);
  db.close();

  writeTranscript(brainDir, sid, [
    { step_index: 0, type: 'USER_INPUT', content: 'run tests', created_at: new Date().toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done', tool_calls: [], created_at: new Date().toISOString() },
  ]);

  const agyBin = makeMockAgySlowBinary(root);
  const srv = await startBridgeServer({
    stateDir,
    port: 0,
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [dbPath],
    agyBin,
    enableBonjour: false,
    enableWatch: false,
  });

  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const headers = { Authorization: `Bearer ${srv.config.bearerToken}`, 'Content-Type': 'application/json' };

    // Files search blocks .env and .p8
    const searchRes = await (await fetch(`${base}/api/sessions/${sid}/files/search?q=`, { headers })).json();
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.hits.some((h) => h.relativePath === 'src/app.swift'));
    assert.ok(!searchRes.hits.some((h) => h.name === '.env' || h.name === 'key.p8'));

    // Files tree blocks traversal and secret files
    const treeTraversal = await fetch(`${base}/api/sessions/${sid}/files/tree?path=../..`, { headers });
    assert.equal(treeTraversal.status, 403);
    const treeOk = await (await fetch(`${base}/api/sessions/${sid}/files/tree`, { headers })).json();
    assert.equal(treeOk.ok, true);
    assert.ok(treeOk.entries.some((e) => e.name === 'src' && e.isDirectory));
    assert.ok(!treeOk.entries.some((e) => e.name === '.env' || e.name === 'key.p8'));

    // Slash commands endpoint works even when Desktop offline
    const slashRes = await (await fetch(`${base}/api/sessions/${sid}/slash-commands`, { headers })).json();
    assert.equal(slashRes.ok, true);
    assert.ok(Array.isArray(slashRes.commands));

    // Git commit rejects empty message & leading hyphen file path
    const badMsg = await fetch(`${base}/api/sessions/${sid}/git/commit`, {
      method: 'POST', headers, body: JSON.stringify({ message: '   ' }),
    });
    assert.equal(badMsg.status, 400);
    const badPath = await fetch(`${base}/api/sessions/${sid}/git/commit`, {
      method: 'POST', headers, body: JSON.stringify({ message: 'oops', filePaths: ['--force'] }),
    });
    assert.equal(badPath.status, 400);

    // Valid commit & push
    const commitRes = await fetch(`${base}/api/sessions/${sid}/git/commit`, {
      method: 'POST', headers, body: JSON.stringify({ message: 'update readme', filePaths: ['README.md'] }),
    });
    assert.equal(commitRes.status, 200);
    const commitJson = await commitRes.json();
    assert.equal(commitJson.ok, true);
    assert.equal(commitJson.branch, 'main');
    assert.ok(commitJson.commitHash);

    const pushRes = await fetch(`${base}/api/sessions/${sid}/git/push`, {
      method: 'POST', headers, body: JSON.stringify({}),
    });
    assert.equal(pushRes.status, 200);
    const pushJson = await pushRes.json();
    assert.equal(pushJson.ok, true);
    assert.equal(pushJson.branch, 'main');

    // Detached HEAD push rejected
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: wsDir });
    const detachedPush = await fetch(`${base}/api/sessions/${sid}/git/push`, {
      method: 'POST', headers, body: JSON.stringify({}),
    });
    assert.equal(detachedPush.status, 400);

    // Subagent extraction from SQLite parent_conversation_id
    const detail = getSessionDetail(sid, {
      homeDir,
      brainRoots: [{ surface: 'desktop', dir: brainDir }],
      dbPaths: [dbPath],
    });
    assert.ok(Array.isArray(detail.subagents));
    assert.ok(detail.subagents.some((k) => k.id === childId && k.status === 'running'));
    assert.equal(detail.activeSubagentCount, 1);
  } finally {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.8.1: Dynamic StartCascade projectEnvConfig binding, HTTP 400 fallback, and project_id DB fallback', async () => {
  const root = makeTmpDir('ag-v081-proj-');
  const homeDir = path.join(root, 'home');
  const projectsDir = path.join(homeDir, '.gemini', 'config', 'projects');
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const wsA = path.join(homeDir, 'Repos', 'alpha');
  const wsUnregistered = path.join(homeDir, 'Repos', 'unregistered');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsUnregistered, { recursive: true });

  const realWsA = fs.realpathSync(wsA);
  fs.writeFileSync(path.join(projectsDir, 'proj-alpha.json'), JSON.stringify({
    id: 'proj-alpha',
    name: 'Alpha',
    isWorkspaceOnly: true,
    projectResources: { resources: [{ folderUri: `file://${realWsA}` }] },
  }));

  // 1. Dynamic payload builder matches Alpha and leaves unregistered workspace on workspaceUris
  const matched = buildStartCascadePayload({ cwd: wsA, homeDir });
  assert.equal(matched.projectId, 'proj-alpha');
  assert.deepEqual(matched.primary.projectEnvConfig, {
    projectId: 'proj-alpha',
    defaultProjectEnvironment: {},
  });
  assert.deepEqual(matched.primary.workspaceUris, []);
  assert.equal(matched.primary.workspaceFolderAbsoluteUri, undefined);
  assert.ok(matched.fallback?.workspaceUris?.length === 1);

  const unmatched = buildStartCascadePayload({ cwd: wsUnregistered, homeDir });
  assert.equal(unmatched.projectId, '');
  assert.equal(unmatched.primary.projectEnvConfig, undefined);
  assert.ok(unmatched.primary.workspaceUris?.length === 1);
  assert.equal(unmatched.fallback, null);

  // 2. HTTP 400 fallback inside session/new retries with workspaceUris
  const startCalls = [];
  let rejectProjectEnvOnce = true;
  const rpcServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const method = (req.url || '').split('/').pop();
      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetWorkspaceInfos') {
        res.end(JSON.stringify({ workspaceInfos: [] }));
        return;
      }
      if (method === 'GetAvailableModels') {
        res.end(JSON.stringify({ defaultAgentModelId: 'm1', models: { m1: { displayName: 'M1', model: 'MODEL_M1' } } }));
        return;
      }
      if (method === 'StartCascade') {
        startCalls.push(body);
        if (rejectProjectEnvOnce && body.projectEnvConfig) {
          rejectProjectEnvOnce = false;
          res.statusCode = 400;
          res.end(JSON.stringify({ message: 'projectEnvConfig unsupported' }));
          return;
        }
        res.end(JSON.stringify({ cascadeId: 'desk-proj-1' }));
        return;
      }
      res.end(JSON.stringify({}));
    });
  });

  await new Promise((r) => rpcServer.listen(0, '127.0.0.1', r));
  const rpcPort = rpcServer.address().port;
  fs.writeFileSync(path.join(daemonDir, `hub_${rpcPort}.json`), JSON.stringify({
    pid: process.pid, httpPort: rpcPort, httpsPort: 0, lsVersion: '2.42.0', subclientType: 'hub', csrfToken: 'tok',
  }));

  const engine = createDesktopRpcEngine({
    homeDir,
    daemonDir,
    getEngineMode: () => 'desktop_rpc',
    isPidAlive: () => true,
  });

  const sentFrames = [];
  const listeners = new Map();
  const mockPeer = {
    closed: false,
    sendText: (t) => { try { sentFrames.push(JSON.parse(t)); } catch {} },
    on: (ev, fn) => listeners.set(ev, fn),
  };

  try {
    const detach = engine.attachPeer(mockPeer, {});
    const send = (obj) => listeners.get('text')(JSON.stringify(obj));
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsA } });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sentFrames.find((f) => f.id === 1)?.result?.sessionId, 'desk-proj-1');
    assert.equal(startCalls.length, 2);
    assert.equal(startCalls[0].projectEnvConfig?.projectId, 'proj-alpha');
    assert.deepEqual(startCalls[0].workspaceUris, []);
    assert.equal(startCalls[1].projectEnvConfig, undefined);
    assert.ok(startCalls[1].workspaceUris?.length === 1);
    detach();
    await engine.shutdown();

    // 3. project_id -> folder resolution & readConversationDbMetadata fallback
    assert.equal(resolveFolderForDesktopProjectId('proj-alpha', { homeDir }), realWsA);
    assert.equal(resolveFolderForDesktopProjectId('default-cli-project', { homeDir }), '');

    const dbPath = path.join(homeDir, 'conv-proj.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "[]",
      project_id TEXT NOT NULL DEFAULT "",
      status TEXT NOT NULL DEFAULT "",
      source TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL DEFAULT ""
    )`);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('c-proj', 'Alpha Chat', '[]', 'proj-alpha', 'CASCADE_RUN_STATUS_IDLE', 'desktop', '', 0, 0, 0, new Date().toISOString());
    db.close();

    const meta = readConversationDbMetadata([dbPath], { homeDir });
    assert.equal(meta.get('c-proj')?.workspacePath, realWsA);
    assert.equal(meta.get('c-proj')?.projectId, 'proj-alpha');
  } finally {
    await new Promise((r) => rpcServer.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.8.1: git-diff reports totalFilesChanged/filesTruncated and share-wechat forwards custom messageText', async () => {
  const root = makeTmpDir('ag-v081-diff-share-');
  const homeDir = path.join(root, 'home');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const wsDir = path.join(homeDir, 'repo');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: wsDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: wsDir });
  fs.writeFileSync(path.join(wsDir, 'a.txt'), '1\n');
  fs.writeFileSync(path.join(wsDir, 'b.txt'), '1\n');
  fs.writeFileSync(path.join(wsDir, 'c.txt'), '1\n');
  execFileSync('git', ['add', '.'], { cwd: wsDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir });
  fs.writeFileSync(path.join(wsDir, 'a.txt'), '2\n');
  fs.writeFileSync(path.join(wsDir, 'b.txt'), '2\n');
  fs.writeFileSync(path.join(wsDir, 'c.txt'), '2\n');

  const diff = await collectWorkspaceGitDiff(wsDir, { homeDir, maxFiles: 2 });
  assert.equal(diff.summary.filesChanged, 2);
  assert.equal(diff.summary.totalFilesChanged, 3);
  assert.equal(diff.summary.filesTruncated, true);

  // Mock dsh-wechat to record exact sent text
  const outLog = path.join(root, 'wechat-sent.json');
  const mockWechat = path.join(root, 'mock-dsh-wechat.mjs');
  fs.writeFileSync(mockWechat, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(outLog)}, JSON.stringify(process.argv.slice(2)));
`, { mode: 0o755 });

  const sid = 'sess-share-msg';
  writeTranscript(brainDir, sid, [
    { step_index: 0, type: 'USER_INPUT', content: 'hi', created_at: new Date().toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Session summary text', created_at: new Date().toISOString() },
  ]);

  const prevBin = process.env.AG_MOBILE_WECHAT_BIN;
  process.env.AG_MOBILE_WECHAT_BIN = mockWechat;
  const agyBin = makeMockAgySlowBinary(root);
  const srv = await startBridgeServer({
    stateDir,
    port: 0,
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [],
    agyBin,
    enableBonjour: false,
    enableWatch: false,
  });

  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const headers = { Authorization: `Bearer ${srv.config.bearerToken}`, 'Content-Type': 'application/json' };

    const r1 = await fetch(`${base}/api/sessions/${sid}/share-wechat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messageText: 'Exact single bubble' }),
    });
    assert.equal(r1.status, 200);
    const sent1 = JSON.parse(fs.readFileSync(outLog, 'utf8'));
    assert.equal(sent1[0], 'send');
    assert.ok(sent1[1].includes('Exact single bubble'));
    assert.ok(!sent1[1].includes('Session summary text'));

    const r2 = await fetch(`${base}/api/sessions/${sid}/share-wechat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.config.bearerToken}` },
    });
    assert.equal(r2.status, 200);
    const sent2 = JSON.parse(fs.readFileSync(outLog, 'utf8'));
    assert.equal(sent2[0], 'send');
    assert.ok(sent2[1].includes('Session summary text'));
  } finally {
    if (prevBin === undefined) delete process.env.AG_MOBILE_WECHAT_BIN;
    else process.env.AG_MOBILE_WECHAT_BIN = prevBin;
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.8.2: parseAnnotationPbtxt, collectOverview pinned retention & archived isolation, and POST /api/sessions/:id/annotations', async () => {
  const root = makeTmpDir('ag-v082-ann-');
  const homeDir = path.join(root, 'home');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const annotationsDir = path.join(homeDir, '.gemini', 'antigravity', 'annotations');
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(annotationsDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });

  // 1. Single-line space-separated pbtxt parsing including UTF-8 octal title
  const parsedAnn = parseAnnotationPbtxt(
    'title:"\\347\\275\\256\\351\\241\\266 \\"Test\\"" archived:true archival_status_timestamp:{seconds:1797690000} pinned:true plan_execute:true',
  );
  assert.equal(parsedAnn.isPinned, true);
  assert.equal(parsedAnn.isArchived, true);
  assert.equal(parsedAnn.title, '置顶 "Test"');

  const unpinnedAnn = parseAnnotationPbtxt('title:"Normal" pinned:false archived:false');
  assert.equal(unpinnedAnn.isPinned, false);
  assert.equal(unpinnedAnn.isArchived, false);
  assert.equal(unpinnedAnn.title, 'Normal');

  // 2. Partitioning: pinned old session kept even when limit=1; archived excluded from active totalCount & workspace counts
  const wsPath = path.join(homeDir, 'Repos', 'demo');
  fs.mkdirSync(wsPath, { recursive: true });
  const dbPath = path.join(homeDir, '.gemini', 'antigravity', 'conv-v082.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT "",
    workspace_uris TEXT NOT NULL DEFAULT "[]",
    status TEXT NOT NULL DEFAULT "",
    source TEXT NOT NULL DEFAULT "",
    parent_conversation_id TEXT NOT NULL DEFAULT "",
    nesting_depth INTEGER NOT NULL DEFAULT 0,
    not_fully_idle NUMERIC NOT NULL DEFAULT 0,
    killed NUMERIC NOT NULL DEFAULT 0,
    last_modified_time DATETIME NOT NULL DEFAULT ""
  )`);
  const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const wsJson = JSON.stringify([`file://${wsPath}`]);
  const nowIso = new Date().toISOString();
  ins.run('s-old-pin', 'Old Pinned DB', wsJson, 'CASCADE_RUN_STATUS_RUNNING', 'desktop', '', 0, 0, 0, nowIso);
  ins.run('s-new-1', 'Newest Normal', wsJson, 'CASCADE_RUN_STATUS_RUNNING', 'desktop', '', 0, 0, 0, nowIso);
  ins.run('s-new-2', 'Older Normal', wsJson, 'CASCADE_RUN_STATUS_IDLE', 'desktop', '', 0, 0, 0, '2026-12-18T00:00:00Z');
  ins.run('s-arch', 'Archived One', wsJson, 'CASCADE_RUN_STATUS_RUNNING', 'desktop', '', 0, 0, 0, nowIso);
  db.close();

  const makeChat = (id, mtimeMs) => {
    writeTranscript(brainDir, id, [
      { step_index: 0, type: 'USER_INPUT', content: `msg-${id}`, created_at: new Date(mtimeMs).toISOString() },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: `reply-${id}`, created_at: new Date(mtimeMs + 1000).toISOString() },
    ]);
    const p = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
  };
  makeChat('s-old-pin', Date.parse('2026-12-01T00:00:00Z'));
  makeChat('s-new-2', Date.parse('2026-12-18T00:00:00Z'));
  makeChat('s-new-1', Date.parse('2026-12-19T00:00:00Z'));
  makeChat('s-arch', Date.parse('2026-12-19T01:00:00Z'));

  fs.writeFileSync(path.join(annotationsDir, 's-old-pin.pbtxt'), 'title:"Custom Pin" pinned:true');
  fs.writeFileSync(path.join(annotationsDir, 's-arch.pbtxt'), 'archived:true pinned:true');

  const ov = collectOverview({
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [dbPath],
    annotationsDir,
    limit: 1,
  });
  assert.equal(ov.totalCount, 3); // s-old-pin, s-new-1, s-new-2 (s-arch excluded)
  assert.ok(ov.sessions.some((s) => s.id === 's-old-pin' && s.isPinned && !s.isArchived && s.title === 'Custom Pin'));
  assert.ok(ov.sessions.some((s) => s.id === 's-new-1' && !s.isPinned && !s.isArchived));
  assert.ok(ov.sessions.some((s) => s.id === 's-arch' && s.isArchived));
  assert.ok(!ov.sessions.some((s) => s.id === 's-new-2'));
  assert.equal(ov.sessions[0].id, 's-old-pin');
  assert.equal(ov.sessions[ov.sessions.length - 1].id, 's-arch');
  const demoWs = ov.workspaces.find((w) => w.name === 'demo');
  assert.equal(demoWs?.sessionCount, 2); // only s-old-pin & s-new-1 (archived excluded)

  const detail = getSessionDetail('s-old-pin', {
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [dbPath],
    annotationsDir,
  });
  assert.equal(detail.isPinned, true);
  assert.equal(detail.isArchived, false);
  assert.equal(detail.title, 'Custom Pin');

  // 3. POST /api/sessions/:id/annotations returns 503 when Desktop offline, then succeeds with UpdateConversation + x-antigravity-csrf-token
  const agyBin = makeMockAgySlowBinary(root);
  const srvOffline = await startBridgeServer({
    stateDir,
    port: 0,
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [dbPath],
    agyBin,
    enableBonjour: false,
    enableWatch: false,
  });
  try {
    const base = `http://127.0.0.1:${srvOffline.port}`;
    const headers = { Authorization: `Bearer ${srvOffline.config.bearerToken}`, 'Content-Type': 'application/json' };

    const bad = await fetch(`${base}/api/sessions/s-new-1/annotations`, {
      method: 'POST', headers, body: JSON.stringify({}),
    });
    assert.equal(bad.status, 400);

    const offline = await fetch(`${base}/api/sessions/s-new-1/annotations`, {
      method: 'POST', headers, body: JSON.stringify({ pinned: true }),
    });
    assert.equal(offline.status, 503);
  } finally {
    await srvOffline.stop();
  }

  let captured = null;
  const rpcServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        captured = {
          url: req.url,
          csrf: req.headers['x-antigravity-csrf-token'],
          codeiumCsrf: req.headers['x-codeium-csrf-token'],
          body,
        };
        res.end(JSON.stringify({
          conversation: {
            id: body.conversationId,
            annotations: { pinned: Boolean(body.annotations.pinned), archived: Boolean(body.annotations.archived) },
          },
        }));
        return;
      }
      res.end(JSON.stringify({ workspaceInfos: [] }));
    });
  });
  await new Promise((r) => rpcServer.listen(0, '127.0.0.1', r));
  const rpcPort = rpcServer.address().port;
  fs.writeFileSync(path.join(daemonDir, `hub_${rpcPort}.json`), JSON.stringify({
    pid: process.pid, httpPort: rpcPort, httpsPort: 0, lsVersion: '2.42.0', subclientType: 'hub', csrfToken: 'ann-csrf-123',
  }));

  const srvOnline = await startBridgeServer({
    stateDir,
    port: 0,
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [dbPath],
    agyBin,
    enableBonjour: false,
    enableWatch: false,
  });
  try {
    const base = `http://127.0.0.1:${srvOnline.port}`;
    const headers = { Authorization: `Bearer ${srvOnline.config.bearerToken}`, 'Content-Type': 'application/json' };
    const okRes = await fetch(`${base}/api/sessions/s-new-1/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pinned: true, archived: true }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.isPinned, true);
    assert.equal(okBody.isArchived, true);
    assert.equal(captured?.url, '/product.v1.ConversationService/UpdateConversation');
    assert.equal(captured?.csrf, 'ann-csrf-123');
    assert.equal(captured?.codeiumCsrf, 'ann-csrf-123');
    assert.deepEqual(captured?.body, {
      conversationId: 's-new-1',
      annotations: { pinned: true, archived: true },
    });
  } finally {
    await srvOnline.stop();
    await new Promise((r) => rpcServer.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
