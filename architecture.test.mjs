#!/usr/bin/env node
// Architecture self-check for the provisioning CLIs. Plain node:assert, no frameworks.
// Usage: node architecture.test.mjs [toolSourceRoot]   (default: this checkout)
// Runs the real CLIs from the given root against throwaway fixtures. Fixtures are
// NEVER deleted or renamed; the single retained root is printed at startup.
// Cases are grouped by consumer defect. Sanitized env keeps every run inside the
// fixture root even when a script misbehaves.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync, linkSync, chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const TOOL = resolve(process.argv[2] ?? '.');
const ROOT = mkdtempSync(join(tmpdir(), 'alate-arch-'));
console.log(`fixtures retained at ${ROOT}`);

const WIN = process.platform === 'win32';
const writeF = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
const bytes = p => readFileSync(p);
const text = p => readFileSync(p, 'utf8');
const linkDir = (target, link) => symlinkSync(target, link, WIN ? 'junction' : 'dir');
const freshCase = name => {
  const dir = mkdtempSync(join(ROOT, `${name}-`));
  const c = { dir, home: join(dir, 'home'), aldata: join(dir, 'empty-aldata'), out: join(dir, 'outside') };
  for (const p of [c.home, c.aldata, c.out]) mkdirSync(p, { recursive: true });
  return c;
};
const cliEnv = c => ({
  ...process.env,
  HOME: c.home, USERPROFILE: c.home,
  // install-user probes the SkillSpector scan gate on every run (the vendored shipped
  // skills install into every provisioned home), so every CLI gets a stub scanner. It is
  // an absolute path outside every fixture home, as the gate's trust check requires, and
  // it answers --version with the build parsed out of install-user.mjs so stub and pin
  // cannot drift; SKILLSPECTOR_VENV stays unset, so the gate resolves the stub.
  SKILLSPECTOR_BIN: join(ROOT, 'scanner-stub', 'skillspector'),
  PI_CODING_AGENT_DIR: join(c.dir, 'agentdir'),
  ALATE_DATA: c.aldata, // exists but empty: a fallback lands in the sandbox, visibly broken
  GH_TOKEN: 'sanitized-no-network', GITHUB_TOKEN: 'sanitized-no-network',
});
const runCli = (c, script, args) =>
  spawnSync(process.execPath, [join(TOOL, script), ...args], { cwd: c.dir, env: cliEnv(c), encoding: 'utf8' });

