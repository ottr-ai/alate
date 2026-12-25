// One bounded worker thread for the heavy dashboard snapshot work: imports, provision
// snapshots and their cleanup run off the server event loop, so GET /health keeps
// answering while a multi-second import or snapshot copy runs (OTTR-807). One worker,
// one op at a time; the client serializes every call through a promise chain.
// Dual mode: imported on the main thread this file exports the client API; run as a
// worker entry it runs the op loop.
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { applyBundleAction, applyEntryAction, applyFileEdit, importSource, setCountTokenHost, setProtectedImportDirs, setProtectedImportFiles, setProtectedImportSecret, setTokenBinding, setTrustedPathSource, snapshotData } from '../web/dashboard.mjs';

/** @typedef {import('../web/dashboard.mjs').StateDef} DashState */
/** @typedef {import('../web/dashboard.mjs').ResolvedSource} ResolvedSource */
/** @typedef {{ tokenHost: string | null, trustedDir: string | null, protectedDirs: string[] | null, protectedFiles: string[] | null, secret: string | null }} GuardContext */
/** @typedef {{ op: 'import', id: number, dbFile: string, state: DashState, spec: string, kind: string | undefined, token: string | undefined, resolvedIn?: ResolvedSource | null, guard: GuardContext, keyed: boolean }} ImportOp */
/** @typedef {{ op: 'snapshot', id: number, dbFile: string }} SnapshotOp */
/** @typedef {{ op: 'cleanup', id: number, dir: string }} CleanupOp */
/** @typedef {{ op: 'edit', id: number, dbFile: string, state: DashState, edit: { path?: unknown, base?: unknown, content?: unknown, message?: unknown, delete: boolean }, token: string | undefined, guard: GuardContext, keyed: boolean }} EditWorkerOp */
/** @typedef {{ op: 'bundleAction' | 'entryAction', id: number, dbFile: string, state: DashState, body: Record<string, unknown>, token: string | undefined, known: { skills: Set<string>, plugins: Set<string> }, guard: GuardContext, keyed: boolean }} BundleActionWorkerOp */
/** @typedef {ImportOp | SnapshotOp | CleanupOp | EditWorkerOp | BundleActionWorkerOp} WorkerOp */
/** @typedef {Omit<ImportOp, 'id'> | Omit<SnapshotOp, 'id'> | Omit<CleanupOp, 'id'> | Omit<EditWorkerOp, 'id'> | Omit<BundleActionWorkerOp, 'id'>} WorkerRequest */
/** @typedef {Error & { status?: number, snapshotChanged?: boolean }} StatusedError */
/** @typedef {{ ok: boolean, state?: DashState, dir?: string, execPaths?: string[] | null, commit?: string, pushed?: boolean, warning?: string, message?: string, status?: number, snapshotChanged?: boolean }} WorkerReply */

