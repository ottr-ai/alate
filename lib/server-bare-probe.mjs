// Bare-server supervisor for the opt-in pinning test: boots server.ts with the exact
// production command line (no --exit-when-stdin-closes), closes the server's stdin the
// way a production runner's stdin closes, and reports whether the server stayed up. The
// supervisor is the bare server's parent tie: when the suite's stdin pipe closes here
// (a dead runner), it kills the bare server, which has no guard of its own.
// usage: node lib/server-bare-probe.mjs <config-file> <db-file>
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.ts');
const [config, db] = process.argv.slice(2);
if (!config || !db) {
  console.error('usage: node server-bare-probe.mjs <config-file> <db-file>');
  process.exit(2);
}
const server = spawn(process.execPath, [serverPath, '--port', '0', '--config', config, '--db', db], { stdio: ['pipe', 'pipe', 'pipe'] });
server.once('exit', code => { console.error(`bare server exited early (${code ?? 'signal'})`); process.exit(1); });
let buf = '';
let reported = false;
server.stdout?.on('data', chunk => {
  buf += chunk;
  if (!reported && /alate server on /.test(buf)) {
    reported = true;
    console.log(`server-pid ${server.pid}`);
    server.stdin?.end(); // the production-stdin-closes scenario
    setTimeout(() => {
      const up = server.exitCode === null && server.signalCode === null;
      console.log(`server-alive ${up ? '1' : '0'}`);
    }, 2_000);
  }
});
// Tree kill: the server may have its own children (the env-proxy re-spawn supervises a
// second server life), so a direct child kill would orphan them. POSIX: the test spawns
// this supervisor detached, so our pid names the group. Windows: taskkill walks the tree.
const kill = () => {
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
process.on('SIGTERM', kill); // a direct SIGTERM tears the tree down too
process.stdin.on('end', kill);
process.stdin.on('close', kill);
process.stdin.on('error', () => {}); // EPIPE and friends must not crash the exit path
process.stdin.resume();
if (process.stdin.readableEnded || process.stdin.destroyed) kill();
setInterval(() => {}, 10_000);
