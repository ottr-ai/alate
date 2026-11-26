// The server fixture shared by server.test.mjs and the SIGKILL probe child
// (server-fixture-probe.mjs): spawn, process-group teardown, and the runner-death stdin
// tie. One test process builds one fixture; the module itself registers nothing.
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';

/** @typedef {import('node:child_process').ChildProcess} ServerProc */

/**
 * Builds the fixture for one test process. `serverPath` is the server entry the watchdog
 * runs; `env` is the default environment of the spawned servers. `platform` and
 * `spawnSyncImpl` exist so tests can drive the win32 branch on a POSIX host.
 * @param {{ serverPath: string, env: NodeJS.ProcessEnv, platform?: NodeJS.Platform, spawnSyncImpl?: typeof spawnSync }} setup
 */
export const makeServerFixture = ({ serverPath, env, platform = process.platform, spawnSyncImpl = spawnSync }) => {
  const watchdogPath = join(dirname(serverPath), 'lib', 'server-watchdog.mjs');
  // Every server this suite starts dies with it. A failed assertion (a killed mutant)
  // exits the suite early; an untracked server would outlive it forever and hold the
  // mutation runner's pipes.
  const servers = new Set();
  // detached: the watchdog leads its own POSIX process group, so teardown can kill its
  // whole tree (the server, the env-proxy re-spawn, provision grandchildren included).
  // All pipes: the child inherits no fd of this process, so a stray child cannot keep
  // the mutation runner's output pipes open; the tap keeps server stderr as visible as
  // the old inherited fd was. The watchdog, not server.ts, owns the lifetime: it
  // tree-kills its group when this process's stdin pipe closes (a Stryker hang timeout
  // SIGKILLs the runner), so no mutant inside the server -- a blocked event loop
  // included -- can leave a server behind. The flag arms the server's own in-process
  // guard as a secondary layer.
  /**
   * @param {string[]} args
   * @param {NodeJS.ProcessEnv} [e]
   * @returns {ServerProc}
   */
  const spawnServer = (args, e = env) => {
    const p = spawn(process.execPath, [watchdogPath, '--exit-when-stdin-closes', ...args], {
      cwd: dirname(serverPath), env: e, stdio: ['pipe', 'pipe', 'pipe'], detached: platform !== 'win32',
    });
    p.stderr?.on('data', chunk => process.stderr.write(chunk));
    servers.add(p);
    p.once('exit', () => servers.delete(p));
    return p;
  };
  /** @param {ServerProc} p */
  const alive = p => p.exitCode === null && p.signalCode === null;
  // Signals the whole group; on Windows every signal routes to the handler-free taskkill
  // tree kill, because node's signal argument there runs no handler.
  /** @param {ServerProc} p @param {NodeJS.Signals} signal */
  const signalGroup = (p, signal) => {
    const pid = p.pid;
    if (pid === undefined) return;
    if (platform === 'win32') {
      // Windows cannot address groups, and node's signal argument there is a
      // force-terminate that runs no handler (node_modules/@types/node/child_process.d.ts),
      // so no stage can be graceful: every signal routes to the handler-free tree kill.
      spawnSyncImpl('taskkill', ['/pid', String(pid), '/T', '/F']);
      return;
    }
    try { process.kill(-pid, signal); } catch { /* the group is already gone */ }
  };
  /**
   * Resolves after `ms`, or the moment every process in `ps` has closed.
   * @param {ServerProc[]} ps
   * @param {number} ms
   * @returns {Promise<void>}
   */
  const settled = (ps, ms) => new Promise(resolve => {
    const pending = ps.filter(alive);
    if (pending.length === 0) return resolve();
    let left = pending.length;
    const timer = setTimeout(() => resolve(), ms).unref();
    for (const p of pending) p.once('close', () => { if (--left === 0) { clearTimeout(timer); resolve(); } });
  });
  const KILL_GRACE_MS = 2000; // generous for a loaded mutation worker; a healthy server exits in ms
  // SIGTERM the group, then SIGKILL whatever ignored it (a mutant can install a SIGTERM
  // handler). Resolves with the survivors, normally an empty list.
  /** @param {ServerProc[]} ps */
  const stopGroups = async ps => {
    const first = ps.filter(alive);
    for (const p of first) signalGroup(p, 'SIGTERM');
    await settled(first, KILL_GRACE_MS);
    const stubborn = first.filter(alive);
    for (const p of stubborn) signalGroup(p, 'SIGKILL');
    await settled(stubborn, KILL_GRACE_MS);
    return stubborn.filter(alive);
  };
  /** @param {ServerProc} p */
  const stopServer = p => stopGroups([p]);
  const stopAllServers = () => stopGroups([...servers]);
  // Synchronous best effort for exits that bypass the awaited teardown (errors thrown in
  // callbacks): SIGKILL is the only signal that is certain, and a grace period is impossible here.
  process.on('exit', () => { for (const p of servers) if (alive(p)) signalGroup(p, 'SIGKILL'); });
  return { spawnServer, alive, signalGroup, stopServer, stopAllServers };
};
