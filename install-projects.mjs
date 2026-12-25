#!/usr/bin/env node
// Installs the per-project agent context snapshots from <data>/projects/ into the workspace checkouts:
// the inverse of sync-projects.mjs (capture), and the last step of provision (after sync.mjs and
// install-user.mjs), so a snapshot commit that changes a listed file reaches the board checkout
// without anyone running the capture script board-side. Usage:
//   node install-projects.mjs --data <dir> --root <workspaceDir>
// Without --root (the server knows no workspace) it prints why on both streams and exits 0. The
// manifest (projects/projects.json) fully drives the install: a path dropped from it stops being
// installed, and its file is never deleted. The capture baselines (specs/capture-baseline.md) are
// shared with sync-projects.mjs (same record at <root>/.alate/captured-projects.json, same
// '<name>/<rel>' key format): a machine copy that still holds the captured state is refreshed from
// the snapshot, and a machine edit is replaced by the snapshot (the accepted gate decision: the
// snapshot is the source of truth). The log line names every replacement, so nothing changes
// silently. A refusal (invalid manifest, a path guard) writes nothing and exits 1. Snapshot
// .md/.mdc items pass the sibling hidden-character gate before they install: a laced file
// stays out per item, a copy this path installed before is removed, and the run exits 1.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertSourceInside, canonicalizeBytes, checkDestination, describeProblem, fingerprint, parseArgs, PROVISION_ENV, readBaselines, renderForTarget, resolveDataDir, resolveExecPaths, ruleProblems, safeRel, writeBaselines, writeProvisionResults } from './lib/data.mjs';

/** @typedef {{ values: Record<string, string | undefined>, flags: Set<string>, positional: string[] }} CliArgs */
/** @typedef {string[] | { extras?: string[], bundles?: string[] }} ProjectValue */
/** @typedef {{ contextFiles: string[], projects: Record<string, ProjectValue> }} ProjectsManifest */
/** @typedef {{ item: string, status: 'added' | 'updated' | 'unchanged' | 'rejected', rule: string | null, at: string | null, report?: string }} ProvisionItem */
/** @typedef {{ key: string, dest: string, snapBytes: Buffer, fpSnap: string, status: 'added' | 'updated' | 'unchanged', log: string | null }} Plan */

const NO_ROOT = 'install-projects: no --root; project files not provisioned';
const args = /** @type {CliArgs} */ (parseArgs(process.argv.slice(2), ['--data', '--root']));
const data = resolveDataDir(args, { allowClone: false });

const items = /** @type {ProvisionItem[]} */ ([]);
let fatal = false;
let error = null;

/**
 * @param {string} root
 * @param {string} manifestPath
 * @returns {void}
 */
