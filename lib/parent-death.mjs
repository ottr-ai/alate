// Test-fixture lifetime guard, called once by server.ts. This module sits outside the
// server's Stryker mutate set (server.ts, web/dashboard.mjs, lib/updates.mjs): a
// StringLiteral mutant inside server.ts could silence the guard for a whole mutation run
// and let fixture servers outlive their killed runner again. The flag keeps production
// runners (compose, systemd) out of the watch: they keep no stdin open, so an unconditional
// watch would exit them at once.
export const watchParentDeath = () => {
  if (!process.argv.includes('--exit-when-stdin-closes')) return;
  const stdin = process.stdin;
  const exitOnStdinEnd = () => {
    try {
      process.kill(-process.pid, 0); // a group named by our pid exists only while we lead it
      process.kill(-process.pid, 'SIGKILL');
    } catch {
      process.exit(0);
    }
  };
  stdin.on('end', exitOnStdinEnd);
  stdin.on('close', exitOnStdinEnd);
  stdin.on('error', () => {}); // EPIPE and friends must not crash the exit path
  stdin.resume();
  if (stdin.readableEnded || stdin.destroyed) exitOnStdinEnd();
};
