// Behavior kill-tests for the head gates of install-user.mjs (the module-level helpers the
// run is built on): node install-user-gates.test.mjs
// Hermetic: the tool copy, the data fixture, the target homes, and the stub scanner/bun live
// in one temp dir; every probe spawns install-user.mjs as a child with a scrubbed env, like
// install-bundles.test.mjs. The stubs are POSIX shell scripts, so the file skips itself on
// Windows (install-user.test.mjs keeps the Windows coverage).
//
// Probe map (which assertions kill which mutant groups):
//   layer run A (fresh home, ALATE_LAYER=1, --commit): resolveHome ENOENT walk (30-32, 35,
//     41 via run success), layerMode env flag (24, 26), BUN_ENV_KEYS + bun args via the
//     stub bun env dump (55-64), SKIP_DIRS junk never installs (65-68), crash and hang
//     mutants via plain success (344, 348, 350, 397, 424, 426-430, 441, 446, 453-457,
//     466 routes), childEnv CHILD_ENV_KEYS + PYTHONNOUSERSITE via the stub scanner env
//     dump (566-577).
//   layer run B (machine changes in the live layer): glob semantics of workspaceManifestRels
//     (braceExpand 112-176, classClose 177-192, classTest 193-259, segmentMatches 262-328),
//     the parts walk (341-342, 353-361, 365, 369-417), fileDepTarget (89-110), the BFS
//     (436, 443, 453-468) and pluginInstallFile (482-488), each via the takes/kept note of
//     a dep target's machine-changed marker.
//   layer runs C/D (root manifest dep "file:.."): homeSegsToRel single-segment arm (79).
//   cache probes: readPasses/recordPass (698, 705, 707, 710-715, 721-725, 730, 735-738,
//     741-744, 747-752) plus scanner resolution with a missing SKILLSPECTOR_BIN (593, 596).
//   gap probes: the reviewed-coverage gap path for the ALAT-311 reason codes (the gaps loop,
//     coverageKey's reference_unresolved branch, the line-bound gap rendering) via the gap
//     stub and the data-gap snapshot.
//   config probes: gatedConfig/configProblems/lineKey (491, 498, 502, 504-506, 546, 515,
//     514, 517-525, 527-528, 536-537, 540, 553, 556).
//   home probes: --home through a mode-000 dir (34, 35, 36, 44) and under an existing
//     file (42, 43).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  console.log('install-user-gates.test.mjs: skipped (needs a POSIX stub scanner and POSIX paths)');
  process.exit(0);
}

const repo = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'alat260-gates-'));
const guarded = []; // paths whose mode was tightened; restored before cleanup
const guard = (path, mode) => { chmodSync(path, mode); guarded.push(path); };

