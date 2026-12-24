// Self-check for sync-user.mjs: node sync-user.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint, forAll, keepTemp, withoutHostPaths, withoutMemoryBackend, yamlProblems } from './lib/data.mjs';

// The leftover-socket fixture below listens on a path inside home, and a unix socket
// path caps at ~107 chars (sun_path). On POSIX the fixture tree therefore sits under
// /tmp and stays short whatever the runner's TMPDIR length is; Windows has no such cap.
const tmp = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'alate-user-'));
const repo = join(tmp, 'repo');
const data = join(tmp, 'data');
const home = join(tmp, 'home');
// install-user children below get a scratch HOME distinct from their --home target: a
// dropped --home (the mutant class behind ALAT-79) installs into the sandbox and fails
// the assertions instead of touching the machine home.
const childHome = join(tmp, 'child-home');
mkdirSync(childHome);
mkdirSync(join(repo, 'lib'), { recursive: true });
mkdirSync(data);
copyFileSync(fileURLToPath(new URL('./sync-user.mjs', import.meta.url)), join(repo, 'sync-user.mjs'));
copyFileSync(fileURLToPath(new URL('./lib/data.mjs', import.meta.url)), join(repo, 'lib/data.mjs'));
// install-user.mjs imports the bundle resolution module, so the sandbox copies it too.
copyFileSync(fileURLToPath(new URL('./lib/bundles.mjs', import.meta.url)), join(repo, 'lib/bundles.mjs'));
mkdirSync(join(repo, 'web'), { recursive: true });
copyFileSync(fileURLToPath(new URL('./web/diff.mjs', import.meta.url)), join(repo, 'web/diff.mjs'));
// install-user's shipped-skill install reads the pin module and the vendored tree from the
// tool root, so the sandbox provisions the real vendored skills like a real checkout does.
copyFileSync(fileURLToPath(new URL('./lib/shipped.mjs', import.meta.url)), join(repo, 'lib/shipped.mjs'));
cpSync(fileURLToPath(new URL('./shipped/ottr', import.meta.url)), join(repo, 'shipped/ottr'), { recursive: true });
const put = (rel, text) => { mkdirSync(join(home, rel, '..'), { recursive: true }); writeFileSync(join(home, rel), text); };
const run = () => spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', home, '--data', data], { encoding: 'utf8' });
const snap = rel => readFileSync(join(data, 'user', rel), 'utf8');
const skillText = (name, body = `# ${name}\n`) => `---\nname: ${name}\ndescription: Test skill.\n---\n${body}`;
// Assembled at runtime so this file never holds a credential-shaped literal.
const FAKES = {
  'AWS access key': 'AKIA' + 'Z7'.repeat(8),
  'GitHub token': 'ghp_' + 'a1'.repeat(18),
  'API key': 'sk-' + 'proj-' + 'b2'.repeat(10),
  'Google API key': 'AIza' + 'c3'.repeat(17) + 'd',
  'Slack token': 'xoxb-' + '1234567890-abc',
  JWT: ['eyJ' + 'h'.repeat(12), 'eyJ' + 'p'.repeat(12), 's'.repeat(12)].join('.'),
  'private key': '-----BEGIN ' + 'PRIVATE KEY-----\n' + 'M'.repeat(64),
  'password in a URL': 'postgres://' + 'app:hunter2@db/x',
};

