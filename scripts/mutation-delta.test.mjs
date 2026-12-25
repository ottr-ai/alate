// Self-check for scripts/mutation-delta.mjs: node scripts/mutation-delta.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildMutateSpecs, matchGlob, mergeRanges, parseUnifiedDiffZero, selectFiles, worktreeDiff } from './mutation-delta.mjs';

// Diff fixtures parse to the exact expected entries (compared as entry arrays in
// diff order).
const parse = text => [...parseUnifiedDiffZero(text).entries()];

// Multi-file diff with index and --- noise: metadata lines are ignored, each file
// keeps its own ranges.
assert.deepEqual(parse([
  'diff --git a/a.mjs b/a.mjs',
  'index 83db48f..f26f4b1 100644',
  '--- a/a.mjs',
  '+++ b/a.mjs',
  '@@ -3,0 +4,2 @@ guard',
  '+first',
  '+second',
  'diff --git a/lib/b.mjs b/lib/b.mjs',
  'index 01d0f07..02e4c17 100644',
  '--- a/lib/b.mjs',
  '+++ b/lib/b.mjs',
  '@@ -7 +7 @@ label',
  '-old line',
  '+new line',
].join('\n')), [['a.mjs', [[4, 5]]], ['lib/b.mjs', [[7, 7]]]]);

// Pure addition hunk: the new side covers exactly the added lines.
assert.deepEqual(parse([
  'diff --git a/add.md b/add.md',
  '--- a/add.md',
  '+++ b/add.md',
  '@@ -10,0 +11,3 @@',
  '+one',
  '+two',
  '+three',
].join('\n')), [['add.md', [[11, 13]]]]);

// Pure deletion hunk (+5,0): no added lines, no entry.
assert.deepEqual(parse([
  'diff --git a/gone.md b/gone.md',
  '--- a/gone.md',
  '+++ b/gone.md',
  '@@ -5,3 +5,0 @@',
  '-a',
  '-b',
  '-c',
].join('\n')), []);

// Mixed delete + add hunk: the new side counts the four added lines.
assert.deepEqual(parse([
  'diff --git a/mixed.md b/mixed.md',
  '--- a/mixed.md',
  '+++ b/mixed.md',
  '@@ -5,3 +5,4 @@',
  '-a',
  '-b',
  '-c',
  '+a2',
  '+b2',
  '+c2',
  '+d2',
].join('\n')), [['mixed.md', [[5, 8]]]]);

// Counts omitted mean one: @@ -5 +5 @@ replaces exactly line 5.
assert.deepEqual(parse([
  'diff --git a/one.md b/one.md',
  '--- a/one.md',
  '+++ b/one.md',
  '@@ -5 +5 @@',
  '-was',
  '+is',
].join('\n')), [['one.md', [[5, 5]]]]);

// New file: --- /dev/null, -0,0 +1,3.
assert.deepEqual(parse([
  'diff --git a/new.md b/new.md',
  'new file mode 100644',
  'index 0000000..b5a1b5a',
  '--- /dev/null',
  '+++ b/new.md',
  '@@ -0,0 +1,3 @@',
  '+a',
  '+b',
  '+c',
].join('\n')), [['new.md', [[1, 3]]]]);

// Deleted file (+++ /dev/null): no entry.
assert.deepEqual(parse([
  'diff --git a/old.md b/old.md',
  'deleted file mode 100644',
  'index b5a1b5a..0000000',
  '--- a/old.md',
  '+++ /dev/null',
  '@@ -1,3 +0,0 @@',
  '-a',
  '-b',
  '-c',
].join('\n')), []);

// Binary file: no hunks, no entry.
assert.deepEqual(parse([
  'diff --git a/blob.bin b/blob.bin',
  'index 83db48f..f26f4b1 100644',
  'Binary files a/blob.bin and b/blob.bin differ',
].join('\n')), []);

// Pure rename: no hunks, no entry.
assert.deepEqual(parse([
  'diff --git a/old-name.md b/new-name.md',
  'similarity index 100%',
  'rename from old-name.md',
  'rename to new-name.md',
].join('\n')), []);

// \ No newline at end of file lines are body noise, never headers.
assert.deepEqual(parse([
  'diff --git a/nl.md b/nl.md',
  '--- a/nl.md',
  '+++ b/nl.md',
  '@@ -1 +1 @@',
  '-last',
  '\\ No newline at end of file',
  '+last v2',
  '\\ No newline at end of file',
].join('\n')), [['nl.md', [[1, 1]]]]);

// Added body lines that look like headers (content "++ x" renders as "+++ x", content
// "@@ ..." renders as "+@@ ...") stay body, and the real second hunk still ends the
// first body: two ranges of one file stay separate across the gap.
assert.deepEqual(parse([
  'diff --git a/tricky.mjs b/tricky.mjs',
  '--- a/tricky.mjs',
  '+++ b/tricky.mjs',
  '@@ -1,2 +1,4 @@',
  '+++ x',
  '+@@ -9,9 +9,9 @@ decoy',
  '++++ y',
  '+real',
  '@@ -20 +21 @@',
  '-gone',
  '+back',
].join('\n')), [['tricky.mjs', [[1, 4], [21, 21]]]]);