try {
  const scriptDir = join(tmp, 'tool');
  const stubDir = join(tmp, 'stub');
  const envlog = join(stubDir, 'scanner-env.log');
  const bunlog = join(stubDir, 'bun.log');
  const scanTmpDir = join(tmp, 'tmpdir');
  mkdirSync(join(scriptDir, 'lib'), { recursive: true });
  mkdirSync(join(scriptDir, 'web'), { recursive: true });
  mkdirSync(stubDir, { recursive: true });
  mkdirSync(scanTmpDir, { recursive: true });
  for (const rel of ['install-user.mjs', 'sync.mjs', 'lib/data.mjs', 'lib/bundles.mjs', 'lib/shipped.mjs', 'web/diff.mjs'])
    copyFileSync(fileURLToPath(new URL(`./${rel}`, import.meta.url)), join(scriptDir, rel));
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

  // The pin travels with the script: parse it from the copy the run executes, so the stub
  // answers the version the (possibly instrumented) gate enforces. The match stays on one
  // line and takes the first quoted literal after the assignment — a Stryker sandbox rewrites
  // the statement into `const SKILLSPECTOR_REF = stryMutAct...() ? "" : (stryCov..., 'v2.13.0');`
  // and a strict whole-statement regex breaks the gate's dry run.
  const installScript = join(scriptDir, 'install-user.mjs');
  const pin = readFileSync(installScript, 'utf8').match(/const SKILLSPECTOR_REF = .*?'([^']+)'/)?.[1];
  assert.ok(pin, 'install-user.mjs must pin SKILLSPECTOR_REF');

  const scanReport = JSON.stringify({ issues: [], suppressed: [], suppressed_count: 0 });
  writeFileSync(join(stubDir, 'skillspector'), [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then printf '%s\\n' "SkillSpector ${pin}"; { env; } >> '${envlog}' 2>/dev/null; exit 0; fi`,
    `printf '%s\\n' '${scanReport}'`,
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(join(stubDir, 'skillspector'), 0o755);
  // The ALAT-311 gap stub: the gap-skill snapshot gets the two-new-reason-code report (one
  // JSON line), every other snapshot (the shipped ones) gets the clean report, so only
  // gap-skill's verdict rides on the review entries.
  const gapScanReport = JSON.stringify({ issues: [], suppressed: [], suppressed_count: 0, analysis_completeness: { is_complete: false, status: 'partial', ledger_exceptions: [
    { outcome: 'partial', phase: 'reference_resolution', reason_code: 'reference_unresolved', path: 'SKILL.md', start_line: 3, end_line: 3 },
    { outcome: 'partial', phase: 'static', reason_code: 'json_quote_ownership_limit', path: 'docs/big.json', source_start_offset: 0, source_end_offset: 12000, observed_characters: 12000, limit_characters: 10000 },
  ], scope_exclusions: [] } });
  const gapStub = join(stubDir, 'skillspector-gap');
  writeFileSync(gapStub, [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then printf '%s\\n' "SkillSpector ${pin}"; exit 0; fi`,
    'name=$(basename "$2")',
    `if [ "$name" = "gap-skill" ]; then printf '%s\\n' '${gapScanReport}'; else printf '%s\\n' '${scanReport}'; fi`,
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(gapStub, 0o755);
  writeFileSync(join(stubDir, 'bun'), [
    '#!/bin/sh',
    `printf 'args: %s\\n' "$*" >> '${bunlog}'`,
    `{ env; } >> '${bunlog}'`,
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(join(stubDir, 'bun'), 0o755);
  const scanStub = join(stubDir, 'skillspector');
  const noVenv = join(tmp, 'no-venv');

  /** Scrubbed child env: HOME is the fixture home, the server canary never passes. */
  const childEnv = (home, over = {}) => ({
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: scanTmpDir,
    LANG: 'GATELANG',
    LC_ALL: 'GATELC',
    TZ: 'GATETZ',
    XDG_CACHE_HOME: join(tmp, 'xdg-cache'),
    HTTP_PROXY: 'http://gate-http-proxy:1',
    HTTPS_PROXY: 'http://gate-https-proxy:2',
    NO_PROXY: 'gate-no-proxy',
    http_proxy: 'http://gate-http-proxy-lower:3',
    https_proxy: 'http://gate-https-proxy-lower:4',
    no_proxy: 'gate-no-proxy-lower',
    TEMP: 'GATETEMP',
    TMP: 'GATETMP',
    SystemRoot: 'GATESYSROOT',
    SystemDrive: 'GATESYSDRIVE',
    ComSpec: 'GATECOMSPEC',
    PATHEXT: 'GATEPATHEXT',
    ALATE_DATA: join(tmp, 'no-aldata'),
    ALATE_API_KEY: 'GATE-SECRET-CANARY',
    PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}`,
    SKILLSPECTOR_VENV: noVenv,
    SKILLSPECTOR_BIN: scanStub,
    ...over,
  });

  /** @param {string} dir @param {string} rel @param {string | Buffer} bytes */
  const put = (dir, rel, bytes) => {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  };

  /** @param {{ home: string, data: string, args?: string[], env?: Record<string, string>, results?: string }} opts */
  const runInstall = ({ home, data, args = [], env = {}, results }) => {
    const e = childEnv(home, results ? { ALATE_PROVISION_RESULTS: results, ...env } : env);
    return spawnSync(process.execPath, [installScript, '--data', data, ...args], { encoding: 'utf8', env: e, cwd: tmp, timeout: 25000 });
  };

  const freshHome = name => join(tmp, name, 'home'); // parent exists, home itself does not

  // -------------------------------------------------------------------------
  // Shared layer fixture: one data tree whose plugins manifest drives every glob
  // helper through the layer-mode machine-change notes.
  // -------------------------------------------------------------------------
  const dataLayer = join(tmp, 'data-layer');
  put(dataLayer, 'user/omp/agent/config.yml', 'agent:\n  mode: standard\n');
  put(dataLayer, 'user/omp/agent/notes.txt', 'machine notes\n');
  put(dataLayer, 'user/misc/notes.txt', 'misc notes\n');
  put(dataLayer, 'user/omp/agent/__pycache__/junk.txt', 'x\n'); // SKIP_DIRS junk
  put(dataLayer, 'user/omp/agent/.git/junk', 'x\n');

  // Feature dirs: [plugins-relative dir, is the dir a workspace member?]. Every dir gets a
  // package.json with a file: dep onto its own marker dir at omp/m-<n> — outside omp/plugins,
  // so the plugins prefix arm never decides it and only the dep target does.
  const FEATURE_DIRS = [
    ['lit/mem', true], ['lit/other', false],
    ['w/star', true], ['w/starfish', true], ['w/unstar', false],
    ['w/qxt', true], ['w/qt', false], ['w/qxyt', false],
    ['w/ax', true], ['w/bx', true], ['w/cx', false],
    ['w/aeg', true], ['w/neg', false],
    ['w/aeg2', true], ['w/neg2', false],
    ['w/a1', true], ['w/b1', true], ['w/c1', true], ['w/d1', false], ['w/01', false], ['w/z1', false],
    ['w/a2', true], ['w/b2', false], ['w/c2', true], ['w/d2', true],
    ['w/a3', true], ['w/b3', true],
    ['w/x*y', true], ['w/xzy', false], ['w/xqy', false],
    ['w/undone', true], ['w/und', false],
    ['w/]x', true], ['w/]q', false], ['w/\\q', false], ['w/\\x2', false], ['w/xq', true], ['w/!eg', true],
    ['w/xaab', true], ['w/xa', false],
    ['w/ax2', true],
    ['deep/leaf', true], ['lit/leaf', true], ['deep/other', false],
    ['br/alpha', true], ['br/beta', true], ['br/gamma', false],
    ['br2/outer1', true], ['br2/outer2', true], ['br2/plain', true],
    ['brX/xy', true], ['brX/z', true],
    ['brY/ab', true], ['brY/c', true],
    ['zq9', true], ['zw9', true],
    ['q1/starx', true],
    ['kept/mem', true],
    ['x', true],
    ['unb{left', true],
    ['leaf', true],
  ];
  const depOf = new Map(); // plugins dir rel -> marker dir name at omp/m-<n>
  FEATURE_DIRS.forEach(([rel], i) => depOf.set(rel, `m-${i}`));
  for (const [rel] of FEATURE_DIRS) {
    const dep = depOf.get(rel);
    const depth = rel.split('/').length;
    put(dataLayer, `user/omp/plugins/${rel}/package.json`, `${JSON.stringify({ name: rel.split('/').pop(), dependencies: { m: `file:${'../'.repeat(depth + 1)}${dep}` } }, null, 2)}\n`);
    put(dataLayer, `user/omp/${dep}/marker.txt`, 'one\n');
  }
  // The lit/mem member manifest carries an object workspaces key without a packages array
  // (the fallback arm the mutant replaces), a nested absurd member dir only the mutant
  // fallback can reach, and a ./-prefixed dep whose pops leave omp/plugins (the ./-skip
  // mutants keep the dot and land the target inside omp/plugins instead).
  put(dataLayer, 'user/omp/plugins/lit/mem/package.json', `${JSON.stringify({ name: 'mem', workspaces: {}, dependencies: { m: 'file:../../../m-0', dot: 'file:./../../../m-dot' } })}\n`);
  put(dataLayer, 'user/omp/m-dot/marker.txt', 'one\n');
  put(dataLayer, 'user/omp/plugins/lit/mem/Stryker was here/package.json', `${JSON.stringify({ name: 'swx', dependencies: { s2: 'file:../../../../m-swx' } })}\n`);
  put(dataLayer, 'user/omp/m-swx/marker.txt', 'one\n');
  // Manifests inside the mutant-reachable targets of the non-file dep specs: only the
  // mutants queue them, and their deps land outside omp/plugins.
  put(dataLayer, 'user/omp/plugins/s:/e/p/package.json', `${JSON.stringify({ name: 'https-target', dependencies: { o: 'file:../../../../m-out' } })}\n`);
  put(dataLayer, 'user/omp/m-out/marker.txt', 'one\n');
  put(dataLayer, 'user/omp/plugins/abs/path/package.json', `${JSON.stringify({ name: 'abs-target', dependencies: { o: 'file:../../../../m-out2' } })}\n`);
  put(dataLayer, 'user/omp/m-out2/marker.txt', 'one\n');

  // Queue-only manifests: dirs no pattern names; only the mutants reach them.
  put(dataLayer, 'user/Stryker was here/package.json', `${JSON.stringify({ name: 'sw', dependencies: { s: 'file:dep-sw' } })}\n`);
  put(dataLayer, 'user/Stryker was here/dep-sw/marker.txt', 'one\n');
  put(dataLayer, 'user/null/package.json', `${JSON.stringify({ name: 'null-manifest', dependencies: { n: 'file:dep-null' } })}\n`);
  put(dataLayer, 'user/null/dep-null/marker.txt', 'one\n');
  put(dataLayer, 'user/bove/package.json', `${JSON.stringify({ name: 'bove', dependencies: { b: 'file:dep-w2' } })}\n`);
  put(dataLayer, 'user/bove/dep-w2/marker.txt', 'one\n');

  // Root manifest deps with crafted specs (targets outside the glob fixture).
  put(dataLayer, 'user/omp/elsewhere/marker.txt', 'one\n');
  put(dataLayer, 'user/omp/dep-x/marker.txt', 'one\n');
  put(dataLayer, 'user/p-dep/marker.txt', 'one\n');

  const WORKSPACES = [
    'lit/mem',
    'w/star*', 'w/q?t', 'w/[ab]x', 'w/[!n]eg', 'w/[^n]eg2',
    'w/[a-c]1', 'w/[acd]2', 'w/[ab]3',
    'w/x\\*y', 'w/und[ef', 'w/[a\\]]x', 'w/[\\x]q', 'w/*ab',
    'deep/**/leaf', '**/leaf',
    'br/{alpha,beta}', 'br2/{out{er1,er2},plain}', 'brX/{xy,z}', 'brY/{ab,c}',
    'z{q,w}9', '{}x', 'unb{left',
    'q1//starx', 'w/./ax2',
    'up/../kept/mem', '../../../above', '../..', 'nomatch/*',
    5, // non-string pattern: skipped today, crashes the mutant arm
  ];
  const ROOT_DEPS = {
    c: 'file:../dep-x',       // plain relative: target omp/dep-x
    d: 'file:../../../p-dep', // pops past the root: null target, mutant arm reaches p-dep
    e: 'file:../..',          // empty segments: null target, crash in the mutant arm
    f: 'https://e/p',         // not a file dep: skipped, mutant arm maps omp/plugins/s:/e/p
    g: 'file:/abs/path',      // absolute file dep: skipped, mutant arm maps omp/plugins/abs/path
    h: 5,                     // non-string spec: skipped today, crashes the mutant arm
  };
  put(dataLayer, 'user/omp/plugins/package.json', `${JSON.stringify({ name: 'plugins', private: true, workspaces: WORKSPACES, dependencies: ROOT_DEPS }, null, 2)}\n`);

  const homeAB = freshHome('layer-glob'); // parent exists, home does not (resolveHome walks)
  const COMMIT_A = '0123456789abcdef0123456789abcdef01234567';

  // --- Layer run A: creates the first layer over a fresh home -----------------
  rmSync(bunlog, { force: true });
  const runA = runInstall({ home: homeAB, data: dataLayer, args: ['--commit', COMMIT_A], env: { ALATE_LAYER: '1' } });
  assert.equal(runA.status, 0, `layer run A failed: ${runA.stderr}\n${runA.stdout}`);
  const layer1 = realpathSync(join(homeAB, '.alate', 'current'));
  assert.ok(layer1.startsWith(join(homeAB, '.alate', 'layers')), 'run A must create the layer under .alate/layers');
  assert.match(runA.stdout, /switched .*\.alate[/\\]current -> /, 'run A must switch current');
  // resolveHome walked the two missing home segments: 30/31/32 hang, 35/41/42/43 refuse.
  // ALATE_LAYER=1 without --layer: 24/26 drop the env arm and run in place instead.
  assert.ok(existsSync(join(layer1, '.omp', 'agent', 'config.yml')), 'layer must carry the snapshot config');

  // bun env allowlist: the stub bun dumped its args and env.
  {
    const log = readFileSync(bunlog, 'utf8');
    assert.match(log, /args: install --config=\S+ --frozen-lockfile --backend copyfile --linker hoisted --ignore-scripts/, 'bun must run frozen with scripts off');
    for (const [key, value] of [
      ['PATH', `${stubDir}${delimiter}`], ['TMPDIR', scanTmpDir],
      ['LANG', 'GATELANG'], ['LC_ALL', 'GATELC'],
      ['HTTP_PROXY', 'http://gate-http-proxy:1'], ['HTTPS_PROXY', 'http://gate-https-proxy:2'], ['NO_PROXY', 'gate-no-proxy'],
      ['http_proxy', 'http://gate-http-proxy-lower:3'], ['https_proxy', 'http://gate-https-proxy-lower:4'], ['no_proxy', 'gate-no-proxy-lower'],
    ]) assert.ok(log.includes(`${key}=${value}`), `bun env must pass ${key} (BUN_ENV_KEYS mutant)`);
    // HOME and the caller's XDG_CACHE_HOME sit in the turn-writable home: bun gets a private HOME instead.
    assert.ok(!log.includes(`HOME=${homeAB}`) && !log.includes(`XDG_CACHE_HOME=${join(tmp, 'xdg-cache')}`), 'bun env must never carry the caller home');
    assert.ok(!log.includes('GATE-SECRET-CANARY'), 'bun env must never carry the server canary');
  }
  // SKIP_DIRS: snapshot junk under the skipped names never installs (65-68).
  assert.ok(!existsSync(join(layer1, '.omp', 'agent', '__pycache__')), '__pycache__ must not install');
  assert.ok(!existsSync(join(layer1, '.omp', 'agent', '.git')), '.git must not install');

  // --- Layer run B: machine changes meet the plan -----------------------------
  const layerChanges = [];
  const expect = new Map(); // planRel -> 'takes' | 'kept'
  const change = (planRel, want) => {
    writeFileSync(join(layer1, '.' + planRel), 'changed-by-the-machine\n');
    layerChanges.push(planRel);
    expect.set(planRel, want);
  };
  const markerRel = dep => `omp/${dep}/marker.txt`;
  for (const [rel, member] of FEATURE_DIRS) change(markerRel(depOf.get(rel)), member ? 'takes' : 'kept');
  change('omp/m-dot/marker.txt', 'takes');               // ./ segment skipped: 89-96 keep the dot mutated
  change('omp/elsewhere/marker.txt', 'kept');            // 108 drops the push: target widens to omp
  change('omp/dep-x/marker.txt', 'takes');               // 97/99 flip this to kept/null
  change('p-dep/marker.txt', 'kept');                    // 102/105/107/110 reach it only mutated
  change('omp/m-out/marker.txt', 'kept');                // 453-457/462 process the https spec mutated
  change('omp/m-out2/marker.txt', 'kept');               // 463 processes file:/abs/path mutated
  change('Stryker was here/dep-sw/marker.txt', 'kept');  // 338/342/365 queue the sentinel dir mutated
  change('null/dep-null/marker.txt', 'kept');            // 466 adds the null target mutated
  change('omp/m-swx/marker.txt', 'kept');                // 443 workspaces-object fallback
  change('bove/dep-w2/marker.txt', 'kept');              // 396/406-408 keep walking outside
  change('omp/agent/notes.txt', 'kept');                 // 482/486/488 make every rel a plugin file
  change('misc/notes.txt', 'kept');                      // same flip, outside omp

  const runB = runInstall({ home: homeAB, data: dataLayer, args: ['--layer', '--commit', COMMIT_A] });
  assert.equal(runB.status, 0, `layer run B failed: ${runB.stderr}\n${runB.stdout}`);
  for (const rel of layerChanges) {
    const line = runB.stdout.split('\n').find(l => l.includes(`.${rel}`));
    assert.ok(line, `run B must report the change at ${rel}`);
    const want = expect.get(rel);
    if (want === 'takes') assert.match(line, /plugin install file takes the snapshot/, `machine change at ${rel} must take the snapshot (glob marked it a member): ${line}`);
    else assert.match(line, /machine change kept/, `machine change at ${rel} must stay kept (glob must not mark it a member): ${line}`);
  }
  assert.ok(!runB.stdout.includes('GATE-SECRET-CANARY'), 'no canary may leak into output');

  // -------------------------------------------------------------------------
  // Layer runs C/D: a root manifest dep "file:.." resolves to the single segment
  // omp, so the notes.txt change takes the snapshot; the mutant arm appends the
  // sentinel string and the change stays kept.
  // -------------------------------------------------------------------------
  const dataC = join(tmp, 'data-c');
  put(dataC, 'user/omp/agent/config.yml', 'agent:\n  mode: standard\n');
  put(dataC, 'user/omp/agent/notes.txt', 'notes\n');
  put(dataC, 'user/omp/plugins/package.json', `${JSON.stringify({ name: 'plugins', private: true, dependencies: { dotdot: 'file:..' } })}\n`);
  const homeCD = freshHome('layer-dotdot');
  const runC = runInstall({ home: homeCD, data: dataC, args: ['--layer', '--commit', COMMIT_A] });
  assert.equal(runC.status, 0, `layer run C failed: ${runC.stderr}`);
  const layerC = realpathSync(join(homeCD, '.alate', 'current'));
  writeFileSync(join(layerC, '.omp', 'agent', 'notes.txt'), 'changed-by-the-machine\n');
  const runD = runInstall({ home: homeCD, data: dataC, args: ['--layer', '--commit', COMMIT_A] });
  assert.equal(runD.status, 0, `layer run D failed: ${runD.stderr}`);
  const notesLine = runD.stdout.split('\n').find(l => l.includes('.omp/agent/notes.txt'));
  assert.ok(notesLine, 'run D must report the notes.txt change');
  assert.match(notesLine, /plugin install file takes the snapshot/, `the file:.. dep makes all of omp a plugin install file: ${notesLine}`);

  // -------------------------------------------------------------------------
  // Scan cache probes (readPasses/recordPass)
  // -------------------------------------------------------------------------
  const dataCache = join(tmp, 'data-cache');
  put(dataCache, 'user/agents/skills/cache-skill/SKILL.md', '---\nname: cache-skill\ndescription: Test skill.\n---\nBody\n');
  put(dataCache, 'user/agents/skills/cache-skill/node_modules/junk.js', 'x\n'); // SKIP_DIRS
  put(dataCache, 'user/omp/agent/__pycache__/junk.txt', 'x\n'); // SKIP_DIRS
  put(dataCache, 'user/omp/agent/.git/junk', 'x\n'); // SKIP_DIRS
  const shippedSkillsDir = join(scriptDir, 'shipped', 'ottr', '.agents', 'skills');
  const shippedCount = readdirSync(shippedSkillsDir).filter(n => statSync(join(shippedSkillsDir, n)).isDirectory()).length;
  const cachePathOf = home => join(home, '.alate', 'skillspector-pass.json');

  // P1: fresh home, no cache: no unreadable/malformed logs (698, 707), the scan runs, the
  // cache records only true token-keyed entries, and the scanner child env is the allowlist.
  const homeP1 = freshHome('cache-fresh');
  rmSync(envlog, { force: true });
  const runP1 = runInstall({ home: homeP1, data: dataCache, env: { __STRYKER_ACTIVE_MUTANT__: '424242' } });
  assert.equal(runP1.status, 0, `cache run P1 failed: ${runP1.stderr}`);
  assert.ok(!runP1.stdout.includes('is unreadable'), 'a missing cache must not log unreadable (698)');
  assert.ok(!runP1.stdout.includes('is malformed'), 'a missing cache must not log malformed (707)');
  assert.match(runP1.stdout, new RegExp(`Scanning ${1 + shippedCount} of ${1 + shippedCount} skill snapshot\\(s\\) \\(0 cached\\)`), 'P1 must scan every skill');
  const passes = JSON.parse(readFileSync(cachePathOf(homeP1), 'utf8'));
  assert.equal(Object.keys(passes).length, 1 + shippedCount, 'P1 must record one pass per skill');
  for (const [key, value] of Object.entries(passes)) {
    assert.equal(value, true, 'only true entries are recorded');
    assert.ok(key.startsWith('skill-pass-fmt-6'), `cache key must carry the format token: ${key}`);
  }
  assert.ok(!existsSync(join(homeP1, '.agents', 'skills', 'cache-skill', 'node_modules')), 'node_modules junk must not install (67)');
  assert.ok(!existsSync(join(homeP1, '.omp', 'agent', '__pycache__')), '__pycache__ junk must not install (68)');
  assert.ok(!existsSync(join(homeP1, '.omp', 'agent', '.git')), '.git junk must not install (66)');
  // scanner child env: the probe child's dump carries the allowlist plus PYTHONNOUSERSITE.
  {
    const log = readFileSync(envlog, 'utf8');
    for (const [key, value] of [
      ['PATH', `${stubDir}${delimiter}`], ['HOME', homeP1], ['USERPROFILE', homeP1], ['TEMP', 'GATETEMP'],
      ['TMP', 'GATETMP'], ['TMPDIR', scanTmpDir], ['LANG', 'GATELANG'], ['LC_ALL', 'GATELC'], ['TZ', 'GATETZ'],
      ['SystemRoot', 'GATESYSROOT'], ['SystemDrive', 'GATESYSDRIVE'], ['ComSpec', 'GATECOMSPEC'], ['PATHEXT', 'GATEPATHEXT'],
      ['PYTHONNOUSERSITE', '1'],
      // The active-mutant marker rides the allowlist so the CLI gate's mutants activate
      // in the nested sync.mjs spawn of the layer build (CHILD_ENV_KEYS).
      ['__STRYKER_ACTIVE_MUTANT__', '424242'],
    ]) assert.ok(log.includes(`${key}=${value}`), `scanner env must pass ${key} (CHILD_ENV_KEYS/scannerEnv mutant)`);
    assert.ok(!log.includes('GATE-SECRET-CANARY'), 'scanner env must never carry the server canary');
  }

  // P4: flip every recorded pass to false: the next run must rescan everything (721/723/725).
  {
    const raw = JSON.parse(readFileSync(cachePathOf(homeP1), 'utf8'));
    for (const key of Object.keys(raw)) raw[key] = false;
    writeFileSync(cachePathOf(homeP1), `${JSON.stringify(raw, null, 2)}\n`);
    const run = runInstall({ home: homeP1, data: dataCache });
    assert.equal(run.status, 0, `cache run P4 failed: ${run.stderr}`);
    assert.match(run.stdout, /\(0 cached\)/, 'false-valued cache entries must rescan (721/723/725)');
  }

  // P2: malformed cache content logs the malformed line (710-715, 730).
  const homeP2 = freshHome('cache-malformed');
  put(homeP2, '.alate/skillspector-pass.json', '[1]\n');
  const runP2 = runInstall({ home: homeP2, data: dataCache });
  assert.equal(runP2.status, 0, `cache run P2 failed: ${runP2.stderr}`);
  assert.ok(runP2.stdout.includes('is malformed; scanning every skill snapshot.'), 'a malformed cache must log the malformed line (710-715, 730)');

  // P3: a symlink at the cache: checkDestination refuses the non-regular entry and the
  // logged reason is the error message, never the code (705 prints undefined instead).
  const homeP3 = freshHome('cache-eloop');
  put(homeP3, '.alate/junk-target.txt', 'x\n');
  symlinkSync(join(homeP3, '.alate', 'junk-target.txt'), join(homeP3, '.alate', 'skillspector-pass.json'));
  const runP3 = runInstall({ home: homeP3, data: dataCache });
  assert.equal(runP3.status, 0, `cache run P3 failed: ${runP3.stderr}`);
  assert.ok(runP3.stdout.includes('exists and is not a regular file); scanning every skill snapshot.'), `a symlinked cache must log the refusal message (705): ${runP3.stdout.split('\n').find(l => l.includes('is unreadable')) ?? ''}`);

  // P5: a directory at the cache: the rename refuses and no temp file survives (747/749/752).
  const homeP5 = freshHome('cache-dir');
  put(homeP5, '.alate/skillspector-pass.json/stay', 'x\n');
  const runP5 = runInstall({ home: homeP5, data: dataCache });
  assert.notEqual(runP5.status, 0, 'the rename over the cache directory must refuse the run');
  const leftTmp = readdirSync(join(homeP5, '.alate')).filter(n => n.endsWith('.tmp'));
  assert.deepEqual(leftTmp, [], 'the refused record must not leave temp files behind (747/749/752)');

  // P6: an unwritable .alate makes the cache write fail with EACCES: the run refuses (the
  // retry-arm mutants 741/742/743/744 loop forever and hit the spawn timeout instead).
  const homeP6 = freshHome('cache-eacces');
  mkdirSync(join(homeP6, '.alate'), { recursive: true });
  guard(join(homeP6, '.alate'), 0o555);
  const runP6 = runInstall({ home: homeP6, data: dataCache });
  assert.notEqual(runP6.status, 0, 'an unwritable .alate must refuse the run at the cache write');
  assert.match(`${runP6.stderr}`, /EACCES: permission denied, open/, `the refusal must name the cache write: ${runP6.stderr}`);

  // P7: SKILLSPECTOR_BIN at a missing path falls through to PATH (593/596 throw instead).
  const homeP7 = freshHome('cache-nobin');
  const runP7 = runInstall({ home: homeP7, data: dataCache, env: { SKILLSPECTOR_BIN: join(tmp, 'no-such-bin', 'skillspector') } });
  assert.equal(runP7.status, 0, `a missing SKILLSPECTOR_BIN must fall through to PATH: ${runP7.stderr}`);
  assert.match(runP7.stdout, /Scanning \d+ of \d+ skill snapshot/, 'P7 must scan via the PATH stub');

  // Gap probes: the ALAT-311 reviewed-coverage reason codes. Run 1 serves gap-skill the
  // two-gap report with no review entries: the run rejects it, names the line-bound
  // reference gap, and its cache holds only the shipped snapshots' passes. Run 2 adds the
  // two entries (keys from the contract mirrors over the data snapshot) and installs into a
  // fresh home: gap-skill passes and records one pass over that baseline.
  const dataGap = join(tmp, 'data-gap');
  put(dataGap, 'user/omp/agent/config.yml', 'modelRoles:\n  default: zai/glm\n');
  put(dataGap, 'user/agents/skills/gap-skill/SKILL.md', '---\nname: gap-skill\ndescription: Test skill.\n---\nBody\n');
  put(dataGap, 'user/agents/skills/gap-skill/docs/big.json', `{"note": "${'q'.repeat(12000)}"}\n`);
  const homeGapOpen = freshHome('gap-open');
  const runGap1 = runInstall({ home: homeGapOpen, data: dataGap, env: { SKILLSPECTOR_BIN: gapStub } });
  assert.equal(runGap1.status, 1, `gap run 1 failed: ${runGap1.stderr}\n${runGap1.stdout}`);
  assert.ok(runGap1.stdout.includes('user/agents/skills/gap-skill — rejected: incomplete scan coverage at SKILL.md'), `gap run 1 must reject at SKILL.md: ${runGap1.stdout}`);
  assert.ok(runGap1.stdout.includes('  Unreviewed coverage gap: SKILL.md:3 (reference_unresolved)'), `gap run 1 must print the line-bound gap: ${runGap1.stdout}`);
  const gapBaseline = Object.keys(JSON.parse(readFileSync(cachePathOf(homeGapOpen), 'utf8'))).length;
  assert.equal(gapBaseline, shippedCount, 'a rejected gap skill records no pass');
  // The contract mirrors: reference_unresolved binds the line span (line twice, null when
  // absent); json_quote_ownership_limit is the plain ALAT-310 three-field key.
  const gapSkillDir = join(dataGap, 'user/agents/skills/gap-skill');
  const fileHash = (dir, rel) => createHash('sha256').update(readFileSync(join(dir, rel))).digest('hex');
  const refKey = (code, rel, dir, line = null) => `sha256:${createHash('sha256').update(JSON.stringify([code, rel, fileHash(dir, rel), line, line])).digest('hex')}`;
  const covKey = (code, rel, dir) => `sha256:${createHash('sha256').update(JSON.stringify([code, rel, fileHash(dir, rel)])).digest('hex')}`;
  put(dataGap, 'skillspector-reviews.json', `${JSON.stringify({ version: 1, accepted: [
    { skill: 'user/agents/skills/gap-skill', rule: 'reference_unresolved', file: 'SKILL.md', key: refKey('reference_unresolved', 'SKILL.md', gapSkillDir, 3), reason: 'reviewed' },
    { skill: 'user/agents/skills/gap-skill', rule: 'json_quote_ownership_limit', file: 'docs/big.json', key: covKey('json_quote_ownership_limit', 'docs/big.json', gapSkillDir), reason: 'reviewed' },
  ] })}\n`);
  const homeGapClosed = freshHome('gap-closed');
  const runGap2 = runInstall({ home: homeGapClosed, data: dataGap, env: { SKILLSPECTOR_BIN: gapStub } });
  assert.equal(runGap2.status, 0, `gap run 2 failed: ${runGap2.stderr}\n${runGap2.stdout}`);
  assert.ok(existsSync(join(homeGapClosed, '.agents', 'skills', 'gap-skill', 'SKILL.md')), 'the reviewed gap skill must install under the fresh home');
  const gapPasses = JSON.parse(readFileSync(cachePathOf(homeGapClosed), 'utf8'));
  assert.equal(Object.keys(gapPasses).length, gapBaseline + 1, 'the reviewed gap skill must record one pass over the baseline');

  // -------------------------------------------------------------------------
  // Config gate probes (configProblems/lineKey/gatedConfig)
  // -------------------------------------------------------------------------
  // The rejection config: every line the gate must flag, two it must not, one yamlProblems
  // refuses, and one CR-tailed key line only the \r strip can detect.
  const CONFIG_BAD = [
    'agent:',
    '  mode: standard',
    'customDirectories:',                 // 3: plain key -> flagged
    '  - /opt/x',
    'CustomDirectories: "q"',             // 5: case variant, quoted value -> flagged
    '"customDirectories": true',          // 6: double-quoted -> flagged
    '"customDirectories"  : true',        // 7: two spaces before the colon -> flagged
    '"customDirectories"x: true',         // 8: suffix junk -> NOT a key
    '"customDirectories":',               // 9: key line ends at the colon -> flagged
    "'customDirectories': true",          // 10: single-quoted -> flagged
    "'customDirectories'x: true",         // 11: suffix junk -> NOT a key
    "'customDirectories'  : true",        // 12: two spaces -> flagged
    'broken: {flow}',                     // 13: yamlProblems refuses the flow mapping
    'customDirectories:\r',               // 14: CR tail -> flagged only after the \r strip
    'tail: ok',
  ].join('\n');
  const dataBad = join(tmp, 'data-config-bad');
  put(dataBad, 'user/omp/agent/config.yml', CONFIG_BAD);
  const resultsBad = join(tmp, 'results-bad.json');
  const homeBad = freshHome('config-bad');
  const runBad = runInstall({ home: homeBad, data: dataBad, results: resultsBad });
  assert.equal(runBad.status, 1, 'the flagged config must fail the run');
  const badItems = JSON.parse(readFileSync(resultsBad, 'utf8'));
  const configItem = badItems.items.find(i => i.item === 'user/omp/agent/config.yml');
  assert.ok(configItem, 'the results file must carry the config item');
  assert.equal(configItem.status, 'rejected', 'the config item must be rejected');
  const report = configItem.report ?? '';
  const flagged = n => report.includes(`~/.omp/agent/config.yml:${n}: skills.customDirectories left after the strip`);
  for (const n of [3, 5, 6, 7, 9, 10, 12]) assert.ok(flagged(n), `line ${n} must be flagged as a surviving customDirectories key`);
  assert.ok(flagged(14), 'the CR-tailed key line must be flagged (504/506 strip the \\r, 502 keeps the line number)');
  assert.ok(!flagged(8), 'line 8 must not be flagged (the quoted key ends before the suffix)');
  assert.ok(!flagged(11), 'line 11 must not be flagged');
  assert.ok(report.includes('~/.omp/agent/config.yml:13: unsupported YAML syntax'), 'the flow mapping must be refused with its rel path (491)');

  // The success config: spellings the gate must let through (over-detection mutants).
  const CONFIG_OK = [
    'agent:',
    '  mode: standard',
    '# customDirectories: never mind',
    'customDirectories #x: q',
    "''customDirectories'': true",
    'plain: value',
  ].join('\n');
  const dataOk = join(tmp, 'data-config-ok');
  put(dataOk, 'user/omp/agent/config.yml', CONFIG_OK);
  const resultsOk = join(tmp, 'results-ok.json');
  const homeOk = freshHome('config-ok');
  const runOk = runInstall({ home: homeOk, data: dataOk, results: resultsOk });
  assert.equal(runOk.status, 0, `the clean config must install: ${runOk.stderr}\n${runOk.stdout}`);
  assert.ok(!runOk.stdout.includes('Failed items'), 'the clean config must produce no failed items');
  assert.equal(readFileSync(join(homeOk, '.omp', 'agent', 'config.yml'), 'utf8'), CONFIG_OK, 'the installed config must carry the snapshot bytes');
  const okItems = JSON.parse(readFileSync(resultsOk, 'utf8'));
  assert.equal(okItems.items.find(i => i.item === 'user/omp/agent/config.yml').status, 'installed', 'the clean config item must install');

  // -------------------------------------------------------------------------
  // --home probes for resolveHome
  // -------------------------------------------------------------------------
  // A mode-000 parent: the realpath error refuses the run before any write; the mutants
  // that swallow it resolve instead and fail later at the first mkdir.
  const eaccDir = join(tmp, 'eacc-home');
  mkdirSync(eaccDir);
  chmodSync(eaccDir, 0o000);
  const runEacc = runInstall({ home: join(eaccDir, 'x'), data: dataOk });
  assert.notEqual(runEacc.status, 0, 'an unreadable home parent must refuse the run');
  // The refusal must come from the walk itself (the error names the home, never the
  // resolved home's .alate child — mutants that swallow the throw fail at the first write).
  const eaccStderr = `${runEacc.stderr}`;
  assert.match(eaccStderr, /EACCES: permission denied/, `an unreadable home parent must refuse with EACCES: ${eaccStderr}`);
  assert.ok(!eaccStderr.includes(`.alate'`), `the EACCES refusal must come from the home resolution, not a later write: ${eaccStderr}`);
  guard(eaccDir, 0o755);

  // A home under an existing file: resolution walks the ENOTDIR away, so the refusal comes
  // from the first write into the resolved home (the lstat of <home>/.alate), not from the
  // walk itself — mutants 42/43 throw inside resolveHome and name <home> instead.
  const fileHome = join(tmp, 'file-home-parent');
  writeFileSync(fileHome, 'x\n');
  const runNotdir = runInstall({ home: join(fileHome, 'sub'), data: dataOk });
  assert.notEqual(runNotdir.status, 0, 'a home under a file must refuse the run');
  assert.ok(
    (runNotdir.stderr ?? '').includes(`ENOTDIR: not a directory, lstat '${join(fileHome, 'sub', '.alate')}'`),
    `the ENOTDIR refusal must come from the first write into the resolved home: ${runNotdir.stderr}`);

  console.log('install-user-gates.test.mjs ok');
} finally {
  for (const path of guarded) chmodSync(path, 0o755);
  rmSync(tmp, { recursive: true, force: true });
}
