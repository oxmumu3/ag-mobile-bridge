import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  MAX_INLINE_ACP_MEDIA_BYTES,
  normalizeAdditionalDirectories,
  rewriteInboundAcpMessage,
} from '../lib/acp-hub.mjs';
import {
  parseAgyConversationsListOutput,
  parseAgyMcpListOutput,
  parseAgyPluginListJson,
  validateSafeCustomizationName,
} from '../lib/cli-admin.mjs';
import { resolveDesktopLauncherApp } from '../lib/desktop-sync.mjs';
import { createPowerGuard } from '../lib/power-guard.mjs';
import {
  parseScutilHttpProxyUrl,
  resetProxyProbeCache,
  resolveIsolatedProxy,
} from '../lib/proxy.mjs';
import { BRIDGE_VERSION, startBridgeServer } from '../lib/server.mjs';
import {
  collectOverview,
  inferArtifactKind,
  parseAnnotationPbtxt,
} from '../lib/sessions.mjs';

function makeTmpDir(prefix = 'ag-v090-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscript(brainDir, sessionId, steps) {
  const logsDir = path.join(brainDir, sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const lines = steps.map((s) => JSON.stringify(s)).join('\n') + '\n';
  const filePath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, lines, 'utf8');
  return filePath;
}

function makeMockAgy164Binary(dir) {
  const scriptPath = path.join(dir, 'mock-agy-164.mjs');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('1.6.4\\n');
  process.exit(0);
}
if (args[0] === 'plugin' && args[1] === 'list') {
  process.stdout.write(JSON.stringify([
    { name: 'flutter', enabled: true, version: '1.2.0', source: 'marketplace', skills: ['a', 'b'], hooks: [] },
  ]));
  process.exit(0);
}
if (args[0] === 'plugin' && (args[1] === 'enable' || args[1] === 'disable')) {
  process.stdout.write('ok\\n');
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'list') {
  process.stdout.write('NAME          TYPE   STATUS\\ngemini-docs   http   enabled\\n');
  process.exit(0);
}
if (args[0] === 'mcp' && (args[1] === 'enable' || args[1] === 'disable')) {
  process.stdout.write('ok\\n');
  process.exit(0);
}
if (args[0] === 'server' && args[1] === 'status') {
  process.stdout.write('Shared server is running (pid 4321)\\n');
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'list') {
  process.stdout.write('Saved conversations: 1 (total 24.5 MB)\\nID                                    SIZE      MODIFIED           STATUS   TITLE\\n866a100a-b69d-4eb9-bd3d-c09525ebb90c  24.5 MB   2026-12-25 12:00   idle     Demo Task\\n');
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'compact') {
  process.stdout.write('Reclaimed 12.4 MB across 3 conversations\\n');
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'clean') {
  process.stdout.write('Deleted conversation\\n');
  process.exit(0);
}
if (args.includes('-p')) {
  process.stdout.write('Side check answer from CLI sandbox\\n');
  process.exit(0);
}
process.exit(0);
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test('v0.9.0 proxy: parseScutilHttpProxyUrl and resolveIsolatedProxy adopt working macOS system HTTP proxy instead of dead ephemeral mihomo', async () => {
  resetProxyProbeCache();
  const scutilOut = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}`;
  assert.equal(parseScutilHttpProxyUrl(scutilOut), 'http://127.0.0.1:7897');
  assert.equal(parseScutilHttpProxyUrl('<dictionary> {\n  HTTPEnable : 0\n}'), null);

  let spawnedEphemeral = false;
  const resolved = await resolveIsolatedProxy({
    env: {},
    findPids: async () => [],
    isSystemProxyEnabled: () => true,
    getSystemProxyUrl: () => 'http://127.0.0.1:7897',
    probeProxy: async (url) => ({ ok: url === 'http://127.0.0.1:7897', rttMs: 42 }),
    probeDirect: async () => ({ ok: false, error: 'blocked' }),
    hasEphemeralAssets: () => true,
    spawnEphemeral: async () => {
      spawnedEphemeral = true;
      throw new Error('should not spawn dead ephemeral mihomo');
    },
    bypassCache: true,
  });

  assert.equal(resolved.mode, 'system-http-proxy');
  assert.equal(resolved.proxyUrl, 'http://127.0.0.1:7897');
  assert.equal(spawnedEphemeral, false);
});

test('v0.9.0 desktop launcher: resolveDesktopLauncherApp prefers standard /Applications/Antigravity.app when no launcher mihomo is running', () => {
  if (process.platform !== 'darwin' || !fs.existsSync('/Applications/Antigravity.app')) {
    return;
  }
  const fakeHome = makeTmpDir('ag-v090-home-');
  const retiredWrapper = path.join(fakeHome, 'Applications', 'Antigravity 日本出口.app');
  fs.mkdirSync(retiredWrapper, { recursive: true });

  const resolvedInactiveWrapper = resolveDesktopLauncherApp({
    homeDir: fakeHome,
    detectDesktop: () => ({ running: true, pid: 123, appPath: '/Applications/Antigravity.app' }),
    hasActiveLauncherMihomo: () => false,
  });
  assert.equal(resolvedInactiveWrapper.appPath, '/Applications/Antigravity.app');
  assert.equal(resolvedInactiveWrapper.appName, 'Antigravity');
  assert.equal(resolvedInactiveWrapper.isCustomLauncher, false);

  const resolvedActiveWrapper = resolveDesktopLauncherApp({
    homeDir: fakeHome,
    detectDesktop: () => ({ running: true, pid: 456, appPath: retiredWrapper }),
    hasActiveLauncherMihomo: () => true,
  });
  assert.equal(resolvedActiveWrapper.appPath, retiredWrapper);
  assert.equal(resolvedActiveWrapper.isCustomLauncher, true);
});

test('v0.9.0 power guard: supervises caffeinate assertion across active turns and keepMacAwake toggle', () => {
  const events = [];
  let active = false;
  let keepAwake = false;

  const guard = createPowerGuard({
    platform: 'darwin',
    hasBinary: () => true,
    getKeepAwakeEnabled: () => keepAwake,
    hasActiveWork: () => active,
    spawnImpl: (bin, args) => {
      const proc = {
        pid: 9876,
        exitCode: null,
        killed: false,
        unref: () => {},
        on: () => {},
        kill: () => {
          proc.killed = true;
          events.push('kill');
        },
      };
      events.push(`${bin} ${args.join(' ')}`);
      return proc;
    },
  });

  guard.sync();
  assert.equal(guard.getStatus().active, false);

  active = true;
  guard.sync();
  assert.equal(guard.getStatus().active, true);
  assert.equal(events.length, 1);
  assert.match(events[0], /^\/usr\/bin\/caffeinate -i -s -w \d+$/);

  active = false;
  keepAwake = true;
  guard.sync();
  assert.equal(guard.getStatus().active, true);
  assert.equal(events.length, 1);

  keepAwake = false;
  guard.sync();
  assert.equal(guard.getStatus().active, false);
  assert.equal(events.includes('kill'), true);
});

test('v0.9.0 multimodal 64 MiB budget, Office resource_link preservation, native media-only prompt, and additionalDirectories normalization', () => {
  assert.equal(MAX_INLINE_ACP_MEDIA_BYTES, 64 * 1024 * 1024);
  assert.equal(inferArtifactKind('report.xlsx'), 'document');
  assert.equal(inferArtifactKind('deck.pptx'), 'document');
  assert.equal(inferArtifactKind('spec.docx'), 'document');

  const root = makeTmpDir('ag-v090-media-');
  const uploadsRoot = path.join(root, 'uploads');
  fs.mkdirSync(uploadsRoot, { recursive: true });
  const oldPdf = path.join(uploadsRoot, 'old.pdf');
  const newPdf = path.join(uploadsRoot, 'new.pdf');
  const sheetXlsx = path.join(uploadsRoot, 'budget.xlsx');
  fs.writeFileSync(oldPdf, Buffer.alloc(12, 0x41));
  fs.writeFileSync(newPdf, Buffer.alloc(12, 0x42));
  fs.writeFileSync(sheetXlsx, Buffer.from('PK-xlsx-mock'));

  // Media-only prompt (no text block) with agy 1.6.4 allowMediaOnlyPrompts=true & newest-first totalBudgetBytes=16
  const rawLine = JSON.stringify({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/prompt',
    params: {
      sessionId: 'sess-1',
      prompt: [
        { type: 'resource_link', uri: `file://${oldPdf}`, name: 'old.pdf', mimeType: 'application/pdf' },
        { type: 'resource_link', uri: `file://${newPdf}`, name: 'new.pdf', mimeType: 'application/pdf' },
        {
          type: 'resource_link',
          uri: `file://${sheetXlsx}`,
          name: 'budget.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
      ],
    },
  });

  const rewritten164 = JSON.parse(rewriteInboundAcpMessage(rawLine, {
    stateDir: root,
    enableMultimodalResources: true,
    embedded: true,
    allowMediaOnlyPrompts: true,
    maxMediaBytes: 32,
    totalBudgetBytes: 16,
  }));
  const blocks = rewritten164.params.prompt;
  // No synthetic English fallback text prepended when allowMediaOnlyPrompts=true
  assert.equal(blocks.length, 3);
  // Oldest PDF exceeded remaining budget after newest PDF took 12/16 bytes -> stays resource_link
  assert.equal(blocks[0].type, 'resource_link');
  // Newest PDF hydrated inline!
  assert.equal(blocks[1].type, 'resource');
  // Office spreadsheet intentionally kept as resource_link so read_file SpreadsheetOptions works
  assert.equal(blocks[2].type, 'resource_link');

  // Legacy CLI (< 1.6.1) still gets fallback text block prepended automatically
  const rewrittenLegacy = JSON.parse(rewriteInboundAcpMessage(rawLine, {
    stateDir: root,
    enableMultimodalResources: true,
    embedded: true,
    allowMediaOnlyPrompts: false,
  }));
  assert.equal(rewrittenLegacy.params.prompt[0].type, 'text');

  const dirA = path.join(root, 'dir-a');
  const dirB = path.join(root, 'dir-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const normalizedDirs = normalizeAdditionalDirectories([dirA, dirB, dirA, 'relative/nope'], dirA);
  assert.deepEqual(normalizedDirs, [dirB]);
});