function install(root, manifestPath) {
  /** @type {(message: string) => never} */
  const bad = message => { throw new Error(`projects.json: ${message}`); };
  const manifest = /** @type {ProjectsManifest} */ (JSON.parse(readFileSync(manifestPath, 'utf8')));
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) bad('manifest must be an object');
  if (!Array.isArray(manifest.contextFiles) || manifest.contextFiles.some(f => typeof f !== 'string')) bad('contextFiles must be an array of strings');
  const projects = manifest.projects;
  if (typeof projects !== 'object' || projects === null || Array.isArray(projects)) bad('projects must be an object');

  const contextFiles = [...new Set(manifest.contextFiles.map(f => safeRel(f, 'projects.json: contextFiles')))];
  // One project value (specs/bundles.md): the legacy extras array, or an object with
  // optional extras and bundles. Returns the extras as string[], or null when the value
  // is neither form. bundles drives install-user only and is never read here.
  /** @param {unknown} value @returns {string[] | null} */
  const extrasOf = value => {
    if (Array.isArray(value)) return value.every(f => typeof f === 'string') ? value : null;
    if (typeof value === 'object' && value !== null) {
      const shaped = /** @type {{ extras?: unknown }} */ (value);
      if (shaped.extras === undefined) return [];
      return Array.isArray(shaped.extras) && shaped.extras.every(f => typeof f === 'string') ? shaped.extras : null;
    }
    return null;
  };

  const validated = /** @type {[string, string[]][]} */ (Object.entries(projects).map(([name, extras]) => {
    const safe = safeRel(name, 'projects.json: project name');
    if (safe.includes('/')) bad(`project name ${name} must be one directory segment`);
    const list = extrasOf(extras);
    if (list === null) bad(`${safe}: extras must be an array of strings`);
    return [safe, [...new Set(list.map(f => safeRel(f, `projects.json: project ${safe}`)))]];
  }));

  // Capture baselines (specs/capture-baseline.md), shared with sync-projects.mjs: per installed
  // file, a fingerprint of the snapshot bytes this machine last wrote or adopted. A corrupt record
  // is named once, never rewritten, and the run then treats every file as having no baseline.
  const statePath = join(root, '.alate', 'captured-projects.json');
  let baselines;
  let stateUsable = true;
  try {
    baselines = readBaselines(root, '.alate/captured-projects.json');
  } catch (err) {
    baselines = null;
    stateUsable = false;
    console.log(`note: ${statePath} is not a valid capture baseline (${/** @type {Error} */ (err).message}); every file counts as having no baseline`);
  }

  // Plan pass: guards and decisions only, so a refusal happens before any write. Removal
  // decisions are recorded, never executed here: the unlink runs in the write pass below.
  /** @type {Plan[]} */
  const plan = [];
  /** @type {{ key: string, dest: string }[]} */
  const removals = [];
  /** @type {Set<string>} */
  const touched = new Set();
  let absentContext = 0;
  for (const [name, extras] of validated) {
    const liveDir = join(root, name);
    if (!existsSync(liveDir) || !statSync(liveDir).isDirectory()) {
      console.log(`projects/${name}: no checkout at ${liveDir}; skipped`);
      continue;
    }
    // The checkout folder itself is a path below the chosen root: a link at <root>/<name>
    // moves every write below it outside the projects root, so it gets the same guard class
    // as the paths below it (checkDestination refuses any symlink component below the
    // chosen root). One throw here refuses the whole run in the plan pass, before any write.
    if (lstatSync(liveDir).isSymbolicLink()) {
      throw new Error(`projects/${name}: checkout folder ${liveDir} is a symbolic link below the chosen root ${root}`);
    }
    const extraSet = new Set(extras);
    for (const rel of [...new Set([...contextFiles, ...extras])]) {
      const snapFile = join(data.dir, 'projects', name, ...rel.split('/'));
      if (!existsSync(snapFile)) {
        // contextFiles names are alternatives; a missing one is normal, never an error.
        // Only a missing extra (a name in both lists counts as an extra) names a real
        // gap and keeps its own line; the rest is one summary line after this pass.
        if (extraSet.has(rel)) console.log(`projects/${name}/${rel} is not in the snapshot; skipped`);
        else absentContext++;
        continue;
      }
      assertSourceInside(data.dir, snapFile);
      const dest = join(liveDir, ...rel.split('/'));
      if (existsSync(dest)) assertSourceInside(liveDir, dest);
      checkDestination(liveDir, dest);
      // Canonical form (specs/canonical-form.md): the data dir may be a CRLF checkout, so the
      // snapshot bytes are canonicalized first, then rendered for the target; the fingerprint,
      // the Markdown gate, and the write all see the rendered bytes.
      const snapBytes = renderForTarget(rel, canonicalizeBytes(rel, readFileSync(snapFile)).bytes);
      const machine = existsSync(dest) ? readFileSync(dest) : null;
      const key = `${name}/${rel}`;
      const fpSnap = fingerprint(key, snapBytes);
      const base = baselines ? baselines[key] ?? null : null;
      const fpMachine = machine ? fingerprint(key, machine) : null;
      // omp loads agent-context Markdown in project checkouts as always-on instructions too
      // (AGENTS.md and friends), so .md/.mdc snapshot items (any case: a case-insensitive
      // filesystem opens AGENTS.MD where omp reads AGENTS.md) get the sibling hidden-character
      // gate: a laced file stays out per item — frontmatter: false, project context is never
      // a rule — while every item that passes still installs, and the run exits 1. A checkout
      // copy this install path wrote or adopted itself (it matches the snapshot or the capture
      // baseline) is removed with the same deletion rule the sibling contracts use; a copy the
      // machine changed is not ours to delete and stays with a note.
      if (/\.mdc?$/i.test(rel)) {
        const problems = ruleProblems(key, snapBytes.toString('utf8'), { frontmatter: false });
        if (problems.length) {
          const first = describeProblem(problems[0]);
          const report = problems.join('\n');
          const entry = /** @type {ProvisionItem} */ ({ item: `projects/${key}`, status: 'rejected', rule: first.rule, at: first.at });
          entry.report = report.length > 4000 ? `${report.slice(0, 4000)}…` : report;
          items.push(entry);
          if (machine && (fpMachine === fpSnap || (base !== null && fpMachine === base))) {
            removals.push({ key, dest }); // recorded here; the write pass unlinks it after every guard passed
          } else if (machine) {
            console.log(`kept projects/${key} at ${dest} (the machine copy changed since the last capture; it is not ours to delete)`);
          }
          continue;
        }
      }
      /** @type {'added' | 'updated' | 'unchanged'} */
      let status;
      let log;
      if (machine && fpMachine === fpSnap) {
        status = 'unchanged'; // the baseline is seeded below, so the next capture can judge
        log = null;
      } else if (!machine) {
        status = 'added';
        log = `added projects/${key} into ${dest}`;
      } else if (base !== null && fpMachine === base) {
        // The snapshot moved elsewhere and the machine still holds the captured state.
        status = 'updated';
        log = `refreshed projects/${key} into ${dest} (the snapshot changed elsewhere; the machine copy held the captured state)`;
      } else {
        status = 'updated';
        log = base !== null
          ? `replaced projects/${key} into ${dest} (the machine copy changed since the last capture; its local changes were replaced)`
          : `replaced projects/${key} into ${dest} (no capture baseline exists; the machine copy differed from the snapshot)`;
      }
      touched.add(name);
      plan.push({ key, dest, snapBytes, fpSnap, status, log });
    }
  }
  if (absentContext) console.log(`context files absent in the snapshot: ${absentContext} (normal, contextFiles lists alternatives)`);

  // ponytail: preflight is not a transaction: one copy may land before a later write fails;
  // rerun after fixing the cause. Upgrade to staging+rename if atomicity matters.
  // Modes come from the exec truth (specs/canonical-form.md): an index-executable
  // snapshot installs 0755, everything else 0644 — a git-checkout data dir answers from
  // its index, a server snapshot from the recorded list (ALATE_EXEC_PATHS). The mode
  // holds on create and update alike — writeFileSync's mode applies at creation only, so
  // the chmodSync enforces it on an existing dest: when the truth is known, a filesystem
  // 0777 never survives a write. Keys already hold forward slashes.
  const execPaths = resolveExecPaths(data.dir);
  // The plan pass passed every guard: run the recorded removals now, before any write.
  for (const removal of removals) {
    unlinkSync(removal.dest);
    console.log(`removed projects/${removal.key} from ${removal.dest} (the snapshot copy installed here before is rejected now)`);
  }
  let added = 0, updated = 0, unchanged = 0;
  /** @type {Record<string, string>} */
  const updates = {};
  for (const p of plan) {
    if (p.status === 'unchanged') {
      unchanged++;
      if ((baselines?.[p.key] ?? null) !== p.fpSnap) updates[p.key] = p.fpSnap;
    } else {
      const known = execPaths !== null;
      const mode = known && execPaths.has(`projects/${p.key}`) ? 0o755 : 0o644;
      const fresh = !existsSync(p.dest);
      mkdirSync(dirname(p.dest), { recursive: true });
      writeFileSync(p.dest, p.snapBytes, { mode });
      // With exec truth the mode holds on create and update alike — a filesystem 0777
      // never survives a write. Without exec truth an existing dest keeps its mode
      // (never chmod an existing file down), while a fresh file is still created at the
      // exact documented 0644: writeFileSync's mode argument is umask-filtered, so the
      // fresh create enforces it with the chmod.
      if (known || fresh) chmodSync(p.dest, mode);
      updates[p.key] = p.fpSnap;
      console.log(p.log);
      if (p.status === 'added') added++; else updated++;
    }
    items.push({ item: `projects/${p.key}`, status: p.status, rule: null, at: null });
  }
  console.log(`${added} added, ${updated} updated, ${unchanged} unchanged across ${touched.size} projects from ${root}`);
  if (stateUsable && Object.keys(updates).length) {
    try {
      writeBaselines(root, '.alate/captured-projects.json', { ...baselines, ...updates });
    } catch (err) {
      console.log(`note: ${statePath}: could not write the capture baseline (${/** @type {Error} */ (err).message}); the next run judges without one`);
    }
  }
  const failed = items.filter(it => it.status === 'rejected');
  if (failed.length) {
    console.log('Failed items:');
    for (const it of failed) console.log(`  ${it.item} — rejected: ${it.rule} at ${it.at}`);
    process.exitCode = 1;
  }
}

try {
  if (!args.values['--root']) {
    // The server omits --root when the deployment has no workspace: a loud why, never a failure.
    console.error(NO_ROOT);
    console.log(NO_ROOT);
  } else {
    const root = resolve(args.values['--root']);
    const manifestPath = join(data.dir, 'projects', 'projects.json');
    if (!existsSync(manifestPath)) {
      console.log('projects/projects.json is missing in the snapshot; nothing to install');
    } else {
      install(root, manifestPath);
    }
  }
} catch (err) {
  console.error(/** @type {Error} */ (err).message);
  fatal = true;
  error = /** @type {Error} */ (err).message;
  process.exitCode = 1; // not process.exit: the finally below must still write the results file
} finally {
  // The server's per-item results, whatever the run's outcome; a refusal carries fatal: true.
  if (process.env[PROVISION_ENV]) writeProvisionResults(process.env[PROVISION_ENV], { fatal, error, items });
}
