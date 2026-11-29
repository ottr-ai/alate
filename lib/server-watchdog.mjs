// External lifetime owner of one fixture server. The server's test preload
// (lib/server-test-preload.mjs) starts it before any server code runs and waits for its
// `armed` line: it runs beside, never inside, the possibly-mutated server process. Its
// stdin is the fixture's lifeline (the server's fd 3, whose other end the test runner
// holds). Its only output is the one `armed` line; it then closes stdout and ignores
// output errors, so no write can fail and end it, and it ignores the catchable signals.
// When the lifeline ends or fails (the test runner died: a Stryker hang timeout SIGKILLs
// it; EOF is sticky, so a death before this process started counts too), or when this
// process exits by any other path, it kills the server's whole tree with a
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
// Every handler is in place: report armed once, then drop the only output.
process.stdout.on('error', () => {});
process.stdout.write('armed\n', () => process.stdout.destroy());
// Disarm once the tree is gone: the server ended on its own, or teardown killed it.
setInterval(() => {
  if (!treeGone()) return;
  armed = false;
  process.exit(0);
}, 500);
