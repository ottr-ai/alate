// Lifetime watchdog for the server fixture: the mutated server process must never be
// trusted to run its own cleanup. This module sits outside the Stryker mutate set; the
// fixture holds this process's stdin pipe and drops it exactly when the test runner dies
// (a Stryker hang timeout SIGKILLs the runner), and the close of that pipe triggers a
// tree kill that no code inside the server can block, ignore, or mutate away: a process
// group SIGKILL on POSIX, taskkill /T /F on Windows. The server and every non-detached
// descendant (the env-proxy re-spawn included) share the group. The watchdog forwards
// stdout and stderr, forwards SIGTERM/SIGINT to the server, and mirrors the server's
// exit, so every existing fixture consumer keeps its semantics.
// usage: node lib/server-watchdog.mjs <server args...>
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.ts');
const server = spawn(process.execPath, [serverPath, ...process.argv.slice(2)], {
  cwd: dirname(serverPath), stdio: ['pipe', 'pipe', 'pipe'],
});
// The pid line lets tests address the real server, not the watchdog; the suite's
// startup parsers match their own lines and ignore this one.
console.log(`server-pid ${server.pid}`);
server.stdout?.pipe(process.stdout);
server.stderr?.pipe(process.stderr);
server.once('exit', code => process.exit(code ?? 0));
// Tree kill: kernel-delivered, cooperation-free. POSIX: the group named by our pid
// exists only while we lead it (the fixture spawns us detached). Windows: no groups,
// taskkill walks the tree instead.
const treeKill = () => {
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(process.pid), '/T', '/F']); } catch { /* already gone */ }
    process.exit(0);
  }
  try {
    process.kill(-process.pid, 0);
    process.kill(-process.pid, 'SIGKILL');
  } catch {
    try { server.kill('SIGKILL'); } catch { /* already gone */ }
    process.exit(0);
  }
};
// The fixture holder died: drop to the tree kill without waiting for anything inside
// the server (a mutant can block its event loop).
const die = () => treeKill();
process.stdin.on('end', die);
process.stdin.on('close', die);
process.stdin.on('error', () => {}); // EPIPE and friends must not crash the exit path
process.stdin.resume();
if (process.stdin.readableEnded || process.stdin.destroyed) die();
// Forward the graceful stage to the server and keep supervising: the group's SIGTERM
// reaches the server directly, and this process must live to mirror the exit and to be
// there for the SIGKILL escalation. Windows never runs these handlers; node's signal
// argument there is a force-terminate, so teardown routes through taskkill instead.
process.on('SIGTERM', () => { server.kill('SIGTERM'); });
process.on('SIGINT', () => { server.kill('SIGTERM'); });