// The stub scanner cliEnv points at: answers the pin probe, exits 0 on scan. Written from
// the pinned ref in install-user.mjs so the pair cannot drift.
{
  const stub = join(ROOT, 'scanner-stub');
  mkdirSync(stub, { recursive: true });
  // Stryker instrumentation wraps the pin literal in a mutant switch
  // (stryMutAct_<hash>("<id>") ? "Stryker was here!" : <original>), so the declaration
  // statement is parsed up to its first semicolon (the ternary carries none). The
  // original keeps its own quotes, so single-quoted literals are preferred; the
  // double-quoted fallback skips the sentinel answer and the numeric mutant id. The
  // stub must answer with the real pin, never with either.
  const statement = text(join(TOOL, 'install-user.mjs')).match(/const SKILLSPECTOR_REF = ([^;]+);/)?.[1] ?? '';
  const literals = re => [...statement.matchAll(re)].map(m => m[1])
    .filter(v => v !== 'Stryker was here!' && !/^\d+$/.test(v));
  const pin = literals(/'([^']+)'/g)[0] ?? literals(/"([^"]+)"/g)[0];
  assert.ok(pin, `install-user.mjs must pin SKILLSPECTOR_REF`);
  writeFileSync(join(stub, 'skillspector'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "SkillSpector ${pin}"; exit 0; fi\necho '{"issues":[],"suppressed":[],"suppressed_count":0}'\nexit 0\n`);
  chmodSync(join(stub, 'skillspector'), 0o755);
}

const refused = (r, what) => assert(r.status !== null && r.status !== 0,
  `${what}: expected nonzero exit, got 0\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
const absent = p => assert(!existsSync(p), `must not exist: ${p}`);
const present = p => assert(existsSync(p), `must exist: ${p}`);
const sameBytes = (a, b, what) => assert(Buffer.compare(bytes(a), bytes(b)) === 0, `${what}: bytes differ`);
// Runs an acceptance grep against AGENTS.md and returns the printed line's text
// without the line-number prefix and list indent, so callers compare printed bytes.
function grepSentenceLine(needle) {
  const r = spawnSync('grep', ['-n', needle, 'AGENTS.md'], { cwd: TOOL, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `grep -n "${needle}" AGENTS.md found nothing: ${r.stderr}`);
  const printed = r.stdout.split('\n').filter(l => l.trim() !== '');
  assert.strictEqual(printed.length, 1, `grep -n "${needle}" AGENTS.md must print exactly one line`);
  return printed[0].replace(/^\d+:/, '').trim();
}


// ---- static guard: no JSDoc cast sits in template-literal text ---------------------------
// d30e737 replaced the `${err.message}` interpolation with a bare cast, so five refusal and
// warning messages printed the cast text where the errno belonged. The scanner walks each
// source file once and tracks template literals, their interpolations, comments, strings,
// and regexes; a cast sequence in template text renders literally, so the file is refused.
// The interpolation form and the plain-code cast stay legal.
/** @param {string} source @returns {number[]} offsets of JSDoc casts inside template text */
const templateTextCasts = source => {
  /** @type {number[]} */
  const hits = [];
  // 'tpl' = template text, 'expr' = code inside an interpolation; empty = plain code.
  /** @type {Array<'tpl' | 'expr'>} */
  const stack = [];
  const keywordBefore = i =>
    /(?:^|[^$\w])(?:return|typeof|instanceof|in|of|new|delete|void|case|do|else|yield|await|throw)$/.test(source.slice(0, i).trimEnd());
  // True when a value can sit before the slash, so the slash is division, not a regex.
  const valueBefore = i => {
    let j = i - 1;
    while (j >= 0 && /\s/.test(source[j])) j--;
    if (j < 0 || keywordBefore(j + 1)) return false;
    return !/[(,=:[!&|?{};+*/%<>~^-]/.test(source[j]);
  };
  for (let i = 0; i < source.length; i++) {
    if (stack[stack.length - 1] === 'tpl') {
      const c = source[i];
      if (c === '\\') { i++; continue; }
      if (c === '`') { stack.pop(); continue; }
      if (c === '$' && source[i + 1] === '{') { stack.push('expr'); i++; continue; }
      if (source.startsWith('(/** @type', i)) hits.push(i);
      continue;
    }
    const c = source[i];
    if (c === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (c === '\'' || c === '"') {
      i++;
      while (i < source.length && source[i] !== c && source[i] !== '\n') { if (source[i] === '\\') i++; i++; }
      continue;
    }
    if (c === '`') { stack.push('tpl'); continue; }
    if (c === '/') {
      // Regex literal or division: a regex starts where no value can sit before the slash.
      if (valueBefore(i)) continue;
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < source.length && source[j] !== '\n') {
        const r = source[j];
        if (r === '\\') { j += 2; continue; }
        if (inClass) { if (r === ']') inClass = false; }
        else if (r === '[') inClass = true;
        else if (r === '/') { closed = true; break; }
        j++;
      }
      if (closed) i = j; // the flag letters after the closing slash stay plain code
      continue;
    }
    if (c === '}' && stack[stack.length - 1] === 'expr') stack.pop();
  }
  return hits;
};
{
  // The snippets assemble the cast from string pieces, so this file never holds the
  // sequence inside a template of its own — the walk below scans this file too.
  const piece = '(' + '/** @type {Error} */ (err).message)';
  const tick = '`';
  assert.deepEqual(templateTextCasts(tick + 'x ' + piece + tick), [3], 'the scanner flags a cast in template text');
  assert.deepEqual(templateTextCasts(tick + 'x ${' + piece + '}' + tick), [], 'the interpolation form stays legal');
  assert.deepEqual(templateTextCasts('const m = ' + piece + ';'), [], 'a plain-code cast stays legal');
  assert.deepEqual(templateTextCasts('// `x (cast)`\n'), [], 'a backtick in a comment never toggles template state');
  assert.deepEqual(templateTextCasts('const s = "`x`";'), [], 'a backtick in a string never toggles template state');
  assert.deepEqual(templateTextCasts('const r = /a"b/; ' + tick + 'x' + tick), [], 'a quote in a regex never toggles template state');
  const skipDirs = new Set(['.git', 'node_modules', 'shipped', 'examples', 'docs', '.worktrees', '.stryker-tmp', 'coverage']);
  /** @type {string[]} */
  const codeFiles = [];
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory()) { if (!skipDirs.has(entry.name)) visit(join(dir, entry.name)); continue; }
      if (/\.(?:mjs|cjs|js|ts)$/.test(entry.name)) codeFiles.push(join(dir, entry.name));
    }
  };
  visit(TOOL);
  for (const file of codeFiles) {
    const hits = templateTextCasts(readFileSync(file, 'utf8'));
    assert.deepEqual(hits, [], `${file}: a JSDoc cast sits in template text without an interpolation, so the message prints the cast instead of the error; write the cast inside an interpolation`);
  }
  console.log(`template-cast guard: ${codeFiles.length} source files scanned`);
}

// ---- fixture builders ----------------------------------------------------

const ruleMd = desc => `---\n${desc}\n---\nbody text\n`;
const OK_DESC = 'description: Fine rule';
const DATA_RULES = { 'a.md': ruleMd(OK_DESC), 'b.md': ruleMd('description: Other rule') };
const dataWithRules = (c, rules = DATA_RULES) => {
  for (const [n, s] of Object.entries(rules)) writeF(join(c.dir, 'data', n), s);
  return join(c.dir, 'data');
};

// sync-user never requires an ITEMS entry: a missing one is 'not present', never an error.
// These fixtures deliberately lack ~/.omp/plugins/patches.
const USER_ITEMS = [
  '.omp/agent/config.yml', '.omp/agent/mcp.json', '.omp/agent/optimizer.json',
  '.pi/agent/pix.json',
  '.omp/agent/extensions', '.omp/agent/skills', '.omp/agent/managed-skills',
  '.omp/marketplaces.json', '.omp/plugins/package.json', '.omp/plugins/bun.lock',
  '.omp/plugins/omp-plugins.lock.json', '.omp/plugins/installed_plugins.json',
  '.agents/.skill-lock.json', '.agents/skills',
];
// Dummy secrets assembled from benign fragments; never credential-shaped literals.
const FRAGS = ['harbor', 'lantern', 'meadow'];
const dummy = `${FRAGS[0]}-${FRAGS[1]}-${FRAGS[2]}-42`;
const USER_CONFIG = `model: glm\napiKey: $HARBOR_TOKEN\nmaxTokens: 4096\nstrict: true\n`;
const USER_MCP = `{"server":{"secret":"\${HARBOR_TOKEN}"}}\n`;
const mkUserHome = (c, { config = USER_CONFIG, mcp = USER_MCP } = {}) => {
  for (const it of USER_ITEMS) {
    const p = join(c.home, it);
    if (it === '.omp/agent/skills') continue; // caller decides (dir vs junction)
    if (['.omp/agent/extensions', '.omp/agent/managed-skills', '.agents/skills'].includes(it)) mkdirSync(p, { recursive: true });
    else if (it === '.omp/agent/config.yml') writeF(p, config);
    else if (it === '.omp/agent/mcp.json') writeF(p, mcp);
    else writeF(p, it.endsWith('.lock') || it.endsWith('.json') ? '{}' : '');
  }
  return c;
};
const withSkillsDir = c => { mkdirSync(join(c.home, '.omp/agent/skills'), { recursive: true }); return c; };

const projectsManifest = (c, manifest) => {
  writeF(join(c.dir, 'data', 'projects', 'projects.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  return join(c.dir, 'data');
};

// ---- cases ---------------------------------------------------------------

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

// -- argument handling (all four callers) --

test('sync: unknown option is refused', () => {
  const c = freshCase('sync-unknown-opt');
  const data = dataWithRules(c);
  const target = join(c.dir, 'rules');
  const r = runCli(c, 'sync.mjs', [target, '--data', data, '--torso', '1']);
  refused(r, 'unknown --torso must be rejected');
});

test('sync: missing --data value refuses', () => {
  const c = freshCase('sync-missing-value');
  const target = join(c.dir, 'rules');
  const r = runCli(c, 'sync.mjs', [target, '--data']);
  refused(r, 'trailing --data must be rejected');
  absent(target);
});

test('shared data selection: conflicting valid sources refuse before cloning', () => {
  const c = freshCase('sync-data-repo');
  const data = dataWithRules(c);
  const repo = join(c.dir, 'repo');
  writeF(join(repo, 'rule.md'), ruleMd(OK_DESC));
  const env = cliEnv(c);
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const config = join(c.dir, 'empty-gitconfig');
  writeF(config, '');
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    TEMP: c.dir, TMP: c.dir, TMPDIR: c.dir,
  });
  for (const args of [['init', '--quiet', repo], ['-C', repo, 'add', 'rule.md'], ['-C', repo, 'commit', '--quiet', '-m', 'fixture']]) {
    const r = spawnSync('git', args, { cwd: c.dir, env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
  }
  // Call the shared interface directly so the original clone stays retained, without cleanupData.
  const module = pathToFileURL(join(TOOL, 'lib', 'data.mjs')).href;
  const code = `import { resolveDataDir } from ${JSON.stringify(module)}; resolveDataDir({ values: { '--data': process.argv[1], '--repo': process.argv[2] }, flags: new Set() }, { allowClone: true });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '--eval', code, data, repo],
    { cwd: c.dir, env, encoding: 'utf8' });
  refused(r, 'conflicting valid --data/--repo sources must refuse');
  assert(!readdirSync(c.dir).some(name => name.startsWith('alate-data-')), 'conflicting sources started a clone');
});

test('install-user: unknown option --forc is refused', () => {
  const c = freshCase('install-unknown-opt');
  const home = join(c.dir, 'fresh');
  mkdirSync(home, { recursive: true });
  writeF(join(c.dir, 'data', 'user', 'omp', 'agent', 'config.yml'), 'captured\n');
  const r = runCli(c, 'install-user.mjs', ['--forc', '--data', join(c.dir, 'data'), '--home', home, '--skip-plugins']);
  refused(r, 'typo --forc must be rejected, not ignored');
  absent(join(home, '.omp'));
});

test('install-user: positional argument is refused', () => {
  const c = freshCase('install-positional');
  const home = join(c.dir, 'fresh');
  mkdirSync(home, { recursive: true });
  writeF(join(c.dir, 'data', 'user', 'omp', 'agent', 'config.yml'), 'captured\n');
  const r = runCli(c, 'install-user.mjs', ['stray', '--data', join(c.dir, 'data'), '--home', home, '--skip-plugins']);
  refused(r, 'install-user takes no positional target');
  absent(join(home, '.omp'));
});

test('install-user: --home without a value refuses, nothing installed', () => {
  const c = freshCase('install-home-noval');
  const home = join(c.dir, 'fresh');
  mkdirSync(home, { recursive: true });
  writeF(join(c.dir, 'data', 'user', 'omp', 'agent', 'config.yml'), 'captured\n');
  const r = runCli(c, 'install-user.mjs', ['--data', join(c.dir, 'data'), '--skip-plugins', '--home']);
  refused(r, 'valueless --home must be rejected');
  absent(join(home, '.omp'));
});

test('install-user: --home consuming --force never creates a "--force" home', () => {
  const c = freshCase('install-home-swallows-flag');
  const home = join(c.dir, 'fresh');
  mkdirSync(home, { recursive: true });
  writeF(join(c.dir, 'data', 'user', 'omp', 'agent', 'config.yml'), 'captured\n');
  const r = runCli(c, 'install-user.mjs', ['--home', '--force', '--data', join(c.dir, 'data')]);
  refused(r, '--home cannot consume --force');
  absent(join(c.dir, '--force')); // the flag must never be swallowed as a value and used as a home
  absent(join(home, '.omp')); // and no restore may land in the default home either
});

test('sync-user: unknown option --hom is refused', () => {
  const c = freshCase('capture-unknown-opt');
  mkUserHome(withSkillsDir(c));
  const data = projectsManifest(c, {});
  const r = runCli(c, 'sync-user.mjs', ['--hom', join(c.dir, 'other'), '--data', data]);
  refused(r, 'typo --hom must be rejected, not silently fall back to the default home');
});

test('sync-projects: stray positional is refused', () => {
  const c = freshCase('projects-positional');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { proj: [] } });
  const r = runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data, 'stray']);
  refused(r, 'sync-projects takes no positional');
});

test('capture scripts refuse --repo even with --data', () => {
  const c = freshCase('capture-repo');
  mkUserHome(withSkillsDir(c));
  const data = projectsManifest(c, {});
  const r = runCli(c, 'sync-user.mjs', ['--data', data, '--repo', 'bad name@@x']);
  refused(r, 'sync-user must never clone');
  absent(join(data, 'user'));
});

// -- rules install (sync.mjs) --

test('gate chain: the fixture smoke never writes the running home', () => {
  // sync.mjs without a target installs into $PI_CODING_AGENT_DIR/rules or ~/.omp/agent/rules.
  // Ottr agents run the gate chain inside containers that share one live home, so the smoke
  // in AGENTS.md and sync.yml must pass a throwaway target dir (install.yml is exempt: that
  // job checks an install into the CI runner's own home on purpose).
  for (const doc of ['AGENTS.md', join('.github', 'workflows', 'sync.yml')]) {
    assert.ok(!/node sync\.mjs\s+--data examples\b/.test(text(join(TOOL, doc))),
      `${doc}: the fixture smoke needs a target dir before --data (a bare run writes the live home)`);
  }
  const c = freshCase('sync-smoke-target');
  const env = cliEnv(c);
  delete env.PI_CODING_AGENT_DIR; // the default target must fall back to the (fake) home
  const r = spawnSync('sh', ['-c', 'node sync.mjs "$(mktemp -d)" --data examples/data'],
    { cwd: TOOL, env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `documented smoke run failed: ${r.stderr}`);
  absent(join(c.home, '.omp', 'agent', 'rules'));
});

test('sync: valid install mirrors exact bytes, idempotent, keeps stale files', () => {
  const c = freshCase('sync-valid');
  const data = dataWithRules(c);
  const target = join(c.dir, 'rules');
  let r = runCli(c, 'sync.mjs', [target, '--data', data]);
  assert.strictEqual(r.status, 0, `install failed: ${r.stderr}`);
  sameBytes(join(data, 'a.md'), join(target, 'a.md'), 'installed rule');
  writeF(join(target, 'stale.md'), 'stale\n'); // pre-existing, not from data repo
  r = runCli(c, 'sync.mjs', [target, '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(!/[1-9]\d* (added|updated)/.test(r.stdout), `not idempotent: ${r.stdout}`);
  present(join(target, 'stale.md'));
});

test('sync: blank description rejects only that rule', () => {
  const c = freshCase('sync-blank-desc');
  const data = dataWithRules(c, { 'a.md': ruleMd(OK_DESC), 'z.md': ruleMd('description:') });
  const target = join(c.dir, 'rules');
  const r = runCli(c, 'sync.mjs', [target, '--data', data]);
  refused(r, 'a rejected rule must fail the run');
  assert.strictEqual(r.stderr, '', 'a per-item failure is not a refusal');
  sameBytes(join(data, 'a.md'), join(target, 'a.md'), 'the clean rule still installs');
  assert(r.stdout.includes('Failed items:\n  z.md — rejected: needs frontmatter with a description at z.md'), r.stdout);
  absent(join(target, 'z.md'));
});

test('sync: comment-only description rejects only that rule', () => {
  const c = freshCase('sync-comment-desc');
  const data = dataWithRules(c, { 'a.md': ruleMd(OK_DESC), 'z.md': ruleMd('description: # see docs') });
  const target = join(c.dir, 'rules');
  const r = runCli(c, 'sync.mjs', [target, '--data', data]);
  refused(r, 'a rejected rule must fail the run');
  assert.strictEqual(r.stderr, '', 'a per-item failure is not a refusal');
  sameBytes(join(data, 'a.md'), join(target, 'a.md'), 'the clean rule still installs');
  assert(r.stdout.includes('Failed items:\n  z.md — rejected: needs frontmatter with a description at z.md'), r.stdout);
  absent(join(target, 'z.md'));
});

test('sync: empty-quoted description rejects only that rule', () => {
  const c = freshCase('sync-quoted-desc');
  const data = dataWithRules(c, { 'a.md': ruleMd(OK_DESC), 'z.md': ruleMd('description: ""') });
  const target = join(c.dir, 'rules');
  const r = runCli(c, 'sync.mjs', [target, '--data', data]);
  refused(r, 'a rejected rule must fail the run');
  assert.strictEqual(r.stderr, '', 'a per-item failure is not a refusal');
  sameBytes(join(data, 'a.md'), join(target, 'a.md'), 'the clean rule still installs');
  assert(r.stdout.includes('Failed items:\n  z.md — rejected: needs frontmatter with a description at z.md'), r.stdout);
  absent(join(target, 'z.md'));
});

test('sync: destination directory blocks all earlier writes', () => {
  const c = freshCase('sync-dest-dir');
  const data = dataWithRules(c, { 'a.md': ruleMd(OK_DESC), 'z.md': ruleMd(OK_DESC) });
  const target = join(c.dir, 'rules');
  mkdirSync(join(target, 'z.md'), { recursive: true }); // z sorts last: a.md would be written first
  refused(runCli(c, 'sync.mjs', [target, '--data', data]), 'directory at destination must refuse up front');
  absent(join(target, 'a.md')); // preflight: nothing written before the failure
});

test('sync: multiply-linked destination blocks all writes', () => {
  const c = freshCase('sync-dest-hardlink');
  const data = dataWithRules(c);
  const target = join(c.dir, 'rules');
  const sentinel = join(c.out, 'sentinel.txt');
  writeF(join(target, 'a.md'), 'old\n');
  linkSync(join(target, 'a.md'), sentinel);
  refused(runCli(c, 'sync.mjs', [target, '--data', data]), 'hardlinked destination must refuse');
  assert.strictEqual(text(sentinel), 'old\n', 'hardlink alias was overwritten');
  absent(join(target, 'b.md')); // no partial install either
});

test('sync: caller-chosen junction target is a valid root, installs through it', () => {
  const c = freshCase('sync-target-junction');
  const data = dataWithRules(c);
  const target = join(c.out, 'tgt'); // explicit caller-chosen root that itself is a junction
  mkdirSync(target, { recursive: true });
  const link = join(c.dir, 'rules');
  linkDir(target, link);
  const r = runCli(c, 'sync.mjs', [link, '--data', data]);
  assert.strictEqual(r.status, 0, `chosen junction root must install: ${r.stderr}`);
  sameBytes(join(data, 'a.md'), join(target, 'a.md'), 'rule installed through junction root');
});

test('sync: target resolving to the data dir itself refuses', () => {
  const c = freshCase('sync-target-self');
  const data = dataWithRules(c);
  linkDir(data, join(c.dir, 'alias'));
  const r = runCli(c, 'sync.mjs', [join(c.dir, 'alias'), '--data', data]);
  refused(r, 'installing into the data dir itself must refuse');
  assert.strictEqual(text(join(data, 'a.md')), ruleMd(OK_DESC), 'data source was modified');
});

test('sync: quoted meaningful description with # is valid; empty quoted with trailing comment refuses', () => {
  const c = freshCase('sync-desc-quotes');
  const data = dataWithRules(c, { 'q.md': ruleMd('description: "# meaningful quoted"') });
  const target = join(c.dir, 'rules');
  let r = runCli(c, 'sync.mjs', [target, '--data', data]);
  assert.strictEqual(r.status, 0, `quoted meaningful description must stay valid: ${r.stderr}`);
  present(join(target, 'q.md'));
  const c2 = freshCase('sync-desc-quotes-bad');
  const data2 = dataWithRules(c2, { 'a.md': ruleMd(OK_DESC), 'z.md': ruleMd(`description: '' # note`) });
  const target2 = join(c2.dir, 'rules');
  const r2 = runCli(c2, 'sync.mjs', [target2, '--data', data2]);
  refused(r2, 'a rejected rule must fail the run');
  assert.strictEqual(r2.stderr, '', 'a per-item failure is not a refusal');
  present(join(target2, 'a.md')); // the clean rule still installs
  assert(r2.stdout.includes('Failed items:\n  z.md — rejected: needs frontmatter with a description at z.md'), r2.stdout);
  absent(join(target2, 'z.md'));
});

// -- project snapshots (sync-projects.mjs) --

test('projects: valid snapshot is idempotent, CRLF-stable, keeps stale files', () => {
  const c = freshCase('projects-valid');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  writeF(join(c.dir, 'ws', 'proj', 'extra.md'), 'extra\n');
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { proj: ['extra.md'] } });
  writeF(join(data, 'projects', 'proj', 'old.txt'), 'stale\n');
  let r = runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  sameBytes(join(c.dir, 'ws', 'proj', 'a.txt'), join(data, 'projects', 'proj', 'a.txt'), 'snapshot');
  r = runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(!/[1-9]\d* added/.test(r.stdout), `not idempotent: ${r.stdout}`);
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\r\n');
  r = runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(!/[1-9]\d* (added|updated)/.test(r.stdout), `CRLF churned: ${r.stdout}`);
  assert.strictEqual(text(join(data, 'projects', 'proj', 'a.txt')), 'alpha\n', 'snapshot CRLF rewritten');
  present(join(data, 'projects', 'proj', 'old.txt'));
  assert(r.stdout.includes('old.txt'), `stale file not reported: ${r.stdout}`);
});

test('projects: traversal in project name refuses without writing', () => {
  const c = freshCase('projects-traversal');
  writeF(join(c.out, 'a.txt'), 'secret\n'); // '../outside' from the data dir lands here
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { '../outside': [] } });
  refused(runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]),
    'project name with .. must refuse');
  absent(join(data, 'outside'));
  absent(join(data, 'projects', 'outside'));
});