// Two plain hunks in one file.
assert.deepEqual(parse([
  'diff --git a/twice.mjs b/twice.mjs',
  '--- a/twice.mjs',
  '+++ b/twice.mjs',
  '@@ -3,0 +4,2 @@',
  '+a',
  '+b',
  '@@ -40,0 +41,2 @@',
  '+c',
  '+d',
].join('\n')), [['twice.mjs', [[4, 5], [41, 42]]]]);

// Adjacent changed ranges of one file merge — no unchanged line falls inside.
assert.deepEqual(parse([
  'diff --git a/adjacent.mjs b/adjacent.mjs',
  '--- a/adjacent.mjs',
  '+++ b/adjacent.mjs',
  '@@ -3,0 +4,2 @@',
  '+a',
  '+b',
  '@@ -5,0 +6,2 @@',
  '+c',
  '+d',
].join('\n')), [['adjacent.mjs', [[4, 7]]]]);

// git-quoted path with a space: git quotes the whole header argument, so the decoded
// name still carries the b/ prefix and the parser strips it.
assert.deepEqual(parse([
  'diff --git a/with space.md b/with space.md',
  '--- a/with space.md',
  '+++ "b/with space.md"',
  '@@ -2 +2 @@',
  '+quoted',
].join('\n')), [['with space.md', [[2, 2]]]]);

// Unparsable hunk header after a +++ line: fails loud, naming the line.
assert.throws(
  () => parseUnifiedDiffZero(['diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ garbage @@', '+x'].join('\n')),
  error => error instanceof Error && error.message.includes('@@ garbage @@'),
);

// A git-quoted path JSON.parse cannot decode (octal escape) fails loud.
assert.throws(
  () => parseUnifiedDiffZero(['diff --git a/w.md b/w.md', '+++ "b/\\346.md"', '@@ -1 +1 @@', '+x'].join('\n')),
  error => error instanceof Error && error.message.includes('unparsable quoted path'),
);

// mergeRanges: unsorted input sorts, overlaps and adjacency merge, gaps stay.
assert.deepEqual(mergeRanges([[5, 6], [1, 2]]), [[1, 2], [5, 6]]);
assert.deepEqual(mergeRanges([[1, 3], [2, 5]]), [[1, 5]]);
assert.deepEqual(mergeRanges([[1, 3], [4, 6]]), [[1, 6]]);
assert.deepEqual(mergeRanges([[1, 2], [4, 5]]), [[1, 2], [4, 5]]);
assert.deepEqual(mergeRanges([[1, 5], [2, 3], [3, 4]]), [[1, 5]]);
assert.deepEqual(mergeRanges([[7, 7]]), [[7, 7]]);
assert.deepEqual(mergeRanges([]), []);

// matchGlob: exact paths, * and ? stay inside one segment, ** spans separators.
assert.equal(matchGlob('server.ts', 'server.ts'), true);
assert.equal(matchGlob('server.ts', 'web/server.ts'), false);
assert.equal(matchGlob('server.ts', 'Server.ts'), false);
assert.equal(matchGlob('lib/*.mjs', 'lib/data.mjs'), true);
assert.equal(matchGlob('lib/*.mjs', 'lib/sub/data.mjs'), false);
assert.equal(matchGlob('lib/*.mjs', 'lib/data.ts'), false);
assert.equal(matchGlob('**', 'a/b/c.mjs'), true);
assert.equal(matchGlob('lib/**', 'lib/a/b.mjs'), true);
assert.equal(matchGlob('server.t?', 'server.ts'), true);
assert.equal(matchGlob('server.t?', 'server.t/x'), false);

// selectFiles: real-shaped exact lists keep their files and drop the rest.
const serverMutate = ['server.ts', 'web/dashboard.mjs', 'lib/updates.mjs', 'lib/server-worker.mjs'];
assert.deepEqual([...selectFiles(new Map([
  ['server.ts', [[1, 2]]],
  ['README.md', [[3, 4]]],
  ['lib/updates.mjs', [[9, 10]]],
]), serverMutate).entries()], [['server.ts', [[1, 2]]], ['lib/updates.mjs', [[9, 10]]]]);

// A ! exclusion wins over an earlier positive.
assert.deepEqual([...selectFiles(new Map([['lib/keep.mjs', [[2, 3]]]]), ['lib/*.mjs', '!lib/keep.mjs']).entries()], []);

// A later positive re-enables after an earlier ! (order semantics).
assert.deepEqual([...selectFiles(new Map([['lib/keep.mjs', [[2, 3]]]]), ['lib/*.mjs', '!lib/keep.mjs', 'lib/keep.mjs']).entries()], [['lib/keep.mjs', [[2, 3]]]]);

