// Test preload for every server.ts process the suite starts: server.test.mjs puts it in
// serverEnv's NODE_OPTIONS (--import), and lib/server-fixture.mjs adds it to each spawn.
// It acts only when the main module is server.ts and sits outside the Stryker mutate set.
// Ownership is a precondition of execution: server.ts code runs only after its external
// owner (lib/server-watchdog.mjs) is armed, so no window exists in which a server runs
// without an owner.
//   - A server.ts without the fixture's ALATE_TEST_FIXTURE_OWNER marker or without the
//     fixture's lifeline on fd 3 exits with code 70 before the server loads: no test can
//     start a server that has no external owner.
//   - The gate: the preload starts the owner on the lifeline (the fixture holds its other
//     end), waits until the owner reports `armed`, and only then lets server.ts load. The
//     lifeline's EOF is sticky: a runner that died at any earlier point leaves an owner
//     that sees EOF at once and kills the server's group before server code runs.
//   - The env-proxy re-spawn of an owned server (its child, in its process group, so
//     covered by the same owner) runs without a second owner.
//   - ALATE_TEST_PID_DIR: writes server-<pid> there, so a test sees every server process,
//     the env-proxy re-spawn included.
//   - ALATE_TEST_NO_BUILTIN_PROXY=1: hides http.setGlobalProxyFromEnv, which forces the
//     env-proxy re-spawn fallback of Node 24.12-24.13 on newer runtimes.
//   - ALATE_TEST_BLOCK_LOOP_FILE: once that file exists, writes one line to each output (a
//     closed output pipe must not matter), writes <file>.<pid>, and blocks the event loop
//     forever, the way a mutant can.
//   - ALATE_TEST_CONFIG_FAULT_FILE: at each writeFileSync to the --config file or to a
//     sibling whose name starts with it plus a dot (the save's temp file), reads the
//     fault file. `probe` writes the bytes in two halves and appends what the config file
//     holds between them to <fault file>.probe as one JSON line: the read a sibling
//     process can make during the save. `fail-write` writes the first half, then throws
//     EIO. `fail-rename` throws EIO from a renameSync away from such a sibling. `umask`
//     runs the write under umask 0400, which strips the owner's read bit from a created
//     file. A missing fault file leaves the real calls.
import { spawn } from 'node:child_process';
import fs, { existsSync, fstatSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
// Set by an owned server for its children: the env-proxy re-spawn is a direct child.
const OWNED = 'ALATE_FIXTURE_OWNED_BY';

/** @returns {boolean} */
const hasLifeline = () => {
  try {
    const stat = fstatSync(3);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
};

/**
 * Starts the owner on fd 3 and resolves once it reports `armed`; exits 70 when it cannot.
 * @returns {Promise<void>}
 */
const armOwner = () => new Promise(resolve => {
  const ownerPath = join(dirname(fileURLToPath(import.meta.url)), 'server-watchdog.mjs');
  const owner = spawn(process.execPath, [ownerPath, String(process.pid)], { stdio: [3, 'pipe', 'ignore'], detached: process.platform !== 'win32' });
  const fail = () => {
    process.stderr.write('alate test: the external owner did not arm; the server does not start\n');
    process.exit(70);
  };
  owner.once('error', fail);
  owner.once('exit', fail);
  let buf = '';
  owner.stdout?.on('data', chunk => {
    buf += chunk;
    if (!buf.includes('armed\n')) return;
    owner.removeListener('error', fail);
    owner.removeListener('exit', fail);
    owner.stdout?.destroy();
    owner.unref();
    resolve();
  });
});

if (basename(process.argv[1] ?? '') === 'server.ts') {
  const reSpawn = env[OWNED] !== undefined && Number(env[OWNED]) === process.ppid;
  if (!reSpawn && (!env.ALATE_TEST_FIXTURE_OWNER || !hasLifeline())) {
    process.stderr.write('alate test: server.ts started without an external owner; start it through lib/server-fixture.mjs\n');
    process.exit(70);
  }
  if (env.ALATE_TEST_PID_DIR) writeFileSync(join(env.ALATE_TEST_PID_DIR, `server-${process.pid}`), '');
  if (!reSpawn) await armOwner();
  env[OWNED] = String(process.pid);
  if (env.ALATE_TEST_NO_BUILTIN_PROXY === '1') {
    const { default: http } = await import('node:http');
    Reflect.deleteProperty(http, 'setGlobalProxyFromEnv');
  }
  const trigger = env.ALATE_TEST_BLOCK_LOOP_FILE;
  if (trigger) {
    const poll = setInterval(() => {
      if (!existsSync(trigger)) return;
      clearInterval(poll);
      for (const out of [process.stdout, process.stderr]) {
        out.on('error', () => {});
        out.write('alate test: blocking the event loop\n');
      }
      writeFileSync(`${trigger}.${process.pid}`, '');
      for (;;) { /* blocked, the way a mutant can block it */ }
    }, 50);
    poll.unref();
  }
  const fault = env.ALATE_TEST_CONFIG_FAULT_FILE;
  const configAt = process.argv.indexOf('--config');
  if (fault && configAt !== -1) {
    const config = resolve(process.argv[configAt + 1]);
    const real = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
    /** @param {unknown} p */
    const touches = p => typeof p === 'string' && (resolve(p) === config || resolve(p).startsWith(`${config}.`));
    const mode = () => { try { return fs.readFileSync(fault, 'utf8').trim(); } catch { return ''; } };
    /** @param {string} op */
    const eio = op => Object.assign(new Error(`EIO: injected ${op} failure`), { code: 'EIO' });
    /** @type {any} */ (fs).writeFileSync = function (/** @type {any[]} */ ...args) {
      const [path, data, opts] = args;
      const m = touches(path) ? mode() : '';
      if (m === 'umask') {
        const old = process.umask(0o400);
        try { return Reflect.apply(real.writeFileSync, fs, args); } finally { process.umask(old); }
      }
      if (m !== 'probe' && m !== 'fail-write') return Reflect.apply(real.writeFileSync, fs, args);
      const o = typeof opts === 'string' ? {} : (opts ?? {});
      const bytes = Buffer.from(data);
      const half = bytes.length >> 1;
      const fd = fs.openSync(path, o.flag ?? 'w', o.mode ?? 0o666);
      try {
        fs.writeSync(fd, bytes, 0, half);
        if (m === 'fail-write') throw eio('write');
        let seen;
        try { seen = fs.readFileSync(config, 'utf8'); } catch (err) { seen = `<${/** @type {NodeJS.ErrnoException} */ (err).code}>`; }
        fs.appendFileSync(`${fault}.probe`, `${JSON.stringify(seen)}\n`);
        fs.writeSync(fd, bytes, half);
      } finally {
        fs.closeSync(fd);
      }
    };
    /** @type {any} */ (fs).renameSync = function (/** @type {any[]} */ ...args) {
      if (touches(args[0]) && mode() === 'fail-rename') throw eio('rename');
      return Reflect.apply(real.renameSync, fs, args);
    };
    syncBuiltinESMExports();
  }
}
