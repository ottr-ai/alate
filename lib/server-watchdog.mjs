// External lifetime owner of one fixture server. lib/server-fixture.mjs spawns it right
// after the server, as a sibling: it never runs inside the possibly-mutated server process,
// it has no output (stdio ignore, so no write can fail and end it), and it ignores the
// catchable signals. Its only input is its stdin pipe, which the fixture holds. When that
// pipe ends or fails (the test runner died: a Stryker hang timeout SIGKILLs it), or when
// this process exits by any other path, it kills the server's whole tree with a
// cooperation-free primitive: a process-group SIGKILL on POSIX (the server leads its own
// group, and the env-proxy re-spawn and provision children inherit it), taskkill /T /F on
// Windows. Once that tree is gone it disarms and exits, so a reused pid is never a target.
// usage: node lib/server-watchdog.mjs <server pid>
import { spawnSync } from 'node:child_process';

const pid = Number(process.argv[2]);
const win = process.platform === 'win32';
if (!Number.isInteger(pid) || pid <= 0) process.exit(2);
let armed = true;
const treeGone = () => {
  try {
    process.kill(win ? pid : -pid, 0);
    return false;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'ESRCH';
  }
};
const killTree = () => {
  if (!armed) return;
  armed = false;
  if (win) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* the group is already gone */ }
  }
};
const end = () => { killTree(); process.exit(0); };
process.stdin.on('end', end);
process.stdin.on('close', end);
process.stdin.on('error', end);
process.stdin.resume();
if (process.stdin.readableEnded || process.stdin.destroyed) end();
process.on('exit', killTree);
process.on('uncaughtException', () => { killTree(); process.exit(1); });
for (const signal of /** @type {NodeJS.Signals[]} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])) process.on(signal, () => {});
// Disarm once the tree is gone: the server ended on its own, or teardown killed it.
setInterval(() => {
  if (!treeGone()) return;
  armed = false;
  process.exit(0);
}, 500);
