import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDesktopSyncManager } from '../lib/desktop-sync.mjs';

function makeTempSyncHarness({
  getRunningSessions,
  terminateIdleWorkers,
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-reload-lock-test-'));
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  const fakeAppPath = path.join(homeDir, 'Applications', 'Antigravity Fake.app');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(fakeAppPath, { recursive: true });

  const manager = createDesktopSyncManager({
    stateDir,
    homeDir,
    getConfig: () => ({ desktopLauncherApp: fakeAppPath }),
    getRunningSessions,
    terminateIdleWorkers,
  });

  return {
    root,
    manager,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test(
  'reloadDesktopSafely does not cache early busy response in reloadInFlightPromise',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    let running = [{ id: 'adb91748-873f-4b0c-a2e1-8d12837edc4c', title: '🐣DSH 入门' }];
    let terminateCalls = 0;

    const h = makeTempSyncHarness({
      getRunningSessions: () => running,
      terminateIdleWorkers: async () => {
        terminateCalls += 1;
        throw new Error('Should not be reached while running sessions exist');
      },
    });
    t.after(h.cleanup);

    const first = await h.manager.reloadDesktopSafely({ force: false });
    assert.equal(first.ok, false);
    assert.equal(first.busy, true);
    assert.deepEqual(first.runningTitles, ['🐣DSH 入门']);
    assert.equal(terminateCalls, 0);

    // Update running sessions and verify a second call re-queries getRunningSessions()
    running = [{ id: '8273be5c-4a0a-49f5-9ae0-d8e3c4beefc2', title: 'Next Active Task' }];
    const second = await h.manager.reloadDesktopSafely({ force: false });
    assert.equal(second.ok, false);
    assert.equal(second.busy, true);
    assert.deepEqual(second.runningTitles, ['Next Active Task']);
    assert.equal(terminateCalls, 0);
  },
);

test(
  'reloadDesktopSafely clears reloadInFlightPromise when terminateIdleWorkers throws synchronously',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    let running = [];
    let terminateCalls = 0;

    const h = makeTempSyncHarness({
      getRunningSessions: () => running,
      terminateIdleWorkers: () => {
        terminateCalls += 1;
        throw new Error('sync terminate failure');
      },
    });
    t.after(h.cleanup);

    await assert.rejects(() => h.manager.reloadDesktopSafely({ force: false }), /sync terminate failure/);
    assert.equal(terminateCalls, 1);

    // Next call must not see a stale cached rejection; it must re-evaluate getRunningSessions()
    running = [{ id: '11111111-2222-4333-8444-555555555555', title: 'Fresh Check' }];
    const next = await h.manager.reloadDesktopSafely({ force: false });
    assert.equal(next.ok, false);
    assert.equal(next.busy, true);
    assert.deepEqual(next.runningTitles, ['Fresh Check']);
    assert.equal(terminateCalls, 1);
  },
);

test(
  'reloadDesktopSafely clears reloadInFlightPromise when terminateIdleWorkers rejects asynchronously',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    let running = [];
    let terminateCalls = 0;

    const h = makeTempSyncHarness({
      getRunningSessions: () => running,
      terminateIdleWorkers: async () => {
        terminateCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        throw new Error('async terminate failure');
      },
    });
    t.after(h.cleanup);

    await assert.rejects(() => h.manager.reloadDesktopSafely({ force: false }), /async terminate failure/);
    assert.equal(terminateCalls, 1);

    running = [{ id: '22222222-3333-4444-8555-666666666666', title: 'Recovered After Async Reject' }];
    const next = await h.manager.reloadDesktopSafely({ force: false });
    assert.equal(next.ok, false);
    assert.equal(next.busy, true);
    assert.deepEqual(next.runningTitles, ['Recovered After Async Reject']);
    assert.equal(terminateCalls, 1);
  },
);

test(
  'reloadDesktopSafely deduplicates concurrent in-flight calls and resets after settlement',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    let running = [];
    let runningChecks = 0;
    let terminateCalls = 0;
    let releaseTerminate;
    const gate = new Promise((resolve) => {
      releaseTerminate = resolve;
    });

    const h = makeTempSyncHarness({
      getRunningSessions: () => {
        runningChecks += 1;
        return running;
      },
      terminateIdleWorkers: async () => {
        terminateCalls += 1;
        await gate;
        throw new Error('controlled stop before desktop quit');
      },
    });
    t.after(h.cleanup);

    const p1 = h.manager.reloadDesktopSafely({ force: false });
    const p2 = h.manager.reloadDesktopSafely({ force: false });

    // Wait a tick so terminateIdleWorkers is invoked once and second call bypassed pre-checks
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runningChecks, 1);
    assert.equal(terminateCalls, 1);

    releaseTerminate();
    await assert.rejects(() => p1, /controlled stop before desktop quit/);
    await assert.rejects(() => p2, /controlled stop before desktop quit/);

    // After settlement, a subsequent call re-runs pre-checks cleanly
    running = [{ id: '33333333-4444-4555-8666-777777777777', title: 'Post Settlement Task' }];
    const after = await h.manager.reloadDesktopSafely({ force: false });
    assert.equal(after.ok, false);
    assert.equal(after.busy, true);
    assert.deepEqual(after.runningTitles, ['Post Settlement Task']);
    assert.equal(runningChecks, 2);
    assert.equal(terminateCalls, 1);
  },
);
