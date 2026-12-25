#!/usr/bin/env node
// Release-review mutation gate: builds Stryker --mutate line-range specs from the lines
// changed since a git ref and runs both mutation configs on only those lines.
// Plain node only. Usage: node scripts/mutation-delta.mjs <git-ref> [<head-ref>]
//
// The diff is git diff -U0 <ref>: the single-endpoint form diffs against the WORKTREE,
// so the ranges always match the tree Stryker will sandbox, including uncommitted
// edits. The a/ and b/ prefixes are forced (diff.noprefix and diff.mnemonicPrefix are
// overridden), so the parsed keys never depend on the reviewer's git config. The
// optional second ref <head-ref> is the release-review two-ref form: it
// must resolve to HEAD, because the gate diffs the worktree and ranges that do not
// match it would mutate the wrong lines; any other commit exits 2 before the diff. A CLI --mutate value replaces the config's mutate array, and Stryker unions
// comma-split range patterns for the same file, so every spec repeats the exact
// repo-relative path per range. Stryker never errors pre-dry-run on an empty mutate
// list, so a config whose selected intersection is empty is skipped here instead.
//
// Each delta run passes a fresh --incrementalFile in a temporary directory that the loop
// deletes after the run. A prior full run's cache would merge mutants outside the changed
// ranges into the result (the incremental differ re-adds old out-of-scope mutants), so the
// score would stop being the changed lines' score. The fresh file also keeps the shared
// caches untouched, because Stryker writes the delta report to the fresh path.
// Both configs always run, even after a failure: a release review collects findings
// from both halves — this deliberately differs from the && chain in test:mutation.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** @typedef {[number, number]} LineRange — 1-based, both endpoints inclusive. */

// Both configs, in the exact order of the test:mutation chain.
const CONFIGS = [
  { name: 'server', file: 'stryker.config.mjs', configArg: null },
  { name: 'cli', file: 'stryker.cli.config.mjs', configArg: 'stryker.cli.config.mjs' },
];

/**
 * parseUnifiedDiffZero: the added-line ranges per file in `git diff -U0` output.
 * State machine per file: `diff --git ` resets, a `+++ ` line outside a hunk body sets
 * the current file, a `@@ ` header pushes [start, start + count - 1] for the new side
 * (an omitted count means 1; a count of 0 pushes nothing), and body lines — which with
 * -U0 all begin with +, - or \ — are ignored, so an added line that itself looks like
 * a header cannot misparse while a real following hunk header still ends the body.
 * Binary files, pure renames, mode-only changes and deleted files contribute no entry.
 * @param {string} text
 * @returns {Map<string, LineRange[]>}
 */
export const parseUnifiedDiffZero = text => {
  const files = new Map();
  let current = null;
  let ranges = [];
  let inHunk = false;
  const flush = () => {
    if (current !== null) {
      const merged = mergeRanges(ranges);
      if (merged.length > 0) files.set(current, merged);
    }
    ranges = [];
  };
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush();
      current = null;
      inHunk = false;
      continue;
    }
    if (inHunk && (line.startsWith('+') || line.startsWith('-') || line.startsWith('\\'))) continue;
    if (line.startsWith('+++ ')) {
      flush();
      current = parsePlusPath(line.slice(4));
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      const match = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match === null) throw new Error(`unparsable hunk header: ${line}`);
      const start = Number(match[2]);
      const count = match[3] === undefined ? 1 : Number(match[3]);
      if (count > 0 && current !== null) ranges.push([start, start + count - 1]);
      inHunk = true;
    }
  }
  flush();
  return files;
};

/**
 * parsePlusPath: the new-side path from a `+++ ` header body, or null for /dev/null.
 * Cuts a trailing tab field, strips the b/ prefix — the quoted branch included, git
 * quotes the prefix with the path — and decodes git's C-style quoting;
 * a quoted path JSON.parse cannot decode, or whose decode still looks octal-escaped,
 * fails loud — core.quotepath=off keeps real UTF-8 names raw, so octal escapes in a
 * quoted name mean an unreadable path.
 * @param {string} raw
 * @returns {string | null}
 */
