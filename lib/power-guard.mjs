import { spawn } from 'node:child_process';
import fs from 'node:fs';

const CAFFEINATE_BIN = '/usr/bin/caffeinate';

/**
 * Supervise macOS `caffeinate` so remote 5G mobile connections and active turns
 * do not drop due to idle system sleep while still allowing display sleep.
 */
export function createPowerGuard({
  platform = process.platform,
  caffeinateBin = CAFFEINATE_BIN,
  hasBinary = (p) => fs.existsSync(p),
  spawnImpl = spawn,
  getKeepAwakeEnabled = () => true,
  hasActiveWork = () => false,
  ownerPid = process.pid,
} = {}) {
  const supported = platform === 'darwin' && Boolean(hasBinary(caffeinateBin));
  let child = null;
  let activeReason = 'off';
  let stopped = false;

  const killChild = () => {
    if (!child) return;
    const prev = child;
    child = null;
    activeReason = 'off';
    try {
      if (prev.exitCode === null && !prev.killed) {
        prev.kill('SIGTERM');
      }
    } catch {}
  };

  const sync = () => {
    if (stopped || !supported) {
      killChild();
      return getStatus();
    }
    const busy = Boolean(hasActiveWork());
    const standby = Boolean(getKeepAwakeEnabled());
    const shouldHold = busy || standby;
    const nextReason = busy ? 'active_turn' : (standby ? 'remote_standby' : 'off');

    if (!shouldHold) {
      killChild();
      return getStatus();
    }

    if (child && child.exitCode === null && !child.killed) {
      activeReason = nextReason;
      return getStatus();
    }

    try {
      const proc = spawnImpl(
        caffeinateBin,
        ['-i', '-s', '-w', String(ownerPid)],
        { stdio: 'ignore' },
      );
      proc.unref?.();
      proc.on?.('exit', () => {
        if (child === proc) {
          child = null;
          activeReason = 'off';
        }
      });
      proc.on?.('error', () => {
        if (child === proc) {
          child = null;
          activeReason = 'off';
        }
      });
      child = proc;
      activeReason = nextReason;
    } catch {
      child = null;
      activeReason = 'off';
    }
    return getStatus();
  };

  const getStatus = () => ({
    supported,
    enabled: Boolean(getKeepAwakeEnabled()),
    active: Boolean(supported && child && child.exitCode === null && !child.killed),
    pid: (child && child.exitCode === null && !child.killed) ? (child.pid ?? null) : null,
    reason: (supported && child && child.exitCode === null && !child.killed) ? activeReason : 'off',
  });

  const stop = () => {
    stopped = true;
    killChild();
  };

  sync();

  return {
    sync,
    getStatus,
    stop,
  };
}
