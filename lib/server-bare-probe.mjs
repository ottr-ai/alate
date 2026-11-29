// Unowned-start probe: starts server.ts the way a test could without the fixture (a raw
// spawn with the inherited env, no external owner) and reports its fate on stdout:
// `refused <code>` when it exits before it listens, `listening` when it starts. The suite
// expects the refusal (lib/server-test-preload.mjs). A server that starts anyway is torn
// down with its whole tree when this probe's stdin ends or the probe exits, so a failed
// refusal leaves nothing behind.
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
const win = process.platform === 'win32';
const server = spawn(process.execPath, [serverPath, '--port', '0', '--config', config, '--db', db], { stdio: ['pipe', 'pipe', 'pipe'], detached: !win });
let listening = false;
let buf = '';
server.stdout?.on('data', chunk => {
  buf += chunk;
  if (!listening && /alate server on /.test(buf)) {
    listening = true;
    console.log('listening');
  }
});
server.once('exit', (code, signal) => {
  if (!listening) console.log(`refused ${code ?? signal}`);
  process.exit(0);
});
// Tree kill for a server that started anyway: a POSIX group SIGKILL (it was spawned
// detached, so its pid names the group), taskkill /T /F on Windows.
const killTree = () => {
  const pid = server.pid;
  if (pid === undefined || server.exitCode !== null || server.signalCode !== null) return;
  if (win) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* the group is already gone */ }
  }
};
process.on('exit', killTree);
const end = () => { killTree(); process.exit(0); };
process.stdin.on('end', end);
process.stdin.on('close', end);
process.stdin.on('error', end);
process.stdin.resume();
if (process.stdin.readableEnded || process.stdin.destroyed) end();
