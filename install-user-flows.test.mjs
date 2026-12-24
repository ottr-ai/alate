// Mutation-kill behavior probes for the install flows of install-user.mjs (the plan and
// validator region, source lines ~1060-2100): node install-user-flows.test.mjs
// Complements install-bundles.test.mjs and canonical-form.test.mjs. Hermetic: every probe
// spawns install-user.mjs in a private temp fixture (tool copy, data repo, home, stub
// scanner on PATH), asserts observable outcomes (exit codes, stderr text, installed bytes,
// file modes, per-item results JSON), and cleans up. The stub is a POSIX shell script, so
// the file skips itself on Windows (install-user.test.mjs keeps the Windows coverage).
// The PIN parse stays instrumented-safe on purpose: a Stryker sandbox rewrites the
// SKILLSPECTOR_REF statement, so the match takes the first quoted literal after the
// assignment instead of matching the whole statement (sync-user.test.mjs, line 589).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  console.log('install-user-flows.test.mjs: skipped (needs a POSIX stub scanner)');
  process.exit(0);
}

const REPO = fileURLToPath(new URL('./', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'alate-install-flows-'));
let seq = 0;

/** One hermetic tool dir: the scripts, their lib, the vendored shipped tree, the stub. */
const mkTool = () => {
  const dir = join(tmp, `tool-${seq++}`);
  mkdirSync(join(dir, 'lib'), { recursive: true });
  mkdirSync(join(dir, 'web'), { recursive: true });
  for (const rel of ['install-user.mjs', 'sync.mjs', 'lib/data.mjs', 'lib/bundles.mjs', 'lib/shipped.mjs', 'web/diff.mjs'])
    copyFileSync(join(REPO, rel), join(dir, rel));
  const copyTree = (src, dst) => {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const from = join(src, entry.name);
      const to = join(dst, entry.name);
      if (entry.isDirectory()) copyTree(from, to);
      else copyFileSync(from, to);
    }
  };
  copyTree(join(REPO, 'shipped/ottr'), join(dir, 'shipped/ottr'));
  copyFileSync(join(REPO, 'shipped/skillspector-reviews.json'), join(dir, 'shipped/skillspector-reviews.json'));
  // The scan-gate stub: answers --version with the pinned build, every scan with a clean report.
  const pin = readFileSync(join(dir, 'install-user.mjs'), 'utf8').match(/const SKILLSPECTOR_REF = .*?'([^']+)'/)?.[1];
  assert.ok(pin, 'install-user.mjs must pin SKILLSPECTOR_REF');
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  const scanReport = JSON.stringify({ issues: [], suppressed: [], suppressed_count: 0 });
  writeFileSync(join(stubDir, 'skillspector'), [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then echo "SkillSpector ${pin}"; exit 0; fi`,
    `printf '%s\\n' '${scanReport}'`,
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(join(stubDir, 'skillspector'), 0o755);
  return { dir, stubDir };
};

/** @param {string} dir @param {string} rel @param {string | Buffer} bytes */
const put = (dir, rel, bytes) => {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
};
const skillMd = name => `---\nname: ${name}\ndescription: Test skill.\n---\nBody\n`;
const A64 = 'a'.repeat(64);
const PIN1 = `ruff==0.4.0 --hash=sha256:${A64}`;
const PIN2 = `ruff==0.5.0 --hash=sha256:${'b'.repeat(64)}`;
const CFG = 'modelRoles:\n  default: zai/glm\n';
const CFG_WITH_BLOCK = `${CFG}hindsight:\n  apiUrl: http://nas\n  apiToken: $HINDSIGHT_TOKEN\n`;

/** A fresh fixture pair around one tool dir. @param {{ tool?: ReturnType<typeof mkTool> }} [opts] */
const mkFixture = (opts = {}) => {
  const tool = opts.tool ?? mkTool();
  const n = seq++;
  const data = join(tmp, `data-${n}`);
  const home = join(tmp, `home-${n}`);
  mkdirSync(home);
  return { tool, data, home };
};

const sandbox = (fix, home = fix.home) => {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ALATE_DATA: join(tmp, 'no-aldata'),
    PATH: `${fix.tool.stubDir}${delimiter}${process.env.PATH ?? ''}`,
    SKILLSPECTOR_VENV: join(tmp, 'no-venv'),
    SKILLSPECTOR_BIN: '',
  };
  delete env.PI_CODING_AGENT_DIR;
  return env;
};

/** Spawns the copied install-user.mjs; resultsPath turns on the per-item results file. */
const run = (fix, args, resultsPath) => {
  const env = sandbox(fix);
  if (resultsPath) env.ALATE_PROVISION_RESULTS = resultsPath;
  return spawnSync(process.execPath, [join(fix.tool.dir, 'install-user.mjs'), '--home', fix.home, '--data', fix.data, '--skip-plugins', ...args], { encoding: 'utf8', env });
};
const resultsPath = () => join(tmp, `results-${seq++}.json`);
const readResults = path => JSON.parse(readFileSync(path, 'utf8'));
const itemOf = (results, key) => results.items.find(i => i.item === key);
const got = (fix, rel) => readFileSync(join(fix.home, rel), 'utf8');
const has = (fix, rel) => existsSync(join(fix.home, rel));

// ---- Plain (non-bundles) fixtures ------------------------------------------

const putPlainBase = data => {
  put(data, 'user/omp/agent/config.yml', CFG);
};

/** A1/A13/A14 fixture: config, one skill, a full worker-list set. */
const plainMain = () => {
  const fix = mkFixture();
  putPlainBase(fix.data);
  put(fix.data, 'user/omp/agent/skills/demo/SKILL.md', skillMd('demo'));
  put(fix.data, 'workers/proj/apt.txt', 'pkg-one\n');
  put(fix.data, 'workers/proj/env.txt', '# board note\nVAR_ONE  plain\n');
  put(fix.data, 'workers/proj/requirements.txt', `${PIN1}\n`);
  put(fix.data, 'workers/proj/tools.json', JSON.stringify([
    { name: 'proj-tool', url: 'https://example/t.tar.gz', sha256: 'c'.repeat(64), unpack: 'tar.gz', bin: 'tool' },
  ]));
  return fix;
};

/** Validator-refusal fixture: config plus one worker list, no skills. */
const plainWorker = () => {
  const fix = mkFixture();
  putPlainBase(fix.data);
  return fix;
};

// ---- Bundles fixtures -------------------------------------------------------

const BUNDLE_TOOLS = [
  {
    name: 'bundle-tool',
    url: { linux: 'https://example/bundle-linux.tar.gz', win32: 'https://example/bundle-win.zip' },
    sha256: 'c'.repeat(64),
    unpack: 'zip',
    bin: { linux: 'bundle', win32: 'bundle.exe' },
  },
];
const OWN_TOOLS = [
  {
    name: 'own-tool',
    url: { linux: 'https://example/own-linux.tar.gz', win32: 'https://example/own-win.zip' },
    sha256: 'e'.repeat(64),
    unpack: 'zip',
    bin: { linux: 'own', win32: 'own.exe' },
  },
];

/** @param {{ tools?: 'valid' | 'sunos' }} [opts] */
const putBundlesBase = (data, opts = {}) => {
  putPlainBase(data);
  for (const name of ['core-skill', 'gamedev-skill', 'shelf-skill']) put(data, `user/omp/agent/skills/${name}/SKILL.md`, skillMd(name));
  // Three capture sources the knownPlugins set must all read.
  put(data, 'user/omp/plugins/package.json', `${JSON.stringify({ dependencies: { 'pony-a': '1.0.0', '@scope/web-b': '2.0.0' } }, null, 2)}\n`);
  put(data, 'user/omp/plugins/omp-plugins.lock.json', `${JSON.stringify({ plugins: { '@scope/lock-only': {} } })}\n`);
  put(data, 'user/omp/plugins/installed_plugins.json', `${JSON.stringify({ plugins: { '@scope/inst-only': {} } })}\n`);
  put(data, 'bundles/core/skills.txt', 'core-skill\n');
  put(data, 'bundles/core/plugins.txt', '@scope/inst-only\n@scope/lock-only\n');
  put(data, 'bundles/core/apt.txt', 'pkg-one\n');
  put(data, 'bundles/gamedev-2d/skills.txt', 'gamedev-skill\n');
  put(data, 'bundles/gamedev-2d/plugins.txt', '@scope/web-b\n');
  put(data, 'bundles/gamedev-2d/apt.txt', 'pkg-two\n');
  if (opts.tools === 'sunos') {
    // A valid platform that is not this host, so the single entry drops and every
    // source resolves to null (the all-dropped case).
    const other = process.platform === 'win32' ? 'linux' : 'win32';
    const sunosOnly = [{ name: 'other-tool', os: [other], url: 'https://example/s.tar.gz', sha256: 'd'.repeat(64), unpack: 'none' }];
    put(data, 'bundles/gamedev-2d/tools.json', JSON.stringify(sunosOnly));
    put(data, 'workers/alpha/tools.json', JSON.stringify(sunosOnly));
    put(data, 'workers/_all/tools.json', JSON.stringify(sunosOnly));
  } else {
    put(data, 'bundles/gamedev-2d/tools.json', JSON.stringify(BUNDLE_TOOLS));
    put(data, 'workers/alpha/tools.json', JSON.stringify(OWN_TOOLS));
    put(data, 'workers/_all/tools.json', JSON.stringify([
      {
        name: 'fleet-tool',
        url: { linux: 'https://example/fleet-linux.tar.gz', win32: 'https://example/fleet-win.zip' },
        sha256: A64,
        unpack: 'zip',
        bin: { linux: 'fleet', win32: 'fleet.exe' },
      },
    ]));
  }
  put(data, 'workers/alpha/apt.txt', 'pkg-three\n');
  put(data, 'workers/alpha/requirements.txt', `${PIN1}\n`);
  put(data, 'workers/_all/apt.txt', 'fleet-pkg\n');
  put(data, 'workers/_all/env.txt', 'FLEET_VAR\r\n');
  put(data, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { alpha: { bundles: ['gamedev-2d'] }, beta: [] } }));
};