test('projects: traversal in tracked extra path refuses without writing', () => {
  const c = freshCase('projects-extra-traversal');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  writeF(join(c.dir, 'ws', 'outside.md'), 'secret\n');
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { proj: ['../outside.md'] } });
  refused(runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]),
    'extra path with .. must refuse');
  absent(join(data, 'projects', 'outside.md'));
});

test('projects: manifest shapes are validated', () => {
  for (const [i, manifest] of [
    '{"contextFiles":[],"projects":[]}',
    '{"contextFiles":"x","projects":{}}',
    '{"contextFiles":[],"projects":{"proj":"oops"}}',
  ].entries()) {
    const c = freshCase(`projects-shape-${i}`);
    writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
    const data = projectsManifest(c, manifest);
    refused(runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]),
      `invalid manifest ${manifest} must refuse cleanly`);
    absent(join(data, 'projects', 'proj'));
  }
});

test('projects: project path that is a file refuses', () => {
  const c = freshCase('projects-file-proj');
  writeF(join(c.dir, 'ws', 'proj'), 'i am a file\n');
  const data = projectsManifest(c, { contextFiles: [], projects: { proj: [] } });
  refused(runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]),
    'project that is not a directory must refuse');
});

test('projects: tracked path that is a directory preflights, nothing written', () => {
  const c = freshCase('projects-b-md-dir');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  mkdirSync(join(c.dir, 'ws', 'proj', 'b.md'), { recursive: true });
  const data = projectsManifest(c, { contextFiles: ['a.txt', 'b.md'], projects: { proj: [] } });
  refused(runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]),
    'directory where a tracked file belongs must refuse up front');
  absent(join(data, 'projects', 'proj', 'a.txt')); // no partial snapshot
});

test('projects: project junction escaping the workspace root refuses', () => {
  const c = freshCase('projects-src-junction');
  const real = join(c.out, 'canaryproj');
  writeF(join(real, 'a.txt'), 'outside\n');
  mkdirSync(join(c.dir, 'ws'), { recursive: true });
  linkDir(real, join(c.dir, 'ws', 'proj'));
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { proj: [] } });
  refused(runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]),
    'project junction pointing outside root must refuse');
  absent(join(data, 'projects', 'proj'));
});

test('projects: snapshot destination junction refuses, outside untouched', () => {
  const c = freshCase('projects-dest-junction');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { proj: [] } });
  const outside = join(c.out, 'snapoutside');
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(data, 'projects'), { recursive: true });
  linkDir(outside, join(data, 'projects', 'proj'));
  refused(runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]),
    'destination junction below the data dir must refuse');
  absent(join(outside, 'a.txt'));
});

test('projects: valid "..notes.md" child name syncs, no traversal overreach', () => {
  const c = freshCase('projects-dotdot-name');
  writeF(join(c.dir, 'ws', 'proj', '..notes.md'), 'notes\n');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  const data = projectsManifest(c, { contextFiles: ['a.txt', '..notes.md'], projects: { proj: [] } });
  const r = runCli(c, 'sync-projects.mjs', ['--root', join(c.dir, 'ws'), '--data', data]);
  assert.strictEqual(r.status, 0, `legitimate ..notes.md child must sync: ${r.stderr}`);
  sameBytes(join(c.dir, 'ws', 'proj', '..notes.md'), join(data, 'projects', 'proj', '..notes.md'), 'dotdot-named snapshot');
  absent(join(data, 'notes')); // nothing escaped the projects dir
});

// -- project install (install-projects.mjs) --

test('install-projects: stray positional, typo flag, valueless --root and missing --data refuse', () => {
  const c = freshCase('install-projects-args');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { proj: [] } });
  writeF(join(data, 'projects', 'proj', 'a.txt'), 'alpha\n');
  refused(runCli(c, 'install-projects.mjs', ['--data', data, '--root', join(c.dir, 'ws'), 'stray']),
    'install-projects takes no positional');
  refused(runCli(c, 'install-projects.mjs', ['--data', data, '--rot', join(c.dir, 'ws')]),
    'typo --rot must be rejected, not read as a flag');
  refused(runCli(c, 'install-projects.mjs', ['--data', data, '--root']),
    'a valueless --root must refuse');
  // Without --data the fallback is $ALATE_DATA or ../agent-data; point it at a missing dir so the
  // refusal is the documented one, not a quiet fallthrough to the empty fixture dir.
  refused(spawnSync(process.execPath, [join(TOOL, 'install-projects.mjs'), '--root', join(c.dir, 'ws')],
    { cwd: c.dir, env: { ...cliEnv(c), ALATE_DATA: join(c.dir, 'no-such-data') }, encoding: 'utf8' }),
    'missing --data must refuse');
});

test('install-projects: destination junction below the checkout root refuses', () => {
  const c = freshCase('install-projects-dest-junction');
  writeF(join(c.dir, 'ws', 'proj', 'a.txt'), 'alpha\n');
  const data = projectsManifest(c, { contextFiles: ['a.txt'], projects: { proj: ['b.txt'] } });
  writeF(join(data, 'projects', 'proj', 'b.txt'), 'snap\n');
  const outside = join(c.out, 'projoutside');
  mkdirSync(outside, { recursive: true });
  linkDir(outside, join(c.dir, 'ws', 'proj', 'b.txt'));
  refused(runCli(c, 'install-projects.mjs', ['--data', data, '--root', join(c.dir, 'ws')]),
    'destination junction below the checkout root must refuse');
  absent(join(outside, 'b.txt'));
});

test('restore: without --skip-plugins, a capture without plugin manifests installs without running bun', () => {
  const c = freshCase('restore-plugins-absent');
  const { args, data, cfg } = installFixture(c);
  const noSkip = args.filter(a => a !== '--skip-plugins');
  const r = runCli(c, 'install-user.mjs', noSkip); // no --skip-plugins
  assert.strictEqual(r.status, 0, r.stderr);
  sameBytes(join(data, 'user/omp/agent/config.yml'), cfg, 'restored without plugin manifests');
});

test('restore: plugin snapshot without bun on PATH fails explicitly', () => {
  const c = freshCase('restore-plugins-no-bun');
  const home = join(c.dir, 'home-restore');
  mkdirSync(home, { recursive: true });
  const data = join(c.dir, 'data');
  // neutral zero-dependency snapshot: no network, no real install even if bun existed
  writeF(join(data, 'user', 'omp', 'plugins', 'package.json'), '{"name":"neutral","private":true}\n');
  writeF(join(data, 'user', 'omp', 'plugins', 'bun.lock'), '');
  const env = cliEnv(c);
  for (const k of Object.keys(env)) if (/^path$/i.test(k)) delete env[k];
  env.PATH = ''; // bun must be unfindable; node still runs via absolute process.execPath
  const r = spawnSync(process.execPath, [join(TOOL, 'install-user.mjs'),
    '--data', data, '--home', home], { cwd: c.dir, env, encoding: 'utf8' });
  refused(r, 'missing bun runtime must fail the install');
  const skippedHome = join(c.dir, 'home-skipped');
  const skipped = spawnSync(process.execPath, [join(TOOL, 'install-user.mjs'),
    '--data', data, '--home', skippedHome, '--skip-plugins'], { cwd: c.dir, env, encoding: 'utf8' });
  assert.strictEqual(skipped.status, 0, skipped.stderr);
  sameBytes(join(data, 'user/omp/plugins/package.json'), join(skippedHome, '.omp/plugins/package.json'), 'restored with plugins skipped');
});

// -- user capture (sync-user.mjs) --

test('capture: valid env references capture, idempotent, CRLF-stable, keeps stale, skill link inside home works', () => {
  const c = freshCase('capture-valid');
  mkUserHome(c);
  writeF(join(c.home, '.agents', 'skills', 'skill.md'), 'skill body\n');
  // link between two allowlisted roots: .omp/agent/skills -> .agents/skills (never arbitrary home paths)
  linkDir(join(c.home, '.agents', 'skills'), join(c.home, '.omp', 'agent', 'skills'));
  const data = projectsManifest(c, {});
  writeF(join(data, 'user', 'omp', 'extra.yml'), 'stale\n');
  let r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  sameBytes(join(c.home, '.omp/agent/config.yml'), join(data, 'user/omp/agent/config.yml'), 'captured config');
  present(join(data, 'user/omp/agent/skills/skill.md'));
  r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(!/[1-9]\d* (added|updated)/.test(r.stdout), `not idempotent: ${r.stdout}`);
  writeF(join(c.home, '.omp/agent/config.yml'), USER_CONFIG.replaceAll('\n', '\r\n'));
  r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(!/[1-9]\d* (added|updated)/.test(r.stdout), `CRLF churned: ${r.stdout}`);
  present(join(data, 'user', 'omp', 'extra.yml'));
  assert(r.stdout.includes('extra.yml'), `stale not reported: ${r.stdout}`);
});

test('capture: secret-named literals refuse without leaking values', () => {
  const shortVal = `${FRAGS[0].slice(0, 3)}-42`;
  const numVal = '1234567890123';
  const shapes = [
    ['short', `apiKey: ${shortVal}\n`, shortVal],
    ['numeric', `apiKey: ${numVal}\n`, numVal],
    ['yaml-block', `apiKey: |\n  ${dummy}\n`, dummy],
    ['json-escaped-key', `{"api\\u005Fkey":"${dummy}"}\n`, dummy],
  ];
  for (const [name, content, value] of shapes) {
    const c = freshCase(`capture-secret-${name}`);
    const isJson = name === 'json-escaped-key';
    mkUserHome(withSkillsDir(c), isJson ? { mcp: content } : { config: content });
    const data = projectsManifest(c, {});
    const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
    refused(r, `secret-shaped ${name} literal must refuse`);
    const out = r.stdout + r.stderr;
    assert(!out.includes(value), `${name}: dummy value leaked into output`);
    for (const f of FRAGS) assert(!out.includes(f), `${name}: dummy fragment leaked: ${f}`);
    absent(join(data, 'user', 'omp', 'agent', isJson ? 'mcp.json' : 'config.yml'));
  }
});

test('capture: skill junction escaping home refuses', () => {
  const c = freshCase('capture-skill-escape');
  mkUserHome(c);
  const outside = join(c.out, 'canaryskills');
  writeF(join(outside, 'skill.md'), 'outside\n');
  linkDir(outside, join(c.home, '.omp', 'agent', 'skills'));
  const data = projectsManifest(c, {});
  refused(runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]),
    'skill source junction outside home must refuse');
  absent(join(data, 'user', 'omp', 'agent', 'skills'));
});

test('capture: destination junction below the data dir refuses, outside untouched', () => {
  const c = freshCase('capture-dest-junction');
  mkUserHome(withSkillsDir(c));
  const data = projectsManifest(c, {});
  const outside = join(c.out, 'useroutside');
  mkdirSync(join(outside, 'agent'), { recursive: true });
  mkdirSync(join(data, 'user'), { recursive: true });
  linkDir(outside, join(data, 'user', 'omp'));
  refused(runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]),
    'capture destination junction must refuse');
  absent(join(outside, 'agent', 'config.yml'));
});

test('capture: multiply-linked destination file refuses, alias intact', () => {
  const c = freshCase('capture-dest-hardlink');
  mkUserHome(withSkillsDir(c));
  const data = projectsManifest(c, {});
  writeF(join(data, 'user', 'omp', 'agent', 'config.yml'), 'older capture\n');
  const sentinel = join(c.out, 'sentinel.txt');
  linkSync(join(data, 'user', 'omp', 'agent', 'config.yml'), sentinel);
  refused(runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]),
    'hardlinked capture destination must refuse');
  assert.strictEqual(text(sentinel), 'older capture\n', 'hardlink alias was overwritten');
});