test('v0.9.0 annotations, unread/needsYou, headless session filtering, and cli-admin output parsers', () => {
  const parsedAnn = parseAnnotationPbtxt(`
    title: "China Direct Bridge"
    pinned: true
    marked_as_unread: true
    last_user_view_time {
      seconds: 1766600000
      nanos: 500000000
    }
  `);
  assert.equal(parsedAnn.title, 'China Direct Bridge');
  assert.equal(parsedAnn.isPinned, true);
  assert.equal(parsedAnn.markedAsUnread, true);
  assert.equal(parsedAnn.lastUserViewMs, 1766600000500);

  assert.equal(validateSafeCustomizationName('gemini-api_v2.1'), 'gemini-api_v2.1');
  assert.throws(() => validateSafeCustomizationName('../bad'));

  const plugins = parseAgyPluginListJson(JSON.stringify({
    plugins: [{ name: 'gdocs', enabled: false, version: '1.0.2', skills: ['gdocs'], hooks: [] }],
  }));
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].name, 'gdocs');
  assert.equal(plugins[0].enabled, false);
  assert.equal(plugins[0].skillsCount, 1);

  const mcps = parseAgyMcpListOutput('NAME          TYPE    STATUS\ndak-bigquery  stdio   enabled\nlegacy-srv    http    disabled\n');
  assert.equal(mcps.length, 2);
  assert.equal(mcps[0].enabled, true);
  assert.equal(mcps[1].enabled, false);

  const convs = parseAgyConversationsListOutput(
    'Saved conversations: 1 (total 48.2 MB)\nID                                    SIZE      MODIFIED           STATUS   TITLE\n866a100a-b69d-4eb9-bd3d-c09525ebb90c  48.2 MB   2026-12-25 12:00   idle     Release Prep\n',
  );
  assert.equal(convs.items.length, 1);
  assert.equal(convs.items[0].sizeText, '48.2 MB');

  // Headless session filtering in collectOverview
  const root = makeTmpDir('ag-v090-ov-');
  const homeDir = path.join(root, 'home');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const annotationsDir = path.join(homeDir, '.gemini', 'antigravity', 'annotations');
  const normalWs = path.join(homeDir, 'Repos', 'app');
  fs.mkdirSync(annotationsDir, { recursive: true });
  fs.mkdirSync(normalWs, { recursive: true });

  const dbPath = path.join(root, 'summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT "",
    workspace_uris TEXT NOT NULL DEFAULT "[]",
    project_id TEXT NOT NULL DEFAULT "",
    status TEXT NOT NULL DEFAULT "",
    source INTEGER NOT NULL DEFAULT 17,
    agent_name TEXT NOT NULL DEFAULT "",
    parent_conversation_id TEXT NOT NULL DEFAULT "",
    nesting_depth INTEGER NOT NULL DEFAULT 0,
    not_fully_idle INTEGER NOT NULL DEFAULT 0,
    killed INTEGER NOT NULL DEFAULT 0,
    non_top_level INTEGER NOT NULL DEFAULT 0,
    has_waiting_steps INTEGER NOT NULL DEFAULT 0,
    last_modified_time DATETIME NOT NULL DEFAULT ""
  )`);
  const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const nowIso = '2026-12-25T04:00:00Z';
  ins.run('s-normal', 'Normal App Task', JSON.stringify([`file://${normalWs}`]), '', 'CASCADE_RUN_STATUS_IDLE', 17, 'desktop', '', 0, 0, 0, 0, 0, nowIso);
  ins.run('s-headless', 'Quick -p Check', JSON.stringify(['file:///tmp/ephemeral-job']), '', 'CASCADE_RUN_STATUS_IDLE', 17, 'cli', '', 0, 0, 0, 0, 0, nowIso);
  db.close();

  writeTranscript(brainDir, 's-normal', [
    { step_index: 0, type: 'USER_INPUT', content: 'Build v0.9.0', created_at: nowIso },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done', created_at: nowIso },
  ]);
  writeTranscript(brainDir, 's-headless', [
    { step_index: 0, type: 'USER_INPUT', content: 'ping', created_at: nowIso },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'pong', created_at: nowIso },
  ]);
  fs.writeFileSync(path.join(annotationsDir, 's-normal.pbtxt'), 'marked_as_unread: true\n');

  const ovHidden = collectOverview({
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [dbPath],
    annotationsDir,
    showHeadlessSessions: false,
  });
  assert.equal(ovHidden.sessions.length, 1);
  assert.equal(ovHidden.sessions[0].id, 's-normal');
  assert.equal(ovHidden.sessions[0].isUnread, true);

  const ovShown = collectOverview({
    homeDir,
    brainRoots: [{ surface: 'desktop', dir: brainDir }],
    dbPaths: [dbPath],
    annotationsDir,
    showHeadlessSessions: true,
  });
  assert.equal(ovShown.sessions.length, 2);
});

