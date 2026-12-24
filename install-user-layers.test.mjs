// Self-check for the install-user.mjs layer tail (node install-user-layers.test.mjs):
// layer mode flow (labels, layer-dropped counting, summary lines, shared-state links,
// clean-up and its in-use.json validation), the in-place scan-retention block, the
// CRLF guard, nested-sync result merging, the layer-scan rejection and inconclusive
// restore paths, per-item results, and the failed-items block. Hermetic: the data
// repos, the tool script and the target homes live in one temp dir; the scan gate runs
// against a stub skillspector on PATH (extensionless shell stub, so this file skips
// itself on Windows, like install-bundles.test.mjs).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = mkdtempSync(join(tmpdir(), 'alate-layers-'));
const tmpReal = realpathSync(tmp);
const scriptDir = join(tmp, 'tool');
const stubDir = join(tmp, 'stub');
const reportsDir = join(stubDir, 'reports');
const childHome = join(tmp, 'child-home');
const runCwd = join(tmp, 'cwd');
const PROVISION_ENV = 'ALATE_PROVISION_RESULTS'; // lib/data.mjs exports this name
mkdirSync(childHome);
mkdirSync(runCwd);
mkdirSync(join(scriptDir, 'lib'), { recursive: true });
mkdirSync(join(scriptDir, 'web'), { recursive: true });
mkdirSync(reportsDir, { recursive: true });
for (const rel of ['install-user.mjs', 'lib/data.mjs', 'lib/bundles.mjs', 'lib/shipped.mjs', 'sync.mjs', 'web/diff.mjs']) {
  copyFileSync(fileURLToPath(new URL(`./${rel}`, import.meta.url)), join(scriptDir, rel));
}
const copyTree = (src, dst) => {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else copyFileSync(from, to);
  }
};
copyTree(fileURLToPath(new URL('./shipped/ottr', import.meta.url)), join(scriptDir, 'shipped', 'ottr'));
copyFileSync(fileURLToPath(new URL('./shipped/skillspector-reviews.json', import.meta.url)), join(scriptDir, 'shipped', 'skillspector-reviews.json'));

// The vendored tree installs one plan rel per file it holds; count them once so the
// layer-added counts below stay relative to this fixture's own layout.
const shippedFiles = (() => {
  let n = 0;
  const visit = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) visit(join(dir, e.name));
      else n++;
    }
  };
  visit(join(scriptDir, 'shipped', 'ottr'));
  return n;
})();
const shippedSkillNames = readdirSync(join(scriptDir, 'shipped', 'ottr', '.agents', 'skills')).sort();

// The scanner pin is parsed the instrumented-safe way (a Stryker sandbox rewrites the
// const into a ternary; a strict whole-statement regex breaks under mutation).
const pin = readFileSync(join(scriptDir, 'install-user.mjs'), 'utf8')
  .match(/const SKILLSPECTOR_REF = .*?'([^']+)'/)?.[1];
assert.ok(pin && pin.startsWith('v'), `cannot parse the scanner pin: ${pin}`);

const CLEAN_REPORT = JSON.stringify({ issues: [], suppressed: [], suppressed_count: 0 });
const REJECT_REPORT = JSON.stringify({ issues: [
  { id: 'BADRULE', severity: 'HIGH', pattern: 'p', category: 'c', location: { file: 'SKILL.md', start_line: 3 }, finding: 'f', explanation: 'e', match_fingerprint: 'm' },
], suppressed: [], suppressed_count: 0 });
const DEGRADED_REPORT = JSON.stringify({ issues: [], suppressed: [], suppressed_count: 0, analysis_completeness: { ledger_exceptions: [{ reason_code: 'runtime_limit', phase: 'static' }] } });

// The stub answers the pin on --version and serves <basename>.json verbatim when one is
// planted in the reports dir (exit code from <basename>.exit, default 0); anything else
// gets the clean report.
writeFileSync(join(stubDir, 'skillspector'), [
  '#!/bin/sh',
  `if [ "$1" = "--version" ]; then echo 'SkillSpector ${pin}'; exit 0; fi`,
  'name=$(basename "$2")',
  `if [ -f '${reportsDir}/'"$name.json" ]; then`,
  `  cat '${reportsDir}/'"$name.json"`,
  `  exit "$(cat '${reportsDir}/'"$name.exit" 2>/dev/null || echo 0)"`,
  'fi',
  `printf '%s\\n' '${CLEAN_REPORT}'`,
  'exit 0',
  '',
].join('\n'));
chmodSync(join(stubDir, 'skillspector'), 0o755);