try {
  put('.omp/agent/config.yml', 'modelRoles:\n  default: zai/glm\nmaxTokens: 128000000\napiKey: ${ZAI_API_KEY}\n');
  put('.omp/agent/mcp.json', JSON.stringify({ mcpServers: { gh: { env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' }, headers: { Authorization: 'Bearer ${GH_PAT}' } } } }, null, 2));
  // Docs that only mention keys, and secret-named keys outside the hand-edited config, still sync.
  put('.omp/agent/skills/mine/SKILL.md', skillText('mine', '# mine\nKeys look like sk-..., ghp_... or AKIA...; use https://user:${PASS}@host.\napiKey: your-key-goes-here\n'));
  put('.omp/agent/skills/mine/__pycache__/x.pyc', 'cache');
  put('.omp/agent/managed-skills/learned/SKILL.md', skillText('learned'));
  put('.omp/agent/optimizer.json', '{"ponytail":"full"}\n');
  const PIX = '{"optimizer":true,"pretty":true,"gate":true}\n';
  put('.pi/agent/pix.json', PIX);
  put('.pi/agent/optimizer.json', '{"rtk":false}\n'); // runtime state: never captured
  put('.omp/agent/extensions/mine.ts', 'export default {};\n');
  put('.omp/marketplaces.json', '{"version":1,"marketplaces":[]}\n');
  put('.omp/plugins/package.json', '{"dependencies":{"@aws-sdk/credential-provider-env":"^3.972.0"}}\n');
  put('.omp/plugins/bun.lock', '{}\n');
  put('.omp/plugins/omp-plugins.lock.json', '{}\n');
  put('.omp/plugins/installed_plugins.json', '{"version":2,"plugins":{}}\n');
  put('.agents/.skill-lock.json', '{"skills":{}}\n');
  put('.agents/skills/theirs/SKILL.md', skillText('theirs'));
  put('.agents/skills/theirs/node_modules/dep/index.js', '');

  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added {4}user\/omp\/agent\/config\.yml/);
  assert.equal(snap('agents/.skill-lock.json'), '{"skills":{}}\n', 'only the first dot is dropped');
  assert.ok(!existsSync(join(data, 'user/omp/agent/skills/mine/__pycache__')), 'caches stay out');
  assert.ok(!existsSync(join(data, 'user/agents/skills/theirs/node_modules')), 'dependencies stay out');
  assert.equal(snap('pi/agent/pix.json'), PIX, 'pix initial values are captured');
  assert.ok(!existsSync(join(data, 'user/pi/agent/optimizer.json')), 'pix runtime state stays machine-local');
  assert.match(r.stdout, /14 added, 0 updated, 0 unchanged/);

  writeFileSync(join(data, 'user/agents/skills/theirs/SKILL.md'), skillText('theirs').replaceAll('\n', '\r\n')); // line endings only -> not churned
  rmSync(join(home, '.omp/agent/managed-skills/learned'), { recursive: true });
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /note: user\/omp\/agent\/managed-skills\/learned\/SKILL\.md is gone/);
  assert.ok(existsSync(join(data, 'user/omp/agent/managed-skills/learned/SKILL.md')), 'stale copies are never deleted');
  assert.match(r.stdout, /0 added, 0 updated, 13 unchanged/);

  for (const [name, fake] of Object.entries(FAKES)) {
    put('.agents/skills/theirs/SKILL.md', `# theirs v2\n\nexample: ${fake}\n`);
    r = run();
    assert.equal(r.status, 1, `${name} must be refused`);
    assert.ok(r.stderr.includes(`~/.agents/skills/theirs/SKILL.md:3: possible ${name}`), r.stderr);
    assert.ok(!r.stderr.includes(fake), 'never prints the secret');
    assert.equal(snap('agents/skills/theirs/SKILL.md'), skillText('theirs').replaceAll('\n', '\r\n'), 'a refused run syncs nothing');
  }
  put('.agents/skills/theirs/SKILL.md', skillText('theirs'));

  // The new pix.json item goes through the same credential shape scan as any other item.
  put('.pi/agent/pix.json', `{"gate":"${FAKES['GitHub token']}"}\n`);
  r = run();
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('~/.pi/agent/pix.json:1: possible GitHub token'), r.stderr);
  assert.equal(snap('pi/agent/pix.json'), PIX, 'a refused run syncs nothing');
  put('.pi/agent/pix.json', PIX);

  const literal = { TAVILY_API_KEY: 'tvly-' + '0123456789abcdef' };
  const bearer = 'Bearer ' + 'abcdef0123456789';
  const beforeMcp = snap('omp/agent/mcp.json');
  put('.omp/agent/mcp.json', JSON.stringify({ mcpServers: { s: { env: literal, headers: { Authorization: bearer } } } }, null, 2));
  r = run();
  assert.equal(r.status, 1);
  assert.equal(snap('omp/agent/mcp.json'), beforeMcp, 'literal credentials leave the snapshot unchanged');
  assert.ok(!r.stderr.includes(literal.TAVILY_API_KEY) && !r.stderr.includes(bearer), 'never prints the secret');
  put('.omp/agent/mcp.json', '{}\n');

  // JSON parity: escaped keys decode before the scan (parse-based jsonProblems), so JSON has no
  // raw-spelling bypass either; invalid JSON refuses instead of being scanned raw.
  put('.omp/agent/mcp.json', '{\n  "mcpServers": {\n    "s": {\n      "env": {\n        "api\\u004bey": "placeholder"\n      }\n    }\n  }\n}\n');
  r = run();
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('~/.omp/agent/mcp.json: "apiKey" holds a literal value; use "$VAR" in mcp.json, put the name VAR in workers/<project>/env.txt, and set it in Ottr Settings -> Env'), r.stderr);
  put('.omp/agent/mcp.json', '{oops\n');
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /mcp\.json: is not valid JSON/);
  assert.match(r.stderr, /Nothing synced/);
  put('.omp/agent/mcp.json', '{}\n');

  // Duplicate object member names: JSON.parse keeps only the last value of a repeated key,
  // so an earlier occurrence can hide a literal from the parse-based credential scan. The
  // duplicate itself refuses the whole capture before any write.
  put('.omp/agent/mcp.json', '{"mcpServers":{"s":{"command":"npx","env":{"API_KEY":"dummy-literal-value-7f3k","API_KEY":"$API_KEY"}}}}\n');
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Nothing synced/);
  assert.ok(r.stderr.includes('"API_KEY" is a duplicate object member name'), r.stderr);
  assert.ok(!r.stderr.includes('dummy-literal-value-7f3k'), 'never prints the hidden literal');
  assert.equal(snap('omp/agent/mcp.json'), beforeMcp, 'a refused run syncs nothing');
  // Escaped key spellings decode to the same member name, so this variant of the bypass
  // refuses too.
  put('.omp/agent/mcp.json', '{"mcpServers":{"s":{"env":{"API_KEY":"dummy-literal-value-7f3k","API_KE\\u0059":"$API_KEY"}}}}\n');
  r = run();
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('"API_KEY" is a duplicate object member name'), r.stderr);
  assert.equal(snap('omp/agent/mcp.json'), beforeMcp, 'a refused run syncs nothing');
  // A host path in the same payload makes toStoredForm parse and reserialize, which drops
  // every occurrence but the last. The duplicate must refuse on the raw machine text
  // before that normalization, or the capture would succeed and the snapshot would lose
  // the hidden literal without a refusal.
  put('.omp/agent/mcp.json', '{"mcpServers":{"s":{"command":"npx","args":["/tmp/.omp/tool"],"env":{"API_KEY":"dummy-literal-value-7f3k","API_KEY":"$API_KEY"}}}}\n');
  r = run();
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('"API_KEY" is a duplicate object member name'), r.stderr);
  assert.ok(!r.stderr.includes('dummy-literal-value-7f3k'), 'never prints the hidden literal');
  assert.equal(snap('omp/agent/mcp.json'), beforeMcp, 'a refused run syncs nothing');
  // Malformed JSON never reaches the duplicate scan: the scanner treats any string
  // followed by ':' as a member name, so an unparsable payload could put a value string
  // in the diagnostic. JSON.parse validates the raw text first, without reserializing,
  // and the syntax refusal names no value either.
  put('.omp/agent/mcp.json', '{"API_KEY":"dummy-literal-value-7f3k":0,"API_KEY":"dummy-literal-value-7f3k":0}\n');
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is not valid JSON/);
  assert.ok(!r.stderr.includes('dummy-literal-value-7f3k'), 'never prints the value');
  assert.ok(!r.stderr.includes('is a duplicate object member name'), 'no diagnostic from malformed text');
  assert.equal(snap('omp/agent/mcp.json'), beforeMcp, 'a refused run syncs nothing');
  // The same name in two different objects is ordinary JSON: two servers, each with its own
  // env reference, still capture. The two runs restore the snapshot this point started from.
  put('.omp/agent/mcp.json', JSON.stringify({ mcpServers: { a: { env: { API_KEY: '${A_API_KEY}' } }, b: { env: { API_KEY: '${B_API_KEY}' } } } }, null, 2) + '\n');
  r = run();
  assert.equal(r.status, 0, r.stderr);
  put('.omp/agent/mcp.json', beforeMcp);
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(snap('omp/agent/mcp.json'), beforeMcp);
  put('.omp/agent/mcp.json', '{}\n');

  // YAML contract: a spelling YAML decodes but the raw bytes lack ("api\u004bey" is the key apiKey)
  // is refused fail-closed, and a refused run never touches the previous snapshot.
  const good = snap('omp/agent/config.yml');
  const refused = [
    ['"api\\u004bey": placeholder\n', /escape in a double-quoted scalar/],
    ['note: "pa\\u0073sword123"\n', /escape in a double-quoted scalar/],
    ['repo: *alias\n', /node indicator "\*"/],
    ['*alias: placeholder\n', /node indicator "\*"/],
    ['note: &anchor placeholder\n', /node indicator "&"/],
    ['? api\n: placeholder\n', /node indicator "\?"/],
    ['<<: *a\n', /merge key/],
    ['env: {API_KEY: placeholder}\n', /node indicator "\{"/],
    ['tags: [a, b]\n', /node indicator "\["/],
    ['prompt: |\n  text\n', /node indicator "\|"/],
    ['n: !!str placeholder\n', /node indicator "!"/],
    ['%YAML 1.2\n', /directive/],
    ['a: 1\n---\nb: 2\n', /multi-document/],
    ['a: 1\n...\n', /end-of-document marker/],
    ['k: "open\n', /spans lines/],
  ];
  for (const [yml, why] of refused) {
    put('.omp/agent/config.yml', yml);
    r = run();
    assert.equal(r.status, 1, yml);
    assert.match(r.stderr, /unsupported YAML syntax/);
    assert.match(r.stderr, why);
    assert.ok(!r.stderr.includes('placeholder'), 'never prints the literal');
  }
  assert.equal(snap('omp/agent/config.yml'), good, 'a refused run syncs nothing');

  // Supported syntax keeps syncing: quoted values, single-quote doubling, nesting, sequences,
  // empty values, numbers, booleans, env refs, comments; indicators mid-token are plain content.
  const rich = [
    '# comment',
    'theme: "dark"',
    "greeting: 'it''s ok'",
    'modelRoles:',
    '  default: zai/glm',
    'list:',
    '  - one',
    'empty:',
    'num: 512',
    'flag: true',
    'ref: ${MY_VAR}',
    'url: https://x/*?a=b',
    '',
  ].join('\n');
  put('.omp/agent/config.yml', rich);
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /updated {2}user\/omp\/agent\/config\.yml/);
  assert.equal(snap('omp/agent/config.yml'), rich);
  put('.omp/agent/config.yml', good);

  // The memory backend is a deployment choice (OTTR-453): the board injects it at spawn with
  // a --config overlay, so capture drops it like the deployment blocks. The BOM rides with
  // the dropped first lines; the portable keys after the blocks stay.
  const portable = 'composer:\n  alate: keep\nmodelRoles:\n  default: zai/glm\n';
  for (const key of ['hindsight', '"hindsight"', "'hindsight'"]) {
    put('.omp/agent/config.yml', `\uFEFFmemory:\n  backend: hindsight\n${key}:\n  apiKey: ${FAKES['GitHub token']}\n\n# Deployment details\n  nested:\n    apiUrl: https://local.example\n"alate":\n  url: https://provision.example\n  apiKey: local-only\ncomposer:\n  alate: keep\nmodelRoles:\n  default: zai/glm\n`);
    r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(snap('omp/agent/config.yml'), portable, 'capture omits deployment blocks and the memory backend, and preserves the portable keys');
    assert.ok(!r.stdout.includes(FAKES['GitHub token']) && !r.stderr.includes(FAKES['GitHub token']), 'excluded credentials are never printed');
  }
  put('.omp/agent/config.yml', good);

  // Only the backend entry goes: other keys under memory: are agent-layer content and stay,
  // and a deeper backend: is not the deployment entry.
  for (const [yml, out, why] of [
    ['memory:\n  backend: hindsight\n  autoRecall: true\ntheme:\n  dark: amethyst\n',
     'memory:\n  autoRecall: true\ntheme:\n  dark: amethyst\n',
     'only the backend entry is dropped; the rest of memory: stays'],
    ['memory:\n  recall:\n    backend: mnemopi\ntheme:\n  dark: amethyst\n',
     'memory:\n  recall:\n    backend: mnemopi\ntheme:\n  dark: amethyst\n',
     'a deeper backend: is not the deployment entry'],
    ['"memory":\n  backend: hindsight\ntheme:\n  dark: amethyst\n',
     'theme:\n  dark: amethyst\n',
     'a quoted memory key strips the same way'],
    ['theme:\n  dark: amethyst\n\nmemory:\n  # omp chose this\n  backend: hindsight\n\nmodel:\n  x: y\n',
     'theme:\n  dark: amethyst\n\nmodel:\n  x: y\n',
     'an emptied memory mapping goes with its interior comments and blanks'],
  ]) {
    put('.omp/agent/config.yml', yml);
    r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(snap('omp/agent/config.yml'), out, why);
  }
  put('.omp/agent/config.yml', good);

  // A link inside an item may alias a CONFIG file: its canonical target is an item anchor,
  // so the walk allows it. The aliased copy must pass the same deployment-strip and secret
  // gates as the canonical capture, or the strip's credential control never runs on the
  // alias and the deployment credentials reach the repo under the link's name.
  const aliasPlain = 'user:pass' + 'w0rd'; // assembled: no credential-shaped or import-shaped source text
  const aliasCred = Buffer.from(aliasPlain, 'latin1').toString('base64');
  put('.omp/agent/config.yml',
    `hindsight:\n  apiUrl: https://nas.internal\n  basic: ${aliasCred}\n  cookie_jar: ${aliasCred}\n` +
    'alate:\n  url: https://provision.example\n  apiKey: local-only\nmodelRoles:\n  default: zai/glm\n');
  symlinkSync(join(home, '.omp/agent/config.yml'), join(home, '.agents/skills/leaked-config.md'));
  r = run();
  assert.equal(r.status, 0, r.stderr);
  const portableConfig = snap('omp/agent/config.yml');
  assert.equal(snap('agents/skills/leaked-config.md'), portableConfig,
    'an aliased CONFIG copy is captured through the same gates as the canonical one');
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  for (const f of walk(join(data, 'user')))
    assert.ok(!readFileSync(f, 'utf8').includes(aliasCred) && !readFileSync(f, 'utf8').includes('hindsight:'),
      `deployment bytes leaked into ${f}`);
  rmSync(join(home, '.agents/skills/leaked-config.md'));
  put('.omp/agent/config.yml', good);

  // The same alias through a hard link: the copy shares the CONFIG file's identity
  // (dev:ino) instead of resolving to its path, so the origin-keyed gates must fire on
  // the aliased copy too, or the deployment blocks reach the repo under the link's name.
  put('.omp/agent/config.yml',
    `hindsight:\n  apiUrl: https://nas.internal\n  basic: ${aliasCred}\n  cookie_jar: ${aliasCred}\n` +
      'alate:\n  url: https://provision.example\n  apiKey: local-only\nmodelRoles:\n  default: zai/glm\n');
  linkSync(join(home, '.omp/agent/config.yml'), join(home, '.agents/skills/leaked-config-hard.md'));
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(snap('agents/skills/leaked-config-hard.md'), snap('omp/agent/config.yml'),
    'a hard-linked CONFIG copy is captured through the same gates as the canonical one');
  for (const f of walk(join(data, 'user')))
    assert.ok(!readFileSync(f, 'utf8').includes(aliasCred) && !readFileSync(f, 'utf8').includes('hindsight:'),
      `deployment bytes leaked into ${f}`);
  rmSync(join(home, '.agents/skills/leaked-config-hard.md'));
  put('.omp/agent/config.yml', good);

  // The JSON gate keys on the canonical origin too: an aliased mcp.json copy captured
  // under another item's name must pass jsonProblems like the canonical file, or a
  // link's copy escapes the credential scan under its own name.
  put('.omp/agent/mcp.json', '{\n  "mcpServers": {\n    "s": {\n      "command": "npx",\n      "args": ["-y", "@scope/mcp"],\n      "apiKey": "placeholder"\n    }\n  }\n}\n');
  symlinkSync(join(home, '.omp/agent/mcp.json'), join(home, '.agents/skills/leaked-mcp.json'));
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /~\/\.agents\/skills\/leaked-mcp\.json: "apiKey" holds a literal value/,
    'the aliased mcp.json copy is gated like the canonical one');
  rmSync(join(home, '.agents/skills/leaked-mcp.json'));
  put('.omp/agent/mcp.json', '{}\n');

  // An item root that links OUTSIDE the home refuses before the anchor check: the shared
  // source guard reports its own refusal, and the catch prefixes the item to the message.
  const outside = join(tmp, 'outside');
  mkdirSync(outside);
  const extensions = join(home, '.omp/agent/extensions');
  rmSync(extensions, { recursive: true });
  symlinkSync(outside, extensions);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`~/.omp/agent/extensions: Source ${extensions} is outside ${home}`), r.stderr);
  rmSync(extensions);
  mkdirSync(extensions, { recursive: true });
  writeFileSync(join(extensions, 'mine.ts'), 'export default {};\n');

  // A link to a path inside the home but outside every item root (~/.omp/oauth is
  // deliberately not an item) passes the source guard and still refuses on the anchor.
  mkdirSync(join(home, '.omp/oauth'));
  rmSync(extensions, { recursive: true });
  symlinkSync(join(home, '.omp/oauth'), extensions);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('~/.omp/agent/extensions: resolves outside the allowlisted capture roots through a link; fix or remove the link'), r.stderr);
  rmSync(extensions);
  mkdirSync(extensions, { recursive: true });
  writeFileSync(join(extensions, 'mine.ts'), 'export default {};\n');

  // An item root that is neither a directory nor a regular file (a leftover unix socket;
  // Windows named pipes do not stat as sockets) refuses instead of being read.
  if (process.platform !== 'win32') {
    const optimizer = join(home, '.omp/agent/optimizer.json');
    rmSync(optimizer);
    const srv = createServer();
    await new Promise(resolve => srv.listen(optimizer, resolve));
    srv.unref();
    r = run();
    assert.equal(r.status, 1, r.stderr);
    assert.ok(r.stderr.includes('~/.omp/agent/optimizer.json: is not a regular file'), r.stderr);
    srv.close();
    rmSync(optimizer, { force: true });
    writeFileSync(optimizer, '{"ponytail":"full"}\n');
  }

  // The hand-edited YAML config gets the per-key scan on the raw line text: a
  // credential-named key holding a literal refuses, naming the key and the line only.
  put('.omp/agent/config.yml', `deploy_token: plainliteral\n${good}`);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('~/.omp/agent/config.yml:1: deploy_token holds a literal value; reference an env var instead'), r.stderr);
  assert.ok(!r.stderr.includes('use "$VAR" in mcp.json'), 'the YAML refusal keeps its own env-var advice, not the mcp.json fix');
  put('.omp/agent/config.yml', good);

  // A key with no value on its line receives the literal from a deeper line below it,
  // so the scan follows the continuation and refuses.
  put('.omp/agent/config.yml', `credentials:\n    deploy_token:\n        plainliteral\n${good}`);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('~/.omp/agent/config.yml:2: deploy_token holds an indented multiline value; reference an env var instead'), r.stderr);
  put('.omp/agent/config.yml', good);

  // A nested credential key holding a literal value is refused by the per-line scan
  // itself; the &&-guard must not let a continuation call clear an already-bad value.
  put('.omp/agent/config.yml', `credentials:\n  apiKey: secretliteral\n${good}`);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('apiKey holds a literal value'), r.stderr);
  put('.omp/agent/config.yml', good);

  // The only exemption is a numeric value on exactly a maxTokens-style key: decimals and
  // negatives pass, a value with a non-numeric suffix refuses, and the same number on
  // any other key is a literal like any other.
  put('.omp/agent/config.yml', `maxTokens: 12.5\nmax_tokens: -5\napiKey: \${ZAI_API_KEY}\n${good}`);
  r = run();
  assert.equal(r.status, 0, r.stderr);
  put('.omp/agent/config.yml', `maxTokens: 128abc\n${good}`);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('~/.omp/agent/config.yml:1: maxTokens holds a literal value; reference an env var instead'), r.stderr);
  // The exemption anchors both ends: a value that merely ends in digits still refuses,
  // and a value with two decimal digits still passes.
  put('.omp/agent/config.yml', `max_tokens: x-5\n${good}`);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('~/.omp/agent/config.yml:1: max_tokens holds a literal value; reference an env var instead'), r.stderr);
  put('.omp/agent/config.yml', `max_tokens: 12.55\n${good}`);
  r = run();
  assert.equal(r.status, 0, r.stderr);
  put('.omp/agent/config.yml', good);
  put('.omp/agent/config.yml', `apiKey: 42\n${good}`);
  r = run();
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes('~/.omp/agent/config.yml:1: apiKey holds a literal value; reference an env var instead'), r.stderr);
  put('.omp/agent/config.yml', good);

  // The credential scalar scanners (scalarProblem/yamlScalar/yamlValueProblem/
  // continuationProblem) judge every secret-named key in the hand-edited YAML config.
  // One packed refusal run names each offending key at its exact line; the companion
  // acceptance runs hold every shape that must stay valid, so a mutated scanner flips
  // one of the two outcomes.
  {
    const rel = '.omp/agent/config.yml';
    const restore = () => put(rel, good);
    // [line, exact problem message]: every refusal edge of the credential scanners,
    // each pinned to its own line so a flipped message can never hide behind a sibling.
    const LIT = 'holds a literal value; reference an env var instead';
    const BLK = 'holds a YAML block; reference an env var instead';
    const bad = [
      ['api_key: "quoted literal"', LIT],   // quoted string is still a literal
      ["secret2: 'Bearer abc'", LIT],       // quoted Bearer prefix, literal token
      ['password: Basic abc', LIT],         // bare Basic prefix, literal token
      ['credential: |', BLK],               // block indicator
      ['private_key: >2', BLK],             // block indicator with chomping digit
      ['token: "true"', LIT],               // quoted boolean spelling is a string
      ['authorization: ${VAR}x', LIT],      // env ref with trailing junk
      ['api_key2: $V#tail', LIT],           // '#' needs whitespace to be a comment
      ['api_key3: "halfopen', LIT],         // unbalanced quote is not a quoted scalar
      ['token2: $V extra', LIT],            // env ref with a second word
      ['secret3: ${VAR', LIT],              // unclosed brace is not a reference
      ['private_key2: $1BAD', LIT],         // reference must start with a letter/underscore
      ['authorization2: ${A B}', LIT],      // brace form allows word characters only
      ['api_key4: $', LIT],                 // a bare '$' is not a reference
      ['api_key5: $ $V', LIT],              // a reference must start the value
      ['api_key6: |x', LIT],                // '|' followed by text is a literal, not a block
      ['api_key9: x|2', LIT],               // a trailing block indicator is still a literal
      ['private_key3: xtrue', LIT],         // a boolean spelling must be the whole value
      ['private_key4: trueX', LIT],         // ...anchored at both ends, case-insensitively
    ];
    put(rel, bad.map(([line]) => line).join('\n') + '\n');
    r = run();
    assert.equal(r.status, 1, r.stderr);
    for (let i = 0; i < bad.length; i++) {
      const key = bad[i][0].slice(0, bad[i][0].indexOf(':'));
      assert.ok(r.stderr.includes(`~/${rel}:${i + 1}: ${key} ${bad[i][1]}`), `line ${i + 1} (${bad[i][0]}): ${r.stderr}`);
    }
    restore();

    // Quoted env references and Bearer/Basic prefixes stay valid: the quotes and the
    // case-insensitive prefix must be stripped before the reference check, any amount
    // of prefix whitespace included, and whitespace inside the quotes trimmed away.
    put(rel, [
      'api_key: "$V"',
      "secret: '$W'",
      'password: "Bearer $T"',
      "token: 'Basic $T2'",
      'password2: Bearer  $T3', // double space after the prefix
      'token4: BASIC $B',       // uppercase prefix
      'apiKey: " $V"',          // padding inside the quotes
    ].join('\n') + '\n');
    r = run();
    assert.equal(r.status, 0, r.stderr);
    restore();

    // Unquoted true/false/null/~ are real scalars and stay inert where the same
    // spellings quoted refuse; comment tails and comment-only values are prose;
    // an empty value with no deeper continuation line is nothing to judge; a
    // continuation skips comments and blanks, and `key:` at the very end holds nothing.
    put(rel, [
      'token: true',
      'password: False',
      'credential: ~',
      'private_key: null',
      'secret2: $OK',
      'apiKey:   $SPACED', // surrounding whitespace
      'apiKey6: $T3   ',   // trailing whitespace after the reference
      'token3: $V # trailing comment',
      'authorization: # only a comment',
      'credentials:',
      'apiKey2:',
      'apiKey4: ""',
      'apiKey7:',
      '  # note',
      'sib2: ${V}',
      'apiKey8:',
      '    # deep note',
      'sib3: ${V}',
      'last: ${W}',
      'apiKey5:',
    ].join('\n') + '\n');
    r = run();
    assert.equal(r.status, 0, r.stderr);
    restore();

    // A `key:` with no value receives the first meaningful line below it: blank lines
    // and comments are skipped, and an indented literal deeper than the key refuses.
    put(rel, 'apiKey:\n\n  # note\n  deeperliteral\n');
    r = run();
    assert.equal(r.status, 1, r.stderr);
    assert.ok(r.stderr.includes(`~/${rel}:1: apiKey holds an indented multiline value; reference an env var instead`), r.stderr);
    restore();

    // A continuation line at the same indent as the key is a sibling, not a literal.
    put(rel, 'credentials:\nsibling: ${V}\n');
    r = run();
    assert.equal(r.status, 0, r.stderr);
    restore();
  }

  // The mcp.json scan parses before matching, so scalarProblem judges the raw JSON
  // string: a lone quote character is not a quoted scalar, and a quoted Bearer value
  // that trims to nothing still refuses.
  {
    put('.omp/agent/config.yml', good);
    const rel = '.omp/agent/mcp.json';
    put(rel, JSON.stringify({ mcpServers: { gh: { env: { API_KEY2: '"', TOKEN2: 'Bearer ', PASSWORD2: '"$V$' } } } }, null, 2));
    r = run();
    assert.equal(r.status, 1, r.stderr);
    // The literal-value tail is the mcp.json fix this branch added; the scalar edges
    // under it are the pulled pins, kept verbatim.
    const jsonFix = 'use "$VAR" in mcp.json, put the name VAR in workers/<project>/env.txt, and set it in Ottr Settings -> Env';
    assert.ok(r.stderr.includes(`~/${rel}: "API_KEY2" holds a literal value; ${jsonFix}`), r.stderr);
    assert.ok(r.stderr.includes(`~/${rel}: "TOKEN2" holds a literal value; ${jsonFix}`), r.stderr);
    assert.ok(r.stderr.includes(`~/${rel}: "PASSWORD2" holds a literal value; ${jsonFix}`), r.stderr);
    // A JSON env reference keeps the surrounding whitespace of the raw string, and a
    // quoted reference with interior padding still resolves to an env var.
    put(rel, JSON.stringify({ mcpServers: { gh: { env: { API_KEY: ' $V ', SECRET: '" $V"' } } } }, null, 2));
    r = run();
    assert.equal(r.status, 0, r.stderr);
    put('.omp/agent/mcp.json', JSON.stringify({ mcpServers: { gh: { env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' }, headers: { Authorization: 'Bearer ${GH_PAT}' } } } }, null, 2));
    put('.omp/agent/config.yml', good);
  }

  // The exported YAML syntax gate refuses exactly the constructs it cannot decode;
  // these unit cases pin every documented refusal and acceptance edge of yamlProblems.
  {
    const issues = text => yamlProblems(text, 'c.yml');
    const ok = (text, why) => assert.deepEqual(issues(text), [], `${why ?? 'accepted'}: ${JSON.stringify(text)}`);
    const bad = (text, why) => assert.ok(issues(text).some(s => s.includes(`unsupported YAML syntax (${why})`)), `${why}: ${JSON.stringify(text)}`);

    // Acceptance edges: one-line block style in all its shapes.
    ok('k: v\n', 'plain scalar');
    ok('---\nk: v\n', 'leading document marker');
    ok(' ---\nk: v\n', 'indented document marker');
    ok('---\t\nk: v\n', 'tab after the document marker');
    ok("k: 'it''s'\n", "'' escape in a single-quoted scalar");
    ok('k: "open" tail\n', 'closed double quote');
    ok('"key": v\n', 'double-quoted key');
    ok("'key': v\n", 'single-quoted key');
    ok('# whole line\nk: v # tail\n', 'comments');
    ok('k: v#nospace\n', "'#' glued to the value is not a comment");
    ok('- a\n- b: c\n', 'sequence entries');
    ok('parent:\n  child: v\n  list:\n    - x\n', 'nested mappings and sequences');
    ok('k: v\r\nj: w\r\n', 'CRLF line endings');
    ok('a:b\n', "colon without a following space is not a key separator");
    ok('k:\n\n\n', 'empty value');
    ok('k: ${V} # x\n', 'env reference with a comment tail');

    // Refusal edges, one per documented construct.
    bad('%X 1.2\n', 'directive');
    bad('  %X\n', 'directive');
    bad('k: v\n...\n', 'end-of-document marker');
    bad('...\n', 'end-of-document marker');
    bad('---\nk: v\n---\nj: w\n', 'multi-document file');
    bad('k: v\n---\n', 'multi-document file');
    bad('---\n---\n', 'multi-document file');
    bad(' --- "open\n', 'quoted scalar spans lines'); // a marker-prefix match must not skip the scan
    bad('x " ---\n', 'quoted scalar spans lines');    // '---' mid-line is not a document marker
    ok('-* x\n');                          // '-' only starts a marker before a space
    bad('- &x\n', 'node indicator "&"');   // ...and the next node may still be anchored
    ok('#x: &y\n');                        // a whole-line comment hides everything after it
    ok('"k"&x\n', 'a closed quote leaves the rest of the line inert');
    ok("'k'&x\n");
    bad('k: v#x: &y\n', 'node indicator "&"'); // '#' glued to a value does not comment out the tail
    bad('k: v# x: &y\n', 'node indicator "&"'); // ...and the break looks behind, not ahead
    ok('x:y:&\n');                         // a colon without a trailing space never restarts a key
    ok('k: <x\n');                         // a lone '<' is not a merge key
    ok('k: v<x\n');                        // nor is any node character before one
    bad('k: "a\\nb"\n', 'escape in a double-quoted scalar');
    bad('"k\\t": v\n', 'escape in a double-quoted scalar');
    bad('k: "open\nnever\n', 'quoted scalar spans lines');
    bad("k: 'open\nnever\n", 'quoted scalar spans lines');
    bad('<<: *base\n', 'merge key');
    bad('k:\n  <<: *base\n', 'merge key');
    for (const ch of ['&', '*', '!', '%', '@', '?', '[', ']', '{', '}', ',', '|', '>', '`']) {
      const line = ch === '%' ? 'k: %v\n' : `${ch} x\n`;
      bad(line, `node indicator "${ch}"`);
    }
    // The line-based strips read LF/CRLF lines and a root at column 0: YAML's CR-only line
    // break and an indented root mapping would hide a key from them (send-back 2), so both
    // refuse; a comment or a document marker ahead of a column-0 root does not.
    bad('skills:\r  customDirectories:\r    - /x\r', 'line break other than LF or CRLF');
    bad('a: 1\nb: x\ry: z\n', 'line break other than LF or CRLF');
    bad('  skills:\n    customDirectories:\n      - /x\n', 'indented root mapping');
    bad('# note\n\n---\n  k: v\n', 'indented root mapping');
    bad('\uFEFF  k: v\n', 'indented root mapping');
    ok('# note\n  # indented comment\n\nk:\n  j: w\n', 'comments and blanks ahead of a column-0 root');
    ok('\uFEFFk: v\r\n', 'a BOM ahead of a column-0 root');

    // The refusal message names the file, the line, and the construct.
    assert.deepEqual(issues('k: &a v\n'),
      ['~/c.yml:1: unsupported YAML syntax (node indicator "&"); keep c.yml one-line block style']);
  }

  rmSync(join(home, '.omp/plugins/bun.lock'));
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('~/.omp/plugins/bun.lock: not present'), r.stdout);
  assert.ok(r.stdout.includes('note: user/omp/plugins/bun.lock is gone from this machine'), r.stdout);
  assert.ok(existsSync(join(data, 'user/omp/plugins/bun.lock')), 'stale copies are never deleted');

  // A missing data dir dies before touching anything.
  const missing = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', home, '--data', join(tmp, 'nope')], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No data dir/);

  // A config.yml that ends in a deployment block: capture and install must agree, so the
  // deployment-free text keeps the line end of its last kept line. Fails while capture drops
  // the terminator that install puts back: install then refuses the machine file, because the
  // captured snapshot is one terminator short of the machine text minus its blocks.
  copyFileSync(fileURLToPath(new URL('./install-user.mjs', import.meta.url)), join(repo, 'install-user.mjs'));
  // install-user now scans skill snapshots before installing; a stub that answers every scan
  // with a clean JSON report (the gate reads `--format json` stdout) keeps this roundtrip
  // hermetic, and it answers --version with the pin because the gate
  // refuses a scanner that does not identify as the pinned build. Windows cannot exec an
  // extensionless stub through spawnSync: there the run needs a real skillspector on
  // PATH (the gate fails closed without one).
  const stub = join(tmp, 'skillspector-stub');
  mkdirSync(stub, { recursive: true });
  // The pinned version travels with install-user.mjs: parsing it here keeps stub and gate
  // from drifting, and the nonexistent venv path makes the run resolve the PATH stub.
  // The mutation sandbox serves the instrumented copy, whose statement reads
  // `const SKILLSPECTOR_REF = stryMutAct...() ? "" : (stryCov..., 'v2.13.6');`, so the
  // match stays on one line and takes the first quoted literal after the assignment.
  const pin = readFileSync(join(repo, 'install-user.mjs'), 'utf8').match(/const SKILLSPECTOR_REF = .*?'([^']+)'/)?.[1];
  assert.ok(pin, 'install-user.mjs must pin SKILLSPECTOR_REF');
  writeFileSync(join(stub, 'skillspector'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "SkillSpector ${pin}"; exit 0; fi\necho '{"issues":[],"suppressed":[],"suppressed_count":0}'\nexit 0\n`);
  chmodSync(join(stub, 'skillspector'), 0o755);
  const stubEnv = { ...process.env, HOME: childHome, USERPROFILE: childHome, SKILLSPECTOR_VENV: join(tmp, 'no-venv') };
  delete stubEnv.PI_CODING_AGENT_DIR;
  if (process.platform !== 'win32') stubEnv.PATH = `${stub}${delimiter}${stubEnv.PATH ?? ''}`;
  put('.omp/plugins/bun.lock', '{}'); // restore the fixture the removal above deleted
  const blockText = 'hindsight:\n  apiUrl: http://nas\n  apiToken: $HINDSIGHT_TOKEN';
  const eol = (s, crlf) => (crlf ? s.replaceAll('\n', '\r\n') : s);
  for (const crlf of [false, true]) {
    for (const [where, lines] of [
      ['start', [blockText, 'user: y', 'z: w']],
      ['middle', ['user: y', blockText, 'z: w']],
      ['end', ['user: y', 'z: w', blockText]],
    ]) {
      for (const fin of ['', '\n']) {
        const tag = `${where}/${crlf ? 'crlf' : 'lf'}/final-newline=${fin !== ''}`;
        const machine = eol(lines.join('\n'), crlf) + (fin ? eol('\n', crlf) : '');
        // The snapshot is the source with the block lines removed, canonicalized to LF
        // first (specs/canonical-form.md): the last kept line keeps its own line end, so
        // only a trailing block that ate it gets a terminator back. A CRLF machine copy
        // stores the same LF bytes.
        const keepTerminator = where === 'end' || fin !== '';
        put('.omp/agent/config.yml', machine);
        let r2 = run();
        assert.equal(r2.status, 0, `${tag}: ${r2.stderr}`);
        assert.equal(snap('omp/agent/config.yml'), `user: y\nz: w${keepTerminator ? '\n' : ''}`,
          `${tag}: capture keeps the last kept line's terminator`);
        // A machine that holds exactly that file installs the snapshot as unchanged.
        const target = join(tmp, `home-${where}-${crlf ? 'crlf' : 'lf'}-${fin ? 'nl' : 'nonl'}`);
        mkdirSync(join(target, '.omp/agent'), { recursive: true });
        writeFileSync(join(target, '.omp/agent/config.yml'), machine);
        r2 = spawnSync(process.execPath,
          [join(repo, 'install-user.mjs'), '--home', target, '--skip-plugins', '--data', data],
          { encoding: 'utf8', env: stubEnv });
        assert.equal(r2.status, 0, `${tag}: install refuses the machine file: ${r2.stderr}`);
        assert.match(r2.stdout, /1 unchanged/, `${tag}: config.yml counts as unchanged`);
        assert.equal(readFileSync(join(target, '.omp/agent/config.yml'), 'utf8'), machine,
          `${tag}: an unchanged file stays byte for byte`);
      }
    }
  }

  // A patched plugin's patch file travels with the plugins layer, and a home without
  // patches/ still captures. Fails while ITEMS has no patches entry: agent-data's copy is
  // never matched, so the capture reports it stale and drops it from the snapshot.
  const patchPath = 'omp/plugins/patches/@xynogen%2Fpix-optimizer@1.2.0.patch';
  const patch = '--- a/plugin.js\n+++ b/plugin.js\n@@ -1 +1 @@\n-ok\n+patched\n';
  mkdirSync(join(data, 'user', patchPath, '..'), { recursive: true });
  writeFileSync(join(data, 'user', patchPath), patch); // agent-data already holds a copy
  put('.omp/plugins/package.json', '{"patchedDependencies":{"@xynogen/pix-optimizer":"patches/@xynogen%2Fpix-optimizer@1.2.0.patch"}}\n');
  put('.omp/plugins/patches/@xynogen%2Fpix-optimizer@1.2.0.patch', patch);
  let r2 = run();
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(!r2.stdout.includes('patches/@xynogen'), r2.stdout); // never reported stale
  assert.equal(snap(patchPath), patch, 'the patch file is captured with the plugins layer');
  // A home without patches/ still captures: no ITEMS entry is required any more.
  const plainHome = name => {
    const h = join(tmp, name);
    for (const it of ['.omp/agent/config.yml', '.omp/agent/mcp.json', '.omp/agent/optimizer.json',
      '.pi/agent/pix.json', '.omp/marketplaces.json', '.omp/plugins/package.json',
      '.omp/plugins/bun.lock', '.omp/plugins/omp-plugins.lock.json',
      '.omp/plugins/installed_plugins.json', '.agents/.skill-lock.json']) {
      mkdirSync(join(h, it, '..'), { recursive: true });
      writeFileSync(join(h, it), it.endsWith('.json') || it.endsWith('.lock') ? '{}' : 'k: ${V}\n');
    }
    for (const d of ['.omp/agent/extensions', '.omp/agent/skills', '.omp/agent/managed-skills', '.agents/skills'])
      mkdirSync(join(h, d), { recursive: true });
    return h;
  };
  const nopatch = plainHome('home-nopatch');
  // A fresh data dir: the shared one holds snapshots from the main home, and a home
  // with no baseline record must not overwrite them. The fresh dir proves the run
  // still captures every present item, and the patch file stays out.
  const dataNopatch = join(tmp, 'data-nopatch');
  mkdirSync(dataNopatch);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', nopatch, '--data', dataNopatch], { encoding: 'utf8' });
  assert.equal(r2.status, 0, `a home without patches/ must still capture: ${r2.stderr}`);
  assert.ok(!existsSync(join(dataNopatch, 'user', patchPath)), 'a home without patches/ writes no patch file');

  // A normal fresh Windows omp home misses all four state files. Their absence is never
  // an error: each is one 'not present' line, and the present items still capture.
  const winhome = plainHome('home-windows-missing');
  const WIN_MISSING = ['.pi/agent/pix.json', '.omp/agent/skills', '.omp/marketplaces.json', '.omp/plugins/installed_plugins.json'];
  for (const it of WIN_MISSING) rmSync(join(winhome, it), { recursive: true });
  // A fresh data dir again: this home has no baseline record for the shared snapshots.
  const dataWin = join(tmp, 'data-win');
  mkdirSync(dataWin);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', winhome, '--data', dataWin], { encoding: 'utf8' });
  assert.equal(r2.status, 0, `a fresh Windows home must capture: ${r2.stderr}`);
  for (const it of WIN_MISSING)
    assert.ok(r2.stdout.includes(`~/${it}: not present`), `no 'not present' line for ${it}: ${r2.stdout}`);
  assert.ok(r2.stdout.includes('~/.omp/agent/config.yml: captured'), r2.stdout);
  assert.ok(!r2.stderr, `an absence must not refuse: ${r2.stderr}`);

  // A partial home: the present items capture, the absent ones are 'not present', and
  // nothing refuses. A fresh data dir proves exactly what the run writes.
  const partHome = join(tmp, 'home-partial');
  mkdirSync(join(partHome, '.omp/agent'), { recursive: true });
  writeFileSync(join(partHome, '.omp/agent/config.yml'), 'modelRoles:\n  default: zai/glm\n');
  mkdirSync(join(partHome, '.agents'), { recursive: true });
  writeFileSync(join(partHome, '.agents/.skill-lock.json'), '{"skills":{}}\n');
  const partData = join(tmp, 'data-partial');
  mkdirSync(partData);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', partHome, '--data', partData], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes('~/.omp/agent/config.yml: captured'), r2.stdout);
  assert.ok(r2.stdout.includes('~/.agents/.skill-lock.json: captured'), r2.stdout);
  assert.ok(r2.stdout.includes('~/.pi/agent/pix.json: not present'), r2.stdout);
  assert.ok(r2.stdout.includes('~/.omp/agent/skills: not present'), r2.stdout);
  assert.match(r2.stdout, /2 added, 0 updated, 0 unchanged/);
  assert.equal(readFileSync(join(partData, 'user/omp/agent/config.yml'), 'utf8'), 'modelRoles:\n  default: zai/glm\n');
  assert.ok(!existsSync(join(partData, 'user/pi')), 'an absent item writes nothing');

  // A secret in a present item still refuses, even with most of the home absent.
  writeFileSync(join(partHome, '.omp/agent/config.yml'), `apiKey: ${FAKES['GitHub token']}\n`);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', partHome, '--data', partData], { encoding: 'utf8' });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /Nothing synced/);
  assert.ok(r2.stderr.includes('~/.omp/agent/config.yml:1: possible GitHub token'), r2.stderr);
  assert.equal(readFileSync(join(partData, 'user/omp/agent/config.yml'), 'utf8'), 'modelRoles:\n  default: zai/glm\n', 'a refused run syncs nothing');

  // An empty home: exit 0, no item captured, nothing written to the data repo.
  const emptyHome = join(tmp, 'home-empty');
  mkdirSync(emptyHome);
  const emptyData = join(tmp, 'data-empty');
  mkdirSync(emptyData);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', emptyHome, '--data', emptyData], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes('nothing to capture'), r2.stdout);
  assert.ok(!r2.stdout.includes(': captured'), r2.stdout);
  assert.ok(!existsSync(join(emptyData, 'user')), 'an empty home writes nothing to the data repo');

  // The machine shell setup never rides the snapshot: a top-level shellPath: and the
  // skills.customDirectories entries name absolute paths of the capture host, and the
  // worker that installs the snapshot cannot use them. Capture strips both and says so;
  // the rest of the config stays byte for byte.
  const shellhome = plainHome('home-shell-setup');
  // A fresh data dir: this synthetic home holds no baseline record for the shared
  // snapshots, and the stripped bytes must be read from what this run wrote.
  const dataShell = join(tmp, 'data-shell');
  mkdirSync(dataShell);
  const snapShell = rel => readFileSync(join(dataShell, 'user', rel), 'utf8');
  // The card's shape: a YAML flow list. The strip runs before the fail-closed syntax gate,
  // so the machine-only entry leaves before the gate judges the portable text — a flow list
  // in a portable key (the gate refuses those) must not take the capture down with it.
  writeFileSync(join(shellhome, '.omp/agent/config.yml'),
    'modelRoles:\n  default: zai/glm\nshellPath: C:\\Program Files\\PowerShell\\7\\pwsh.exe\n' +
    'skills:\n  customDirectories: [C:/Users/dev/omp-skills]\n  theme: portable\n');
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', shellhome, '--data', dataShell], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes('note: user/omp/agent/config.yml: dropped the machine shell setup (shellPath, skills.customDirectories)'), r2.stdout);
  const clean = snapShell('omp/agent/config.yml');
  assert.ok(!/(?:shellPath|customDirectories|[A-Za-z]:[\\/])/.test(clean), `host paths survived the capture: ${clean}`);
  assert.equal(clean, 'modelRoles:\n  default: zai/glm\nskills:\n  theme: portable\n', clean);
  // The block style captures clean the same way.
  writeFileSync(join(shellhome, '.omp/agent/config.yml'),
    'modelRoles:\n  default: zai/glm\nshellPath: C:\\Program Files\\PowerShell\\7\\pwsh.exe\n' +
    'skills:\n  customDirectories:\n    - C:/Users/dev/omp-skills\n  theme: portable\n');
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', shellhome, '--data', dataShell], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(snapShell('omp/agent/config.yml'), clean, 'block style strips to the same portable text');
  // A CRLF config (the Windows norm) strips too, after canonicalization: the capture
  // stores LF, so host keys leave and the kept lines lose their '\r'. A fresh data dir
  // keeps this run's writes readable even though the canonicalized bytes now equal the
  // shared dir's LF copy (normText is CRLF-stable).
  const dataCrlf = join(tmp, 'data-crlf');
  mkdirSync(dataCrlf);
  writeFileSync(join(shellhome, '.omp/agent/config.yml'),
    'modelRoles:\r\n  default: zai/glm\r\nshellPath: C:\\Program Files\\PowerShell\\7\\pwsh.exe\r\n' +
    'skills:\r\n  customDirectories: [C:/Users/dev/omp-skills]\r\n  theme: portable\r\n');
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', shellhome, '--data', dataCrlf], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes('note: user/omp/agent/config.yml: normalized CRLF line endings to LF'), r2.stdout);
  assert.equal(readFileSync(join(dataCrlf, 'user/omp/agent/config.yml'), 'utf8'), clean, 'CRLF strips to the canonical LF portable text');
  // The gate still judges the portable text: syntax the strip does not remove refuses, and
  // the machine shell entry next to it cannot smuggle the capture past the scan.
  writeFileSync(join(shellhome, '.omp/agent/config.yml'),
    'shellPath: C:\\x\\pwsh.exe\nnote: "pa\\u0073sword123"\n');
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', shellhome, '--data', data], { encoding: 'utf8' });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /escape in a double-quoted scalar/);

  // The shipped-skill round trip: install-user provisions a fresh home (the vendored
  // copies land in .agents/skills/<name>), sync-user captures, and install-user runs
  // again — the vendored-equal skills must stay installed, never deleted. Fails while
  // capture copies the shipped skills back into the data repo: the next install then
  // treats each captured folder as the data repo's own copy, skips the shipped install,
  // and (with upstreams.json present) deletes the home's files as no-origin rejections.
  const rtStubEnv = { ...stubEnv, SKILLSPECTOR_BIN: '' };
  const rtInstall = (h, d) => spawnSync(process.execPath,
    [join(repo, 'install-user.mjs'), '--home', h, '--skip-plugins', '--data', d],
    { encoding: 'utf8', env: rtStubEnv });
  const rtCapture = (h, d) => spawnSync(process.execPath,
    [join(repo, 'sync-user.mjs'), '--home', h, '--data', d], { encoding: 'utf8' });
  const rtShippedRoot = join(repo, 'shipped/ottr/.agents/skills');
  const shippedNames = readdirSync(rtShippedRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
  assert.ok(shippedNames.length >= 3, 'the vendored shipped tree must hold the real skills');
  const rtCounts = out => {
    const m = out.match(/(\d+) installed, (\d+) unchanged, (\d+) deleted in/);
    assert.ok(m, `install summary missing: ${out}`);
    return { installed: +m[1], unchanged: +m[2], deleted: +m[3] };
  };
  const rtHome = join(tmp, 'home-shipped-rt');
  const rtData0 = join(tmp, 'data-shipped-rt'); // the install snapshot: config.yml only
  const rtData1 = join(tmp, 'data-shipped-rt-cap'); // capture of the untouched home
  mkdirSync(rtData1); // a capture refuses a missing data dir
  mkdirSync(join(rtHome, '.omp/agent'), { recursive: true });
  writeFileSync(join(rtHome, '.omp/agent/config.yml'), 'modelRoles:\n  default: zai/glm\n');
  mkdirSync(join(rtHome, '.agents/skills/custom'), { recursive: true });
  writeFileSync(join(rtHome, '.agents/skills/custom/SKILL.md'), skillText('custom'));
  // The lock entry gives the captured custom skill an origin of its own, so the install
  // from the captured repo accepts it (a captured skill without one fails as no origin).
  writeFileSync(join(rtHome, '.agents/.skill-lock.json'), JSON.stringify({ skills: { custom: { source: 'https://example.com/custom' } } }));
  mkdirSync(join(rtData0, 'user/omp/agent'), { recursive: true });
  writeFileSync(join(rtData0, 'user/omp/agent/config.yml'), 'modelRoles:\n  default: zai/glm\n');

  // Step 1: install into a fresh home.
  let rt = rtInstall(rtHome, rtData0);
  assert.equal(rt.status, 0, `first install must provision: ${rt.stderr}`);
  for (const name of shippedNames)
    assert.ok(existsSync(join(rtHome, '.agents/skills', name, 'SKILL.md')), `first install must place ${name}`);

  // Step 2: capture. The vendored-equal skills stay out; the non-shipped one stays in.
  rt = rtCapture(rtHome, rtData1);
  assert.equal(rt.status, 0, `capture must succeed: ${rt.stderr}`);
  for (const name of shippedNames) {
    assert.ok(!existsSync(join(rtData1, 'user/agents/skills', name)), `capture must leave out the vendored-equal shipped skill ${name}`);
    assert.ok(rt.stdout.includes(`note: user/agents/skills/${name}: the bytes equal the vendored shipped copy`), `no skip note for ${name}: ${rt.stdout}`);
  }
  assert.ok(existsSync(join(rtData1, 'user/agents/skills/custom/SKILL.md')), 'a non-shipped skill still captures');

  // Step 3: install again FROM THE CAPTURED DATA REPO (the reviewer's round trip). The
  // capture left the shipped names out, so the snapshot holds only config.yml, the skill
  // lock, and custom: nothing skips or deletes a shipped skill, and the vendored bytes
  // survive. Fails while capture copies the shipped skills back: the snapshot then holds
  // each name, the install skips the shipped copy and serves the captured bytes instead.
  rt = rtInstall(rtHome, rtData1);
  assert.equal(rt.status, 0, `second install from the captured repo must succeed: ${rt.stderr}`);
  assert.ok(!rt.stdout.includes('the data repo has its own copy'), `a shipped copy must not be skipped: ${rt.stdout}`);
  assert.ok(!rt.stdout.includes('no origin'), `the captured repo must fail no item: ${rt.stdout}`);
  assert.equal(rtCounts(rt.stdout).deleted, 0, `the round trip must not delete shipped skills: ${rt.stdout}`);
  for (const name of shippedNames)
    assert.ok(readFileSync(join(rtHome, '.agents/skills', name, 'SKILL.md')).equals(readFileSync(join(rtShippedRoot, name, 'SKILL.md'))),
      `second install must keep the vendored bytes of ${name}`);
  assert.ok(existsSync(join(rtHome, '.agents/skills/custom/SKILL.md')), 'the covered custom skill installs');

  // Step 3b: the captured repo with upstreams.json present — the reviewer's destructive
  // variant. The capture fix means the repo holds no shipped copies, so the gate rejects
  // nothing: no deletion, no skip. Fails while capture copies the shipped skills back:
  // each copied skill then fails as no origin, its home files are deleted, and the skip
  // lines suppress the shipped install.
  const rtData1b = join(tmp, 'data-shipped-rt-cap-up');
  cpSync(rtData1, rtData1b, { recursive: true });
  writeFileSync(join(rtData1b, 'upstreams.json'), '{"items":[]}\n');
  rt = rtInstall(rtHome, rtData1b);
  assert.equal(rt.status, 0, `the captured repo holds no shipped copies, so upstreams must reject nothing: ${rt.stdout}`);
  assert.ok(!rt.stdout.includes('the data repo has its own copy'), `a shipped copy must not be skipped: ${rt.stdout}`);
  assert.equal(rtCounts(rt.stdout).deleted, 0, `the round trip with upstreams must not delete shipped skills: ${rt.stdout}`);
  for (const name of shippedNames)
    assert.ok(readFileSync(join(rtHome, '.agents/skills', name, 'SKILL.md')).equals(readFileSync(join(rtShippedRoot, name, 'SKILL.md'))),
      `the upstreams round trip must keep the vendored bytes of ${name}`);

  // Step 4: a data repo that already holds a captured shipped copy (a capture from before
  // the fix, or an edited capture) with upstreams.json present: the copy has no origin, so
  // the gate rejects it — and that rejection must not suppress the shipped install, whose
  // files stay in the home untouched.
  const rtData2 = join(tmp, 'data-shipped-rt-stale');
  mkdirSync(join(rtData2, 'user/agents/skills', shippedNames[0]), { recursive: true });
  copyFileSync(join(rtShippedRoot, shippedNames[0], 'SKILL.md'), join(rtData2, 'user/agents/skills', shippedNames[0], 'SKILL.md'));
  mkdirSync(join(rtData2, 'user/omp/agent'), { recursive: true });
  writeFileSync(join(rtData2, 'user/omp/agent/config.yml'), 'modelRoles:\n  default: zai/glm\n');
  writeFileSync(join(rtData2, 'upstreams.json'), '{"items":[]}\n');
  rt = rtInstall(rtHome, rtData2);
  assert.equal(rt.status, 1, `the stale copy must fail its origin gate: ${rt.stdout}`);
  assert.ok(rt.stdout.includes(`user/agents/skills/${shippedNames[0]} — no origin`), rt.stdout);
  assert.ok(!rt.stdout.includes('the data repo has its own copy'), `a rejected copy must not suppress the shipped skill: ${rt.stdout}`);
  // The snapshot rtData2 holds (deliberately) neither the lock nor custom, so those drop
  // from the record and their files may delete; a shipped file must never appear among
  // the deletions — the rejected stale copy must not strip the shipped walk's entries.
  for (const name of shippedNames)
    assert.ok(!rt.stdout.includes(`deleted  .agents/skills/${name}/`), `a rejected stale copy must not delete the shipped files of ${name}: ${rt.stdout}`);
  assert.ok(readFileSync(join(rtHome, '.agents/skills', shippedNames[0], 'SKILL.md')).equals(readFileSync(join(rtShippedRoot, shippedNames[0], 'SKILL.md'))),
    'the shipped bytes stay installed');

  // Step 5: an edited shipped skill is machine state and still captures — a byte change,
  // an extra file, and a missing file each count as edited.
  const [rtA, rtB, rtC] = shippedNames;
  const rtEditMark = 'edited on the machine' + '\n'; // not import-shaped: the zero-deps gate scans fixture text
  const rtHome2 = join(tmp, 'home-shipped-rt-edited');
  rt = rtInstall(rtHome2, rtData0);
  assert.equal(rt.status, 0, `edited-variant install must provision: ${rt.stderr}`);
  writeFileSync(join(rtHome2, '.agents/skills', rtA, 'SKILL.md'),
    Buffer.concat([readFileSync(join(rtHome2, '.agents/skills', rtA, 'SKILL.md')), Buffer.from(rtEditMark)]));
  writeFileSync(join(rtHome2, '.agents/skills', rtB, 'extra.md'), 'extra\n');
  rmSync(join(rtHome2, '.agents/skills', rtC, 'SKILL.md'));
  const rtData3 = join(tmp, 'data-shipped-rt-edited-cap');
  mkdirSync(rtData3);
  rt = rtCapture(rtHome2, rtData3);
  assert.equal(rt.status, 0, `edited-variant capture must succeed: ${rt.stderr}`);
  assert.ok(readFileSync(join(rtData3, 'user/agents/skills', rtA, 'SKILL.md'), 'utf8').endsWith(rtEditMark), 'the byte-edited skill captures');
  assert.ok(existsSync(join(rtData3, 'user/agents/skills', rtB, 'extra.md')), 'the skill with an extra file captures');
  assert.ok(existsSync(join(rtData3, 'user/agents/skills', rtC)) && !existsSync(join(rtData3, 'user/agents/skills', rtC, 'SKILL.md')), 'the skill missing a file captures');
  for (const name of shippedNames.slice(3)) {
    assert.ok(!existsSync(join(rtData3, 'user/agents/skills', name)), `capture must still leave out ${name}`);
    assert.ok(rt.stdout.includes(`note: user/agents/skills/${name}: the bytes equal the vendored shipped copy`), `no skip note for ${name}: ${rt.stdout}`);
  }
  for (const name of [rtA, rtB, rtC])
    assert.ok(!rt.stdout.includes(`note: user/agents/skills/${name}:`), `the edited skill ${name} gets no skip note: ${rt.stdout}`);

  // Step 6: the bridge shape .omp/agent/skills -> .agents/skills (architecture.test
  // allows exactly this link between two allowlisted roots). The capture walk reaches the
  // shipped bytes through the link, so the shipped-equality filter must run for the
  // .omp/agent/skills item too, or the capture writes each shipped skill as
  // user/omp/agent/skills/<name> — no recorded origin, so the next provision rejects it
  // (and can delete it) while suppressing the shipped install.
  const rtHome3 = join(tmp, 'home-shipped-rt-bridge');
  rt = rtInstall(rtHome3, rtData0);
  assert.equal(rt.status, 0, `bridge-variant install must provision: ${rt.stderr}`);
  mkdirSync(join(rtHome3, '.agents/skills/custom'), { recursive: true });
  writeFileSync(join(rtHome3, '.agents/skills/custom/SKILL.md'), skillText('custom'));
  symlinkSync(join(rtHome3, '.agents/skills'), join(rtHome3, '.omp/agent/skills'));
  const rtData4 = join(tmp, 'data-shipped-rt-bridge-cap');
  mkdirSync(rtData4);
  rt = rtCapture(rtHome3, rtData4);
  assert.equal(rt.status, 0, `bridge capture must succeed: ${rt.stderr}`);
  for (const name of shippedNames) {
    assert.ok(!existsSync(join(rtData4, 'user/agents/skills', name)), `bridge capture must leave ${name} out of user/agents/skills`);
    assert.ok(!existsSync(join(rtData4, 'user/omp/agent/skills', name)), `bridge capture must leave ${name} out of user/omp/agent/skills`);
    assert.ok(rt.stdout.includes(`note: user/omp/agent/skills/${name}: the bytes equal the vendored shipped copy`), `no bridge skip note for ${name}: ${rt.stdout}`);
  }
  assert.ok(existsSync(join(rtData4, 'user/omp/agent/skills/custom/SKILL.md')), 'the bridged custom skill still captures');

  // Stored JSON path form (specs/stored-json-path-form.md): every absolute path of either
  // platform form in a captured .json file stores under the snapshot home /root, so a sync
  // from Windows and a sync from Linux write equal bytes.
  const mcpWinDoc = { mcpServers: { x: { command: 'node', args: ['C:\\Users\\domin\\.omp\\plugins\\node_modules\\context-mode\\server.bundle.mjs'] } } };
  const mcpStoredDoc = { mcpServers: { x: { command: 'node', args: ['/root/.omp/plugins/node_modules/context-mode/server.bundle.mjs'] } } };
  // Acceptance 1 (equal bytes): capture the same file as a Windows path, as the POSIX
  // stored path, and as a POSIX path under a different home (/home/u) into separate data
  // dirs; all three captures write byte-equal output. Fails while capture keeps the machine
  // bytes: the Windows bytes differ from the POSIX bytes, and the /home/u capture kills the
  // missing absolute check — without it the /home/u bytes keep their own prefix.
  const homeStoredWin = join(tmp, 'home-stored-win');
  const homeStoredPosix = join(tmp, 'home-stored-posix');
  const homeStoredOther = join(tmp, 'home-stored-other');
  const dataStoredWin = join(tmp, 'data-stored-win');
  const dataStoredPosix = join(tmp, 'data-stored-posix');
  const dataStoredOther = join(tmp, 'data-stored-other');
  mkdirSync(join(homeStoredWin, '.omp/agent'), { recursive: true });
  mkdirSync(join(homeStoredPosix, '.omp/agent'), { recursive: true });
  mkdirSync(join(homeStoredOther, '.omp/agent'), { recursive: true });
  mkdirSync(dataStoredWin); // a capture refuses a missing data dir
  mkdirSync(dataStoredPosix);
  mkdirSync(dataStoredOther);
  const mcpOtherDoc = { mcpServers: { x: { command: 'node', args: ['/home/u/.omp/plugins/node_modules/context-mode/server.bundle.mjs'] } } };
  writeFileSync(join(homeStoredWin, '.omp/agent/mcp.json'), JSON.stringify(mcpWinDoc, null, 2) + '\n');
  writeFileSync(join(homeStoredPosix, '.omp/agent/mcp.json'), JSON.stringify(mcpStoredDoc, null, 2) + '\n');
  writeFileSync(join(homeStoredOther, '.omp/agent/mcp.json'), JSON.stringify(mcpOtherDoc, null, 2) + '\n');
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', homeStoredWin, '--data', dataStoredWin], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', homeStoredPosix, '--data', dataStoredPosix], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', homeStoredOther, '--data', dataStoredOther], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  const winStored = readFileSync(join(dataStoredWin, 'user/omp/agent/mcp.json'));
  const posixStored = readFileSync(join(dataStoredPosix, 'user/omp/agent/mcp.json'));
  const otherStored = readFileSync(join(dataStoredOther, 'user/omp/agent/mcp.json'));
  assert.ok(winStored.equals(posixStored) && winStored.equals(otherStored),
    'the Windows, /root, and /home/u captures must store equal bytes: the Windows capture keeps its C:\\ bytes and the /home/u capture keeps its /home/u bytes, which differ from the stored bytes');
  assert.ok(winStored.toString().includes('/root/.omp/plugins/'), `the stored form holds the snapshot home path: ${winStored}`);

  // Acceptance 2 (round trip): stored bytes through forTarget() to either platform, then
  // through toStoredForm(), give the stored bytes again. The dynamic import is the
  // contract API surface check: toStoredForm must exist beside forTarget.
  const storedBytes = Buffer.from(JSON.stringify(mcpStoredDoc, null, 2) + '\n');
  const { CAPTURE_ROOTS, forTarget, toStoredForm } = await import('./lib/data.mjs');
  for (const [targetHome, platform] of [['C:\\Users\\domin', 'win32'], ['/root', 'linux']]) {
    const installed = forTarget('omp/agent/mcp.json', storedBytes, { home: targetHome, platform, roots: CAPTURE_ROOTS });
    if (platform === 'win32') assert.ok(!installed.bytes.equals(storedBytes), 'the Windows install re-roots the stored path at the Windows home');
    const recaptured = toStoredForm('.omp/agent/mcp.json', installed.bytes, { roots: CAPTURE_ROOTS });
    assert.ok(recaptured.bytes.equals(storedBytes), `the stored form round trips through a ${platform} install`);
  }

  // Acceptance 5 (layer prefix): a POSIX path whose prefix is a layer dir stores as the
  // plain form: the matcher matches the root segment, never the prefix.
  const layerBytes = Buffer.from(`${JSON.stringify({ mcpServers: { x: { command: 'node', args: ['/root/.alate/layers/65ea69b7e0bd-1/.omp/plugins/x'] } } }, null, 2)}\n`);
  const layered = toStoredForm('.omp/agent/mcp.json', layerBytes, { roots: CAPTURE_ROOTS });
  assert.ok(layered.bytes.toString().includes('/root/.omp/plugins/x'), `the layer prefix disappears from the stored form: ${layered.bytes}`);
  assert.ok(!layered.bytes.toString().includes('.alate/layers/'), 'no layer prefix remains in the stored form');

  // Acceptance 3 (a path outside the known roots stores without a change): absolute but
  // no known root segment, so the capture writes the input bytes exactly, no rewrite.
  const outsideDoc = { mcpServers: { x: { command: '/usr/bin/node', args: ['/usr/local/share/tools/server.mjs'] } } };
  const outsideBytes = Buffer.from(JSON.stringify(outsideDoc, null, 2) + '\n');
  const homeStoredOutside = join(tmp, 'home-stored-outside');
  const dataStoredOutside = join(tmp, 'data-stored-outside');
  mkdirSync(join(homeStoredOutside, '.omp/agent'), { recursive: true });
  mkdirSync(dataStoredOutside);
  writeFileSync(join(homeStoredOutside, '.omp/agent/mcp.json'), outsideBytes);
  r2 = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', homeStoredOutside, '--data', dataStoredOutside], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(readFileSync(join(dataStoredOutside, 'user/omp/agent/mcp.json')).equals(outsideBytes),
    'a path outside the known roots stores byte for byte');

  // Canonical form (specs/canonical-form.md): capture writes LF text for every captured
  // file (.cmd included; binary passes through), and the note names each file whose bytes
  // the normalization changed.
  {
    const cHome = join(tmp, 'home-canonical');
    const cData = join(tmp, 'data-canonical');
    mkdirSync(join(cHome, '.omp/agent/skills/local'), { recursive: true });
    mkdirSync(join(cHome, '.omp/agent/extensions'), { recursive: true });
    mkdirSync(cData); // a capture refuses a missing data dir
    const cRun = () => spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', cHome, '--data', cData], { encoding: 'utf8' });
    const cSnap = rel => readFileSync(join(cData, 'user', rel));
    const cSkillLf = skillText('local');
    const cSkillCrlf = cSkillLf.replaceAll('\n', '\r\n');
    writeFileSync(join(cHome, '.omp/agent/skills/local/SKILL.md'), cSkillCrlf);
    // cmd.exe wants CRLF batch files, but the canonical store is LF for *.cmd too:
    // CRLF rendering happens at install, never at capture.
    writeFileSync(join(cHome, '.omp/agent/extensions/probe.cmd'), '@echo off\r\necho hi\r\n');
    const cBinary = Buffer.from([0x4d, 0x5a, 0x00, 0x90, 0x00, 0x0a, 0x62, 0x79, 0x74, 0x65, 0x73]);
    writeFileSync(join(cHome, '.omp/agent/extensions/probe.bin'), cBinary);
    let c = cRun();
    assert.equal(c.status, 0, c.stderr);
    assert.equal(cSnap('omp/agent/skills/local/SKILL.md').toString(), cSkillLf, 'a CRLF skill captures to LF bytes');
    assert.ok(c.stdout.includes('note: user/omp/agent/skills/local/SKILL.md: normalized CRLF line endings to LF'), c.stdout);
    assert.equal(cSnap('omp/agent/extensions/probe.cmd').toString(), '@echo off\necho hi\n', 'a CRLF .cmd captures to LF bytes');
    assert.ok(c.stdout.includes('note: user/omp/agent/extensions/probe.cmd: normalized CRLF line endings to LF'), c.stdout);
    assert.ok(cSnap('omp/agent/extensions/probe.bin').equals(cBinary), 'a binary file stores byte-identical');
    assert.ok(!c.stdout.includes('probe.bin: normalized'), 'a binary file gets no normalization note');
    assert.match(c.stdout, /3 added, 0 updated, 0 unchanged/);
    // Second capture of the unchanged home: fingerprints are CRLF-insensitive, so the run
    // writes nothing. The note still names the machine bytes — the home keeps its CRLF
    // copy (the capture never writes the home), so normalization runs on every capture
    // until a provision brings the canonical bytes down.
    const cStored = cSnap('omp/agent/skills/local/SKILL.md');
    c = cRun();
    assert.equal(c.status, 0, c.stderr);
    assert.match(c.stdout, /0 added, 0 updated, 3 unchanged/);
    assert.ok(cSnap('omp/agent/skills/local/SKILL.md').equals(cStored), 'the second capture writes nothing');
    // A provisioned home holds the canonical bytes: no file changes, and the notes go quiet.
    writeFileSync(join(cHome, '.omp/agent/skills/local/SKILL.md'), cSkillLf);
    writeFileSync(join(cHome, '.omp/agent/extensions/probe.cmd'), '@echo off\necho hi\n');
    c = cRun();
    assert.equal(c.status, 0, c.stderr);
    assert.match(c.stdout, /0 added, 0 updated, 3 unchanged/);
    assert.ok(!c.stdout.includes(': normalized CRLF line endings to LF'), 'canonical machine bytes need no note');
    assert.ok(cSnap('omp/agent/skills/local/SKILL.md').equals(cStored), 'the canonical home writes nothing');
    // Repo churn pin: the committed snapshot holds LF and the machine copy holds the same
    // text as CRLF. Fingerprints are CRLF-insensitive, so the capture reports unchanged;
    // the note still names the machine bytes (normalization runs before the baseline
    // decision), and the data file stays LF on disk.
    writeFileSync(join(cHome, '.omp/agent/skills/local/SKILL.md'), cSkillCrlf);
    c = cRun();
    assert.equal(c.status, 0, c.stderr);
    assert.match(c.stdout, /0 added, 0 updated, 3 unchanged/);
    assert.ok(c.stdout.includes('note: user/omp/agent/skills/local/SKILL.md: normalized CRLF line endings to LF'), c.stdout);
    assert.ok(cSnap('omp/agent/skills/local/SKILL.md').equals(cStored), 'the LF snapshot stays untouched');
  }

  // Property checks (fuzz tier via forAll in lib/data.mjs). Gate: 200 runs, fixed seed
  // 42; PROP_RUNS=<n> re-seeds randomly for the review deep tier.
  {
    // The YAML syntax gate never throws on any input and always returns issue strings.
    forAll((rand, size) => {
      const chars = ['a', 'Z', '0', ':', ' ', '  ', '"', "'", '#', '-', '|', '>', '&', '*', '!', '%', '@', '?', '[', ']', '{', '}', ',', '`', '\\', '\t', 'k: v', '\n'];
      let s = '';
      for (let i = 0, n = 1 + Math.floor(rand() * (size + 2)); i < n; i++) s += chars[Math.floor(rand() * chars.length)];
      return s;
    }, text => {
      const issues = yamlProblems(text, 'c.yml');
      assert.ok(Array.isArray(issues) && issues.every(x => typeof x === 'string'), `issue list for ${JSON.stringify(text.slice(0, 30))}`);
    });

    // Fail closed: a secret-named key embedded in a construct the scanner cannot decode
    // exactly never passes clean (the capture refuses, so the per-key value scan in
    // sync-user.mjs never has to judge undecodable syntax).
    const HIDDEN = [
      t => `opts: {${t}}\n`,                                   // flow mapping
      t => `${t.slice(0, t.indexOf(':'))}: "a\\\\b"\n`,        // escape in a double-quoted scalar
      t => `&anchor ${t}\n`,                                   // anchor
      t => `*alias ${t}\n`,                                    // alias
      t => `!!str ${t}\n`,                                     // tag
      t => `<<: ${t}\n`,                                       // merge key
      t => `%TAG !e! tag:x\n${t}\n`,                           // directive
      t => `---\n${t}\n---\n${t}\n`,                           // multi-document file
      t => `block: |\n  ${t}\n`,                               // block scalar
      t => `${t.slice(0, t.indexOf(':'))}: "open\nnever closed\n`, // scalar spans lines
    ];
    forAll(rand => {
      const key = ['apiKey', 'secret_token', 'myPassword', 'private_key', 'AUTHORIZATION', 'credential'][Math.floor(rand() * 6)];
      return HIDDEN[Math.floor(rand() * HIDDEN.length)](`${key}: sk-test-literal`);
    }, text => {
      assert.ok(yamlProblems(text, 'c.yml').length > 0, `hidden credential pair must not scan clean: ${JSON.stringify(text)}`);
    });

    // The memory-backend strip is idempotent, and a config without a top-level memory key
    // stays byte for byte (a BOM can only sit ahead of the text's first key).
    const MEM_LINES = ['a: v', 'memory:', '"memory":', "'memory':", '  backend: hindsight', '  backend: mnemopi',
      '  other: keep', '    deeper: backend: x', '  # note', '', 'b: w', 'theme:', '  dark: x'];
    forAll((rand, size) => {
      const lines = Array.from({ length: Math.floor(rand() * (size + 4)) }, () => MEM_LINES[Math.floor(rand() * MEM_LINES.length)]);
      const text = lines.join('\n') + (rand() < 0.5 ? '\n' : '');
      return rand() < 0.2 ? `\uFEFF${text}` : text;
    }, text => {
      const out = withoutMemoryBackend(text);
      assert.equal(withoutMemoryBackend(out), out, `the strip is idempotent: ${JSON.stringify(text)}`);
      if (!/^(?:\uFEFF)?(?:memory|"(?:memory)"|'(?:memory)')[ \t]*:/m.test(text))
        assert.equal(out, text, `no top-level memory key, no change: ${JSON.stringify(text)}`);
    });

    // The host-path strip: exact shapes, then the same two properties as the memory
    // backend over a line soup (flow and block customDirectories values, shellPath entries,
    // sequence items at the parent key's indent, comments, blanks, quoted keys, a BOM).
    const HOST_CASES = [
      ['a: v\nskills:\n  customDirectories: [C:/u/one, C:/u/two]\n  other: keep\nb: w\n', 'a: v\nskills:\n  other: keep\nb: w\n'],
      ['skills:\n  customDirectories:\n    - C:/a\n    - C:/b\n  other: keep\n', 'skills:\n  other: keep\n'],
      ['skills:\n  customDirectories:\n  - C:/a\n  - C:/b\n  other: keep\n', 'skills:\n  other: keep\n'],
      ['a: v\nskills:\n  customDirectories:\n  - C:/a\nb: w\n', 'a: v\nb: w\n'],
      ['shellPath: C:\\Prog\\pwsh.exe\na: v\n', 'a: v\n'],
      ['a: v\nshellPath: C:\\x', 'a: v\n'], // a dropped tail gets the terminator back
      ['"shellPath": C:\\x\n\'skills\':\n  "customDirectories": [C:/a]\n', ''],
      ['\uFEFFshellPath: C:\\x\na: v\n', 'a: v\n'],
      ['skills:\n  custom:\n    customDirectories: [C:/a]\n', 'skills:\n  custom:\n    customDirectories: [C:/a]\n'], // deeper than a direct child: stays
      ['shell: x\nshellPathX: y\nskills2:\n  customDirectoriesX: [C:/a]\n', 'shell: x\nshellPathX: y\nskills2:\n  customDirectoriesX: [C:/a]\n'],
      ['skills:\n  customDirectories: [C:/a]\n  # about otherDirs\n  otherDirs: [D:/b]\n', 'skills:\n  # about otherDirs\n  otherDirs: [D:/b]\n'], // a flow entry ends on its key line: the comment stays
      ['skills:\n  customDirectories:\n  - C:/a\n  # about otherDirs\n  otherDirs: [D:/b]\n', 'skills:\n  otherDirs: [D:/b]\n'], // a block entry's region ends at the next sibling: the comment between goes with it
      ['theme:\n  dark: x\n', 'theme:\n  dark: x\n'],
      ['a: v', 'a: v'], // no final newline, nothing dropped: byte for byte
      ['skills:', 'skills:'],
      // A CRLF config (the Windows norm) strips identically: every kept line keeps its '\r'.
      ['a: v\r\nskills:\r\n  customDirectories: [C:/a]\r\n  other: keep\r\n', 'a: v\r\nskills:\r\n  other: keep\r\n'],
      ['shellPath: C:\\x\r\na: v\r\n', 'a: v\r\n'],
      ['skills:\r\n  customDirectories:\r\n    - C:/a\r\nb: w\r\n', 'b: w\r\n'],
    ];
    for (const [input, want] of HOST_CASES)
      assert.equal(withoutHostPaths(input), want, `strip of ${JSON.stringify(input)}`);
    // Install strips only the customDirectories entries (shellPath: false): shellPath stays.
    assert.equal(withoutHostPaths('shellPath: /bin/bash\nskills:\n  customDirectories: [/x]\n  other: keep\n', { shellPath: false }),
      'shellPath: /bin/bash\nskills:\n  other: keep\n', 'shellPath: false keeps shellPath, drops customDirectories');
    assert.equal(withoutHostPaths('shellPath: /bin/bash\n', { shellPath: false }), 'shellPath: /bin/bash\n', 'shellPath alone stays');
    // Shapes the review found (send-back 1): a comment on either key line, a tagged block
    // list (items deeper or at the parent's indent), and a multi-line flow list whose
    // continuation lines sit deeper. Each strips to valid block YAML; the comment after a
    // value on the key line still stays with the next sibling.
    for (const [input, want] of [
      ['skills: # enabled skills\n  customDirectories:\n    - /a\n  other: keep\n', 'skills: # enabled skills\n  other: keep\n'],
      ['skills:\n  customDirectories: # local paths\n    - /a\n  other: keep\n', 'skills:\n  other: keep\n'],
      ['skills:\n  customDirectories: !!seq\n    - /a\n  other: keep\n', 'skills:\n  other: keep\n'],
      ['skills:\n  customDirectories: !!seq\n  - /a\n  other: keep\n', 'skills:\n  other: keep\n'],
      ['skills:\n  customDirectories: [\n    /a,\n    /b ]\n  # about other\n  other: keep\n', 'skills:\n  # about other\n  other: keep\n'],
      ['skills: #\r\n  customDirectories: #c\r\n    - /a\r\n  other: keep\r\n', 'skills: #\r\n  other: keep\r\n'],
      ['skills:#x\n  customDirectories: [/a]\n', 'skills:#x\n  customDirectories: [/a]\n'], // `skills:#x` is no key line: stays
    ]) assert.equal(withoutHostPaths(input, { shellPath: false }), want, `strip of ${JSON.stringify(input)}`);

    const HOST_LINES = ['a: v', 'shellPath: C:\\x\\pwsh.exe', '"shellPath": C:\\x', "'shellPath': C:\\x",
      'skills:', '"skills":', "'skills':", '  customDirectories: [C:/u]', '  customDirectories:',
      '  - C:/a', '    - C:/d', '  other: keep', '    deeper: x', '  # note', '', 'b: w', 'theme:', '  dark: x', '- C:/top',
      'skills: # s', '  customDirectories: # c', '  customDirectories: !!seq', '  customDirectories: [', '    C:/e ]'];
    const PLAIN_LINES = HOST_LINES.filter(l => !/shellPath|[Cc]ustomDirectories|skills/.test(l));
    forAll((rand, size) => {
      const lines = Array.from({ length: Math.floor(rand() * (size + 4)) }, () => HOST_LINES[Math.floor(rand() * HOST_LINES.length)]);
      const text = lines.join('\n') + (rand() < 0.5 ? '\n' : '');
      return rand() < 0.2 ? `\uFEFF${text}` : text;
    }, text => {
      const out = withoutHostPaths(text);
      assert.equal(withoutHostPaths(out), out, `the strip is idempotent: ${JSON.stringify(text)}`);
      const dirs = withoutHostPaths(text, { shellPath: false });
      assert.equal(withoutHostPaths(dirs, { shellPath: false }), dirs, `the install strip is idempotent: ${JSON.stringify(text)}`);
    });
    forAll((rand, size) => {
      const lines = Array.from({ length: Math.floor(rand() * (size + 4)) }, () => PLAIN_LINES[Math.floor(rand() * PLAIN_LINES.length)]);
      return lines.join('\n') + (rand() < 0.5 ? '\n' : '');
    }, text => {
      assert.equal(withoutHostPaths(text), text, `no host keys, no change: ${JSON.stringify(text)}`);
    });
  }

  // Onboarding (OTTR-944 follow-up): a fresh data repo copied from examples/data holds
  // placeholder snapshots the first capture must replace (the template's config.yml says
  // so). Without a baseline record, that first capture refuses; --first adopts the
  // machine copies and seeds the baselines.
  {
    const onHome = join(tmp, 'home-onboarding');
    const onData = join(tmp, 'data-onboarding');
    cpSync(fileURLToPath(new URL('./examples/data', import.meta.url)), onData, { recursive: true });
    mkdirSync(join(onHome, '.omp/agent'), { recursive: true });
    const realConfig = 'modelRoles:\n  default: zai/glm\n';
    writeFileSync(join(onHome, '.omp/agent/config.yml'), realConfig);
    const onRun = (...extra) => spawnSync(process.execPath,
      [join(repo, 'sync-user.mjs'), '--home', onHome, '--data', onData, ...extra], { encoding: 'utf8' });
    const onSnap = rel => readFileSync(join(onData, 'user', rel), 'utf8');
    const placeholder = readFileSync(fileURLToPath(new URL('./examples/data/user/omp/agent/config.yml', import.meta.url)), 'utf8');
    let r4 = onRun();
    assert.equal(r4.status, 1);
    assert.match(r4.stderr, /no baseline: the snapshot .+user.omp.agent.config.yml and the machine file .+.omp.agent.config.yml differ/);
    assert.equal(onSnap('omp/agent/config.yml'), placeholder, 'the refusal leaves the template placeholder alone');
    r4 = onRun('--first');
    assert.equal(r4.status, 0, r4.stderr);
    assert.equal(onSnap('omp/agent/config.yml'), realConfig, 'the first capture replaces the template placeholder');
    assert.equal(JSON.parse(readFileSync(join(onHome, '.alate/captured-user.json'), 'utf8'))['omp/agent/config.yml'],
      fingerprint('omp/agent/config.yml', Buffer.from(realConfig)), '--first seeds the baseline');
    r4 = onRun();
    assert.equal(r4.status, 0, r4.stderr);
    assert.match(r4.stdout, /0 added, 0 updated, 1 unchanged/);
  }

  // --- capture baseline (ALAT-154): the capture keeps a newer committed snapshot ---
  // The state file records, per machine and per file, the snapshot bytes the last capture
  // wrote; a one-sided snapshot change keeps the committed snapshot (the capture never
  // writes the home; the next provision installs it), a two-sided change refuses.
  {
    const bHome = join(tmp, 'home-baseline');
    const bData = join(tmp, 'data-baseline');
    mkdirSync(join(bHome, '.omp/agent'), { recursive: true });
    mkdirSync(bData);
    const bRun = () => spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', bHome, '--data', bData], { encoding: 'utf8' });
    const bSnap = join(bData, 'user/omp/agent/config.yml');
    const bMachine = join(bHome, '.omp/agent/config.yml');
    const bState = join(bHome, '.alate/captured-user.json');
    const bBase = text => fingerprint('omp/agent/config.yml', Buffer.from(text));
    writeFileSync(bMachine, 'modelRoles:\n  default: zai/glm\n');
    let r3 = bRun();
    assert.equal(r3.status, 0, r3.stderr);
    assert.match(r3.stdout, /1 added, 0 updated, 0 unchanged/);
    assert.match(r3.stdout, /1 captured files had no baseline and were captured as today/);
    assert.equal(JSON.parse(readFileSync(bState, 'utf8'))['omp/agent/config.yml'], bBase('modelRoles:\n  default: zai/glm\n'), 'the first capture records its baseline');

    // The snapshot moves (a commit from another machine) while the machine stays: the
    // capture keeps the committed snapshot, writes nothing, and says so.
    writeFileSync(bSnap, 'modelRoles:\n  default: board/glm\n');
    r3 = bRun();
    assert.equal(r3.status, 0, r3.stderr);
    assert.match(r3.stdout, /note: user\/omp\/agent\/config\.yml: the committed snapshot changed elsewhere and this machine still holds the captured state; kept the snapshot \(provision the machine to get it\)/);
    assert.equal(readFileSync(bSnap, 'utf8'), 'modelRoles:\n  default: board/glm\n', 'the committed snapshot stays');
    assert.equal(readFileSync(bMachine, 'utf8'), 'modelRoles:\n  default: zai/glm\n', 'the capture never writes the home');
    assert.match(r3.stdout, /0 added, 0 updated, 0 unchanged, 1 kept/);
    assert.equal(JSON.parse(readFileSync(bState, 'utf8'))['omp/agent/config.yml'], bBase('modelRoles:\n  default: zai/glm\n'), 'kept leaves the baseline at the captured state');

    // Machine and snapshot both moved: the capture refuses and writes nothing.
    writeFileSync(bMachine, 'modelRoles:\n  default: local/glm\n');
    writeFileSync(bSnap, 'modelRoles:\n  default: board2/glm\n');
    r3 = bRun();
    assert.equal(r3.status, 1);
    assert.match(r3.stderr, /conflict: the snapshot .+user.omp.agent.config.yml and the machine file .+.omp.agent.config.yml both changed since the last capture; resolve by hand/);
    assert.equal(readFileSync(bSnap, 'utf8'), 'modelRoles:\n  default: board2/glm\n', 'a conflict leaves the snapshot alone');
    assert.equal(readFileSync(bMachine, 'utf8'), 'modelRoles:\n  default: local/glm\n', 'a conflict leaves the machine alone');
    assert.equal(JSON.parse(readFileSync(bState, 'utf8'))['omp/agent/config.yml'], bBase('modelRoles:\n  default: zai/glm\n'), 'a conflict leaves the baseline alone');

    // No baseline record, machine copy differs from the snapshot -> refuse this file:
    rmSync(bState);
    writeFileSync(bMachine, 'modelRoles:\n  default: local2/glm\n');
    r3 = bRun();
    assert.equal(r3.status, 1);
    assert.match(r3.stderr, /no baseline: the snapshot .+user.omp.agent.config.yml and the machine file .+.omp.agent.config.yml differ and no capture baseline exists; wrote nothing for it \(machine sha256 [0-9a-f]{64}, snapshot sha256 [0-9a-f]{64}\)/);
    assert.equal(readFileSync(bSnap, 'utf8'), 'modelRoles:\n  default: board2/glm\n', 'the refusal leaves the snapshot alone');
    assert.equal(readFileSync(bMachine, 'utf8'), 'modelRoles:\n  default: local2/glm\n', 'the refusal leaves the machine alone');
    assert.doesNotMatch(r3.stdout, /had no baseline/);

    // a provision ends the refusal: the home takes the snapshot, and the next capture seeds the baseline
    writeFileSync(bMachine, 'modelRoles:\n  default: board2/glm\n');
    r3 = bRun();
    assert.equal(r3.status, 0, r3.stderr);
    assert.match(r3.stdout, /0 added, 0 updated, 1 unchanged/);
    assert.equal(JSON.parse(readFileSync(bState, 'utf8'))['omp/agent/config.yml'], bBase('modelRoles:\n  default: board2/glm\n'), 'the provisioned pair seeds its baseline');

    // no record, machine copy equals the snapshot: seeds the baseline, exits 0
    writeFileSync(bMachine, 'modelRoles:\n  default: local4/glm\n');
    writeFileSync(bSnap, 'modelRoles:\n  default: local4/glm\n');
    rmSync(bState);
    r3 = bRun();
    assert.equal(r3.status, 0, r3.stderr);
    assert.match(r3.stdout, /0 added, 0 updated, 1 unchanged/);
    assert.doesNotMatch(r3.stdout, /had no baseline/);
    assert.equal(JSON.parse(readFileSync(bState, 'utf8'))['omp/agent/config.yml'], bBase('modelRoles:\n  default: local4/glm\n'), 'the unchanged pair seeds its baseline');

    // A corrupt baseline file is named, never silently discarded; with it, a differing
    // machine copy counts as no baseline and is refused, while equal bytes still pass.
    writeFileSync(bState, 'not json');
    writeFileSync(bMachine, 'modelRoles:\n  default: local3/glm\n');
    r3 = bRun();
    assert.equal(r3.status, 1);
    assert.match(r3.stdout, /is not a valid capture baseline/);
    assert.match(r3.stderr, /no baseline: the snapshot .* and the machine file .* differ/);
    assert.equal(readFileSync(bState, 'utf8'), 'not json', 'a corrupt baseline file is left as-is');
    writeFileSync(bMachine, 'modelRoles:\n  default: local4/glm\n');
    r3 = bRun();
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(readFileSync(bState, 'utf8'), 'not json', 'a corrupt baseline file is left as-is');
  }

  // An unreadable vendored shipped tree must refuse the capture with the real errno, never
  // the JSDoc cast text (d30e737). The isolated home and data keep the shared fixture home
  // untouched for the sections above, and the sandbox rename repairs itself in finally.
  {
    const skillsDir = join(repo, 'shipped', 'ottr', '.agents', 'skills');
    const backup = `${skillsDir}.missing-bak`;
    const probeHome = join(tmp, 'home-shipped-missing');
    const probeData = join(tmp, 'data-shipped-missing');
    mkdirSync(join(probeHome, '.agents/skills/probe'), { recursive: true });
    writeFileSync(join(probeHome, '.agents/skills/probe/SKILL.md'), skillText('probe'));
    mkdirSync(probeData, { recursive: true });
    renameSync(skillsDir, backup);
    try {
      const r = spawnSync(process.execPath, [join(repo, 'sync-user.mjs'), '--home', probeHome, '--data', probeData], { encoding: 'utf8' });
      assert.equal(r.status, 1, 'an unreadable vendored shipped tree refuses the capture');
      assert.match(r.stderr, /the vendored shipped skills tree is missing or unreadable \(ENOENT/);
      assert.doesNotMatch(r.stderr, /\*\/ \(err\)/, 'no JSDoc cast text leaks into the capture refusal');
    } finally {
      renameSync(backup, skillsDir);
    }
  }

  console.log('sync-user.mjs ok');
} finally {
  if (!keepTemp()) rmSync(tmp, { recursive: true, force: true });
}