// Test seam: a positive integer delays each op, so a test can hold the worker while it
// probes the server. worker_threads inherit process.env.
const testDelay = async () => {
  const ms = Number(process.env.ALATE_TEST_WORKER_DELAY_MS);
  if (Number.isInteger(ms) && ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
};

/** The guard values are per-op state on this thread's module copy: one worker runs one
 * op at a time, so each guarded op applies the whole context before its work. A missing
 * value throws (web/dashboard.mjs refuses undefined) instead of disabling a guard.
 * @param {GuardContext} guard @returns {void} */
const applyGuards = guard => {
  setTrustedPathSource(guard.trustedDir);
  setCountTokenHost(guard.tokenHost);
  setProtectedImportDirs(guard.protectedDirs);
  setProtectedImportFiles(guard.protectedFiles);
  setProtectedImportSecret(guard.secret);
};

/** @param {WorkerOp} op @returns {Promise<WorkerReply>} */
const runOp = async op => {
  await testDelay();
  if (op.op === 'import') {
    const db = new DatabaseSync(op.dbFile);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      // Keep the -wal file bounded: journal_size_limit caps it after checkpoints, and
      // the TRUNCATE checkpoint below copies it back into the database after the import.
      db.exec('PRAGMA journal_size_limit = 67108864');
      // The guard context rides the import op: a path source that another user owns
      // counts only with its safe.directory (runGit in pathCommitLabel), and the
      // server-owned no-import directories, files and secret ride with it.
      applyGuards(op.guard);
      // The repo the stored token may serve rides the op too: an authenticated import
      // (the operator's key or session, or the boot) may retarget it, a key-free one
      // may not reach another repo with the token (ALAT-331). This thread holds its own
      // module copy, and one worker runs one op at a time, so the per-op set cannot race.
      setTokenBinding(op.state, op.keyed);
      const next = await importSource(op.state, op.spec, op.kind, op.token, db, op.resolvedIn, op.keyed);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      return { ok: true, state: next };
    } finally {
      db.close();
    }
  }
  if (op.op === 'edit' || op.op === 'bundleAction' || op.op === 'entryAction') {
    const db = new DatabaseSync(op.dbFile);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      // The guard context rides every edit op: an editor save re-imports the stored
      // source through importSource, which checks its resolved dir against the
      // no-import directories and matches the config and database files by identity.
      applyGuards(op.guard);
      // The repo binding rides the op too (ALAT-331): the editor push and the re-import
      // target the stored source, so the token keeps riding only for it. The keyed flag
      // feeds the binding: a keyed write may retarget, an unkeyed one may not.
      setTokenBinding(op.state, op.keyed);
      const res = op.op === 'edit'
        ? await applyFileEdit(op.state, db, op.edit, op.token, op.keyed)
        : op.op === 'entryAction'
          ? await applyEntryAction(op.state, db, op.body, op.token, op.known, op.keyed)
          : await applyBundleAction(op.state, db, op.body, op.token, op.known, op.keyed);
      return { ok: true, state: res.state, commit: res.commit, pushed: res.pushed, ...(res.warning !== undefined ? { warning: res.warning } : {}) };
    } finally {
      db.close();
    }
  }
  if (op.op === 'snapshot') {
    const db = new DatabaseSync(op.dbFile, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA journal_size_limit = 67108864');
      // The exec list the import recorded from the source's git index; no row (or one
      // that does not parse) means the import saw no index, and the scripts must then
      // trust no mode (specs/canonical-form.md).
      let execPaths = null;
      try {
        const row = /** @type {{ paths: unknown } | undefined} */ (db.prepare('SELECT paths FROM exec_index WHERE id = 1').get());
        const raw = row?.paths;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
        if (Array.isArray(parsed) && parsed.every((/** @type {unknown} */ p) => typeof p === 'string')) execPaths = /** @type {string[]} */ (parsed);
      } catch { /* no exec truth */ }
      return { ok: true, dir: snapshotData(db).dir, execPaths };
    } finally {
      db.close();
    }
  }
  if (op.op === 'cleanup') {
    // Test seam: an env-matched cleanup dir makes the thread die with an uncaught
    // exception while the op stays pending, so a test can drive the client's
    // crash-rebuild path (ALAT-365).
    if (op.dir === process.env.ALATE_TEST_WORKER_CRASH_DIR) {
      setTimeout(() => { throw new Error('worker crash seam'); }, 0);
      await new Promise(() => {});
    }
    rmSync(op.dir, { recursive: true, force: true });
    return { ok: true };
  }
  throw new Error(`unknown worker op: ${(/** @type {WorkerOp} */ (op)).op}`);
};

if (!isMainThread) {
  (/** @type {import('node:worker_threads').MessagePort} */ (parentPort)).on('message', async op => {
    let reply;
    try {
      reply = await runOp(op);
    } catch (err) {
      // Structured clone drops custom Error properties: carry status and snapshotChanged
      // as plain fields, so the main side can rebuild the client-safe error.
      reply = { ok: false, message: (/** @type {StatusedError} */ (err))?.message ?? String(err), status: (/** @type {StatusedError} */ (err))?.status, snapshotChanged: (/** @type {StatusedError} */ (err))?.snapshotChanged };
    }
    (/** @type {import('node:worker_threads').MessagePort} */ (parentPort)).postMessage({ id: op.id, ...reply });
  });
}

// ---- Main-side client ----
/** @type {Worker | null} */
let worker = null;
let chain = Promise.resolve();
/** @type {Map<number, { owner: Worker, resolve: (value: WorkerReply) => void, reject: (reason?: Error) => void }>} */
const pending = new Map();
let nextId = 0;

// Rejects only the entries the given worker owns: a dead worker's late error or exit
// event must not reject ops that a rebuilt worker already holds (ALAT-365).
/** @param {Worker} w @param {Error} err */
const failPending = (w, err) => {
  for (const [id, entry] of pending) {
    if (entry.owner !== w) continue;
    pending.delete(id);
    entry.reject(err);
  }
};

// The reply port holds the loop after the first reply: the persistent listeners below
// re-ref it past the spawn-time unref, so a caller that awaited one op could never exit
// (ALAT-411). callWorker refs the port while an op is in flight and unrefs it here once
// no op is left; the worker thread itself stays warm for the next op.
const unrefWorker = () => {
  if (worker && pending.size === 0) worker.unref();
};

