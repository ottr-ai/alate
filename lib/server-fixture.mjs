// The server fixture shared by server.test.mjs and its probe children. It is the one spawn
// path for every server the suite starts, with one invariant: no process the fixture
// starts can run, outlive, or escape without its external owner.
//   - The handle is the server.ts process itself (pid, exit, outputs), as a test expects.
//   - The server leads its own process group (POSIX detached), so its whole tree, the
//     env-proxy re-spawn and provision children included, is one kernel-addressable unit.
//   - Each server gets a lifeline on fd 3; this process holds the other end. The server's
//     test preload starts the external owner (server-watchdog.mjs) on that lifeline and
//     lets server.ts load only once the owner is armed. The fixture runs no step between
//     the spawn and ownership: the owner exists before any server code runs, and the
//     lifeline's EOF is sticky, so a runner that dies at any point of startup still leaves
//     an owner that kills the tree. The owner needs no cooperation from the server, so a
//     mutant that blocks the server's event loop cannot keep a server alive.
//   - The handle's kill() is the total teardown (a tree signal, then a tree SIGKILL after
//     the grace period), and the server's exit sweeps its tree; the owner then disarms.
//   - Every spawn carries the test preload and the owner marker; the preload refuses a
//     server.ts without the marker or the lifeline, so no test can start a server outside
//     this path.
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
  const preload = `--import=${pathToFileURL(join(root, 'lib', 'server-test-preload.mjs')).href}`;
  const posix = platform !== 'win32';
  // Every server this suite starts dies with it. A failed assertion (a killed mutant)
  // exits the suite early; an untracked server would outlive it forever and hold the
  // mutation runner's pipes.
  /** @type {Set<ServerProc>} */
  const servers = new Set();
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
   * Starts one server; its preload starts its owner before any server code runs. `guard:
   * false` drops --exit-when-stdin-closes, which gives the production command line.
   * `cwd` moves the server's working directory off the checkout (the default) for tests
   * that need the process cwd and repoRoot to disagree.
   * @param {string[]} args
   * @param {NodeJS.ProcessEnv} [e]
   * @param {{ guard?: boolean, cwd?: string }} [opts]
   */
  const spawnServer = (args, e = env, { guard = true, cwd = root } = {}) => {
    const nodeOptions = (e.NODE_OPTIONS ?? '').includes(preload) ? e.NODE_OPTIONS : `${e.NODE_OPTIONS ?? ''} ${preload}`.trim();
    // All pipes: the server inherits no fd of this process, so a stray server cannot keep
    // the mutation runner's output pipes open; the tap keeps server stderr visible. fd 3 is
    // the lifeline: this process holds its other end until this process dies.
    const p = harden(spawn(process.execPath, [serverPath, ...(guard ? ['--exit-when-stdin-closes'] : []), ...args], {
      cwd, env: { ...e, NODE_OPTIONS: nodeOptions, ALATE_TEST_FIXTURE_OWNER: String(process.pid) },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: posix,
    }));
    p.stderr?.on('data', chunk => process.stderr.write(chunk));
    /** @type {import('node:stream').Stream | null | undefined} */ (p.stdio[3])?.on('error', () => {});
    if (p.pid === undefined) return p; // the spawn failed; its 'error' and 'exit' report it
    servers.add(p);
    // The server's exit ends its tree too (a server that crashed, a test that killed its
    // pid): sweep the group; the owner disarms once the group is gone.
    p.once('exit', () => {
      servers.delete(p);
      signalGroup(p, 'SIGKILL');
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
  const stopAllServers = () => stopGroups([...servers]);
  // Synchronous best effort when this process exits: SIGKILL every tree. The lifelines
  // close with this process, so every owner kills its tree as well.
  process.on('exit', () => { for (const p of servers) signalGroup(p, 'SIGKILL'); });
  return { spawnServer, alive, signalGroup, harden, stopServer, stopAllServers };
};
