// SIGKILL probe for the server fixture: boots a server through lib/server-fixture.mjs
// (the exact path server.test.mjs uses), prints `server-pid <pid>` once the listen line
// arrives, and idles. server.test.mjs SIGKILLs this process the way a Stryker hang
// timeout kills the runner: no cleanup hook runs, and the server must die on its own.
// usage: node lib/server-fixture-probe.mjs <config-file> <db-file>
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeServerFixture } from './server-fixture.mjs';

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.ts');
const [config, db] = process.argv.slice(2);
if (!config || !db) {
  console.error('usage: node server-fixture-probe.mjs <config-file> <db-file>');
  process.exit(2);
}
const { spawnServer } = makeServerFixture({ serverPath, env: process.env });
// The suite dies too: when its stdin pipe closes (a Stryker hang timeout SIGKILLs it),
// this probe must not survive holding the server's stdin. Exit here; the fixture's exit
// reaper then tears the server down with the probe's own group kill.
const die = () => process.exit(0)
process.stdin.on('end', die)
process.stdin.on('close', die)
process.stdin.on('error', () => {}) // EPIPE and friends must not crash the exit path
process.stdin.resume()
if (process.stdin.readableEnded || process.stdin.destroyed) die()
const server = spawnServer(['--port', '0', '--config', config, '--db', db]);
server.once('exit', code => { console.error(`server exited early (${code ?? 'signal'})`); process.exit(1); });
let buf = '';
let printed = false;
server.stdout?.on('data', chunk => {
  buf += chunk;
  // The watchdog reports the real server pid; relay it so tests can address the server
  // itself, not the watchdog.
  const m = /server-pid (\d+)/.exec(buf);
  if (m && !printed) {
    printed = true;
    console.log(`server-pid ${m[1]}`);
  }
});
// Hold this process until the parent kills it: the server child keeps the loop alive.
setInterval(() => {}, 10_000);