// A path matching nothing stays out.
assert.deepEqual([...selectFiles(new Map([['notes.md', [[1, 1]]]]), serverMutate).entries()], []);

// buildMutateSpecs: the path repeats per range — that is how Stryker unions ranges —
// and multiple files join with ,.
assert.equal(buildMutateSpecs(new Map([['f.mjs', [[1, 2], [5, 6]]]])), 'f.mjs:1-2,f.mjs:5-6');
assert.equal(buildMutateSpecs(new Map([['a.ts', [[10, 20]]], ['b.ts', [[3, 3]]]])), 'a.ts:10-20,b.ts:3-3');

// Git cannot produce an invalid range; one that appears fails loud.
assert.throws(() => buildMutateSpecs(new Map([['f.mjs', [[0, 5]]]])), /invalid line range/);
assert.throws(() => buildMutateSpecs(new Map([['f.mjs', [[6, 4]]]])), /invalid line range/);

// Config smoke against the real configs: each mutate list selects its own files and
// never selects docs, so a README-only change skips both configs.
const serverCfg = (await import('../stryker.config.mjs')).default;
const cliCfg = (await import('../stryker.cli.config.mjs')).default;
for (const [name, cfg] of [['stryker.config.mjs', serverCfg], ['stryker.cli.config.mjs', cliCfg]]) {
  assert.ok(
    Array.isArray(cfg.mutate) && cfg.mutate.length > 0 && cfg.mutate.every(pattern => typeof pattern === 'string'),
    `${name} carries a non-empty string mutate list`,
  );
}
assert.deepEqual([...selectFiles(new Map([['server.ts', [[10, 20]]]]), serverCfg.mutate).entries()], [['server.ts', [[10, 20]]]]);
assert.equal(selectFiles(new Map([['README.md', [[1, 2]]]]), serverCfg.mutate).size, 0);
assert.deepEqual([...selectFiles(new Map([['install-user.mjs', [[1, 9]]]]), cliCfg.mutate).entries()], [['install-user.mjs', [[1, 9]]]]);
assert.equal(selectFiles(new Map([['README.md', [[1, 2]]]]), cliCfg.mutate).size, 0);

// The CLI break comment's "still-alive targets" mention stays anchored: the sentence
// before it names the survivor cluster and its killed count, so the mention's count is
// a derived remainder, not a bare number (ALAT-361 send-back: a comment rewrite kept
// the mention and dropped its definition, and a reader could take the 30 as the full
// survivor set of the 82.27 run).
const cliComment = readFileSync(new URL('../stryker.cli.config.mjs', import.meta.url), 'utf8')
  .replace(/\n\s*\/\/ ?/g, ' ');
const mentionAt = cliComment.indexOf('still-alive targets');
assert.notEqual(mentionAt, -1, 'the CLI break comment keeps its still-alive targets mention');
const origin = cliComment.slice(0, mentionAt).match(/Of the (\d+) survivors in the (\S+) target clusters, (\d+) are killed/);
assert.ok(origin, 'the still-alive targets mention keeps its origin sentence (total survivors, cluster date, killed count) before it');
assert.equal(
  Number(/(\d+) still-alive targets/.exec(cliComment)[1]),
  Number(origin[1]) - Number(origin[3]),
  'the still-alive count must equal the origin total minus the origin killed count',
);

// Prefix hardening: a reviewer's diff.noprefix or diff.mnemonicPrefix must not change
// the parsed keys, so the gate's diff forces the a/ and b/ prefixes and overrides both
// settings. The fixture is a scratch repo whose worktree change touches a real
// mutate-set name (server.ts): the pipeline below selects the file and prints its
// range where the unfixed parser only produced keys that select nothing.
const prefixRoot = mkdtempSync(join(tmpdir(), 'alat-delta-prefix-'));
writeFileSync(join(prefixRoot, 'package.json'), '{}');
writeFileSync(join(prefixRoot, 'server.ts'), 'const a = 1;\nconst b = 2;\n');
const gitp = (...args) => spawnSync('git', args, { cwd: prefixRoot, encoding: 'utf8' });
gitp('init', '-q');
gitp('config', 'user.email', 'gate@example.com');
gitp('config', 'user.name', 'prefix gate');
gitp('add', '.');
gitp('commit', '-qm', 'init');
writeFileSync(join(prefixRoot, 'server.ts'), 'const a = 1;\nconst b = 22;\n');
for (const [setting, value] of [['diff.mnemonicPrefix', 'true'], ['diff.noprefix', 'true']]) {
  gitp('config', setting, value);
  const diff = worktreeDiff('HEAD', prefixRoot);
  assert.equal(diff.status, 0, diff.stderr);
  const changed = parseUnifiedDiffZero(diff.stdout);
  assert.deepEqual([...changed.keys()], ['server.ts'], `${setting}: keys must stay plain, got: ${[...changed.keys()].join(', ')}`);
  const selected = selectFiles(changed, serverCfg.mutate);
  assert.deepEqual([...selected.keys()], ['server.ts'], `${setting}: the mutate-set file must stay selected`);
  assert.equal(buildMutateSpecs(selected), 'server.ts:2-2', `${setting}: the range must survive the forced prefixes`);
}
rmSync(prefixRoot, { recursive: true, force: true });

