#!/usr/bin/env node
// Pulls per-project agent context snapshots from the workspace into <data>/projects/.
// Usage: node sync-projects.mjs [--root <workspaceDir>] [--data <dir>]   (root default: the dir containing the data repo)
// Direction is project -> data repo. Agents edit their own project files and never
// need to know about this repo; the snapshots here are refreshed copies, never hand-edited.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { canonicalizeBytes, parseArgs, resolveDataDir, checkDestination, assertSourceInside, safeRel, fingerprint, lineOf, SHAPES, readBaselines, writeBaselines, writeFileInside, describeProblem, renderForTarget, ruleProblems } from './lib/data.mjs';

/** @typedef {{ values: Record<string, string | undefined>, flags: Set<string>, positional: string[] }} CliArgs */
/** @typedef {string[] | { extras?: string[], bundles?: string[] }} ProjectValue */
/** @typedef {{ contextFiles: string[], projects: Record<string, ProjectValue> }} ProjectsManifest */
/** @typedef {{ key: string, rel: string, from: string, src: string, to: string, bytes: Buffer, old: Buffer | null }} CopyPlan */

const args = /** @type {CliArgs} */ (parseArgs(process.argv.slice(2), ['--root', '--data', '--repo'], ['--first']));
const firstCapture = args.flags.has('--first'); // the starter-template escape hatch: see specs/capture-baseline.md
const data = resolveDataDir(args, { allowClone: false });
// Projects live beside the data repo in the workspace, so its parent is the natural default root.
const root = resolve(args.values['--root'] ?? dirname(data.dir));

/** @param {string} message @returns {never} */
function bad(message) { throw new Error(`projects.json: ${message}`); }
const manifest = /** @type {ProjectsManifest} */ (JSON.parse(readFileSync(join(data.dir, 'projects', 'projects.json'), 'utf8')));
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

