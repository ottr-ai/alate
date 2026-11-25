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
const server = spawnServer(['--port', '0', '--config', config, '--db', db]);
server.once('exit', code => { console.error(`server exited early (${code ?? 'signal'})`); process.exit(1); });
let buf = '';
let printed = false;
server.stdout?.on('data', chunk => {
  buf += chunk;
  if (!printed && /alate server on /.test(buf)) {
    printed = true;
    console.log(`server-pid ${server.pid}`);
  }
});
// Hold this process until the parent kills it: the server child keeps the loop alive.
setInterval(() => {}, 10_000);
