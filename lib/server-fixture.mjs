// The server fixture shared by server.test.mjs and its probe children. It is the one spawn
// path for every server the suite starts, with one invariant: no process the fixture
// starts can outlive or escape its owner.
//   - The handle is the server.ts process itself (pid, exit, outputs), as a test expects.
//   - The server leads its own process group (POSIX detached), so its whole tree, the
//     env-proxy re-spawn and provision children included, is one kernel-addressable unit.
//   - An external owner per server (server-watchdog.mjs), outside the mutated process and
//     with no output, kills that tree on every way it can end: this process died (its
//     stdin pipe closed), an error, any exit. It needs no cooperation from the server, so a
//     mutant that blocks the server's event loop cannot keep a server alive.
//   - The handle's kill() is the total teardown (a tree signal, then a tree SIGKILL after
//     the grace period), and the server's exit sweeps its tree and disposes the owner.
//   - Every spawn carries the test preload and the owner marker; the preload refuses a
//     server.ts without the marker, so no test can start a server outside this path.
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** @typedef {import('node:child_process').ChildProcess} ServerProc */

/**
 * Builds the fixture for one test process. `serverPath` is the server entry; `env` is the
 * default environment of the spawned servers. `platform` and `spawnSyncImpl` exist so
 * tests can drive the win32 branch on a POSIX host.
 * @param {{ serverPath: string, env: NodeJS.ProcessEnv, platform?: NodeJS.Platform, spawnSyncImpl?: typeof spawnSync }} setup
 */
export const makeServerFixture = ({ serverPath, env, platform = process.platform, spawnSyncImpl = spawnSync }) => {
  const root = dirname(serverPath);
  const ownerPath = join(root, 'lib', 'server-watchdog.mjs');
  const preload = `--import=${pathToFileURL(join(root, 'lib', 'server-test-preload.mjs')).href}`;
  const posix = platform !== 'win32';
  // Every server this suite starts dies with it. A failed assertion (a killed mutant)
  // exits the suite early; an untracked server would outlive it forever and hold the
  // mutation runner's pipes.
  /** @type {Map<ServerProc, ServerProc>} server -> its owner */
  const servers = new Map();
  /** @param {{ exitCode: number | null, signalCode: NodeJS.Signals | null }} p */
  const alive = p => p.exitCode === null && p.signalCode === null;
  // Tree signal. POSIX: -pid names the server's group. Windows has no groups, and node's
  // signal argument there is a force-terminate that runs no handler
  // (node_modules/@types/node/child_process.d.ts), so every stage routes to the
  // handler-free taskkill tree kill.
  /** @param {{ pid?: number }} p @param {NodeJS.Signals | number} signal */
  const signalGroup = (p, signal) => {
    const pid = p.pid;
    if (pid === undefined) return;
    if (!posix) {
      spawnSyncImpl('taskkill', ['/pid', String(pid), '/T', '/F']);
      return;
    }
    try { process.kill(-pid, signal); } catch { /* the group is already gone */ }
  };
  const KILL_GRACE_MS = 2000; // generous for a loaded mutation worker; a healthy server exits in ms
  /**
   * Makes kill() the total teardown: a tree signal, then a tree SIGKILL after the grace
   * period while the server still runs (a mutant can ignore SIGTERM or block its loop).
   * @template {{ pid?: number, exitCode: number | null, signalCode: NodeJS.Signals | null }} T
   * @param {T} p
   */
  const harden = p => Object.assign(p, {
    /** @param {NodeJS.Signals | number} [signal] */
    kill: (signal = 'SIGTERM') => {
      signalGroup(p, signal);
      if (posix && signal !== 'SIGKILL' && signal !== 9) {
        setTimeout(() => { if (alive(p)) signalGroup(p, 'SIGKILL'); }, KILL_GRACE_MS).unref();
      }
      return true;
    },
  });
  /**
   * Starts one server and its owner. `guard: false` drops --exit-when-stdin-closes, which
   * gives the production command line.
   * @param {string[]} args
   * @param {NodeJS.ProcessEnv} [e]
   * @param {{ guard?: boolean }} [opts]
   */
  const spawnServer = (args, e = env, { guard = true } = {}) => {
    const nodeOptions = (e.NODE_OPTIONS ?? '').includes(preload) ? e.NODE_OPTIONS : `${e.NODE_OPTIONS ?? ''} ${preload}`.trim();
    // All pipes: the server inherits no fd of this process, so a stray server cannot keep
    // the mutation runner's output pipes open; the tap keeps server stderr visible.
    const p = harden(spawn(process.execPath, [serverPath, ...(guard ? ['--exit-when-stdin-closes'] : []), ...args], {
      cwd: root, env: { ...e, NODE_OPTIONS: nodeOptions, ALATE_TEST_FIXTURE_OWNER: String(process.pid) },
      stdio: ['pipe', 'pipe', 'pipe'], detached: posix,
    }));
    p.stderr?.on('data', chunk => process.stderr.write(chunk));
    if (p.pid === undefined) return p; // the spawn failed; its 'error' and 'exit' report it
    const owner = spawn(process.execPath, [ownerPath, String(p.pid)], { cwd: root, stdio: ['pipe', 'ignore', 'ignore'], detached: posix });
    servers.set(p, owner);
    // The server's exit ends its tree too (a server that crashed, a test that killed its
    // pid): sweep the group, then dispose the owner.
    p.once('exit', () => {
      servers.delete(p);
      signalGroup(p, 'SIGKILL');
      owner.kill('SIGKILL');
    });
    return p;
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
  const stopAllServers = () => stopGroups([...servers.keys()]);
  // Synchronous best effort when this process exits: SIGKILL every tree, then its owner.
  process.on('exit', () => {
    for (const [p, owner] of servers) {
      signalGroup(p, 'SIGKILL');
      owner.kill('SIGKILL');
    }
  });
  return { spawnServer, alive, signalGroup, harden, stopServer, stopAllServers };
};