const parsePlusPath = raw => {
  const firstTab = raw.indexOf('\t');
  const segment = firstTab === -1 ? raw : raw.slice(0, firstTab);
  if (segment.startsWith('"')) {
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(segment);
    let path = null;
    if (quoted !== null) {
      try {
        path = JSON.parse(`"${quoted[1]}"`);
      } catch {
        path = null;
      }
    }
    if (path === null) throw new Error(`unparsable quoted path in diff header: ${segment}`);
    if (/\\[0-7]{3}/.test(path)) throw new Error(`octal-escaped path in diff header: ${segment}`);
    // git quotes the whole header argument, prefix included, so the decoded name can
    // still carry the b/ prefix: strip it like the unquoted branch does.
    const unprefixed = path.startsWith('b/') ? path.slice(2) : path;
    return unprefixed === '' ? null : unprefixed;
  }
  if (segment === '/dev/null') return null;
  if (segment.startsWith('b/')) return segment.slice(2);
  return segment === '' ? null : segment;
};

/**
 * mergeRanges: sort by start, then merge overlapping and ADJACENT ranges into a new
 * array — merging adjacent changed ranges is lossless, no unchanged line falls inside.
 * Empty in, empty out.
 * @param {LineRange[]} ranges
 * @returns {LineRange[]}
 */
export const mergeRanges = ranges => {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && start <= last[1] + 1) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
};

/**
 * matchGlob: minimal glob for config mutate patterns — `**` spans path separators,
 * `*` and `?` do not cross `/`, everything else literal, case-sensitive.
 * @param {string} pattern
 * @param {string} path
 * @returns {boolean}
 */
export const matchGlob = (pattern, path) => {
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        source += '.*';
        i++;
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${source}$`).test(path);
};

/**
 * selectFiles: for every changed path walk the mutate patterns in order — a
 * `!`-prefixed match disables the path, a plain match enables it, later patterns win
 * (Stryker's order semantics) — and keep the paths that end enabled, with their ranges.
 * @param {Map<string, LineRange[]>} changed
 * @param {readonly string[]} mutatePatterns
 * @returns {Map<string, LineRange[]>}
 */
export const selectFiles = (changed, mutatePatterns) => {
  const selected = new Map();
  for (const [path, ranges] of changed) {
    let enabled = false;
    for (const pattern of mutatePatterns) {
      if (pattern.startsWith('!')) {
        if (matchGlob(pattern.slice(1), path)) enabled = false;
      } else if (matchGlob(pattern, path)) {
        enabled = true;
      }
    }
    if (enabled) selected.set(path, ranges);
  }
  return selected;
};

/**
 * buildMutateSpecs: one `path:start-end` spec per range, the path repeating per range —
 * that is how Stryker unions ranges — all joined with `,`. Git cannot produce a range
 * with start < 1 or end < start; one that appears still fails loud.
 * @param {Map<string, LineRange[]>} selected
 * @returns {string}
 */
export const buildMutateSpecs = selected => {
  const specs = [];
  for (const [path, ranges] of selected) {
    for (const [start, end] of ranges) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        throw new Error(`invalid line range ${start}-${end} for ${path}`);
      }
      specs.push(`${path}:${start}-${end}`);
    }
  }
  return specs.join(',');
};

/**
 * formatWall: whole seconds as `Xh Ym Zs` / `Ym Zs` / `Zs`, no decimals.
 * @param {number} milliseconds
 * @returns {string}
 */
const formatWall = milliseconds => {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
};

/**
 * loadConfig: dynamic import of a Stryker config at the repo root; its default export
 * must carry a non-empty array of string mutate patterns.
 * @param {string} root
 * @param {string} file
 * @returns {Promise<{ mutate: readonly string[] }>}
 */
const loadConfig = async (root, file) => {
  let mod;
  try {
    mod = await import(pathToFileURL(join(root, file)));
  } catch (error) {
    throw new Error(`failed to load ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const mutate = mod?.default?.mutate;
  if (!Array.isArray(mutate) || mutate.length === 0 || !mutate.every(pattern => typeof pattern === 'string')) {
    throw new Error(`${file} has no mutate list`);
  }
  return /** @type {{ mutate: readonly string[] }} */ ({ mutate });
};

/**
 * worktreeDiff: the gate's `git diff -U0` of the worktree against a base. The explicit
 * a/ and b/ prefixes with the diff.noprefix=false and diff.mnemonicPrefix=false
 * overrides keep a reviewer's git config from changing the header paths: a w/ or
 * prefixless path would parse to a key no mutate entry matches, and the gate would go
 * green with zero mutants selected.
 * @param {string} base
 * @param {string} cwd
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
export const worktreeDiff = (base, cwd) =>
  spawnSync('git', [
    '-c', 'core.quotepath=off', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false',
    'diff', '-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', base,
  ], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/**
 * main: verify the base ref, diff the worktree against it, and run each Stryker config
 * on the changed lines of its mutate set. An optional second argument names the head
 * ref and must resolve to HEAD, or the run exits 2 before the diff. Usage and
 * environment errors exit 2; a failed Stryker run marks exit 1 after both configs ran.
 * @returns {Promise<void>}
 */