test('capture: directory at mcp.json destination preflights, prior config stays unchanged', () => {
  const c = freshCase('capture-dest-dir');
  mkUserHome(withSkillsDir(c));
  const data = projectsManifest(c, {});
  writeF(join(data, 'user', 'omp', 'agent', 'config.yml'), 'old\n');
  mkdirSync(join(data, 'user', 'omp', 'agent', 'mcp.json'), { recursive: true });
  refused(runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]),
    'directory at mcp.json destination must refuse up front');
  assert.strictEqual(text(join(data, 'user', 'omp', 'agent', 'config.yml')), 'old\n',
    'earlier planned write landed despite the failure');
});

test('capture: junction cycle inside a skill root terminates explicitly', () => {
  const c = freshCase('capture-cycle');
  mkUserHome(withSkillsDir(c));
  // self-parenting junction: .agents/skills/sub -> .agents/skills (no deletion needed to build it)
  const a = join(c.home, '.agents', 'skills');
  linkDir(a, join(a, 'sub'));
  const data = projectsManifest(c, {});
  // no timeout configured: the cycle must end on its own (native path-length limits
  // on the original, explicit refusal on the fixed traversal guard)
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  refused(r, 'skill link cycle must fail explicitly, not loop or silently skip');
  absent(join(data, 'user', 'omp', 'agent', 'skills'));
});

// -- user capture: secret-scan and link-bridge additions --

test('capture: nested indented credential with a complete env ref plus trailing comment captures', () => {
  const c = freshCase('capture-nested-envref');
  const config = 'model: glm\nprovider:\n  api_key: ${HARBOR_TOKEN}  # rotate quarterly\nmaxTokens: 4096\n';
  mkUserHome(c, { config });
  withSkillsDir(c);
  const data = projectsManifest(c, {});
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  const got = text(join(data, 'user/omp/agent/config.yml'));
  assert(got.includes('api_key: ${HARBOR_TOKEN}'), `env ref with comment lost: ${got}`);
  assert(got.includes('maxTokens: 4096'), `metadata key lost: ${got}`);
});

test('capture: unmatched brace env references refuse', () => {
  for (const [name, value] of [['open-only', '${HARBOR_TOKEN'], ['close-only', '$HARBOR_TOKEN}']]) {
    const c = freshCase(`capture-envref-${name}`);
    mkUserHome(c, { config: `model: glm\napiKey: ${value}\n` });
    withSkillsDir(c);
    const data = projectsManifest(c, {});
    const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
    refused(r, `unmatched brace env ref (${name}) must refuse`);
    const out = r.stdout + r.stderr;
    assert(!/HARBOR_TOKEN/.test(out), `${name}: var name echoed in output`);
    absent(join(data, 'user'));
  }
});

test('capture: maxPassword and maxSecret literals refuse, numeric maxTokens is metadata', () => {
  for (const [key, value] of [['maxPassword', dummy], ['maxSecret', dummy], ['max-password', dummy], ['max_secret', dummy], ['maxPassword', '1234567890123']]) {
    const c = freshCase(`capture-max-${key.replace(/\W/g, '')}`);
    mkUserHome(c, { config: `model: glm\napiKey: $HARBOR_TOKEN\n${key}: ${value}\n` });
    withSkillsDir(c);
    const data = projectsManifest(c, {});
    const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
    refused(r, `${key} literal must refuse`);
    const out = r.stdout + r.stderr;
    assert(!out.includes(value), `${key}: dummy value leaked into output`);
    for (const f of FRAGS) assert(!out.includes(f), `${key}: dummy fragment leaked: ${f}`);
    absent(join(data, 'user'));
  }
  // positive: a numeric max-tokens value is metadata, not a credential, and captures
  const c = freshCase('capture-max-tokens-ok');
  mkUserHome(c);
  withSkillsDir(c);
  const data = projectsManifest(c, {});
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(text(join(data, 'user/omp/agent/config.yml')).includes('maxTokens: 4096'));
});

test('capture: plain multiline credential literal refuses without leaking lines', () => {
  const line1 = `${FRAGS[0]} ${FRAGS[1]}`;
  const line2 = `${FRAGS[2]} 42`;
  const variants = [
    ['block', `model: glm\napiKey: |\n  ${line1}\n  ${line2}\nstrict: true\n`],
    ['continuation', `model: glm\napiKey:\n  ${line1}\n  ${line2}\nstrict: true\n`],
  ];
  for (const [name, config] of variants) {
    const c = freshCase(`capture-multiline-${name}`);
    mkUserHome(c, { config });
    withSkillsDir(c);
    const data = projectsManifest(c, {});
    const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
    refused(r, `multiline credential literal (${name}) must refuse`);
    const out = r.stdout + r.stderr;
    for (const f of FRAGS) assert(!out.includes(f), `${name}: literal line leaked into output: ${f}`);
    absent(join(data, 'user'));
  }
});

test('capture: skills junctions targeting home .omp/oauth refuse and never capture the marker', () => {
  const c = freshCase('capture-oauth-dual');
  // BOTH skills roots link to ~/.omp/oauth at once, so one link can never qualify the other.
  const oauth = join(c.home, '.omp', 'oauth');
  mkdirSync(oauth, { recursive: true });
  writeF(join(oauth, 'marker.txt'), 'neutral marker\n');
  mkdirSync(join(c.home, '.omp', 'agent'), { recursive: true });
  mkdirSync(join(c.home, '.agents'), { recursive: true });
  linkDir(oauth, join(c.home, '.omp', 'agent', 'skills'));
  linkDir(oauth, join(c.home, '.agents', 'skills'));
  mkUserHome(c); // mkdirSync(recursive) on the existing .agents/skills junction is a no-op
  const data = projectsManifest(c, {});
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  refused(r, 'skills junctions targeting ~/.omp/oauth must refuse');
  const out = r.stdout + r.stderr;
  assert(!/marker\.txt|neutral marker/.test(out), 'marker leaked into output');
  absent(join(data, 'user')); // marker bytes never captured anywhere
});

test('capture: empty external skill junction refuses', () => {
  const c = freshCase('capture-empty-external-skills');
  mkUserHome(c); // intentionally leaves .omp/agent/skills absent for the junction
  const external = join(c.dir, 'external-skills'); // outside the home entirely, empty
  mkdirSync(external, { recursive: true });
  linkDir(external, join(c.home, '.omp', 'agent', 'skills'));
  const data = projectsManifest(c, {});
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  refused(r, 'skills junction to an empty directory outside home must refuse');
  absent(join(data, 'user'));
});

test('capture: stale subtree junction cycle fails before an earlier changed config is written', () => {
  const c = freshCase('capture-cycle-before-write');
  mkUserHome(c);
  withSkillsDir(c);
  const data = projectsManifest(c, {});
  const captured = join(data, 'user', 'omp', 'agent', 'config.yml');
  writeF(captured, 'model: old-capture\napiKey: $HARBOR_TOKEN\n');
  // the machine config changed since that capture...
  writeF(join(c.home, '.omp', 'agent', 'config.yml'), 'model: glm\napiKey: $HARBOR_TOKEN\nchanged: true\n');
  // ...but a stale junction cycle now sits inside a skill subtree
  const a = join(c.home, '.agents', 'skills');
  linkDir(a, join(a, 'loop'));
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  refused(r, 'stale subtree junction cycle must fail the capture');
  assert.strictEqual(text(captured), 'model: old-capture\napiKey: $HARBOR_TOKEN\n',
    'earlier captured config must stay byte-identical when the capture refuses');
  assert(!/changed: true/.test(text(captured)), 'changed config was written despite the refusal');
});

test('capture: inert scalars stay inert, quoted or string-typed variants refuse', () => {
  // YAML: unquoted null/true/~, empty-with-comment, and numeric maxTokens are inert; JSON typed values too
  const c = freshCase('capture-inert-ok');
  mkUserHome(c, {
    config: 'apiKey: # note\npassword: null\nauthorization: ~\nsecret: true\nmaxTokens: 4096\n',
    mcp: '{"server":{"secret":null,"token":true,"maxTokens":4096}}\n',
  });
  withSkillsDir(c);
  const data = projectsManifest(c, {});
  let r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(text(join(data, 'user/omp/agent/config.yml')).includes('secret: true'), 'inert values must capture as-is');
  // Quoted inert spellings and Bearer null are literal credentials, not inert scalars.
  const yamlRefusals = [
    ['quoted-null', 'password: "null"'],
    ['quoted-true', "secret: 'true'"],
    ['bearer-null', 'Authorization: Bearer null'],
  ];
  for (const [name, line] of yamlRefusals) {
    const bad = freshCase(`capture-inert-${name}`);
    mkUserHome(bad, { config: `apiKey: $HARBOR_TOKEN\n${line}\n` });
    withSkillsDir(bad);
    const badData = projectsManifest(bad, {});
    r = runCli(bad, 'sync-user.mjs', ['--home', bad.home, '--data', badData]);
    refused(r, `YAML ${name} must refuse`);
    const out = r.stdout + r.stderr;
    assert(!/\b(null|true|Bearer)\b/.test(out), `YAML ${name}: literal value leaked into output:\n${out}`);
    absent(join(badData, 'user'));
  }
  // JSON string credentials, nested values, and malformed JSON must refuse.
  for (const [name, mcp] of [
    ['json-string-true', '{"server":{"secret":"true"}}\n'],
    ['json-bearer-null', '{"authorization":"Bearer null"}\n'],
    ['json-nested', '{"secret":{"inner":1}}\n'],
    ['json-invalid', '{"server":\n'],
  ]) {
    const bad = freshCase(`capture-inert-${name}`);
    mkUserHome(bad, { mcp });
    withSkillsDir(bad);
    const badData = projectsManifest(bad, {});
    r = runCli(bad, 'sync-user.mjs', ['--home', bad.home, '--data', badData]);
    refused(r, `JSON ${name} must refuse`);
    const out = r.stdout + r.stderr;
    assert(!/Bearer/.test(out), `JSON ${name}: literal value leaked into output:\n${out}`);
    absent(join(badData, 'user'));
  }
});

test('capture: stale link under data/user refuses before any write', () => {
  const c = freshCase('capture-stale-output');
  mkUserHome(withSkillsDir(c));
  const data = projectsManifest(c, {});
  const captured = join(data, 'user', 'omp', 'agent', 'config.yml');
  writeF(captured, 'model: old-capture\napiKey: $HARBOR_TOKEN\n');
  // a write WOULD happen (config changed), but a stale link sits anywhere under data/user
  writeF(join(c.home, '.omp', 'agent', 'config.yml'), 'model: glm\napiKey: $HARBOR_TOKEN\nchanged: true\n');
  const external = join(c.dir, 'elsewhere');
  mkdirSync(external, { recursive: true });
  linkDir(external, join(data, 'user', 'stale-link'));
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  refused(r, 'stale link under data/user must refuse before any write');
  assert.strictEqual(text(captured), 'model: old-capture\napiKey: $HARBOR_TOKEN\n',
    'prior snapshot must stay byte-identical');
  assert(!/changed: true/.test(text(captured)), 'changed config was written despite the refusal');
});

test('capture: dangling skill link refuses without snapshot writes', () => {
  const c = freshCase('capture-dangling-link');
  mkUserHome(c);
  withSkillsDir(c);
  linkDir(join(c.home, '.omp', 'missing-target'), join(c.home, '.omp', 'agent', 'skills', 'dangling'));
  const data = projectsManifest(c, {});
  const r = runCli(c, 'sync-user.mjs', ['--home', c.home, '--data', data]);
  refused(r, 'dangling skill link must refuse');
  absent(join(data, 'user'));
});

// -- user restore (install-user.mjs) --

const installFixture = c => {
  const home = join(c.dir, 'home-restore');
  mkdirSync(home, { recursive: true });
  writeF(join(c.dir, 'data', 'user', 'omp', 'agent', 'config.yml'), 'captured-value\n');
  writeF(join(c.dir, 'data', 'user', 'omp', 'agent', 'other.json'), '{}\n');
  return { home, data: join(c.dir, 'data'), cfg: join(home, '.omp', 'agent', 'config.yml'),
    args: ['--data', join(c.dir, 'data'), '--home', home, '--skip-plugins'] };
};