// Snapshot walk: symlinks are never followed (cycles, escapes); relative result keeps '/'.
/** @param {string} dir @returns {string[]} */
const snapFiles = dir => {
  /** @type {string[]} */
  const out = [];
  /** @param {string} d */
  const walk = d => readdirSync(d, { withFileTypes: true }).forEach(e => {
    const p = join(d, e.name);
    if (e.isSymbolicLink()) throw new Error(`snapshot dir ${dir} contains a symlink ${relative(dir, p)}; remove it by hand`);
    if (e.isDirectory()) walk(p);
    else if (!e.isFile()) throw new Error(`snapshot dir ${dir} contains a non-regular entry ${relative(dir, p)}; remove it by hand`);
    else out.push(relative(dir, p).replaceAll('\\', '/'));
  });
  if (existsSync(dir)) walk(dir);
  return out;
};
/** @type {string[]} */
const problems = [];
/** @type {CopyPlan[]} */
const plan = [];
/** @type {string[]} */
const notes = [];
for (const [name, extras] of validated) {
  const src = join(root, name);
  if (!existsSync(src)) {
    problems.push(`${name}: no directory at ${src} (fix projects/projects.json or pass --root)`);
    continue;
  }
  if (!statSync(src).isDirectory()) {
    problems.push(`${name}: ${src} is not a directory`);
    continue;
  }
  assertSourceInside(root, src); // throws if the project escapes the workspace
  // The manifest fully drives capture: a path dropped from contextFiles or extras stops
  // refreshing, and its existing snapshot is left untouched (never deleted).
  // `have` only feeds the gone-in-project notes below.
  const selected = new Set([...contextFiles, ...extras]);
  const have = snapFiles(join(data.dir, 'projects', name));
  for (const rel of selected) {
    const from = join(src, rel);
    if (!existsSync(from)) {
      if (extras.includes(rel) && !have.includes(rel)) problems.push(`${name}: listed extra ${rel} is missing in the project`);
      continue;
    }
    if (!statSync(from).isFile()) {
      problems.push(`${name}: ${rel} is not a regular file`);
      continue;
    }
    assertSourceInside(src, from); // throws if the source file escapes its project
    // Finding 20 (ALAT-315 review): the leaf guard for the machine file moved out of this
    // pass. A capture never writes the machine file, so a leaf link whose target stays
    // inside the project (the common CLAUDE.md -> AGENTS.md shape) captures its content;
    // the guard runs where the run would write through the machine file, at the refresh
    // action below.
    const to = join(data.dir, 'projects', name, rel);
    checkDestination(data.dir, to);
    // Canonical form (specs/canonical-form.md): the data repo never stores machine bytes,
    // so text is normalized to LF before the gates run; binary passes through untouched.
    const raw = readFileSync(from);
    const canon = canonicalizeBytes(`${name}/${rel}`, raw);
    if (canon.changed) notes.push(`projects/${name}/${rel}: normalized CRLF line endings to LF`);
    // Credential gate (codeguard-1-hardcoded-credentials), the same SHAPES the user capture
    // runs: a hit refuses the whole capture before any write and names file, line and shape,
    // never the value.
    const text = canon.bytes.toString('utf8');
    for (const [shapeName, shape] of SHAPES) {
      const hit = shape.exec(text);
      if (hit) problems.push(`${name}/${rel}:${lineOf(text, hit.index)}: possible ${shapeName}`);
    }
    plan.push({ key: `${name}/${rel}`, rel, from, src, to, bytes: canon.bytes, old: existsSync(to) ? readFileSync(to) : null });
  }
  for (const rel of have) {
    if (!existsSync(join(src, rel))) notes.push(`${rel} is gone in ${name}; delete projects/${name}/${rel} by hand if stale`);
  }
}
if (problems.length) {
  console.error(`Nothing synced. Fix:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

// Capture baselines (specs/capture-baseline.md): per captured file, a fingerprint of the
// snapshot bytes this machine last wrote or adopted. The record tells a machine edit
// (capture) from a snapshot that changed elsewhere (refresh the machine copy); when both
// moved, the file is a conflict and the run writes nothing — it never picks a side silently.
// A differing committed snapshot seen with no baseline refuses that file for the same
// reason: the capture never picks a side silently.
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
const actions = [];
const conflicts = [];
// The refresh actions whose machine file failed the ALAT-339 leaf guard. A refused
// refresh skips only that file (ALAT-371, finding 32): the machine copy keeps its
// bytes, every other file still syncs, and the run exits 1 with the listed files.
/** @type {{ key: string, from: string, message: string }[]} */
const refreshRefused = [];
/** @type {Record<string, string>} */
const updates = {};
const noBase = [];
/** @type {{ key: string, from: string, to: string, fpMachine: string, fpSnap: string }[]} */
const noBaseStale = [];
let added = 0, updated = 0, unchanged = 0, refreshed = 0;
for (const entry of plan) {
  const { key, rel, from, src, to, bytes, old } = entry;
  const fpMachine = fingerprint(key, bytes);
  const fpSnap = old ? fingerprint(key, old) : null;
  const base = baselines ? baselines[key] ?? null : null;
  if (old && fpMachine === fpSnap) { // unchanged: seed the baseline so the next run can judge
    unchanged++;
    if (stateUsable && base !== fpMachine) updates[key] = fpMachine;
    continue;
  }
  if (old && base !== null && base !== fpMachine && base !== fpSnap) {
    conflicts.push({ key, from });
    continue;
  }
  if (!firstCapture && old && base === null) {
    // First sight of a committed snapshot that differs, with no baseline: a capture
    // cannot tell a machine edit from a stale checkout copy that never provisioned,
    // and the stale case overwrites a newer committed file (OTTR-944, 2026-11-14).
    // Refuse this file; a provision writes the snapshot and seeds the baseline, so
    // the next capture sees the file unchanged. --first adopts the machine copy
    // instead: the onboarding path for a fresh data repo from examples/data.
    noBaseStale.push({ key, from, to, fpMachine, fpSnap: /** @type {string} */ (fpSnap) });
    continue;
  }
  if (base === null) noBase.push(key);
  if (old && fpMachine === base) { // the snapshot moved elsewhere, the machine still holds the captured state
    // The refresh writes through the machine file, so the ALAT-339 leaf guard applies
    // here and only here: a leaf symlink inside the project (statSync follows it,
    // assertSourceInside's realpath accepts it) or a multiply-linked file skips only
    // this refresh and is listed below — the other files still sync, and the exit
    // code still shows the incomplete run.
    try {
      checkDestination(src, from);
    } catch (err) {
      refreshRefused.push({ key, from, message: /** @type {Error} */ (err).message });
      continue;
    }
    actions.push({ key, rel, from, src, snap: old });
    continue;
  }
  // capture: a machine edit, a first run, or a snapshot file missing in the data repo
  actions.push({ key, to, bytes, old });
  if (stateUsable) updates[key] = fpMachine;
}
if (conflicts.length) {
  console.error('Nothing synced. Resolve by hand, then rerun:');
  for (const { key, from } of conflicts)
    console.error(`conflict: the snapshot ${join(data.dir, 'projects', key)} and the machine file ${from} both changed since the last capture; resolve by hand`);
  process.exit(1);
}
// ponytail: preflight is not a transaction — one snapshot copy may land before a later
// write fails; rerun after fixing the cause. Upgrade to staging+rename if atomicity matters.
/** @type {{ key: string, from: string, first: { rule: string, at: string | null } }[]} */
const rejected = [];
// ALAT-339: a guard throw at write time is a state change that landed between the leaf
// check and the write (a swap-in, a deletion), so the loop must not abort on it: the throw is
// caught per file, the file is listed, and the run exits 1 after the loop with its summary.
/** @type {{ key: string, from: string, message: string }[]} */
const writeRefused = [];
for (const a of actions) {
  if (a.snap) { // refresh: the committed snapshot is the newer truth, so the machine takes it
    // The refresh writes committed bytes into the checkout, where omp loads them as
    // always-on context, so .md/.mdc items pass the same hidden-character gate
    // install-projects.mjs applies; a laced snapshot is refused per file, the machine
    // copy stays, and the run exits 1 below.
    const rendered = renderForTarget(a.rel, canonicalizeBytes(a.rel, a.snap).bytes);
    if (/\.mdc?$/i.test(a.rel)) {
      const problems = ruleProblems(a.key, rendered.toString('utf8'), { frontmatter: false });
      if (problems.length) {
        rejected.push({ key: a.key, from: a.from, first: describeProblem(problems[0]) });
        continue;
      }
    }
    // The refresh rewrites a machine file, so the write carries the same guard install-
    // projects.mjs points at its destinations: the refresh action runs checkDestination on
    // the machine file before any write (the nlink and regular-file refusals of the
    // settled shapes), and this write-time re-check keeps covering a shape that lands
    // after that check, which writeFileSync would follow outside the workspace. writeFileInside re-runs
    // checkDestination right before the open and opens O_NOFOLLOW; the file's own mode is
    // passed so the enforced fchmod keeps it unchanged.
    try {
      writeFileInside(a.src, a.from, rendered, false, null, lstatSync(a.from).mode & 0o7777);
    } catch (err) {
      writeRefused.push({ key: a.key, from: a.from, message: /** @type {Error} */ (err).message });
      continue;
    }
    refreshed++;
    if (stateUsable) updates[a.key] = fingerprint(a.key, a.snap);
    console.log(`refreshed projects/${a.key} into ${a.from} (the snapshot changed elsewhere; the machine copy was unchanged)`);
    continue;
  }
  mkdirSync(dirname(a.to), { recursive: true });
  writeFileSync(a.to, a.bytes);
  if (a.old) { updated++; console.log(`updated  ${relative(data.dir, a.to)}`); }
  else { added++; console.log(`added    ${relative(data.dir, a.to)}`); }
}
if (rejected.length) {
  console.error('Nothing synced for these files. Fix the snapshot, then rerun:');
  for (const m of rejected)
    console.error(`hidden characters: the snapshot projects/${m.key} fails the .md/.mdc gate for ${m.from}; kept the machine copy, wrote nothing for it (${m.first.rule} at ${m.first.at})`);
}
if (noBaseStale.length) {
  console.error('Nothing synced for these files. Provision first or resolve by hand, then rerun:');
  for (const m of noBaseStale)
    console.error(`no baseline: the snapshot ${m.to} and the machine file ${m.from} differ and no capture baseline exists; wrote nothing for it (machine sha256 ${m.fpMachine}, snapshot sha256 ${m.fpSnap})`);
  console.error('tip: for the first capture of a fresh data repo copied from examples/data, rerun with --first');
}
if (refreshRefused.length) {
  console.error('Nothing synced for these files. Fix the project files, then rerun:');
  for (const m of refreshRefused)
    console.error(`refresh skipped: ${m.key}: ${m.message}; the snapshot cannot refresh that machine file, so replace it with a plain regular file or drop it from projects.json, then rerun`);
}
if (writeRefused.length) {
  console.error('Nothing synced for these files. Fix the project files, then rerun:');
  for (const m of writeRefused)
    console.error(`write refused: ${m.message}`);
}
for (const key of noBase) console.log(`note: projects/${key} has no capture baseline; captured the machine copy`);
notes.forEach(n => console.log(`note: ${n}`));
console.log(`${added} added, ${updated} updated, ${unchanged} unchanged${refreshed ? `, ${refreshed} refreshed` : ''} from ${root}`);
if (stateUsable && Object.keys(updates).length) {
  try {
    writeBaselines(root, '.alate/captured-projects.json', { ...baselines, ...updates });
  } catch (err) {
    console.log(`note: ${statePath}: could not write the capture baseline (${/** @type {Error} */ (err).message}); the next capture runs without one`);
  }
}
if (noBaseStale.length || rejected.length || refreshRefused.length || writeRefused.length) process.exit(1);
