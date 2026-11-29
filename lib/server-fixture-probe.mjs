// Runner probe for the server fixture: builds the fixture, starts one server per mode, and
// idles until its parent kills it or closes its stdin. server.test.mjs SIGKILLs it the way
// a Stryker hang timeout kills the runner: no cleanup hook runs here, and every server
// must still die through its external owner.
// usage: node lib/server-fixture-probe.mjs <dir> <mode>...
//   mode: guarded | flagless (the production command line, no --exit-when-stdin-closes),
//   optionally +proxy (forces the env-proxy re-spawn fallback) and +close (destroys the
//   fixture's read ends of the server's outputs once it listens).
// Prints `ready <mode> <pid>` per listening server and `all-ready` after the last one.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeServerFixture } from './server-fixture.mjs';

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.ts');
const [dir, ...modes] = process.argv.slice(2);
if (!dir || modes.length === 0) {
  console.error('usage: node server-fixture-probe.mjs <dir> <mode>...');
  process.exit(2);
}
// The probe dies with its parent too: when the suite closes this pipe (or dies), exit;
// the fixture's exit hook and every owner then tear the servers down.
const die = () => process.exit(0);
process.stdin.on('end', die);
process.stdin.on('close', die);
process.stdin.on('error', () => {});
process.stdin.resume();
if (process.stdin.readableEnded || process.stdin.destroyed) die();
const { spawnServer } = makeServerFixture({ serverPath, env: process.env });
let pending = modes.length;
modes.forEach((mode, i) => {
  const [kind, ...extras] = mode.split('+');
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  if (extras.includes('proxy')) {
    env.HTTPS_PROXY = 'http://127.0.0.1:9';
    env.ALATE_TEST_NO_BUILTIN_PROXY = '1';
    delete env.NODE_USE_ENV_PROXY;
  }
  const server = spawnServer(['--port', '0', '--config', join(dir, `config-${i}.json`), '--db', join(dir, `state-${i}.db`)], env, { guard: kind !== 'flagless' });
  server.once('exit', code => { console.error(`probe: the ${mode} server exited early (${code ?? 'signal'})`); process.exit(1); });
  let buf = '';
  /** @param {Buffer} chunk */
  const onData = chunk => {
    buf += chunk;
    if (!/alate server on /.test(buf)) return;
    server.stdout?.off('data', onData);
    if (extras.includes('close')) {
      server.stdout?.destroy();
      server.stderr?.destroy();
    }
    console.log(`ready ${mode} ${server.pid}`);
    if (--pending === 0) console.log('all-ready');
  };
  server.stdout?.on('data', onData);
});
setInterval(() => {}, 10_000);
