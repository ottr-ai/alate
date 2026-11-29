// Test preload for every server.ts process the suite starts: server.test.mjs puts it in
// serverEnv's NODE_OPTIONS (--import), and lib/server-fixture.mjs adds it to each spawn.
// It acts only when the main module is server.ts, holds no lifetime enforcement (the
// external owner in lib/server-watchdog.mjs does that), and sits outside the Stryker
// mutate set.
//   - A server.ts without the fixture's ALATE_TEST_FIXTURE_OWNER marker exits with code 70
//     before the server loads: no test can start a server that has no external owner.
//   - ALATE_TEST_PID_DIR: writes server-<pid> there, so a test sees every server process,
//     the env-proxy re-spawn included.
//   - ALATE_TEST_NO_BUILTIN_PROXY=1: hides http.setGlobalProxyFromEnv, which forces the
//     env-proxy re-spawn fallback of Node 24.12-24.13 on newer runtimes.
//   - ALATE_TEST_BLOCK_LOOP_FILE: once that file exists, writes one line to each output (a
//     closed output pipe must not matter), writes <file>.<pid>, and blocks the event loop
//     forever, the way a mutant can.
import { existsSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const env = process.env;
if (basename(process.argv[1] ?? '') === 'server.ts') {
  if (!env.ALATE_TEST_FIXTURE_OWNER) {
    process.stderr.write('alate test: server.ts started without an external owner; start it through lib/server-fixture.mjs\n');
    process.exit(70);
  }
  if (env.ALATE_TEST_PID_DIR) writeFileSync(join(env.ALATE_TEST_PID_DIR, `server-${process.pid}`), '');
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
}
