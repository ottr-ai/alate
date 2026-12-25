// Self-check for the canonical-form helpers (specs/canonical-form.md):
// node lib/canonical.test.mjs
// Hermetic: every fixture lives in a temp dir; nothing outside it is read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAPTURE_ROOTS, CRLF_SUFFIXES, canonicalizeBytes, forAll, forTarget, indexExecPaths, isBinaryBytes, parseIndexExec, renderForTarget, resolveExecPaths, writeFileInside } from './data.mjs';
import { renderToolsJson, resolveBundlePlan } from './bundles.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'alate-canonical-test-'));
/**
 * Asserts fn throws an Error whose message holds needle.
 * @param {() => unknown} fn @param {string} needle @returns {void}
 */
const throws = (fn, needle) => assert.throws(fn, /** @param {unknown} err */ err => err instanceof Error && err.message.includes(needle));
// Bytes of a text fixture. The zero-deps gate reads a Buffer.from call whose
// argument is a quoted literal as a module specifier, so the tests route
// every literal through this helper.
/** @param {string} text @returns {Buffer} */
const bytes = text => Buffer.from(text);
/** @param {number} mode The mode a created file lands on under the current umask. */
const modeUnderUmask = mode => mode & ~process.umask();

try {
  // CRLF_SUFFIXES pins the contract the .gitattributes ruleset mirrors
  // (`*.cmd text eol=crlf`, `*.bat text eol=crlf`); keep in sync.
  assert.deepEqual(CRLF_SUFFIXES, ['.cmd', '.bat']);

  // isBinaryBytes: git's heuristic, a NUL byte in the first 8000 bytes.
  assert.equal(isBinaryBytes(bytes('\0')), true, 'NUL at 0 is binary');
  const late = Buffer.alloc(8001, 0x41);
  late[7999] = 0;
  assert.equal(isBinaryBytes(late), true, 'NUL at 7999 is binary');
  const edge = Buffer.alloc(8001, 0x41);
  edge[8000] = 0;
  assert.equal(isBinaryBytes(edge), false, 'NUL at 8000 is past the window');
  assert.equal(isBinaryBytes(bytes('plain text\n')), false);

  // canonicalizeBytes: CRLF -> LF only, a lone CR stays, binary passes through.
  const crlf = canonicalizeBytes('x.txt', bytes('a\r\nb\r\nc'));
  assert.equal(crlf.changed, true);
  assert.ok(crlf.bytes.equals(bytes('a\nb\nc')));
  const lone = canonicalizeBytes('x.txt', bytes('a\nb\rc\n'));
  assert.equal(lone.changed, false);
  assert.ok(lone.bytes.equals(bytes('a\nb\rc\n')), 'a lone CR stays (git parity)');
  const lf = canonicalizeBytes('x.txt', bytes('a\nb\n'));
  assert.equal(lf.changed, false);
  const bin = canonicalizeBytes('x.bin', bytes('bin\0ary\r\ntext'));
  assert.equal(bin.changed, false);
  assert.ok(bin.bytes.equals(bytes('bin\0ary\r\ntext')), 'binary passes through byte for byte');
  const input = bytes('a\r\nb');
  canonicalizeBytes('x.txt', input);
  assert.ok(input.equals(bytes('a\r\nb')), 'canonicalizeBytes never mutates the input');

  // renderForTarget: CRLF for .cmd/.bat (suffix test is case-insensitive), LF for
  // other text, binary passthrough, and a lone CR stays everywhere.
  assert.ok(renderForTarget('x.txt', bytes('a\r\nb\n')).equals(bytes('a\nb\n')));
  assert.ok(renderForTarget('run.cmd', bytes('a\nb\r\n')).equals(bytes('a\r\nb\r\n')));
  assert.ok(renderForTarget('RUN.CMD', bytes('a\nb')).equals(bytes('a\r\nb')), 'a trailing line without LF stays bare');
  assert.ok(renderForTarget('x.BAT', bytes('a\n')).equals(bytes('a\r\n')));
  assert.ok(renderForTarget('x.txt', bytes('a\rb\n')).equals(bytes('a\rb\n')));
  assert.ok(renderForTarget('x.bin', bytes('a\0b\r\n')).equals(bytes('a\0b\r\n')), 'binary renders untouched');
  assert.ok(renderForTarget('x.cmd', bytes('a\rb\n')).equals(bytes('a\rb\r\n')), 'a lone CR stays in a CRLF render');

  // Properties over generated names (built from CRLF_SUFFIXES) and byte strings:
  // the install render is idempotent, and canonicalizing the rendered bytes returns
  // the canonical form of the source — the two directions stay inverse for text.
  forAll((rand, size) => {
    const suffix = CRLF_SUFFIXES[Math.floor(rand() * CRLF_SUFFIXES.length)];
    const names = [`run${suffix}`, `RUN${suffix.toUpperCase()}`, 'x.txt', 'notes.md', `v${size}.json`];
    const pieces = ['a', '\n', '\r\n', '\r', 'b'];
    let text = '';
    const n = 1 + Math.floor(rand() * 8);
    for (let i = 0; i < n; i++) text += pieces[Math.floor(rand() * pieces.length)];
    return { rel: names[Math.floor(rand() * names.length)], text, binary: rand() < 0.15 };
  }, /** @param {unknown} input */ input => {
    const { rel, text, binary } = /** @type {{ rel: string, text: string, binary: boolean }} */ (input);
    const x = binary ? bytes(`${text}\0`) : bytes(text);
    const once = renderForTarget(rel, x);
    assert.ok(renderForTarget(rel, once).equals(once), `${rel}: the render is idempotent`);
    assert.ok(canonicalizeBytes(rel, once).bytes.equals(canonicalizeBytes(rel, x).bytes),
      `${rel}: canonicalize undoes the render`);
  });

  // The capture probe as an explicit example: a latin-1 é (0xe9) before a CRLF
  // survives canonicalize byte for byte. git keeps those bytes; a utf8 decode would
  // turn 0xe9 into U+FFFD and store the corruption.
  const probe = canonicalizeBytes('a.md', Buffer.from([0x48, 0xe9, 0x0d, 0x0a]));
  assert.equal(probe.changed, true);
  assert.ok(probe.bytes.equals(Buffer.from([0x48, 0xe9, 0x0a])), 'a high byte before CRLF survives canonicalize');
  // The install probe (the property's first pre-fix counterexample): a .bat file is
  // always re-encoded, so its non-ASCII bytes must survive the CRLF expansion too.
  assert.ok(renderForTarget('run.bat', Buffer.from([0x81, 0x8d, 0x8f, 0xe9, 0x0a, 0x0d, 0x0a]))
    .equals(Buffer.from([0x81, 0x8d, 0x8f, 0xe9, 0x0d, 0x0a, 0x0d, 0x0a])), 'a .bat render keeps every non-CR byte');

  // Byte-level property: canonicalize and render keep every non-CR byte of random
  // non-binary input, in order. CR bytes may move (CRLF -> LF on capture, LF -> CRLF
  // for a .cmd render); every other byte must come back, so the decoders must be
  // byte-bijective (latin1), never utf8, which replaces each foreign byte with U+FFFD.
  /** @param {Buffer} b @returns {Buffer} */
  const stripCR = b => Buffer.from(b.filter(byte => byte !== 0x0d));
  forAll((rand, size) => {
    const suffix = CRLF_SUFFIXES[Math.floor(rand() * CRLF_SUFFIXES.length)];
    const names = [`run${suffix}`, 'x.txt', `notes${size}.md`];
    const pieces = [
      [0x41], // A
      [0x0a], // lone LF
      [0x0d], // lone CR
      [0x0d, 0x0a], // CRLF
      [0xe9], // one high byte (an invalid UTF-8 continuation byte)
      [0x81, 0x8d, 0x8f], // an invalid UTF-8 sequence
      [0xe9, 0x0d, 0x0a], // a high byte before CRLF
    ];
    const parts = [];
    const n = 1 + Math.floor(rand() * 8);
    for (let i = 0; i < n; i++) parts.push(Buffer.from(pieces[Math.floor(rand() * pieces.length)]));
    return { rel: names[Math.floor(rand() * names.length)], raw: Buffer.concat(parts) };
  }, /** @param {unknown} input */ input => {
    const { rel, raw } = /** @type {{ rel: string, raw: Buffer }} */ (input);
    assert.equal(isBinaryBytes(raw), false, 'the generated input stays non-binary');
    assert.ok(stripCR(canonicalizeBytes(rel, raw).bytes).equals(stripCR(raw)), `${rel}: canonicalize keeps every non-CR byte`);
    assert.ok(stripCR(renderForTarget(rel, raw)).equals(stripCR(raw)), `${rel}: render keeps every non-CR byte`);
  });

  // forTarget re-roots the stored /root form at the target home on every platform
  // (specs/canonical-form.md): the placeholder becomes the target home, an install
  // into the workers' home /root is an identity, and a path outside the known roots
  // never moves.
  const storedJson = bytes('{"a":"/root/.omp/plugins/x/bin.js","b":"/usr/bin/node"}');
  // forTarget re-serializes with JSON.stringify(doc, null, 2) plus a newline, the
  // documented byte-stable form both directions write.
  const reSerialized = (/** @type {Record<string, unknown>} */ doc) => bytes(`${JSON.stringify(doc, null, 2)}\n`);
  assert.ok(
    forTarget('omp/agent/mcp.json', storedJson, { home: '/tmp/h1', platform: 'linux', roots: CAPTURE_ROOTS }).bytes
      .equals(reSerialized({ a: '/tmp/h1/.omp/plugins/x/bin.js', b: '/usr/bin/node' })),
    'a Linux target re-roots the stored /root prefix at its home');
  assert.ok(
    forTarget('omp/agent/mcp.json', storedJson, { home: '/root', platform: 'linux', roots: CAPTURE_ROOTS }).bytes.equals(storedJson),
    'a /root install is an identity');
  assert.ok(
    forTarget('omp/agent/mcp.json', storedJson, { home: '/root', platform: 'linux', roots: CAPTURE_ROOTS }).notes.length === 0,
    'an identity move prints no note');
  assert.ok(
    forTarget('omp/agent/mcp.json', storedJson, { home: 'C:\\Users\\x', platform: 'win32', roots: CAPTURE_ROOTS }).bytes
      .equals(reSerialized({ a: 'C:\\Users\\x\\.omp\\plugins\\x\\bin.js', b: '/usr/bin/node' })),
    'a win32 target re-roots the stored prefix at its home');

  // The guarded write enforces the index mode on every write, not only at creation:
  // an existing file never keeps a filesystem mode the index contradicts.
  mkdirSync(join(tmp, 'wfi'), { recursive: true });
  writeFileSync(join(tmp, 'wfi', 'f'), bytes('stale'));
  chmodSync(join(tmp, 'wfi', 'f'), 0o777);
  writeFileInside(tmp, join(tmp, 'wfi', 'f'), bytes('new'), false, null, 0o644);
  assert.equal(statSync(join(tmp, 'wfi', 'f')).mode & 0o777, 0o644, 'an updated file takes the index mode, not the filesystem mode');

  // indexExecPaths against a real git index: 100755 wins, 100644 does not, a
  // non-work-tree directory returns null.
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'sub'), { recursive: true });
  writeFileSync(join(repo, 'a.sh'), '#!/bin/sh\n');
  writeFileSync(join(repo, 'b.txt'), 'x\n');
  writeFileSync(join(repo, 'sub', 'c.sh'), '#!/bin/sh\n');
  const git = (/** @type {string[]} */ args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['update-index', '--chmod=+x', 'a.sh', 'sub/c.sh']);
  const exec = indexExecPaths(repo);
  assert.ok(exec instanceof Set, 'a work tree yields a Set');
  assert.deepEqual(exec, new Set(['a.sh', 'sub/c.sh']), 'index modes, forward slashes, nested paths');
  mkdirSync(join(tmp, 'plain'));
  assert.equal(indexExecPaths(join(tmp, 'plain')), null, 'a non-work-tree dir yields null');

  // resolveExecPaths: the exec truth a provisioning script installs with. A git checkout
  // answers from its index and the env list never overrides it; a snapshot data dir
  // (no .git) answers from the server's recorded list (ALATE_EXEC_PATHS); a missing,
  // unreadable, malformed, or wrong-shaped list is no truth (null).
  const execList = join(tmp, 'exec-list.json');
  writeFileSync(execList, JSON.stringify({ execPaths: ['b.txt'] }));
  const listEnv = { ...process.env, ALATE_EXEC_PATHS: execList };
  assert.deepEqual(resolveExecPaths(repo, { env: listEnv }), new Set(['a.sh', 'sub/c.sh']),
    'a git checkout answers from its index, the env list never overrides it');
  assert.deepEqual(resolveExecPaths(join(tmp, 'plain'), { env: listEnv }), new Set(['b.txt']),
    'a snapshot data dir answers from the recorded list');
  assert.equal(resolveExecPaths(join(tmp, 'plain'), { env: {} }), null, 'no env list is no truth');
  assert.equal(resolveExecPaths(join(tmp, 'plain'), { env: { ...process.env, ALATE_EXEC_PATHS: join(tmp, 'absent-list.json') } }), null, 'a missing list file is no truth');

  // An untracked dir inside a parent git work tree lists nothing (`git ls-files` exits 0
  // with no output there): that empty listing is no exec truth either. Red on the
  // pre-fix code, which returned an empty Set for it — truth that says "no exec files",
  // so resolveExecPaths never read the recorded list and installs demoted existing 0755
  // hooks and scripts. A listing with records but no 100755 entry stays empty-set truth.
  const parentRepo = join(tmp, 'parent-repo');
  mkdirSync(join(parentRepo, 'inner'), { recursive: true });
  const pgit = (/** @type {string[]} */ args) => {
    const res = spawnSync('git', args, { cwd: parentRepo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  pgit(['init', '-q']);
  writeFileSync(join(parentRepo, 'anchor.txt'), 'anchor\n');
  pgit(['add', 'anchor.txt']);
  pgit(['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'anchor']);
  assert.equal(indexExecPaths(join(parentRepo, 'inner')), null, 'an untracked dir inside a parent work tree yields null');
  assert.equal(parseIndexExec(''), null, 'an empty listing is no exec truth');
  assert.deepEqual(parseIndexExec('100644 abcdef0 0\ttracked.txt\0'), new Set(), 'a listing with records but no 100755 entry stays empty-set truth');
  assert.deepEqual(resolveExecPaths(join(parentRepo, 'inner'), { env: listEnv }), new Set(['b.txt']),
    'an untracked dir inside a parent work tree answers from the recorded list');

  writeFileSync(execList, '{oops');
  assert.equal(resolveExecPaths(join(tmp, 'plain'), { env: listEnv }), null, 'a malformed list is no truth');
  writeFileSync(execList, JSON.stringify({ execPaths: 'b.txt' }));
  assert.equal(resolveExecPaths(join(tmp, 'plain'), { env: listEnv }), null, 'a wrong-shaped list is no truth');

  // writeFileInside: the mode parameter lands on the created file (under the
  // process umask), the default stays 0644, and the guard order still makes dirs.
  const root = join(tmp, 'home');
  writeFileInside(root, join(root, 'bin', 'tool'), bytes('#!/bin/sh\nexec x\n'), false, null, 0o755);
  assert.equal(statSync(join(root, 'bin', 'tool')).mode & 0o777, modeUnderUmask(0o755), 'index-exec write');
  writeFileInside(root, join(root, 'doc.txt'), bytes('x\n'));
  assert.equal(statSync(join(root, 'doc.txt')).mode & 0o777, modeUnderUmask(0o644), 'default write stays 0644');

  // renderToolsJson: per-OS resolution for one file.
  const tools = bytes(JSON.stringify([
    { name: 'rg', url: { linux: 'https://l/rg', win32: 'https://w/rg.zip' }, bin: 'rg' },
    { name: 'wonly', os: ['win32'], cmd: 'w.exe' },
    { name: 'lnx', os: ['linux'], cmd: 'l' },
    { name: 'plain', args: ['-v'] },
  ]));
  /** @param {Buffer | null} rendered @returns {Record<string, unknown>[]} */
  const parsed = rendered => JSON.parse(/** @type {Buffer} */ (rendered).toString());
  const linux = renderToolsJson(tools, 'linux');
  assert.deepEqual(parsed(linux), [
    { name: 'rg', url: 'https://l/rg', bin: 'rg' },
    { name: 'lnx', cmd: 'l' },
    { name: 'plain', args: ['-v'] },
  ], 'os filter drops for the target, markers resolve, the os field never survives');
  assert.equal(linux?.toString(), `${JSON.stringify(parsed(linux), null, 2)}\n`, 'merged serialization');
  assert.deepEqual(parsed(renderToolsJson(tools, 'win32')), [
    { name: 'rg', url: 'https://w/rg.zip', bin: 'rg' },
    { name: 'wonly', cmd: 'w.exe' },
    { name: 'plain', args: ['-v'] },
  ]);
  assert.equal(renderToolsJson(bytes('[{"name":"wonly","os":["win32"]}]'), 'linux'), null, 'every entry drops -> null');
  // An empty plain object value is not a marker (a marker needs at least one
  // platform key) and stays verbatim.
  assert.deepEqual(parsed(renderToolsJson(bytes('[{"name":"x","cfg":{}}]'), 'linux')), [{ name: 'x', cfg: {} }]);

  // renderToolsJson refusals, each naming the file and the entry.
  throws(() => renderToolsJson(bytes('[{"name":"x","cmd":{"linux":"a","darwin":"b"}}]'), 'win32'),
    'tools.json: entry "x": "cmd" has no value for platform "win32"');
  throws(() => renderToolsJson(bytes('[{"name":"x","cmd":{"linux":"a","sunos":"b"}}]'), 'linux'),
    'tools.json: entry "x": unknown platform "sunos" in "cmd"');
  throws(() => renderToolsJson(bytes('[{"name":"x","os":["sunos"]}]'), 'linux'),
    'tools.json: entry "x": os must be an array of platform names');
  throws(() => renderToolsJson(bytes('[{"name":"x","os":"linux"}]'), 'linux'),
    'tools.json: entry "x": os must be an array of platform names');
  throws(() => renderToolsJson(bytes('{}'), 'linux'), 'tools.json must be a JSON array');
  throws(() => renderToolsJson(bytes('{ not json'), 'linux'), 'tools.json:');
  throws(() => renderToolsJson(bytes('[{"name":""}]'), 'linux'), 'every tools.json entry needs a string name');

  // mergeToolsFiles through resolveBundlePlan: entries resolve per platform before
  // the name dedup, so first wins applies to the resolved entries.
  const planDir = join(tmp, 'plan');
  mkdirSync(join(planDir, 'bundles', 'core'), { recursive: true });
  mkdirSync(join(planDir, 'workers', 'p'), { recursive: true });
  writeFileSync(join(planDir, 'bundles', 'core', 'tools.json'), JSON.stringify([
    { name: 'rg', bin: { linux: 'rg', win32: 'rg.exe' } },
    { name: 'lnx', os: ['linux'], cmd: 'l' },
  ]));
  writeFileSync(join(planDir, 'workers', 'p', 'tools.json'), JSON.stringify([
    { name: 'rg', bin: 'plain-rg' },
    { name: 'own', url: 'u' },
  ]));
  /** @param {string | undefined} platform @returns {Record<string, unknown>[]} */
  const merged = platform => JSON.parse(/** @type {Buffer} */ (resolveBundlePlan({
    dataDir: planDir,
    projects: [{ name: 'p', extras: [], bundles: [] }],
    knownSkills: new Set(),
    knownPlugins: new Set(),
    ...(platform === undefined ? {} : { platform }),
  }).projects[0].workerFiles.get('tools.json')).toString());
  assert.deepEqual(merged('linux'), [
    { name: 'rg', bin: 'rg' },
    { name: 'lnx', cmd: 'l' },
    { name: 'own', url: 'u' },
  ], 'merge order core then own, first wins over the resolved entries');
  assert.deepEqual(merged('win32'), [
    { name: 'rg', bin: 'rg.exe' },
    { name: 'own', url: 'u' },
  ], 'an os-filtered entry drops from a platform it excludes');
  assert.deepEqual(merged(undefined), merged(process.platform), 'platform defaults to process.platform');

  console.log('lib/canonical.test.mjs: all checks passed');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