test('restore: fresh home installs exact bytes, idempotent, CRLF-equal stays, --skip-plugins works', () => {
  const c = freshCase('restore-valid');
  const { home, data, cfg, args } = installFixture(c);
  let r = runCli(c, 'install-user.mjs', args);
  assert.strictEqual(r.status, 0, r.stderr);
  sameBytes(join(data, 'user/omp/agent/config.yml'), cfg, 'restored bytes');
  r = runCli(c, 'install-user.mjs', args);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(!/[1-9]\d* installed/.test(r.stdout), `not idempotent: ${r.stdout}`);
  writeF(cfg, 'captured-value\r\n');
  r = runCli(c, 'install-user.mjs', args);
  assert.strictEqual(r.status, 0, r.stderr);
  assert(!/[1-9]\d* installed/.test(r.stdout), `CRLF churned: ${r.stdout}`);
  assert.strictEqual(text(cfg), 'captured-value\r\n', 'CRLF bytes rewritten');
});

test('restore: conflicting file refuses without --force, machine bytes intact', () => {
  const c = freshCase('restore-conflict');
  const { cfg, args } = installFixture(c);
  writeF(cfg, 'machine-value\n');
  refused(runCli(c, 'install-user.mjs', args), 'conflict must refuse without --force');
  assert.strictEqual(text(cfg), 'machine-value\n', 'machine file was touched');
});