// Property test with a self-contained seeded generator: no lib/data.mjs import here —
// this file must not reach a mutated file. mulberry32, fixed seed, runs via PROP_RUNS.
const SEED = 42;
const runs = Number(process.env.PROP_RUNS ?? 200);
if (!Number.isSafeInteger(runs) || runs < 1) {
  throw new Error(`PROP_RUNS: expected a safe integer >= 1, got '${process.env.PROP_RUNS ?? ''}'`);
}

const mulberry32 = seed => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const int = (rng, max) => Math.floor(rng() * (max + 1));

// genDiff: 1-4 old files of 0-30 lines, then 1-6 random splices (delete d lines at
// position p, insert a lines; d and a may each be 0), rendered as a git diff -U0 text
// with realistic noise. Returns { text, expected } where expected is the exact entry
// list parseUnifiedDiffZero must return: the maximal runs of added lines, derived
// from the final token array, so it never depends on hunk boundaries.
const genDiff = rng => {
  const fileCount = 1 + int(rng, 3);
  const files = [];
  for (let f = 0; f < fileCount; f++) {
    const oldTotal = int(rng, 30);
    // tokens: an old line keeps its 0-based old index, an added line is -1.
    const tokens = Array.from({ length: oldTotal }, (_, i) => i);
    files.push({ name: `f${f}.mjs`, oldTotal, tokens });
  }
  const editCount = 1 + int(rng, 5);
  for (let e = 0; e < editCount; e++) {
    const file = files[int(rng, fileCount - 1)];
    const p = int(rng, file.tokens.length);
    const d = Math.min(int(rng, 4), file.tokens.length - p);
    const a = int(rng, 3);
    file.tokens.splice(p, d, ...Array.from({ length: a }, () => -1));
  }
  const lines = [];
  const expected = [];
  let addedCounter = 0;
  for (const file of files) {
    const { tokens, oldTotal, name } = file;
    const survivors = [];
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] !== -1) survivors.push([i, tokens[i]]);
    }
    const runs = [];
    let runStart = -1;
    for (let i = 0; i <= tokens.length; i++) {
      const added = i < tokens.length && tokens[i] === -1;
      if (added && runStart === -1) runStart = i;
      if (!added && runStart !== -1) {
        runs.push([runStart + 1, i]);
        runStart = -1;
      }
    }
    if (runs.length === 0) {
      // A file with no added lines still shows up as a hunk-less or deletion-only
      // diff; parseUnifiedDiffZero must not report it.
      if (rng() < 0.3) {
        lines.push(`diff --git a/${name} b/${name}`, `Binary files a/${name} and b/${name} differ`);
      }
      continue;
    }
    expected.push([name, runs]);
    lines.push(`diff --git a/${name} b/${name}`);
    if (oldTotal === 0) lines.push('new file mode 100644');
    if (rng() < 0.7) {
      lines.push(`index ${(addedCounter * 37 + 1).toString(16).padStart(7, '0')}..${(addedCounter * 53 + 2).toString(16).padStart(7, '0')} 100644`);
    }
    lines.push(oldTotal === 0 ? '--- /dev/null' : `--- a/${name}`);
    lines.push(`+++ b/${name}`);
    // One hunk per region between consecutive surviving old lines (head, middles,
    // tail): each region pairs an added run with the removed old gap it sits in.
    const regionCount = survivors.length;
    const hunks = [];
    for (let i = 0; i <= regionCount; i++) {
      const prev = i === 0 ? null : survivors[i - 1];
      const next = i === regionCount ? null : survivors[i];
      const prevOld = prev === null ? -1 : prev[1];
      const nextOld = next === null ? oldTotal : next[1];
      const from = prev === null ? 0 : prev[0] + 1;
      const to = next === null ? tokens.length - 1 : next[0] - 1;
      const runLen = to - from + 1;
      const gapLen = nextOld - prevOld - 1;
      if (runLen === 0 && gapLen === 0) continue;
      const oldStart = gapLen === 0 ? prevOld + 1 : prevOld + 2;
      const newStart = runLen === 0 ? from : from + 1;
      const oldSpec = gapLen === 1 ? `${oldStart}` : `${oldStart},${gapLen}`;
      const newSpec = runLen === 1 ? `${newStart}` : `${newStart},${runLen}`;
      const body = [];
      for (let old = prevOld + 1; old < nextOld; old++) body.push(`-old ${old + 1}`);
      for (let k = 0; k < runLen; k++) body.push(`+new ${addedCounter++}`);
      hunks.push([`@@ -${oldSpec} +${newSpec} @@${rng() < 0.3 ? ` ctx${i}` : ''}`, ...body]);
    }
    if (rng() < 0.15) hunks[hunks.length - 1].push('\\ No newline at end of file');
    for (const hunk of hunks) lines.push(...hunk);
  }
  return { text: lines.join('\n'), expected };
};

