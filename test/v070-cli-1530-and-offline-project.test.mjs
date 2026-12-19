import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  createAcpSessionManager,
  extractAndStripClientMessageId,
  extractTurnUsagePayload,
  matchModelConfigOption,
  parseModelLabelWithEffort,
  resolveDesktopDefaultModel,
} from '../lib/acp-hub.mjs';
import { loadOrCreateConfig, updateBridgeSettings } from '../lib/config.mjs';
import {
  discoverUnattributedCliSessions,
  inspectTrajectoryDbStats,
  promoteConversationForDesktop,
  promoteConversationForDesktopOffline,
} from '../lib/desktop-sync.mjs';
import { checkAgyAuthStatus, parseAgyModelsOutput, parseAgyUsageOutput } from '../lib/usage.mjs';

function makeTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v070-test-'));
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const agDir = path.join(homeDir, '.gemini', 'antigravity');
  const projectsDir = path.join(homeDir, '.gemini', 'config', 'projects');
  const wsAgent = path.join(homeDir, 'Workspace', 'MyProject');
  fs.mkdirSync(path.join(agDir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(agDir, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(agDir, 'brain'), { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(wsAgent, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const projectId = 'c80aac21-c8ac-421b-a3c0-f83169d6d106';
  fs.writeFileSync(
    path.join(projectsDir, `${projectId}.json`),
    JSON.stringify({
      id: projectId,
      name: 'MyProject',
      isWorkspaceOnly: false,
      projectResources: {
        resources: [{ folderUri: `file://${wsAgent}` }],
      },
    }),
  );
  fs.writeFileSync(
    path.join(projectsDir, 'default-cli-project.json'),
    JSON.stringify({ id: 'default-cli-project', name: 'CLI Project', projectResources: {} }),
  );
  return { root, homeDir, stateDir, agDir, projectsDir, wsAgent, projectId };
}

test('offline project attribution refuses live desktop and succeeds safely when offline', () => {
  const fx = makeTempFixture();
  try {
    const convId = '11111111-2222-3333-4444-555555555555';
    const convDbPath = path.join(fx.agDir, 'conversations', `${convId}.db`);
    const cdb = new DatabaseSync(convDbPath);
    cdb.exec(`
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, version INTEGER, source INTEGER);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);
    `);
    cdb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('t-1', convId, 4, 17);
    cdb.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', Buffer.alloc(0));
    for (let i = 0; i <= 4; i += 1) {
      cdb.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(i, 1, 3);
    }
    cdb.close();

    const sumDbPath = path.join(fx.agDir, 'conversation_summaries.db');
    const sdb = new DatabaseSync(sumDbPath);
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        project_id TEXT,
        source TEXT,
        workspace_uris TEXT,
        last_modified_time TEXT
      );
    `);
    sdb.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      convId,
      '',
      'default-cli-project',
      '17',
      JSON.stringify(['file:///', `file://${fx.wsAgent}`]),
      new Date().toISOString(),
    );
    sdb.close();

    // 1. Legacy helper stays strictly read-only
    assert.equal(promoteConversationForDesktop().ok, false);

    // 2. Offline helper refuses without offlineVerified
    const blockedNoFlag = promoteConversationForDesktopOffline(convId, {
      homeDir: fx.homeDir,
      workspacePath: fx.wsAgent,
      offlineVerified: false,
      detectDesktop: () => ({ running: false }),
    });
    assert.equal(blockedNoFlag.ok, false);

    // 3. Offline helper refuses if Desktop is still running
    const blockedRunning = promoteConversationForDesktopOffline(convId, {
      homeDir: fx.homeDir,
      workspacePath: fx.wsAgent,
      offlineVerified: true,
      detectDesktop: () => ({ running: true }),
    });
    assert.equal(blockedRunning.ok, false);

    // 4. Discovery finds the unattributed CLI session
    const discovered = discoverUnattributedCliSessions({ homeDir: fx.homeDir });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].conversationId, convId);
    assert.equal(discovered[0].projectId, fx.projectId);

    // 5. Offline helper succeeds when verified stopped
    const okRes = promoteConversationForDesktopOffline(convId, {
      homeDir: fx.homeDir,
      workspacePath: fx.wsAgent,
      prompt: '<USER_REQUEST>\n帮我检查一下工作区同步\n</USER_REQUEST>',
      offlineVerified: true,
      detectDesktop: () => ({ running: false }),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.projectId, fx.projectId);
    assert.equal(okRes.patchedDb, true);
    assert.equal(okRes.patchedSummary, true);
    assert.equal(okRes.patchedAnnotation, true);

    const stats = inspectTrajectoryDbStats(convDbPath);
    assert.equal(stats.source, 1);
    assert.equal(stats.stepCount, 5);
    assert.equal(stats.maxIdx, 4);

    const checkCdb = new DatabaseSync(convDbPath, { open: true, readOnly: true });
    const blob = checkCdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    checkCdb.close();
    assert.ok(Buffer.from(blob.data).includes(Buffer.from(fx.projectId, 'utf8')));

    const checkSdb = new DatabaseSync(sumDbPath, { open: true, readOnly: true });
    const row = checkSdb.prepare('SELECT title, project_id, source, workspace_uris FROM conversation_summaries WHERE conversation_id = ?').get(convId);
    checkSdb.close();
    assert.equal(row.project_id, fx.projectId);
    assert.equal(row.source, '');
    assert.equal(row.title, '帮我检查一下工作区同步');
    assert.deepEqual(JSON.parse(row.workspace_uris), [`file://${fx.wsAgent}`]);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('model label parsing, desktop default resolution, and config persistence work cleanly', () => {
  const fx = makeTempFixture();
  try {
    assert.deepEqual(parseModelLabelWithEffort('Orchestrator (Neon)'), {
      rawName: 'Orchestrator (Neon)',
      baseName: 'Orchestrator (Neon)',
      thoughtLevel: '',
    });
    assert.deepEqual(parseModelLabelWithEffort('Gemini 4 Neon (XHigh)'), {
      rawName: 'Gemini 4 Neon (XHigh)',
      baseName: 'Gemini 4 Neon',
      thoughtLevel: 'xhigh',
    });

    const configOptions = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ];

    const m1 = matchModelConfigOption(configOptions, 'Orchestrator (Neon)');
    assert.equal(m1.modelValue, 'gemini-pro-orchestrator-neon');
    assert.equal(m1.thoughtLevel, '');

    const m2 = matchModelConfigOption(configOptions, 'Gemini 4 Neon (XHigh)');
    assert.equal(m2.modelValue, 'gemini-4-neon');
    assert.equal(m2.thoughtLevel, 'xhigh');

    // Desktop transcript lookup
    const deskId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const sumDbPath = path.join(fx.agDir, 'conversation_summaries.db');
    const sdb = new DatabaseSync(sumDbPath);
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        project_id TEXT,
        last_modified_time TEXT
      );
    `);
    sdb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
      deskId,
      fx.projectId,
      new Date().toISOString(),
    );
    sdb.close();
    const logDir = path.join(fx.agDir, 'brain', deskId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'The user changed setting `Model Selection` from None to Orchestrator (Neon). No need to comment.',
      }) + '\n',
    );

    const resolved = resolveDesktopDefaultModel({ homeDir: fx.homeDir, cacheTtlMs: 0 });
    assert.equal(resolved?.rawName, 'Orchestrator (Neon)');

    // Config persistence for defaultModel
    loadOrCreateConfig({ stateDir: fx.stateDir });
    const updated = updateBridgeSettings(fx.stateDir, {
      defaultModel: 'gemini-pro-orchestrator-neon',
      defaultThoughtLevel: 'xhigh',
    });
    assert.equal(updated.defaultModel, 'gemini-pro-orchestrator-neon');
    assert.equal(updated.defaultThoughtLevel, 'xhigh');
    const reset = updateBridgeSettings(fx.stateDir, { defaultModel: 'auto', defaultThoughtLevel: 'auto' });
    assert.equal(reset.defaultModel, '');
    assert.equal(reset.defaultThoughtLevel, '');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('usage parser handles 1.5.28+ omitted remaining_fraction, counted buckets, models list, and auth status', async () => {
  const payload = parseAgyUsageOutput(JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: 'Shared Pool',
            buckets: [
              { id: 'b1', name: 'Unavailable Bucket', window: '5h' },
              { id: 'b2', name: 'Counted Bucket', window: 'daily', remaining_amount: 7 },
              { id: 'b3', name: 'Normal Bucket', window: 'weekly', remaining_fraction: 0.65 },
            ],
          },
        ],
      },
    },
  }), { agyVersion: '1.5.30' });

  assert.equal(payload.supported, true);
  assert.equal(payload.items[0].unavailable, true);
  assert.equal(payload.items[0].remainingPercent, -1);
  assert.equal(payload.items[0].status, 'unknown');
  assert.equal(payload.items[1].remainingAmount, 7);
  assert.equal(payload.items[1].remainingPercent, -1);
  assert.equal(payload.items[1].usedText, '7 remaining');
  assert.equal(payload.items[2].remainingPercent, 65);
  assert.equal(payload.summaryText, '7d 65%');

  const models = parseAgyModelsOutput([
    'gemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
    'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
    'claude-opus-5-5-high           Claude Opus 5.5 (High)',
  ].join('\n'));
  assert.deepEqual(models, [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ]);

  const okAuth = await checkAgyAuthStatus('mock-agy-ok', {
    force: true,
    execFileImpl: (_bin, _args, _opts, cb) => cb(null, 'Signed in\n', ''),
  });
  assert.equal(okAuth.supported, true);
  assert.equal(okAuth.authenticated, true);

  const badAuth = await checkAgyAuthStatus('mock-agy-bad', {
    force: true,
    execFileImpl: (_bin, _args, _opts, cb) => {
      const e = new Error('exit 1');
      e.code = 1;
      cb(e, '', 'Not signed in');
    },
  });
  assert.equal(badAuth.supported, true);
  assert.equal(badAuth.authenticated, false);
});

test('acp-hub applies default model on session/new, supports mid-turn steering, and captures turnUsage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v070-acp-'));
  const mockBin = path.join(dir, 'mock-agy.mjs');
  fs.writeFileSync(mockBin, `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let activePromptId = null;
let setConfigs = [];
const makeOptions = (modelVal) => ([
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: modelVal,
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ],
  },
]);
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Mock ACP', version: '1.5.30' },
        agentCapabilities: {
          sessionCapabilities: { fork: {}, close: {}, resume: {}, load: {} },
          _meta: { antigravity: { autoReview: true, turnUsage: true } },
        },
      },
    }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-orch-1',
        cwd: msg.params.cwd,
        models: { currentModelId: 'gemini-4-neon-high' },
        configOptions: makeOptions('gemini-4-neon'),
      },
    }));
  } else if (msg.method === 'session/set_config_option') {
    setConfigs.push(msg.params);
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: makeOptions(msg.params.value) },
    }));
  } else if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text === 'LONG_TURN') {
      activePromptId = msg.id;
      setTimeout(() => {
        console.log(JSON.stringify({
          jsonrpc: '2.0',
          id: activePromptId,
          result: {
            stopReason: 'end_turn',
            _meta: { antigravity: { turnUsage: { inputTokens: 1200, outputTokens: 340, usedPercentage: 18, contextWindowSize: 1000000 } } },
          },
        }));
      }, 220);
    } else if (text === 'STEER_NOW') {
      // Ensure bridge stripped _meta.steer before forwarding
      const hasSteerMeta = Boolean(msg.params?._meta?.steer);
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: hasSteerMeta ? 'leaked_steer_meta' : 'steered' },
      }));
    }
  } else if (msg.method === 'session/close') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  }
});
`, { mode: 0o755 });

  const stripped = extractAndStripClientMessageId({
    sessionId: 's1',
    prompt: [{ type: 'text', text: 'hi' }],
    _meta: { clientMessageId: 'cid-1', steer: true },
  });
  assert.equal(stripped.clientMessageId, 'cid-1');
  assert.equal(stripped.steer, true);
  assert.equal(stripped.forwardParams._meta, undefined);

  assert.equal(
    extractTurnUsagePayload({ _meta: { antigravity: { turnUsage: { inputTokens: 500, outputTokens: 100, usedPercentage: 12 } } } }).contextUsedPercent,
    12,
  );

  const mgr = createAcpSessionManager({
    agyBin: mockBin,
    stateDir: dir,
    homeDir: dir,
    getDefaultModel: () => 'gemini-pro-orchestrator-neon',
  });

  const sent = [];
  const listeners = new Map();
  const peer = {
    closed: false,
    on(ev, fn) { listeners.set(ev, fn); },
    sendText(t) { sent.push(JSON.parse(t)); },
  };
  const detach = mgr.attachPeer(peer, { appDataDir: 'antigravity' });
  const deliver = (obj) => listeners.get('text')?.(JSON.stringify(obj));
  const waitForId = async (id, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = sent.find((m) => m.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for response id=${id}`);
  };

  try {
    deliver({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    await waitForId(1);

    deliver({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } });
    const newResp = await waitForId(2);
    const modelOpt = newResp.result.configOptions.find((o) => o.id === 'model');
    assert.equal(modelOpt.currentValue, 'gemini-pro-orchestrator-neon');
    assert.equal(newResp.result.models.currentModelId, 'gemini-pro-orchestrator-neon');
    assert.equal(mgr.getCapabilitiesSummary().supportsTurnUsage, true);
    assert.equal(mgr.getCapabilitiesSummary().supportsSteer, true);

    // Start long prompt
    deliver({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: 'sess-orch-1', prompt: [{ type: 'text', text: 'LONG_TURN' }], _meta: { clientMessageId: 'turn-1' } },
    });
    await new Promise((r) => setTimeout(r, 40));

    // Normal concurrent prompt without steer still gets rejected
    deliver({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId: 'sess-orch-1', prompt: [{ type: 'text', text: 'CONFLICT' }], _meta: { clientMessageId: 'turn-2' } },
    });
    const conflictResp = await waitForId(4);
    assert.ok(conflictResp.error);
    assert.match(conflictResp.error.message, /already running/i);

    // Mid-turn steering with _meta.steer = true succeeds cleanly
    deliver({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: 'sess-orch-1', prompt: [{ type: 'text', text: 'STEER_NOW' }], _meta: { clientMessageId: 'steer-1', steer: true } },
    });
    const steerResp = await waitForId(5);
    assert.equal(steerResp.error, undefined);
    assert.equal(steerResp.result.stopReason, 'steered');

    // Main turn finishes and records turnUsage
    const longResp = await waitForId(3);
    assert.equal(longResp.result.stopReason, 'end_turn');
    const st = mgr.getSessionStates()['sess-orch-1'];
    assert.equal(st.lastTurnUsage.inputTokens, 1200);
    assert.equal(st.lastTurnUsage.outputTokens, 340);
    assert.equal(st.lastTurnUsage.contextUsedPercent, 18);
  } finally {
    detach();
    await mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