const newWorker = () => {
  const w = new Worker(new URL('./server-worker.mjs', import.meta.url));
  // An idle worker holds no ref: callWorker refs the reply port per op.
  w.unref();
  w.on('message', msg => {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg);
    else {
      const err = Object.assign(new Error(msg.message), { status: msg.status });
      if (msg.snapshotChanged !== undefined) (/** @type {StatusedError} */ (err)).snapshotChanged = msg.snapshotChanged;
      entry.reject(err);
    }
  });
  // A crashed worker rejects the ops it holds and is rebuilt for the next op; the
  // late events of the dead thread must not touch entries a rebuilt worker owns.
  w.on('error', (/** @type {Error} */ err) => {
    worker = null;
    failPending(w, err);
  });
  w.on('exit', () => {
    if (worker === w) worker = null;
    failPending(w, new Error('worker exited before replying'));
  });
  return w;
};

/** @param {WorkerRequest} op */
const callWorker = op => {
  const run = chain.then(/** @type {() => Promise<WorkerReply>} */ (() => new Promise((resolve, reject) => {
    const id = ++nextId;
    worker = worker ?? newWorker();
    pending.set(id, { owner: worker, resolve, reject });
    // The reply must stay deliverable while this op is in flight: postMessage does not
    // re-ref the port, so ref it here for every op.
    worker.ref();
    worker.postMessage({ ...op, id });
  })));
  chain = run.then(unrefWorker, unrefWorker);
  return run;
};

/**
 * @param {{ dbFile: string, state: DashState, spec: string, kind: string | undefined, token: string | undefined, guard: GuardContext, resolvedIn?: ResolvedSource | null, keyed: boolean }} args
 * @returns {Promise<DashState>}
 */
export const runImport = args => callWorker({ op: 'import', dbFile: args.dbFile, state: args.state, spec: args.spec, kind: args.kind, token: args.token, guard: args.guard, resolvedIn: args.resolvedIn, keyed: args.keyed }).then(msg => /** @type {DashState} */ (msg.state));
/**
 * @param {{ dbFile: string, state: DashState, edit: { path?: unknown, base?: unknown, content?: unknown, message?: unknown, delete: boolean }, token: string | undefined, guard: GuardContext, keyed: boolean }} args
 * @returns {Promise<{ state: DashState, commit: string, pushed: boolean, warning?: string }>}
 */
export const runEdit = args => callWorker({ op: 'edit', dbFile: args.dbFile, state: args.state, edit: args.edit, token: args.token, guard: args.guard, keyed: args.keyed }).then(msg => ({ state: /** @type {DashState} */ (msg.state), commit: /** @type {string} */ (msg.commit), pushed: msg.pushed === true, warning: msg.warning }));
/**
 * @param {{ dbFile: string, state: DashState, body: Record<string, unknown>, token: string | undefined, known: { skills: Set<string>, plugins: Set<string> }, guard: GuardContext, keyed: boolean }} args
 * @returns {Promise<{ state: DashState, commit: string, pushed: boolean, warning?: string }>}
 */
export const runBundleAction = args => callWorker({ op: 'bundleAction', dbFile: args.dbFile, state: args.state, body: args.body, token: args.token, known: args.known, guard: args.guard, keyed: args.keyed }).then(msg => ({ state: /** @type {DashState} */ (msg.state), commit: /** @type {string} */ (msg.commit), pushed: msg.pushed === true, warning: msg.warning }));
/** Index create and delete (specs/index-create-delete.md); same shape as runBundleAction. @param {Parameters<typeof runBundleAction>[0]} args */
export const runEntryAction = args => callWorker({ op: 'entryAction', dbFile: args.dbFile, state: args.state, body: args.body, token: args.token, known: args.known, guard: args.guard, keyed: args.keyed }).then(msg => ({ state: /** @type {DashState} */ (msg.state), commit: /** @type {string} */ (msg.commit), pushed: msg.pushed === true, warning: msg.warning }));
/** @param {{ dbFile: string }} args @returns {Promise<{ dir: string, execPaths: string[] | null }>} */
export const runSnapshot = args => callWorker({ op: 'snapshot', dbFile: args.dbFile }).then(msg => ({ dir: /** @type {string} */ (msg.dir), execPaths: Array.isArray(msg.execPaths) ? /** @type {string[]} */ (msg.execPaths) : null }));
/** @param {string} dir */
export const runCleanup = dir => callWorker({ op: 'cleanup', dir }).then(() => undefined);