const rng = mulberry32(SEED);
for (let i = 1; i <= runs; i++) {
  const { text, expected } = genDiff(rng);
  let actual;
  try {
    actual = parse(text);
  } catch (error) {
    console.error(`PROP seed=${SEED} run=${i} threw:\n--- diff text ---\n${text}\n--- end ---`);
    throw error;
  }
  try {
    assert.deepEqual(actual, expected);
  } catch (error) {
    console.error(`PROP seed=${SEED} run=${i} mismatch\nexpected: ${JSON.stringify(expected)}\nactual: ${JSON.stringify(actual)}\n--- diff text ---\n${text}\n--- end ---`);
    throw error;
  }
}

// mergeRanges property: output is sorted, non-overlapping, holds no adjacent pair, and
// covers exactly the same lines as the shuffled input.
const cover = ranges => {
  const set = new Set();
  for (const [start, end] of ranges) {
    for (let n = start; n <= end; n++) set.add(n);
  }
  return set;
};
for (let i = 1; i <= runs; i++) {
  const input = [];
  for (let k = 0, count = 1 + int(rng, 7); k < count; k++) {
    const start = 1 + int(rng, 29);
    input.push([start, start + int(rng, 9)]);
  }
  for (let k = input.length - 1; k > 0; k--) {
    const j = int(rng, k);
    [input[k], input[j]] = [input[j], input[k]];
  }
  const out = mergeRanges(input);
  for (let k = 0; k < out.length; k++) {
    assert.ok(out[k][0] <= out[k][1], `run ${i}: range ${k} is not a valid range`);
    if (k > 0) assert.ok(out[k][0] > out[k - 1][1] + 1, `run ${i}: ranges ${k - 1} and ${k} overlap or touch`);
  }
  assert.equal(cover(out).size, cover(input).size, `run ${i} changed the covered lines: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
}

console.log(`EVIDENCE seed=${SEED} runs=${runs} ok`);

// CLI behavior: usage, unknown-ref and non-HEAD head-ref failures exit 2 before any
// Stryker spawn, so these spawns are chain-safe. A successful full run is never spawned
// here; the throwaway-repo cases below run the whole gate with a fake Stryker bin.
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');
const script = join(root, 'scripts', 'mutation-delta.mjs');
let cli = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
assert.equal(cli.status, 2, cli.stderr);
assert.ok(cli.stderr.includes('usage'), cli.stderr);
cli = spawnSync(process.execPath, [script, 'a-ref', 'another-ref', 'a-third'], { cwd: root, encoding: 'utf8' });
assert.equal(cli.status, 2, cli.stderr);
assert.ok(cli.stderr.includes('usage'), cli.stderr);
cli = spawnSync(process.execPath, [script, 'no-such-ref-xyz'], { cwd: root, encoding: 'utf8' });
assert.equal(cli.status, 2, cli.stderr);
assert.ok(cli.stderr.includes('no-such-ref-xyz'), cli.stderr);
// The two-ref release-review form: a head ref that resolves to another commit, and one
// that resolves nowhere, both refuse with exit 2 and a message naming the head ref.
cli = spawnSync(process.execPath, [script, 'HEAD', 'HEAD~1'], { cwd: root, encoding: 'utf8' });
assert.equal(cli.status, 2, cli.stderr);
assert.ok(cli.stderr.includes('HEAD~1'), cli.stderr);
// A full checkout resolves HEAD~1 to the parent commit and gets the "not HEAD" message;
// the CI checkout is shallow (actions/checkout fetches one commit), HEAD~1 does not
// resolve there, and the unknown-ref refusal is the correct answer. The sharp message
// pins only where the parent commit exists.
if (spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}'], { cwd: root }).status === 0) {
  assert.ok(cli.stderr.includes('not HEAD'), cli.stderr);
}
cli = spawnSync(process.execPath, [script, 'HEAD', 'no-such-head-ref-xyz'], { cwd: root, encoding: 'utf8' });
assert.equal(cli.status, 2, cli.stderr);
assert.ok(cli.stderr.includes('no-such-head-ref-xyz'), cli.stderr);

// End-to-end cases for the delta gate, each inside a throwaway git repo. mkDeltaRepo
// copies the gate script into <repo>/scripts: the script derives its root from its own
// file location, so the copy makes the whole gate run against the scratch repo. That is
// what removes the old host-state gate, and no assertion below reads the real
// checkout's git state.
//
// FAKE_BIN is the fake Stryker CLI source. CommonJS, because the scratch repo has no
// package.json. It pins the Stryker facts the fix relies on: a missing incremental
// baseline merges nothing, a present baseline re-adds every stored mutant outside the
// current mutate scope, and the exit code fails when the score of all result mutants
// sits below thresholds.break. The source holds no backticks and no template
// placeholders, because it lives inside a template literal.
const FAKE_BIN = `// Fake Stryker CLI. CommonJS, because the scratch repo has no package.json. The gate
// spawns it with cwd at the repo root, like the real gate spawns the real CLI.
const fs = require('node:fs');
const path = require('node:path');
const pathToFileURL = require('node:url').pathToFileURL;

// Record the argv first: a crash later in the run still leaves this invocation on the
// record file.
fs.appendFileSync(process.env.FAKE_STRYKER_RECORD, JSON.stringify(process.argv.slice(2)) + '\\n');

const args = process.argv.slice(2);

(async () => {
  const runAt = args.indexOf('run');
  const rest = runAt === -1 ? args : args.slice(runAt + 1);
  // The config file argument, when present, sits before the first flag: the real CLI
  // parses option values after their flags, so a value token can never be the
  // positional [configFile]. The server config passes no config argument, the cli
  // config passes stryker.cli.config.mjs.
  const configArg = rest.length > 0 && !rest[0].startsWith('-') ? rest[0] : null;
  const mutateAt = args.indexOf('--mutate');
  if (mutateAt === -1 || args[mutateAt + 1] === undefined) {
    console.error('fake stryker: no --mutate value; refusing to guess');
    process.exit(3);
  }
  const configName = configArg === null ? 'stryker.config.mjs' : configArg;
  const config = (await import(pathToFileURL(path.join(process.cwd(), configName)))).default;
  // The --incrementalFile flag value wins over the config value, like the real option
  // merge (config-reader.js deepMerge puts CLI options last). The fallback to the
  // config value is what makes scenario A red before the fix: the unfixed gate passes
  // no flag, so the bin reads the shared stale cache.
  const incAt = args.indexOf('--incrementalFile');
  const baselinePath = incAt === -1 ? config.incrementalFile : args[incAt + 1];

  // The in-scope mutant list: one Killed mutant per range, at the range start line.
  const mutants = [];
  for (const spec of args[mutateAt + 1].split(',')) {
    const colon = spec.lastIndexOf(':');
    const dash = spec.indexOf('-', colon + 1);
    mutants.push({
      file: spec.slice(0, colon),
      start: Number(spec.slice(colon + 1, dash)),
      end: Number(spec.slice(dash + 1)),
      status: 'Killed',
    });
  }

  // Emulate the real incremental differ: it re-adds every stored mutant outside the
  // current mutate scope (node_modules/@stryker-mutator/core/dist/src/mutants/
  // incremental-differ.js lines 132-158, "Make sure that old mutants that didn't run
  // this time around aren't forgotten"). A stale shared cache therefore drags the
  // score with out-of-scope survivors. A missing baseline file merges nothing, like
  // MutantTestPlanner.incrementalDiff without a read incremental report.
  if (baselinePath !== undefined && fs.existsSync(baselinePath)) {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    for (const [file, data] of Object.entries(baseline.files || {})) {
      for (const stored of (data.mutants || [])) {
        const line = stored.location.start.line;
        const inScope = mutants.some(m => m.file === file && line >= m.start && line <= m.end);
        if (!inScope) {
          mutants.push({ file, start: line, end: line, status: stored.status });
        }
      }
    }
  }

  // The real exit rule: fail when the score of all result mutants sits below
  // thresholds.break.
  const killed = mutants.filter(m => m.status === 'Killed').length;
  const score = 100 * killed / mutants.length;
  // The real Stryker writes the run report to options.incrementalFile when incremental
  // stays on (node_modules/@stryker-mutator/core/dist/src/reporters/
  // mutation-test-report-helper.js lines 120-131), so the write lands on whatever path
  // the gate points the option at. The fake bin writes the same shape it reads as a
  // baseline, so a reused or shared path changes the cache it points at.
  if (baselinePath !== undefined) {
    const files = {};
    for (const m of mutants) {
      (files[m.file] ??= { mutants: [] }).mutants.push({
        id: m.file + ':' + m.start,
        status: m.status,
        location: { start: { line: m.start, column: 1 }, end: { line: m.end, column: 2 } },
      });
    }
    fs.writeFileSync(baselinePath, JSON.stringify({ files }, null, 2));
  }
  process.exit(score < config.thresholds.break ? 1 : 0);
})().catch(error => {
  console.error('fake stryker failed: ' + (error instanceof Error ? error.message : String(error)));
  process.exit(3);
});
`;

// mkDeltaRepo builds the throwaway repo that both end-to-end cases run in. It copies
// the gate script into <repo>/scripts and writes a fake CommonJS Stryker bin at the
// exact bin path the gate spawns, two minimal configs in the shape of the real ones,
// the tracked fixtures, and one init commit. Seeding of stale incremental caches stays
// in the scenarios. The helper never deletes the repo; each scenario cleans up in a
// finally, so a failed assert cannot leak a temp dir.
const mkDeltaRepo = () => {
  const repo = mkdtempSync(join(tmpdir(), 'alat-delta-repo-'));
  const recordFile = join(repo, 'fake-stryker-record.jsonl');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  // The gate script imports only node: builtins, so the copy runs standalone.
  copyFileSync(script, join(repo, 'scripts', 'mutation-delta.mjs'));
  mkdirSync(join(repo, 'node_modules', '@stryker-mutator', 'core', 'bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js'), FAKE_BIN);
  writeFileSync(join(repo, 'stryker.config.mjs'), "export default { mutate: ['server.ts'], incremental: true, incrementalFile: 'stryker-incremental.json', thresholds: { break: 90 } };\n");
  writeFileSync(join(repo, 'stryker.cli.config.mjs'), "export default { mutate: ['lib/extra.mjs'], incremental: true, incrementalFile: 'stryker-incremental-cli.json', thresholds: { break: 76 } };\n");
  const numbered = length => Array.from({ length }, (_, i) => `// line ${i + 1}`).join('\n') + '\n';
  writeFileSync(join(repo, 'server.ts'), numbered(60));
  mkdirSync(join(repo, 'lib'));
  writeFileSync(join(repo, 'lib', 'extra.mjs'), numbered(60));
  writeFileSync(join(repo, 'README.md'), '# scratch repo\n');
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'gate@example.com');
  git('config', 'user.name', 'delta gate');
  git('add', '-A');
  git('commit', '-qm', 'init');
  // Every gate spawn carries the record path, so the fake bin can append its argv.
  const runGate = gateArgs => spawnSync(process.execPath, [join(repo, 'scripts', 'mutation-delta.mjs'), ...gateArgs], { cwd: repo, encoding: 'utf8', env: { ...process.env, FAKE_STRYKER_RECORD: recordFile } });
  return { repo, recordFile, git, runGate };
};

