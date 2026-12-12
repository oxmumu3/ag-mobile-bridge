import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  createAcpSessionManager,
  hasActiveSqliteBackgroundSteps,
  parseActiveBackgroundChildrenFromPs,
} from '../lib/acp-hub.mjs';

function makeMockAgyScript(dir) {
  const scriptPath = path.join(dir, 'mock-agy-bg.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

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
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } }) + '\\n');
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
    close() {
      this.closed = true;
      this.emit('close');
    },
  };
}

function createConvDb(homeDir, appDataDir, sessionId, statuses) {
  const dir = path.join(homeDir, '.gemini', appDataDir, 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, `${sessionId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);');
  db.exec('DELETE FROM steps;');
  const stmt = db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)');
  statuses.forEach((status, idx) => stmt.run(idx + 1, 132, status));
  db.close();
  return dbPath;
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

test('parseActiveBackgroundChildrenFromPs ignores idle MCP children and detects PTY/non-MCP background jobs', () => {
  const idlePs = [
    '58727 45658 45658 ?? S /Users/user/.local/bin/agy acp --app-data-dir antigravity',
    '58729 58727 45658 ?? S /opt/homebrew/bin/node /Users/user/dot-iphone-mcp.mjs',
    '58730 58727 45658 ?? S /Users/user/.local/bin/mcp-email-server stdio',
    '58731 58727 45658 ?? S node mcp/bin/mcp_proxy_bundle.cjs https://bigquery.googleapis.com/mcp',
    '58732 58727 58732 ?? Z <defunct>',
  ].join('\n');

  const idleRes = parseActiveBackgroundChildrenFromPs(idlePs, 58727);
  assert.equal(idleRes.active, false);
  assert.equal(idleRes.children.length, 0);

  const busyPtyPs = `${idlePs}\n58923 58727 58923 s002 Ss+ bash /tmp/render-master.sh --ratio 3x4`;
  const ptyRes = parseActiveBackgroundChildrenFromPs(busyPtyPs, 58727);
  assert.equal(ptyRes.active, true);
  assert.equal(ptyRes.children[0].pid, 58923);
  assert.equal(ptyRes.children[0].tty, 's002');

  const busyPgidPs = `${idlePs}\n58999 58727 58999 ?? SN python3 /tmp/run_workflow.py`;
  const pgidRes = parseActiveBackgroundChildrenFromPs(busyPgidPs, 58727);
  assert.equal(pgidRes.active, true);
  assert.equal(pgidRes.children[0].pid, 58999);
});

test('hasActiveSqliteBackgroundSteps detects fresh running steps and ignores done/canceled/stale DBs', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bg-sqlite-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

  const now = Date.now();
  createConvDb(fakeHome, 'antigravity', 'sess-running', [3, 2, 3]);
  assert.equal(
    hasActiveSqliteBackgroundSteps({ homeDir: fakeHome, appDataDir: 'antigravity', sessionId: 'sess-running', sinceMs: now - 1000 }).active,
    true,
  );

  createConvDb(fakeHome, 'antigravity', 'sess-done', [3, 6, 3]);
  assert.equal(
    hasActiveSqliteBackgroundSteps({ homeDir: fakeHome, appDataDir: 'antigravity', sessionId: 'sess-done', sinceMs: now - 1000 }).active,
    false,
  );

  const stalePath = createConvDb(fakeHome, 'antigravity', 'sess-stale', [2]);
  const oldSec = Math.floor((now - 3600_000) / 1000);
  fs.utimesSync(stalePath, oldSec, oldSec);
  const staleRes = hasActiveSqliteBackgroundSteps({
    homeDir: fakeHome,
    appDataDir: 'antigravity',
    sessionId: 'sess-stale',
    sinceMs: now,
  });
  assert.equal(staleRes.active, false);
  assert.equal(staleRes.stale, true);
});

test('acp-hub protects workers with active background tasks from idle_ttl, lru_idle_evict, and terminateIdleWorkers, then recycles cleanly once done', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bg-protect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeHome = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const scriptPath = makeMockAgyScript(root);

  const mgr = createAcpSessionManager({
    agyBin: scriptPath,
    stateDir,
    homeDir: fakeHome,
    idleTtlMs: 140,
    maxIdleSessionWorkers: 1,
  });
  t.after(() => mgr.shutdown());

  // 1. Load Session A, run prompt_done, leave SQLite background task (status=2) running, then disconnect WS.
  const peerA = makeFakePeer();
  mgr.attachPeer(peerA, { appDataDir: 'antigravity' });
  peerA.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await waitReply(peerA, 1);
  peerA.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'sess-bg-a', cwd: root } }));
  await waitReply(peerA, 2);
  peerA.emit('text', JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess-bg-a', prompt: [{ type: 'text', text: 'render video' }] } }));
  await waitReply(peerA, 3);

  // Simulate background task still active after prompt_done
  createConvDb(fakeHome, 'antigravity', 'sess-bg-a', [3, 2, 3]);
  peerA.close();

  // Wait > 2x idleTtlMs: Session A MUST survive idle_ttl
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(mgr.getActiveWorkerSessionIds().has('sess-bg-a'), 'Session A with active background task must survive idle_ttl');

  const statsBusy = mgr.getRuntimeStats();
  assert.equal(statsBusy.inFlightCount, 0);
  assert.equal(statsBusy.backgroundTaskCount, 1);
  assert.deepEqual(statsBusy.backgroundSessionIds, ['sess-bg-a']);
  assert.equal(statsBusy.busyCount, 1);

  // 2. Open two truly idle sessions B and C to trigger maxIdleSessionWorkers=1 LRU eviction:
  // Session A MUST NOT be evicted!
  for (const [idx, sid] of [['10', 'sess-idle-b'], ['20', 'sess-idle-c']]) {
    const p = makeFakePeer();
    mgr.attachPeer(p, { appDataDir: 'antigravity' });
    p.emit('text', JSON.stringify({ jsonrpc: '2.0', id: Number(idx), method: 'initialize', params: { protocolVersion: 1 } }));
    await waitReply(p, Number(idx));
    p.emit('text', JSON.stringify({ jsonrpc: '2.0', id: Number(idx) + 1, method: 'session/load', params: { sessionId: sid, cwd: root } }));
    await waitReply(p, Number(idx) + 1);
    p.close();
  }
  assert.ok(mgr.getActiveWorkerSessionIds().has('sess-bg-a'), 'Session A with active background task must survive lru_idle_evict');

  // 3. terminateIdleWorkers() (desktop sync flush) MUST also keep Session A alive
  await mgr.terminateIdleWorkers();
  assert.ok(mgr.getActiveWorkerSessionIds().has('sess-bg-a'), 'Session A with active background task must survive terminateIdleWorkers');

  // Audit log should record idle_ttl_deferred for sess-bg-a
  const auditPath = path.join(stateDir, 'logs', 'acp-audit.log');
  const auditText = fs.readFileSync(auditPath, 'utf8');
  assert.match(auditText, /"event":"idle_ttl_deferred".*"sessionId":"sess-bg-a"/);

  // 4. Mark Session A background task DONE (status=3): it must now be recycled cleanly on the next idle_ttl cycle
  createConvDb(fakeHome, 'antigravity', 'sess-bg-a', [3, 3, 3]);
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && mgr.getActiveWorkerSessionIds().has('sess-bg-a')) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(mgr.getActiveWorkerSessionIds().has('sess-bg-a'), false, 'Session A should be recycled cleanly once background task completes');
});
