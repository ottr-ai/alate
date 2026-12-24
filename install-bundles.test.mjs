// Self-check for the per-project bundle install (specs/bundles.md): node install-bundles.test.mjs
// Hermetic: the data repo, the tool script, and the target home live in a temp dir; every run
// uses --skip-plugins, so bun and the network stay out. Skills fixtures are minimal SKILL.md
// folders; the scan gate runs against the same stub skillspector install-user.test.mjs uses.
// The stub is a POSIX shell script: on Windows the scan gate cannot run it, so this file
// skips itself there (install-user.test.mjs keeps the Windows coverage).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = mkdtempSync(join(tmpdir(), 'alate-install-bundles-'));
const scriptDir = join(tmp, 'tool');
const data = join(tmp, 'data');
const home = join(tmp, 'home');
const childHome = join(tmp, 'child-home');
mkdirSync(childHome);
mkdirSync(join(scriptDir, 'lib'), { recursive: true });
mkdirSync(join(scriptDir, 'web'), { recursive: true });
for (const rel of ['install-user.mjs', 'sync.mjs', 'lib/data.mjs', 'lib/bundles.mjs', 'lib/shipped.mjs', 'web/diff.mjs']) {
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

// The scan-gate stub: answers the pinned build's report shape, logs every scan call.
const scanned = process.platform !== 'win32';
const stubDir = join(tmp, 'stub');
const callsLog = join(stubDir, 'calls.log');
const scanReport = JSON.stringify({ issues: [], suppressed: [], suppressed_count: 0 });
mkdirSync(stubDir, { recursive: true });
writeFileSync(join(stubDir, 'skillspector'), [
  '#!/bin/sh',
  `[ "$1" = scan ] && printf '%s\\n' "$*" >> '${callsLog}'`,
  `if [ "$1" = "--version" ]; then echo 'SkillSpector v2.13.6'; exit 0; fi`,
  `printf '%s\\n' '${scanReport}'`,
  'exit 0',
  '',
].join('\n'));
chmodSync(join(stubDir, 'skillspector'), 0o755);

const sandbox = () => ({
  ...process.env,
  HOME: childHome,
  USERPROFILE: childHome,
  ALATE_DATA: join(tmp, 'no-aldata'),
  PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}`,
  SKILLSPECTOR_VENV: join(tmp, 'no-venv'),
  SKILLSPECTOR_BIN: '',
});

/** @param {string} dir @param {string} rel @param {string} text */
const put = (dir, rel, text) => {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const skillMd = name => `---\nname: ${name}\ndescription: Test skill.\n---\nBody\n`;
const dupMdA = '---\nname: dup\ndescription: Test skill.\n---\nBody A\n';
const dupMdB = '---\nname: dup\ndescription: Test skill.\n---\nBody B\n';
const SKILLS = ['core-skill', 'gamedev-skill', 'shelf-skill'];

/**
 * Builds a fresh fixture pair and returns the run helper. opts.flip holds
 * scenario mutations keyed by a short name.
 * @param {{ bundles?: boolean, unknownSkill?: boolean, unknownBundle?: boolean, unknownPlugin?: boolean, dropBundleSkill?: string, badOs?: boolean, missingOs?: boolean, piRoot?: boolean, dupSkill?: 'bundle' | 'project' | 'core' | 'core-bundle', escapeApt?: boolean, escapeSkills?: boolean, escapeUnref?: boolean, insideLink?: boolean, linkedBadEnv?: boolean, linkedBadReqs?: boolean, linkedBadTools?: boolean }} [opts]
 */
const fixture = (opts = {}) => {
  const n = readdirSync(tmp).length;
  const dataDir = join(tmp, `data-${n}`);
  const homeDir = join(tmp, `home-${n}`);
  mkdirSync(homeDir);
  put(dataDir, 'user/omp/agent/config.yml', 'modelRoles:\n  default: zai/glm\n');
  for (const name of SKILLS) put(dataDir, `user/omp/agent/skills/${name}/SKILL.md`, skillMd(name));
  // A fourth skill root (a CAPTURE_ROOTS segment): core names it like any other skill.
  if (opts.piRoot) put(dataDir, `user/pi/agent/skills/pi-skill/SKILL.md`, skillMd('pi-skill'));
  // A basename that two snapshot skill roots share (ALAT-323): bundles mode keys each
  // per-project folder by that basename, so a carrying list would merge both copies
  // into one folder. `dupSkill` picks the list that carries the name.
  if (opts.dupSkill) {
    put(dataDir, 'user/omp/agent/skills/dup/SKILL.md', dupMdA);
    put(dataDir, 'user/agents/skills/dup/SKILL.md', dupMdB);
  }
  put(dataDir, 'user/omp/plugins/package.json', JSON.stringify({ dependencies: { 'pony-a': '1.0.0', '@scope/web-b': '2.0.0' } }, null, 2) + '\n');
  if (opts.bundles !== false) {
    const gamedevSkills = opts.unknownSkill ? 'gamedev-skill\nno-such-skill\n' : opts.dropBundleSkill === 'gamedev-2d' ? '' : 'gamedev-skill\n';
    const gamedevPlugins = opts.unknownPlugin ? '@scope/no-such-plugin\n' : '@scope/web-b\n';
    put(dataDir, 'bundles/core/skills.txt', opts.dupSkill === 'core' || opts.dupSkill === 'core-bundle'
      ? 'core-skill\ndup\n'
      : opts.piRoot ? 'core-skill\npi-skill\n' : 'core-skill\n');
    // Core names no plugin: beta (no bundles) must then get an empty, present
    // plugin list, never the home-wide fallback.
    put(dataDir, 'bundles/core/apt.txt', '# shared first\npkg-one\n');
    put(dataDir, 'bundles/gamedev-2d/skills.txt', gamedevSkills);
    put(dataDir, 'bundles/gamedev-2d/plugins.txt', gamedevPlugins);
    put(dataDir, 'bundles/gamedev-2d/apt.txt', 'pkg-two\npkg-one\n');
    // The bundle-list variant carries the shared name from a non-core bundle.
    if (opts.dupSkill === 'bundle' || opts.dupSkill === 'core-bundle') put(dataDir, 'bundles/web/skills.txt', 'dup\n');
    // Per-OS data in a bundle source (specs/canonical-form.md): os filters and per-OS
    // values resolve at install, so the raw bytes never refuse the run.
    if (opts.badOs) {
      put(dataDir, 'bundles/gamedev-2d/tools.json', JSON.stringify([
        { name: 'broken-tool', os: ['sunos'], url: 'https://example/b.tar.gz', sha256: 'c'.repeat(64), unpack: 'none' },
      ]));
    } else if (opts.missingOs) {
      // A per-OS value whose keys are all platform names but that lacks this host's
      // key: the marker resolves structurally, and the missing target key refuses.
      put(dataDir, 'bundles/gamedev-2d/tools.json', JSON.stringify([
        { name: 'broken-tool', url: { win32: 'https://example/b.zip' }, sha256: 'c'.repeat(64), unpack: 'none' },
      ]));
    } else {
      put(dataDir, 'bundles/gamedev-2d/tools.json', JSON.stringify([
        {
          name: 'bundle-tool',
          url: { linux: 'https://example/bundle-linux.tar.gz', win32: 'https://example/bundle-win.zip' },
          sha256: 'c'.repeat(64),
          unpack: 'zip',
          bin: { linux: 'bundle', win32: 'bundle.exe' },
        },
        { name: 'bundle-win-only', os: ['win32'], url: 'https://example/bw.exe', sha256: 'd'.repeat(64), unpack: 'none' },
      ]));
    }
    // A bundles/<name> directory symlink is a bundle-folder candidate: the escape
    // variants link to a folder beside the data repo holding one outside list
    // file, insideLink links to a real folder inside the data repo (below
    // bundles/ but inside the repo, the legitimate case).
    if (opts.escapeApt || opts.escapeSkills || opts.escapeUnref) {
      const outside = join(tmp, `outside-${n}`);
      mkdirSync(join(outside, 'evil'), { recursive: true });
      if (opts.escapeSkills) put(outside, 'evil/skills.txt', 'gamedev-skill\n');
      else put(outside, 'evil/apt.txt', 'SECRET_TOKEN=hunter2-folder-level\n');
      symlinkSync(join(outside, 'evil'), join(dataDir, 'bundles', 'evil'), 'dir');
    }
    if (opts.insideLink) {
      put(dataDir, 'elsewhere/real-bundle/apt.txt', 'linked-pkg\n');
      symlinkSync(join(dataDir, 'elsewhere', 'real-bundle'), join(dataDir, 'bundles', 'link'), 'dir');
    }
    if (opts.linkedBadEnv || opts.linkedBadReqs || opts.linkedBadTools) {
      // A referenced linked folder with one malformed raw source: each break
      // vanishes from the merged output (a later own env line, the merge dedup,
      // the tools name dedup), so only per-source validation can refuse it.
      if (opts.linkedBadEnv) {
        put(dataDir, 'elsewhere/real-bundle/env.txt', 'TOKEN invalid\n');
        put(dataDir, 'workers/alpha/env.txt', 'TOKEN\n');
      }
      if (opts.linkedBadReqs) put(dataDir, 'elsewhere/real-bundle/requirements.txt', `rich==1.0.0 --hash=sha256:${'a'.repeat(64)}\nrich==2.0.0\n`);
      if (opts.linkedBadTools) put(dataDir, 'elsewhere/real-bundle/tools.json', JSON.stringify([{ name: 'bundle-tool' }]));
      symlinkSync(join(dataDir, 'elsewhere', 'real-bundle'), join(dataDir, 'bundles', 'link'), 'dir');
    }
  }
  put(dataDir, 'workers/alpha/skills.txt', opts.dupSkill === 'project' ? 'gamedev-skill\ndup\n' : 'gamedev-skill\n');
  put(dataDir, 'workers/alpha/apt.txt', 'pkg-three\n');
  put(dataDir, 'workers/alpha/tools.json', JSON.stringify([
    {
      name: 'own-tool',
      url: { linux: 'https://example/own-linux.tar.gz', win32: 'https://example/own-win.zip' },
      sha256: 'e'.repeat(64),
      unpack: 'zip',
      bin: { linux: 'own', win32: 'own.exe' },
    },
  ]));
  put(dataDir, 'workers/_all/apt.txt', 'fleet-pkg\n');
  // The _all fleet lists hold the canonical form too (specs/canonical-form.md): the CRLF
  // fixture bytes and the per-OS tools.json must land rendered and resolved.
  put(dataDir, 'workers/_all/env.txt', 'FLEET_VAR\r\n');
  put(dataDir, 'workers/_all/tools.json', JSON.stringify([
    {
      name: 'fleet-tool',
      url: { linux: 'https://example/fleet-linux.tar.gz', win32: 'https://example/fleet-win.zip' },
      sha256: 'a'.repeat(64),
      unpack: 'zip',
      bin: { linux: 'fleet', win32: 'fleet.exe' },
    },
    { name: 'win-only', os: ['win32'], url: 'https://example/fleet.exe', sha256: 'b'.repeat(64), unpack: 'none' },
  ]));
  // The escapeApt and escapeSkills bundles are referenced (their bytes would ride
  // the merge paths); escapeUnref stays unreferenced, the folder is planted only.
  const alphaBundles = ['gamedev-2d'];
  if (opts.escapeApt || opts.escapeSkills) alphaBundles.push('evil');
  if (opts.insideLink || opts.linkedBadEnv || opts.linkedBadReqs || opts.linkedBadTools) alphaBundles.push('link');
  if (opts.dupSkill === 'bundle' || opts.dupSkill === 'core-bundle') alphaBundles.push('web');
  put(dataDir, 'projects/projects.json', opts.unknownBundle
    ? JSON.stringify({ contextFiles: [], projects: { alpha: { bundles: ['ghost-bundle'] }, beta: [] } })
    : JSON.stringify({ contextFiles: [], projects: { alpha: { bundles: alphaBundles }, beta: [] } }));
  const run = extra => spawnSync(process.execPath, [join(scriptDir, 'install-user.mjs'), '--home', homeDir, '--data', dataDir, '--skip-plugins', ...extra], {
    encoding: 'utf8',
    env: sandbox(),
  });
  return { dataDir, homeDir, run };
};
const got = (dir, rel) => readFileSync(join(dir, rel), 'utf8');

try {
  if (!scanned) {
    console.log('install-bundles.test.mjs: skipped (needs a POSIX stub scanner)');
  } else {
    // Bundles mode: the fixture above. Everything below fails before the change.
    let { dataDir, homeDir, run } = fixture({ piRoot: true });
    let r = run([]);
    assert.equal(r.status, 0, `bundles-mode install: ${r.stderr}`);
    // Project alpha (bundles gamedev-2d) gets the bundle skill; beta does not.
    assert.equal(got(homeDir, '.ottr/project-skills/alpha/gamedev-skill/SKILL.md'), skillMd('gamedev-skill'));
    assert.ok(!existsSync(join(homeDir, '.ottr/project-skills/beta')), 'beta plans no non-core skills');
    // The bundle skill leaves the home roots; core stays global; the shelf skill loads nowhere.
    assert.ok(!existsSync(join(homeDir, '.omp/agent/skills/gamedev-skill')), 'a bundle skill never installs into the shared home roots');
    assert.ok(existsSync(join(homeDir, '.omp/agent/skills/core-skill')), 'a core skill installs into the shared home roots');
    assert.equal(got(homeDir, '.pi/agent/skills/pi-skill/SKILL.md'), skillMd('pi-skill'), 'a fourth-root core skill installs at its own root');
    assert.ok(!existsSync(join(homeDir, '.omp/agent/skills/pi-skill')), 'a fourth-root core skill keeps its own root, it never lands in the omp roots');
    assert.ok(!existsSync(join(homeDir, '.omp/agent/skills/shelf-skill')), 'a shelf skill installs into no home root');
    assert.ok(!existsSync(join(homeDir, '.ottr/project-skills/alpha/shelf-skill')), 'a shelf skill installs into no project folder');
    // Worker lists merge core, bundle, own; _all installs its own lists rendered to the
    // canonical form (unmerged).
    assert.equal(got(homeDir, '.ottr/workers/alpha/apt.txt'), 'pkg-one\npkg-two\npkg-three\n');
    assert.equal(got(homeDir, '.ottr/workers/beta/apt.txt'), 'pkg-one\n');
    assert.equal(got(homeDir, '.ottr/workers/_all/apt.txt'), 'fleet-pkg\n');
    assert.equal(got(homeDir, '.ottr/workers/_all/env.txt'), 'FLEET_VAR\n', 'a CRLF checkout of _all/env.txt installs LF');
    const fleetTools = JSON.parse(got(homeDir, '.ottr/workers/_all/tools.json'));
    const onWin = process.platform === 'win32';
    assert.deepEqual(fleetTools, [
      {
        name: 'fleet-tool',
        url: onWin ? 'https://example/fleet-win.zip' : 'https://example/fleet-linux.tar.gz',
        sha256: 'a'.repeat(64),
        unpack: 'zip',
        bin: onWin ? 'fleet.exe' : 'fleet',
      },
    ], 'the _all tools.json resolves per-OS values and drops os-filtered entries');
    // Per-OS data in bundles-mode sources (specs/canonical-form.md): a bundle folder's
    // tools.json and a project's own tools.json resolve at merge, in merge order
    // (core, bundle, own), so the raw os shapes never refuse the run.
    assert.deepEqual(JSON.parse(got(homeDir, '.ottr/workers/alpha/tools.json')), [
      {
        name: 'bundle-tool',
        url: onWin ? 'https://example/bundle-win.zip' : 'https://example/bundle-linux.tar.gz',
        sha256: 'c'.repeat(64),
        unpack: 'zip',
        bin: onWin ? 'bundle.exe' : 'bundle',
      },
      {
        name: 'own-tool',
        url: onWin ? 'https://example/own-win.zip' : 'https://example/own-linux.tar.gz',
        sha256: 'e'.repeat(64),
        unpack: 'zip',
        bin: onWin ? 'own.exe' : 'own',
      },
    ], 'the merged alpha tools.json resolves every source and drops os-filtered entries');
    assert.ok(!existsSync(join(homeDir, '.ottr/workers/beta/tools.json')), 'a project with no tools sources plans no tools file');
    // Per-project plugin lists merge core, bundle, own. Core names no plugin,
    // so beta's set is empty — and its file must still exist (empty), because
    // the consumer scopes plugins only when the file exists: a missing file
    // would fall back to every plugin of the home, the gamedev plugin
    // included.
    assert.equal(got(homeDir, '.ottr/plugins/alpha.txt'), '@scope/web-b\n');
    assert.equal(got(homeDir, '.ottr/plugins/beta.txt'), '', 'beta plans no plugin, so its list file exists and is empty');
    // Shelf skills are still scanned like today (the stub logged their scan call).
    const calls = readFileSync(callsLog, 'utf8');
    assert.match(calls, /scan .*shelf-skill/, 'the shelf skill is scanned like today');
    assert.match(calls, /scan .*gamedev-skill/, 'the bundle skill is scanned');

    // A second run is unchanged; dropping the skill from every naming source
    // (the bundle and the project's own list) then deletes its per-project copy.
    r = run([]);
    assert.equal(r.status, 0, r.stderr);
    rmSync(join(dataDir, 'bundles/gamedev-2d/skills.txt'));
    rmSync(join(dataDir, 'workers/alpha/skills.txt'));
    r = run([]);
    assert.equal(r.status, 0, `run after the bundle drops the skill: ${r.stderr}`);
    assert.ok(!existsSync(join(homeDir, '.ottr/project-skills/alpha/gamedev-skill')), 'a skill that left its bundle is deleted from the project folder');
    assert.ok(existsSync(join(homeDir, '.ottr/workers/alpha/apt.txt')), 'the merged worker list survives while its sources stand');
    assert.equal(got(homeDir, '.ottr/plugins/alpha.txt'), '@scope/web-b\n', 'the plugin list is unchanged by the skill drop');

    // Lost-skill count over bundle paths (specs/baseline-version-lockstep.md): a bundle
    // skill that installed into a project folder, then fails its content gate, loses its
    // only record rels under .ottr/project-skills/<project>/<skill>/. The loss counts under
    // the snapshot skill's item key, in place and in layer mode (at the switch).
    for (const mode of [[], ['--layer']]) {
      const lost = fixture();
      const results = join(tmp, `lost-${mode.length ? 'layer' : 'inplace'}.json`);
      const runLost = () => spawnSync(process.execPath, [join(scriptDir, 'install-user.mjs'), '--home', lost.homeDir, '--data', lost.dataDir, '--skip-plugins', ...mode], {
        encoding: 'utf8', env: { ...sandbox(), ALATE_PROVISION_RESULTS: results },
      });
      const live = mode.length ? () => realpathSync(join(lost.homeDir, '.alate', 'current')) : () => lost.homeDir;
      r = runLost();
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(readFileSync(results, 'utf8')).lostSkills, 0, 'a clean bundle run loses nothing');
      assert.ok(existsSync(join(live(), '.ottr/project-skills/alpha/gamedev-skill/SKILL.md')), 'the bundle skill installed');
      put(lost.dataDir, 'user/omp/agent/skills/gamedev-skill/SKILL.md', `${skillMd('gamedev-skill')}x\u200b\n`);
      r = runLost();
      assert.equal(r.status, 1, `the rejected bundle skill fails the run: ${r.stdout}`);
      const res = JSON.parse(readFileSync(results, 'utf8'));
      assert.ok(res.items.some(i => i.item === 'user/omp/agent/skills/gamedev-skill' && i.status === 'rejected'), JSON.stringify(res.items));
      assert.ok(!existsSync(join(live(), '.ottr/project-skills/alpha/gamedev-skill')), 'the rejected bundle skill left the project folder');
      assert.equal(res.lostSkills, 1, `the lost bundle skill counts (${mode.join(' ') || 'in place'}): ${r.stdout}`);
    }

    // Unknown skill name in a bundle: refusal before any write.
    ({ homeDir, run } = fixture({ unknownSkill: true }));
    r = run([]);
    assert.equal(r.status, 1, 'an unknown bundle skill name refuses the run');
    assert.match(r.stderr, /bundles\/gamedev-2d\/skills\.txt.*no-such-skill/, r.stderr);
    assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');

    // Unknown plugin name: refusal before any write.
    ({ homeDir, run } = fixture({ unknownPlugin: true }));
    r = run([]);
    assert.equal(r.status, 1, 'an unknown bundle plugin name refuses the run');
    assert.match(r.stderr, /bundles\/gamedev-2d\/plugins\.txt.*@scope\/no-such-plugin/, r.stderr);
    assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');

    // Unknown bundle name in projects.json: refusal naming project and bundle.
    ({ homeDir, run } = fixture({ unknownBundle: true }));
    r = run([]);
    assert.equal(r.status, 1, 'an unknown bundle reference refuses the run');
    assert.match(r.stderr, /project "alpha".*ghost-bundle/, r.stderr);
    assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');

    // A per-OS rule break in a bundle's tools.json: refusal naming the source and the
    // entry, before any write (the resolved-form pre-check, not a raw five-key refusal).
    ({ homeDir, run } = fixture({ badOs: true }));
    r = run([]);
    assert.equal(r.status, 1, 'an unknown platform in a bundle tools.json refuses the run');
    assert.match(r.stderr, /bundles\/gamedev-2d\/tools\.json.*broken-tool.*sunos/, r.stderr);
    assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');

    // A per-OS value without this platform's key refuses the same way.
    ({ homeDir, run } = fixture({ missingOs: true }));
    r = run([]);
    assert.equal(r.status, 1, 'a per-OS value without the target key refuses the run');
    assert.match(r.stderr, /bundles\/gamedev-2d\/tools\.json.*broken-tool/, r.stderr);
    assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');

    // A skill name that installs into a per-project folder and that two snapshot skill
    // directories share (ALAT-323): bundles mode keys each per-project folder by the
    // basename, so one carried name would merge both copies into one folder. The plan
    // refuses and names the carrying list and every matching directory.
    for (const [where, source, label] of [
      ['bundle', 'bundles/web/skills.txt', 'a bundle list'],
      ['project', 'workers/alpha/skills.txt', 'a project list'],
    ]) {
      ({ homeDir, run } = fixture({ dupSkill: where }));
      r = run([]);
      assert.equal(r.status, 1, `${label} carrying a shared name refuses the run: ${r.stdout}`);
      const needle = new RegExp(`${source.replaceAll('/', '\\/')}: skill "dup" matches more than one snapshot skill directory`);
      assert.match(r.stderr, needle, `the refusal names the carrying list (${r.stderr})`);
      assert.match(r.stderr, /user\/omp\/agent\/skills\/dup/, `the refusal names the first directory (${r.stderr})`);
      assert.match(r.stderr, /user\/agents\/skills\/dup/, `the refusal names the second directory (${r.stderr})`);
      assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');
      assert.ok(!existsSync(join(homeDir, '.ottr/project-skills/alpha/dup')), 'the refusal writes no merged project folder');
    }

    // A name that core names never installs into a per-project folder (ALAT-323
    // send-back): core keeps today's home rels, so each snapshot dir installs at its
    // own path and both copies stay; the refusal must not fire.
    ({ homeDir, run } = fixture({ dupSkill: 'core' }));
    r = run([]);
    assert.equal(r.status, 0, `a core-named shared name still installs: ${r.stderr}`);
    assert.equal(got(homeDir, '.omp/agent/skills/dup/SKILL.md'), dupMdA, 'the omp copy holds body A');
    assert.equal(got(homeDir, '.agents/skills/dup/SKILL.md'), dupMdB, 'the agents copy holds body B');
    assert.ok(!existsSync(join(homeDir, '.ottr/project-skills/alpha/dup')), 'core plans no per-project dup folder');

    // Core wins over a bundle list that names the same skill (the merge filters core
    // names out of the per-project list), so the shared name still installs both copies.
    ({ homeDir, run } = fixture({ dupSkill: 'core-bundle' }));
    r = run([]);
    assert.equal(r.status, 0, `a shared name that core also names still installs: ${r.stderr}`);
    assert.equal(got(homeDir, '.omp/agent/skills/dup/SKILL.md'), dupMdA, 'the omp copy holds body A');
    assert.equal(got(homeDir, '.agents/skills/dup/SKILL.md'), dupMdB, 'the agents copy holds body B');
    assert.ok(!existsSync(join(homeDir, '.ottr/project-skills/alpha/dup')), 'the filtered bundle name plans no per-project dup folder');

    // An escaping symlink on a read input (ALAT-264): every worker list file and
    // the manifest refuse with the containment message instead of being
    // followed, the linked file's bytes never reach stdout or stderr, and the
    // refusal writes nothing into the home.
    const secret = 'SECRET_TOKEN=hunter2-outside-the-repo';
    const outsideSecret = join(tmp, 'outside-secret.txt');
    const linkCase = (rel, label) => {
      ({ dataDir, homeDir, run } = fixture());
      writeFileSync(outsideSecret, `${secret}\n`);
      rmSync(join(dataDir, rel), { force: true });
      symlinkSync(outsideSecret, join(dataDir, rel));
      const rr = run([]);
      assert.equal(rr.status, 1, `${label}: an escaping link refuses the run (stderr: ${rr.stderr})`);
      assert.match(rr.stderr, / is outside /, `${label}: the refusal names the containment rule`);
      assert.ok(!rr.stdout.includes(secret) && !rr.stderr.includes(secret), `${label}: the outside bytes never reach stdout or stderr`);
      assert.ok(!existsSync(join(homeDir, '.omp')), `${label}: the refusal writes nothing into the home`);
    };
    for (const file of ['skills.txt', 'plugins.txt', 'apt.txt', 'tools.json', 'env.txt', 'requirements.txt']) linkCase(`workers/alpha/${file}`, `workers/alpha/${file}`);
    linkCase('projects/projects.json', 'projects/projects.json');

    // A bundles/<name> directory symlink that resolves outside the data repo
    // refuses the whole run in the plan phase, before any read of the folder:
    // the containment message names the breach, and the outside bytes reach no
    // output and no installed file. escapeApt and escapeSkills ride the two
    // merge paths (worker file, name list), escapeUnref is planted without a
    // projects.json reference. The skills fixture name would merge and the apt
    // line would install verbatim if any read went through, so the leak
    // needles below judge the real merge surfaces.
    for (const [opts, needle] of /** @type {[[Record<string, boolean>, string]]} */ ([
      [{ escapeApt: true }, 'SECRET_TOKEN=hunter2'],
      [{ escapeSkills: true }, 'gamedev-skill'],
      [{ escapeUnref: true }, 'SECRET_TOKEN=hunter2'],
    ])) {
      ({ homeDir, run } = fixture(opts));
      r = run([]);
      assert.equal(r.status, 1, `an escaping bundle folder refuses the run (${JSON.stringify(opts)}): ${r.stderr}`);
      assert.match(r.stderr, /is outside/, `the refusal names the containment breach (${JSON.stringify(opts)})`);
      assert.ok(!r.stdout.includes(needle) && !r.stderr.includes(needle), `no outside bytes reach the output (${needle})`);
      assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');
    }

    // A bundle folder symlinked to a location inside the data repo is a bundle
    // folder like a real directory: referenced, its lists merge in order.
    ({ dataDir, homeDir, run } = fixture({ insideLink: true }));
    r = run([]);
    assert.equal(r.status, 0, `an inside bundle-folder symlink installs: ${r.stderr}`);
    assert.equal(got(homeDir, '.ottr/workers/alpha/apt.txt'), 'pkg-one\npkg-two\nlinked-pkg\npkg-three\n', 'the linked bundle merges between the named bundle and the project list');

    // A linked bundle folder's raw sources validate like a real folder's: each
    // case plants one malformed source whose break the merged output would
    // hide (a later own env line, the merge dedup, the tools name dedup), so
    // only per-source validation refuses it. The refusal names the linked
    // source and never quotes the broken line.
    for (const [opts, needle] of /** @type {[[Record<string, boolean>, RegExp]]} */ ([
      [{ linkedBadEnv: true }, /bundles\/link\/env\.txt.*line 1/],
      [{ linkedBadReqs: true }, /bundles\/link\/requirements\.txt.*line 2/],
      [{ linkedBadTools: true }, /bundles\/link\/tools\.json.*missing key "url"/],
    ])) {
      ({ homeDir, run } = fixture(opts));
      r = run([]);
      assert.equal(r.status, 1, `a malformed source in a linked bundle folder refuses the run (${JSON.stringify(opts)}): ${r.stderr}`);
      assert.match(r.stderr, needle, `the refusal names the linked source (${needle})`);
      assert.ok(!`${r.stdout}${r.stderr}`.includes('TOKEN invalid') && !`${r.stdout}${r.stderr}`.includes('rich==2.0.0'), 'the refusal quotes no source line');
      assert.ok(!existsSync(join(homeDir, '.omp')), 'the refusal writes nothing into the home');
    }

    // Migration: no bundles/ dir installs as today, with the legacy manifest form.
    ({ dataDir, homeDir, run } = fixture({ bundles: false }));
    put(dataDir, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { alpha: ['a.md'], beta: [] } }));
    r = run([]);
    assert.equal(r.status, 0, `no-bundles install: ${r.stderr}`);
    for (const name of SKILLS) assert.ok(existsSync(join(homeDir, '.omp/agent/skills', name)), `a repo without bundles installs every skill globally (${name})`);
    assert.ok(!existsSync(join(homeDir, '.ottr/project-skills')), 'a repo without bundles installs no per-project skills');
    assert.ok(!existsSync(join(homeDir, '.ottr/plugins')), 'a repo without bundles installs no per-project plugin lists');
    assert.equal(got(homeDir, '.ottr/workers/alpha/apt.txt'), 'pkg-three\n', 'worker lists stay verbatim without bundles');

    // Turn-on equivalence (specs/bundles.md "Turn on bundles", ALAT-192): the
    // writes the dashboard's turn-on action stages turn the no-bundles repo into
    // bundles mode, and every project's installed worker lists stay exactly the
    // lists from the run before: every skill global, no shelf, each project's
    // own lists verbatim, the fleet folder untouched. The action copies no
    // worker list — core merges first and the first pin or tool wins, so a
    // fleet copy would let a fleet entry beat a project's own entry, and
    // workers/_all/apt.txt has no consumer today. The test applies the exact
    // staged tree (every skill and plugin in core, nothing else); the action
    // itself is judged in server.test.mjs.
    ({ dataDir, homeDir, run } = fixture({ bundles: false }));
    put(dataDir, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { alpha: ['a.md'], beta: [] } }));
    // A project pin that overrides a fleet pin of the same package, so the
    // equivalence holds for the override case too.
    const fleetPinOn = 'ruff==0.4.0 --hash=sha256:' + 'a'.repeat(64);
    const ownPinOn = 'ruff==0.5.0 --hash=sha256:' + 'd'.repeat(64);
    put(dataDir, 'workers/_all/requirements.txt', `${fleetPinOn}\n`);
    put(dataDir, 'workers/alpha/requirements.txt', `${ownPinOn}\n`);
    r = run([]);
    assert.equal(r.status, 0, `turn-on baseline install: ${r.stderr}`);
    for (const name of SKILLS) assert.ok(existsSync(join(homeDir, '.omp/agent/skills', name)), `the baseline installs every skill globally (${name})`);
    assert.equal(got(homeDir, '.ottr/workers/alpha/apt.txt'), 'pkg-three\n');
    assert.equal(got(homeDir, '.ottr/workers/alpha/requirements.txt'), `${ownPinOn}\n`);
    assert.equal(got(homeDir, '.ottr/workers/_all/apt.txt'), 'fleet-pkg\n');
    assert.equal(got(homeDir, '.ottr/workers/_all/requirements.txt'), `${fleetPinOn}\n`);
    mkdirSync(join(dataDir, 'bundles', 'core'), { recursive: true });
    put(dataDir, 'bundles/core/skills.txt', 'core-skill\ngamedev-skill\nshelf-skill\n');
    put(dataDir, 'bundles/core/plugins.txt', '@scope/web-b\npony-a\n');
    r = run([]);
    assert.equal(r.status, 0, `turn-on install: ${r.stderr}`);
    for (const name of SKILLS) assert.ok(existsSync(join(homeDir, '.omp/agent/skills', name)), `every skill stays global after turn-on (${name})`);
    assert.ok(!existsSync(join(homeDir, '.ottr/project-skills')), 'turn-on plans no per-project skill');
    assert.equal(got(homeDir, '.ottr/plugins/alpha.txt'), '@scope/web-b\npony-a\n', 'alpha keeps every plugin');
    assert.equal(got(homeDir, '.ottr/plugins/beta.txt'), '@scope/web-b\npony-a\n', 'beta keeps every plugin');
    // The installed worker lists are byte-identical to the baseline: each
    // project's own lists verbatim, the fleet folder verbatim — no fleet apt
    // package joins a project, the project pin keeps beating the fleet pin of
    // the same package, and no fleet tool entry joins a project's tools.json.
    assert.equal(got(homeDir, '.ottr/workers/alpha/apt.txt'), 'pkg-three\n', 'alpha apt stays its own list, no fleet package joins');
    assert.ok(!existsSync(join(homeDir, '.ottr/workers/beta/apt.txt')), 'beta plans no apt list, as before');
    assert.ok(!existsSync(join(homeDir, '.ottr/workers/alpha/env.txt')), 'alpha plans no env list, as before');
    assert.ok(!existsSync(join(homeDir, '.ottr/workers/beta/env.txt')), 'beta plans no env list, as before');
    assert.equal(got(homeDir, '.ottr/workers/alpha/requirements.txt'), `${ownPinOn}\n`, 'the project pin keeps beating the fleet pin of the same package');
    assert.equal(got(homeDir, '.ottr/workers/_all/apt.txt'), 'fleet-pkg\n', 'the fleet apt list keeps its verbatim install');
    assert.equal(got(homeDir, '.ottr/workers/_all/env.txt'), 'FLEET_VAR\n', 'the fleet env list keeps its verbatim install');
    assert.equal(got(homeDir, '.ottr/workers/_all/requirements.txt'), `${fleetPinOn}\n`, 'the fleet requirements list keeps its verbatim install');
    assert.deepEqual(JSON.parse(got(homeDir, '.ottr/workers/alpha/tools.json')), [
      { name: 'own-tool', url: onWin ? 'https://example/own-win.zip' : 'https://example/own-linux.tar.gz', sha256: 'e'.repeat(64), unpack: 'zip', bin: onWin ? 'own.exe' : 'own' },
    ], 'alpha tools keep only the project entry, no fleet tool joins');
    assert.ok(!existsSync(join(homeDir, '.ottr/workers/beta/tools.json')), 'beta plans no tools file, as before');
    assert.deepEqual(JSON.parse(got(homeDir, '.ottr/workers/_all/tools.json')), [
      { name: 'fleet-tool', url: onWin ? 'https://example/fleet-win.zip' : 'https://example/fleet-linux.tar.gz', sha256: 'a'.repeat(64), unpack: 'zip', bin: onWin ? 'fleet.exe' : 'fleet' },
    ], 'the fleet tools list keeps its verbatim resolved install');
  }
  console.log('install-bundles.test.mjs: all checks passed');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