// Scenario A, the acceptance pin: both shared incremental caches hold a seeded survivor
// at line 50, outside the changed line, and the worktree change is fully killed, so the
// fake bin reports every in-scope mutant as Killed. The delta run must exit 0: with the
// fix, each Stryker invocation gets a fresh --incrementalFile under the temp dir, so
// the seed survivor never re-enters the result and the score stays the changed lines'
// score. Before the fix, the gate passed no --incrementalFile, the fake bin fell back
// to the config's shared cache, the differ emulation re-added the seed survivor, and
// the score dropped below the config's break threshold, so the same run exited 1. The
// fake bin also writes its report to the effective incremental file like the real
// writeIncrementalReport, so the assertions below can fail when the gate points
// Stryker at a shared or reused path.
{
  const { repo, recordFile, runGate } = mkDeltaRepo();
  const seedServer = join(repo, 'stryker-incremental.json');
  const seedCli = join(repo, 'stryker-incremental-cli.json');
  try {
    // Seed both stale shared caches after the init commit: untracked files never enter
    // git diff HEAD, so the seed cannot change the computed ranges.
    writeFileSync(seedServer, JSON.stringify({
      files: {
        'server.ts': {
          mutants: [{ id: 'seed-server', status: 'Survived', location: { start: { line: 50, column: 1 }, end: { line: 50, column: 2 } } }],
        },
      },
    }));
    writeFileSync(seedCli, JSON.stringify({
      files: {
        'lib/extra.mjs': {
          mutants: [{ id: 'seed-cli', status: 'Survived', location: { start: { line: 50, column: 1 }, end: { line: 50, column: 2 } } }],
        },
      },
    }));
    const seedServerBefore = readFileSync(seedServer, 'utf8');
    const seedCliBefore = readFileSync(seedCli, 'utf8');
    // Uncommitted worktree edits: line 2 of each mutate-set file, one replaced line
    // each, so the computed range per file is exactly 2-2.
    for (const [file, replacement] of [[join(repo, 'server.ts'), '// line 2 edited'], [join(repo, 'lib', 'extra.mjs'), '// line 2 edited too']]) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines[1] = replacement;
      writeFileSync(file, lines.join('\n'));
    }
    // Two runs pin freshness: a gate that reuses one fixed directory hands the second
    // run the first run's written report as its baseline — the stale-cache bug this
    // card fixes — while a fresh mkdtemp per invocation keeps the runs apart.
    const runOne = runGate(['HEAD']);
    assert.equal(runOne.status, 0, `first delta run failed\nstdout:\n${runOne.stdout}\nstderr:\n${runOne.stderr}`);
    assert.ok(runOne.stdout.includes('server config: exit 0'), runOne.stdout);
    assert.ok(runOne.stdout.includes('cli config: exit 0'), runOne.stdout);
    const runTwo = runGate(['HEAD']);
    assert.equal(runTwo.status, 0, `second delta run failed\nstdout:\n${runTwo.stdout}\nstderr:\n${runTwo.stderr}`);

    const record = readFileSync(recordFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(record.length, 4, `expected 4 recorded invocations, got ${record.length}: ${JSON.stringify(record)}`);
    const flagValue = (argv, flag) => {
      const at = argv.indexOf(flag);
      assert.notEqual(at, -1, `missing ${flag} in ${JSON.stringify(argv)}`);
      return argv[at + 1];
    };
    // Pin the computed ranges: the server config sees only server.ts line 2, the cli
    // config only lib/extra.mjs line 2, in both runs.
    assert.equal(flagValue(record[0], '--mutate'), 'server.ts:2-2', JSON.stringify(record[0]));
    assert.equal(flagValue(record[1], '--mutate'), 'lib/extra.mjs:2-2', JSON.stringify(record[1]));
    assert.equal(flagValue(record[2], '--mutate'), 'server.ts:2-2', JSON.stringify(record[2]));
    assert.equal(flagValue(record[3], '--mutate'), 'lib/extra.mjs:2-2', JSON.stringify(record[3]));
    const incPaths = [
      ['server', flagValue(record[0], '--incrementalFile')],
      ['cli', flagValue(record[1], '--incrementalFile')],
      ['server', flagValue(record[2], '--incrementalFile')],
      ['cli', flagValue(record[3], '--incrementalFile')],
    ];
    const [serverIncOne, cliIncOne, serverIncTwo, cliIncTwo] = incPaths.map(([, inc]) => inc);
    assert.notEqual(serverIncOne, cliIncOne, 'both configs shared one incremental file');
    // The second run must get new paths: equal paths would feed run two the run one
    // report as its baseline.
    assert.notEqual(serverIncTwo, serverIncOne, 'the second run reused the server incremental file of the first run');
    assert.notEqual(cliIncTwo, cliIncOne, 'the second run reused the cli incremental file of the first run');
    for (const [label, inc] of incPaths) {
      assert.ok(isAbsolute(inc), `${label} incremental file is not absolute: ${inc}`);
      assert.ok(inc.startsWith(tmpdir()), `${label} incremental file is not under the temp dir: ${inc}`);
      assert.ok(!inc.startsWith(repo), `${label} incremental file sits inside the repo: ${inc}`);
    }
    // The fake bin writes its report to the effective incremental file, so a surviving
    // directory means the gate left state behind: the temp dir must be gone.
    for (const [label, inc] of incPaths) {
      assert.equal(existsSync(dirname(inc)), false, `${label} incremental temp dir survived the run: ${dirname(inc)}`);
    }
    // The fake bin writes to the effective path, so a gate that points Stryker at a
    // shared cache changes that cache; the seeds must be byte-identical after both runs.
    assert.equal(readFileSync(seedServer, 'utf8'), seedServerBefore, 'the shared server incremental cache changed');
    assert.equal(readFileSync(seedCli, 'utf8'), seedCliBefore, 'the shared cli incremental cache changed');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

// Scenario B, the skip path through the throwaway repo: the worktree change touches
// only README.md, and no config selects README.md, so both configs print their skip
// line, the gate exits 0, and no Stryker spawn happens. The old version of this case
// read the real checkout's diff and skipped itself on a dirty tree; the scratch repo
// makes the case unconditional.
{
  const { repo, recordFile, runGate } = mkDeltaRepo();
  try {
    writeFileSync(join(repo, 'README.md'), '# scratch repo\n\nEdited, but no mutate-set file changed.\n');
    const run = runGate(['HEAD']);
    assert.equal(run.status, 0, `delta run failed\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.ok(run.stdout.includes('server config: no changed lines in its mutate set since HEAD; skipped'), run.stdout);
    assert.ok(run.stdout.includes('cli config: no changed lines in its mutate set since HEAD; skipped'), run.stdout);
    assert.ok(run.stdout.includes('total wall'), run.stdout);
    assert.equal(existsSync(recordFile), false, 'the fake Stryker bin ran although no mutate-set file changed');
    // The accepted two-ref form runs the same selection when the head ref resolves to
    // HEAD: both configs print their skip line and no Stryker spawn happens. A gate
    // that refuses every head ref fails here.
    const twoRef = runGate(['HEAD', 'HEAD']);
    assert.equal(twoRef.status, 0, `two-ref delta run failed\nstdout:\n${twoRef.stdout}\nstderr:\n${twoRef.stderr}`);
    assert.ok(twoRef.stdout.includes('server config: no changed lines in its mutate set since HEAD; skipped'), twoRef.stdout);
    assert.ok(twoRef.stdout.includes('cli config: no changed lines in its mutate set since HEAD; skipped'), twoRef.stdout);
    assert.equal(existsSync(recordFile), false, 'the fake Stryker bin ran on the two-ref skip path');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

console.log('mutation-delta.test.mjs passed');

if (process.argv[1] === fileURLToPath(import.meta.url)) { /* ran as main above */ }