test('restore: --force deliberately refreshes a conflicting file', () => {
  const c = freshCase('restore-force');
  const { cfg, args } = installFixture(c);
  writeF(cfg, 'machine-value\n');
  const r = runCli(c, 'install-user.mjs', ['--force', ...args]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(text(cfg), 'captured-value\n', '--force did not refresh');
});

test('restore: hardlinked destination refuses with and without --force, sentinel intact', () => {
  const c = freshCase('restore-hardlink');
  const { cfg, args } = installFixture(c);
  writeF(cfg, 'machine-value\n');
  const sentinel = join(c.out, 'sentinel.txt');
  linkSync(cfg, sentinel);
  refused(runCli(c, 'install-user.mjs', args), 'hardlinked destination must refuse');
  refused(runCli(c, 'install-user.mjs', ['--force', ...args]), 'hardlinked destination must refuse even with --force');
  assert.strictEqual(text(sentinel), 'machine-value\n', 'hardlink alias was overwritten');
});

test('restore: home .omp junction escaping home refuses, outside untouched', () => {
  const c = freshCase('restore-junction');
  const { home, args } = installFixture(c);
  const outside = join(c.out, 'homeoutside');
  mkdirSync(outside, { recursive: true });
  linkDir(outside, join(home, '.omp'));
  refused(runCli(c, 'install-user.mjs', args), 'destination junction outside home must refuse');
  absent(join(outside, 'agent'));
});

test('restore: user/ source junction outside the data dir refuses, outside untouched', () => {
  const c = freshCase('restore-src-junction');
  const home = join(c.dir, 'home-restore');
  mkdirSync(home, { recursive: true });
  const outside = join(c.out, 'useroutside');
  writeF(join(outside, 'omp', 'agent', 'config.yml'), 'outside-capture\n');
  mkdirSync(join(c.dir, 'data'), { recursive: true });
  linkDir(outside, join(c.dir, 'data', 'user'));
  const r = runCli(c, 'install-user.mjs', ['--data', join(c.dir, 'data'), '--home', home, '--skip-plugins']);
  refused(r, 'capture source junction escaping the data dir must refuse');
  absent(join(home, '.omp'));
  assert.strictEqual(text(join(outside, 'omp', 'agent', 'config.yml')), 'outside-capture\n', 'outside source modified');
});

test('restore: directory at destination refuses, nothing else installed', () => {
  const c = freshCase('restore-dest-dir');
  const { home, args } = installFixture(c);
  mkdirSync(join(home, '.omp', 'agent', 'config.yml'), { recursive: true });
  refused(runCli(c, 'install-user.mjs', args), 'directory at destination must refuse');
  absent(join(home, '.omp', 'agent', 'other.json')); // preflight: no partial restore
});

// ALAT-435: the Ready reports constants-composition bullet is pinned where the card
// puts it. The line directly after the tolerance bullet must be byte-equal to the
// card's Change text, and the corrected acceptance grep must print it. Nothing scans
// the rest of the document, so an unrelated section can neither fail nor satisfy the
// pin.
const CONSTANTS_BULLET = "- When the production path behind a flaky timing check exports timing constants (kill graces, hook holds, retry budgets), compose the check's operative bound from those exported constants with the scale and clamp stated, keep a measured control only as printed evidence at the assertion point, and give each window edge a fail-before test; a bound scaled from a measured control is an estimate, not a pinned quantity.";
const TOLERANCE_BULLET = "- A change that adds a tolerance, outlier allowance, or retry window to a flaky timing check states in its first commit every failure shape that the tolerance must still reject, and the quantity that separates each shape from the tolerated noise. When no single threshold separates the shapes from the noise, the check keys on the separating quantity (an absolute stall floor, a control-derived jitter bound), never on one flat cutoff, and pins each shape with a red-before test. ALAT-289 tuned one outlier threshold through three pre-merge send-backs (about 65 minutes of fix turns) before the two-piece stall ceiling max(controlWorst + bound, 500 ms) replaced it.";

// ALAT-439 send-back 1, blocker 4: the position pins search only the Ready reports
// section. If the tolerance, constants, and quoted-content bullets move together to
// another section, the whole-file search would still find them; the scoped search
// must not.
function readyReportsSection(lines) {
  const start = lines.indexOf('## Ready reports');
  assert.notEqual(start, -1, 'the Ready reports heading must exist in AGENTS.md');
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return lines.slice(start, end === -1 ? lines.length : end);
}

test('docs: constants-composition bullet follows the tolerance bullet with the card text', () => {
  const section = readyReportsSection(text(join(TOOL, 'AGENTS.md')).split('\n'));
  const anchor = section.findIndex(l => l === TOLERANCE_BULLET);
  assert.notEqual(anchor, -1, 'the complete tolerance bullet anchor must exist in the AGENTS.md Ready reports section');
  assert.strictEqual(section[anchor + 1], POLL_BULLET,
    'ALAT-441 places the poll-contract bullet directly after the tolerance bullet, byte-equal to its card Change text');
  assert.strictEqual(section[anchor + 3], CONSTANTS_BULLET,
    'the line after the evidence-clause bullet must be the constants-composition bullet, byte-equal to the card Change text');
});

test('docs: the corrected acceptance grep prints the constants-composition bullet', () => {
  assert.strictEqual(grepSentenceLine('exports timing constants'), CONSTANTS_BULLET,
    'grep -n "exports timing constants" AGENTS.md must print the bullet byte-equal');
});


// ALAT-441 send-back 1: the cross-project payload bullet must cite the record
// accurately (AGEN-328 and AGEN-329 rode one local:// archive the destination
// worker could not read, and send-back 3 reopened the blocker) and must keep a
// route for payloads larger than the card prompt cap.
const PAYLOAD_BULLET = "- When a card hands a file payload to a card in another board project, the filing turn ships bytes the receiving card can verify, never handoff prose: embed the payload as one archive in the card prompt with its sha256 and the exact unpack command when the archive fits the prompt, or pin the upstream source with a rebuild recipe that reproduces the payload and its sha256 when the archive exceeds the prompt cap. The card's acceptance starts with the unpack or rebuild and the sha256 verify before any gate: a payload held only as handoff prose leaves the receiving branch at its base and fails the pre-merge check, and a local:// path does not reach the receiving session (ALAT-288 send-back 1 blocker 1; AGEN-328 and AGEN-329 pinned the payload as local://archify-agentdata-payload.tar.gz, the destination worker could not read it, and send-back 3 reopened the blocker).";

function payloadBullet() {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const i = lines.findIndex(l => l === PAYLOAD_BULLET);
  assert.notEqual(i, -1, 'the complete cross-project payload bullet must exist in AGENTS.md');
  return { lines, i };
}

test('docs: the payload bullet cites the ALAT-288 record, not AGEN-329 as the fix', () => {
  const { lines, i } = payloadBullet();
  assert.ok(lines[i + 1].trim() === '' && lines[i + 2] === '## Merging changes',
    'the payload bullet must be the last bullet of the Ready reports section');
  const bullet = lines[i];
  assert.ok(!bullet.includes('fix AGEN-329'),
    'the payload bullet must not cite AGEN-329 as the fix: AGEN-328 and AGEN-329 rode one local:// archive the destination worker could not read, and send-back 3 reopened the blocker');
  assert.ok(bullet.includes('local://archify-agentdata-payload.tar.gz') && bullet.includes('send-back 3 reopened'),
    'the payload bullet must record the local:// miss and the reopened blocker');
});

test('docs: the payload bullet keeps a route for payloads larger than the prompt cap', () => {
  const { lines, i } = payloadBullet();
  const bullet = lines[i];
  assert.ok(bullet.includes('prompt cap') && bullet.includes('rebuild recipe'),
    'the payload bullet must permit a pinned upstream source plus a rebuild recipe that reproduces the payload for sha256 verification before the gates');
});

// ALAT-439: the Ready reports quoted-content pin bullet is pinned where the card
// puts it, mirroring the ALAT-435 pin. The line directly after the
// constants-composition bullet must be byte-equal to the card's Change text, and the
// card's acceptance grep must print it. Nothing scans the rest of the document, so an
// unrelated section can neither fail nor satisfy the pin.
const QUOTED_BULLET = "- When a card's Change text quotes content to add verbatim (a rule bullet, a message, a literal string), the first commit copies that content byte-for-byte and pins the full quoted text and the named position with chain-wired tests, and adds no mechanism that no card clause names.";

test('docs: quoted-content pin bullet follows the constants-composition bullet with the card text', () => {
  const section = readyReportsSection(text(join(TOOL, 'AGENTS.md')).split('\n'));
  const anchor = section.findIndex(l => l === CONSTANTS_BULLET);
  assert.notEqual(anchor, -1, 'the complete constants-composition bullet anchor must exist in the AGENTS.md Ready reports section');
  assert.strictEqual(section[anchor + 1], QUOTED_BULLET,
    'the line after the constants-composition bullet must be the quoted-content pin bullet, byte-equal to the card Change text');
});

test('docs: the acceptance grep prints the quoted-content pin bullet', () => {
  assert.strictEqual(grepSentenceLine('quotes content to add verbatim'), QUOTED_BULLET,
    'grep -n "quotes content to add verbatim" AGENTS.md must print the bullet byte-equal');
});

// ALAT-441: the Ready reports poll-contract bullet is pinned where the card puts
// it, mirroring the ALAT-435 pin. The line directly after the tolerance bullet must
// be byte-equal to the card's Change text, and the card's acceptance greps must
// print it. Nothing scans the rest of the document, so an unrelated section can
// neither fail nor satisfy the pin. The greps use the sibling found-and-printing
// shape; the section-scoped pin alone enforces the text, so a quote of either
// phrase in another section cannot fail them.
const POLL_BULLET = "- When a change adds a deadline-bounded poll or retry loop to a test, the first commit pins the poll's whole contract, not only its success path: the budget arms where the fetch is authorized, the deadline-met path passes under an injected delay, the deadline-exceeded path fails, and the boundary is pinned at equality with the stall injected per request; a chain-green run alone proves none of these.";

test('docs: poll-contract bullet follows the tolerance bullet with the card text', () => {
  const section = readyReportsSection(text(join(TOOL, 'AGENTS.md')).split('\n'));
  const anchor = section.findIndex(l => l === TOLERANCE_BULLET);
  assert.notEqual(anchor, -1, 'the complete tolerance bullet anchor must exist in the AGENTS.md Ready reports section');
  assert.strictEqual(section[anchor + 1], POLL_BULLET,
    'the line after the tolerance bullet must be the poll-contract bullet, byte-equal to the card Change text');
});

test('docs: the acceptance greps print the poll-contract bullet', () => {
  const poll = spawnSync('grep', ['-n', '-F', 'When a change adds a deadline-bounded poll or retry loop to a test', 'AGENTS.md'], { cwd: TOOL, encoding: 'utf8' });
  assert.strictEqual(poll.status, 0, `grep -n -F "When a change adds a deadline-bounded poll or retry loop to a test" AGENTS.md found nothing: ${poll.stderr}`);
  assert.ok(poll.stdout.includes(POLL_BULLET),
    'grep -n -F "When a change adds a deadline-bounded poll or retry loop to a test" AGENTS.md must print the bullet');
  const chain = spawnSync('grep', ['-n', '-F', 'a chain-green run alone proves none of these', 'AGENTS.md'], { cwd: TOOL, encoding: 'utf8' });
  assert.strictEqual(chain.status, 0, `grep -n -F "a chain-green run alone proves none of these" AGENTS.md found nothing: ${chain.stderr}`);
  assert.ok(chain.stdout.includes(POLL_BULLET),
    'grep -n -F "a chain-green run alone proves none of these" AGENTS.md must print the bullet');
});

// ALAT-460: the Ready reports evidence-clause bullet is pinned where the card puts
// it, mirroring the ALAT-435, ALAT-439, and ALAT-441 pins. The line directly after
// the poll-contract bullet must be byte-equal to the card's Change text, and the
// offsets hold poll +1, evidence +2, constants +3. Nothing scans the rest of the
// document, so an unrelated section can neither fail nor satisfy the pin. The
// card's acceptance greps are one-time report evidence, so no assertion runs them.
const EVIDENCE_BULLET = "- When a card clause asks the ready report to quote a command's output, that quote is one-time acceptance evidence: the report carries the output, the first commit adds no assertion over that output, and permanent enforcement exists only where the card names a test (ALAT-450).";

test('docs: evidence-clause bullet follows the poll-contract bullet with the card text', () => {
  const section = readyReportsSection(text(join(TOOL, 'AGENTS.md')).split('\n'));
  const anchor = section.findIndex(l => l === TOLERANCE_BULLET);
  assert.notEqual(anchor, -1, 'the complete tolerance bullet anchor must exist in the AGENTS.md Ready reports section');
  assert.strictEqual(section[anchor + 2], EVIDENCE_BULLET,
    'the line after the poll-contract bullet must be the evidence-clause bullet, byte-equal to the card Change text');
});

test('docs: the poll pin stays scoped when another section quotes its phrases', () => {
  const lines = [
    '# alate',
    '## Ready reports',
    POLL_BULLET,
    '## Another section',
    'An old report quoted: When a change adds a deadline-bounded poll or retry loop to a test',
    'and: a chain-green run alone proves none of these',
  ];
  const section = readyReportsSection(lines);
  assert.strictEqual(section.filter(l => l.includes('deadline-bounded poll or retry loop')).length, 1,
    'the scoped search counts the poll bullet once; the quote in another section stays outside the pin');
  assert.strictEqual(section.filter(l => l.includes('a chain-green run alone proves none of these')).length, 1,
    'the scoped search counts the closing phrase once; the quote in another section stays outside the pin');
});

test('docs: the position pins search only the Ready reports section', () => {
  const lines = [
    '# alate',
    '## Ready reports',
    '- An unrelated bullet stays in the section.',
    '## Merging changes',
    TOLERANCE_BULLET,
    CONSTANTS_BULLET,
    QUOTED_BULLET,
    '## Another section',
    '- A later bullet.',
  ];
  const section = readyReportsSection(lines);
  assert.strictEqual(section.findIndex(l => l === TOLERANCE_BULLET), -1,
    'the scoped search must not find the tolerance bullet outside Ready reports');
  assert.strictEqual(section.findIndex(l => l === CONSTANTS_BULLET), -1,
    'the scoped search must not find the constants bullet outside Ready reports');
});

// ALAT-453: the scope-fidelity bullet is pinned where the card puts it, mirroring
// the ALAT-435 and ALAT-439 pins. The line directly after the deviation bullet must
// be byte-equal to the card's Change text, and the acceptance grep must print it
// exactly once: the card's check is grep -F -c, and it prints 1. A second copy of
// the bullet anywhere in the document fails the count. Nothing scans the rest of the
// document, so an unrelated section can neither fail nor satisfy the pin.
const SCOPE_FIDELITY_BULLET = '- A first commit adds no guard, helper, or mechanism that no clause of the card or steer names. Leave it out, or ask the user before the first commit, and state the choice in the ready report.';
const DEVIATION_BULLET = "- A ready report states every deviation from the card or steer text, with the reason. The implementation ships the mechanism the card or steer names unless the ready report gives that reason. When a card's Fix text grades two mechanisms (minimal and preferred, for example a 'Better:' clause), ship the preferred one in the first commit. An acceptance section that names fewer cases does not permit the minimal mechanism.";

test('docs: scope-fidelity bullet follows the deviation bullet with the card text', () => {
  const section = readyReportsSection(text(join(TOOL, 'AGENTS.md')).split('\n'));
  const anchor = section.findIndex(l => l === DEVIATION_BULLET);
  assert.notEqual(anchor, -1, 'the complete deviation bullet anchor must exist in the AGENTS.md Ready reports section');
  assert.strictEqual(section[anchor + 1], SCOPE_FIDELITY_BULLET,
    'the line after the deviation bullet must be the scope-fidelity bullet, byte-equal to the card Change text');
});

test('docs: the acceptance grep prints the scope-fidelity bullet exactly once', () => {
  const r = spawnSync('grep', ['-F', '-c', '-e', SCOPE_FIDELITY_BULLET, 'AGENTS.md'], { cwd: TOOL, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `grep -F -c -e <scope-fidelity bullet> AGENTS.md found nothing: ${r.stderr}`);
  assert.strictEqual(r.stdout.trim(), '1',
    'the scope-fidelity bullet must appear exactly once in AGENTS.md: the acceptance command prints 1');
});

// ALAT-458: the mirror-the-pattern bullet is pinned where the card puts it, mirroring
// the section-scoped raw-byte pins (ALAT-435, ALAT-439, ALAT-448, ALAT-453, ALAT-455).
// The line directly after the scope-fidelity bullet must be byte-equal to the card's
// Change text, the anchor is the complete scope-fidelity bullet (send-back 1 blocker
// 1: a prefix anchor lets an earlier same-prefix bullet carry the pin), and the
// search runs only inside the Ready reports section. Nothing scans the rest of the
// document, so an unrelated section can neither fail nor satisfy the pin.
const MIRROR_BULLET = "- Mirror-the-pattern clause: when a Change text names an existing pin pattern to mirror, the first commit ships that pattern as plain fixtures — the section-scoped lookup, the content-proven anchor with raw-byte compare, the moved-position and byte-drift regressions, and the byte-equal acceptance grep that the precedent cases hold — and adds no helper, scan, or guard that no clause names; the anchor compares the complete bullet line byte-for-byte, and a prefix match such as startsWith is not content-proven because an earlier bullet sharing the prefix can carry the pin; the refusal regression runs the same section-scoped selection as the pin it guards — a refusal wired to its own lookup copy passes beside a weak pin; harden a fragile pin with more fixtures, never with new machinery.";

// The mirror pin's one section-scoped lookup, shared by every mirror case below:
// the file-backed adjacency pin and the prefix-refusal regression run this same
// selection, so a prefix match in the pin fails the fixture instead of passing
// beside it (send-back 1 blocker 1: a regression that keeps its own lookup copy
// cannot guard the file-backed pin).
const mirrorBulletAfter = lines => {
  const section = readyReportsSection(lines);
  const anchor = section.findIndex(l => l === SCOPE_FIDELITY_BULLET);
  return anchor === -1 ? undefined : section[anchor + 1];
};

test('docs: mirror-the-pattern bullet follows the no-unrequested-mechanism bullet with the card text', () => {
  const lineAfter = mirrorBulletAfter(text(join(TOOL, 'AGENTS.md')).split('\n'));
  assert.notEqual(lineAfter, undefined, 'the complete scope-fidelity bullet anchor must exist in the AGENTS.md Ready reports section');
  assert.strictEqual(lineAfter, MIRROR_BULLET,
    'the line after the scope-fidelity bullet must be the mirror-the-pattern bullet, byte-equal to the card Change text');
});

test('docs: the mirror-the-pattern pin anchors on the full scope-fidelity bullet', () => {
  const lineAfter = mirrorBulletAfter;
  const ok = ['# alate', '## Ready reports', SCOPE_FIDELITY_BULLET, MIRROR_BULLET, '## Merging changes'];
  assert.strictEqual(lineAfter(ok), MIRROR_BULLET,
    'the shipped anchor-and-bullet layout must still satisfy the pin');
  // Send-back 1 blocker 1: an earlier bullet that only shares the anchor prefix must
  // not carry the pin even with the bullet directly after it; a prefix lookup would
  // anchor there and still pass.
  const impostor = '- A first commit adds no guard, helper, or mechanism that no clause of the card or steer names, with extra wording drifted after the shared prefix';
  const hijacked = ['# alate', '## Ready reports', impostor, MIRROR_BULLET, SCOPE_FIDELITY_BULLET, '## Merging changes'];
  assert.strictEqual(lineAfter(hijacked), undefined,
    'the pin must not accept the bullet moved under a bullet that only shares the anchor prefix');
});

test('docs: the mirror-the-pattern pin compares the raw line bytes', () => {
  // A word drift changes the recorded card text: the section lines must reach the
  // adjacency compare unnormalized, so the byte-equal assert fails on the drift.
  const drifted = ['# alate', '## Ready reports', SCOPE_FIDELITY_BULLET,
    MIRROR_BULLET.replace('never with new machinery', 'never with new tooling'), '## Merging changes'];
  const driftedLine = mirrorBulletAfter(drifted);
  assert.strictEqual(driftedLine, drifted[3],
    'the section lookup must return the raw drifted line, so no collapse can hide a drift from the recorded sentence');
  assert.notEqual(driftedLine, MIRROR_BULLET, 'a drifted bullet must not byte-match the recorded card text');
  // A trailing space changes no words, so only a raw-byte compare can see it; a
  // helper that trimmed trailing whitespace would hide this loss of byte fidelity.
  const spaced = ['# alate', '## Ready reports', SCOPE_FIDELITY_BULLET, MIRROR_BULLET + ' ', '## Merging changes'];
  assert.strictEqual(mirrorBulletAfter(spaced), MIRROR_BULLET + ' ',
    'the section lookup must keep a trailing space in the returned bytes');
});

// ALAT-463: the anchor clause names the refusal shape at mechanism grade — the
// anchor compares the complete bullet line byte-for-byte, and a prefix match is
// not content-proven because an earlier bullet sharing the prefix can carry the
// pin. The fixture plants that shape against the pin's shared lookup
// (mirrorBulletAfter, the same selection the file-backed pin runs): a strict
// prefix sibling of the anchor sits before the real anchor with the mirror
// bullet directly after the sibling, so a prefix match in the pin fails this
// case instead of passing beside it.
test('docs: the mirror pin refuses an earlier bullet that only shares the anchor prefix', () => {
  const prefix = SCOPE_FIDELITY_BULLET.slice(0, SCOPE_FIDELITY_BULLET.indexOf(' Leave it out'));
  const sibling = prefix + ' with drifted tail wording after the shared prefix';
  assert.ok(SCOPE_FIDELITY_BULLET.startsWith(prefix), 'the fixture prefix must be a strict prefix of the anchor');
  assert.notEqual(sibling, SCOPE_FIDELITY_BULLET, 'the prefix sibling must not byte-equal the anchor');
  const hijacked = ['# alate', '## Ready reports', sibling, MIRROR_BULLET, SCOPE_FIDELITY_BULLET, '## Merging changes'];
  assert.strictEqual(mirrorBulletAfter(hijacked), undefined,
    'the file-backed pin must not bind through a sibling that only shares the anchor prefix');
  const section = readyReportsSection(hijacked);
  const prefixAnchor = section.findIndex(l => l.startsWith(prefix));
  assert.notEqual(prefixAnchor, section.indexOf(SCOPE_FIDELITY_BULLET),
    'the prefix lookup and the pin lookup must disagree on this fixture');
  assert.strictEqual(section[prefixAnchor + 1], MIRROR_BULLET,
    'a prefix match would carry the pin: the sibling must sit before the real anchor, keeping this refusal shape live');
});

// ALAT-465: the bullet's refusal-binding clause is pinned where the card puts it —
// inside the Mirror-the-pattern bullet, before its final sentence, byte-for-byte,
// through the same shared mirrorBulletAfter selection. The position pin asserts the
// head, clause, and tail join to the complete line, so moving the clause or drifting
// a word inside it fails; the drift regression proves a clause drift stays visible
// to the byte-equal compare.
const REFUSAL_CLAUSE = "the refusal regression runs the same section-scoped selection as the pin it guards — a refusal wired to its own lookup copy passes beside a weak pin;";
const MIRROR_HEAD = "- Mirror-the-pattern clause: when a Change text names an existing pin pattern to mirror, the first commit ships that pattern as plain fixtures — the section-scoped lookup, the content-proven anchor with raw-byte compare, the moved-position and byte-drift regressions, and the byte-equal acceptance grep that the precedent cases hold — and adds no helper, scan, or guard that no clause names; the anchor compares the complete bullet line byte-for-byte, and a prefix match such as startsWith is not content-proven because an earlier bullet sharing the prefix can carry the pin; ";
const MIRROR_TAIL = " harden a fragile pin with more fixtures, never with new machinery.";

test('docs: the mirror-the-pattern bullet carries the refusal-binding clause byte-for-byte', () => {
  const lineAfter = mirrorBulletAfter(text(join(TOOL, 'AGENTS.md')).split('\n'));
  assert.notEqual(lineAfter, undefined, 'the complete scope-fidelity bullet anchor must exist in the AGENTS.md Ready reports section');
  assert.strictEqual(lineAfter, MIRROR_HEAD + REFUSAL_CLAUSE + MIRROR_TAIL,
    'the refusal-binding clause must sit before the final sentence with the rest of the bullet byte-identical');
});

test('docs: the mirror pin sees a byte drift inside the refusal-binding clause', () => {
  const drifted = ['# alate', '## Ready reports', SCOPE_FIDELITY_BULLET,
    MIRROR_BULLET.replace('passes beside a weak pin', 'passes beside the weak pin'), '## Merging changes'];
  const driftedLine = mirrorBulletAfter(drifted);
  assert.strictEqual(driftedLine, drifted[3],
    'the shared selection must return the raw drifted line so the byte-equal compare sees a clause drift');
  assert.notEqual(driftedLine, MIRROR_BULLET, 'a drifted clause must not byte-match the recorded bullet');
  assert.ok(!driftedLine.includes(REFUSAL_CLAUSE),
    'the drift must land inside the clause so this regression exercises its bytes');
});

// ALAT-451 send-back 3: a directory match runs only when the test's use of the
// directory reaches the changed file. Blind over-selection ("every selection
// runs") still ran architecture.test.mjs for a nested example skill that
// sync.mjs never reads. The check-the-use rule drops that false positive while
// keeping round 1's finds (crlf.test.mjs walks every shipped file; sync.mjs
// reads the data root's rule Markdown) and failing safe: an unclear use runs.
const DOCS_ONLY_RULE = 'A diff that changes only `.md` files runs the standalone tests that read a changed file, and no others. To find them, search the `*.test.mjs` files for the file name and for the name of each directory above it. A name match runs. For a directory match, read how the test uses that directory before the match runs: run the match when that use reaches the changed file, and run it when the use is unclear — a recursive walk reaches every file, while sync.mjs reads rule Markdown at the data root only. It takes no gate slot. The report names the command that proved the docs-only diff, and the tests.';
const OTHER_DIFFS_SENTENCE = 'Each other diff runs the full chain as today';
const CI_SENTENCE = 'CI still runs the full chain for each push';

const norm = s => s.replace(/\s+/g, ' ');

function findSection(lines, headingPrefix) {
  const start = lines.findIndex(l => l.startsWith(headingPrefix));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return { start, end: end === -1 ? lines.length : end };
}

function findStep(lines, stepPrefix, nextStepPrefix) {
  const start = lines.findIndex(l => l.startsWith(stepPrefix));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith(nextStepPrefix));
  return { start, end: end === -1 ? lines.length : end };
}

const sliceText = (lines, range) => (range === null ? '' : norm(lines.slice(range.start, range.end).join(' ')));
const ruleIn = (lines, range) => sliceText(lines, range).includes(DOCS_ONLY_RULE);
const copyIsComplete = (lines, range) => {
  const t = sliceText(lines, range);
  return ruleIn(lines, range) && t.includes(OTHER_DIFFS_SENTENCE) && t.includes(CI_SENTENCE);
};

test('docs: the docs-only rule discovery covers directories in both copies', () => {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const commands = findSection(lines, '## Commands');
  const step4 = findStep(lines, '4. Re-run the full verified chain', '5. ');
  assert.notEqual(commands, null, 'the Commands heading must exist in AGENTS.md');
  assert.notEqual(step4, null, 'the step 4 line must exist in AGENTS.md');
  assert.ok(ruleIn(lines, commands), 'the Commands copy must carry the complete docs-only rule, discovery included');
  assert.ok(ruleIn(lines, step4), 'the step 4 copy must carry the complete docs-only rule, discovery included');
});

test('docs: the docs-only discovery runs only matches that read the changed file', () => {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const commands = findSection(lines, '## Commands');
  const step4 = findStep(lines, '4. Re-run the full verified chain', '5. ');
  assert.notEqual(commands, null, 'the Commands heading must exist in AGENTS.md');
  assert.notEqual(step4, null, 'the step 4 line must exist in AGENTS.md');
  // Send-back 3 blockers 7-8: a directory match runs only when the test's use
  // of the directory reaches the changed file. The blind over-selection
  // ("every selection runs") ran architecture.test.mjs for a nested example
  // skill that sync.mjs never reads.
  for (const [name, range] of [['Commands', commands], ['step 4', step4]]) {
    const t = sliceText(lines, range);
    assert.ok(!t.includes('every selection runs'),
      `the ${name} copy must not run selections without a read check`);
    assert.ok(!t.includes('reads every file in it'),
      `the ${name} copy must not treat a directory match as proof of a read`);
    assert.ok(t.includes('A name match runs.'),
      `the ${name} copy must run a name match without a check`);
    assert.ok(t.includes('when that use reaches the changed file'),
      `the ${name} copy must key a directory match on its use reaching the changed file`);
    assert.ok(t.includes('when the use is unclear'),
      `the ${name} copy must keep the fail-safe unclear-match run`);
  }
});

test('docs: the docs-only rule copies sit in Commands and in step 4 only', () => {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const full = norm(lines.join(' '));
  let count = 0;
  for (let at = full.indexOf(DOCS_ONLY_RULE); at !== -1; at = full.indexOf(DOCS_ONLY_RULE, at + 1)) count++;
  assert.strictEqual(count, 2, 'the docs-only rule must appear exactly twice: Commands and step 4');
  const commands = findSection(lines, '## Commands');
  const step4 = findStep(lines, '4. Re-run the full verified chain', '5. ');
  assert.notEqual(commands, null, 'the Commands heading must exist in AGENTS.md');
  assert.notEqual(step4, null, 'the step 4 line must exist in AGENTS.md');
  assert.ok(ruleIn(lines, commands), 'the Commands section must hold a docs-only copy');
  assert.ok(ruleIn(lines, step4), 'step 4 must hold a docs-only copy');
});

test('docs: each docs-only copy keeps the other-diffs and CI sentences', () => {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const commands = findSection(lines, '## Commands');
  const step4 = findStep(lines, '4. Re-run the full verified chain', '5. ');
  assert.notEqual(commands, null, 'the Commands heading must exist in AGENTS.md');
  assert.notEqual(step4, null, 'the step 4 line must exist in AGENTS.md');
  assert.ok(copyIsComplete(lines, commands), 'the Commands copy must keep the other-diffs and CI sentences');
  assert.ok(copyIsComplete(lines, step4), 'the step 4 copy must keep the other-diffs and CI sentences');
});

test('docs: the docs-only pins reject misplaced or partial copies', () => {
  const ruleLine = norm(DOCS_ONLY_RULE);
  const step4Line = '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.';
  const step5Line = '5. Report integrated.';
  // Send-back 1 blocker 3 shape: the Commands copy parked under another heading.
  const inAcceptance = ['# alate', '## Commands', 'Unrelated commands text.', '## Acceptance decisions', ruleLine,
    '## Merging changes', step4Line, `${ruleLine} ${OTHER_DIFFS_SENTENCE}. ${CI_SENTENCE}.`, step5Line];
  assert.strictEqual(ruleIn(inAcceptance, findSection(inAcceptance, '## Commands')), false,
    'the Commands pin must not accept a copy parked under Acceptance decisions');
  assert.strictEqual(ruleIn(inAcceptance, findStep(inAcceptance, step4Line, '5. ')), true,
    'the step 4 pin still finds its copy in the same layout');
  // Send-back 1 blocker 4 shape: the step 4 copy moved below step 5.
  const inStep5 = ['# alate', '## Commands', `${ruleLine} ${OTHER_DIFFS_SENTENCE}. ${CI_SENTENCE}.`, '## Merging changes', step4Line, step5Line, ruleLine];
  assert.strictEqual(ruleIn(inStep5, findStep(inStep5, step4Line, '5. ')), false,
    'the step 4 pin must not accept a copy parked in step 5');
  assert.strictEqual(ruleIn(inStep5, findSection(inStep5, '## Commands')), true,
    'the Commands pin still finds its copy in the same layout');
  // Send-back 1 blocker 5 shape: a copy without the other-diffs sentence. The
  // copy keeps the CI sentence (finding 9), so only the other-diffs check can
  // fail this fixture; with both sentences missing, the CI check masked the
  // other-diffs check's absence.
  const partial = ['# alate', '## Commands', `${ruleLine} ${CI_SENTENCE}.`, '## Merging changes', step4Line,
    `${ruleLine} ${OTHER_DIFFS_SENTENCE}. ${CI_SENTENCE}.`, step5Line];
  assert.strictEqual(copyIsComplete(partial, findSection(partial, '## Commands')), false,
    'a copy without the other-diffs sentence must fail');
  assert.strictEqual(copyIsComplete(partial, findStep(partial, step4Line, '5. ')), true,
    'the complete step 4 copy still passes');
  // Send-back 1 blocker 6 shape: a copy that lets CI skip the full chain.
  const ciSkips = ['# alate', '## Commands', `${ruleLine} ${OTHER_DIFFS_SENTENCE}. CI skips the full chain for each push.`,
    '## Merging changes', step4Line, `${ruleLine} ${OTHER_DIFFS_SENTENCE}. ${CI_SENTENCE}.`, step5Line];
  assert.strictEqual(copyIsComplete(ciSkips, findSection(ciSkips, '## Commands')), false,
    'a copy whose CI sentence skips the chain must fail');
  assert.strictEqual(copyIsComplete(ciSkips, findStep(ciSkips, step4Line, '5. ')), true,
    'the complete step 4 copy still passes');
});

// ALAT-455: the operator-approved rule-text reduced-gate class is recorded beside the
// docs-only rule in both copies (Commands and Merging changes step 4), mirroring the
// section-scoped raw-byte pins above. The sentence sits on its own line directly after
// the docs-only rule's last line ("docs-only diff, and the tests."), so the pin names
// the next line and compares raw bytes per copy, and the acceptance grep prints both.
const DOCS_ONLY_TAIL = 'docs-only diff, and the tests.';
const RULE_TEXT_CLASS = 'A diff whose non-`.md` changes are only the pin tests that read the changed rule text runs the standalone tests that read the changed files, plus the tree-wide sanity gates `node zero-deps.test.mjs`, `node crlf.test.mjs`, and `node sync.mjs "$(mktemp -d)" --data examples/data`. It takes no gate slot, and CI still runs the full chain after the push. The report names the commands that proved the rule-text diff, and the tests.';

// ALAT-455 send-back 1: the lookups scope themselves. The Commands lookup matches the
// exact heading line, so a prefix heading such as "## Commands examples" cannot carry
// the pin, and the step 4 lookup searches only inside the Merging changes section, so
// a "4. Re-run" decoy under another heading cannot satisfy it.
function commandsSectionRange(lines) {
  const start = lines.indexOf('## Commands');
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return { start, end: end === -1 ? lines.length : end };
}

function mergingChangesRange(lines) {
  const start = lines.indexOf('## Merging changes');
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return { start, end: end === -1 ? lines.length : end };
}

function mergingStep4Range(lines) {
  const section = mergingChangesRange(lines);
  if (section === null) return null;
  const start = lines.findIndex((l, i) => i >= section.start && i < section.end && l.startsWith('4. Re-run the full verified chain'));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && i < section.end && /^\d+\. /.test(l));
  return { start, end: end === -1 ? section.end : end };
}