/** @param {{ tools?: 'valid' | 'sunos' }} [opts] */
const bundlesMain = (opts = {}) => {
  const fix = mkFixture();
  putBundlesBase(fix.data, opts);
  return fix;
};

// git index exec-bit fixture (canonical-form specs): an index-executable source installs 0755.
const plainExec = () => {
  const fix = plainWorker();
  put(fix.data, 'user/omp/agent/skills/demo/SKILL.md', skillMd('demo'));
  chmodSync(join(fix.data, 'user/omp/agent/skills/demo/SKILL.md'), 0o755);
  spawnSync('git', ['init', '-q'], { cwd: fix.data });
  spawnSync('git', ['add', '.'], { cwd: fix.data });
  return fix;
};

const gitHead12 = data =>
  spawnSync('git', ['-C', data, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim().slice(0, 12);

try {
  // ---- A: plain in-place install flows -------------------------------------

  // A1 (fresh install, canonical writes, worker render, exec bookkeeping, summary line).
  const a1 = plainMain();
  let r = run(a1, []);
  assert.equal(r.status, 0, `A1 fresh install failed: ${r.stderr}`);
  assert.equal(got(a1, '.omp/agent/config.yml'), CFG, 'config.yml installs the snapshot bytes');
  assert.equal(got(a1, '.omp/agent/skills/demo/SKILL.md'), skillMd('demo'));
  assert.equal(got(a1, '.ottr/workers/proj/apt.txt'), 'pkg-one\n', 'apt.txt stays verbatim');
  assert.equal(got(a1, '.ottr/workers/proj/env.txt'), '# board note\nVAR_ONE  plain\n', 'env.txt installs verbatim LF bytes; the validator only parses, never rewrites');
  assert.equal(got(a1, '.ottr/workers/proj/requirements.txt'), `${PIN1}\n`, 'requirements.txt stays verbatim');
  assert.deepEqual(JSON.parse(got(a1, '.ottr/workers/proj/tools.json')), [
    { name: 'proj-tool', url: 'https://example/t.tar.gz', sha256: 'c'.repeat(64), unpack: 'tar.gz', bin: 'tool' },
  ], 'a plain tools.json passes the per-OS resolver through unchanged');
  for (const name of ['retro', 'llm-to-code']) assert.ok(has(a1, `.agents/skills/${name}/SKILL.md`), `shipped skill ${name} installs`);
  assert.equal((statSync(join(a1.home, '.ottr/workers/proj/apt.txt')).mode & 0o777), 0o644, 'a non-git data dir installs 0644');
  assert.match(r.stdout, /(\d+) installed, 0 unchanged, 0 deleted in /, 'A1 summary line');
  assert.ok(!r.stdout.includes('Stryker'), 'no stray note lines');
  assert.doesNotMatch(r.stdout, /holds no skill folders/, 'A1: the shipped tree is populated, so no empty-tree note');
  // A1b: the second run is byte-stable and reports every entry unchanged.
  r = run(a1, []);
  assert.equal(r.status, 0, `A1 second run failed: ${r.stderr}`);
  assert.match(r.stdout, /0 installed, (\d+) unchanged, 0 deleted in /, 'A1 second-run summary counts only unchanged entries');

  // A-tools: one refusal per observable rule. The per-OS renderer (renderToolsJson)
  // pre-parses every tools.json source, so its own JSON/array/entry-shape messages fire
  // before the five-key validator's parse guards can (those guards are unreachable from
  // any spawned flow); the shape rules below are the validator's observable surface.
  const toolsCases = [
    ['{bad json', '{nope', /workers\/proj\/tools\.json: Expected property name/],
    ['not an array', JSON.stringify({ name: 'x' }), /workers\/proj\/tools\.json: tools\.json must be a JSON array/],
    ['unpack without bin', JSON.stringify([{ name: 'x', url: 'https://e/x', sha256: A64, unpack: 'zip' }]), /tools\.json entry 1: missing key "bin" \(required unless unpack is none\)/],
    ['bad unpack value', JSON.stringify([{ name: 'x', url: 'https://e/x', sha256: A64, unpack: 'rar' }]), /tools\.json entry 1: "unpack" must be one of: zip, tar\.gz, none/],
    ['bad name chars', JSON.stringify([{ name: 'Bad', url: 'https://e/x', sha256: A64, unpack: 'none' }]), /tools\.json entry 1: "name" must match/],
    ['insecure url', JSON.stringify([{ name: 'x', url: 'http://e/x', sha256: A64, unpack: 'none' }]), /tools\.json entry 1: "url" must start with https:\/\//],
    ['short sha256', JSON.stringify([{ name: 'x', url: 'https://e/x', sha256: 'a'.repeat(63), unpack: 'none' }]), /tools\.json entry 1: "sha256" must be 64 lowercase hex characters/],
    ['bin traversal', JSON.stringify([{ name: 'x', url: 'https://e/x', sha256: A64, unpack: 'zip', bin: '../evil' }]), /tools\.json entry 1: "bin" must be a relative archive path/],
  ];
  const toolsFix = plainWorker();
  const toolsRel = 'workers/proj/tools.json';
  for (const [label, body, pattern] of toolsCases) {
    put(toolsFix.data, toolsRel, `${body}\n`);
    r = run(toolsFix, []);
    assert.equal(r.status, 1, `A-tools ${label}: expected refusal, got status ${r.status}`);
    assert.match(r.stderr, pattern, `A-tools ${label}: refusal message`);
    assert.ok(!has(toolsFix, '.ottr'), `A-tools ${label}: nothing written on refusal`);
  }

  // A-bados: a per-OS rule break refuses with the source path prefix stripped once.
  const badOsFix = plainWorker();
  put(badOsFix.data, toolsRel, JSON.stringify([
    { name: 'broken-tool', os: ['sunos'], url: { linux: 'https://e/l' }, sha256: A64, unpack: 'none' },
  ]));
  r = run(badOsFix, []);
  assert.equal(r.status, 1, 'A-bados: per-OS rule break refuses');
  assert.match(r.stderr, /workers\/proj\/tools\.json: entry "broken-tool".*sunos/, 'A-bados names the worker file and entry');
  assert.doesNotMatch(r.stderr, /tools\.json: tools\.json/, 'A-bados strips the renderer prefix exactly once');

  // A-env: a broken line is reported by number, its content never printed.
  const envFix = plainWorker();
  put(envFix.data, 'workers/proj/env.txt', '# c\nbad line here\n');
  r = run(envFix, []);
  assert.equal(r.status, 1, 'A-env: a non-name line refuses');
  assert.match(r.stderr, /workers\/proj\/env\.txt: env\.txt line 2: a line is one name, then optionally the word "plain"/, 'A-env line number and rule');
  assert.doesNotMatch(r.stderr, /bad line here/, 'A-env never prints the line content');

  // A-req: near-miss lines must refuse; the duplicate check is case-insensitive.
  const reqFix = plainWorker();
  const reqRel = 'workers/proj/requirements.txt';
  put(reqFix.data, reqRel, `x pkg==1.0 --hash=sha256:${A64}\n`);
  r = run(reqFix, []);
  assert.equal(r.status, 1, 'A-req: a leading-space line refuses (^ anchor)');
  assert.match(r.stderr, /workers\/proj\/requirements\.txt: requirements\.txt line 1: not a pinned, hashed line/, 'A-req unpinned message');
  put(reqFix.data, reqRel, `pkg==1.0 --hash=sha256:${A64} trailing\n`);
  r = run(reqFix, []);
  assert.equal(r.status, 1, 'A-req: trailing text refuses ($ anchor)');
  assert.match(r.stderr, /not a pinned, hashed line/, 'A-req trailing message');
  put(reqFix.data, reqRel, `PKG==1.0 --hash=sha256:${A64}\npkg==2.0 --hash=sha256:${'b'.repeat(64)}\n`);
  r = run(reqFix, []);
  assert.equal(r.status, 1, 'A-req: a case-variant duplicate refuses');
  assert.match(r.stderr, /workers\/proj\/requirements\.txt: requirements\.txt line 2: duplicate package "pkg"/, 'A-req duplicate line number');

  // A-commit: a malformed --commit refuses before anything else.
  const commitFix = plainWorker();
  r = run(commitFix, ['--commit', 'zz']);
  assert.equal(r.status, 1, 'A-commit refuses');
  assert.match(r.stderr, /refusing: --commit must be 40 or 64 hex characters \(got "zz"\)/, 'A-commit message echoes the value');

  // A-symlink: a user/ snapshot that escapes the data dir refuses the run.
  const linkFix = mkFixture();
  mkdirSync(linkFix.data, { recursive: true });
  const outside = join(tmp, `outside-${seq++}`);
  mkdirSync(join(outside, 'omp'), { recursive: true });
  put(outside, 'omp/agent/config.yml', CFG);
  symlinkSync(outside, join(linkFix.data, 'user'));
  r = run(linkFix, []);
  assert.equal(r.status, 1, 'A-symlink refuses');
  assert.match(r.stderr, /is outside/, 'A-symlink names the escape');

  // A-origin: a broken upstreams.json is a broken gate, not an uncovered item.
  const originFix = plainWorker();
  put(originFix.data, 'upstreams.json', '{"items": [');
  r = run(originFix, []);
  assert.equal(r.status, 1, 'A-origin refuses');
  assert.match(r.stderr, /Nothing installed\. Fix:\n  upstreams\.json:/, 'A-origin fatal gate message');

  // A-gates: per-item rejections (structure gate, config gate) leave the good items in.
  const gatesFix = mkFixture();
  put(gatesFix.data, 'user/omp/agent/config.yml', `${CFG}flowKey: [a]\nflowTwo: {b}\n`);
  put(gatesFix.data, 'user/omp/agent/skills/demo/SKILL.md', skillMd('demo'));
  put(gatesFix.data, 'user/omp/agent/skills/ghost/extra.md', 'no entrypoint\n');
  mkdirSync(join(gatesFix.data, 'user/omp/agent/skills/dirskill/SKILL.md'), { recursive: true });
  const gatesResults = resultsPath();
  r = run(gatesFix, [], gatesResults);
  // A failed item makes the exit code 1 with empty stderr: per-item failure, not a refusal.
  assert.equal(r.status, 1, `A-gates: expected the per-item exit code: ${r.stderr}`);
  assert.equal(r.stderr, '', 'A-gates: a per-item failure prints no refusal');
  const gates = readResults(gatesResults);
  assert.equal(gates.fatal, false, 'A-gates results are not fatal');
  const cfgItem = itemOf(gates, 'user/omp/agent/config.yml');
  assert.ok(cfgItem?.status === 'rejected' && /unsupported YAML syntax/.test(cfgItem.report ?? ''), 'A-gates: the config item is rejected with the YAML rule');
  assert.ok((cfgItem.report ?? '').includes('\n'), 'A-gates: a multi-problem config report keeps its line breaks');
  const ghostItem = itemOf(gates, 'user/omp/agent/skills/ghost');
  assert.ok(ghostItem?.status === 'rejected', 'A-gates: a skill without SKILL.md is rejected');
  assert.match(ghostItem.report ?? '', /user\/omp\/agent\/skills\/ghost\/SKILL\.md: cannot read SKILL\.md/, 'A-gates: the report names the missing entrypoint');
  const dirItem = itemOf(gates, 'user/omp/agent/skills/dirskill');
  assert.ok(dirItem?.status === 'rejected', 'A-gates: a directory entrypoint is rejected');
  assert.match(dirItem.report ?? '', /user\/omp\/agent\/skills\/dirskill\/SKILL\.md: cannot read SKILL\.md/, 'A-gates: a directory entrypoint reports the unreadable entrypoint');
  assert.ok(!has(gatesFix, '.omp/agent/config.yml'), 'A-gates: the rejected config installs nothing');
  assert.ok(!has(gatesFix, '.omp/agent/skills/ghost'), 'A-gates: the rejected skill installs nothing');
  assert.ok(has(gatesFix, '.omp/agent/skills/demo/SKILL.md'), 'A-gates: the clean skill still installs');

  // A-markdown: hidden-character and rules-frontmatter gates judge per file; a nested
  // rules path never gains the frontmatter requirement.
  const mdFix = mkFixture();
  putPlainBase(mdFix.data);
  put(mdFix.data, 'user/omp/agent/EXTRA.md', '# x\u200B\n# y\u200B\n');
  put(mdFix.data, 'user/omp/agent/ALSO.md', '# z\u200B\n');
  put(mdFix.data, 'user/omp/agent/rules/plain.md', '# Rule\n');
  put(mdFix.data, 'user/sub/omp/agent/rules/plain2.md', '# Rule2\n');
  // A skill whose inner file carries a hidden character: the whole-skill gate rejects it,
  // and the per-file gate must not add a second, per-file item for the same bytes.
  put(mdFix.data, 'user/omp/agent/skills/hushskill/SKILL.md', skillMd('hushskill'));
  put(mdFix.data, 'user/omp/agent/skills/hushskill/NOTE.md', '# quiet\u200B\n');
  const mdResults = resultsPath();
  r = run(mdFix, [], mdResults);
  assert.equal(r.status, 1, `A-markdown per-item exit code: ${r.stderr}`);
  assert.equal(r.stderr, '', 'A-markdown: per-item failures print no refusal');
  const md = readResults(mdResults);
  const extraItem = itemOf(md, 'user/omp/agent/EXTRA.md');
  assert.ok(extraItem?.status === 'rejected', 'A-markdown: hidden characters reject the file');
  assert.match(extraItem.report ?? '', /hidden character U\+200B/, 'A-markdown: the report names the code point');
  assert.ok((extraItem.report ?? '').includes('\n'), 'A-markdown: multi-problem reports keep their line breaks');
  assert.ok(itemOf(md, 'user/omp/agent/ALSO.md')?.status === 'rejected', 'A-markdown: every problem file rejects alone');
  const plainItem = itemOf(md, 'user/omp/agent/rules/plain.md');
  assert.match(plainItem.report ?? '', /needs frontmatter with a description/, 'A-markdown: rules require a frontmatter description');
  assert.ok(!has(mdFix, '.omp/agent/EXTRA.md'), 'A-markdown: the rejected file installs nothing');
  assert.ok(has(mdFix, '.sub/omp/agent/rules/plain2.md'), 'A-markdown: a nested rules path installs without the frontmatter requirement');
  const hushItem = itemOf(md, 'user/omp/agent/skills/hushskill');
  assert.ok(hushItem?.status === 'rejected' && /hidden character U\+200B/.test(hushItem.report ?? ''), 'A-markdown: an inner file rejects its whole skill');
  assert.ok(!has(mdFix, '.omp/agent/skills/hushskill'), 'A-markdown: the rejected skill installs nothing');
  assert.ok(itemOf(md, 'user/omp/agent/skills/hushskill/NOTE.md') === undefined, 'A-markdown: the whole-skill gate replaces the per-file gate, no second item');

  // A-config-drop: skills.customDirectories is a machine choice the snapshot never carries.
  const dropFix = mkFixture();
  put(dropFix.data, 'user/omp/agent/config.yml', `${CFG}skills:\n  customDirectories:\n    - /opt/tools\n`);
  r = run(dropFix, []);
  assert.equal(r.status, 0, `A-config-drop run: ${r.stderr}`);
  assert.match(r.stdout, /dropped skills\.customDirectories/, 'A-config-drop note');
  assert.equal(got(dropFix, '.omp/agent/config.yml'), CFG, 'A-config-drop: the entry never lands in the home');

  // A13: a snapshot change replaces a record-matching install without --force.
  put(a1.data, 'user/omp/agent/skills/demo/SKILL.md', skillMd('demo').replace('Body', 'Body v2'));
  put(a1.data, 'workers/proj/requirements.txt', `${PIN2}\n`);
  r = run(a1, []);
  assert.equal(r.status, 0, `A13 record-update run: ${r.stderr}`);
  assert.ok(!r.stdout.includes('Refusing to overwrite'), 'A13: a record-matching copy never conflicts');
  assert.match(r.stdout, /2 installed, /, 'A13 summary: exactly the two changed files install');
  assert.equal(got(a1, '.omp/agent/skills/demo/SKILL.md'), skillMd('demo').replace('Body', 'Body v2'));
  assert.equal(got(a1, '.ottr/workers/proj/requirements.txt'), `${PIN2}\n`, 'A13: the new pin lands');

  // A14: a machine change past the record conflicts; machine state wins.
  const homeSkill = join(a1.home, '.omp/agent/skills/demo/SKILL.md');
  writeFileSync(homeSkill, skillMd('demo').replace('Body', 'Machine edit\n'));
  r = run(a1, []);
  assert.equal(r.status, 1, 'A14 conflict refuses');
  assert.match(r.stderr, /Refusing to overwrite files that hold neither the snapshot nor what alate last installed/, 'A14 conflict message');
  assert.match(r.stderr, /\.omp\/agent\/skills\/demo\/SKILL\.md/, 'A14 conflict names the file');
  r = run(a1, ['--force']);
  assert.equal(r.status, 0, `A14 --force run: ${r.stderr}`);
  assert.equal(got(a1, '.omp/agent/skills/demo/SKILL.md'), skillMd('demo').replace('Body', 'Body v2'), 'A14: --force takes the snapshot');

  // A-exec: the git index mode decides the installed mode, not the filesystem.
  const execFix = plainExec();
  r = run(execFix, []);
  assert.equal(r.status, 0, `A-exec run: ${r.stderr}`);
  assert.equal(statSync(join(execFix.home, '.omp/agent/skills/demo/SKILL.md')).mode & 0o777, 0o755, 'A-exec: an index-executable source installs 0755');
  assert.equal(statSync(join(execFix.home, '.omp/agent/config.yml')).mode & 0o777, 0o644, 'A-exec: everything else installs 0644');

  // ---- B: bundles-mode flows -------------------------------------------------

  const b1 = bundlesMain();
  r = run(b1, []);
  assert.equal(r.status, 0, `B1 bundles install: ${r.stderr}`);
  assert.equal(got(b1, '.ottr/project-skills/alpha/gamedev-skill/SKILL.md'), skillMd('gamedev-skill'), 'B1: the bundle skill installs per project');
  assert.ok(!existsSync(join(b1.home, '.ottr/project-skills/beta')), 'B1: beta plans no non-core skills');
  assert.ok(has(b1, '.omp/agent/skills/core-skill/SKILL.md'), 'B1: a core skill stays global');
  assert.ok(!has(b1, '.omp/agent/skills/gamedev-skill'), 'B1: a bundle skill never installs into the home roots');
  assert.ok(!has(b1, '.omp/agent/skills/shelf-skill') && !has(b1, '.ottr/project-skills/alpha/shelf-skill'), 'B1: a shelf skill installs nowhere');
  assert.equal(got(b1, '.ottr/workers/alpha/apt.txt'), 'pkg-one\npkg-two\npkg-three\n', 'B1: worker apt merges core, bundle, own');
  assert.equal(got(b1, '.ottr/workers/beta/apt.txt'), 'pkg-one\n', 'B1: beta merges core only');
  assert.equal(got(b1, '.ottr/workers/_all/apt.txt'), 'fleet-pkg\n', 'B1: _all stays verbatim');
  assert.equal(got(b1, '.ottr/workers/_all/env.txt'), 'FLEET_VAR\n', 'B1: the CRLF _all env installs LF');
  assert.deepEqual(JSON.parse(got(b1, '.ottr/workers/alpha/tools.json')), [
    { name: 'bundle-tool', url: 'https://example/bundle-linux.tar.gz', sha256: 'c'.repeat(64), unpack: 'zip', bin: 'bundle' },
    { name: 'own-tool', url: 'https://example/own-linux.tar.gz', sha256: 'e'.repeat(64), unpack: 'zip', bin: 'own' },
  ], 'B1: merged tools resolve per-OS values and keep merge order');
  assert.ok(!has(b1, '.ottr/workers/beta/tools.json'), 'B1: beta plans no tools file');
  assert.equal(got(b1, '.ottr/workers/alpha/requirements.txt'), `${PIN1}\n`, 'B1: the own requirements stay verbatim');
  assert.equal(
    got(b1, '.ottr/plugins/alpha.txt').split('\n').filter(Boolean).sort().join('\n'),
    ['@scope/inst-only', '@scope/lock-only', '@scope/web-b'].join('\n'),
    'B1: the plugin list merges all three capture sources',
  );
  assert.equal(
    got(b1, '.ottr/plugins/beta.txt').split('\n').filter(Boolean).sort().join('\n'),
    ['@scope/inst-only', '@scope/lock-only'].join('\n'),
    'B1: beta gets the core plugins',
  );
  assert.match(r.stdout, /(\d+) installed, 0 unchanged, 0 deleted in /, 'B1 summary');
  assert.ok(!r.stdout.includes('Stryker'), 'B1: no stray note lines');
  // B1b: the second run is all-unchanged (worker same-content compare and the record).
  r = run(b1, []);
  assert.equal(r.status, 0, `B1 second run: ${r.stderr}`);
  assert.match(r.stdout, /0 installed, (\d+) unchanged, 0 deleted in /, 'B1b: every entry reports unchanged');
  // B1c: a snapshot-side plugin list change replaces a record-matching copy without
  // --force; the record decides, never a machine conflict.
  put(b1.data, 'bundles/core/plugins.txt', '@scope/inst-only\n@scope/lock-only\npony-a\n');
  r = run(b1, []);
  assert.equal(r.status, 0, `B1c record-update run: ${r.stderr}`);
  assert.ok(!r.stdout.includes('Refusing to overwrite'), 'B1c: a record-matching copy never conflicts');
  assert.ok(got(b1, '.ottr/plugins/beta.txt').includes('pony-a'), 'B1c: the changed core plugin list lands');

  // B2/B3/B4: a bundle-source list that breaks its validator refuses before any write.
  const bundleRefusal = (rel, bytes, pattern, label) => {
    const fix = bundlesMain();
    put(fix.data, rel, bytes);
    const run_ = run(fix, []);
    assert.equal(run_.status, 1, `${label}: expected refusal`);
    assert.match(run_.stderr, pattern, `${label}: message`);
    assert.ok(!has(fix, '.omp'), `${label}: nothing written`);
    return fix;
  };
  bundleRefusal('bundles/gamedev-2d/env.txt', 'lower bad\n', /bundles\/gamedev-2d\/env\.txt: env\.txt line 1: a line is one name/, 'B2');
  bundleRefusal('bundles/gamedev-2d/requirements.txt', 'pkg==1.0\n', /bundles\/gamedev-2d\/requirements\.txt: requirements\.txt line 1: not a pinned, hashed line/, 'B3');
  bundleRefusal('bundles/gamedev-2d/tools.json', JSON.stringify([{ name: 'bad-tool', url: 'https://e/x.zip', unpack: 'none' }]), /bundles\/gamedev-2d\/tools\.json.*missing key "sha256"/, 'B4');

  // B5: a project's own list refuses with its workers/ path; a five-key break that only
  // the merged bytes can see still refuses under the merged path.
  bundleRefusal('workers/alpha/env.txt', 'bad line here\n', /workers\/alpha\/env\.txt: env\.txt line 1: a line is one name/, 'B5a');
  bundleRefusal('workers/alpha/requirements.txt', 'nope==1\n', /workers\/alpha\/requirements\.txt: requirements\.txt line 1: not a pinned, hashed line/, 'B5b');
  bundleRefusal('workers/alpha/tools.json', JSON.stringify([{ name: 'own-tool', url: 'https://e/o.zip', unpack: 'none' }]), /workers\/alpha\/tools\.json.*missing key "sha256"/, 'B5c');

  // B6: a traversal-spelled project name refuses before any plan exists.
  const unsafeName = (name, label) => {
    const fix = bundlesMain();
    put(fix.data, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { [name]: [] } }));
    const run_ = run(fix, []);
    assert.equal(run_.status, 1, `${label}: expected refusal`);
    assert.match(run_.stderr, new RegExp(`projects\\\\?\\.json: rejected unsafe project name "${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), `${label}: message`);
  };
  unsafeName('../evil', 'B6a');
  unsafeName('..', 'B6c');

  // B6b: a malformed projects.json refuses before any plan exists.
  const badManifest = bundlesMain();
  put(badManifest.data, 'projects/projects.json', '{"projects": [');
  r = run(badManifest, []);
  assert.equal(r.status, 1, 'B6b: malformed projects.json refuses');
  assert.match(r.stderr, /^projects\.json: /m, 'B6b: the parse error names the file');

  // B7: a workers-only dir is a project with no manifest entry; the plugin list file
  // exists even when the merged list is empty.
  const pickup = mkFixture();
  putPlainBase(pickup.data);
  mkdirSync(join(pickup.data, 'bundles/core'), { recursive: true });
  put(pickup.data, 'workers/alpha/apt.txt', 'p\n');
  r = run(pickup, []);
  assert.equal(r.status, 0, `B7 workers-only pickup: ${r.stderr}`);
  assert.equal(got(pickup, '.ottr/workers/alpha/apt.txt'), 'p\n', 'B7: the auto project installs its list');
  assert.equal(got(pickup, '.ottr/plugins/alpha.txt'), '', 'B7: the empty plugin list still installs as a present, empty file');

  // B8: tools whose entries all drop for this platform validate nothing and ship no file.
  const sunosFix = bundlesMain({ tools: 'sunos' });
  r = run(sunosFix, []);
  assert.equal(r.status, 0, `B8 all-dropped tools: ${r.stderr}`);
  assert.ok(!has(sunosFix, '.ottr/workers/alpha/tools.json'), 'B8: alpha ships no tools file');
  assert.ok(!has(sunosFix, '.ottr/workers/_all/tools.json'), 'B8: _all ships no tools file');
  assert.equal(got(sunosFix, '.ottr/workers/alpha/apt.txt'), 'pkg-one\npkg-two\npkg-three\n', 'B8: the other lists still install');

  // B9: the _all fleet lists validate like every other source, naming the _all path.
  bundleRefusal('workers/_all/tools.json', JSON.stringify([{ name: 'fleet-tool', url: 'https://e/f.zip', unpack: 'none' }]), /workers\/_all\/tools\.json.*missing key "sha256"/, 'B9a');
  bundleRefusal('workers/_all/env.txt', 'lower bad\n', /workers\/_all\/env\.txt: env\.txt line 1: a line is one name/, 'B9b');
  bundleRefusal('workers/_all/requirements.txt', 'pkg==1.0\n', /workers\/_all\/requirements\.txt: requirements\.txt line 1: not a pinned, hashed line/, 'B9c');

  // ---- L: layer-mode flows ---------------------------------------------------

  const lfix = mkFixture();
  putBundlesBase(lfix.data);
  spawnSync('git', ['init', '-q'], { cwd: lfix.data });
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: lfix.data });
  const head12 = gitHead12(lfix.data);
  // A first layer over an in-place home: the machine config rides along.
  put(lfix.home, '.omp/agent/config.yml', CFG_WITH_BLOCK);
  const live = () => realpathSync(join(lfix.home, '.alate', 'current'));
  r = run(lfix, ['--layer']);
  assert.equal(r.status, 0, `L1 first layer: ${r.stderr}`);
  assert.equal(live().split('/').pop(), `${head12}-1`, 'L1: the layer id comes from git HEAD');
  assert.equal(readFileSync(join(live(), '.omp/agent/config.yml'), 'utf8'), CFG_WITH_BLOCK, 'L1: the deployment block rides into the layer, newline-separated');
  assert.match(r.stdout, /0 updated, (\d+) added, 1 unchanged, 0 deleted in /, 'L1: the machine-matched config labels unchanged');
  assert.ok(!r.stdout.includes('Stryker'), 'L1: no stray note lines');
  // L2: a second layer over an unchanged live layer labels everything unchanged.
  r = run(lfix, ['--layer']);
  assert.equal(r.status, 0, `L2 second layer: ${r.stderr}`);
  assert.equal(live().split('/').pop(), `${head12}-2`, 'L2: the layer counter advances');
  assert.match(r.stdout, /0 updated, 0 added, (\d+) unchanged, 0 deleted in /, 'L2: every label is unchanged');
  // L3: machine changes past the record are kept into the new layer (a plugin-list
  // record, a vendored shipped file, and a snapshot skill file — one per plan path).
  const vendoredRetro = () => readFileSync(join(lfix.tool.dir, 'shipped/ottr/.agents/skills/retro/SKILL.md'), 'utf8');
  const retroEdited = () => vendoredRetro().replace('# Retro', '# Retro machine tuned');
  const coreEdited = () => skillMd('core-skill').replace('Test skill.', 'Machine tuned.');
  writeFileSync(join(live(), '.ottr/plugins/alpha.txt'), 'TURN3\n');
  writeFileSync(join(live(), '.agents/skills/retro/SKILL.md'), retroEdited());
  writeFileSync(join(live(), '.omp/agent/skills/core-skill/SKILL.md'), coreEdited());
  writeFileSync(join(live(), '.ottr/workers/alpha/apt.txt'), 'MACHINE\n');
  r = run(lfix, ['--layer']);
  assert.equal(r.status, 0, `L3 machine-change layer: ${r.stderr}`);
  assert.match(r.stdout, /machine change kept: .*\.ottr\/plugins\/alpha\.txt/, 'L3: the kept plugin list is noted');
  assert.match(r.stdout, /machine change kept: .*agents\/skills\/retro\/SKILL\.md/, 'L3: the kept shipped file is noted');
  assert.match(r.stdout, /machine change kept: .*omp\/agent\/skills\/core-skill\/SKILL\.md/, 'L3: the kept snapshot skill file is noted');
  assert.equal(readFileSync(join(live(), '.ottr/plugins/alpha.txt'), 'utf8'), 'TURN3\n', 'L3: the machine bytes win');
  assert.equal(readFileSync(join(live(), '.agents/skills/retro/SKILL.md'), 'utf8'), retroEdited(), 'L3: the machine shipped bytes win');
  assert.equal(readFileSync(join(live(), '.omp/agent/skills/core-skill/SKILL.md'), 'utf8'), coreEdited(), 'L3: the machine snapshot bytes win');
  assert.match(r.stdout, /1 updated, /, 'L3: worker lists label updated (they always take the snapshot bytes)');
  // L4: --force takes the snapshot for every machine change.
  r = run(lfix, ['--layer', '--force']);
  assert.equal(r.status, 0, `L4 force layer: ${r.stderr}`);
  const overrideCount = (r.stdout.match(/machine change overridden by --force/g) ?? []).length;
  assert.equal(overrideCount, 3, 'L4: every machine change is overridden');
  assert.match(r.stdout, /machine change overridden by --force: .*agents\/skills\/retro\/SKILL\.md/, 'L4: the shipped override is noted');
  assert.equal(readFileSync(join(live(), '.ottr/plugins/alpha.txt'), 'utf8'), '@scope/inst-only\n@scope/lock-only\n@scope/web-b\n', 'L4: the snapshot plugin list lands');
  assert.equal(readFileSync(join(live(), '.agents/skills/retro/SKILL.md'), 'utf8'), vendoredRetro(), 'L4: the vendored bytes land');
  assert.equal(readFileSync(join(live(), '.omp/agent/skills/core-skill/SKILL.md'), 'utf8'), skillMd('core-skill'), 'L4: the snapshot skill bytes land');
  assert.equal(readFileSync(join(live(), '.ottr/workers/alpha/apt.txt'), 'utf8'), 'pkg-one\npkg-two\npkg-three\n', 'L4: worker lists always take the snapshot bytes');
  assert.match(r.stdout, /3 updated, /, 'L4: the overridden files label updated');

  // ---- S: shipped-skill gates ------------------------------------------------

  // S1: a vendored SKILL.md that fails the structure gate rejects that skill alone.
  const s1 = mkFixture();
  putPlainBase(s1.data);
  put(s1.tool.dir, 'shipped/ottr/.agents/skills/retro/SKILL.md', '---\nname: retro\n---\nNo description.\n');
  const s1Results = resultsPath();
  r = run(s1, [], s1Results);
  assert.equal(r.status, 1, `S1 per-item exit code: ${r.stderr}`);
  const s1Item = itemOf(readResults(s1Results), 'user/agents/skills/retro');
  assert.ok(s1Item?.status === 'rejected', 'S1: the vendored skill is rejected under its item key');
  assert.match(s1Item.report ?? '', /user\/agents\/skills\/retro\/SKILL\.md/, 'S1: the report names the vendored entrypoint');
  assert.ok(!has(s1, '.agents/skills/retro'), 'S1: the rejected shipped skill installs nothing');
  assert.ok(has(s1, '.agents/skills/llm-to-code/SKILL.md'), 'S1: the other shipped skills still install');

  // S2: one hidden character in any vendored file rejects the whole skill.
  const s2 = mkFixture();
  putPlainBase(s2.data);
  put(s2.tool.dir, 'shipped/ottr/.agents/skills/retro/NOTES.md', '# notes\u200B\n');
  const s2Results = resultsPath();
  r = run(s2, [], s2Results);
  assert.equal(r.status, 1, `S2 per-item exit code: ${r.stderr}`);
  const s2Item = itemOf(readResults(s2Results), 'user/agents/skills/retro');
  assert.ok(s2Item?.status === 'rejected', 'S2: the whole vendored skill is rejected');
  assert.match(s2Item.report ?? '', /hidden character U\+200B/, 'S2: the report names the hidden character');
  assert.ok(!has(s2, '.agents/skills/retro'), 'S2: the rejected skill installs nothing');

  // S3: an empty vendored tree stays a note, never a deletion of shipped skills.
  const s3 = mkFixture();
  putPlainBase(s3.data);
  for (const name of readdirSync(join(s3.tool.dir, 'shipped/ottr/.agents/skills'))) {
    rmSync(join(s3.tool.dir, 'shipped/ottr/.agents/skills', name), { recursive: true, force: true });
  }
  r = run(s3, []);
  assert.equal(r.status, 0, `S3 empty shipped tree: ${r.stderr}`);
  assert.match(r.stdout, /holds no skill folders; nothing shipped installs/, 'S3: the empty tree is a note');
  assert.ok(!has(s3, '.agents/skills'), 'S3: nothing shipped installs');
  assert.ok(has(s3, '.omp/agent/config.yml'), 'S3: the rest of the snapshot still installs');

  console.log('install-user-flows.test.mjs ok');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