test('v0.9.0 server HTTP integration: desktop_rpc capability parity, CLI 1.6.4 admin routes, /btw, additional-dirs, delete, and Office upload', async () => {
  assert.equal(BRIDGE_VERSION, '0.9.0');
  const root = makeTmpDir('ag-v090-srv-');
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const wsPrimary = path.join(homeDir, 'Repos', 'primary');
  const wsExtra = path.join(homeDir, 'Repos', 'extra-lib');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(wsPrimary, { recursive: true });
  fs.mkdirSync(wsExtra, { recursive: true });

  const sessionId = '866a100a-b69d-4eb9-bd3d-c09525ebb90c';
  writeTranscript(brainDir, sessionId, [
    { step_index: 0, type: 'USER_INPUT', content: 'Hello', created_at: '2026-12-25T04:00:00Z' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'World', created_at: '2026-12-25T04:00:02Z' },
  ]);

  let deletedIds = [];
  let sideMessageSent = false;
  const rpcServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetWorkspaceInfos') {
        res.end(JSON.stringify({ workspaceInfos: [{ workspaceUri: `file://${wsPrimary}` }] }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(JSON.stringify({
          clientModelConfigs: [
            { label: 'Gemini Helium (High)', modelOrAlias: { model: 'MODEL_HELIUM_HIGH' } },
            { label: 'Gemini Hydrogen (High)', modelOrAlias: { model: 'MODEL_HYDROGEN_HIGH' } },
          ],
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/StartCascade') {
        sideMessageSent = false;
        res.end(JSON.stringify({ cascadeId: 'ephemeral-btw-1' }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        sideMessageSent = true;
        res.end(JSON.stringify({}));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
        res.end(JSON.stringify({
          trajectorySummaries: {
            'ephemeral-btw-1': {
              trajectoryId: 'traj-btw-1',
              status: 'CASCADE_RUN_STATUS_IDLE',
            },
          },
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps') {
        res.end(JSON.stringify({
          steps: sideMessageSent
            ? [
                { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'btw' } },
                { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { modifiedResponse: 'Port is 58470.' } },
              ]
            : [],
        }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/DeleteConversation') {
        deletedIds.push(body.conversationId);
        res.end(JSON.stringify({}));
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        res.end(JSON.stringify({
          conversation: { id: body.conversationId, annotations: body.annotations || {} },
        }));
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
    lsVersion: '2.43.1',
    subclientType: 'hub',
    csrfToken: 'v090-csrf',
  }));

  const agyBin = makeMockAgy164Binary(root);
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
    const headers = {
      Authorization: `Bearer ${srv.config.bearerToken}`,
      'Content-Type': 'application/json',
    };

    // 1. /api/health reports full capabilities under desktop_rpc
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.version, '0.9.0');
    assert.equal(health.activeEngine, 'desktop_rpc');
    assert.equal(health.supportsFork, true);
    assert.equal(health.supportsAudioPrompt, true);
    assert.equal(health.supportsMultimodalResources, true);
    assert.equal(health.supportsAdditionalDirectories, true);
    assert.equal(health.supportsSideQuestion, true);

    // 2. CLI customizations & storage endpoints
    const cust = await (await fetch(`${base}/api/cli/customizations`, { headers })).json();
    assert.equal(cust.ok, true);
    assert.equal(cust.plugins[0].name, 'flutter');
    assert.equal(cust.mcpServers[0].name, 'gemini-docs');

    const storage = await (await fetch(`${base}/api/cli/conversations-storage`, { headers })).json();
    assert.equal(storage.ok, true);
    assert.equal(storage.items[0].shortId, '866a100a');

    // 3. Additional directories endpoint
    const dirsRes = await (await fetch(`${base}/api/sessions/${sessionId}/additional-dirs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ directories: [wsExtra] }),
    })).json();
    assert.equal(dirsRes.ok, true);
    assert.deepEqual(dirsRes.additionalWorkspacePaths, [fs.realpathSync(wsExtra)]);

    // 4. /btw ephemeral side question auto-cleans up temporary conversation
    const btwRes = await (await fetch(`${base}/api/sessions/${sessionId}/btw`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: 'Which port?' }),
    })).json();
    assert.equal(btwRes.ok, true);
    assert.match(btwRes.answer, /58470/);
    assert.ok(deletedIds.includes('ephemeral-btw-1'));

    // 5. Office .xlsx upload succeeds with document kind
    const uploadRes = await (await fetch(`${base}/api/uploads?sessionId=${sessionId}&filename=metrics.xlsx`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${srv.config.bearerToken}`,
        'x-upload-mime-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      body: Buffer.from('PK-xlsx-data'),
    })).json();
    assert.equal(uploadRes.ok, true);
    assert.equal(uploadRes.upload.kind, 'document');

    // 6. DELETE /api/sessions/:id
    const delRes = await (await fetch(`${base}/api/sessions/${sessionId}`, {
      method: 'DELETE',
      headers,
    })).json();
    assert.equal(delRes.ok, true);
    assert.ok(deletedIds.includes(sessionId));
  } finally {
    await srv.stop();
    await new Promise((r) => rpcServer.close(r));
  }
});