// Returns the raw AGENTS.md line after the docs-only rule's last line inside the
// range, so the caller compares bytes; undefined otherwise. The anchor is the rule
// itself, not the first line with the tail suffix: the text through the candidate
// line must contain the complete normalized docs-only rule and end with it, so an
// unrelated line that only carries the suffix cannot satisfy the pin.
function ruleClassLine(lines, range) {
  if (range === null) return undefined;
  const ruleEnd = norm(DOCS_ONLY_RULE);
  for (let i = range.start; i < range.end; i++) {
    if (!lines[i].trim().endsWith(DOCS_ONLY_TAIL)) continue;
    if (norm(lines.slice(range.start, i + 1).join(' ')).endsWith(ruleEnd)) return lines[i + 1];
  }
  return undefined;
}

test('docs: the rule-text class sentence follows the docs-only rule in the Commands copy', () => {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const commands = commandsSectionRange(lines);
  assert.notEqual(commands, null, 'the Commands heading must exist in AGENTS.md');
  assert.strictEqual(ruleClassLine(lines, commands), `  ${RULE_TEXT_CLASS}`,
    'the line after the Commands docs-only rule must be the rule-text class sentence, byte-equal at the section indent');
});

test('docs: the rule-text class sentence follows the docs-only rule in the step 4 copy', () => {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const step4 = mergingStep4Range(lines);
  assert.notEqual(step4, null, 'the step 4 line must exist in AGENTS.md');
  assert.strictEqual(ruleClassLine(lines, step4), `   ${RULE_TEXT_CLASS}`,
    'the line after the step 4 docs-only rule must be the rule-text class sentence, byte-equal at the step indent');
});