export const main = async () => {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2) {
    console.error('usage: node scripts/mutation-delta.mjs <git-ref> [<head-ref>]');
    process.exitCode = 2;
    return;
  }
  const [ref, headRef] = args;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const baseRev = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: root, encoding: 'utf8' });
    if (baseRev.error) {
      console.error(`mutation-delta: git failed: ${baseRev.error.message}`);
      process.exitCode = 2;
      return;
    }
    if (baseRev.status !== 0) {
      console.error(`mutation-delta: unknown ref ${ref}`);
      process.exitCode = 2;
      return;
    }
    if (headRef !== undefined) {
      const headRev = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${headRef}^{commit}`], { cwd: root, encoding: 'utf8' });
      if (headRev.error) {
        console.error(`mutation-delta: git failed: ${headRev.error.message}`);
        process.exitCode = 2;
        return;
      }
      if (headRev.status !== 0) {
        console.error(`mutation-delta: unknown head ref ${headRef}`);
        process.exitCode = 2;
        return;
      }
      const headCommit = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root, encoding: 'utf8' });
      if (headCommit.error || headCommit.status !== 0) {
        console.error(`mutation-delta: git failed: ${(headCommit.error?.message ?? headCommit.stderr ?? '').trim()}`);
        process.exitCode = 2;
        return;
      }
      if (headRev.stdout.trim() !== headCommit.stdout.trim()) {
        console.error(`mutation-delta: head ref ${headRef} is not HEAD (resolves to ${headRev.stdout.trim()}, HEAD is ${headCommit.stdout.trim()}); the delta gate diffs the worktree, so the second ref must resolve to HEAD`);
        process.exitCode = 2;
        return;
      }
    }
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    // spawnSync leaves error undefined (not null) on success, so every check here is
    // truthy, never `!== null`.
    if (status.error || status.status !== 0) {
      console.error(`mutation-delta: git failed: ${(status.error?.message ?? status.stderr ?? '').trim()}`);
      process.exitCode = 2;
      return;
    }
    if (status.stdout.trim() !== '') {
      console.log('[mutation-delta] note: the worktree has uncommitted changes; ranges derive from the worktree diff');
    }
    const diff = worktreeDiff(ref, root);
    if (diff.error || diff.status !== 0) {
      console.error(`mutation-delta: git failed: ${(diff.error?.message ?? diff.stderr ?? '').trim()}`);
      process.exitCode = 2;
      return;
    }
    const changed = parseUnifiedDiffZero(diff.stdout);
    const bin = join(root, 'node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js');
    if (!existsSync(bin)) {
      console.error('mutation-delta: stryker bin not found; run npm ci first');
      process.exitCode = 2;
      return;
    }
    const totalStart = Date.now();
    let failed = false;
    for (const { name, file, configArg } of CONFIGS) {
      const { mutate } = await loadConfig(root, file);
      const selected = selectFiles(changed, mutate);
      const specs = buildMutateSpecs(selected);
      if (specs === '') {
        console.log(`[mutation-delta] ${name} config: no changed lines in its mutate set since ${ref}; skipped`);
        continue;
      }
      for (const [path, ranges] of selected) {
        console.log(`[mutation-delta] ${name} config: ${path}: ${ranges.map(([start, end]) => `${start}-${end}`).join(', ')}`);
      }
      const deltaTmp = mkdtempSync(join(tmpdir(), 'alate-mutation-delta-'));
      const incrementalFile = join(deltaTmp, `${name}-stryker-incremental.json`);
      try {
        const start = Date.now();
        const run = spawnSync(process.execPath, [bin, 'run', ...(configArg === null ? [] : [configArg]), '--incrementalFile', incrementalFile, '--mutate', specs], {
          cwd: root,
          stdio: 'inherit',
        });
        console.log(`[mutation-delta] ${name} config: exit ${run.status ?? 1}, wall ${formatWall(Date.now() - start)}`);
        if ((run.status ?? 1) !== 0) failed = true;
      } finally {
        rmSync(deltaTmp, { recursive: true, force: true });
      }
    }
    console.log(`[mutation-delta] total wall ${formatWall(Date.now() - totalStart)}`);
    process.exitCode = failed ? 1 : 0;
  } catch (error) {
    console.error(`mutation-delta: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