const sandbox = extra => {
  const env = {
    ...process.env,
    HOME: childHome,
    USERPROFILE: childHome,
    ALATE_DATA: join(tmp, 'no-aldata'),
    PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}`,
    SKILLSPECTOR_VENV: join(tmp, 'no-venv'),
    SKILLSPECTOR_BIN: '',
    ...extra,
  };
  delete env.PI_CODING_AGENT_DIR; // the nested sync.mjs spawn must not see a real agent dir
  return env;
};

// A plant for the results-env readers: a plain run (no PROVISION_ENV) must never read
// or write beside the cwd. The file carries one rejected item, so a mutant that reads
// it uninvited merges a failure and exits 1.
writeFileSync(join(runCwd, 'null.rules.json'), `${JSON.stringify({ fatal: false, items: [{ item: 'user/x', status: 'rejected', rule: null, at: null }] }, null, 2)}\n`);

/** @param {string} dir @param {string} rel @param {string | Buffer} text */
const put = (dir, rel, text) => {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const skillMd = (name, body = `# ${name}\n`) => `---\nname: ${name}\ndescription: Test skill.\n---\n${body}`;
const ruleMd = name => `---\ndescription: The ${name} rule.\n---\nBody\n`;
const CONFIG1 = 'modelRoles:\n  default: zai/glm\n';
const CONFIG2 = 'modelRoles:\n  default: zai/glm-2\n';
const CONFIG3 = 'modelRoles:\n  default: zai/glm-3\n';
const got = (dir, rel) => readFileSync(join(dir, rel), 'utf8');
const record = (layer, rel = '.alate/installed.json') => JSON.parse(got(layer, rel));

/**
 * Spawns install-user.mjs as a child. The cwd is a scratch dir shared by every run, so
 * stray results-env writes of a mutant land there and are asserted absent.
 * @param {string} home @param {string} data @param {string[]} [extra] @param {Record<string, string>} [envExtra]
 */
const run = (home, data, extra = [], envExtra = {}) => spawnSync(process.execPath,
  [join(scriptDir, 'install-user.mjs'), '--home', home, '--data', data, ...extra],
  { encoding: 'utf8', cwd: runCwd, env: sandbox(envExtra) });

/** Parses the layer-mode summary line into numbers + the write root (last match wins:
 * the nested sync echoes its own summary line first). */
const layerSummary = stdout => {
  const matches = [...stdout.matchAll(/^(\d+) updated, (\d+) added, (\d+) unchanged, (\d+) deleted in (.+)$/gm)];
  assert.ok(matches.length > 0, `no layer summary line in: ${stdout}`);
  const m = matches[matches.length - 1];
  return { updated: Number(m[1]), added: Number(m[2]), unchanged: Number(m[3]), deleted: Number(m[4]), root: m[5] };
};
/** Parses the in-place summary line into numbers + the home. */
const homeSummary = stdout => {
  const m = /^(\d+) installed, (\d+) unchanged, (\d+) deleted in (.+)$/m.exec(stdout);
  assert.ok(m, `no install summary line in: ${stdout}`);
  return { installed: Number(m[1]), unchanged: Number(m[2]), deleted: Number(m[3]), root: m[4] };
};
const setReport = (name, json, exit) => {
  put(reportsDir, `${name}.json`, json);
  if (exit !== undefined) put(reportsDir, `${name}.exit`, `${exit}\n`);
  else rmSync(join(reportsDir, `${name}.exit`), { force: true });
};
/** Mirrors lib/data.mjs nextLayerCounter: the highest <commit>-<n> on disk, plus one. */
const nextLayerId = layersDir => {
  let next = 1;
  for (const name of readdirSync(layersDir)) {
    const m = /^nogit-(\d+)$/.exec(name);
    if (m && Number(m[1]) >= next) next = Number(m[1]) + 1;
  }
  return `nogit-${next}`;
};

const probes = () => {
  // --- Layer chain: one home + one data dir, five sequential provisions. -------------
  const laData = join(tmpReal, 'la-data');
  const laHome = join(tmpReal, 'la-home');
  const laBase = join(laHome, '.alate');
  const laLayers = join(laBase, 'layers');
  const laCurrent = join(laBase, 'current');
  put(laData, 'user/omp/agent/config.yml', CONFIG1);
  put(laData, 'user/omp/agent/skills/demo/SKILL.md', skillMd('demo'));
  put(laData, 'user/omp/agent/skills/bad/SKILL.md', skillMd('bad'));
  put(laData, 'user/omp/agent/skills/drop2/SKILL.md', skillMd('drop2'));
  put(laData, 'user/omp/agent/skills/drop3/SKILL.md', skillMd('drop3'));

  // LA1: first layer. Layer created under .alate/layers, current switched, snapshot
  // bytes + record inside the layer, shared state linked back into the home, summary
  // line counts added files only.
  let r = run(laHome, laData, ['--layer']);
  assert.equal(r.status, 0, `LA1: ${r.stderr}`);
  assert.equal(r.stderr, '', 'LA1 writes nothing to stderr');
  assert.deepEqual(readdirSync(laLayers), ['nogit-1'], 'the first layer id is nogit-1');
  const l1 = realpathSync(laCurrent);
  assert.equal(l1, join(laLayers, 'nogit-1'));
  assert.equal(got(l1, '.omp/agent/config.yml'), CONFIG1, 'config lands in the layer');
  assert.equal(got(l1, '.omp/agent/skills/demo/SKILL.md'), skillMd('demo'));
  assert.equal(got(l1, '.omp/agent/skills/bad/SKILL.md'), skillMd('bad'));
  const rec1 = record(l1);
  for (const rel of ['omp/agent/config.yml', 'omp/agent/skills/demo/SKILL.md', 'omp/agent/skills/bad/SKILL.md']) {
    assert.ok(typeof rec1[rel] === 'string' && rec1[rel], `record carries ${rel}`);
  }
  assert.equal(Object.keys(rec1).length, 5 + shippedFiles, 'the record holds one entry per planned file');
  assert.equal(readlinkSync(join(l1, '.gitconfig')), join(laHome, '.gitconfig'), 'the gitconfig links back into the home');
  assert.equal(readlinkSync(join(l1, '.omp/agent/agent.db')), join(laHome, '.omp/agent/agent.db'), 'the agent db links back into the home');
  assert.equal(readlinkSync(join(l1, '.config')), join(laHome, '.config'), 'the .config dir links back into the home');
  assert.ok(statSync(join(laHome, '.config')).isDirectory(), 'the dir link target exists in the home');
  assert.ok(!existsSync(join(laHome, '.omp/agent/agent.db')), 'the shared credential store never becomes a real file');
  assert.match(r.stdout, /switched /, 'the switch is announced');
  const s1 = layerSummary(r.stdout);
  assert.deepEqual([s1.updated, s1.added, s1.unchanged, s1.deleted], [0, 5 + shippedFiles, 0, 0]);
  assert.equal(s1.root, l1, 'the layer summary names the fresh layer as its write root');
  assert.ok(!r.stdout.includes('Failed items:'), 'a clean run prints no failed items (and never reads the planted null.rules.json)');
  assert.ok(!existsSync(join(runCwd, 'undefined')), 'a plain run never writes results-env files into the cwd');

  // LA2: config updated, the demo skill dropped from the snapshot while its live copy
  // was edited by a "turn", junk layer names planted, and a valid empty lease registry.
  // The layer-dropped counter and its note fire, the summary counts 1 deleted, and the
  // clean-up deletes exactly the stale layers the id regex matches.
  put(laData, 'user/omp/agent/config.yml', CONFIG2);
  rmSync(join(laData, 'user/omp/agent/skills/demo'), { recursive: true, force: true });
  rmSync(join(laData, 'user/omp/agent/skills/drop2'), { recursive: true, force: true });
  rmSync(join(laData, 'user/omp/agent/skills/drop3'), { recursive: true, force: true });
  const demoLive = join(l1, '.omp/agent/skills/demo/SKILL.md');
  writeFileSync(demoLive, `${got(l1, '.omp/agent/skills/demo/SKILL.md')}turn edit\n`);
  const drop2Live = join(l1, '.omp/agent/skills/drop2/SKILL.md');
  const drop2Bytes = got(l1, '.omp/agent/skills/drop2/SKILL.md');
  rmSync(join(l1, '.omp/agent/skills/drop3'), { recursive: true, force: true });
  for (const junk of ['xnogit-1', 'nogit-1x', 'a-3', 'zzzzzzzzzzzz-4', 'nogit-42']) mkdirSync(join(laLayers, junk));
  writeFileSync(join(laBase, 'in-use.json'), '{"layers":[]}\n');
  const l2Id = nextLayerId(laLayers); // junk names ride the counter: nogit-43 here
  r = run(laHome, laData, ['--layer']);
  assert.equal(r.status, 0, `LA2: ${r.stderr}`);
  const l2 = realpathSync(laCurrent);
  assert.equal(l2, join(laLayers, l2Id), 'the layer id continues past the planted names');
  assert.deepEqual(readdirSync(laLayers).sort(),
    ['a-3', 'nogit-1', 'nogit-1x', l2Id, 'xnogit-1', 'zzzzzzzzzzzz-4'],
    'clean-up deletes nogit-42 (id regex) and keeps the previous layer and non-matching names');
  assert.ok(r.stdout.includes('deleted layer nogit-42'), `stdout: ${r.stdout}`);
  assert.ok(!r.stdout.includes('deleted layer nogit-1'), 'the previous layer is never deleted');
  const s2 = layerSummary(r.stdout);
  assert.deepEqual([s2.updated, s2.added, s2.unchanged, s2.deleted], [1, 0, s1.added - 4, 2],
    'one file updated, the edited and the untouched live copies count as dropped, the missing one does not');
  assert.equal(s2.root, l2);
  assert.deepEqual(
    r.stdout.split('\n').filter(l => l.includes('left out of the new layer')),
    [`changed here, left out of the new layer: ${demoLive}`],
    'only the turn-edited drop is noted, the byte-identical drop stays silent');
  assert.equal(got(l1, '.omp/agent/skills/demo/SKILL.md'), `${skillMd('demo')}turn edit\n`, 'the live layer stays untouched on disk');
  assert.equal(readFileSync(drop2Live, 'utf8'), drop2Bytes, 'the untouched live copy stays too');
  assert.ok(!existsSync(join(l1, '.omp/agent/skills/drop3')), 'drop3 stays missing');
  assert.equal(got(l2, '.omp/agent/config.yml'), CONFIG2, 'the config update lands in the fresh layer');
  assert.ok(!existsSync(join(l2, '.omp/agent/skills/demo')), 'the dropped skill never lands in the fresh layer');
  const rec2 = record(l2);
  assert.ok(!Object.keys(rec2).some(rel => rel.startsWith('omp/agent/skills/demo/')), 'the dropped rel leaves the record');
  assert.ok(rec2['omp/agent/skills/bad/SKILL.md'], 'the surviving skill stays in the record');

  // LA3: an in-use.json whose root is not an object stops clean-up entirely.
  mkdirSync(join(laLayers, 'nogit-9'));
  writeFileSync(join(laBase, 'in-use.json'), '5');
  r = run(laHome, laData, ['--layer']);
  assert.equal(r.status, 0, `LA3: ${r.stderr}`);
  assert.ok(r.stdout.includes('in-use.json unusable; keeping every layer'), `stdout: ${r.stdout}`);
  assert.ok(existsSync(join(laLayers, 'nogit-9')), 'a string-root registry keeps every layer');
  assert.ok(existsSync(join(laLayers, 'a-3')), 'stopped clean-up deletes nothing');

  // LA4: one invalid lease entry (null) stops clean-up; a crash-prone validation is
  // caught and spelled "unreadable", never "unusable".
  mkdirSync(join(laLayers, 'nogit-8'));
  mkdirSync(join(laLayers, 'nogit-7'));
  writeFileSync(join(laBase, 'in-use.json'), '{"layers":[{"id":"nogit-1","since":0},null]}');
  r = run(laHome, laData, ['--layer']);
  assert.equal(r.status, 0, `LA4: ${r.stderr}`);
  assert.ok(r.stdout.includes('in-use.json unusable; keeping every layer'), `stdout: ${r.stdout}`);
  assert.ok(!r.stdout.includes('in-use.json unreadable'), `stdout: ${r.stdout}`);
  assert.ok(existsSync(join(laLayers, 'nogit-8')) && existsSync(join(laLayers, 'nogit-7')), 'an invalid lease entry keeps every layer');

  // LA5: the layer scan rejects the bad skill's fresh bytes: the dir is removed from
  // the fresh layer, its rels leave the record, the live layer stays whole, and the
  // item reports rejected. Layer mode never runs the in-place pre-scan, so exactly one
  // Scanning line prints and no "kept the previously installed version" note.
  setReport('bad', REJECT_REPORT, 1);
  put(laData, 'user/omp/agent/skills/bad/SKILL.md', skillMd('bad', '# bad v2\n'));
  r = run(laHome, laData, ['--layer']);
  assert.equal(r.status, 1, `LA5 must fail on the rejected layer scan: ${r.stderr}`);
  assert.equal(r.stderr, '', 'LA5 reports through stdout, not stderr');
  assert.equal((r.stdout.match(/Scanning /g) ?? []).length, 1, 'layer mode runs exactly one scan pass');
  assert.ok(!r.stdout.includes('kept the previously installed version'), `no retention note in layer mode: ${r.stdout}`);
  const l5 = realpathSync(laCurrent);
  assert.notEqual(l5, l2, 'a fresh layer still goes live');
  assert.ok(!existsSync(join(l5, '.omp/agent/skills/bad')), 'the rejected skill dir is removed from the fresh layer');
  assert.equal(got(l5, '.omp/agent/config.yml'), CONFIG2, 'the accepted snapshot still installs');
  const rec5 = record(l5);
  assert.ok(!Object.keys(rec5).some(rel => rel.startsWith('omp/agent/skills/bad/')), 'the rejected skill leaves the record');
  assert.ok(rec5['omp/agent/config.yml'], 'the rest of the record stays');
  assert.equal(got(l2, '.omp/agent/skills/bad/SKILL.md'), skillMd('bad'), 'the live layer keeps its bytes');
  assert.ok(r.stdout.includes('user/omp/agent/skills/bad — rejected: BADRULE at SKILL.md:3'), `failed item line: ${r.stdout}`);
  rmSync(join(reportsDir, 'bad.json'), { force: true });

  // --- Planted layers dir: a symlinked .alate/layers refuses with the exact stderr. --
  const plantHome = join(tmpReal, 'plant-home');
  const plantData = join(tmpReal, 'plant-data');
  const plantOut = join(tmpReal, 'plant-outside');
  const pl = join(plantHome, '.alate', 'layers');
  mkdirSync(dirname(pl), { recursive: true });
  mkdirSync(plantOut);
  symlinkSync(plantOut, pl);
  put(plantData, 'user/omp/agent/config.yml', CONFIG1);
  r = run(plantHome, plantData, ['--layer']);
  assert.equal(r.status, 1, 'a symlinked layers dir refuses the run');
  assert.equal(r.stderr.trimEnd(), `${pl} is a symbolic link below the chosen root ${plantHome}`, `exact refusal: ${r.stderr}`);
  assert.deepEqual(readdirSync(plantOut), [], 'nothing lands at the link target');
  assert.equal(existsSync(join(plantHome, '.alate', 'current')), false, 'current never switches');

  // --- Per-item results (PROVISION_ENV) + real plugins + nested rules sync. ----------
  const tpData = join(tmpReal, 'tp-data');
  const tpHome = join(tmpReal, 'tp-home');
  const tpBase = join(tpHome, '.alate');
  const tpCurrent = join(tpBase, 'current');
  put(tpData, 'user/omp/agent/config.yml', CONFIG1);
  put(tpData, 'user/omp/agent/skills/tp/SKILL.md', skillMd('tp'));
  put(tpData, 'user/omp/plugins/package.json', '{\n  "name": "plugins",\n  "private": true,\n  "dependencies": { "dep": "file:./dep" }\n}\n');
  put(tpData, 'user/omp/plugins/bun.lock', '{\n  "lockfileVersion": 2,\n  "configVersion": 1,\n  "workspaces": {\n    "": {\n      "name": "plugins",\n      "dependencies": {\n        "dep": "file:./dep",\n      },\n    },\n  },\n  "packages": {\n    "dep": ["dep@file:dep", {}],\n  }\n}\n');
  put(tpData, 'user/omp/plugins/dep/package.json', '{\n  "name": "dep",\n  "version": "1.0.0"\n}\n');
  put(tpData, 'tp-rule.md', ruleMd('tp'));
  const tpResults1 = join(tmp, 'tp1-results.json');
  r = run(tpHome, tpData, ['--layer'], { [PROVISION_ENV]: tpResults1 });
  assert.equal(r.status, 0, `TP1: ${r.stderr}`);
  assert.equal(r.stderr, '', 'TP1 must not leak diagnostics');
  assert.ok(!r.stdout.includes('plugins skipped'), 'plugins are installed, not skipped');
  const res1 = JSON.parse(readFileSync(tpResults1, 'utf8'));
  assert.equal(res1.fatal, false, 'a successful run writes fatal false');
  assert.equal(res1.error, null);
  const items1 = res1.items;
  assert.ok(Array.isArray(items1) && items1.length > 4, 'the results carry the merged items');
  for (let i = 1; i < items1.length; i++) assert.ok(items1[i - 1].item <= items1[i].item, `results are sorted: ${items1[i - 1].item} > ${items1[i].item}`);
  const idxAgents = items1.findIndex(i => i.item.startsWith('user/agents/skills/'));
  const idxConfig = items1.findIndex(i => i.item === 'user/omp/agent/config.yml');
  assert.ok(idxAgents !== -1 && idxConfig !== -1 && idxAgents < idxConfig, 'items are sorted, not merely in plan order');
  assert.ok(items1.some(i => i.item === 'user/omp/plugins' && i.status === 'installed'), `plugins item installed: ${JSON.stringify(items1)}`);
  assert.ok(!items1.some(i => i.item.startsWith('user/omp/plugins/')), 'plugin files aggregate to one item');
  assert.ok(!items1.some(i => i.item === ''), 'no empty item keys');
  assert.ok(items1.some(i => i.item === 'tp-rule.md' && i.status === 'installed'), `the nested sync items merge: ${JSON.stringify(items1)}`);
  assert.ok(items1.some(i => i.item === 'user/omp/agent/skills/tp' && i.status === 'added'), 'the skill reports added');
  const tpManifest = '{\n  "name": "plugins",\n  "private": true,\n  "dependencies": { "dep": "file:./dep" }\n}\n';
  const tpLayer = realpathSync(tpCurrent);
  assert.equal(got(tpLayer, '.omp/plugins/package.json'), tpManifest, 'the plugins manifest lands');
  assert.equal(got(tpLayer, '.omp/plugins/dep/package.json'), '{\n  "name": "dep",\n  "version": "1.0.0"\n}\n', 'the file: dep source lands too');
  assert.ok(existsSync(join(tpLayer, '.omp/plugins/node_modules/dep/package.json')), 'bun installed the dependency');
  assert.equal(got(tpLayer, '.omp/agent/rules/tp-rule.md'), ruleMd('tp'), 'data-root rules land in the layer through sync.mjs');
  const s1t = layerSummary(r.stdout);
  assert.deepEqual([s1t.updated, s1t.unchanged, s1t.deleted], [0, 0, 0]);
  const tp1Added = s1t.added;

  // TP2: everything unchanged except one vendored shipped skill file; the compare run
  // labels the rule "added" against the live rules dir and the mixed file item
  // aggregates to "updated".
  const shippedX = shippedSkillNames[0];
  const xPath = join(scriptDir, 'shipped', 'ottr', '.agents', 'skills', shippedX, 'SKILL.md');
  writeFileSync(xPath, `${readFileSync(xPath, 'utf8')}v2\n`);
  const tpResults2 = join(tmp, 'tp2-results.json');
  r = run(tpHome, tpData, ['--layer'], { [PROVISION_ENV]: tpResults2 });
  assert.equal(r.status, 0, `TP2: ${r.stderr}`);
  const s2t = layerSummary(r.stdout);
  assert.deepEqual([s2t.updated, s2t.added, s2t.unchanged, s2t.deleted], [1, 0, tp1Added - 1, 0],
    'exactly the edited vendored file is updated');
  const res2 = JSON.parse(readFileSync(tpResults2, 'utf8'));
  assert.equal(res2.fatal, false);
  assert.ok(res2.items.some(i => i.item === 'tp-rule.md' && i.status === 'unchanged'),
    `compare mode labels the unchanged rule against the live rules dir: ${JSON.stringify(res2.items)}`);
  assert.ok(res2.items.some(i => i.item === `user/agents/skills/${shippedX}` && i.status === 'updated'),
    `a mixed file item aggregates to updated: ${JSON.stringify(res2.items)}`);
  assert.ok(res2.items.some(i => i.item === 'user/omp/agent/config.yml' && i.status === 'unchanged'),
    'unchanged files aggregate to unchanged');
  assert.ok(res2.items.some(i => i.item === 'user/omp/plugins' && i.status === 'installed'), 'plugins install again in the fresh layer');

  // --- In-place chain: install, scan retention, deletions, worker lists, conflicts. --
  const bData = join(tmpReal, 'b-data');
  const bHome = join(tmpReal, 'b-home');
  put(bData, 'user/omp/agent/config.yml', CONFIG1);
  put(bData, 'user/omp/agent/skills/good/SKILL.md', skillMd('good'));
  put(bData, 'user/omp/agent/skills/bad/SKILL.md', skillMd('bad'));
  put(bData, 'user/omp/agent/skills/bad-longer-name/SKILL.md', skillMd('bad-longer-name'));
  put(bData, 'user/omp/plugins/README.md', 'no manifest here\n');
  put(bData, 'workers/web/apt.txt', 'libnss3\n');
  put(bData, 'workers/web/env.txt', 'WEB_VAR\n');
  put(bData, 'workers/keep/apt.txt', 'keep\n');

  // B1: plain install. The scan-retention block runs, the plugins dir without a
  // manifest never triggers bun, worker lists land.
  r = run(bHome, bData);
  assert.equal(r.status, 0, `B1: ${r.stderr}`);
  assert.ok(!r.stdout.includes('plugins skipped'), 'no plugins manifest means no plugins step');
  const sb1 = homeSummary(r.stdout);
  assert.equal(sb1.root, bHome);
  assert.ok(sb1.installed > 0 && sb1.unchanged === 0 && sb1.deleted === 0, `summary: ${r.stdout}`);
  assert.ok(existsSync(join(bHome, '.ottr/workers/web/apt.txt')), 'worker lists install');
  assert.ok(existsSync(join(bHome, '.ottr/workers/keep/apt.txt')), 'the other project installs too');
  const recB1 = record(bHome);

  // B2: the stub rejects bad and bad-longer-name while the snapshot config changes.
  // Both rejected skills keep their installed copies and records with retention notes
  // under their own keys; the config update still installs; results carry the
  // in-place statuses.
  setReport('bad', REJECT_REPORT, 1);
  setReport('bad-longer-name', REJECT_REPORT, 1);
  put(bData, 'user/omp/agent/config.yml', CONFIG2);
  // New snapshot bytes for both skills: the scanner cache keys on the bytes, so a
  // changed file forces the rescan the stub then rejects.
  put(bData, 'user/omp/agent/skills/bad/SKILL.md', skillMd('bad', '# bad v2\n'));
  put(bData, 'user/omp/agent/skills/bad-longer-name/SKILL.md', skillMd('bad-longer-name', '# longer v2\n'));
  const b2Results = join(tmp, 'b2-results.json');
  r = run(bHome, bData, [], { [PROVISION_ENV]: b2Results });
  assert.equal(r.status, 1, `B2 must fail on the scan rejections: ${r.stderr}`);
  assert.equal(r.stderr, '', 'B2 reports through stdout');
  assert.ok(r.stdout.includes('scan rejected user/omp/agent/skills/bad, kept the previously installed version'), `note: ${r.stdout}`);
  assert.ok(r.stdout.includes('scan rejected user/omp/agent/skills/bad-longer-name, kept the previously installed version'), `note: ${r.stdout}`);
  assert.deepEqual(
    r.stdout.split('\n').filter(l => l.endsWith(', kept the previously installed version')).sort(),
    [
      'scan rejected user/omp/agent/skills/bad, kept the previously installed version',
      'scan rejected user/omp/agent/skills/bad-longer-name, kept the previously installed version',
    ].sort(),
    'exactly the two rejected skills keep their installed versions');
  assert.ok(r.stdout.includes('user/omp/agent/skills/bad — rejected: BADRULE at SKILL.md:3'), `failed item: ${r.stdout}`);
  assert.ok(r.stdout.includes('user/omp/agent/skills/bad-longer-name — rejected: BADRULE at SKILL.md:3'), `failed item: ${r.stdout}`);
  assert.equal(got(bHome, '.omp/agent/skills/bad/SKILL.md'), skillMd('bad'), 'a scan-rejected skill keeps its installed bytes');
  assert.equal(got(bHome, '.omp/agent/skills/bad-longer-name/SKILL.md'), skillMd('bad-longer-name'), 'the other rejected skill keeps its bytes too');
  assert.equal(got(bHome, '.omp/agent/config.yml'), CONFIG2, 'an accepted snapshot change installs despite the rejections');
  const recB2 = record(bHome);
  for (const rel of ['omp/agent/skills/bad/SKILL.md', 'omp/agent/skills/bad-longer-name/SKILL.md']) {
    assert.equal(recB2[rel], recB1[rel], `the record keeps ${rel}`);
  }
  const resB2 = JSON.parse(readFileSync(b2Results, 'utf8'));
  assert.equal(resB2.fatal, false);
  assert.ok(resB2.items.some(i => i.item === 'user/omp/agent/config.yml' && i.status === 'installed'), `in-place statuses: ${JSON.stringify(resB2.items)}`);
  assert.ok(resB2.items.some(i => i.item === 'user/omp/agent/skills/good' && i.status === 'unchanged'), 'unchanged in-place files aggregate to unchanged');
  assert.ok(!resB2.items.some(i => i.item === 'user/omp/plugins' && i.status === null), 'no null plugins status without a plugins manifest');
  assert.ok(resB2.items.some(i => i.item === 'user/omp/plugins' && i.status === 'unchanged'),
    'the stray plugins file keeps its aggregated status: bun never runs without a plugins manifest');
  assert.ok(resB2.items.some(i => i.item === 'user/omp/agent/skills/bad' && i.status === 'rejected'), 'the rejection rides in the results');

  // B3: the snapshot drops both rejected skills, the good skill's machine copy is gone
  // (deleted by hand), and the whole workers tree leaves the data set. Deleted lines and
  // the summary count only the files actually removed; nothing reports a kept copy.
  rmSync(join(bData, 'user/omp/agent/skills/bad'), { recursive: true, force: true });
  rmSync(join(bData, 'user/omp/agent/skills/bad-longer-name'), { recursive: true, force: true });
  rmSync(join(bData, 'workers/web'), { recursive: true, force: true });
  rmSync(join(bData, 'workers/keep'), { recursive: true, force: true });
  rmSync(join(reportsDir, 'bad.json'), { force: true });
  rmSync(join(reportsDir, 'bad-longer-name.json'), { force: true });
  rmSync(join(bHome, '.omp/agent/skills/good/SKILL.md'), { force: true });
  rmSync(join(bHome, '.omp/agent/skills/bad/SKILL.md'), { force: true });
  r = run(bHome, bData);
  assert.equal(r.status, 0, `B3: ${r.stderr}`);
  for (const rel of ['omp/agent/skills/bad-longer-name/SKILL.md', 'ottr/workers/web/apt.txt', 'ottr/workers/web/env.txt', 'ottr/workers/keep/apt.txt']) {
    assert.ok(r.stdout.includes(`deleted  .${rel}`), `deletion line for ${rel}: ${r.stdout}`);
    assert.ok(!existsSync(join(bHome, rel)), `${rel} is gone`);
  }
  assert.ok(!r.stdout.includes('deleted  .omp/agent/skills/good'), 'a missing machine file is not deleted again');
  assert.ok(!r.stdout.includes('deleted  .omp/agent/skills/bad/SKILL.md'), 'a dropped rel with no machine copy is not deleted either');
  assert.ok(!r.stdout.includes('changed here, kept'), 'no deletion candidate reports a kept copy');
  const sb3 = homeSummary(r.stdout);
  assert.deepEqual([sb3.installed, sb3.deleted], [1, 4], `B3 summary: ${r.stdout}`);
  assert.ok(sb3.unchanged > 0, 'the surviving files are unchanged');
  assert.ok(!existsSync(join(bHome, '.ottr/workers')), 'the emptied workers dir is pruned');

  // B4: two machine copies that match neither the record nor the snapshot refuse with
  // the exact conflict text; every destination lands on its own indented line.
  writeFileSync(join(bHome, '.omp/agent/config.yml'), 'machine-state\n');
  const goodLive = join(bHome, '.omp/agent/skills/good/SKILL.md');
  writeFileSync(goodLive, 'machine-good\n');
  put(bData, 'user/omp/agent/config.yml', CONFIG3);
  r = run(bHome, bData);
  assert.equal(r.status, 1, 'a plain conflict refuses the run');
  const conflictLines = r.stderr.split('\n');
  assert.equal(conflictLines[0], 'Refusing to overwrite files that hold neither the snapshot nor what alate last installed here (machine state wins: commit the change to the data repo, or --force overrides):', `conflict head: ${r.stderr}`);
  assert.ok(conflictLines.slice(1).includes(`  ${join(bHome, '.omp/agent/config.yml')}`), `config conflict line: ${r.stderr}`);
  assert.ok(conflictLines.slice(1).includes(`  ${goodLive}`), `skill conflict line: ${r.stderr}`);

  // --- CRLF guard (ALAT-178/183): git-tracked data dirs decide by blob equality. -----
  const cData = join(tmpReal, 'c-data');
  const cHome = join(tmpReal, 'c-home');
  put(cData, 'user/omp/agent/config.yml', CONFIG1);
  put(cData, 'user/omp/agent/skills/crc/SKILL.md', skillMd('crc'));
  put(cData, 'user/omp/agent/skills/crc/.skillspector-baseline.yaml', '# fixture baseline\n');
  put(cData, 'user/omp/agent/skills/crc/cr.txt', 'alpha\rbeta\n');
  for (const args of [['init', '-q'], ['config', 'user.email', 't@example'], ['config', 'user.name', 't'], ['add', '-A'], ['commit', '-q', '-m', 'init']]) {
    const g = spawnSync('git', ['-C', cData, ...args], { encoding: 'utf8' });
    assert.equal(g.status, 0, `git ${args[0]}: ${g.stderr}`);
  }

  // C1: a CR file whose working copy equals its committed blob installs, CR included.
  r = run(cHome, cData, ['--skip-plugins']);
  assert.equal(r.status, 0, `C1: ${r.stderr}`);
  assert.deepEqual(readFileSync(join(cHome, '.omp/agent/skills/crc/cr.txt')), Buffer.from('alpha\rbeta\n'), 'a committed CR file installs byte-identically');

  // C2: the same file converted to CRLF in the working tree (dirty vs the blob) is a
  // real conversion: the guard refuses with the full fix text and names the file.
  writeFileSync(join(cData, 'user/omp/agent/skills/crc/cr.txt'), 'alpha\r\nbeta\r\n');
  r = run(cHome, cData, ['--skip-plugins']);
  assert.equal(r.status, 1, 'a converted working copy refuses');
  assert.deepEqual(r.stderr.trimEnd(), [
    `refusing: 1 text file in baseline-shipping skills of ${cData} hold CR bytes (CRLF line endings).`,
    'The scan baselines fingerprint LF bytes, so CRLF source bytes would reject skills that are fine.',
    'Fix the data repo checkout, then run again: set core.autocrlf=false there, remove the named files, and run git checkout -- . in the data repo; a file git does not track must be removed or rewritten to LF.',
    '  user/omp/agent/skills/crc/cr.txt',
  ].join('\n'), `C2 refusal text: ${r.stderr}`);
  assert.equal(got(cHome, '.omp/agent/skills/crc/cr.txt'), 'alpha\rbeta\n', 'the refusal happens before any write: the committed CR bytes stay');

  // C3: a pre-walk-rejected skill (broken SKILL.md) is skipped by the CR walk, so its
  // CR bytes never trigger the refusal — the run fails only through the structure gate.
  const c0Data = join(tmpReal, 'c0-data');
  const c0Home = join(tmpReal, 'c0-home');
  put(c0Data, 'user/omp/agent/config.yml', CONFIG1);
  put(c0Data, 'user/omp/agent/skills/crskip/.skillspector-baseline.yaml', '# fixture baseline\n');
  put(c0Data, 'user/omp/agent/skills/crskip/SKILL.md', '# no frontmatter\n');
  put(c0Data, 'user/omp/agent/skills/crskip/cr.txt', 'x\r\ny\r\n');
  r = run(c0Home, c0Data, ['--skip-plugins']);
  assert.equal(r.status, 1, 'the broken skill fails the run');
  assert.equal(r.stderr, '', 'no CRLF refusal for a pre-walk-rejected skill');
  assert.ok(r.stdout.includes('Failed items:'), `the structure rejection reports: ${r.stdout}`);
  assert.ok(r.stdout.includes('user/omp/agent/skills/crskip'), `the rejected skill is named: ${r.stdout}`);

  // C4/C5: without git to answer, every CR text file in a baseline-shipping skill is a
  // refusal. The message names the first ten sorted files, then the remainder.
  const crlfData = (dir, count) => {
    put(dir, 'user/omp/agent/config.yml', CONFIG1);
    put(dir, 'user/omp/agent/skills/many/.skillspector-baseline.yaml', '# fixture baseline\n');
    put(dir, 'user/omp/agent/skills/many/SKILL.md', skillMd('many'));
    const names = [];
    for (let i = 1; i <= count; i++) {
      const name = `r${String(i).padStart(2, '0')}.txt`;
      names.push(`  user/omp/agent/skills/many/${name}`);
      put(dir, `user/omp/agent/skills/many/${name}`, `line ${i}\r\n`);
    }
    return names.sort();
  };
  const refusalFor = (data, count) => {
    const named = crlfData(data, count);
    const lines = [
      `refusing: ${count} text files in baseline-shipping skills of ${data} hold CR bytes (CRLF line endings).`,
      'The scan baselines fingerprint LF bytes, so CRLF source bytes would reject skills that are fine.',
      'Fix the data repo checkout, then run again: set core.autocrlf=false there, remove the named files, and run git checkout -- . in the data repo; a file git does not track must be removed or rewritten to LF.',
      ...named.slice(0, 10),
    ];
    if (count > 10) lines.push(`  … and ${count - 10} more`);
    return lines.join('\n');
  };
  const c4Data = join(tmpReal, 'c4-data');
  const c4Home = join(tmpReal, 'c4-home');
  crlfData(c4Data, 12);
  r = run(c4Home, c4Data, ['--skip-plugins']);
  assert.equal(r.status, 1, 'twelve CR files refuse');
  assert.equal(r.stderr.trimEnd(), refusalFor(c4Data, 12), `C4 refusal text: ${JSON.stringify(r.stderr)}`);
  const c5Data = join(tmpReal, 'c5-data');
  const c5Home = join(tmpReal, 'c5-home');
  crlfData(c5Data, 10);
  r = run(c5Home, c5Data, ['--skip-plugins']);
  assert.equal(r.status, 1, 'ten CR files refuse');
  assert.equal(r.stderr.trimEnd(), refusalFor(c5Data, 10), `C5 refusal names exactly ten files and no remainder line: ${JSON.stringify(r.stderr)}`);

  // --- In-place vendored-skill rejection: 2993/3114 class ----------------------------
  const shData = join(tmpReal, 'sh-data');
  const shHome = join(tmpReal, 'sh-home');
  put(shData, 'user/omp/agent/config.yml', CONFIG1);
  const shippedY = shippedSkillNames[0];
  r = run(shHome, shData, ['--skip-plugins']);
  assert.equal(r.status, 0, `SH1: ${r.stderr}`);
  const yInstalled = got(shHome, `.agents/skills/${shippedY}/SKILL.md`);
  const recSh1 = record(shHome);
  const yPath = join(scriptDir, 'shipped', 'ottr', '.agents', 'skills', shippedY, 'SKILL.md');
  writeFileSync(yPath, `${readFileSync(yPath, 'utf8')}v2\n`);
  setReport(shippedY, REJECT_REPORT, 1);
  const sh2Results = join(tmp, 'sh2-results.json');
  r = run(shHome, shData, ['--skip-plugins'], { [PROVISION_ENV]: sh2Results });
  assert.equal(r.status, 1, `SH2 must fail on the vendored rejection: ${r.stderr}`);
  assert.equal(r.stderr, '', 'SH2 reports through stdout');
  assert.ok(r.stdout.includes(`scan rejected user/agents/skills/${shippedY}, kept the previously installed version`), `note: ${r.stdout}`);
  assert.ok(r.stdout.includes(`user/agents/skills/${shippedY} — rejected: BADRULE at SKILL.md:3`), `failed item: ${r.stdout}`);
  assert.equal(got(shHome, `.agents/skills/${shippedY}/SKILL.md`), yInstalled, 'a scan-rejected vendored skill keeps its installed bytes');
  const recSh2 = record(shHome);
  for (const [k, v] of Object.entries(recSh1)) {
    if (k.startsWith(`agents/skills/${shippedY}/`)) assert.equal(recSh2[k], v, `record kept for ${k}`);
  }
  const resSh2 = JSON.parse(readFileSync(sh2Results, 'utf8'));
  assert.ok(resSh2.items.some(i => i.item === `user/agents/skills/${shippedY}` && i.status === 'rejected'), 'the vendored rejection rides in the results');
  rmSync(join(reportsDir, `${shippedY}.json`), { force: true });

  // --- Layer scan inconclusive (ALAT-203): the fresh bytes swap back to the live ones.
  const liData = join(tmpReal, 'li-data');
  const liHome = join(tmpReal, 'li-home');
  const liBase = join(liHome, '.alate');
  const liCurrent = join(liBase, 'current');
  put(liData, 'user/omp/agent/config.yml', CONFIG1);
  put(liData, 'user/omp/agent/skills/deep/SKILL.md', skillMd('deep'));
  put(liData, 'user/omp/agent/skills/deep/sub/nested.md', 'nested body\n');
  r = run(liHome, liData, ['--skip-plugins', '--layer']);
  assert.equal(r.status, 0, `LI1: ${r.stderr}`);
  const li1 = realpathSync(liCurrent);
  const recLi1 = record(li1);
  assert.ok(recLi1['omp/agent/skills/deep/sub/nested.md'], 'the nested file is recorded');

  // LI2: the fresh deep bytes turn inconclusive (runtime-limit ledger on all three
  // passes): the fresh dir is replaced by a byte copy of the live dir, the record rels
  // come back with the live fingerprints, and the item reports inconclusive with the
  // boilerplate stripped from the first report line.
  put(liData, 'user/omp/agent/skills/deep/SKILL.md', skillMd('deep', '# deep v2\n'));
  setReport('deep', DEGRADED_REPORT, 0);
  r = run(liHome, liData, ['--skip-plugins', '--layer']);
  assert.equal(r.status, 1, `LI2 must fail on the inconclusive item: ${r.stderr}`);
  assert.equal(r.stderr, '', 'LI2 reports through stdout');
  const li2 = realpathSync(liCurrent);
  assert.notEqual(li2, li1, 'the new layer still goes live');
  assert.equal(got(li2, '.omp/agent/skills/deep/SKILL.md'), skillMd('deep'), 'the fresh bytes are swapped back for the live ones');
  assert.equal(got(li2, '.omp/agent/skills/deep/sub/nested.md'), 'nested body\n', 'nested live files are copied with clean modes');
  const recLi2 = record(li2);
  for (const [k, v] of Object.entries(recLi1)) {
    if (k.startsWith('omp/agent/skills/deep/')) assert.equal(recLi2[k], v, `record restored for ${k}`);
  }
  assert.ok(Object.keys(recLi2).filter(k => k.startsWith('omp/agent/skills/deep/')).length
    === Object.keys(recLi1).filter(k => k.startsWith('omp/agent/skills/deep/')).length, 'no extra record entries appear');
  assert.equal(recLi2['omp/agent/config.yml'], recLi1['omp/agent/config.yml'], 'the record strip never touches unrelated entries');
  const why = "the scan hit the scanner's runtime limit again even at the raised budgets (OSV 120 s, static 1200 s per artifact, workflow 2400 s), so its verdict stays unprovable under this load";
  assert.ok(r.stdout.includes(`  user/omp/agent/skills/deep — inconclusive: ${why}`), `inconclusive line: ${r.stdout}`);
  rmSync(join(reportsDir, 'deep.json'), { force: true });

  // --- No-origin gate: upstreams.json without coverage fails the items alone. --------
  const noData = join(tmpReal, 'no-data');
  const noHome = join(tmpReal, 'no-home');
  put(noData, 'user/omp/agent/config.yml', CONFIG1);
  put(noData, 'user/omp/agent/skills/demo/SKILL.md', skillMd('demo'));
  put(noData, 'upstreams.json', '{"own":[]}\n');
  put(noData, 'user/omp/agent/mcp.json', '{"mcpServers":{"uv":{"command":"uvx","args":["some-pkg"]}}}\n');
  r = run(noHome, noData, ['--skip-plugins']);
  assert.equal(r.status, 1, `NOORIGIN: ${r.stderr}`);
  assert.equal(r.stderr, '', 'no-origin items report through stdout');
  const hint = '    uvx package "some-pkg" is not pinned to a version — pin it in mcp.json args as "some-pkg==<version>" and add an upstreams.json item with check {"type":"pypi","package":"some-pkg"}';
  assert.ok(r.stdout.includes('  user/omp/agent/mcp.json "uv" — no origin'), `mcp item line: ${r.stdout}`);
  assert.ok(r.stdout.includes(hint), `origin hint line: ${r.stdout}`);
  assert.ok(r.stdout.includes('  user/omp/agent/skills/demo — no origin'), `skill item line: ${r.stdout}`);
  assert.ok(existsSync(join(noHome, '.omp/agent/config.yml')), 'uncovered items fail alone: the rest installs');
  assert.ok(!existsSync(join(noHome, '.omp/agent/skills/demo')), 'an uncovered skill never installs');
};

if (process.platform === 'win32') {
  console.log('install-user-layers.test.mjs: skipped (needs a POSIX stub scanner and symlinks)');
} else {
  probes();
  console.log('install-user-layers.test.mjs ok');
}