test('docs: the rule-text class wording is identical in both copies', () => {
  const lines = text(join(TOOL, 'AGENTS.md')).split('\n');
  const commands = commandsSectionRange(lines);
  const step4 = mergingStep4Range(lines);
  const inCommands = ruleClassLine(lines, commands);
  const inStep4 = ruleClassLine(lines, step4);
  assert.ok(inCommands !== undefined && inStep4 !== undefined, 'both copies must carry the rule-text class sentence');
  assert.strictEqual(inCommands.trim(), inStep4.trim(),
    'the two copies of the rule-text class sentence must be worded identically');
});

test('docs: the acceptance grep prints the rule-text class sentence in both copies', () => {
  const r = spawnSync('grep', ['-n', 'tree-wide sanity gates', 'AGENTS.md'], { cwd: TOOL, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `grep -n "tree-wide sanity gates" AGENTS.md found nothing: ${r.stderr}`);
  const printed = r.stdout.split('\n').filter(l => l.trim() !== '').map(l => l.replace(/^\d+:/, '').trim());
  assert.strictEqual(printed.length, 2,
    'grep -n "tree-wide sanity gates" AGENTS.md must print exactly two lines: one copy per section');
  assert.strictEqual(printed[0], RULE_TEXT_CLASS, 'the Commands grep line must be byte-equal to the rule-text class sentence');
  assert.strictEqual(printed[1], RULE_TEXT_CLASS, 'the step 4 grep line must be byte-equal to the rule-text class sentence');
});

// ALAT-455 send-back 1 regressions: each refusal names the scoping that produces it,
// and each moved fixture carries the anchor (the docs-only rule) next to the sentence,
// so a boundary leak cannot pass as a missing anchor.
test('docs: the rule-text class pin searches only the rule copies', () => {
  const ruleLine = `  ${DOCS_ONLY_RULE}`;
  // The anchor and the class sentence moved together under Acceptance decisions must
  // not satisfy the Commands-scoped pin, while staying findable where they sit.
  const moved = ['# alate', '## Commands', 'Unrelated commands text.',
    '## Acceptance decisions', ruleLine, `  ${RULE_TEXT_CLASS}`, '## Merging changes'];
  const acceptance = { start: moved.indexOf('## Acceptance decisions'), end: moved.indexOf('## Merging changes') };
  assert.strictEqual(ruleClassLine(moved, acceptance), `  ${RULE_TEXT_CLASS}`,
    'the moved anchor and sentence must be intact and findable where they sit');
  assert.strictEqual(ruleClassLine(moved, commandsSectionRange(moved)), undefined,
    'the Commands pin must not accept the anchor and sentence moved under another heading');
  // The anchor and the class sentence parked in step 5 must not satisfy the
  // step-4-scoped pin, while staying findable inside step 5.
  const inStep5 = ['# alate', '## Merging changes',
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
    '5. Report integrated.', `   ${DOCS_ONLY_RULE}`, `   ${RULE_TEXT_CLASS}`];
  const step5 = { start: inStep5.findIndex(l => l.startsWith('5. ')), end: inStep5.length };
  assert.strictEqual(ruleClassLine(inStep5, step5), `   ${RULE_TEXT_CLASS}`,
    'the parked anchor and sentence must be intact and findable inside step 5');
  assert.strictEqual(ruleClassLine(inStep5, mergingStep4Range(inStep5)), undefined,
    'the step 4 pin must not accept the anchor and sentence parked in step 5');
});

test('docs: the step 4 pin searches only the Merging changes section', () => {
  const decoy = ['# alate', '## Decoys',
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
    `   ${DOCS_ONLY_RULE}`, `   ${RULE_TEXT_CLASS}`,
    '## Merging changes',
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
    '5. Report integrated.'];
  assert.strictEqual(ruleClassLine(decoy, mergingStep4Range(decoy)), undefined,
    'the step 4 pin must not accept a rule copy parked under another heading');
});

test('docs: the Commands pin matches the Commands heading exactly', () => {
  const prefixHeading = ['# alate', '## Commands examples',
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
    `  ${DOCS_ONLY_RULE}`, `  ${RULE_TEXT_CLASS}`, '## Merging changes'];
  assert.strictEqual(commandsSectionRange(prefixHeading), null,
    'the Commands lookup must not match a heading prefix such as "## Commands examples"');
});

test('docs: the rule-text class pin anchors on the docs-only rule, not the first suffix', () => {
  const lines = ['# alate', '## Commands',
    'Unrelated prose names the docs-only diff, and the tests.', 'More unrelated text.',
    `  ${DOCS_ONLY_RULE}`, `  ${RULE_TEXT_CLASS}`, '## Merging changes'];
  assert.strictEqual(ruleClassLine(lines, commandsSectionRange(lines)), `  ${RULE_TEXT_CLASS}`,
    'the pin must skip an unrelated line that only carries the tail suffix and anchor on the docs-only rule');
});

test('docs: the rule-text class pin compares the raw line bytes', () => {
  const drifted = RULE_TEXT_CLASS.replace('full chain after the push', 'full chain after each push');
  const spaced = ['# alate', '## Commands', `  ${DOCS_ONLY_RULE}`, `  ${drifted}`, '## Merging changes'];
  assert.strictEqual(ruleClassLine(spaced, commandsSectionRange(spaced)), `  ${drifted}`,
    'the pin must return the raw line bytes unchanged, so no collapse can hide a drift from the recorded sentence');
  // A trailing space changes no words, so only a raw-byte compare can see it; a
  // helper that trims trailing whitespace would hide this loss of byte fidelity.
  const trailing = ['# alate', '## Commands', `  ${DOCS_ONLY_RULE}`, `  ${RULE_TEXT_CLASS} `, '## Merging changes'];
  assert.strictEqual(ruleClassLine(trailing, commandsSectionRange(trailing)), `  ${RULE_TEXT_CLASS} `,
    'the pin must keep a trailing space in the returned bytes, so a whitespace-stripping helper cannot hide that loss');
});

// ALAT-448: the provider-error gate-slot recovery sentence is pinned where the card
// puts it, mirroring the section-scoped ALAT-439 pin. The search is scoped to step 3,
// so a move of the anchor and the sentence together into another step cannot satisfy
// the pin. The anchor sentence "report needs_you and end the turn without starting
// other work." is hard-wrapped; ANCHOR_TAIL ends its last line, so the pin names the
// next line and compares its raw bytes against the card's Change text.
const ANCHOR_TAIL = 'other work.';
const SLOT_SENTENCE = "After a provider error ends a turn, treat any gate-slot reservation as lost: the restart calls gate_slot acquire again and reports the GATE_SLOT_WAIT marker only from a reservation that this turn's own acquire holds.";

function mergingChangesSection(lines) {
  const start = lines.indexOf('## Merging changes');
  assert.notEqual(start, -1, 'the Merging changes heading must exist in AGENTS.md');
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return lines.slice(start, end === -1 ? lines.length : end);
}

function mergingStep3(lines) {
  const section = mergingChangesSection(lines);
  const start = section.findIndex(l => /^3\. /.test(l));
  assert.notEqual(start, -1, 'step 3 of the Merging changes section must exist in AGENTS.md');
  const end = section.findIndex((l, i) => i > start && /^\d+\. /.test(l));
  return section.slice(start, end === -1 ? section.length : end);
}

// Returns the raw AGENTS.md line after the step-3 anchor sentence's last line, so the
// caller compares bytes; undefined when step 3 holds no anchor tail. The anchor is
// the complete hard-wrapped sentence (send-back 1 blocker 1 sibling: the accumulated
// text through the candidate line must end with it), not the first line with the tail.
const STEP3_ANCHOR = 'report needs_you and end the turn without starting other work.';
function step3Sentence(lines) {
  const step3 = mergingStep3(lines);
  const anchorText = norm(STEP3_ANCHOR);
  for (let i = 0; i < step3.length; i++) {
    if (!step3[i].trim().endsWith(ANCHOR_TAIL)) continue;
    if (norm(step3.slice(0, i + 1).join(' ')).endsWith(anchorText)) return step3[i + 1];
  }
  return undefined;
}

test('docs: the provider-error slot sentence follows the step-3 anchor with the card text', () => {
  const line = step3Sentence(text(join(TOOL, 'AGENTS.md')).split('\n'));
  assert.strictEqual(line, `   ${SLOT_SENTENCE}`,
    'the line after the step-3 anchor sentence must be the provider-error gate-slot recovery sentence, byte-equal to the card Change text');
});

test('docs: the acceptance grep prints the provider-error slot sentence', () => {
  assert.strictEqual(grepSentenceLine('gate-slot reservation as lost'), SLOT_SENTENCE,
    'grep -n "gate-slot reservation as lost" AGENTS.md must print the sentence byte-equal');
});

// ALAT-448 send-back 1, blocker 1: the anchor and the sentence moved together into
// step 4 must not satisfy the step-3-scoped pin.
test('docs: the position pin searches only step 3 of Merging changes', () => {
  const moved = [
    '# alate',
    '## Merging changes',
    '1. In the card worktree, run git fetch origin, then rebase the branch onto origin/main.',
    '2. Resolve conflicts keeping both intents.',
    '3. Finish all local work before joining the gate-slot queue.',
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
    '   returns the GATE_SLOT_WAIT marker, report needs_you and end the turn without starting',
    `   ${ANCHOR_TAIL}`,
    `   ${SLOT_SENTENCE}`,
    '5. Report integrated.',
  ];
  assert.strictEqual(step3Sentence(moved), undefined,
    'the pin must not accept the anchor and sentence moved together into step 4');
});

// Send-back 1 blocker 1 sibling: an earlier step-3 line that only carries the tail
// must not carry the pin; the anchor is the complete hard-wrapped sentence, and the
// real anchor stays findable in the same layout.
test('docs: the step 3 pin anchors on the complete anchor sentence, not the first tail', () => {
  const hijack = [
    '# alate',
    '## Merging changes',
    '3. Finish all local work before joining the gate-slot queue.',
    '   An earlier sentence ends with other work.',
    '   returns the GATE_SLOT_WAIT marker, report needs_you and end the turn without starting',
    `   ${ANCHOR_TAIL}`,
    `   ${SLOT_SENTENCE}`,
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
  ];
  assert.strictEqual(step3Sentence(hijack), `   ${SLOT_SENTENCE}`,
    'the pin must skip an earlier line that only carries the tail and anchor on the complete sentence');
  const tailOnly = [
    '# alate',
    '## Merging changes',
    '3. Finish all local work before joining the gate-slot queue.',
    '   An earlier sentence ends with other work.',
    '   Some later prose that does not carry the tail.',
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
  ];
  assert.strictEqual(step3Sentence(tailOnly), undefined,
    'a step-3 line that only carries the tail must not satisfy the pin');
});

// ALAT-448 send-back 1, blocker 2: the pin must see raw line bytes, so a sentence
// whose bytes differ from the card's Change text cannot satisfy it even when a
// collapsed or prefix comparison would accept the drift.
test('docs: the sentence pin compares the raw line bytes', () => {
  const drifted = SLOT_SENTENCE.replace(/holds\.$/, 'holds...');
  const spaced = [
    '# alate',
    '## Merging changes',
    '3. Finish all local work before joining the gate-slot queue.',
    '   returns the GATE_SLOT_WAIT marker, report needs_you and end the turn without starting',
    `   ${ANCHOR_TAIL}`,
    `   ${drifted}`,
    '4. Re-run the full verified chain from Commands on the rebased branch; it must pass.',
  ];
  assert.strictEqual(step3Sentence(spaced), `   ${drifted}`,
    'the pin must return the raw line bytes unchanged, so no collapse can hide a drift from the card Change text');
});

// ---- harness --------------------------------------------------------------

let failed = 0;
for (const { name, fn } of cases) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}\n     ${String(err.message).split('\n').join('\n     ')}`);
  }
}
console.log(failed ? `\n${failed} of ${cases.length} cases FAILED` : `\nall ${cases.length} cases passed`);
process.exitCode = failed ? 1 : 0;
