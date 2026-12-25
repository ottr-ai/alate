// Self-check for server.ts: node server.test.mjs
// Hermetic: a fixture origin repo, config file and HOME all live in a temp dir; the server runs on an ephemeral port.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as createStallServer } from 'node:net';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { forAll, isGitSegment, keepTemp } from './lib/data.mjs';

import { checklistRows, diffLines, listNames, setListName } from './web/diff.mjs';
import { gitSpawnDeadline, originCovers, withoutOrigin, withOwnText } from './web/dashboard.mjs';
import { mergeLineSources, mergeNamedSources, parseNameList } from './lib/bundles.mjs';
import { checkUpdates, cmpVer, initUpdates, isValidUpdateRecord, loadUpdates, rowErrorText } from './lib/updates.mjs';
import { SHIPPED_REPO, SHIPPED_PIN, shippedSkills } from './lib/shipped.mjs';
import { makeServerFixture } from './lib/server-fixture.mjs';

// ALAT-191 digest regressions start
{
  // The public seam is checkUpdates -> loadUpdates. All source bytes stay in this fixture.
  const savedEnv = new Map(['ALATE_TEST_GITHUB_API_BASE', 'ALATE_TEST_FETCH_TIMEOUT_MS'].map(key => [key, process.env[key]]));
  const savedFetch = globalThis.fetch;
  const stalledResponses = new Map();
  const finishStalledResponses = () => {
    for (const [res, body] of stalledResponses) res.end(body);
    stalledResponses.clear();
  };
  const commit = '72d06f52a2482885d9a64bd24b291c6e8628942c';
  const folderSha = 'd'.repeat(40);
  const oldFolderSha = 'e'.repeat(40);
  const oldDate = '2020-01-01T00:00:00Z';
  const repositories = new Map();
  const requests = [];
  const databases = [];
  const regular = (path, bytes, mode = '100644') => ({ path, bytes: Buffer.from(bytes), mode });
  const installed = [regular('SKILL.md', '# Test skill\n'), regular('nested/run.sh', '#!/bin/sh\n', '100755')];

  // This oracle builds a directory hierarchy, then hashes one concatenated byte sequence.
  // The production checker instead reads GitHub trees and blobs.
  const cliDigest = files => {
    const root = new Map();
    for (const file of files) {
      if (!['100644', '100755'].includes(file.mode)) continue;
      const parts = file.path.split('/');
      if (parts.slice(0, -1).some(part => part === '.git' || part === 'node_modules')) continue;
      let dir = root;
      for (const part of parts.slice(0, -1)) {
        if (!dir.has(part)) dir.set(part, new Map());
        dir = dir.get(part);
      }
      dir.set(parts.at(-1), file.bytes);
    }
    const flat = new Map();
    const walk = (dir, prefix) => {
      for (const [name, value] of dir) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (value instanceof Map) walk(value, path);
        else flat.set(path, value);
      }
    };
    walk(root, '');
    const bytes = [...flat.keys()].sort((a, b) => a.localeCompare(b))
      .flatMap(path => [Buffer.from(path), flat.get(path)]);
    return createHash('sha256').update(Buffer.concat(bytes)).digest('hex');
  };

  const sourceTree = (files, dir = 'skills/k', sha = folderSha) => {
    const entries = new Map([[dir, { path: dir, type: 'tree', mode: '040000', sha }]]);
    const blobs = new Map();
    for (const file of files) {
      const path = `${dir}/${file.path}`;
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/');
        if (!entries.has(parent)) entries.set(parent, { path: parent, type: 'tree', mode: '040000', sha: folderSha });
      }
      const objectSha = createHash('sha1').update(file.bytes).digest('hex');
      entries.set(path, {
        path, type: file.mode === '160000' ? 'commit' : 'blob', mode: file.mode, sha: objectSha,
        url: `http://127.0.0.1:${gh.address().port}/untrusted/do-not-fetch`,
      });
      blobs.set(objectSha, { encoding: 'base64', content: file.bytes.toString('base64'), size: file.bytes.length });
    }
    return { tree: [...entries.values()], blobs, truncated: false };
  };
  const release = (tag, publishedAt = oldDate) => ({
    tag_name: tag, draft: false, prerelease: false, published_at: publishedAt,
    html_url: `https://github.com/fake/digest/releases/tag/${tag}`,
  });
  const addRepo = (name, files, { mode = 'path', recent = false, missing = false, previous = installed } = {}) => {
    const currentTree = missing ? { tree: [], blobs: new Map(), truncated: false } : sourceTree(files);
    const repo = {
      releases: mode === 'release' ? [release('v2.0.0', recent ? new Date().toISOString() : oldDate), release('v1.0.0')] : [],
      trees: new Map([[commit, currentTree], ['HEAD', currentTree], ['v2.0.0', currentTree], ['v1.0.0', sourceTree(previous, 'skills/k', oldFolderSha)]]),
      fault: null,
    };
    repositories.set(name, repo);
    return repo;
  };
  const makeDb = skills => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    db.exec('CREATE TABLE files (path TEXT PRIMARY KEY, content BLOB NOT NULL)');
    initUpdates(db);
    db.prepare('INSERT INTO files (path, content) VALUES (?, ?)').run('user/agents/.skill-lock.json', JSON.stringify({ skills }));
    return db;
  };
  const lock = (name, hash, dir = 'skills/k') => ({
    sourceUrl: `https://github.com/fake/${name}`, skillPath: `${dir}/SKILL.md`, skillFolderHash: hash, ref: commit,
  });
  const age = (db, name) => db.prepare('INSERT OR REPLACE INTO update_seen (key, seenAt) VALUES (?, ?)').run(`skill:${name}|${commit}`, oldDate);
  const read = async (db, name) => {
    await checkUpdates(db, { securityFastPath: false });
    const row = loadUpdates(db).updates.find(value => value.name === name);
    assert.ok(row, `${name}: the checker returns the skill row`);
    return row;
  };
  const expectState = (name, row, current, latest, target) => {
    assert.deepEqual([row.current, row.latest, row.target, row.error ?? null], [current, latest, target, null], `${name}: comparison and target state`);
  };
  const gh = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    requests.push({ path: url.pathname, sha: url.searchParams.get('sha'), folder: url.searchParams.get('path') });
    res.setHeader('content-type', 'application/json');
    const match = /^\/repos\/fake\/([^/]+)(.*)$/.exec(url.pathname);
    const repo = match && repositories.get(match[1]);
    const send = body => res.end(JSON.stringify(body));
    if (repo) {
      const path = match[2];
      if (path === '/releases') return send(repo.releases);
      if (path === '') return send({ archived: false });
      if (path === '/commits') return send([{ sha: commit, html_url: `https://github.com/fake/${match[1]}/commit/${commit}` }]);
      if (path.startsWith('/commits/')) return send({ sha: commit });
      if (path.startsWith('/compare/')) return send({ files: [] });
      if (path.startsWith('/git/trees/')) {
        const tree = repo.trees.get(decodeURIComponent(path.slice('/git/trees/'.length)));
        if (tree) {
          if (repo.fault === 'missing-tree') return send({ truncated: false });
          const invalidFile = {
            'invalid-tree-path': { path: null },
            'invalid-tree-type': { type: null },
            'invalid-blob-sha': { sha: 'not-a-blob-sha' },
            'unsupported-file-mode': { mode: '100600' },
            'missing-file-sha': { sha: undefined },
          }[repo.fault];
          if (invalidFile) return send({
            tree: tree.tree.map(entry => entry.type === 'blob' ? { ...entry, ...invalidFile } : entry),
            truncated: false,
          });
          return send({ tree: tree.tree, truncated: repo.fault === 'truncated' || tree.truncated });
        }
      }
      if (path.startsWith('/git/blobs/')) {
        const sha = path.slice('/git/blobs/'.length);
        const blob = [...repo.trees.values()].map(tree => tree.blobs.get(sha)).find(Boolean);
        if (blob) {
          if (repo.fault === 'failed-blob') { res.statusCode = 503; return send({ message: 'fixture blob failure' }); }
          if (repo.fault === 'invalid-blob-shape') return send(null);
          if (repo.fault === 'blob-timeout-headers' || repo.fault === 'blob-timeout-body') {
            const body = JSON.stringify(blob);
            const split = repo.fault === 'blob-timeout-body' ? Math.floor(body.length / 2) : 0;
            if (split) {
              res.flushHeaders();
              res.write(body.slice(0, split));
            }
            stalledResponses.set(res, body.slice(split));
            return;
          }
          if (repo.fault === 'invalid-base64') return send({ ...blob, content: '@@not-base64@@' });
          if (repo.fault === 'invalid-encoding') return send({ ...blob, encoding: 'utf-8' });
          if (repo.fault === 'invalid-size') return send({ ...blob, size: blob.size + 1 });
          return send(blob);
        }
      }
    }
    res.statusCode = 404;
    send({ message: 'fixture route not found' });
  });
  await new Promise(resolve => gh.listen(0, '127.0.0.1', resolve));
  try {
    process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${gh.address().port}`;

    // Keep the two original failures first. The ref is a full commit, not a release tag.
    for (const mode of ['path', 'release']) {
      const name = `sha256-unchanged-${mode}`;
      addRepo(name, installed, { mode });
      const db = makeDb({ [name]: lock(name, cliDigest(installed)) });
      age(db, name);
      const row = await read(db, name);
      expectState(name, row, mode === 'path' ? commit : 'v2.0.0', mode === 'path' ? commit : 'v2.0.0', null);
      if (mode === 'path') {
        assert.ok(requests.some(hit => hit.path === `/repos/fake/${name}/commits` && hit.sha === commit && hit.folder === 'skills/k'), `${name}: the exact commit ref and folder reach the commits endpoint`);
        assert.ok(requests.some(hit => hit.path === `/repos/fake/${name}/git/trees/${commit}`), `${name}: the exact commit ref reaches the tree endpoint`);
      }
    }

    const changes = [
      ['nested', [...installed, regular('nested/deep/value.txt', 'new nested bytes\n')]],
      ['binary', [installed[0], regular('nested/run.sh', [0, 255, 128, 10, 0], '100755')]],
      ['rename', [installed[0], { ...installed[1], path: 'nested/renamed.sh' }]],
    ];
    for (const [change, files] of changes) {
      for (const mode of ['path', 'release']) {
        const name = `sha256-changed-${change}-${mode}`;
        addRepo(name, files, { mode });
        const db = makeDb({ [name]: lock(name, cliDigest(installed)) });
        age(db, name);
        const row = await read(db, name);
        expectState(name, row, mode === 'path' ? cliDigest(installed) : 'v1.0.0', mode === 'path' ? commit : 'v2.0.0', mode === 'path' ? commit : 'v2.0.0');
      }
    }

    {
      const name = 'sha256-first-seen-path';
      addRepo(name, changes[0][1]);
      const db = makeDb({ [name]: lock(name, cliDigest(installed)) });
      expectState(name, await read(db, name), cliDigest(installed), commit, null);
      age(db, name);
      expectState(`${name}-mature`, await read(db, name), cliDigest(installed), commit, commit);
    }
    {
      const name = 'sha256-release-age';
      const repo = addRepo(name, changes[0][1], { mode: 'release', recent: true });
      const db = makeDb({ [name]: lock(name, cliDigest(installed)) });
      expectState(name, await read(db, name), 'v1.0.0', 'v2.0.0', null);
      repo.releases[0].published_at = oldDate;
      expectState(`${name}-mature`, await read(db, name), 'v1.0.0', 'v2.0.0', 'v2.0.0');
    }

    for (const mode of ['path', 'release']) {
      for (const changed of [false, true]) {
        const name = `legacy-40hex-${changed ? 'changed' : 'unchanged'}-${mode}`;
        addRepo(name, installed, { mode });
        const hash = changed ? oldFolderSha : folderSha;
        const db = makeDb({ [name]: lock(name, hash) });
        age(db, name);
        const latest = mode === 'path' ? commit : 'v2.0.0';
        expectState(name, await read(db, name), changed ? (mode === 'path' ? hash : 'v1.0.0') : latest, latest, changed ? latest : null);
        assert.equal(requests.filter(hit => hit.path.startsWith(`/repos/fake/${name}/git/blobs/`)).length, 0, `${name}: tree SHA locks do not fetch blob bytes`);
      }
      const name = `sha256-missing-folder-${mode}`;
      addRepo(name, installed, { mode, missing: true });
      const db = makeDb({ [name]: lock(name, cliDigest(installed)) });
      age(db, name);
      const row = await read(db, name);
      assert.deepEqual([row.removed, row.target, row.error ?? null], [true, null, null], `${name}: a missing folder remains a removal notice`);
    }

    for (const mode of ['path', 'release']) {
      const name = `sha256-ignored-entries-${mode}`;
      const ignored = [
        regular('.git/config', 'ignored root git'), regular('node_modules/a/index.js', 'ignored root dependency'),
        regular('nested/.git/config', 'ignored nested git'), regular('nested/node_modules/a/index.js', 'ignored nested dependency'),
        regular('linked', '../SKILL.md', '120000'), regular('submodule', 'submodule commit', '160000'),
      ];
      addRepo(name, [...ignored, ...installed].reverse(), { mode });
      const db = makeDb({ [name]: lock(name, cliDigest(installed)) });
      age(db, name);
      const latest = mode === 'path' ? commit : 'v2.0.0';
      expectState(name, await read(db, name), latest, latest, null);
      const ignoredShas = ignored.map(file => createHash('sha1').update(file.bytes).digest('hex'));
      assert.equal(requests.filter(hit => ignoredShas.some(sha => hit.path === `/repos/fake/${name}/git/blobs/${sha}`)).length, 0, `${name}: excluded entries never fetch blobs`);
    }

    for (const fault of [
      'truncated', 'missing-tree', 'invalid-tree-path', 'invalid-tree-type',
      'invalid-blob-sha', 'unsupported-file-mode', 'missing-file-sha',
      'failed-blob', 'invalid-blob-shape', 'invalid-base64', 'invalid-encoding', 'invalid-size',
      'blob-timeout-connect', 'blob-timeout-headers', 'blob-timeout-body',
    ]) {
      for (const mode of ['path', 'release']) {
        const name = `sha256-${fault}-${mode}`;
        const repo = addRepo(name, changes[0][1], { mode });
        const db = makeDb({ [name]: lock(name, cliDigest(installed)) });
        age(db, name);
        const target = mode === 'path' ? commit : 'v2.0.0';
        assert.equal((await read(db, name)).target, target, `${name}: a successful check seeds the stale target`);
        repo.fault = fault;
        let connectAttempts = 0;
        try {
          if (fault.startsWith('blob-timeout-')) process.env.ALATE_TEST_FETCH_TIMEOUT_MS = '300';
          if (fault === 'blob-timeout-connect') {
            const prefix = `${process.env.ALATE_TEST_GITHUB_API_BASE}/repos/fake/${name}/git/blobs/`;
            globalThis.fetch = (url, options) => {
              if (!String(url).startsWith(prefix)) return savedFetch(url, options);
              connectAttempts++;
              return new Promise((resolve, reject) => {
                const { signal } = options;
                if (signal.aborted) reject(signal.reason);
                else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              });
            };
          }
          const row = await read(db, name);
          assert.ok(row.error, `${name}: an incomplete source produces an error`);
          assert.equal(row.target, null, `${name}: a source error clears the previous target`);
          if (fault === 'blob-timeout-connect') assert.ok(connectAttempts > 0, `${name}: the blob connect seam receives the request`);
          if (fault === 'blob-timeout-headers' || fault === 'blob-timeout-body') {
            assert.ok(stalledResponses.size > 0, `${name}: the blob response reaches the stalled read point`);
          }
        } finally {
          globalThis.fetch = savedFetch;
          const timeout = savedEnv.get('ALATE_TEST_FETCH_TIMEOUT_MS');
          if (timeout === undefined) delete process.env.ALATE_TEST_FETCH_TIMEOUT_MS;
          else process.env.ALATE_TEST_FETCH_TIMEOUT_MS = timeout;
          finishStalledResponses();
        }
      }
    }

    // Generate each input once. Replay the saved inputs without a second random draw.
    let sampleIndex = 0;
    const generate = rand => {
      const name = `sha256-property-${sampleIndex++}`;
      const files = [regular('SKILL.md', `# ${name}\n`)];
      const count = 1 + Math.floor(rand() * 4);
      for (let i = 0; i < count; i++) {
        const prefix = ['a', 'Z', 'é', 'nested/deep', 'space dir'][Math.floor(rand() * 5)];
        files.push(regular(`${prefix}/${i}-${Math.floor(rand() * 1000)}.bin`,
          Array.from({ length: Math.floor(rand() * 25) }, () => Math.floor(rand() * 256)), rand() < 0.5 ? '100644' : '100755'));
      }
      const variant = Math.floor(rand() * 3);
      const upstream = files.map(file => ({ ...file, bytes: Buffer.from(file.bytes) }));
      if (variant === 1) upstream.at(-1).path += '.renamed';
      if (variant === 2) upstream.at(-1).bytes = Buffer.concat([upstream.at(-1).bytes, Buffer.from([255])]);
      for (let i = upstream.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [upstream[i], upstream[j]] = [upstream[j], upstream[i]];
      }
      return { name, files, upstream };
    };
    const samples = [];
    forAll(generate, sample => samples.push(sample));
    const propertyRepo = addRepo('digest-property', []);
    const combined = { tree: [], blobs: new Map(), truncated: false };
    const locks = {};
    for (const sample of samples) {
      const dir = `skills/${sample.name}`;
      const tree = sourceTree(sample.upstream, dir);
      combined.tree.push(...tree.tree);
      for (const [sha, blob] of tree.blobs) combined.blobs.set(sha, blob);
      locks[sample.name] = lock('digest-property', cliDigest(sample.files), dir);
    }
    propertyRepo.trees.set(commit, combined);
    const db = makeDb(locks);
    for (const sample of samples) age(db, sample.name);
    await checkUpdates(db, { securityFastPath: false });
    const rows = new Map(loadUpdates(db).updates.map(row => [row.name, row]));
    let checkedSampleIndex = 0;
    forAll(() => samples[checkedSampleIndex++], sample => {
      const unchanged = cliDigest(sample.files) === cliDigest(sample.upstream);
      expectState(sample.name, rows.get(sample.name), unchanged ? commit : cliDigest(sample.files), commit, unchanged ? null : commit);
    });
    assert.equal(requests.filter(hit => hit.path.startsWith('/untrusted/')).length, 0, 'sha256-source-boundary: blob reads use constructed API paths, not response URLs');
  } finally {
    globalThis.fetch = savedFetch;
    finishStalledResponses();
    for (const db of databases) db.close();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve, reject) => gh.close(err => err ? reject(err) : resolve()));
  }
}
// ALAT-191 digest regressions end

// ALAT-240 folder digest budget start
{
  // Same public seam as the ALAT-191 block above. The fixture never materializes a tree's
  // byte total: tree SHAs are index-derived, and each blob GET generates its payload on
  // demand and drops it after the response, so the only place a visited byte total can
  // pile up is the code under test.
  const savedEnv = new Map(['ALATE_TEST_GITHUB_API_BASE', 'ALATE_TEST_FOLDER_FILE_BUDGET', 'ALATE_TEST_FOLDER_BYTE_BUDGET']
    .map(key => [key, process.env[key]]));
  const commit = 'a'.repeat(40);
  const requests = [];
  const repositories = new Map();
  const gh = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    requests.push(url.pathname);
    res.setHeader('content-type', 'application/json');
    const match = /^\/repos\/fake\/([^/]+)(.*)$/.exec(url.pathname);
    const repo = match && repositories.get(match[1]);
    const send = body => res.end(JSON.stringify(body));
    if (repo) {
      const path = match[2];
      if (path === '/releases') return send([]);
      if (path === '') return send({ archived: false });
      if (path === '/commits') return send([{ sha: commit, html_url: `https://github.com/fake/x/commit/${commit}` }]);
      if (path.startsWith('/git/trees/')) {
        const tree = repo.trees.get(decodeURIComponent(path.slice('/git/trees/'.length)));
        if (tree) return send({ tree, truncated: false });
      }
      if (path.startsWith('/git/blobs/')) {
        const index = repo.blobs.get(path.slice('/git/blobs/'.length));
        if (index !== undefined) {
          const content = Buffer.alloc(repo.blobSize, index % 256);
          return send({ encoding: 'base64', content: content.toString('base64'), size: repo.blobSize });
        }
      }
    }
    res.statusCode = 404;
    send({ message: 'fixture route not found' });
  });
  await new Promise(resolve => gh.listen(0, '127.0.0.1', resolve));
  try {
    process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${gh.address().port}`;
    const makeDb = skills => {
      const db = new DatabaseSync(':memory:');
      db.exec('CREATE TABLE files (path TEXT PRIMARY KEY, content BLOB NOT NULL)');
      initUpdates(db);
      db.prepare('INSERT INTO files (path, content) VALUES (?, ?)').run('user/agents/.skill-lock.json', JSON.stringify({ skills }));
      return db;
    };
    const lock = (name, repoName) => ({
      sourceUrl: `https://github.com/fake/${repoName}`, skillPath: 'skills/k/SKILL.md',
      skillFolderHash: createHash('sha256').update(name).digest('hex'), ref: commit,
    });
    const addBigRepo = (name, count, blobSize) => {
      const entries = [{ path: 'skills/k', type: 'tree', mode: '040000', sha: 'b'.repeat(40) }];
      const blobs = new Map();
      for (let i = 0; i < count; i++) {
        const sha = createHash('sha1').update(`${name}:${i}`).digest('hex');
        blobs.set(sha, i);
        entries.push({ path: `skills/k/file-${i}`, type: 'blob', mode: '100644', sha });
      }
      repositories.set(name, { trees: new Map([[commit, entries], ['HEAD', entries]]), blobs, blobSize });
    };
    const runRows = async db => {
      await checkUpdates(db, { securityFastPath: false });
      return new Map(loadUpdates(db).updates.map(row => [row.name, row]));
    };
    const blobGets = name => requests.filter(path => path.startsWith(`/repos/fake/${name}/git/blobs/`)).length;
    const subCases = [];
    const sub = (name, run) => subCases.push({ name, run });

    sub('digest-byte-budget', async () => {
      // The byte budget trips on the GET that crosses it: 8 MiB / 64 KiB = 128 whole
      // blobs, so at most budget+1 blob GETs run before the row fails. The tree holds
      // 1000 x 64 KiB = 64 MiB, and the run must never keep that byte total in memory.
      requests.length = 0;
      process.env.ALATE_TEST_FOLDER_FILE_BUDGET = '2000';
      process.env.ALATE_TEST_FOLDER_BYTE_BUDGET = String(8 * 1024 * 1024);
      addBigRepo('digest-byte-over', 1000, 64 * 1024);
      addBigRepo('digest-byte-boundary', 128, 64 * 1024);
      const db = makeDb({
        'digest-byte-over': lock('digest-byte-over', 'digest-byte-over'),
        'digest-byte-boundary': lock('digest-byte-boundary', 'digest-byte-boundary'),
      });
      try {
        const baseline = process.memoryUsage().arrayBuffers;
        const rows = await runRows(db);
        const over = rows.get('digest-byte-over');
        assert.match(over.error ?? '', /folder digest byte budget exceeded/, 'digest-byte-over: the byte budget fails the row with a clear error');
        assert.ok((over.error ?? '').includes(String(8 * 1024 * 1024)), 'digest-byte-over: the error names the byte budget');
        const gets = blobGets('digest-byte-over');
        assert.ok(gets <= 129, `digest-byte-over: the run stops at budget+1 blob GETs (saw ${gets})`);
        assert.equal(rows.get('digest-byte-boundary').error ?? null, null, 'digest-byte-boundary: a folder at exactly the byte budget still digests');
        const treeTotal = 1000 * 64 * 1024;
        assert.ok(process.memoryUsage().arrayBuffers - baseline < treeTotal,
          `digest-byte-over: the run keeps less than the tree's byte total in memory (delta ${process.memoryUsage().arrayBuffers - baseline})`);
        if (global.gc) {
          global.gc();
          global.gc();
          assert.ok(process.memoryUsage().arrayBuffers - baseline < 8 * 1024 * 1024,
            `digest-byte-over: released blobs stay released after GC (delta ${process.memoryUsage().arrayBuffers - baseline})`);
        }
      } finally {
        db.close();
      }
    });

    sub('digest-file-budget', async () => {
      // The file list is complete before the first blob GET, so an oversized folder
      // trips without spending any blob GET, and a folder at exactly the budget digests.
      requests.length = 0;
      process.env.ALATE_TEST_FOLDER_FILE_BUDGET = '500';
      process.env.ALATE_TEST_FOLDER_BYTE_BUDGET = String(8 * 1024 * 1024);
      addBigRepo('digest-count-over', 600, 1024);
      addBigRepo('digest-count-boundary', 500, 1024);
      const db = makeDb({
        'digest-count-over': lock('digest-count-over', 'digest-count-over'),
        'digest-count-boundary': lock('digest-count-boundary', 'digest-count-boundary'),
      });
      try {
        const rows = await runRows(db);
        const over = rows.get('digest-count-over');
        assert.match(over.error ?? '', /folder digest file budget exceeded/, 'digest-count-over: the file budget fails the row with a clear error');
        assert.ok((over.error ?? '').includes('600 files > 500'), 'digest-count-over: the error names the file count and the budget');
        assert.equal(blobGets('digest-count-over'), 0, 'digest-count-over: an oversized folder spends no blob GET');
        assert.equal(rows.get('digest-count-boundary').error ?? null, null, 'digest-count-boundary: a folder at exactly the file budget still digests');
      } finally {
        db.close();
      }
    });

    sub('digest-shipped-budgets', async () => {
      // No env override: the shipped budgets gate the same oversized tree on their own.
      requests.length = 0;
      delete process.env.ALATE_TEST_FOLDER_FILE_BUDGET;
      delete process.env.ALATE_TEST_FOLDER_BYTE_BUDGET;
      addBigRepo('digest-defaults-over', 1000, 64 * 1024);
      const db = makeDb({ 'digest-defaults-over': lock('digest-defaults-over', 'digest-defaults-over') });
      try {
        const rows = await runRows(db);
        assert.match(rows.get('digest-defaults-over').error ?? '', /folder digest file budget exceeded/, 'digest-defaults-over: the shipped file budget fails the row');
        assert.equal(blobGets('digest-defaults-over'), 0, 'digest-defaults-over: the shipped budget spends no blob GET');
      } finally {
        db.close();
      }
    });

    for (const { name, run } of subCases) await run();
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve, reject) => gh.close(err => err ? reject(err) : resolve()));
  }
}
// ALAT-240 folder digest budget end

// Proof-mark diff: change, pure addition, pure deletion, and no change.
assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'B', 'c']), [{ start: 1, count: 1, old: ['b'] }]);
assert.deepEqual(diffLines(['a', 'c'], ['a', 'b', 'c']), [{ start: 1, count: 1, old: [] }]);
assert.deepEqual(diffLines(['a', 'b', 'c', 'd'], ['a', 'd']), [{ start: 1, count: 0, old: ['b', 'c'] }]);
assert.deepEqual(diffLines(['x', 'a', 'y', 'b'], ['a', 'z', 'b', 'w']), [
  { start: 0, count: 0, old: ['x'] }, { start: 1, count: 1, old: ['y'] }, { start: 3, count: 1, old: [] }]);
assert.deepEqual(diffLines(['a'], ['a']), []);

// Bundle list toggles: a pinned file keeps its comment and blank line, and the property
// checks that a toggle changes only the toggled name and is idempotent.
assert.equal(setListName('# core\nalpha\n\nbeta\n', 'gamma', true), '# core\nalpha\n\nbeta\ngamma\n');
assert.equal(setListName('# core\nalpha\n\nbeta\n', 'alpha', false), '# core\n\nbeta\n');
assert.equal(setListName('alpha', 'beta', true), 'alpha\nbeta\n');
// A trailing `#` is not a comment: parseNameList refuses the line, so the editor keeps
// it and does not tick the name; a toggle only adds or removes a clean name line.
assert.ok(!listNames('shared # x\n').has('shared'), 'a trailing comment must not tick the name');
assert.deepEqual([...listNames('shared # x\n')], ['shared # x'], 'the raw line stays the one entry');
assert.equal(setListName('shared # x\n', 'shared', true), 'shared # x\nshared\n', 'toggling on adds a clean name line');
assert.equal(setListName('shared # x\nshared\n', 'shared', false), 'shared # x\n', 'toggling off removes only the clean name line');
assert.equal(setListName('alpha # pinned\n', 'alpha', false), 'alpha # pinned\n');

// The Checklist tab's row model: a line the install refuses is a flagged row without a
// checkbox, outside the ticked names and the count. The explicit forms cover the shapes
// the rules name; the seeded property below sweeps grammar-shaped lines over the
// alphabet the rules know, with parseNameList (the installer itself) as the oracle.
/** The installer's own verdict for one list line. @param {string} line @param {'skill' | 'plugin'} kind @returns {boolean} */
const installRefuses = (line, kind) => {
  try { parseNameList(Buffer.from(line + '\n'), 'x/' + kind + '.txt', kind); return false; } catch { return true; }
};
const rows = checklistRows('correct # keep for all\ninterrogate\n', 'skill', ['correct', 'interrogate', 'third-skill']);
assert.deepEqual([...rows.names], ['interrogate'], 'only the plain name is a tickable entry');
assert.deepEqual(rows.extra, [], 'both valid names are in the snapshot');
assert.deepEqual(rows.refused, ['correct # keep for all'], 'the trailing-comment line is the one refused row');
assert.deepEqual(checklistRows('correct # keep for all\ninterrogate\nghost\n', 'skill', ['correct', 'interrogate']).extra, ['ghost'],
  'a valid name outside the snapshot is an extra checkbox row');
const FORMS = {
  skill: ['ok-name', 'Foo_Bar', 'shared # keep', '9lives', '-lead', 'a', 'FOO', 'foo_bar'],
  plugin: ['pony-a', 'bad.plug', '@scope/one', 'plug@market', 'plug@__local__', 'plug@Bad', '@Bad/two', '@-x/y', 'name # x'],
};
for (const [kind, forms] of Object.entries(FORMS)) {
  for (const form of forms) {
    assert.equal(checklistRows(form + '\n', kind, []).refused.includes(form), installRefuses(form, kind), `${kind} ${form}`);
  }
}
// The mirror must agree with the installer on every name form, not only the pinned
// ones. The same line stream runs under each kind, so a drift mutant dies whatever the
// kind coin decides; the five drift classes the 17 forms miss all die here (seed 42).
const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.@/# \t';
const FIRST = 'a0-_';
const MARKET = 'am0._-';
const BODY = 'ab01_-';
for (const kind of ['skill', 'plugin']) {
  forAll(rand => {
    const chars = (n) => { let out = ''; for (let i = 0; i < n; i++) out += rand() < 0.5 ? ALPHABET[Math.floor(rand() * ALPHABET.length)] : BODY[Math.floor(rand() * BODY.length)]; return out; };
    let line = chars(1 + Math.floor(rand() * 3));
    if (rand() < 0.4) line = '@' + FIRST[Math.floor(rand() * FIRST.length)] + chars(1 + Math.floor(rand() * 2)) + '/' + chars(1 + Math.floor(rand() * 3));
    if (rand() < 0.4) line += '@' + MARKET[Math.floor(rand() * MARKET.length)] + chars(1 + Math.floor(rand() * 3));
    if (rand() < 0.2) line += ' ' + chars(1 + Math.floor(rand() * 2));
    return [line];
  }, ([line]) => {
    assert.equal(checklistRows(line + '\n', kind, []).refused.includes(line.trim()), installRefuses(line, kind), `${kind} ${JSON.stringify(line)}`);
  });
}
forAll(rand => {
  const pool = ['a', 'b', 'c', 'd'];
  const pick = () => pool[Math.floor(rand() * pool.length)];
  const lines = Array.from({ length: Math.floor(rand() * 6) }, () => [pick(), '# ' + pick(), '', ' ' + pick() + ' # x'][Math.floor(rand() * 4)]);
  return [lines.join('\n') + (rand() < 0.5 ? '\n' : ''), pick(), rand() < 0.5];
}, ([text, name, on]) => {
  const before = listNames(text);
  const after = setListName(text, name, on);
  const expected = new Set(before);
  if (on) expected.add(name); else expected.delete(name);
  assert.deepEqual([...listNames(after)].sort(), [...expected].sort(), `toggle ${name} ${on} in ${JSON.stringify(text)}`);
  assert.equal(setListName(after, name, on), after, 'a second toggle changes nothing');
});

// Index create and delete (specs/index-create-delete.md): the upstreams.json helpers.
{
  const oneLine = '{\n  "_doc": "x",\n  "own": ["*.md", "user/omp/agent/skills/a"],\n  "items": []\n}\n';
  assert.equal(withOwnText(oneLine, ['*.md', 'user/omp/agent/skills/a', 'user/omp/agent/skills/b']),
    '{\n  "_doc": "x",\n  "own": ["*.md", "user/omp/agent/skills/a", "user/omp/agent/skills/b"],\n  "items": []\n}\n', 'a one-line own array stays one line; nothing else moves');
  const multi = '{\n  "own": [\n    "*.md"\n  ],\n  "items": []\n}\n';
  assert.equal(withOwnText(multi, ['*.md', 'n.md']), '{\n  "own": [\n    "*.md",\n    "n.md"\n  ],\n  "items": []\n}\n', 'a multi-line own array keeps its indents');
  assert.equal(withOwnText('{\n  "items": []\n}\n', ['x.md']), '{\n  "own": ["x.md"],\n  "items": []\n}\n', 'a file without own gets the key first');
  assert.deepEqual(JSON.parse(withOwnText(null, ['x.md'])), { own: ['x.md'] }, 'no file: a new object');
  assert.equal(originCovers({ own: ['*.md'] }, 'r.md'), true);
  assert.equal(originCovers({ own: ['user/omp/agent/skills/a'] }, 'r.md'), false);
  assert.equal(originCovers({ items: [{ paths: ['codeguard-*.md'] }] }, 'codeguard-a.md'), true, 'an item paths glob covers too');
  assert.deepEqual(withoutOrigin({ own: ['*.md', 'user/omp/agent/skills/a'], items: [
    { name: 'one', paths: ['user/omp/agent/skills/a'] }, { name: 'two', paths: ['user/omp/agent/skills/a', 'user/agents/skills/a'] }, { name: 'three', paths: ['x'] },
  ] }, 'user/omp/agent/skills/a'), { own: ['*.md'], items: [{ name: 'two', paths: ['user/agents/skills/a'] }, { name: 'three', paths: ['x'] }] },
  'the exact own entry and the item path go; an item without paths goes; globs stay');
  // Property: the rewritten text parses to the same object with own replaced.
  forAll(rand => {
    const pool = ['*.md', 'user/omp/agent/skills/a', 'user/omp/agent/skills/b-c', 'codeguard-*.md'];
    const pick = () => pool.filter(() => rand() < 0.5);
    const before = pick();
    const shape = Math.floor(rand() * 3);
    const text = shape === 0 ? JSON.stringify({ _doc: 'd', own: before, items: [] }, null, 2) + '\n'
      : shape === 1 ? `{\n  "_doc": "d",\n  "own": [${before.map(g => JSON.stringify(g)).join(', ')}],\n  "items": []\n}\n`
        : '{\n  "_doc": "d",\n  "items": []\n}\n';
    return [text, pick()];
  }, ([text, own]) => {
    const parsed = JSON.parse(withOwnText(text, own));
    assert.deepEqual(parsed.own, own, `own replaced in ${JSON.stringify(text)}`);
    assert.deepEqual({ ...parsed, own: undefined }, { ...JSON.parse(text), own: undefined }, 'other keys unchanged');
  });
}

const repoRoot = dirname(fileURLToPath(import.meta.url)); // this test sits at the repo root
const shipped = shippedSkills(repoRoot); // one entry per vendored skill folder, so a fifth folder needs no test edits
const tmp = mkdtempSync(join(tmpdir(), 'alate-server-'));

// Updates id collisions: three rows can fight for one display id. Two skill-lock rows and
// a bun.lock dep share the name space: the skill named "plugin:" checks a release whose
// tag is "s/p:rel-1", so its id is "plugin:" + "@" + tag = "plugin:@s/p:rel-1" — the exact
// string the dep row (rowKey "plugin:@s/p", tail "rel-1") falls back to when its own first
// choice "@s/p@rel-1" is taken by the skill named "@s/p". The primary-key loop must fall
// back to the row key and then to the "#2" suffix instead of writing a duplicate id.
{
  const gh = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const rel = { tag_name: 'rel-1', draft: false, prerelease: false, published_at: '2020-01-01T00:00:00Z', html_url: 'https://example.com/rel' };
    const rel2 = { tag_name: 's/p:rel-1', draft: false, prerelease: false, published_at: '2020-01-01T00:00:00Z', html_url: 'https://example.com/rel2' };
    const tree = paths => ({ tree: paths.map(([path, sha]) => ({ path, type: 'tree', sha })) });
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/repos/fake/rel/releases') return res.end(JSON.stringify([rel]));
    if (url.pathname === '/repos/fake/rel2/releases') return res.end(JSON.stringify([rel2]));
    if (url.pathname === '/repos/fake/rel/commits/rel-1') return res.end(JSON.stringify({ sha: 'S1' }));
    if (url.pathname === '/repos/fake/rel') return res.end(JSON.stringify({})); // repoInfo: not archived
    if (url.pathname.startsWith('/repos/fake/rel/git/trees/')) return res.end(JSON.stringify(tree([['skills/e', 'T2']])));
    if (url.pathname.startsWith('/repos/fake/rel2/git/trees/')) return res.end(JSON.stringify(tree([['skills/d', 'T1']])));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => gh.listen(0, '127.0.0.1', resolve));
  process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${gh.address().port}`;
  const udb = new DatabaseSync(join(tmp, 'updates-collision.db'));
  try {
    udb.exec('CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, content BLOB NOT NULL)');
    initUpdates(udb);
    const put = (path, content) => udb.prepare('INSERT INTO files (path, content) VALUES (?, ?)').run(path, content);
    put('user/agents/.skill-lock.json', JSON.stringify({ skills: {
      'plugin:': { sourceUrl: 'https://github.com/fake/rel2', skillPath: 'skills/d/SKILL.md', skillFolderHash: 'T1' },
      '@s/p': { sourceUrl: 'https://github.com/fake/rel', skillPath: 'skills/e/SKILL.md', skillFolderHash: 'T2' },
    } }));
    put('user/omp/plugins/bun.lock', JSON.stringify({ workspaces: { '': { dependencies: { '@s/p': 'github:fake/rel' } } }, packages: { '@s/p': ['@s/p@github:fake/rel#S1'] } }));
    await checkUpdates(udb);
    const ids = udb.prepare('SELECT id FROM updates').all().map(r => r.id).sort();
    assert.deepEqual(ids, ['@s/p@rel-1', 'check-ottr-board@latest', 'diff-security-review@latest', 'explain-project@latest', 'llm-to-code@latest', 'plugin:@s/p:rel-1', 'plugin:@s/p:rel-1#2', 'retro@latest', 'ui-ux-check@latest', 'web-perf-audit@latest'], 'the id loop falls back to the row key, then to the "#2" suffix');
  } finally {
    udb.close();
    delete process.env.ALATE_TEST_GITHUB_API_BASE;
    gh.close();
  }
}

// isValidUpdateRecord pins every refusal branch the board's record() mirrors. The provider
// routes filter loadUpdates() through this validator, so a flipped check would serve
// board-invalid rows and a flipped accept would drop real ones.
{
  const validRecord = () => ({
    pin: { file: 'f', key: 'k' },
    id: 'i', name: 'n', kind: 'skill',
    origin: 'https://example.com/o', repo: 'owner/repo.name-1',
    current: '1.0.0', latest: '1.1.0',
    target: null,
    publishedAt: '2026-01-01T00:00:00Z', qualifiesAt: '2026-01-08T00:00:00Z',
    notesUrl: 'https://example.com/notes',
  });
  const oneDiff = { file: 'f', url: 'https://example.com/d' };
  assert.equal(isValidUpdateRecord(validRecord()), true, 'a complete record is accepted');
  for (const kind of ['image-pin', 'mcp', 'rule-set', 'skill', 'plugin']) {
    assert.equal(isValidUpdateRecord({ ...validRecord(), kind }), true, `kind ${kind} is accepted`);
  }
  assert.equal(isValidUpdateRecord({ ...validRecord(), origin: 'http://example.com/o', notesUrl: 'http://example.com/n', diffs: [{ file: 'f', url: 'http://example.com/d' }] }), true, 'plain http URLs are accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), managedBy: 'omp' }), true, 'a valid managedBy is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), removed: true }), true, 'removed with a null target is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), diffs: [] }), true, 'an empty diffs list is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), diffs: [oneDiff] }), true, 'one valid diff is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), diffs: Array.from({ length: 50 }, () => oneDiff) }), true, '50 diffs are accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), id: 'x'.repeat(200) }), true, 'a 200-character boardText field is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), origin: 'https://example.com/' + 'x'.repeat(1980) }), true, 'a 2000-character URL is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), publishedAt: '2026-01-01T00:00:00.123456789Z' }), true, 'nine fractional digits are accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), publishedAt: '2026-01-01T00:00:00.1Z' }), true, 'a one-digit fraction is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), publishedAt: '2026-01-01T00:00:00+05:30' }), true, 'a positive timezone offset is accepted');
  assert.equal(isValidUpdateRecord({ ...validRecord(), publishedAt: '2026-01-01T00:00:00-08:00' }), true, 'a negative timezone offset is accepted');
  // Non-objects and missing/null pin objects.
  for (const bad of [null, undefined, 'x', 42, true, []]) {
    assert.equal(isValidUpdateRecord(bad), false, 'a non-object record is refused');
  }
  const refuses = (over) => assert.equal(isValidUpdateRecord({ ...validRecord(), ...over }), false, `refused: ${JSON.stringify(over)}`.slice(0, 80));
  refuses({ pin: undefined }); // no pin
  refuses({ pin: null });
  refuses({ pin: { file: '', key: 'k' } }); // empty boardText
  refuses({ pin: { file: 'f'.repeat(201), key: 'k' } }); // past the 200 cap
  refuses({ pin: { file: 'f\n', key: 'k' } }); // control character
  refuses({ pin: { file: 5, key: 'k' } }); // non-string boardText
  refuses({ id: '' });
  refuses({ name: 'x'.repeat(201) });
  refuses({ name: 'a\u0000b' });
  refuses({ kind: 'nope' }); // outside BOARD_KINDS
  refuses({ kind: 5 });
  refuses({ origin: 'ftp://example.com/a' }); // protocol allowlist
  refuses({ origin: 'javascript:alert(1)' });
  refuses({ origin: 'not a url' }); // URL parse failure
  refuses({ origin: 'https://example.com/' + 'x'.repeat(1981) }); // past the 2000 cap
  refuses({ origin: 5 });
  refuses({ repo: '' });
  refuses({ repo: 'owner' }); // no slash
  refuses({ repo: 'owner/' }); // empty name segment
  refuses({ repo: '/repo' }); // empty owner segment
  refuses({ repo: 'ow ner/x' }); // space in owner
  refuses({ repo: 'owner/re po' }); // space in name
  refuses({ repo: 'owner/repo/x' }); // extra segment
  refuses({ repo: ' owner/repo' }); // leading junk pins the ^ anchor
  refuses({ repo: 'owner/repo!!' }); // trailing junk pins the $ anchor
  refuses({ repo: 'owner_1/repo' }); // underscore is outside the owner class
  refuses({ current: '' });
  refuses({ latest: 'x'.repeat(201) });
  refuses({ target: 123 }); // target is null or boardText
  refuses({ target: '' });
  refuses({ publishedAt: '2026-01-01' }); // date only
  refuses({ publishedAt: '2026-01-01 00:00:00Z' }); // parses, but the BOARD_ISO regex refuses it
  refuses({ publishedAt: '2020-13-45T99:99:99Z' }); // regex passes, Date.parse is NaN
  refuses({ publishedAt: 'x2026-01-01T00:00:00Z' }); // leading junk fails the regex
  refuses({ publishedAt: '+002026-01-01T00:00:00Z' }); // parses as an extended year: only the ^ anchor refuses it
  refuses({ publishedAt: '2026-01-01T00:00:00Zx' }); // trailing junk fails the regex
  refuses({ publishedAt: '2026-01-01T00:00:00.1234567890Z' }); // ten fractional digits
  refuses({ publishedAt: '2026-01-01T00:00:00' }); // no zone
  refuses({ publishedAt: '2026-01-01T00:00:00+5:30' }); // one-digit offset hour
  refuses({ publishedAt: '2026-01-01t00:00:00z' }); // parses, but lowercase t/z fails the BOARD_ISO regex
  refuses({ qualifiesAt: 'nope' });
  refuses({ notesUrl: 'ftp://example.com' });
  refuses({ notesUrl: undefined }); // boardHttpUrl refuses non-strings
  refuses({ managedBy: 5 });
  refuses({ managedBy: '' });
  refuses({ removed: false }); // removed must be true
  refuses({ removed: 1 });
  refuses({ removed: true, target: 'x' }); // removed needs a null target
  refuses({ diffs: 'x' });
  refuses({ diffs: {} }); // for..of would throw, the validator must refuse
  refuses({ diffs: [{ file: 'f' }] }); // diff url missing
  refuses({ diffs: [{ file: '', url: 'https://example.com/d' }] });
  refuses({ diffs: [{ file: 'f', url: 'ftp://example.com' }] });
  refuses({ diffs: [null] });
  refuses({ diffs: [5] });
  refuses({ diffs: Array.from({ length: 51 }, () => oneDiff) }); // past the 50 cap
}

// loadUpdates: checkedAt is the max across rows and rows sort by name then id, with ''
// as each missing field's sort key.
{
  const udb = new DatabaseSync(join(tmp, 'updates-sort.db'));
  try {
    initUpdates(udb);
    const put = (id, value) => udb.prepare('INSERT INTO updates (id, value) VALUES (?, ?)').run(id, JSON.stringify(value));
    put('b', { name: 'b', id: 'b', checkedAt: '2026-01-02T00:00:00Z' });
    put('a2', { name: 'a', id: 'a@2', checkedAt: '2026-01-03T00:00:00Z' });
    put('a1', { name: 'a', id: 'a@1', checkedAt: '2026-01-01T00:00:00Z' });
    put('noname', { id: 'z', checkedAt: '2026-01-04T00:00:00Z' });
    put('noid', { name: 'a', checkedAt: '2026-01-05T00:00:00Z' });
    const { checkedAt, updates } = loadUpdates(udb);
    assert.deepEqual(updates.map(u => u.id), ['z', undefined, 'a@1', 'a@2', 'b'], 'rows sort by name then id, missing fields first');
    assert.equal(checkedAt, '2026-01-05T00:00:00Z', 'checkedAt is the max across rows');
  } finally {
    udb.close();
  }
}

const tmpHome = join(tmp, 'home');
const origin = join(tmp, 'origin');
const emptyDir = join(tmp, 'empty');
const data = join(tmp, 'data');
const stateFile = join(tmp, 'state.db');
const persisted = () => {
  // Same race as retryOnLocked below: a fixture server's background update check can hold
  // the write lock while this assertion reads. Reads wait the tick out too, synchronously;
  // the block's strength is unchanged, only the wait.
  const end = Date.now() + 10_000;
  for (;;) {
    let db;
    try {
      db = new DatabaseSync(stateFile, { readOnly: true });
      return JSON.parse(db.prepare('SELECT value FROM state WHERE id = 1').get().value);
    } catch (err) {
      if (Date.now() >= end || !/database is locked/.test(String(err?.message))) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    } finally {
      db?.close();
    }
  }
};
mkdirSync(tmpHome, { recursive: true });
const serverTmp = join(tmp, 'server-tmp');
mkdirSync(serverTmp);
const provisionGate = join(serverTmp, 'provision-gate');
const scriptGate = join(serverTmp, 'script-gate');
mkdirSync(join(origin, 'user', 'omp', 'agent'), { recursive: true });
mkdirSync(join(origin, 'user', 'omp', 'plugins'), { recursive: true });
mkdirSync(join(origin, 'projects'), { recursive: true });
mkdirSync(emptyDir, { recursive: true });
writeFileSync(join(emptyDir, 'bad.md'), 'no frontmatter\n'); // undescribed rule: sync.mjs refuses, exit 1
writeFileSync(join(origin, 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
writeFileSync(join(origin, 'AGENTS.md'), '# data repo instructions\n');
writeFileSync(join(origin, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
writeFileSync(join(origin, 'user', 'omp', 'plugins', 'package.json'), JSON.stringify({ dependencies: {} }));
writeFileSync(join(origin, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
const git = (args, opts = {}) => spawnSync('git', args, { ...opts, env: { ...process.env, GIT_CONFIG_GLOBAL: 'nul', GIT_CONFIG_SYSTEM: 'nul' } });
assert.equal(git(['init', origin]).status, 0);
assert.equal(git(['-C', origin, 'add', '-A']).status, 0);
assert.equal(git(['-C', origin, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'init']).status, 0);

// Dashboard fixture: a data repo with rules, user layer and projects (from web/server.test.mjs).
mkdirSync(join(data, 'user', 'omp', 'agent', 'skills', 'demo'), { recursive: true });
mkdirSync(join(data, 'projects', 'alpha'), { recursive: true });
writeFileSync(join(data, 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
writeFileSync(join(data, 'AGENTS.md'), '# data repo instructions\n');
writeFileSync(join(data, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
mkdirSync(join(data, 'user', 'omp', 'plugins'), { recursive: true });
writeFileSync(join(data, 'user', 'omp', 'plugins', 'package.json'), JSON.stringify({ dependencies: { '@scope/demo': '^1.0.0' } }));
writeFileSync(join(data, 'user', 'omp', 'agent', 'skills', 'demo', 'SKILL.md'), '---\ndescription: demo skill\n---\n');
writeFileSync(join(data, 'projects', 'projects.json'), JSON.stringify({ contextFiles: ['AGENTS.md'], projects: { alpha: ['extra'], ghost: [], '../../outside': [] } }));
writeFileSync(join(data, 'projects', 'alpha', 'snapshot.md'), 'snapshot\n');
// user-layer coverage: config files, lock files, managed/agents skills, extensions, non-frontmatter rule
writeFileSync(join(data, 'user', 'omp', 'agent', 'mcp.json'), '{}');
writeFileSync(join(data, 'user', 'omp', 'agent', 'optimizer.json'), '{}');
writeFileSync(join(data, 'user', 'omp', 'marketplaces.json'), '{}');
writeFileSync(join(data, 'user', 'omp', 'plugins', 'bun.lock'), '');
writeFileSync(join(data, 'user', 'omp', 'plugins', 'omp-plugins.lock.json'), JSON.stringify({ plugins: { 'lock-plug': { version: '1.0.0', enabled: true } }, settings: {} })); // real shape: names live under "plugins"
writeFileSync(join(data, 'user', 'omp', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'inst-plug': {} } })); // real shape: names live under "plugins"
mkdirSync(join(data, 'user', 'agents'), { recursive: true });
writeFileSync(join(data, 'user', 'agents', '.skill-lock.json'), '{}');
mkdirSync(join(data, 'user', 'omp', 'agent', 'managed-skills', 'mskill'), { recursive: true });
writeFileSync(join(data, 'user', 'omp', 'agent', 'managed-skills', 'mskill', 'SKILL.md'), '---\ndescription: mskill skill\n---\n');
mkdirSync(join(data, 'user', 'agents', 'skills', 'askill'), { recursive: true });
writeFileSync(join(data, 'user', 'agents', 'skills', 'askill', 'SKILL.md'), '---\ndescription: askill skill\n---\n');
mkdirSync(join(data, 'user', 'omp', 'agent', 'extensions', 'ext-a'), { recursive: true });
writeFileSync(join(data, 'not-front.md'), 'leading text\n---\ndescription: sneaky\n---\n'); // frontmatter marker not at byte 0: description stays ''

// GitHub fixture: the dashboard data fixture served as a local "remote" via ALATE_TEST_GH_BASE.
const ghData = join(tmp, 'gh', 'demo', 'data');
cpSync(data, ghData, { recursive: true });
assert.equal(git(['init', ghData]).status, 0);
assert.equal(git(['-C', ghData, 'add', '-A']).status, 0);
assert.equal(git(['-C', ghData, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'init']).status, 0);
const ghSha = () => git(['-C', ghData, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const sha1 = ghSha();

// SkillSpector stub for provision children: with the shipped skills installed on every
// provision, install-user always probes the scanner. The stub answers --version with the
// pinned version (read from install-user.mjs so the pair cannot drift) and accepts every
// scan with a clean JSON report (the gate reads `--format json` stdout); SKILLSPECTOR_VENV
// points nowhere, so resolution lands on this PATH stub.
// The sandbox copy is Stryker-instrumented when the CLI config mutates install-user.mjs:
// the pin literal keeps its single quotes behind the stryMutAct/stryCov wrappers, so the
// match tolerates any wrapper expression before it. A real checkout matches unchanged.
const SKILLSPECTOR_REF = /^const SKILLSPECTOR_REF = .*?'([^']+)'/m.exec(readFileSync(join(repoRoot, 'install-user.mjs'), 'utf8'))[1];
const scannerStubDir = join(tmp, 'scanner-stub');
mkdirSync(scannerStubDir, { recursive: true });
writeFileSync(join(scannerStubDir, 'skillspector'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'SkillSpector v${SKILLSPECTOR_REF.slice(1)}'; exit 0; fi\necho '{"issues":[],"suppressed":[],"suppressed_count":0}'\nexit 0\n`, { mode: 0o755 });

const serverEnv = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, TMPDIR: serverTmp, TEMP: serverTmp, TMP: serverTmp, PATH: `${scannerStubDir}${delimiter}${process.env.PATH ?? ''}`, SKILLSPECTOR_VENV: join(tmp, 'no-scanner-venv'), ALATE_KEEP_TEMP: '', ALATE_TEST_PROVISION_GATE: provisionGate, ALATE_TEST_SCRIPT_GATE: scriptGate, ALATE_TEST_NO_RESULTS_FILE: join(tmp, 'no-results-gate'), ALATE_TEST_GH_BASE: pathToFileURL(join(tmp, 'gh')).href, ALATE_TEST_GITHUB_API_BASE: 'http://127.0.0.1:1', GH_TOKEN: '', GITHUB_TOKEN: '', GIT_CONFIG_GLOBAL: 'nul', GIT_CONFIG_SYSTEM: 'nul' };
// sync.mjs prefers PI_CODING_AGENT_DIR over HOME: an inherited value would install fixture rules into a real agent dir.
delete serverEnv.PI_CODING_AGENT_DIR;
// ALATE_API_KEY would seed the first-start key of every fresh-config server this suite boots.
delete serverEnv.ALATE_API_KEY;
// ALATE_LAYER would flip the /health layers flag this suite asserts on; the true case
// spawns its own server with the flag set.
delete serverEnv.ALATE_LAYER;
// Every node process started with this env loads the test preload; in server.ts it
// refuses to run without the fixture's owner marker (lib/server-test-preload.mjs), so no
// test can start a server outside lib/server-fixture.mjs.
serverEnv.NODE_OPTIONS = `${serverEnv.NODE_OPTIONS ?? ''} --import=${pathToFileURL(join(repoRoot, 'lib', 'server-test-preload.mjs')).href}`.trim();
// The one spawn path for every server (lib/server-fixture.mjs): the handle is the server
// process, an external owner kills its whole tree when this process dies, and kill() is
// the total teardown.
const { spawnServer, alive, signalGroup, stopServer, stopAllServers } = makeServerFixture({ serverPath: join(repoRoot, 'server.ts'), env: serverEnv });
let child = spawnServer(['--port', '0', '--config', join(tmp, 'server-config.json'), '--interval', '1', '--db', stateFile]);

const waitFor = async (fn, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    assert.ok(Date.now() < end, 'waitFor timed out');
    await new Promise(r => setTimeout(r, 100));
  }
};

// True once `pid` is gone (ESRCH) within `ms`; a poll, because an exited grandchild stays
// a zombie until init reaps it.
const goneWithin = async (pid, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    try { process.kill(pid, 0); } catch (err) { return err.code === 'ESRCH'; }
    if (Date.now() >= end) return false;
    await new Promise(r => setTimeout(r, 100));
  }
};

// Server processes seen by the test preload: server-<pid> markers (every server.ts life,
// the env-proxy re-spawn included) and <block file>.<pid> markers (blocked event loops).
const markers = (dir, prefix) => readdirSync(dir).filter(n => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length))).map(n => Number(n.slice(prefix.length)));
// The pids among `pids` that are still alive after `ms`: empty when all are gone.
const survivorsAfter = async (pids, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const left = pids.filter(pid => { try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; } });
    if (left.length === 0 || Date.now() >= end) return left;
    await new Promise(r => setTimeout(r, 100));
  }
};
const reapPids = pids => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } } };
// Starts lib/server-fixture-probe.mjs with one server per mode in a fresh dir and resolves
// once every server listens; the preload writes the server pid markers into that dir.
const startProbe = async (modes, extraEnv = {}) => {
  const dir = mkdtempSync(join(tmp, 'probe-'));
  const probe = spawn(process.execPath, [join(repoRoot, 'lib', 'server-fixture-probe.mjs'), dir, ...modes], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...serverEnv, ALATE_TEST_PID_DIR: dir, ALATE_TEST_BLOCK_LOOP_FILE: join(dir, 'block'), ...extraEnv } });
  let out = '';
  probe.stdout.on('data', chunk => { out += chunk; });
  probe.stderr.on('data', chunk => process.stderr.write(chunk));
  await waitFor(() => /^all-ready$/m.test(out), 60_000);
  return { probe, dir };
};
// Blocks the event loop of every server in `dir` and waits until `count` of them are blocked.
const blockLoops = async (dir, count) => {
  writeFileSync(join(dir, 'block'), '');
  await waitFor(() => markers(dir, 'block.').length >= count, 15_000);
};
// Starts a probe that SIGKILLs itself at a startup boundary (`dieEnv`), waits for its death
// and then long enough for every server it started to reach its preload, which writes the
// server-<pid> markers. Resolves with the probe's exit signal and the markers.
const runDyingProbe = async (modes, dieEnv) => {
  const dir = mkdtempSync(join(tmp, 'dying-'));
  const probe = spawn(process.execPath, [join(repoRoot, 'lib', 'server-fixture-probe.mjs'), dir, ...modes], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...serverEnv, ALATE_TEST_PID_DIR: dir, ...dieEnv } });
  probe.stderr.on('data', chunk => process.stderr.write(chunk));
  const signal = await new Promise(resolve => probe.once('exit', (code, sig) => resolve(sig)));
  await new Promise(r => setTimeout(r, 3_000));
  return { signal, pids: markers(dir, 'server-') };
};

// node:sqlite has no busy timeout: a write against a database that a checker tick holds
// locked throws at once. Fixture writes into a live server's database wait the tick out.
const retryOnLocked = async fn => {
  const end = Date.now() + 10_000;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (Date.now() >= end || !/database is locked/.test(String(err?.message))) throw err;
      await new Promise(r => setTimeout(r, 100));
    }
  }
};

try {
  let base, apiKey, listenLine = '';
  await new Promise((res, rej) => {
    let buf = '';
    child.stdout.on('data', chunk => {
      buf += chunk;
      const k = /alate API key: (\S+)\n/.exec(buf);
      const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
      if (k) apiKey = k[1];
      if (l) listenLine = l[1];
      if (k && l) res();
    });
    child.on('exit', code => rej(new Error(`server exited early (${code})`)));
    setTimeout(() => rej(new Error(`no startup lines; got: ${buf}`)), 10_000).unref();
  });
  base = listenLine;

  const get = async (path, auth = true) => fetch(new URL(path, base), auth ? { headers: { Authorization: `Bearer ${apiKey}` } } : undefined);
  const post = async (path, body, headers = {}) => fetch(new URL(path, base), { method: 'POST', headers, body });
  const postJson = async (path, body, auth = true) => post(path, JSON.stringify(body), { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${apiKey}` } : {}) });
  const config = join(tmp, 'server-config.json');

  // 0. No source configured yet: provision refuses before anything runs.
  let r = await postJson('/provision', {}, true);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'no data source configured');

  // 1. Config round-trip: token is persisted to the file but never serialized back in any response.
  r = await postJson('/config', { repo: origin, token: 'alate-test-token-9f2c' }, true);
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.tokenSet, true);
  assert.ok(!JSON.stringify(body).includes('alate-test-token-9f2c'), 'no token in POST /config response');
  r = await get('/config');
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.repo, origin, 'GET /config reports the repo source');
  assert.ok(!JSON.stringify(body).includes('alate-test-token-9f2c'), 'no token in GET /config');
  r = await get('/health');
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.apiKeySet, true);
  assert.equal(body.layers, false, 'health reports layers false without ALATE_LAYER');
  assert.ok(!JSON.stringify(body).includes('alate-test-token-9f2c'), 'no token in /health');
  // The layers flag is the provisioning contract with Ottr: the board drops its idle
  // wait only when the health body carries layers: true (specs/agent-layer-switch.md).
  {
    // Layer mode with a repo source: the provisioned layer id carries the imported commit
    // (<first 12 hex>-<n>), never "nogit" — the snapshot dir has no .git, so the server
    // passes --commit to install-user.mjs (specs/agent-layer-switch.md).
    const layerHome = join(tmp, 'layer-home');
    const layerChild = spawnServer(['--port', '0', '--config', join(tmp, 'server-config-layers.json')], { ...serverEnv, ALATE_LAYER: '1', HOME: layerHome, USERPROFILE: layerHome });
    try {
      const { base: layerBase, apiKey: layerKey } = await new Promise((resolve, reject) => {
        let buf = '';
        const out = {};
        layerChild.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (k) out.apiKey = k[1];
          if (l) out.base = l[1];
          if (k && l) resolve(out);
        });
        layerChild.once('exit', code => reject(new Error(`layer-mode server exited early (${code})`)));
        setTimeout(() => reject(new Error('layer-mode server did not start')), 10_000).unref();
      });
      const layerBody = await (await fetch(new URL('/health', layerBase))).json();
      assert.equal(layerBody.layers, true, 'health reports layers true with ALATE_LAYER=1');
      const layerAuth = { Authorization: `Bearer ${layerKey}`, 'Content-Type': 'application/json' };
      r = await fetch(new URL('/config', layerBase), { method: 'POST', headers: layerAuth, body: JSON.stringify({ repo: origin }) });
      assert.equal(r.status, 200, 'layer-mode server accepts the repo source');
      const provBody = await (await fetch(new URL('/provision', layerBase), { method: 'POST', headers: layerAuth, body: '{}' })).json();
      assert.equal(provBody.ok, true, 'layer-mode provision succeeds');
      const originSha = git(['-C', origin, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
      const layersDir = join(layerHome, '.alate', 'layers');
      const layerId = `${originSha.slice(0, 12)}-1`;
      assert.deepEqual(readdirSync(layersDir), [layerId], `the layer id carries the imported commit, got ${JSON.stringify(readdirSync(layersDir))}`);
      assert.equal(realpathSync(join(layerHome, '.alate', 'current')), join(realpathSync(layersDir), layerId), 'current points at the commit-named layer');
    } finally {
      await new Promise(resolve => { layerChild.once('close', resolve); layerChild.kill(); });
    }
  }

  // Child env allowlist: provision script children see only documented keys plus the
  // ALATE_TEST_* family; ALATE_API_KEY never crosses the spawn boundary. The proxy var with
  // the flag unset makes the server enable proxy support (the built-in API, or a re-spawn on
  // 24.12-24.13) and provision children then inherit NODE_USE_ENV_PROXY=1; 127.0.0.1:9 stays
  // closed and no fetch happens in this test.
  {
    const childEnvCapture = join(tmp, 'child-env-capture.json');
    const childKey = 'k'.repeat(40);
    const childServerEnv = { ...serverEnv, ALATE_API_KEY: childKey, SKILLSPECTOR_BIN: join(tmp, 'trusted-skillspector'), ALATE_TEST_CHILD_ENV: childEnvCapture, HTTP_PROXY: 'http://127.0.0.1:9' };
    // Keep the entry env free of the flag even where the outer environment pre-sets it.
    delete childServerEnv.NODE_USE_ENV_PROXY;
    const envChild = spawnServer(
      ['--port', '0', '--config', join(tmp, 'server-config-childenv.json')],
      childServerEnv,
    );
    try {
      const childBase = await new Promise((resolve, reject) => {
        let buf = '';
        envChild.stdout.on('data', chunk => {
          buf += chunk;
          const line = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (line) resolve(line[1]);
        });
        envChild.once('exit', code => reject(new Error(`childenv server exited early (${code})`)));
        setTimeout(() => reject(new Error('childenv server did not start')), 10_000).unref();
      });
      const childAuth = { Authorization: `Bearer ${childKey}`, 'Content-Type': 'application/json' };
      assert.equal((await fetch(new URL('/config', childBase), { method: 'POST', headers: childAuth, body: JSON.stringify({ repo: origin }) })).status, 200, 'childenv server accepts its source');
      const provBody = await (await fetch(new URL('/provision', childBase), { method: 'POST', headers: childAuth, body: '{}' })).json();
      assert.equal(provBody.ok, true, 'provision succeeds under the child env allowlist');
      const captured = JSON.parse(readFileSync(childEnvCapture, 'utf8'));
      assert.ok(!('ALATE_API_KEY' in captured), 'ALATE_API_KEY never reaches a provision child');
      assert.ok('PATH' in captured, 'PATH crosses to provision children');
      assert.equal(captured.SKILLSPECTOR_BIN, join(tmp, 'trusted-skillspector'), 'SKILLSPECTOR_BIN crosses to provision children');
      assert.ok('ALATE_TEST_CHILD_ENV' in captured, 'ALATE_TEST_* keys cross to provision children');
      assert.equal(captured.NODE_USE_ENV_PROXY, '1', 'the re-spawned server passes NODE_USE_ENV_PROXY=1 to provision children');
    } finally {
      await new Promise(resolve => { envChild.once('close', resolve); envChild.kill(); });
    }
  }
  const onDisk = readFileSync(config, 'utf8');
  assert.ok(onDisk.includes('alate-test-token-9f2c'), 'token persisted in config file');
  if (process.platform !== 'win32') assert.equal(statSync(config).mode & 0o777, 0o600, 'config file mode 0600');

  // 2. Bearer auth required on POST /provision and POST /config.
  r = await postJson('/provision', {}, false);
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error, 'unauthorized');
  r = await postJson('/config', { path: emptyDir }, false);
  assert.equal(r.status, 401);
  r = await post('/provision', '{}', { Authorization: 'Bearer wrong-key', 'Content-Type': 'application/json' });
  assert.equal(r.status, 401);
  // /config validation: all 400s happen before any state change, so the repo source stays intact.
  r = await postJson('/config', {}, true);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'exactly one of repo or path required');
  r = await postJson('/config', { repo: 'bad name!' }, true);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid repo');
  r = await postJson('/config', { repo: '' }, true);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid repo', 'an empty repo string is refused like any non-path junk');
  r = await postJson('/config', { path: join(tmp, 'definitely-missing-dir') }, true);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid path');
  for (const invalid of [{ repo: origin, path: emptyDir }, { repo: 42 }, { path: 42 }, { repo: origin, token: 42 }]) {
    assert.equal((await postJson('/config', invalid, true)).status, 400);
    assert.equal(persisted().source.spec, origin, 'invalid config preserves the stored snapshot');
  }
  r = await post('/provision', '{}', { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' });
  assert.notEqual(r.status, 401);

  // 2b. POST /api/key issues a fresh key: returned once, persisted, old bearer rejected after.
  const oldKey = apiKey;
  r = await post('/api/key', undefined, { Authorization: `Bearer ${apiKey}` });
  assert.equal(r.status, 200);
  apiKey = (await r.json()).key;
  assert.equal(typeof apiKey, 'string');
  assert.ok(apiKey.length >= 32 && apiKey !== oldKey, 'new key differs from the boot key');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'rotated key persisted to config file');
  r = await post('/config', JSON.stringify({ repo: origin }), { Authorization: `Bearer ${oldKey}`, 'Content-Type': 'application/json' });
  assert.equal(r.status, 401, 'old key rejected after rotation');
  r = await postJson('/config', { repo: origin }, true);
  assert.equal(r.status, 200, 'new key accepted');

  // 2c. The dashboard trusts a loopback bind: data routes answer without a key there.
  // A non-loopback bind needs the key on every dashboard route (section 79). The
  // provisioning API (/config, /provision, /api/updates) needs the key on every bind.
  r = await fetch(new URL('/api/state', base));
  assert.equal(r.status, 200, 'the dashboard trusts a loopback bind');
  r = await fetch(new URL('/api/state', base), { method: 'HEAD' });
  assert.equal(r.status, 200, 'a key-free HEAD passes dashGuard on a loopback bind');
  r = await post('/provision', undefined);
  assert.equal(r.status, 401, 'provisioning needs the key on loopback too');
  r = await fetch(new URL('/api/updates', base));
  assert.equal(r.status, 401, 'the updates read needs the key on loopback too');
  for (const open of ['/', '/app.js', '/style.css', '/theme.js', '/health']) {
    assert.equal((await fetch(new URL(open, base))).status, 200, `${open} stays open`);
  }

  // 2d. A loopback write without a key still needs a same-origin Origin header: a
  // cross-site page could otherwise ride the key-free shortcut with a bodyless
  // no-cors POST (no preflight) and rotate the key. GETs stay key-free on loopback.
  r = await post('/api/key', undefined);
  assert.equal(r.status, 401, 'loopback write without Origin is rejected');
  assert.equal((await r.json()).error, 'unauthorized');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged after rejected write');
  r = await post('/api/key', undefined, { origin: 'https://evil.example' });
  assert.equal(r.status, 401, 'cross-site Origin is rejected');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged after cross-site write');
  r = await post('/api/key', undefined, { origin: 'not a url' });
  assert.equal(r.status, 401, 'malformed Origin is rejected');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged after malformed Origin');
  // Browsers send Origin, but some clients only send Referer: sameOrigin falls back to it.
  r = await post('/api/settings', JSON.stringify({ autoUpdate: false }), { 'Content-Type': 'application/json', referer: base });
  assert.equal(r.status, 200, 'same-origin Referer fallback authorizes the key-free write');
  // An empty Origin is a present header, not a missing one: it must not fall through to Referer.
  r = await post('/api/settings', JSON.stringify({ autoUpdate: false }), { 'Content-Type': 'application/json', origin: '', referer: base });
  assert.equal(r.status, 401, 'an empty Origin must not fall through to Referer');
  // Same-origin passes dashGuard, but the route itself still asks for the current key:
  // the key-free loopback shortcut alone must not mint a new key.
  r = await post('/api/key', undefined, { origin: base });
  assert.equal(r.status, 403, 'a same-origin write without the current key cannot rotate');
  assert.deepEqual(await r.json(), { error: 'current key required' }, 'the 403 names the missing proof');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged without the current key');
  r = await post('/api/key', JSON.stringify({ key: 'wrong-key' }), { 'Content-Type': 'application/json', origin: base });
  assert.equal(r.status, 403, 'a wrong current key cannot rotate');
  assert.deepEqual(await r.json(), { error: 'current key required' }, 'a wrong key gets the same 403 body');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged after a wrong current key');
  r = await post('/api/key', JSON.stringify({ key: 42 }), { 'Content-Type': 'application/json', origin: base });
  assert.equal(r.status, 403, 'a non-string current key cannot rotate');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged after a non-string current key');
  r = await post('/api/key', JSON.stringify({ key: apiKey }), { 'Content-Type': 'application/json', origin: base });
  assert.equal(r.status, 200, 'same-origin write with the current key rotates the key like the dashboard UI');
  apiKey = (await r.json()).key;
  assert.equal(typeof apiKey, 'string');
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'rotated key persisted to config file');
  r = await get('/config');
  assert.equal(r.status, 200, 'fresh bearer key accepted after same-origin rotation');
  assert.equal((await fetch(new URL('/api/state', base))).status, 200, 'GETs stay key-free on loopback');

  // 2e. A rebound page resolves its own hostname to 127.0.0.1, so its Origin equals the
  // request Host and the same-origin gate above passes. The loopback bind therefore
  // refuses any Host header that does not name this server.
  const boundPort = new URL(base).port;
  const rawReq = (path, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const rq = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, res => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    rq.on('error', reject);
    rq.end(body);
  });
  {
    const evil = { host: `evil.test:${boundPort}`, origin: `http://evil.test:${boundPort}` };
    let res = await rawReq('/api/state', evil);
    assert.equal(res.status, 421, 'rebinding Host is refused');
    assert.equal(JSON.parse(res.body).error, 'misdirected host', 'misdirected host error body');
    res = await rawReq('/api/key', evil, 'POST');
    assert.equal(res.status, 421, 'rebinding write is refused');
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged after rebinding write');
    res = await rawReq('/health', evil);
    assert.equal(res.status, 421, 'gate covers routes outside dashGuard');
    res = await rawReq('/api/state', { host: `127.0.0.1.evil.test:${boundPort}` });
    assert.equal(res.status, 421, 'loopback-suffix hostname is refused');
    res = await rawReq('/api/state', { host: `localhost:${boundPort}` });
    assert.equal(res.status, 200, 'localhost Host with the bound port is accepted');
    res = await rawReq('/api/state', { host: `127.0.0.1:${boundPort}` });
    assert.equal(res.status, 200, '127.0.0.1 Host with the bound port is accepted');
    res = await rawReq('/api/state', { host: `[::1]:${boundPort}` });
    assert.equal(res.status, 200, '[::1] Host with the bound port is accepted');
    res = await rawReq('/api/state', { host: 'localhost' });
    assert.equal(res.status, 200, 'a Host without a port names the default port');
    res = await rawReq('/api/state', { host: `127.255.255.255:${boundPort}` });
    assert.equal(res.status, 200, 'the top loopback address is accepted');
    res = await rawReq('/api/state', { host: `127.5.20.255:${boundPort}` });
    assert.equal(res.status, 200, 'one-, two-, and three-digit loopback octets parse');
    res = await rawReq('/api/state', { host: `127.0.0.256:${boundPort}` });
    assert.equal(res.status, 421, 'an octet above 255 is not a loopback name');
    res = await rawReq('/api/state', { host: `evil.127.0.0.1:${boundPort}` });
    assert.equal(res.status, 421, 'a loopback prefix cannot launder a hostile name');
    res = await rawReq('/api/state', { host: `127.0.257:${boundPort}` });
    assert.equal(res.status, 200, 'a short ipv4 form that normalizes into the loopback range is a loopback name');
    res = await rawReq('/api/state', { host: `127.xy.20.255:${boundPort}` });
    assert.equal(res.status, 421, 'a non-digit inside an octet is not a loopback name');
    res = await rawReq('/api/state', { host: `127.259.0.1:${boundPort}` });
    assert.equal(res.status, 421, 'an octet of 259 is not a loopback name');
    res = await rawReq('/api/key', { host: `localhost:${boundPort}`, origin: `http://localhost:${boundPort}`, 'content-type': 'application/json' }, 'POST', JSON.stringify({ key: apiKey }));
    assert.equal(res.status, 200, 'allowed-host same-origin write rotates the key');
    apiKey = JSON.parse(res.body).key;
    assert.equal(typeof apiKey, 'string');
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'rotated key persisted to config file');
    res = await rawReq('/api/state', { host: `localhost:${Number(boundPort) + 1}` });
    assert.equal(res.status, 421, 'Host port mismatch is refused');
    // 2f. A same-host reverse proxy can rewrite Host to a loopback name (nginx's default
    // $proxy_host), so the Host gate passes for remote clients. A forwarding header marks
    // such a request, and the key-free shortcut then answers 401 like a non-loopback bind.
    const proxyHost = `127.0.0.1:${boundPort}`;
    for (const fwd of [{ 'x-forwarded-for': '203.0.113.7' }, { forwarded: 'for=203.0.113.7' }, { 'x-real-ip': '203.0.113.7' }]) {
      const name = Object.keys(fwd)[0];
      res = await rawReq('/api/state', { host: proxyHost, ...fwd });
      assert.equal(res.status, 401, `a loopback request with ${name} needs the key`);
      assert.equal(JSON.parse(res.body).error, 'unauthorized', `${name} gets the auth challenge body`);
      res = await rawReq('/api/key', { host: proxyHost, origin: `http://${proxyHost}`, ...fwd }, 'POST');
      assert.equal(res.status, 401, `a same-origin write with ${name} needs the key`);
    }
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).apiKey, apiKey, 'key unchanged after proxied writes');
    res = await rawReq('/api/state', { host: proxyHost, 'x-forwarded-for': '203.0.113.7', authorization: `Bearer ${apiKey}` });
    assert.equal(res.status, 200, 'the key opens the dashboard through the proxy');
    res = await rawReq('/', { host: proxyHost, 'x-forwarded-for': '203.0.113.7' });
    assert.equal(res.status, 200, 'the login shell stays open through the proxy');
    res = await rawReq('/api/state', { host: proxyHost });
    assert.equal(res.status, 200, 'a plain loopback request without proxy headers stays key-free');
    // No Host header at all: node's HTTP parser refuses an HTTP/1.1 request without
    // Host (400) before the app sees it; either refusal is fail-closed.
    const rawNoHost = (headers) => new Promise((resolve, reject) => {
      const rq = request({ host: '127.0.0.1', port: boundPort, path: '/api/state', setHost: false, headers }, resp => {
        let b = '';
        resp.on('data', c => { b += c; });
        resp.on('end', () => resolve({ status: resp.statusCode, body: b }));
      });
      rq.on('error', reject);
      rq.end();
    });
    res = await rawNoHost({});
    assert.ok([400, 421].includes(res.status), 'missing Host header is refused');
    res = await rawNoHost({ host: '' });
    assert.equal(res.status, 421, 'empty Host header is refused');
    res = await rawReq('/api/state', { host: 'not a host' });
    assert.equal(res.status, 421, 'malformed Host header is refused');
  }

  // 2g. A key-free loopback path import must not read the server's own config or database
  // directory into the snapshot (ALAT-319): a path import stores every regular file under
  // the source in the snapshot db, and GET /api/file serves stored bytes key-free on a
  // loopback bind. A walk's check-then-read on paths cannot be race-free — a file can be
  // swapped between the check and the read, and a hard link to the config file needs no
  // read permission to plant — so a path-kind import needs the key or a login session on
  // every bind (the gate below; a repo import stays on the dashGuard rules). A keyed
  // import still meets the worker containment: the config directory, a parent of it, a
  // symlinked source, a checkout-relative spec, and a symlink swap that lands while the
  // worker is busy all refuse with 403, and a source that only sits under a protected
  // directory stays importable. No refused or allowed import stores a secret.
  {
    const leakParent = mkdtempSync(join(tmp, 'leak-parent-'));
    const leakDir = join(leakParent, 'conf');
    mkdirSync(leakDir, { recursive: true });
    const leakKey = 'alat319-leak-key-7f4a2c9e1b8d5a3f6c0e2d4b9a7f5c3e';
    const leakToken = 'alat319-leak-token-5d3c1b9a7e4f2c8d6a3b9c1e7f4d2a8';
    writeFileSync(join(leakDir, 'server-config.json'), JSON.stringify({ apiKey: leakKey, token: leakToken }));
    mkdirSync(join(leakDir, 'sub'), { recursive: true });
    writeFileSync(join(leakDir, 'sub', 'note.md'), 'a file under the config directory\n');
    const pLeak = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(leakDir, 'server-config.json'), '--db', join(leakParent, 'state-leak.db'), '--interval', '100000']);
    try {
      const waitListen = (p, label) => new Promise((resolve, reject) => {
        let buf = '';
        p.stdout.on('data', chunk => {
          buf += chunk;
          const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
          if (l) resolve(l[1]);
        });
        p.once('exit', code => reject(new Error(`${label} exited early (${code}): ${buf.slice(-300)}`)));
        setTimeout(() => reject(new Error(`${label} did not start: ${buf.slice(-300)}`)), 10_000).unref();
      });
      const leakBase = await waitListen(pLeak, 'leak server');
      const post = (path, bodyObj, keyed) => fetch(new URL(path, leakBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: leakBase, ...(keyed ? { Authorization: `Bearer ${leakKey}` } : {}) }, body: JSON.stringify(bodyObj) });
      const kfGet = path => fetch(new URL(path, leakBase));
      // The URL ends its line at every import call: zero-deps.test.mjs reads `import'`
      // plus a later quote on one line as a module specifier.
      const importBody = src => ({ source: src, kind: 'path' });
      const label = src => src === leakDir ? 'the config directory' : src === leakParent ? 'a parent of it' : 'an innocent directory';
      const assertCleanSnapshot = async (get, why) => {
        const fileRes = await get('/api/file?path=server-config.json');
        const fileBody = await fileRes.text();
        assert.ok(fileRes.status >= 400, `GET /api/file does not serve the config file ${why}: ${fileRes.status} ${fileBody.slice(0, 120)}`);
        assert.ok(!fileBody.includes(leakKey) && !fileBody.includes(leakToken), `GET /api/file returns no secret ${why}`);
        const filesBody = await (await get('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files, [], `GET /api/files lists no stored file ${why}: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey), `GET /api/files returns no secret ${why}`);
        const stateBody = await (await get('/api/state')).text();
        assert.equal(JSON.parse(stateBody).source, null, `GET /api/state keeps no source ${why}: ${stateBody.slice(0, 200)}`);
        assert.ok(!stateBody.includes(leakKey), `GET /api/state returns no secret ${why}`);
      };
      // The gate: a key-free path import cannot reach the walk at all, so the file swap
      // the review drove (a source file exchanged for a symlink to the config file
      // between the walk's check and its read) has no key-free route left. The innocent
      // directory is the shape that probe used: a source the walk would read.
      mkdirSync(join(leakParent, 'innocent'), { recursive: true });
      writeFileSync(join(leakParent, 'innocent', 'data.bin'), 'a benign source file\n');
      for (const source of [join(leakParent, 'innocent'), leakDir, leakParent]) {
        const res = await post('/api/import', importBody(source), false);
        const text = await res.text();
        assert.equal(res.status, 401, `a key-free path import over ${label(source)} is refused by the auth gate: ${res.status} ${text.slice(0, 200)}`);
        assert.equal(JSON.parse(text).error, 'unauthorized', 'the gate answers unauthorized');
        await assertCleanSnapshot(kfGet, `after the key-free ${label(source)} import`);
      }
      // Gate row, kind omitted (ALAT-319 review): resolveSource treats an absent kind over
      // an existing path as a path import, and the gate keys on kind !== 'repo', so a
      // key-free kind-less import is refused like a kind-path one.
      for (const source of [join(leakParent, 'innocent'), leakDir]) {
        const res = await post('/api/import', { source }, false);
        const text = await res.text();
        assert.equal(res.status, 401, `a key-free kind-less path import is refused by the auth gate: ${res.status} ${text.slice(0, 200)}`);
        assert.equal(JSON.parse(text).error, 'unauthorized', 'the kind-less gate row answers unauthorized');
        await assertCleanSnapshot(kfGet, `after the key-free kind-less import of ${label(source)}`);
      }
      // Gate rows, kind repo (ALAT-387): a repo-kind spec git resolves on this machine —
      // an existing path, a file: URL, or a form the resolver cannot classify — needs the
      // key like a path import, because the clone holds committed bytes the server user
      // can read and the requester may read none of them. The private repo is a git repo
      // the server user can read: before the gate, the key-free import cloned it and the
      // file editor served its committed file.
      const privateRepo = join(leakParent, 'private-repo');
      mkdirSync(privateRepo, { recursive: true });
      writeFileSync(join(privateRepo, 'notes.md'), 'PRIVATE-MARKER-387\n');
      assert.equal(git(['init', privateRepo]).status, 0);
      assert.equal(git(['-C', privateRepo, 'add', '-A']).status, 0);
      assert.equal(git(['-C', privateRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'private']).status, 0);
      const repoImport = source => ({ source, kind: 'repo' });
      for (const [source, rowLabel] of [
        [privateRepo, 'the local path'],
        [pathToFileURL(privateRepo).href, 'the file: URL'],
        ['~/private', 'a form the resolver cannot classify'],
      ]) {
        const res = await post('/api/import', repoImport(source), false);
        const text = await res.text();
        assert.equal(res.status, 401, `a key-free repo import over ${rowLabel} is refused by the auth gate: ${res.status} ${text.slice(0, 200)}`);
        assert.equal(JSON.parse(text).error, 'unauthorized', `the ${rowLabel} repo gate row answers unauthorized`);
        await assertCleanSnapshot(kfGet, `after the key-free ${rowLabel} repo import`);
      }
      {
        const res = await kfGet('/api/file?path=notes.md');
        const text = await res.text();
        assert.ok(res.status >= 400, `GET /api/file does not serve the private repo file after the refused repo imports: ${res.status}`);
        assert.ok(!text.includes('PRIVATE-MARKER-387'), 'GET /api/file never serves the private repo bytes');
      }
      // ssh:// stays on the resolver refusal as before: the gate passes it as remote and
      // parseDataSpec holds no ssh form, so the answer keeps its 400 no-data-repo error.
      {
        const res = await post('/api/import',
          repoImport('ssh://github.com/demo/missing'), false);
        const text = await res.text();
        assert.equal(res.status, 400, `a key-free ssh:// repo import stays refused by the resolver: ${res.status} ${text.slice(0, 200)}`);
        assert.match(JSON.parse(text).error, /no data repo at/, 'the ssh refusal names the resolver error');
        await assertCleanSnapshot(kfGet, 'after the key-free ssh:// repo import');
      }
      // A keyed import reaches the worker containment: the config directory and a parent
      // of it refuse with 403 before anything is stored.
      for (const source of [leakDir, leakParent]) {
        const res = await post('/api/import', importBody(source), true);
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed path import over ${label(source)} is refused by the worker containment: ${res.status} ${text.slice(0, 200)}`);
        assert.ok(!text.includes(leakKey), `the ${label(source)} refusal never echoes the apiKey value`);
        await assertCleanSnapshot(kfGet, `after the refused keyed ${label(source)} import`);
      }
      // Containment row, contains (ALAT-319 review): this server's db sits outside the
      // config directory's parent, so a keyed import of that parent is refused only by
      // the ancestor branch (dirReal starts with walkRoot), never by walkRoot === dirReal.
      {
        const npRoot = mkdtempSync(join(tmp, 'leak-np-'));
        const npConf = join(npRoot, 'conf');
        mkdirSync(npConf, { recursive: true });
        writeFileSync(join(npConf, 'server-config.json'), JSON.stringify({ apiKey: leakKey, token: leakToken }));
        const pNp = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(npConf, 'server-config.json'), '--db', join(tmp, 'state-leak-np.db'), '--interval', '100000']);
        try {
          const npBase = await waitListen(pNp, 'no-parent-db server');
          const npPost = (path, bodyObj) => fetch(new URL(path, npBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: npBase, Authorization: `Bearer ${leakKey}` }, body: JSON.stringify(bodyObj) });
          const npGet = path => fetch(new URL(path, npBase));
          const res = await npPost('/api/import', importBody(npRoot));
          const text = await res.text();
          assert.equal(res.status, 403, `a keyed import of a parent that only contains the config directory is refused by the contains clause: ${res.status} ${text.slice(0, 200)}`);
          const npFiles = JSON.parse(await (await npGet('/api/files')).text()).files.map(f => f.path);
          assert.deepEqual(npFiles, [], `the parent import stored nothing: ${JSON.stringify(npFiles)}`);
          const npFile = await (await npGet('/api/file?path=conf/server-config.json')).text();
          assert.ok(!npFile.includes(leakKey) && !npFile.includes(leakToken), 'GET /api/file returns no secret after the refused parent import');
        } finally {
          await stopServer(pNp);
        }
      }
      // Attack move: a symlinked source keeps the path. The source realpath names the
      // config directory, so the keyed import refuses.
      symlinkSync(leakDir, join(leakParent, 'link'));
      {
        const res = await post('/api/import',
          importBody(join(leakParent, 'link')), true);
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed path import of a symlink to the config directory is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.match(text, /refusing a path import over the server config or database directory/, 'the 403 body names the containment refusal');
        await assertCleanSnapshot(kfGet, 'after the refused symlinked-source import');
      }
      // Attack move: a symlink swap keeps the path. The first keyed import holds the
      // worker (ALATE_TEST_WORKER_DELAY_MS), the second names an empty source dir, and
      // the test swaps that dir for a symlink to the config directory while the worker
      // is busy. The worker checks the resolved dir again right before its walk.
      {
        const swapParent = mkdtempSync(join(tmp, 'leak-swap-'));
        const swapConf = join(swapParent, 'conf');
        mkdirSync(swapConf, { recursive: true });
        writeFileSync(join(swapConf, 'server-config.json'), JSON.stringify({ apiKey: leakKey, token: leakToken }));
        const benignSrc = join(swapParent, 'benign');
        mkdirSync(benignSrc, { recursive: true });
        writeFileSync(join(benignSrc, 'note.md'), 'a benign snapshot source\n');
        const swapSrc = join(swapParent, 'evil');
        mkdirSync(swapSrc, { recursive: true });
        const pSwap = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(swapConf, 'server-config.json'), '--db', join(swapParent, 'state-swap.db'), '--interval', '100000'], { ...serverEnv, ALATE_TEST_WORKER_DELAY_MS: '1500' });
        try {
          const swapBase = await waitListen(pSwap, 'swap server');
          const swapPost = (path, bodyObj) => fetch(new URL(path, swapBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: swapBase, Authorization: `Bearer ${leakKey}` }, body: JSON.stringify(bodyObj) });
          const swapGet = path => fetch(new URL(path, swapBase));
          const benign = swapPost('/api/import', importBody(benignSrc));
          const swap = swapPost('/api/import', importBody(swapSrc));
          await new Promise(r => setTimeout(r, 300));
          rmSync(swapSrc, { recursive: true, force: true });
          symlinkSync(swapConf, swapSrc);
          const benignRes = await benign;
          assert.equal(benignRes.status, 200, 'the benign import that holds the worker succeeds');
          const swapRes = await swap;
          const swapText = await swapRes.text();
          assert.equal(swapRes.status, 403, `a keyed path import whose source was swapped for a symlink to the config directory is refused: ${swapRes.status} ${swapText.slice(0, 200)}`);
          assert.match(swapText, /refusing a path import over the server config or database directory/, 'the 403 body names the containment refusal');
          const swapFiles = JSON.parse(await (await swapGet('/api/files')).text()).files.map(f => f.path);
          assert.deepEqual(swapFiles, ['note.md'], `the swapped-source import stored nothing from the config directory: ${JSON.stringify(swapFiles)}`);
          const swapFile = await (await swapGet('/api/file?path=server-config.json')).text();
          assert.ok(!swapFile.includes(leakKey) && !swapFile.includes(leakToken), 'GET /api/file returns no secret after the swapped-source import');
          const swapState = await (await swapGet('/api/state')).text();
          assert.ok(!swapState.includes(leakKey), 'GET /api/state returns no secret after the swapped-source import');
        } finally {
          await stopServer(pSwap);
        }
      }
      // Attack move: the edit path re-imports the stored source after its write, and that
      // re-import runs the same containment check with the dirs the edit op carries
      // (server-worker sets them per op). The source is swapped for a symlink to the
      // server's config directory between the import and the edit: the save writes through
      // the link, and the re-import must refuse before it walks the config tree.
      {
        const edParent = mkdtempSync(join(tmp, 'edit-swap-'));
        const edConf = join(edParent, 'conf');
        mkdirSync(edConf, { recursive: true });
        writeFileSync(join(edConf, 'server-config.json'), JSON.stringify({ apiKey: leakKey, token: leakToken }));
        const edSrc = join(edParent, 'benign');
        mkdirSync(edSrc, { recursive: true });
        writeFileSync(join(edSrc, 'note.md'), 'a benign edit source\n');
        const edSrv = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(edConf, 'server-config.json'), '--db', join(edParent, 'state-ed.db'), '--interval', '100000'], { ...serverEnv, ALATE_TEST_WORKER_DELAY_MS: '1500' });
        try {
          const edBase = await waitListen(edSrv, 'edit-swap server');
          const edPost = (path, bodyObj) => fetch(new URL(path, edBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: edBase, Authorization: `Bearer ${leakKey}` }, body: JSON.stringify(bodyObj) });
          const edGet = path => fetch(new URL(path, edBase));
          const edImport = await edPost('/api/import', importBody(edSrc));
          assert.equal(edImport.status, 200, 'the benign edit-source import succeeds');
          rmSync(edSrc, { recursive: true, force: true });
          symlinkSync(edConf, edSrc);
          const edPut = await fetch(new URL('/api/file', edBase), { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${leakKey}` }, body: JSON.stringify({ path: 'rule.md', base: null, content: '---\ndescription: edit-path swap\n---\n\nBody\n', message: 'test: edit-path swap' }) });
          const edPutText = await edPut.text();
          assert.equal(edPut.status, 403, `an edit whose re-import walks the config directory is refused: ${edPut.status} ${edPutText.slice(0, 200)}`);
          assert.match(edPutText, /refusing a path import over the server config or database directory/, 'the refusal names the containment check');
          const edFiles = JSON.parse(await (await edGet('/api/files')).text()).files.map(f => f.path);
          assert.deepEqual(edFiles, ['note.md'], `the swapped-source edit stored nothing from the config directory: ${JSON.stringify(edFiles)}`);
          const edFile = await (await edGet('/api/file?path=server-config.json')).text();
          assert.ok(!edFile.includes(leakKey) && !edFile.includes(leakToken), 'GET /api/file returns no secret after the swapped-source edit');
        } finally {
          await stopServer(edSrv);
        }
      }
      // Attack move: a relative source keeps the resolution. resolveSource also accepts a
      // spec that exists only under the checkout dir (resolve(repoRoot, spec)), while a
      // request-side realpath would resolve the raw spec against the process cwd. The
      // server cwd sits deeper than the checkout path, so the spec's '..' segments cannot
      // clamp at the root, and the precondition pins the divergence on every host.
      {
        let relCwd = join(tmp, 'leak-cwd');
        while (relCwd.split(sep).length <= repoRoot.split(sep).length) relCwd = join(relCwd, 'deep');
        mkdirSync(relCwd, { recursive: true });
        const relSpec = relative(repoRoot, leakDir);
        assert.ok(!existsSync(resolve(relCwd, relSpec)), 'precondition: the relative spec does not resolve from the server cwd');
        const pRel = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(leakDir, 'server-config.json'), '--db', join(leakParent, 'state-leak-rel.db'), '--interval', '100000'], serverEnv, { cwd: relCwd });
        try {
          const relBase = await waitListen(pRel, 'relative-spec server');
          const relPost = (path, bodyObj) => fetch(new URL(path, relBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: relBase, Authorization: `Bearer ${leakKey}` }, body: JSON.stringify(bodyObj) });
          const relGet = path => fetch(new URL(path, relBase));
          const res = await relPost('/api/import',
            importBody(relSpec));
          const text = await res.text();
          assert.equal(res.status, 403, `a keyed path import of a checkout-relative config-directory spec is refused: ${res.status} ${text.slice(0, 200)}`);
          await assertCleanSnapshot(relGet, 'after the refused relative-spec import');
        } finally {
          await stopServer(pRel);
        }
      }
      // A source that only sits under a protected directory stays importable: its walk
      // cannot reach the config file or the database, and a data repo beside the config
      // file is a legitimate source. The keyed import succeeds and still stores no secret.
      {
        const res = await post('/api/import',
          importBody(join(leakDir, 'sub')), true);
        const text = await res.text();
        assert.equal(res.status, 200, `a path import under the config directory stays importable: ${res.status} ${text.slice(0, 200)}`);
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['note.md'], `only the subdirectory's own file is stored: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the under-directory import');
        assert.equal((await kfGet('/api/file?path=server-config.json')).status, 404, 'the config file is not stored by the under-directory import');
        const stateBody = await (await kfGet('/api/state')).text();
        assert.ok(!stateBody.includes(leakKey) && !stateBody.includes(leakToken), 'GET /api/state returns no secret after the under-directory import');
      }
      // Gate row, session cookie (ALAT-319 review): the browser cannot set Authorization,
      // so a cookie path import with a same-origin Origin imports, and the same cookie
      // with a cross-site Origin is refused.
      {
        const loginRes = await fetch(new URL('/api/login', leakBase), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: leakKey }) });
        assert.equal(loginRes.status, 200, 'the login exchanges the key for a session cookie');
        const cookie = loginRes.headers.get('set-cookie').split(';')[0];
        const cookieImport = origin => fetch(new URL('/api/import', leakBase), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
          body: JSON.stringify(importBody(join(leakParent, 'innocent'))),
        });
        const okRes = await cookieImport(leakBase);
        const okText = await okRes.text();
        assert.equal(okRes.status, 200, `a cookie path import with a same-origin Origin imports: ${okRes.status} ${okText.slice(0, 200)}`);
        const evilRes = await cookieImport('https://evil.example');
        assert.equal(evilRes.status, 401, `a cookie path import with a cross-site Origin is refused: ${evilRes.status}`);
        const cookieFiles = JSON.parse(await (await kfGet('/api/files')).text()).files.map(f => f.path);
        assert.deepEqual(cookieFiles, ['data.bin'], `the cookie import stored only the innocent file: ${JSON.stringify(cookieFiles)}`);
        const cookieFile = await (await kfGet('/api/file?path=server-config.json')).text();
        assert.ok(!cookieFile.includes(leakKey) && !cookieFile.includes(leakToken), 'GET /api/file returns no secret after the cookie imports');
      }
      // Gate rows for the editor writes (ALAT-336): a path-source write re-imports the
      // stored source in the worker (editPathSource calls importSource), so every
      // dashboard write that reaches one needs the key or a login session on every bind,
      // like a path import. Each request below carries a same-origin Origin on purpose:
      // dashGuard passes it, so the 401 comes from the route gate, not the guard. Each
      // payload is one the route would otherwise apply (a valid base, a legal bundle and
      // entry action), so a tree without the gate answers 200 and re-imports the source.
      // A repo-source write stays on the dashGuard rules.
      const kfWrite = (path, bodyObj, method = 'POST') => fetch(new URL(path, leakBase), { method, headers: { 'Content-Type': 'application/json', origin: leakBase }, body: JSON.stringify(bodyObj) });
      const assertWriteGate = async (res, what) => {
        const text = await res.text();
        assert.equal(res.status, 401, `a key-free ${what} over a path source is refused by the route gate: ${res.status} ${text.slice(0, 200)}`);
        assert.equal(JSON.parse(text).error, 'unauthorized', `the ${what} gate answers unauthorized`);
      };
      const kfHash = async () => (await (await kfGet('/api/file?path=data.bin')).json()).hash;
      await assertWriteGate(await kfWrite('/api/file', { path: 'data.bin', content: 'key-free put\n', base: await kfHash() }, 'PUT'), 'PUT /api/file');
      await assertWriteGate(await kfWrite('/api/file', { path: 'data.bin', base: await kfHash() }, 'DELETE'), 'DELETE /api/file');
      await assertWriteGate(await kfWrite('/api/bundle', { action: 'create', name: 'web' }), 'POST /api/bundle');
      await assertWriteGate(await kfWrite('/api/entry', { action: 'create', kind: 'rule', name: 'kf-rule', content: '---\ndescription: key-free probe\n---\n\nrule text\n' }), 'POST /api/entry');
      // None of the four refusals changed the stored snapshot: the walk never ran.
      const gateFiles = JSON.parse(await (await kfGet('/api/files')).text()).files.map(f => f.path);
      assert.deepEqual(gateFiles, ['data.bin'], `the refused writes stored nothing: ${JSON.stringify(gateFiles)}`);
      assert.equal((await kfGet('/api/file?path=server-config.json')).status, 404, 'the config file stays unstored after the refused writes');
      // Attack move (ALAT-336): a hard link to the config file carries no link of its
      // own, so the walk's realpath containment passes (the link's own path sits inside
      // the source) and the keyed edit's re-import walk would store the linked bytes.
      // The walk matches by identity (dev+ino) and refuses wherever it meets the file.
      linkSync(join(leakDir, 'server-config.json'), join(leakParent, 'innocent', 'server-config.json'));
      const keyedPut = bodyObj => fetch(new URL('/api/file', leakBase), { method: 'PUT', headers: { 'Content-Type': 'application/json', origin: leakBase, Authorization: `Bearer ${leakKey}` }, body: JSON.stringify(bodyObj) });
      {
        const res = await keyedPut({ path: 'link-probe.md', content: 'keyed create beside the planted link\n', base: null, message: 'test: keyed edit meets the hard link' });
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed edit whose re-import walk meets a hard link to the config file is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.ok(!text.includes(leakKey), 'the refusal never echoes the apiKey value');
        assert.equal((await kfGet('/api/file?path=server-config.json')).status, 404, 'the hard-linked config file is not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the refused walk stored nothing from the link: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the refused hard-link edit');
      }
      // Same refusal for the database file, with the config link gone so this row pins
      // the dbFile identity on its own.
      unlinkSync(join(leakParent, 'innocent', 'server-config.json'));
      linkSync(join(leakParent, 'state-leak.db'), join(leakParent, 'innocent', 'state-leak.db'));
      {
        const res = await keyedPut({ path: 'db-link-probe.md', content: 'keyed create beside the planted db link\n', base: null, message: 'test: keyed edit meets the db hard link' });
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed edit whose re-import walk meets a hard link to the database file is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.equal((await kfGet('/api/file?path=state-leak.db')).status, 404, 'the hard-linked database file is not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the db-link walk stored nothing: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the refused db-link edit');
      }
      // A save between the plant and the walk defeats identity matching alone
      // (ALAT-360): saveConfig renames a fresh config over the old file on every save,
      // so a link planted before the save keeps an inode that the identity set, read at
      // walk time, no longer names. /api/settings is the save trigger: it saves the
      // config without touching the source or the snapshot.
      unlinkSync(join(leakParent, 'innocent', 'state-leak.db'));
      const staleSrc = join(leakParent, 'innocent');
      linkSync(join(leakDir, 'server-config.json'), join(staleSrc, 'cfg-stale.json'));
      {
        const savedRes = await fetch(new URL('/api/settings', leakBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: leakBase }, body: JSON.stringify({ autoUpdate: false }) });
        assert.equal(savedRes.status, 200, `the save between the plant and the walk answers 200: ${savedRes.status}`);
        const res = await post('/api/import', importBody(staleSrc), true);
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed walk meeting a config link planted before a save is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.ok(!text.includes(leakKey), 'the stale-link refusal never echoes the apiKey value');
        assert.equal((await kfGet('/api/file?path=cfg-stale.json')).status, 404, 'the stale-linked config file is not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the stale-link walk stored nothing: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the stale-link walk');
      }
      // The copy move (ALAT-360): a plain copy of the config file is no link at all — a
      // new inode with one link — so neither identity nor the link count can name it.
      // Only the byte match catches it, and the same match covers a config renamed into
      // the source under a new name.
      unlinkSync(join(staleSrc, 'cfg-stale.json'));
      copyFileSync(join(leakDir, 'server-config.json'), join(staleSrc, 'cfg-copy.json'));
      {
        const res = await post('/api/import', importBody(staleSrc), true);
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed walk meeting a plain copy of the config file is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.ok(!text.includes(leakKey), 'the copy refusal never echoes the apiKey value');
        assert.equal((await kfGet('/api/file?path=cfg-copy.json')).status, 404, 'the copied config file is not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the copy walk stored nothing: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the copy walk');
        unlinkSync(join(staleSrc, 'cfg-copy.json'));
      }
      // Same refusal for the -wal and -shm sidecars (ALAT-315 review finding 21), which
      // no identity set names at all: the guard files hold only the config and the
      // database file themselves. Each sidecar keeps one inode for the server's
      // lifetime, so the link count names a link to it.
      const walFile = `${join(leakParent, 'state-leak.db')}-wal`;
      assert.ok(existsSync(walFile), 'the open database holds a -wal sidecar to link');
      linkSync(walFile, join(staleSrc, 'state-leak-wal.json'));
      {
        const res = await post('/api/import', importBody(staleSrc), true);
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed walk meeting a hard link to the -wal sidecar is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.equal((await kfGet('/api/file?path=state-leak-wal.json')).status, 404, 'the hard-linked -wal sidecar is not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the -wal-link walk stored nothing: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the -wal-link walk');
        unlinkSync(join(staleSrc, 'state-leak-wal.json'));
      }
      const shmFile = `${join(leakParent, 'state-leak.db')}-shm`;
      assert.ok(existsSync(shmFile), 'the open database holds a -shm sidecar to link');
      linkSync(shmFile, join(staleSrc, 'state-leak-shm.json'));
      {
        const res = await post('/api/import', importBody(staleSrc), true);
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed walk meeting a hard link to the -shm sidecar is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.equal((await kfGet('/api/file?path=state-leak-shm.json')).status, 404, 'the hard-linked -shm sidecar is not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the -shm-link walk stored nothing: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the -shm-link walk');
        unlinkSync(join(staleSrc, 'state-leak-shm.json'));
      }
      // A key-only file (ALAT-371): bytes that hold just the key value — no config
      // shape, no link to any guarded file — refuse on the byte match alone, and the
      // snapshot keeps the files it already stored.
      writeFileSync(join(staleSrc, 'key-only.txt'), leakKey);
      {
        const res = await post('/api/import', importBody(staleSrc), true);
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed walk meeting a key-only file is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.ok(text.includes(`refusing a source file that contains the server's own API key or token: key-only.txt`), `the refusal names the secret check and the file: ${text.slice(0, 200)}`);
        assert.ok(!text.includes(leakKey), 'the key-only refusal never echoes the apiKey value');
        assert.equal((await kfGet('/api/file?path=key-only.txt')).status, 404, 'the key-only file is not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the key-only walk stored nothing: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the key-only walk');
        unlinkSync(join(staleSrc, 'key-only.txt'));
      }
      // The same refusal on the edit path (ALAT-371): a keyed write into a source that
      // holds a key-only file re-imports the source after its write, and that walk
      // refuses before the snapshot takes the edited file.
      writeFileSync(join(staleSrc, 'key-only.txt'), leakKey);
      {
        const res = await keyedPut({ path: 'key-edit-probe.md', content: 'keyed create beside the key-only file\n', base: null, message: 'test: keyed edit meets the key-only file' });
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed edit whose re-import walk meets a key-only file is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.ok(!text.includes(leakKey), 'the key-only edit refusal never echoes the apiKey value');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the key-only edit stored nothing: ${filesBody.slice(0, 200)}`);
        unlinkSync(join(staleSrc, 'key-only.txt'));
        rmSync(join(staleSrc, 'key-edit-probe.md'), { force: true }); // a tree without the write-path check keeps the probe file
      }
      // A multi-link data file is ordinary content (ALAT-371): the walk refuses no file
      // for its link count alone, so a source holding one imports and round-trips, and
      // the re-import after the file is gone restores the single-file snapshot. A tree
      // with the link-count refusal answers 403 here, so the 200 pins the change. The
      // refusal rows above leave their innocent probe files on the disk in both trees
      // (the walk refuses after the write), so this first storing import clears them.
      rmSync(join(staleSrc, 'link-probe.md'), { force: true });
      rmSync(join(staleSrc, 'db-link-probe.md'), { force: true });
      writeFileSync(join(staleSrc, 'multi.bin'), 'multi-link data\n');
      linkSync(join(staleSrc, 'multi.bin'), join(leakParent, 'multi-twin.bin'));
      {
        const res = await post('/api/import', importBody(staleSrc), true);
        const text = await res.text();
        assert.equal(res.status, 200, `a keyed import of a source holding a multi-link data file imports: ${res.status} ${text.slice(0, 200)}`);
        assert.equal((await (await kfGet('/api/file?path=multi.bin')).json()).content, 'multi-link data\n', 'the multi-link file round-trips through the snapshot');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin', 'multi.bin'], `the multi-link import stores the data file: ${filesBody.slice(0, 200)}`);
        unlinkSync(join(leakParent, 'multi-twin.bin'));
        unlinkSync(join(staleSrc, 'multi.bin'));
        const reRes = await post('/api/import', importBody(staleSrc), true);
        const reText = await reRes.text();
        assert.equal(reRes.status, 200, `the re-import after the multi-link file is gone answers 200: ${reRes.status} ${reText.slice(0, 200)}`);
        const reFiles = JSON.parse(await (await kfGet('/api/files')).text()).files.map(f => f.path);
        assert.deepEqual(reFiles, ['data.bin'], `the re-import restores the single-file snapshot: ${JSON.stringify(reFiles)}`);
      }
      // The rotation move: the config bytes captured before a key rotation hold the
      // previous key and the still-live token, so only the token match can refuse them
      // after the rotation. /api/key returns the new key once and stops the old bearer,
      // so this row runs last and carries its own bearer.
      const oldCfgBytes = readFileSync(join(leakDir, 'server-config.json'));
      const rotRes = await fetch(new URL('/api/key', leakBase), { method: 'POST', headers: { Authorization: `Bearer ${leakKey}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(rotRes.status, 200, `the key rotation answers 200: ${rotRes.status}`);
      const rotatedKey = (await rotRes.json()).key;
      assert.notEqual(rotatedKey, leakKey, 'the rotation issued a fresh key');
      writeFileSync(join(staleSrc, 'cfg-pre-rotation.json'), oldCfgBytes);
      {
        const rotImportUrl = new URL('/api/import', leakBase);
        const res = await fetch(rotImportUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', origin: leakBase, Authorization: `Bearer ${rotatedKey}` }, body: JSON.stringify(importBody(staleSrc)) });
        const text = await res.text();
        assert.equal(res.status, 403, `a keyed walk meeting the pre-rotation config bytes is refused: ${res.status} ${text.slice(0, 200)}`);
        assert.ok(!text.includes(leakKey) && !text.includes(leakToken), 'the rotation refusal never echoes the old secrets');
        assert.equal((await kfGet('/api/file?path=cfg-pre-rotation.json')).status, 404, 'the pre-rotation config bytes are not stored');
        const filesBody = await (await kfGet('/api/files')).text();
        assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['data.bin'], `the rotation walk stored nothing: ${filesBody.slice(0, 200)}`);
        assert.ok(!filesBody.includes(leakKey) && !filesBody.includes(leakToken), 'GET /api/files returns no secret after the rotation walk');
        unlinkSync(join(staleSrc, 'cfg-pre-rotation.json'));
      }
      // Success rows, kind repo (ALAT-387): a remote https spec stays key-free, and with
      // the key a repo import over a local git repo and over a file: URL works. A fresh
      // server keeps these rows off the snapshot state the refusal rows above pin.
      {
        const okConf = join(leakParent, 'ok-conf');
        mkdirSync(okConf, { recursive: true });
        writeFileSync(join(okConf, 'server-config.json'), JSON.stringify({ apiKey: leakKey, token: leakToken }));
        const pOk = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(okConf, 'server-config.json'), '--db', join(leakParent, 'state-repo-ok.db'), '--interval', '100000']);
        try {
          const okBase = await waitListen(pOk, 'repo-success server');
          const okPost = (bodyObj, keyed) => fetch(new URL('/api/import', okBase), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', origin: okBase, ...(keyed ? { Authorization: `Bearer ${leakKey}` } : {}) },
            body: JSON.stringify(bodyObj),
          });
          const res = await okPost(repoImport('https://github.com/demo/data'), false);
          const text = await res.text();
          assert.equal(res.status, 200, `a key-free remote repo import works: ${res.status} ${text.slice(0, 200)}`);
          const remoteState = JSON.parse(text).state;
          assert.equal(remoteState.source.kind, 'repo');
          assert.equal(remoteState.source.spec, 'https://github.com/demo/data');
          assert.ok(remoteState.inventory.rules.some(rule => rule.name === 'demo-rule.md'), 'the remote import stored the fixture rules');
          assert.ok(!text.includes(leakKey), 'the remote import response never carries a secret');
          const localRes = await okPost(repoImport(ghData), true);
          const localText = await localRes.text();
          assert.equal(localRes.status, 200, `a keyed repo import over a local git repo works: ${localRes.status} ${localText.slice(0, 200)}`);
          assert.equal(JSON.parse(localText).state.source.kind, 'repo');
          const fileUrl = pathToFileURL(ghData).href;
          const fileRes = await okPost(repoImport(fileUrl), true);
          const fileText = await fileRes.text();
          assert.equal(fileRes.status, 200, `a keyed repo import over a file: URL works: ${fileRes.status} ${fileText.slice(0, 200)}`);
          const fileState = JSON.parse(fileText).state;
          assert.equal(fileState.source.kind, 'repo');
          assert.equal(fileState.source.spec, fileUrl);
          assert.ok(fileState.inventory.rules.some(rule => rule.name === 'demo-rule.md'), 'the file: import stored the fixture rules');
        } finally {
          await stopServer(pOk);
        }
      }
    } finally {
      await stopServer(pLeak);
    }
  }

  // 2g-boot. A --data source that holds the config or database directory refuses at boot
  // (ALAT-344): the boot import runs as a top-level await with no route to answer, so the
  // server prints one line that names the data source, the protected directory and the
  // fix, and exits 1, instead of crashing with a worker stack trace that a compose
  // restart loop repeats. The fix line's premise is pinned below: one move out of the
  // data source keeps the refusal, both moves let the server bind.
  {
    const bootParent = mkdtempSync(join(tmp, 'boot-guard-'));
    const bootConf = join(bootParent, 'conf');
    mkdirSync(bootConf, { recursive: true });
    const bootConfReal = realpathSync(bootConf);
    const bootKey = 'alat344-boot-key-9e1b8d5a3f6c0e2d4b9a7f5c3e7f4a2c';
    writeFileSync(join(bootConf, 'server-config.json'), JSON.stringify({ apiKey: bootKey }));
    mkdirSync(join(bootParent, 'rules'), { recursive: true });
    writeFileSync(join(bootParent, 'rules', 'sample.md'), 'description: sample\n\n# sample rule\n');
    const outcome = await new Promise((resolve, reject) => {
      let buf = '';
      const p = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(bootConf, 'server-config.json'), '--db', join(bootConf, 'state-boot.db'), '--data', bootParent, '--interval', '100000']);
      p.stdout?.on('data', chunk => { buf += chunk; });
      p.stderr?.on('data', chunk => { buf += chunk; });
      // 'close', not 'exit': the refusal line rides the stderr pipe, and close fires after stdio flushes.
      p.once('close', (code, signal) => resolve({ code, signal, buf }));
      setTimeout(() => reject(new Error(`boot-guard server did not exit: ${buf.slice(-300)}`)), 10_000).unref();
    });
    assert.equal(outcome.code, 1, `the guarded boot exits 1: code ${outcome.code} signal ${outcome.signal} output ${JSON.stringify(outcome.buf.slice(-400))}`);
    assert.ok(!outcome.buf.includes('alate server on '), 'the guarded boot never serves');
    const lines = outcome.buf.split('\n').filter(l => l.trim() !== '');
    assert.equal(lines.length, 1, `the guarded boot prints exactly one line: ${JSON.stringify(outcome.buf)}`);
    assert.ok(lines[0].includes(`the data source ${bootParent} holds`), `the refusal names the data source path: ${JSON.stringify(lines[0])}`);
    assert.ok(lines[0].includes(`holds the protected directory ${bootConfReal}`), `the refusal names the protected directory path: ${JSON.stringify(lines[0])}`);
    assert.ok(lines[0].includes('move the config and the database out of the data directory'), `the refusal names the fix: ${JSON.stringify(lines[0])}`);
    assert.ok(!outcome.buf.split('\n').some(l => /^\s+at /.test(l)), `no stack trace in the boot refusal: ${JSON.stringify(outcome.buf)}`);
    // The fix line's premise: the worker refuses when any protected directory sits
    // inside the data source, so one move is not enough. With only the database moved
    // out, the config directory is still inside and the boot refuses again. With both
    // out, the boot import runs and the server binds.
    const outsideDb = join(tmp, 'boot-guard-outside-db');
    const outcome2 = await new Promise((resolve, reject) => {
      let buf = '';
      const p2 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(bootConf, 'server-config.json'), '--db', join(outsideDb, 'a.db'), '--data', bootParent, '--interval', '100000']);
      p2.stdout?.on('data', chunk => { buf += chunk; });
      p2.stderr?.on('data', chunk => { buf += chunk; });
      p2.once('close', (code, signal) => resolve({ code, signal, buf }));
      setTimeout(() => reject(new Error(`one-move boot-guard server did not exit: ${buf.slice(-300)}`)), 10_000).unref();
    });
    assert.equal(outcome2.code, 1, `with only the database moved out, the boot still refuses: code ${outcome2.code} signal ${outcome2.signal} output ${JSON.stringify(outcome2.buf.slice(-400))}`);
    assert.ok(!outcome2.buf.includes('alate server on '), 'the one-move boot never serves');
    const lines2 = outcome2.buf.split('\n').filter(l => l.trim() !== '');
    assert.equal(lines2.length, 1, `the one-move boot prints exactly one line: ${JSON.stringify(outcome2.buf)}`);
    assert.ok(lines2[0].includes(`holds the protected directory ${bootConfReal}`), `the one-move refusal names the config directory: ${JSON.stringify(lines2[0])}`);
    assert.ok(lines2[0].includes('move the config and the database out of the data directory'), `the one-move refusal repeats the fix: ${JSON.stringify(lines2[0])}`);

    // The real operator move: the config directory leaves the data source. Writing a
    // new config outside would not clear it — the original stays behind and holds the
    // key, which the walk's API-key byte match refuses, so the boot would still exit 1.
    const outsideConf = join(tmp, 'boot-guard-outside-conf');
    renameSync(bootConf, outsideConf);
    const p3 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(outsideConf, 'server-config.json'), '--db', join(outsideDb, 'cleared.db'), '--data', bootParent, '--interval', '100000']);
    try {
      const bound = await new Promise((resolve, reject) => {
        let buf = '';
        p3.stdout.on('data', chunk => {
          buf += chunk;
          if (buf.includes('alate server on ')) resolve(buf);
        });
        p3.once('exit', code => reject(new Error(`the both-moves boot exited early (${code}): ${buf.slice(-300)}`)));
        setTimeout(() => reject(new Error(`the both-moves boot did not start: ${buf.slice(-300)}`)), 10_000).unref();
      });
      assert.ok(bound.includes('alate server on '), 'with both the config and the database moved out, the server binds');
      assert.ok(!bound.includes('refusing to start'), 'the cleared layout prints no refusal');
    } finally {
      await stopServer(p3);
    }

    // The second 403 class at boot (main's hard-link identity check): a data source
    // whose config and database directories both sit outside can still hold a hard
    // link to the config file. Moving the config out would not clear it, so the line
    // carries the link advice, not the directory advice.
    {
      const linkSource = mkdtempSync(join(tmp, 'boot-guard-link-'));
      linkSync(join(outsideConf, 'server-config.json'), join(linkSource, 'linked-config.json'));
      const outcome4 = await new Promise((resolve, reject) => {
        let buf = '';
        const p4 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(outsideConf, 'server-config.json'), '--db', join(outsideDb, 'linked.db'), '--data', linkSource, '--interval', '100000']);
        p4.stdout?.on('data', chunk => { buf += chunk; });
        p4.stderr?.on('data', chunk => { buf += chunk; });
        p4.once('close', (code, signal) => resolve({ code, signal, buf }));
        setTimeout(() => reject(new Error(`hard-link boot-guard server did not exit: ${buf.slice(-300)}`)), 10_000).unref();
      });
      assert.equal(outcome4.code, 1, `the hard-link boot refuses: code ${outcome4.code} signal ${outcome4.signal} output ${JSON.stringify(outcome4.buf.slice(-400))}`);
      assert.ok(!outcome4.buf.includes('alate server on '), 'the hard-link boot never serves');
      const lines4 = outcome4.buf.split('\n').filter(l => l.trim() !== '');
      assert.equal(lines4.length, 1, `the hard-link boot prints exactly one line: ${JSON.stringify(outcome4.buf)}`);
      assert.ok(lines4[0].includes('is the server config or database file'), `the hard-link refusal names the identity class: ${JSON.stringify(lines4[0])}`);
      assert.ok(lines4[0].includes('remove the named file from the data source'), `the hard-link refusal carries the link advice: ${JSON.stringify(lines4[0])}`);
      assert.ok(!lines4[0].includes('move the config and the database out of the data directory'), `the hard-link refusal carries no directory advice: ${JSON.stringify(lines4[0])}`);
      assert.ok(!outcome4.buf.split('\n').some(l => /^\s+at /.test(l)), `no stack trace in the hard-link refusal: ${JSON.stringify(outcome4.buf)}`);
    }

    // The third 403 class at boot (the API-key byte match): a data source that holds
    // only the key bytes — no config shape, no link to any guarded file — refuses on
    // the secret match alone, and the line carries the file advice without ever
    // echoing the key value.
    {
      const keySource = mkdtempSync(join(tmp, 'boot-guard-secret-'));
      writeFileSync(join(keySource, 'key-only.txt'), bootKey);
      const outcome5 = await new Promise((resolve, reject) => {
        let buf = '';
        const p5 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(outsideConf, 'server-config.json'), '--db', join(outsideDb, 'keyed.db'), '--data', keySource, '--interval', '100000']);
        p5.stdout?.on('data', chunk => { buf += chunk; });
        p5.stderr?.on('data', chunk => { buf += chunk; });
        p5.once('close', (code, signal) => resolve({ code, signal, buf }));
        setTimeout(() => reject(new Error(`secret boot-guard server did not exit: ${buf.slice(-300)}`)), 10_000).unref();
      });
      assert.equal(outcome5.code, 1, `the key-only boot refuses: code ${outcome5.code} signal ${outcome5.signal} output ${JSON.stringify(outcome5.buf.slice(-400))}`);
      assert.ok(!outcome5.buf.includes('alate server on '), 'the key-only boot never serves');
      const lines5 = outcome5.buf.split('\n').filter(l => l.trim() !== '');
      assert.equal(lines5.length, 1, `the key-only boot prints exactly one line: ${JSON.stringify(outcome5.buf)}`);
      assert.ok(lines5[0].includes('refusing a source file that contains the server'), `the secret refusal names the secret class: ${JSON.stringify(lines5[0])}`);
      assert.ok(lines5[0].includes('remove the named file from the data source'), `the secret refusal carries the file advice: ${JSON.stringify(lines5[0])}`);
      assert.ok(!lines5[0].includes('move the config and the database out of the data directory'), `the secret refusal carries no directory advice: ${JSON.stringify(lines5[0])}`);
      assert.ok(!outcome5.buf.includes(bootKey), 'the secret refusal never echoes the key value');
      assert.ok(!outcome5.buf.split('\n').some(l => /^\s+at /.test(l)), `no stack trace in the secret refusal: ${JSON.stringify(outcome5.buf)}`);
    }
  }

  // 2i. A token shorter than 20 characters never refuses a source (ALAT-371): a short
  // value is prose, not a credential — GH_TOKEN=dummy matches "a dummy file" in an
  // ordinary README — so a source holding that prose binds at boot, a 19-character
  // token import answers 200, and a 20-character token refuses at the floor and
  // stores nothing. A tree without the length floor refuses the prose at boot, so the
  // boot row below pins the floor on its own.
  {
    const tokSrc = join(tmp, 'short-token-src');
    mkdirSync(tokSrc, { recursive: true });
    writeFileSync(join(tokSrc, 'README.md'), 'a dummy file lives here\n');
    const tok19 = 'alat371-short-tok19';
    const tok20 = 'alat371-length-tok20';
    assert.equal(tok19.length, 19, 'precondition: the short token holds 19 characters');
    assert.equal(tok20.length, 20, 'precondition: the floor token holds 20 characters');
    const pTok = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(tmp, 'server-config-tok.json'), '--db', join(tmp, 'state-tok.db'), '--data', tokSrc, '--interval', '100000'], { ...serverEnv, GH_TOKEN: 'dummy' });
    try {
      const tokBoot = await new Promise((resolve, reject) => {
        let buf = '';
        pTok.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
          if (k && l) resolve({ base: l[1], key: k[1] });
        });
        pTok.once('exit', code => reject(new Error(`short-token server exited early (${code}): ${buf.slice(-400)}`)));
        setTimeout(() => reject(new Error(`short-token server did not start: ${buf.slice(-400)}`)), 10_000).unref();
      });
      const tokPost = (path, bodyObj) => fetch(new URL(path, tokBoot.base), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: tokBoot.base, Authorization: `Bearer ${tokBoot.key}` }, body: JSON.stringify(bodyObj) });
      const tokGet = path => fetch(new URL(path, tokBoot.base));
      const tokFiles = async () => JSON.parse(await (await tokGet('/api/files')).text()).files.map(f => f.path);
      assert.deepEqual(await tokFiles(), ['README.md'], 'the boot import stored the prose file');
      writeFileSync(join(tokSrc, 'tok19.txt'), tok19);
      assert.equal((await tokPost('/api/settings', { token: tok19 })).status, 200, 'the 19-character token is stored');
      const tokOk = await tokPost('/api/import',
        { source: tokSrc, kind: 'path' });
      const tokOkText = await tokOk.text();
      assert.equal(tokOk.status, 200, `a keyed import of a source holding the 19-character token imports: ${tokOk.status} ${tokOkText.slice(0, 200)}`);
      assert.deepEqual(await tokFiles(), ['README.md', 'tok19.txt'], 'the 19-character import stores the source');
      writeFileSync(join(tokSrc, 'tok20.txt'), tok20);
      assert.equal((await tokPost('/api/settings', { token: tok20 })).status, 200, 'the 20-character token is stored');
      const tokFloor = await tokPost('/api/import',
        { source: tokSrc, kind: 'path' });
      const tokFloorText = await tokFloor.text();
      assert.equal(tokFloor.status, 403, `a keyed import of a source holding the 20-character token refuses: ${tokFloor.status} ${tokFloorText.slice(0, 200)}`);
      assert.ok(tokFloorText.includes(`refusing a source file that contains the server's own API key or token: tok20.txt`), `the refusal names the secret check and the file: ${tokFloorText.slice(0, 200)}`);
      assert.ok(!tokFloorText.includes(tok20), 'the refusal never echoes the token value');
      assert.deepEqual(await tokFiles(), ['README.md', 'tok19.txt'], 'the refused 20-character import stores nothing');
      assert.equal((await tokGet('/api/file?path=tok20.txt')).status, 404, 'the 20-character token file is not stored');
    } finally {
      await stopServer(pTok);
    }
  }

  // 2j. The same 20-character floor pins the configured API key, not only the token
  // (ALAT-380): loadConfig reads a hand-edited config as-is, so a 19-character key is
  // prose, and a source holding it imports, while a 20-character key refuses at the
  // floor and stores nothing. The 19-character server boots with the key already held
  // in its prose source: a tree without the length floor refuses that boot import, so
  // the boot row pins the floor on its own.
  {
    const keySrc = join(tmp, 'short-key-src');
    mkdirSync(keySrc, { recursive: true });
    writeFileSync(join(keySrc, 'README.md'), 'a dummy key alat380-short-key19 lives here\n');
    const key19 = 'alat380-short-key19';
    const key20 = 'alat380-floor-key-20';
    assert.equal(key19.length, 19, 'precondition: the short key holds 19 characters');
    assert.equal(key20.length, 20, 'precondition: the floor key holds 20 characters');
    const bootBase = (p, confName) => new Promise((resolve, reject) => {
      let buf = '';
      p.stdout.on('data', chunk => {
        buf += chunk;
        const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
        if (l) resolve(l[1]);
      });
      p.once('exit', code => reject(new Error(`${confName} server exited early (${code}): ${buf.slice(-400)}`)));
      setTimeout(() => reject(new Error(`${confName} server did not start: ${buf.slice(-400)}`)), 10_000).unref();
    });
    const conf19 = join(tmp, 'server-config-key19.json');
    writeFileSync(conf19, JSON.stringify({ apiKey: key19 }));
    const pKey19 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', conf19, '--db', join(tmp, 'state-key19.db'), '--data', keySrc, '--interval', '100000']);
    try {
      const key19Base = await bootBase(pKey19, 'short-key');
      const key19Post = (path, bodyObj) => fetch(new URL(path, key19Base), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: key19Base, Authorization: `Bearer ${key19}` }, body: JSON.stringify(bodyObj) });
      const key19Files = async () => JSON.parse(await (await fetch(new URL('/api/files', key19Base))).text()).files.map(f => f.path);
      assert.deepEqual(await key19Files(), ['README.md'], 'the boot import stored the prose file holding the 19-character key');
      writeFileSync(join(keySrc, 'key19.txt'), key19);
      const key19Ok = await key19Post('/api/import',
        { source: keySrc, kind: 'path' });
      const key19OkText = await key19Ok.text();
      assert.equal(key19Ok.status, 200, `a keyed import of a source holding the 19-character key imports: ${key19Ok.status} ${key19OkText.slice(0, 200)}`);
      assert.deepEqual(await key19Files(), ['README.md', 'key19.txt'], 'the 19-character import stores the source');
    } finally {
      await stopServer(pKey19);
    }
    // The floor key: the same source, one byte more in the configured key.
    const conf20 = join(tmp, 'server-config-key20.json');
    writeFileSync(conf20, JSON.stringify({ apiKey: key20 }));
    const pKey20 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', conf20, '--db', join(tmp, 'state-key20.db'), '--data', keySrc, '--interval', '100000']);
    try {
      const key20Base = await bootBase(pKey20, 'floor-key');
      const key20Post = (path, bodyObj) => fetch(new URL(path, key20Base), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: key20Base, Authorization: `Bearer ${key20}` }, body: JSON.stringify(bodyObj) });
      const key20Files = async () => JSON.parse(await (await fetch(new URL('/api/files', key20Base))).text()).files.map(f => f.path);
      assert.deepEqual(await key20Files(), ['README.md', 'key19.txt'], 'the boot import stores the source; neither boot file holds the floor key');
      writeFileSync(join(keySrc, 'key20.txt'), key20);
      const keyFloor = await key20Post('/api/import',
        { source: keySrc, kind: 'path' });
      const keyFloorText = await keyFloor.text();
      assert.equal(keyFloor.status, 403, `a keyed import of a source holding the 20-character key refuses: ${keyFloor.status} ${keyFloorText.slice(0, 200)}`);
      assert.ok(keyFloorText.includes(`refusing a source file that contains the server's own API key or token: key20.txt`), `the refusal names the secret check and the file: ${keyFloorText.slice(0, 200)}`);
      assert.ok(!keyFloorText.includes(key20), 'the refusal never echoes the key value');
      assert.deepEqual(await key20Files(), ['README.md', 'key19.txt'], 'the refused 20-character import stores nothing');
      assert.equal((await fetch(new URL('/api/file?path=key20.txt', key20Base))).status, 404, 'the 20-character key file is not stored');
    } finally {
      await stopServer(pKey20);
    }
  }

  // 2g-upgraded. An upgraded v0.4.0 database (ALAT-377): a database that already holds a
  // source skips the boot import, so a v0.4.0 snapshot that predates the import guards
  // kept serving its own key to any local dashboard reader. At boot, before the first
  // request, the stored rows face the import's own rule (refuseProtectedSecret), the
  // identity of the config, the database and its sidecars, and a path below the config
  // or database directory. The purge deletes only the stored rows: one line names them,
  // every on-disk copy stays, and a second boot finds nothing to purge. A clean database
  // boots byte-identical.
  {
    // Seeds a snapshot database the way a v0.4.0 walk stored it: the server's schema, a
    // state row whose source already exists, and files rows handed in as [path, bytes]
    // pairs. WAL keeps the boot from rewriting the journal mode into the file header.
    const seedSnapshotDb = (dbFile, sourceName, rows) => {
      const seed = new DatabaseSync(dbFile);
      seed.exec('PRAGMA journal_mode = WAL');
      seed.exec(`
        CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, content BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS exec_index (id INTEGER PRIMARY KEY CHECK (id = 1), paths TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS updates (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS update_seen (key TEXT PRIMARY KEY, seenAt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS osv_cache (id TEXT PRIMARY KEY, fetchedAt TEXT NOT NULL, record TEXT);
      `);
      seed.prepare('INSERT INTO state (id, value) VALUES (1, ?)').run(JSON.stringify({ source: { kind: 'path', spec: sourceName, name: sourceName, host: '', ref: '', importedSha: '', commitLabel: '', importedAt: '2026-01-01T00:00:00.000Z' }, inventory: null, previous: null, changes: null }));
      const insert = seed.prepare('INSERT INTO files (path, content) VALUES (?, ?)');
      for (const [path, content] of rows) insert.run(path, content);
      seed.close();
    };
    const waitBoot = (p, label) => new Promise((resolve, reject) => {
      let buf = '';
      p.stdout.on('data', chunk => {
        buf += chunk;
        const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
        if (l) resolve(l[1]);
      });
      p.once('exit', code => reject(new Error(`${label} exited early (${code}): ${buf.slice(-300)}`)));
      setTimeout(() => reject(new Error(`${label} did not start: ${buf.slice(-300)}`)), 10_000).unref();
    });
    const collectErr = p => {
      const chunks = [];
      p.stderr.on('data', chunk => chunks.push(chunk));
      return () => Buffer.concat(chunks).toString();
    };
    const upgKey = 'alat377-stored-key-9d3e1b8a5f6c0e2d4b9a7f5c3e7f4a2c';
    const upgToken = 'alat377-stored-token-5a1c9e7b3d2f8e6a4c0b9d7f5e3c1a8';
    assert.ok(upgKey.length >= 20 && upgToken.length >= 20, 'precondition: the seeded values pass the credential length floor');
    // The v0.4.0 layout the audit ran: the config directory sits inside the data source,
    // the database beside the config, and the guard-less walk stored all of it.
    const upgParent = mkdtempSync(join(tmp, 'upgrade-stored-'));
    const upgSrc = join(upgParent, 'data');
    const upgConf = join(upgSrc, 'cfg');
    mkdirSync(upgConf, { recursive: true });
    const upgDb = join(upgConf, 'state-upg.db');
    writeFileSync(join(upgConf, 'server-config.json'), JSON.stringify({ apiKey: upgKey, token: upgToken }));
    writeFileSync(join(upgSrc, 'innocent.txt'), 'a benign source file.\n');
    seedSnapshotDb(upgDb, resolve(upgSrc), [
      ['cfg/server-config.json', readFileSync(join(upgConf, 'server-config.json'))],
      ['cfg/state-upg.db', Buffer.concat([Buffer.from('stored database pages: '), readFileSync(join(upgConf, 'server-config.json'))])],
      ['cfg/state-upg.db-journal', Buffer.concat([Buffer.from('stored journal page: '), Buffer.from(upgToken)])],
      // The byte rule alone: a secret copy outside the config and database directories.
      ['notes/token-note.txt', Buffer.concat([Buffer.from('note: '), Buffer.from(upgToken)])],
      // The path rule alone: a secret-free row inside the protected directory.
      ['cfg/README.md', Buffer.from('# protected\n')],
      ['innocent.txt', Buffer.from('a benign source file.\n')],
    ]);
    const pUpg = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(upgConf, 'server-config.json'), '--db', upgDb, '--interval', '100000']);
    try {
      const upgErr = collectErr(pUpg);
      const upgBase = await waitBoot(pUpg, 'upgrade server');
      const upgGet = path => fetch(new URL(path, upgBase));
      const filesBody = await (await upgGet('/api/files')).text();
      assert.deepEqual(JSON.parse(filesBody).files.map(f => f.path), ['innocent.txt'], `GET /api/files keeps only the clean rows: ${filesBody.slice(0, 200)}`);
      for (const name of ['cfg/server-config.json', 'cfg/state-upg.db', 'cfg/state-upg.db-journal', 'notes/token-note.txt', 'cfg/README.md']) {
        assert.equal((await upgGet(`/api/file?path=${name}`)).status, 404, `GET /api/file no longer serves the stored row ${name}`);
      }
      const innocentRes = await upgGet('/api/file?path=innocent.txt');
      assert.equal(innocentRes.status, 200, 'the clean stored file stays');
      assert.equal(JSON.parse(await innocentRes.text()).content, 'a benign source file.\n', 'the clean stored file keeps its bytes');
      assert.ok((await upgGet('/health')).ok, 'the server runs after the purge instead of refusing');
      const upgErrText = upgErr();
      const purgeLines = upgErrText.split('\n').filter(l => l.includes('purged') && l.includes('stored snapshot'));
      assert.equal(purgeLines.length, 1, `exactly one purge line: ${JSON.stringify(upgErrText.slice(0, 400))}`);
      for (const name of ['cfg/README.md', 'cfg/server-config.json', 'cfg/state-upg.db', 'cfg/state-upg.db-journal', 'notes/token-note.txt']) {
        assert.ok(purgeLines[0].includes(name), `the purge line names ${name}: ${purgeLines[0].slice(0, 300)}`);
      }
      assert.ok(!purgeLines[0].includes(upgKey) && !purgeLines[0].includes(upgToken), 'the purge line never carries a secret value');
      assert.match(purgeLines[0], /new provision key/, 'the purge line says to create a new provision key');
      assert.match(purgeLines[0], /new GitHub token/, 'the purge line says to create a new GitHub token');
      assert.match(purgeLines[0], /backup/, 'the purge line names the backup copies it does not delete');
      assert.match(purgeLines[0], /older layer/, 'the purge line names the older layer copies it does not delete');
      // The purge deletes stored rows only: the on-disk v0.4.0 layout stays untouched.
      for (const onDisk of [join(upgConf, 'server-config.json'), upgDb, join(upgSrc, 'innocent.txt')]) {
        assert.ok(existsSync(onDisk), `the purge never deletes an on-disk file: ${onDisk}`);
      }
      await stopServer(pUpg);
    } finally {
      await stopServer(pUpg);
    }
    // A second boot on the purged database finds nothing: no purge line again, so a
    // compose restart loop prints it once and then serves.
    {
      const pUpg2 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(upgConf, 'server-config.json'), '--db', upgDb, '--interval', '100000']);
      try {
        const upgErr2 = collectErr(pUpg2);
        const upgBase2 = await waitBoot(pUpg2, 'second upgrade server');
        const files2 = await (await fetch(new URL('/api/files', upgBase2))).text();
        assert.deepEqual(JSON.parse(files2).files.map(f => f.path), ['innocent.txt'], 'the second boot keeps the purged state');
        assert.ok(!upgErr2().includes('purged'), 'the second boot prints no purge line');
      } finally {
        await stopServer(pUpg2);
      }
    }
    // A clean stored-snapshot database (the config and the database live outside the
    // data source) boots byte-identical: the purge writes nothing when no row is
    // flagged. The user/ skill rows override every vendored shipped pin, so the boot's
    // update check plans no row and rewrites nothing either.
    {
      const cleanParent = mkdtempSync(join(tmp, 'upgrade-clean-'));
      const cleanSrc = join(cleanParent, 'data');
      mkdirSync(cleanSrc, { recursive: true });
      const cleanConf = join(cleanParent, 'conf');
      mkdirSync(cleanConf, { recursive: true });
      const cleanDb = join(cleanConf, 'state-clean.db');
      writeFileSync(join(cleanConf, 'server-config.json'), JSON.stringify({ apiKey: 'alat377-clean-key-1f2e3d4c5b6a7f8e9d0c1b2a3f4e5d6c', token: upgToken }));
      const cleanRows = [
        ['innocent.txt', Buffer.from('a benign source file.\n')],
        // A 0-byte row (a .gitkeep shape): the server's open creates a 0-byte -wal sidecar
        // before any write, and the identity check must never match an empty guard buffer.
        ['empty.txt', Buffer.alloc(0)],
        ...shipped.map(pin => [`user/agents/skills/${pin.name}/SKILL.md`, Buffer.from('vendored override\n')]),
      ];
      seedSnapshotDb(cleanDb, resolve(cleanSrc), cleanRows);
      const cleanBefore = readFileSync(cleanDb);
      const pClean = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(cleanConf, 'server-config.json'), '--db', cleanDb, '--interval', '100000']);
      try {
        const cleanErr = collectErr(pClean);
        const cleanBase = await waitBoot(pClean, 'clean upgrade server');
        assert.ok((await fetch(new URL('/health', cleanBase))).ok, 'the clean database boots');
        const cleanFiles = JSON.parse(await (await fetch(new URL('/api/files', cleanBase))).text()).files.map(f => f.path);
        assert.deepEqual(cleanFiles, ['empty.txt', 'innocent.txt', ...shipped.map(pin => `user/agents/skills/${pin.name}/SKILL.md`)], `a 0-byte row is not purged: ${cleanFiles.slice(0, 4).join(', ')}`);
        assert.equal((await fetch(new URL('/api/file?path=empty.txt', cleanBase))).status, 200, 'GET /api/file serves the 0-byte row');
        assert.ok(!cleanErr().includes('purged'), 'a clean database prints no purge line');
      } finally {
        await stopServer(pClean);
      }
      const cleanAfter = readFileSync(cleanDb);
      assert.ok(cleanBefore.equals(cleanAfter), 'a clean stored-snapshot database stays byte-identical across boot');
    }
  }

  // 2g2. Boot purge rows the 2g upgrade fixture does not seed (ALAT-397): the key half
  // of the secret rule (a row holding config.apiKey alone — the 2g rows all carry the
  // token, which dashToken() names without setProtectedImportSecret), the byte identity
  // of a guard file (a row byte-equal to the config, a row whose length only collides,
  // and a 0-byte row against the 0-byte -wal), the prefix shapes (a guard directory
  // outside the source, one whose relative path ends in '..', one equal to the source
  // root, and a repo-kind stored source, where the prefix block must stay silent), and
  // the sorted purge order with its ', ' join. The short test keys (under the 20-char
  // MIN_SECRET_LENGTH floor) keep the secret rule inert in the identity and prefix
  // fixtures, so each row pins exactly one check class.
  {
    const seedSnapshotDb = (dbFile, source, rows) => {
      const seed = new DatabaseSync(dbFile);
      seed.exec('PRAGMA journal_mode = WAL');
      seed.exec(`
        CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, content BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS exec_index (id INTEGER PRIMARY KEY CHECK (id = 1), paths TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS updates (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS update_seen (key TEXT PRIMARY KEY, seenAt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS osv_cache (id TEXT PRIMARY KEY, fetchedAt TEXT NOT NULL, record TEXT);
      `);
      seed.prepare('INSERT INTO state (id, value) VALUES (1, ?)').run(JSON.stringify({ source, inventory: null, previous: null, changes: null }));
      const insert = seed.prepare('INSERT INTO files (path, content) VALUES (?, ?)');
      for (const [path, content] of rows) insert.run(path, content);
      seed.close();
    };
    const waitBoot = (p, label) => new Promise((resolve, reject) => {
      let buf = '';
      p.stdout.on('data', chunk => {
        buf += chunk;
        const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
        if (l) resolve(l[1]);
      });
      p.once('exit', code => reject(new Error(`${label} exited early (${code}): ${buf.slice(-300)}`)));
      setTimeout(() => reject(new Error(`${label} did not start: ${buf.slice(-300)}`)), 10_000).unref();
    });
    const collectErr = p => {
      const chunks = [];
      p.stderr.on('data', chunk => chunks.push(chunk));
      return () => Buffer.concat(chunks).toString();
    };
    const assertPurgeLine = (errText, label) => {
      const lines = errText.split('\n').filter(l => l.includes('purged') && l.includes('stored snapshot'));
      assert.equal(lines.length, 1, `${label}: exactly one purge line: ${JSON.stringify(errText.slice(0, 400))}`);
      return lines[0];
    };
    const purgeKey = 'alat397-key-9d3e1b8a5f6c0e2d4b9a7f5c3e7f4a2c';
    const purgeToken = 'alat397-token-5a1c9e7b3d2f8e6a4c0b9d7f5e3c1a8b';
    const pathSource = name => ({ kind: 'path', spec: name, name, host: '', ref: '', importedSha: '', commitLabel: '', importedAt: '2026-01-01T00:00:00.000Z' });

    // The key half of the secret rule, plus the sorted purge order and the ', ' join:
    // the rows are seeded with cfg/z.md before cfg/a.md, so the purge line must list
    // them sorted. innocent.txt pins the rows the purge must keep.
    {
      const p1Parent = mkdtempSync(join(tmp, 'purge-p1-'));
      const p1Src = join(p1Parent, 'data');
      const p1Conf = join(p1Src, 'cfg');
      mkdirSync(p1Conf, { recursive: true });
      const p1Db = join(p1Conf, 'state-p1.db');
      writeFileSync(join(p1Conf, 'server-config.json'), JSON.stringify({ apiKey: purgeKey, token: purgeToken }));
      seedSnapshotDb(p1Db, pathSource(resolve(p1Src)), [
        ['cfg/z.md', Buffer.from('# z\n')],
        ['cfg/a.md', Buffer.from('# a\n')],
        ['notes/key-note.txt', Buffer.concat([Buffer.from('note: '), Buffer.from(purgeKey)])],
        ['innocent.txt', Buffer.from('a benign source file.\n')],
      ]);
      const p1 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(p1Conf, 'server-config.json'), '--db', p1Db, '--interval', '100000']);
      try {
        const p1Err = collectErr(p1);
        const p1Base = await waitBoot(p1, 'p1 purge server');
        const p1Get = path => fetch(new URL(path, p1Base));
        const p1Files = JSON.parse(await (await p1Get('/api/files')).text()).files.map(f => f.path);
        assert.deepEqual(p1Files, ['innocent.txt'], `the key-only row is purged with the cfg rows: ${JSON.stringify(p1Files)}`);
        for (const name of ['cfg/a.md', 'cfg/z.md', 'notes/key-note.txt']) {
          assert.equal((await p1Get(`/api/file?path=${name}`)).status, 404, `GET /api/file no longer serves the stored row ${name}`);
        }
        const p1Line = assertPurgeLine(p1Err(), 'p1');
        assert.ok(p1Line.includes('cfg/a.md, cfg/z.md, notes/key-note.txt'), `the purge line lists the rows sorted and joined with ', ': ${p1Line.slice(0, 300)}`);
        assert.ok(!p1Line.includes(purgeKey) && !p1Line.includes(purgeToken), 'the purge line never carries a secret value');
      } finally {
        await stopServer(p1);
      }
    }

    // The prefix shapes: the config directory sits outside the source (rel '../conf')
    // and the database directory inside it under the name 'db..' (rel 'db..'). A guard
    // directory outside the source must never become a prefix, and 'db..' must still
    // match by startsWith, not endsWith.
    {
      const p2Parent = mkdtempSync(join(tmp, 'purge-p2-'));
      const p2Src = join(p2Parent, 'data');
      const p2Out = join(p2Parent, 'conf');
      const p2In = join(p2Src, 'db..');
      mkdirSync(p2Out, { recursive: true });
      mkdirSync(p2In, { recursive: true });
      const p2Db = join(p2In, 'state-p2.db');
      writeFileSync(join(p2Out, 'server-config.json'), JSON.stringify({ apiKey: 'short397' }));
      seedSnapshotDb(p2Db, pathSource(resolve(p2Src)), [
        ['db../f.txt', Buffer.from('# f\n')],
        ['../conf/leak.txt', Buffer.from('leak shape\n')],
        ['innocent2.txt', Buffer.from('a benign source file.\n')],
      ]);
      const p2 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(p2Out, 'server-config.json'), '--db', p2Db, '--interval', '100000']);
      try {
        const p2Err = collectErr(p2);
        const p2Base = await waitBoot(p2, 'p2 purge server');
        const p2Files = JSON.parse(await (await fetch(new URL('/api/files', p2Base))).text()).files.map(f => f.path).sort();
        assert.deepEqual(p2Files, ['../conf/leak.txt', 'innocent2.txt'], `the outside guard directory purges nothing and the db.. row is purged: ${JSON.stringify(p2Files)}`);
        const p2Line = assertPurgeLine(p2Err(), 'p2');
        assert.ok(p2Line.includes('db../f.txt') && !p2Line.includes('../conf/leak.txt'), `the purge line names only the db.. row: ${p2Line.slice(0, 300)}`);
      } finally {
        await stopServer(p2);
      }
    }

    // A guard directory equal to the source root: relative() returns '' and the
    // `rel &&` guard must keep the empty prefix from matching every row.
    {
      const p3Parent = mkdtempSync(join(tmp, 'purge-p3-'));
      const p3Src = join(p3Parent, 'data');
      mkdirSync(p3Src, { recursive: true });
      const p3Db = join(p3Src, 'state-p3.db');
      writeFileSync(join(p3Src, 'server-config.json'), JSON.stringify({ apiKey: 'short397' }));
      seedSnapshotDb(p3Db, pathSource(resolve(p3Src)), [
        ['innocent3.txt', Buffer.from('a benign source file.\n')],
        ['note3.txt', Buffer.from('note\n')],
      ]);
      const p3 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(p3Src, 'server-config.json'), '--db', p3Db, '--interval', '100000']);
      try {
        const p3Err = collectErr(p3);
        const p3Base = await waitBoot(p3, 'p3 purge server');
        const p3Files = JSON.parse(await (await fetch(new URL('/api/files', p3Base))).text()).files.map(f => f.path).sort();
        assert.deepEqual(p3Files, ['innocent3.txt', 'note3.txt'], `the root-equal guard directory purges nothing: ${JSON.stringify(p3Files)}`);
        assert.ok(!p3Err().includes('purged'), `the root-equal guard directory prints no purge line: ${p3Err().slice(0, 200)}`);
      } finally {
        await stopServer(p3);
      }
    }

    // A repo-kind stored source: the prefix block keys on kind === 'path', so a repo
    // source gets no prefixes even when its stored name resolves and the config
    // directory sits inside it.
    {
      const p4Parent = mkdtempSync(join(tmp, 'purge-p4-'));
      const p4Repo = join(p4Parent, 'repo');
      const p4Conf = join(p4Repo, 'cfg');
      mkdirSync(p4Conf, { recursive: true });
      const p4Db = join(p4Conf, 'state-p4.db');
      const p4Real = realpathSync(p4Repo);
      writeFileSync(join(p4Conf, 'server-config.json'), JSON.stringify({ apiKey: 'short397' }));
      seedSnapshotDb(p4Db, { kind: 'repo', spec: p4Real, name: p4Real, host: '', ref: '', importedSha: '', commitLabel: '', importedAt: '2026-01-01T00:00:00.000Z' }, [
        ['cfg/x.txt', Buffer.from('# x\n')],
        ['innocent4.txt', Buffer.from('a benign source file.\n')],
      ]);
      const p4 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(p4Conf, 'server-config.json'), '--db', p4Db, '--interval', '100000']);
      try {
        const p4Err = collectErr(p4);
        const p4Base = await waitBoot(p4, 'p4 purge server');
        const p4Files = JSON.parse(await (await fetch(new URL('/api/files', p4Base))).text()).files.map(f => f.path).sort();
        assert.deepEqual(p4Files, ['cfg/x.txt', 'innocent4.txt'], `a repo-kind source gets no prefixes: ${JSON.stringify(p4Files)}`);
        assert.ok(!p4Err().includes('purged'), `a repo-kind source prints no purge line: ${p4Err().slice(0, 200)}`);
      } finally {
        await stopServer(p4);
      }
    }

    // The identity check: a row byte-equal to the config file (its short test key keeps
    // the secret rule inert), a row whose length only collides with the config's, a
    // 0-byte row against the 0-byte -wal the server's open creates, and clean rows.
    // Config and database directories sit outside the source, so no prefix rule can
    // flag anything here.
    {
      const qParent = mkdtempSync(join(tmp, 'purge-q1-'));
      const qSrc = join(qParent, 'data');
      const qConf = join(qParent, 'conf');
      mkdirSync(qSrc, { recursive: true });
      mkdirSync(qConf, { recursive: true });
      const qDb = join(qConf, 'state-q.db');
      writeFileSync(join(qConf, 'server-config.json'), JSON.stringify({ apiKey: 'short397' }));
      const qConfigBytes = readFileSync(join(qConf, 'server-config.json'));
      seedSnapshotDb(qDb, pathSource(resolve(qSrc)), [
        ['copy/config-copy.json', qConfigBytes],
        ['copy/collide.txt', Buffer.alloc(qConfigBytes.length, 65)],
        ['keep/zero.bin', Buffer.alloc(0)],
        ['keep/plain.txt', Buffer.from('a benign source file.\n')],
      ]);
      const q1 = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(qConf, 'server-config.json'), '--db', qDb, '--interval', '100000']);
      try {
        const q1Err = collectErr(q1);
        const q1Base = await waitBoot(q1, 'q1 purge server');
        const q1Get = path => fetch(new URL(path, q1Base));
        const q1Files = JSON.parse(await (await q1Get('/api/files')).text()).files.map(f => f.path).sort();
        assert.deepEqual(q1Files, ['copy/collide.txt', 'keep/plain.txt', 'keep/zero.bin'], `only the byte-equal row is purged: ${JSON.stringify(q1Files)}`);
        assert.equal((await q1Get('/api/file?path=copy/config-copy.json')).status, 404, 'GET /api/file no longer serves the byte-equal row');
        const q1Line = assertPurgeLine(q1Err(), 'q1');
        assert.ok(q1Line.includes('copy/config-copy.json') && !q1Line.includes('keep/zero.bin') && !q1Line.includes('copy/collide.txt'), `the purge line names only the byte-equal row: ${q1Line.slice(0, 300)}`);
      } finally {
        await stopServer(q1);
      }
    }

    // The import corners the gate rows above cannot reach (ALAT-397): a file: URL
    // import under an invalid ambient ALATE_GITHUB_HOST must clone (the cloneRepo guard
    // must not consult the host for it), a key-free repo import of a spec the verdict
    // classifies as remote refuses through the resolver with 400, and a key-free
    // kind=path import over such a spec is refused by the gate with 401 before the
    // resolver runs.
    {
      const fileRepo = join(tmp, 'purge-fileurl-repo');
      mkdirSync(fileRepo, { recursive: true });
      writeFileSync(join(fileRepo, 'notes.md'), 'FILEURL-MARKER-397\n');
      assert.equal(git(['init', fileRepo]).status, 0);
      assert.equal(git(['-C', fileRepo, 'add', '-A']).status, 0);
      assert.equal(git(['-C', fileRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'fileurl']).status, 0);
      const importKey = 'alat397-import-key-4c0b9d7f5e3c1a8b9d3e1b8a5f6c0e2d';
      const importConf = join(tmp, 'purge-import-config.json');
      writeFileSync(importConf, JSON.stringify({ apiKey: importKey }));
      const importEnv = { ...serverEnv };
      delete importEnv.ALATE_TEST_GH_BASE;
      importEnv.ALATE_GITHUB_HOST = 'https://bad host';
      const importSrv = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', importConf, '--db', join(tmp, 'purge-import-state.db'), '--interval', '100000'], importEnv);
      try {
        const importBase = await waitBoot(importSrv, 'import server');
        const importPost = (bodyObj, keyed) => fetch(new URL('/api/import',
          importBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: importBase, ...(keyed ? { Authorization: `Bearer ${importKey}` } : {}) }, body: JSON.stringify(bodyObj) });
        const fileRes = await importPost({ source: pathToFileURL(fileRepo).href, kind: 'repo' }, true);
        const fileText = await fileRes.text();
        assert.equal(fileRes.status, 200, `a file: URL import ignores the invalid ambient host: ${fileRes.status} ${fileText.slice(0, 200)}`);
        const fileGet = await fetch(new URL('/api/file?path=notes.md', importBase));
        assert.equal(JSON.parse(await fileGet.text()).content, 'FILEURL-MARKER-397\n', 'the file: URL import serves the cloned file');
        const badRes = await importPost({ source: 'octo/name', kind: 'repo' }, false);
        const badText = await badRes.text();
        assert.equal(badRes.status, 400, `a key-free remote import refuses through the resolver with an invalid ambient host: ${badRes.status} ${badText.slice(0, 200)}`);
        assert.ok(badText.includes('ALATE_GITHUB_HOST'), `the refusal names the variable: ${badText.slice(0, 200)}`);
        const pathRes = await importPost({ source: 'octo/name', kind: 'path' }, false);
        const pathText = await pathRes.text();
        assert.equal(pathRes.status, 401, `a key-free kind=path import over a remote-classifiable spec is refused by the gate: ${pathRes.status} ${pathText.slice(0, 200)}`);
        assert.equal(JSON.parse(pathText).error, 'unauthorized', 'the gate answers unauthorized');
      } finally {
        await stopServer(importSrv);
      }
      // A local dir@ref spec: the ref must reach the clone, so the import checks out
      // the ref's commit instead of dropping the '@ref' tail into the clone URL. The
      // spec is relative two-segment ('octo/refrepo@rel-1') because parseDataSpec's
      // owner/name forms refuse an absolute path with a ref tail; the server's cwd
      // moves to the fixture dir so existsSync resolves the local dir there.
      const refCwd = join(tmp, 'purge-ref-cwd');
      const refRepo = join(refCwd, 'octo', 'refrepo');
      mkdirSync(refRepo, { recursive: true });
      writeFileSync(join(refRepo, 'notes.md'), 'REF-MARK-1\n');
      assert.equal(git(['init', refRepo]).status, 0);
      assert.equal(git(['-C', refRepo, 'add', '-A']).status, 0);
      assert.equal(git(['-C', refRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'first']).status, 0);
      assert.equal(git(['-C', refRepo, 'branch', 'rel-1']).status, 0);
      writeFileSync(join(refRepo, 'notes.md'), 'REF-MARK-2\n');
      assert.equal(git(['-C', refRepo, 'add', '-A']).status, 0);
      assert.equal(git(['-C', refRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'second']).status, 0);
      const refSha = git(['-C', refRepo, 'rev-parse', 'rel-1'], { encoding: 'utf8' }).stdout.trim();
      const refKey = 'alat397-refkey-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d';
      const refConf = join(tmp, 'purge-ref-config.json');
      writeFileSync(refConf, JSON.stringify({ apiKey: refKey }));
      const refSrv = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', refConf, '--db', join(tmp, 'purge-ref-state.db'), '--interval', '100000'], serverEnv, { cwd: refCwd });
      try {
        const refBase = await waitBoot(refSrv, 'ref server');
        const refRes = await fetch(new URL('/api/import',
          refBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: refBase, Authorization: `Bearer ${refKey}` }, body: JSON.stringify({ source: 'octo/refrepo@rel-1', kind: 'repo' }) });
        const refText = await refRes.text();
        assert.equal(refRes.status, 200, `a local dir@ref repo import clones the ref: ${refRes.status} ${refText.slice(0, 200)}`);
        const refState = JSON.parse(await (await fetch(new URL('/api/state', refBase))).text()).source;
        assert.equal(refState.ref, 'rel-1', `the import stores the ref: ${JSON.stringify(refState)}`);
        assert.equal(refState.importedSha, refSha, `the import checks out the ref's commit: ${refState.importedSha} vs ${refSha}`);
        const refGet = await fetch(new URL('/api/file?path=notes.md', refBase));
        const refContent = await refGet.text();
        assert.equal(JSON.parse(refContent).content, 'REF-MARK-1\n', `the import serves the ref's file content: ${refContent.slice(0, 120)}`);
      } finally {
        await stopServer(refSrv);
      }
      // A remote clone URL is built from the spec's own host, not the ambient
      // ALATE_GITHUB_HOST, and the fixture host only substitutes through the git config
      // seam: the insteadOf rewrite serves a local repo for the spec's host and a dead
      // path for the ambient host, so a URL that used the wrong host cannot clone.
      {
        const ghA = join(tmp, 'purge-gha', 'octo', 'missing');
        mkdirSync(ghA, { recursive: true });
        writeFileSync(join(ghA, 'remote.md'), 'REMOTE-MARK-397\n');
        assert.equal(git(['init', ghA]).status, 0);
        assert.equal(git(['-C', ghA, 'add', '-A']).status, 0);
        assert.equal(git(['-C', ghA, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'remote']).status, 0);
        const hostCfg = join(tmp, 'purge-host-gitconfig');
        writeFileSync(hostCfg, `[url "${pathToFileURL(join(tmp, 'purge-gha')).href}/"]\n\tinsteadOf = https://spec-host.invalid/\n[url "${pathToFileURL(join(tmp, 'purge-ghb-dead')).href}/"]\n\tinsteadOf = https://env-host.invalid/\n`);
        const hostEnv = { ...serverEnv, ALATE_TEST_GIT_CONFIG_GLOBAL: hostCfg, ALATE_GITHUB_HOST: 'env-host.invalid' };
        delete hostEnv.ALATE_TEST_GH_BASE;
        const hostKey = 'alat397-hostkey-2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e';
        const hostConf = join(tmp, 'purge-host-config.json');
        writeFileSync(hostConf, JSON.stringify({ apiKey: hostKey }));
        const hostSrv = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', hostConf, '--db', join(tmp, 'purge-host-state.db'), '--interval', '100000'], hostEnv);
        try {
          const hostBase = await waitBoot(hostSrv, 'host server');
          const hostRes = await fetch(new URL('/api/import',
            hostBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: hostBase }, body: JSON.stringify({ source: 'spec-host.invalid/octo/missing', kind: 'repo' }) });
          const hostText = await hostRes.text();
          assert.equal(hostRes.status, 200, `a remote import clones from the spec's own host: ${hostRes.status} ${hostText.slice(0, 200)}`);
          const hostGet = await fetch(new URL('/api/file?path=remote.md', hostBase));
          const hostContent = await hostGet.text();
          assert.equal(JSON.parse(hostContent).content, 'REMOTE-MARK-397\n', `the clone came from the spec host's fixture: ${hostContent.slice(0, 120)}`);
        } finally {
          await stopServer(hostSrv);
        }
      }
    }
  }

  // 2h. A symlinked source keeps the live project root the link's parent (ALAT-319
  // review): the inventory derives the live workspace from dirname(resolved.dir), and
  // overwriting resolved.dir with the walk realpath moved it to the symlink target's
  // parent, where the live checkouts do not exist (live 'gone', files 'missing').
  {
    const ws = join(tmp, 'live-ws');
    const realRepo = join(ws, 'real', 'agent-data');
    mkdirSync(join(realRepo, 'projects', 'proj1'), { recursive: true });
    writeFileSync(join(realRepo, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: { proj1: [] } }));
    writeFileSync(join(realRepo, 'projects', 'proj1', 'AGENTS.md'), '# proj1\n');
    mkdirSync(join(ws, 'proj1'), { recursive: true });
    writeFileSync(join(ws, 'proj1', 'AGENTS.md'), '# proj1\n');
    mkdirSync(join(ws, 'conf'), { recursive: true });
    const liveKey = 'alat319-live-key-3c9e1b8d5a3f6c0e2d4b9a7f5c3e7f4a';
    writeFileSync(join(ws, 'conf', 'server-config.json'), JSON.stringify({ apiKey: liveKey }));
    symlinkSync(join('real', 'agent-data'), join(ws, 'agent-data'));
    const pLive = spawnServer(['--port', '0', '--host', '127.0.0.1', '--config', join(ws, 'conf', 'server-config.json'), '--db', join(tmp, 'state-live.db'), '--interval', '100000']);
    try {
      const liveBase = await new Promise((resolve, reject) => {
        let buf = '';
        pLive.stdout.on('data', chunk => {
          buf += chunk;
          const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
          if (l) resolve(l[1]);
        });
        pLive.once('exit', code => reject(new Error(`live-root server exited early (${code}): ${buf.slice(-300)}`)));
        setTimeout(() => reject(new Error(`live-root server did not start: ${buf.slice(-300)}`)), 10_000).unref();
      });
      const livePost = (path, bodyObj) => fetch(new URL(path, liveBase), { method: 'POST', headers: { 'Content-Type': 'application/json', origin: liveBase, Authorization: `Bearer ${liveKey}` }, body: JSON.stringify(bodyObj) });
      const res = await livePost('/api/import',
        { source: join(ws, 'agent-data'), kind: 'path' });
      const text = await res.text();
      assert.equal(res.status, 200, `the symlinked source imports: ${res.status} ${text.slice(0, 200)}`);
      const state = JSON.parse(await (await fetch(new URL('/api/state', liveBase))).text());
      const proj = state.inventory?.projects?.named?.find(p => p.name === 'proj1');
      assert.ok(proj, 'the snapshot lists the proj1 project');
      assert.equal(proj.live, 'checked', `the live root stays the link's parent: ${JSON.stringify(proj)}`);
      const agents = proj.entries.find(e => e.path === 'AGENTS.md');
      assert.ok(agents, 'the project lists its snapshot AGENTS.md');
      assert.equal(agents.status, 'sync', `the live AGENTS.md compares against the snapshot: ${JSON.stringify(proj.entries)}`);
    } finally {
      await stopServer(pLive);
    }
  }

  // 5. Update loop: poll lastChecked, then provision refreshes shas, then a new origin commit flips behind.
  await waitFor(async () => {
    body = await (await get('/health')).json();
    return body.update.lastChecked !== null;
  }, 10_000);
  assert.equal(body.update.enabled, true);
  assert.equal(body.update.behind, false);
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.results.map(x => x.code), [0, 0, 0]);
  assert.ok(body.results[0].output.includes(join(tmpHome, '.omp', 'agent', 'rules')), 'success reports the installation destination');
  // P3 (fix list 2026-11-10): a JSON request with no body must provision, not fail
  // the parse step; a malformed non-empty body keeps the pinned parse error.
  r = await post('/provision', undefined, { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` });
  assert.equal(r.status, 200, 'a JSON request with no body provisions');
  assert.equal((await r.json()).ok, true);
  r = await post('/provision', '', { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` });
  assert.equal(r.status, 200, 'a zero-length JSON body provisions');
  r = await post('/provision', '{oops', { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid JSON body');
  assert.equal(readFileSync(join(tmpHome, '.omp', 'agent', 'rules', 'demo-rule.md'), 'utf8').replaceAll('\r\n', '\n'), '---\ndescription: demo rule\n---\n\nBody\n');
  const snapshot = new DatabaseSync(stateFile, { readOnly: true });
  try {
    assert.equal(Buffer.from(snapshot.prepare('SELECT content FROM files WHERE path = ?').get('demo-rule.md').content).toString().replaceAll('\r\n', '\n'), '---\ndescription: demo rule\n---\n\nBody\n');
    assert.equal(snapshot.prepare("SELECT COUNT(*) AS n FROM files WHERE path LIKE '.git/%'").get().n, 0);
  } finally { snapshot.close(); }

  // 5b. install-projects.mjs through the server (specs/install-projects.md): a listed
  // project file reaches the workspace checkout on a path source (root = dirname of the
  // source), an explicit projectsRoot overrides it, null clears it, and a missing
  // directory is refused before any state change.
  {
    const projData = join(tmp, 'proj-data');
    mkdirSync(join(projData, 'projects', 'proj'), { recursive: true });
    mkdirSync(join(projData, 'user', 'omp', 'agent'), { recursive: true });
    writeFileSync(join(projData, 'demo-rule.md'), '---\ndescription: proj rule\n---\n\nBody\n');
    // Same bytes the home already holds, so install-user.mjs stays green (exit 0) and the
    // pipeline reaches install-projects.mjs.
    writeFileSync(join(projData, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
    writeFileSync(join(projData, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: { proj: ['release.mjs'] } }));
    writeFileSync(join(projData, 'projects', 'proj', 'release.mjs'), 'new release bytes\n');
    // Sibling checkout: a path source derives --root from dirname(source), so the
    // checkout lives directly under tmp.
    mkdirSync(join(tmp, 'proj'), { recursive: true });
    writeFileSync(join(tmp, 'proj', 'release.mjs'), 'old release bytes\n');
    r = await postJson('/config', { path: projData }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.ok, true, 'the project fixture provisions green');
    assert.deepEqual(body.results.map(x => x.code), [0, 0, 0]);
    assert.equal(readFileSync(join(tmp, 'proj', 'release.mjs'), 'utf8'), 'new release bytes\n', 'the snapshot bytes replaced the checkout file');
    body = await (await get('/api/state')).json();
    const projItem = body.provision.items.find(i => i.item === 'projects/proj/release.mjs');
    assert.ok(projItem, 'the installed project file appears as an item');
    assert.equal(projItem.status, 'updated', 'a machine copy with no capture baseline is replaced');
    // Second run: the snapshot bytes match, so the file is never rewritten and the item
    // reports unchanged.
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.ok, true, 'the second project provision stays green');
    assert.equal(readFileSync(join(tmp, 'proj', 'release.mjs'), 'utf8'), 'new release bytes\n', 'the idempotent run rewrites nothing');
    body = await (await get('/api/state')).json();
    const unchangedItem = body.provision.items.find(i => i.item === 'projects/proj/release.mjs');
    assert.ok(unchangedItem, 'the project file appears as an item on the second run');
    assert.equal(unchangedItem.status, 'unchanged', 'the matching checkout reports unchanged');
    // Explicit override: the configured root wins over the dirname fallback.
    const otherWs = join(tmp, 'other-ws');
    mkdirSync(join(otherWs, 'proj'), { recursive: true });
    writeFileSync(join(otherWs, 'proj', 'release.mjs'), 'other checkout bytes\n');
    r = await postJson('/config', { path: projData, projectsRoot: otherWs }, true);
    assert.equal(r.status, 200);
    body = await (await get('/config')).json();
    assert.equal(body.projectsRoot, otherWs, 'GET /config reports the stored projectsRoot');
    r = await postJson('/provision', {}, true);
    assert.equal((await r.json()).ok, true);
    assert.equal(readFileSync(join(otherWs, 'proj', 'release.mjs'), 'utf8'), 'new release bytes\n', 'the override root received the snapshot bytes');
    assert.equal(readFileSync(join(tmp, 'proj', 'release.mjs'), 'utf8'), 'new release bytes\n', 'the fallback checkout is untouched under the override');
    // null clears the stored root; GET /config reports the cleared value.
    r = await postJson('/config', { path: projData, projectsRoot: null }, true);
    assert.equal(r.status, 200);
    assert.equal((await (await get('/config')).json()).projectsRoot, null, 'projectsRoot null clears the stored root');
    // A lone projectsRoot changes only the root; the source stays.
    r = await postJson('/config', { projectsRoot: otherWs }, true);
    assert.equal(r.status, 200, 'a lone projectsRoot is accepted without a source change');
    body = await (await get('/config')).json();
    assert.equal(body.projectsRoot, otherWs, 'the lone projectsRoot persisted');
    assert.equal(body.path, projData, 'the lone projectsRoot kept the source');
    r = await postJson('/config', { projectsRoot: null }, true);
    assert.equal(r.status, 200);
    // A projectsRoot that is not an existing directory is refused before any change.
    r = await postJson('/config', { path: projData, projectsRoot: join(tmp, 'no-such-dir') }, true);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'invalid projectsRoot');
    assert.equal((await (await get('/config')).json()).projectsRoot, null, 'a rejected projectsRoot leaves the stored root alone');
    // Restore the section-5 state this block replaced: the repo source with its
    // provisioned sha, so the update-loop assertions after the block hold.
    r = await postJson('/config', { repo: origin }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
  }

  // Exec bits through the server (specs/canonical-form.md): the snapshot copy has no
  // .git, so the import records the source index's exec list and the provision hands it
  // to the scripts (ALATE_EXEC_PATHS). Three checkout shapes, so the 0755 outcome can
  // only come from the recorded list: an existing 0755 copy keeps it, an existing 0644
  // copy is raised, and a checkout without the file gets it fresh.
  {
    const execData = join(tmp, 'exec-data');
    mkdirSync(join(execData, 'projects', 'execc', 'scripts'), { recursive: true });
    mkdirSync(join(execData, 'projects', 'execc2', 'scripts'), { recursive: true });
    mkdirSync(join(execData, 'projects', 'execc3', 'scripts'), { recursive: true });
    mkdirSync(join(execData, 'user', 'omp', 'agent'), { recursive: true });
    writeFileSync(join(execData, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
    writeFileSync(join(execData, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: { execc: ['scripts/release.sh'], execc2: ['scripts/release.sh'], execc3: ['scripts/release.sh'] } }));
    writeFileSync(join(execData, 'projects', 'execc', 'scripts', 'release.sh'), '#!/bin/sh\necho release\n');
    writeFileSync(join(execData, 'projects', 'execc2', 'scripts', 'release.sh'), '#!/bin/sh\necho release\n');
    writeFileSync(join(execData, 'projects', 'execc3', 'scripts', 'release.sh'), '#!/bin/sh\necho release\n');
    const gitExec = args => {
      const g = git(['-C', execData, ...args], { encoding: 'utf8' });
      assert.equal(g.status, 0, `exec fixture git failed: ${g.stderr}`);
    };
    gitExec(['init', '-q']);
    gitExec(['add', '.']);
    gitExec(['update-index', '--chmod=+x', 'projects/execc/scripts/release.sh']);
    gitExec(['update-index', '--chmod=+x', 'projects/execc2/scripts/release.sh']);
    gitExec(['update-index', '--chmod=+x', 'projects/execc3/scripts/release.sh']);
    gitExec(['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'exec fixture']);
    // execc holds an existing 0755 copy — the shape the bug demoted to 0644; execc2 an
    // existing 0644 copy and execc3 no copy at all, so only the recorded list can end
    // at 0755 there.
    mkdirSync(join(tmp, 'execc', 'scripts'), { recursive: true });
    writeFileSync(join(tmp, 'execc', 'scripts', 'release.sh'), 'old release bytes\n');
    chmodSync(join(tmp, 'execc', 'scripts', 'release.sh'), 0o755);
    mkdirSync(join(tmp, 'execc2', 'scripts'), { recursive: true });
    writeFileSync(join(tmp, 'execc2', 'scripts', 'release.sh'), 'old release bytes\n');
    mkdirSync(join(tmp, 'execc3', 'scripts'), { recursive: true });
    let rExec = await postJson('/config', { path: execData }, true);
    assert.equal(rExec.status, 200);
    rExec = await postJson('/provision', {}, true);
    assert.equal(rExec.status, 200);
    const bodyExec = await rExec.json();
    assert.equal(bodyExec.ok, true, 'the exec fixture provisions green');
    assert.equal(statSync(join(tmp, 'execc', 'scripts', 'release.sh')).mode & 0o777, 0o755,
      'an existing 0755 checkout copy keeps its exec bit through the server');
    assert.equal(statSync(join(tmp, 'execc2', 'scripts', 'release.sh')).mode & 0o777, 0o755,
      'an existing 0644 copy is raised by the recorded list, not by the never-demote rule');
    assert.equal(statSync(join(tmp, 'execc3', 'scripts', 'release.sh')).mode & 0o777, 0o755,
      'a fresh checkout file takes the recorded exec mode');
    // Restore the provisioned repo state the next assertions build on: update.behind
    // reads provisionedSha, which a path-source provision leaves empty.
    rExec = await postJson('/config', { repo: origin }, true);
    assert.equal(rExec.status, 200);
    rExec = await postJson('/provision', {}, true);
    assert.equal(rExec.status, 200);
    assert.equal((await rExec.json()).ok, true, 'the restored repo source provisions green');
  }

  assert.equal((await postJson('/config', { repo: origin }, true)).status, 200, 're-import preserves the provisioned baseline');
  // Write flags (specs/source-write-flags.md): a repo source reports neither.
  body = await (await get('/health')).json();
  assert.equal(body.git, null, 'a repo source reports no git flag');
  assert.equal(body.writable, null, 'a repo source reports no writable flag');
  assert.equal((await (await get('/config')).json()).tokenSet, true, 'a source refresh preserves the stored credential');
  git(['-C', origin, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'second']);
  await waitFor(async () => {
    body = await (await get('/health')).json();
    return body.update.behind === true;
  }, 10_000);

  // 3. Reject overlapping requests even when the client pauses before it sends them.
  writeFileSync(provisionGate, '');
  const first = postJson('/provision', {}, true);
  let queuedImport;
  try {
    await waitFor(async () => (await (await get('/health')).json()).running, 10_000);
    await new Promise(r => setTimeout(r, 600));
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, 'provision already running');
    assert.equal((await postJson('/config', { path: emptyDir }, true)).status, 409);
    // An import requested during a provision waits for it instead of answering 409, so
    // back-to-back provisions cannot starve imports (ALAT-313).
    // The URL ends its line: zero-deps.test.mjs reads `import'` plus a later quote as a module specifier.
    queuedImport = postJson('/api/import',
      { source: origin, kind: 'repo' });
  } finally { rmSync(provisionGate, { force: true }); }
  await first;
  assert.equal((await queuedImport).status, 200, 'the import queued during the provision runs after it');
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);

  r = await postJson('/config', { repo: 'https://github.com/demo/data' }, true);
  assert.equal(r.status, 200);
  assert.equal(persisted().source.importedSha, sha1, '/config stores the selected GitHub commit');
  assert.equal((await (await get('/health')).json()).update.behind, false, 'a different repo has no provisioned baseline');
  assert.equal((await postJson('/config', { repo: origin }, true)).status, 200);

  // A stored snapshot provisions without the remote. A failed refresh preserves it.
  const offline = join(tmp, 'origin-offline');
  renameSync(origin, offline);
  try {
    r = await postJson('/config', { repo: origin }, true);
    assert.equal(r.status, 400);
    assert.equal((await (await get('/config')).json()).repo, origin);
    // A failed switch that carries a replacement token restores and repersists the old
    // one. repo pointing at an existing dir passes repoValid and dies inside
    // selectSource, so the route catch (not validation) must restore the token.
    r = await postJson('/config', { repo: emptyDir, token: 'alate-test-token-roll' }, true);
    assert.equal(r.status, 400, `a failed source switch refuses: ${JSON.stringify(await r.json())}`);
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).token, 'alate-test-token-9f2c', 'a failed switch restores and repersists the previous token');
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).token, 'alate-test-token-9f2c', 'the snapshot provision after a failed switch persists the restored token');
  } finally { renameSync(offline, origin); }

  const invalidSnapshot = join(tmp, 'invalid-snapshot');
  mkdirSync(invalidSnapshot);
  writeFileSync(join(invalidSnapshot, 'new-rule.md'), '---\ndescription: new rule\n---\nNew\n');
  symlinkSync(data, join(invalidSnapshot, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  r = await postJson('/api/import', { source: invalidSnapshot });
  assert.equal(r.status, 400);
  assert.equal(persisted().source.spec, origin, 'unsafe import preserves the selected snapshot');
  r = await postJson('/config', { path: invalidSnapshot }, true);
  assert.equal(r.status, 400);
  assert.equal(typeof (await r.json()).error, 'string');
  assert.equal(persisted().source.spec, origin, 'rejected configuration preserves the selected snapshot');
  const stored = new DatabaseSync(stateFile);
  try {
    assert.equal(stored.prepare('SELECT path FROM files WHERE path = ?').get('new-rule.md'), undefined, 'failed import rolls back file writes');
    for (const path of ['../escape.txt', 'C:\\escape.txt', '/escape.txt', 'nested\\escape.txt', 'nested:escape.txt', 'nested/./escape.txt', 'nested//escape.txt', 'nested/../escape.txt', 'nul\0.txt']) {
      // A live server's checker holds the write lock for seconds; wait the tick out.
      await retryOnLocked(() => stored.prepare('INSERT INTO files (path, content) VALUES (?, ?)').run(path, new TextEncoder().encode('unsafe')));
      try {
        r = await postJson('/provision', {}, true);
        assert.equal(r.status, 500, 'stored traversal cannot provision outside the temporary snapshot');
      } finally { await retryOnLocked(() => stored.prepare('DELETE FROM files WHERE path = ?').run(path)); }
    }
  } finally { stored.close(); }

  // 4. Script failure surfaces a non-zero code with the full result shape.
  r = await postJson('/config', { path: emptyDir }, true);
  assert.equal(r.status, 200);
  // source switch to a path disables the update loop
  body = await (await get('/health')).json();
  assert.equal(body.update.enabled, false);
  // Write flags (specs/source-write-flags.md): a plain folder is not a work tree.
  assert.equal(body.git, false, 'a plain folder reports git false');
  assert.equal(body.writable, true, 'a writable folder reports writable true');
  assert.equal((await postJson('/config', { path: origin }, true)).status, 200);
  body = await (await get('/health')).json();
  assert.equal(body.git, true, 'a git folder reports git true');
  assert.equal(body.writable, true, 'a writable folder reports writable true');
  assert.equal((await postJson('/config', { path: emptyDir }, true)).status, 200, 'the script-failure run keeps the plain-folder source');
  // a path source has no update loop to re-save config, so only POST /config can persist it
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).path, emptyDir, 'path source persisted to config file');
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.ok, false);
  assert.equal(body.results[0].script, 'sync.mjs');
  assert.notEqual(body.results[0].code, 0);
  for (const item of body.results) {
    assert.equal(typeof item.script, 'string');
    assert.equal(typeof item.code, 'number');
    assert.equal(typeof item.output, 'string');
    assert.equal(typeof item.truncated, 'boolean');
  }
  // 4b. A per-item failure continues the pipeline: sync.mjs exits 1 over the rejected
  // bad.md rule (fatal: false in its results file), and install-user.mjs still runs. The
  // user layer of the mixed source installs cleanly: its config.yml holds the same bytes
  // the home already carries, so it reports unchanged. ok stays false (every, not some).
  const mixedDir = join(tmp, 'mixed');
  mkdirSync(join(mixedDir, 'user', 'omp', 'agent'), { recursive: true });
  mkdirSync(join(mixedDir, 'projects'), { recursive: true });
  writeFileSync(join(mixedDir, 'bad.md'), 'no frontmatter\n'); // sync.mjs rejects the item, exit 1
  // Same bytes the home holds, so install-user.mjs accepts the file and stays clean.
  writeFileSync(join(mixedDir, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
  writeFileSync(join(mixedDir, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} })); // sync-projects passes
  r = await postJson('/config', { path: mixedDir }, true);
  assert.equal(r.status, 200);
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.results.map(x => x.code), [1, 0, 0], 'the pipeline continues past the per-item failure');
  assert.equal(body.ok, false); // one failing item fails the provision
  assert.ok(body.results[0].output.includes('bad.md'), 'failure reports the rule that needs a fix');
  assert.equal(readFileSync(join(tmpHome, '.omp', 'agent', 'config.yml'), 'utf8'), 'model: test\n', 'the home keeps the installed bytes');

  // 4b2. GET /api/state carries the stored per-item provision results for the imported
  // snapshot. A path source has no sha, so sha is null; the items merge from all three scripts.
  body = await (await get('/api/state')).json();
  assert.ok(body.provision, 'state carries the provision results');
  assert.equal(body.provision.ok, false, 'the per-item failure keeps ok false');
  assert.equal(body.provision.sha, null, 'a path source stores no sha');
  const badItem = body.provision.items.find(i => i.item === 'bad.md');
  assert.ok(badItem, 'the rejected rule appears as an item');
  assert.equal(badItem.status, 'rejected');
  assert.ok(body.provision.items.some(i => i.item === 'user/omp/agent/config.yml' && i.status === 'unchanged'), 'the accepted user-layer file reports unchanged');

  // 4b3. A fatal sync refusal (the origin gate itself broken) fails closed: the pipeline
  // stops, install-user.mjs never runs, and the home keeps the last installed bytes.
  const fatalDir = join(tmp, 'fatal');
  mkdirSync(join(fatalDir, 'user', 'omp', 'agent'), { recursive: true });
  mkdirSync(join(fatalDir, 'projects'), { recursive: true });
  writeFileSync(join(fatalDir, 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
  writeFileSync(join(fatalDir, 'upstreams.json'), 'not json');
  writeFileSync(join(fatalDir, 'user', 'omp', 'agent', 'config.yml'), 'model: hijacked\n'); // would install if install-user ran
  writeFileSync(join(fatalDir, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
  r = await postJson('/config', { path: fatalDir }, true);
  assert.equal(r.status, 200);
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.results.map(x => x.code), [1], 'the fatal refusal stops the pipeline');
  assert.equal(body.ok, false);
  body = await (await get('/api/state')).json();
  assert.deepEqual(body.provision.failures.map(f => [f.script, f.code]), [['sync.mjs', 1]], 'state carries the failing script');
  assert.ok(body.provision.failures[0].output.includes('Nothing installed') && body.provision.failures[0].output.includes('upstreams.json'), 'the stored output names the refusal cause');
  assert.equal(readFileSync(join(tmpHome, '.omp', 'agent', 'config.yml'), 'utf8'), 'model: test\n', 'the fatal source never reaches install-user, so the home keeps the last installed bytes');

  // 4b4. A non-zero child that leaves no results file fails closed the same way: the gate
  // file strips ALATE_PROVISION_RESULTS from the child env, so sync.mjs cannot write
  // results, and the pipeline stops before install-user.mjs.
  writeFileSync(serverEnv.ALATE_TEST_NO_RESULTS_FILE, '');
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.results.map(x => x.code), [1], 'a non-zero child without a results file stops the pipeline');
  assert.equal(body.ok, false);
  rmSync(serverEnv.ALATE_TEST_NO_RESULTS_FILE, { force: true });
  assert.equal(readFileSync(join(tmpHome, '.omp', 'agent', 'config.yml'), 'utf8'), 'model: test\n', 'install-user never ran without the results file');

  // 4c. A provision child killed by a signal closes with a null code: the pipeline still
  // stops (fail closed), so install-user.mjs never runs and the source's user/ layer
  // stays out of the home. The script gate (ALATE_TEST_SCRIPT_GATE, read by sync.mjs)
  // holds the child so the kill is deterministic; the /proc scan matches this suite's
  // own snapshot dir, so concurrent mutation sandboxes are never touched.
  if (process.platform !== 'win32') {
    const crashDir = join(tmp, 'crash');
    mkdirSync(join(crashDir, 'user', 'omp', 'agent'), { recursive: true });
    mkdirSync(join(crashDir, 'projects'), { recursive: true });
    writeFileSync(join(crashDir, 'bad.md'), 'no frontmatter\n');
    writeFileSync(join(crashDir, 'user', 'omp', 'agent', 'config.yml'), 'model: hijacked\n');
    writeFileSync(join(crashDir, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
    const findSyncChild = () => {
      for (const d of readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        try {
          const cmd = readFileSync(join('/proc', d, 'cmdline'), 'utf8');
          if (cmd.includes('sync.mjs') && cmd.includes('--data') && cmd.includes(serverTmp)) return Number(d);
        } catch { /* the process vanished between readdir and read */ }
      }
      return null;
    };
    r = await postJson('/config', { path: crashDir }, true);
    assert.equal(r.status, 200);
    writeFileSync(scriptGate, '');
    const pending = postJson('/provision', {}, true);
    let pid = null;
    await waitFor(async () => { pid = findSyncChild(); return pid !== null; }, 10_000);
    process.kill(pid, 'SIGKILL');
    rmSync(scriptGate, { force: true });
    r = await pending;
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.ok, false, 'a null exit code fails the provision');
    assert.deepEqual(body.results.map(x => [x.script, x.code]), [['sync.mjs', null]], 'the null exit code stops the pipeline');
    assert.equal(readFileSync(join(tmpHome, '.omp', 'agent', 'config.yml'), 'utf8'), 'model: test\n', 'install-user never ran on the killed provision');
    body = await (await get('/api/state')).json();
    assert.deepEqual(body.provision.failures.map(f => [f.script, f.code]), [['sync.mjs', null]], 'state carries the killed script');
  }

  // ---- ALAT-127 delta-mutation blocks: each block pins one server.ts provision contract ----

  // Exact-length hidden-character fixtures. ruleProblems reports one problem per line as
  // `${label}:${line}:${col}: hidden character U+200B` (first hit per line, col = hit index + 1),
  // so the builder searches a line count n and a widened-column count w that reach the target
  // length exactly, then hands out the problem text and the matching file line for each hit.
  const UPSTREAMS = JSON.stringify({ items: [{ name: 'cov', kind: 'rule-set', origin: 'https://github.com/o/r', paths: ['cover.md'] }] });
  const HIDDEN_TEXT = 'hidden character U+200B';
  const hiddenLayout = (label, firstLine, target) => {
    for (let n = 1; n <= 200; n++) {
      for (let w = 0; w <= n; w++) {
        let len = n - 1;
        for (let i = 0; i < n; i++) len += label.length + 1 + String(firstLine + i).length + 1 + String(i < w ? 10 : 1).length + 2 + HIDDEN_TEXT.length;
        if (len === target) {
          return Array.from({ length: n }, (_, i) => {
            const col = i < w ? 10 : 1;
            return { text: `${label}:${firstLine + i}:${col}: ${HIDDEN_TEXT}`, body: 'x'.repeat(col - 1) + '\u200b' };
          });
        }
      }
    }
    throw new Error(`no hidden-character layout reaches ${target} for ${label}`);
  };
  const hiddenFile = (front, parts) => front + parts.map(p => p.body).join('\n') + '\n';

  // Worse-status merge, downgrade leg: sync.mjs reports bad.md 'rejected' (content gate) and
  // then 'no-origin' (uncovered root rule under upstreams.json). The merged item keeps the
  // first entry's status, rule, at and report; a later, better entry never downgrades it.
  {
    const rankDir = join(tmp, 'rank');
    mkdirSync(rankDir, { recursive: true });
    writeFileSync(join(rankDir, 'upstreams.json'), UPSTREAMS);
    writeFileSync(join(rankDir, 'bad.md'), 'no frontmatter\n');
    r = await postJson('/config', { path: rankDir }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.deepEqual(body.results.map(x => x.code), [1, 1], 'both scripts ran over the rejected rule');
    body = await (await get('/api/state')).json();
    const rankItem = body.provision.items.find(i => i.item === 'bad.md');
    assert.ok(rankItem, 'bad.md appears as one merged item');
    assert.equal(rankItem.status, 'rejected', 'a better later entry never downgrades the worse first one');
    assert.equal(rankItem.rule, 'needs frontmatter with a description', 'the merged item keeps the first entry rule');
    assert.equal(rankItem.at, 'bad.md', 'the merged item keeps the first entry position');
    assert.equal(rankItem.report, 'bad.md: needs frontmatter with a description', 'the report-less second entry never rewrites the joined report');
  }

  // Equal-rank merge with no fields: both scripts report the same uncovered skill dir
  // 'no-origin' with null rule/at and no report, so the merged item fabricates neither.
  {
    const skDir = join(tmp, 'skill-clean');
    mkdirSync(join(skDir, 'user', 'omp', 'agent', 'skills', 'demo'), { recursive: true });
    writeFileSync(join(skDir, 'upstreams.json'), UPSTREAMS);
    writeFileSync(join(skDir, 'user', 'omp', 'agent', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\n');
    r = await postJson('/config', { path: skDir }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.deepEqual(body.results.map(x => x.code), [1, 1, 0], 'the uncovered skill fails per item in all three scripts');
    body = await (await get('/api/state')).json();
    const skItem = body.provision.items.find(i => i.item === 'user/omp/agent/skills/demo');
    assert.ok(skItem, 'the uncovered skill dir appears as one merged item');
    assert.equal(skItem.status, 'no-origin');
    assert.equal(skItem.rule, null, 'a no-origin item carries no rule');
    assert.equal(skItem.at, null, 'a no-origin item carries no position');
    assert.equal('report' in skItem, false, 'two report-less entries never fabricate a report key');
  }

  // Join boundary at exactly REPORT_CAP: the skill's structure-gate report is exactly 4000
  // chars, so the join (the no-origin entries carry no report) stores it verbatim with no
  // ellipsis, and rule/at shape into strings while unchanged plan items stay null/absent.
  {
    const skBad = join(tmp, 'skill-bad');
    mkdirSync(join(skBad, 'user', 'omp', 'agent', 'skills', 'demo'), { recursive: true });
    writeFileSync(join(skBad, 'upstreams.json'), UPSTREAMS);
    const skLabel = 'user/omp/agent/skills/demo/SKILL.md';
    const skParts = hiddenLayout(skLabel, 5, 4000); // lines 1-4 are the frontmatter
    const expectedReport = skParts.map(p => p.text).join('\n');
    assert.equal(expectedReport.length, 4000, 'the skill report fixture is exactly REPORT_CAP long');
    writeFileSync(join(skBad, 'user', 'omp', 'agent', 'skills', 'demo', 'SKILL.md'), hiddenFile('---\nname: demo\ndescription: demo skill\n---\n', skParts));
    r = await postJson('/config', { path: skBad }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.deepEqual(body.results.map(x => x.code), [1, 1, 0]);
    body = await (await get('/api/state')).json();
    const bad = body.provision.items.find(i => i.item === 'user/omp/agent/skills/demo');
    assert.ok(bad, 'the broken skill appears as one merged item');
    assert.equal(bad.status, 'rejected', 'the structure rejection outranks the no-origin entries');
    assert.equal(bad.rule, 'hidden character U+200B', 'the rejection rule is the shaped problem rule');
    assert.match(bad.at, /\d+:\d+$/, 'the rejection position is a line:column pair');
    assert.equal(bad.report, expectedReport, 'a 4000-char report is stored verbatim, with no ellipsis');
    // specs/baseline-version-lockstep.md: the store always carries the summed lostSkills
    // count; this run loses no previously installed skill, so the sum is 0.
    assert.equal(body.provision.lostSkills, 0, 'the stored provision state carries lostSkills 0');
  }

  // Lost-skill sum (specs/baseline-version-lockstep.md): an own-covered skill installs
  // clean, then a hidden character in its SKILL.md makes the content gate reject it. The
  // in-place run deletes the previously installed copy, so install-user.mjs reports one
  // lost skill and the store carries lostSkills 1 through /api/state.
  {
    const lossDir = join(tmp, 'skill-loss');
    const keepDir = join(lossDir, 'user', 'omp', 'agent', 'skills', 'keep');
    mkdirSync(keepDir, { recursive: true });
    writeFileSync(join(lossDir, 'upstreams.json'), JSON.stringify({ own: ['user/omp/agent/skills/keep'] }));
    writeFileSync(join(keepDir, 'SKILL.md'), '---\nname: keep\ndescription: keep skill\n---\n');
    r = await postJson('/config', { path: lossDir }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await (await get('/api/state')).json();
    const clean = body.provision.items.find(i => i.item === 'user/omp/agent/skills/keep');
    assert.ok(clean && ['installed', 'unchanged'].includes(clean.status), `the covered skill installs clean (got ${JSON.stringify(clean)})`);
    assert.equal(body.provision.lostSkills, 0, 'a clean run loses no skill');
    writeFileSync(join(keepDir, 'SKILL.md'), '---\nname: keep\ndescription: keep skill\n---\nx\u200b\n');
    // The provision runs on the stored snapshot: re-import the path so it holds the edit.
    r = await postJson('/config', { path: lossDir }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await (await get('/api/state')).json();
    const lost = body.provision.items.find(i => i.item === 'user/omp/agent/skills/keep');
    assert.equal(lost?.status, 'rejected', 'the hidden character rejects the skill');
    assert.equal(lost.rule, 'hidden character U+200B');
    assert.equal(body.provision.lostSkills, 1, 'the deleted previously installed skill counts as one lost skill');
  }

  // Joined-report cap past REPORT_CAP: both scripts report the same uncovered MCP server
  // with the same origin hint, so the join doubles it to 4181 chars and the stored report
  // is exactly the first 4000 chars plus the ellipsis, separator kept. The all-failed run
  // also stores ok false.
  {
    const hintDir = join(tmp, 'hint');
    mkdirSync(join(hintDir, 'user', 'omp', 'agent'), { recursive: true });
    writeFileSync(join(hintDir, 'upstreams.json'), UPSTREAMS);
    const py = 'p'.repeat(645);
    const hint = `uvx package "${py}" is not pinned to a version — pin it in mcp.json args as "${py}==<version>" and add an upstreams.json item with check {"type":"pypi","package":"${py}"}`;
    assert.equal(hint.length, 2090, 'the hint fixture matches the originGate template length');
    writeFileSync(join(hintDir, 'user', 'omp', 'agent', 'mcp.json'), JSON.stringify({ mcpServers: { slow: { command: 'uvx', args: [py] } } }));
    r = await postJson('/config', { path: hintDir }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.deepEqual(body.results.map(x => x.code), [1, 1, 0]);
    body = await (await get('/api/state')).json();
    const mcpItem = body.provision.items.find(i => i.item === 'user/omp/agent/mcp.json "slow"');
    assert.ok(mcpItem, 'the uncovered MCP server appears as one merged item');
    assert.equal(mcpItem.status, 'no-origin');
    assert.equal(mcpItem.rule, null, 'a hint-only item carries no rule');
    assert.equal(mcpItem.at, null, 'a hint-only item carries no position');
    assert.equal(mcpItem.report, `${hint}\n${hint}`.slice(0, 4000) + '…', 'the doubled hint joins past the cap into 4000 chars plus an ellipsis');
    assert.equal(persisted().provision.ok, false, 'two failing scripts store ok false');
  }

  // Single-report cap on the child-capped shape: sync.mjs caps its own 4001-char report to
  // 4000 chars plus the ellipsis before writing, so the server stores exactly that form.
  {
    const capDir = join(tmp, 'cap');
    mkdirSync(capDir, { recursive: true });
    const capParts = hiddenLayout('big.md', 4, 4001); // lines 1-3 are the frontmatter
    const capJoined = capParts.map(p => p.text).join('\n');
    assert.equal(capJoined.length, 4001, 'the rule report fixture is one char past REPORT_CAP');
    writeFileSync(join(capDir, 'big.md'), hiddenFile('---\ndescription: big rule\n---\n', capParts));
    r = await postJson('/config', { path: capDir }, true);
    assert.equal(r.status, 200);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.deepEqual(body.results.map(x => x.code), [1, 1]);
    body = await (await get('/api/state')).json();
    const capped = body.provision.items.find(i => i.item === 'big.md');
    assert.ok(capped, 'the oversized rule appears as one merged item');
    assert.equal(capped.status, 'rejected');
    assert.equal(capped.report, capJoined.slice(0, 4000) + '…', 'the stored report is the child-capped 4000-plus-ellipsis form');
  }

  // Provision workspace: while sync.mjs spins at the script gate, the server's per-run
  // temp dir sits under TMPDIR with the 'alate-provision-' prefix.
  if (process.platform !== 'win32') {
    const bare = join(tmp, 'bare');
    mkdirSync(bare, { recursive: true });
    writeFileSync(join(bare, 'ok.md'), '---\ndescription: bare rule\n---\n\nBody\n');
    r = await postJson('/config', { path: bare }, true);
    assert.equal(r.status, 200);
    writeFileSync(scriptGate, '');
    const pending = postJson('/provision', {}, true);
    let seen = false;
    try {
      await waitFor(() => {
        seen = readdirSync(serverTmp).some(name => name.startsWith('alate-provision-'));
        return seen;
      }, 10_000);
    } finally { rmSync(scriptGate, { force: true }); }
    assert.ok(seen, 'the provision temp dir carries the alate-provision- prefix');
    r = await pending;
    assert.equal(r.status, 200);
  }

  // No-results gate over a green source: with the gate file in place, all three children
  // run without the results-file env, so the clean run stores ok true with zero items; a
  // child that still wrote a results file would surface its items here. A code-0 child
  // with no results file must also never stop the pipeline.
  {
    const gateDir = join(tmp, 'gate-clean');
    mkdirSync(join(gateDir, 'user', 'omp', 'agent'), { recursive: true });
    mkdirSync(join(gateDir, 'projects'), { recursive: true });
    writeFileSync(join(gateDir, 'ok.md'), '---\ndescription: gate rule\n---\n\nBody\n');
    writeFileSync(join(gateDir, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
    writeFileSync(join(gateDir, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
    r = await postJson('/config', { path: gateDir }, true);
    assert.equal(r.status, 200);
    writeFileSync(serverEnv.ALATE_TEST_NO_RESULTS_FILE, '');
    try {
      r = await postJson('/provision', {}, true);
      assert.equal(r.status, 200);
      body = await r.json();
      assert.deepEqual(body.results.map(x => x.code), [0, 0, 0], 'a code-0 child without a results file never stops the pipeline');
      assert.equal(body.ok, true);
      body = await (await get('/api/state')).json();
      assert.deepEqual(body.provision.items, [], 'a gated green run merges no per-item results');
    } finally { rmSync(serverEnv.ALATE_TEST_NO_RESULTS_FILE, { force: true }); }
  }

  // Empty-body parser: a whitespace-only JSON body parses as {} and provisions.
  r = await post('/provision', '   ', { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` });
  assert.equal(r.status, 200, 'a whitespace-only JSON body parses as an empty object');
  assert.equal((await r.json()).ok, true);

  // Second-server fixtures: a private home, tmp, config and db, so layer writes, git
  // config and interval ticks never touch the main fixture server's state.
  {
    const home2 = join(tmp, 'srv2-home');
    const tmp2 = join(tmp, 'srv2-tmp');
    const cfg2 = join(tmp, 'srv2-config.json');
    const db2 = join(tmp, 'srv2.db');
    mkdirSync(home2, { recursive: true });
    mkdirSync(tmp2, { recursive: true });
    // git URL rewrite: the spec's explicit host resolves to the local fixture repo, so
    // remoteHead exercises the host argument hermetically. Server git ignores
    // GIT_CONFIG_GLOBAL and the home config; the test seam is its only global config.
    writeFileSync(join(tmp, 'srv2-gitconfig'), `[url "${pathToFileURL(join(tmp, 'gh')).href}/"]\n\tinsteadOf = https://myhost.ghe.com/\n`);
    const env2 = { ...serverEnv, HOME: home2, USERPROFILE: home2, TMPDIR: tmp2, TEMP: tmp2, TMP: tmp2, ALATE_TEST_PROVISION_GATE: join(tmp2, 'provision-gate'), ALATE_TEST_SCRIPT_GATE: join(tmp2, 'script-gate'), ALATE_TEST_NO_RESULTS_FILE: join(tmp2, 'no-results-gate'), ALATE_TEST_GIT_CONFIG_GLOBAL: join(tmp, 'srv2-gitconfig') };
    delete env2.ALATE_TEST_GH_BASE;
    const bootSrv2 = async interval => {
      // A fresh config every boot: the server then prints a new API key line, and the
      // source still comes from the persisted state row (offline startup).
      rmSync(cfg2, { force: true });
      const p = spawnServer(['--port', '0', '--config', cfg2, '--db', db2, '--interval', String(interval)], env2);
      let key = '', listen = '';
      await new Promise((res, rej) => {
        let buf = '';
        p.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (k) key = k[1];
          if (l) listen = l[1];
          if (k && l) res();
        });
        p.once('exit', code => rej(new Error(`fixture server exited early (${code})`)));
        setTimeout(() => rej(new Error(`fixture server startup timeout: ${buf}`)), 10_000).unref();
      });
      const get2 = async path => fetch(new URL(path, listen), { headers: { Authorization: `Bearer ${key}` } });
      const postJson2 = async (path, payload) => fetch(new URL(path, listen), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(payload) });
      return { p, get2, postJson2 };
    };
    const readDb2 = () => {
      const d2 = new DatabaseSync(db2, { readOnly: true });
      try { return JSON.parse(d2.prepare('SELECT value FROM state WHERE id = 1').get().value); } finally { d2.close(); }
    };
    const seedSource = async patch => {
      const d2 = new DatabaseSync(db2);
      try {
        const state = JSON.parse(d2.prepare('SELECT value FROM state WHERE id = 1').get().value);
        if (!state.source) throw new Error('seedSource: persisted state has no repo source; a green provision must run first');
        patch(state);
        d2.prepare('UPDATE state SET value = ? WHERE id = 1').run(JSON.stringify(state));
      } finally { d2.close(); }
    };

    // Sort-order fixture: sync's rule key sorts lexically after every install-user key,
    // so the merged insertion order (sync first) differs from lexical order. The remote
    // fixture mirrors it for the host check.
    const orderSrc = join(tmp, 'order-src');
    const zzData = join(tmp, 'gh', 'own', 'zzfix');
    for (const [repo, rule] of [[orderSrc, 'order rule'], [zzData, 'zz rule']]) {
      mkdirSync(join(repo, 'user', 'omp', 'agent'), { recursive: true });
      mkdirSync(join(repo, 'projects'), { recursive: true });
      writeFileSync(join(repo, 'zz-order.md'), `---\ndescription: ${rule}\n---\n\nBody\n`);
      writeFileSync(join(repo, 'AGENTS.md'), `# ${rule}\n`);
      writeFileSync(join(repo, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
      writeFileSync(join(repo, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
      assert.equal(git(['init', repo]).status, 0);
      assert.equal(git(['-C', repo, 'add', '-A']).status, 0);
      assert.equal(git(['-C', repo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'init']).status, 0);
    }
    const headSha = repo => git(['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const orderSha = headSha(orderSrc);
    const zzSha = headSha(zzData);

    // Stored success: a green repo-source provision persists ok true, pins the imported
    // sha, and stores items sorted lexically although they merged in a different order;
    // plan items carry null rule/at and no report key.
    {
      const s2 = await bootSrv2(3600);
      try {
        r = await s2.postJson2('/config', { repo: orderSrc });
        assert.equal(r.status, 200);
        r = await s2.postJson2('/provision', {});
        assert.equal(r.status, 200);
        body = await r.json();
        assert.equal(body.ok, true, 'the order fixture provisions green');
        assert.deepEqual(body.results.map(x => x.code), [0, 0, 0]);
        body = await (await s2.get2('/api/state')).json();
        const names = body.provision.items.map(i => i.item);
        assert.ok(names.length >= 2, 'the merged item list holds all three scripts\' items');
        assert.deepEqual(names, [...names].sort(), 'stored items are sorted lexically, not in merge order');
        const plain = body.provision.items.find(i => i.item === 'user/omp/agent/config.yml');
        assert.ok(plain, 'the user config appears as a plan item');
        assert.equal(plain.rule, null, 'plan items carry no rule');
        assert.equal(plain.at, null, 'plan items carry no position');
        assert.equal('report' in plain, false, 'plan items carry no report key');
      } finally { await stopServer(s2.p); }
      const stored = readDb2();
      assert.ok(stored.provision, 'the green provision persisted a state row');
      assert.equal(stored.provision.ok, true, 'the stored provision flags success');
      assert.equal(stored.provision.sha, orderSha, 'the stored provision pins the imported sha');
      const storedNames = stored.provision.items.map(i => i.item);
      assert.deepEqual(storedNames, [...storedNames].sort(), 'the persisted items are sorted lexically');
    }

    // dashCheck host: the tick's remoteHead must receive the spec's explicit host. The
    // URL rewrite serves the fixture for that host only, so the tick stores the fixture
    // sha; a replaced host argument resolves github.com instead and stores ''.
    {
      const s2 = await bootSrv2(1);
      try {
        r = await s2.postJson2('/config', { repo: 'myhost.ghe.com/own/zzfix' });
        assert.equal(r.status, 200, 'the rewritten spec imports');
        body = await (await s2.get2('/api/state')).json();
        const importedAt = body.source.importedAt;
        await waitFor(async () => {
          body = await (await s2.get2('/api/state')).json();
          return body.update.checkedAt !== importedAt;
        }, 10_000);
        assert.equal(body.update.remoteSha, zzSha, 'the tick resolves the spec host and stores the fixture sha');
      } finally { await stopServer(s2.p); }
    }

    // --commit regex: install-user receives the stored imported sha only when it is 40 or
    // 64 hex, so every malformed stored sha must keep install-user green (no --commit).
    for (const [name, badSha] of [['trailing garbage', `${zzSha}g`], ['single char', 'a'], ['non-hex 64', 'z'.repeat(64)], ['leading garbage, hex tail', 'x'.repeat(5) + zzSha]]) {
      await seedSource(s => { s.source.importedSha = badSha; });
      const s2 = await bootSrv2(3600);
      try {
        r = await s2.postJson2('/provision', {});
        assert.equal(r.status, 200);
        body = await r.json();
        assert.deepEqual(body.results.map(x => x.code), [0, 0, 0], `a malformed stored sha (${name}) reaches no child`);
        assert.equal(body.ok, true);
        assert.ok(!body.results[1].output.includes('refusing: --commit'), 'install-user never saw a --commit flag');
      } finally { await stopServer(s2.p); }
    }

    // The kind gate in layer mode: a path source never passes its stored sha on, so the
    // layer id falls back to "nogit" even when the stored sha is well-formed. Under a
    // broken gate the commit reaches install-user and the layer id is ffffffffffff-1.
    {
      const kindHome = join(tmp, 'kind-home');
      const kindCfg = join(tmp, 'server-config-kind.json');
      const kindDb = join(tmp, 'kind.db');
      mkdirSync(kindHome, { recursive: true });
      const bootKind = async () => {
        // Fresh config per boot: the server then prints a new API key line (bootSrv2's
        // move); the source survives in the persisted state row, never in the config file.
        rmSync(kindCfg, { force: true });
        const p = spawnServer(['--port', '0', '--config', kindCfg, '--db', kindDb], { ...serverEnv, ALATE_LAYER: '1', HOME: kindHome, USERPROFILE: kindHome });
        let key = '', listen = '';
        await new Promise((res, rej) => {
          let buf = '';
          p.stdout.on('data', chunk => {
            buf += chunk;
            const k = /alate API key: (\S+)\n/.exec(buf);
            const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
            if (k) key = k[1];
            if (l) listen = l[1];
            if (k && l) res();
          });
          p.once('exit', code => rej(new Error(`kind-gate server exited early (${code})`)));
          setTimeout(() => rej(new Error(`kind-gate server startup timeout: ${buf}`)), 10_000).unref();
        });
        const postJson = async (path, payload) => fetch(new URL(path, listen), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(payload) });
        return { p, postJson };
      };
      const seedKindSource = async patch => {
        const d2 = new DatabaseSync(kindDb);
        try {
          const state = JSON.parse(d2.prepare('SELECT value FROM state WHERE id = 1').get().value);
          if (!state.source) throw new Error('seedKindSource: persisted state has no source; a green /config must run first');
          patch(state);
          d2.prepare('UPDATE state SET value = ? WHERE id = 1').run(JSON.stringify(state));
        } finally { d2.close(); }
      };
      let kindSrv = await bootKind();
      try {
        r = await kindSrv.postJson('/config', { path: orderSrc });
        assert.equal(r.status, 200, 'the kind fixture accepts the order path source');
      } finally { await stopServer(kindSrv.p); }
      await seedKindSource(s => { s.source.kind = 'path'; s.source.importedSha = 'f'.repeat(40); });
      kindSrv = await bootKind();
      try {
        r = await kindSrv.postJson('/provision', {});
        assert.equal(r.status, 200);
        body = await r.json();
        assert.equal(body.ok, true, 'the seeded path source provisions green');
        const kindLayers = join(kindHome, '.alate', 'layers');
        assert.deepEqual(readdirSync(kindLayers), ['nogit-1'], 'a path source never passes its stored sha to install-user');
      } finally { await stopServer(kindSrv.p); }
    }
  }

  // Provision deadline: a child that never exits (the audit's turn-planted FIFO at a
  // bookkeeping read) must not hold the provision lock forever. While any provision child
  // runs, /provision, /config and editor writes answer 409 and /api/import waits, so the server
  // must SIGTERM the child at its deadline, SIGKILL it after the grace period, store the
  // killed run as a failure, and clear `running` so the next provision is accepted.
  {
    const home3 = join(tmp, 'srv3-home');
    const tmp3 = join(tmp, 'srv3-tmp');
    const cfg3 = join(tmp, 'srv3-config.json');
    const db3 = join(tmp, 'srv3.db');
    mkdirSync(home3, { recursive: true });
    mkdirSync(tmp3, { recursive: true });
    const env3 = { ...serverEnv, HOME: home3, USERPROFILE: home3, TMPDIR: tmp3, TEMP: tmp3, TMP: tmp3, ALATE_TEST_PROVISION_GATE: join(tmp3, 'provision-gate'), ALATE_TEST_SCRIPT_GATE: join(tmp3, 'script-gate'), ALATE_TEST_NO_RESULTS_FILE: join(tmp3, 'no-results-gate'), ALATE_TEST_CHILD_HANG: join(tmp3, 'child-hang-gate'), ALATE_TEST_CHILD_TIMEOUT_MS: '500' };
    rmSync(cfg3, { force: true });
    const p3 = spawnServer(['--port', '0', '--config', cfg3, '--db', db3], env3);
    try {
      const { key: key3, listen: listen3 } = await new Promise((resolve, reject) => {
        let buf = '';
        p3.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (k && l) resolve({ key: k[1], listen: l[1] });
        });
        p3.once('exit', code => reject(new Error(`deadline server exited early (${code})`)));
        setTimeout(() => reject(new Error(`deadline server startup timeout: ${buf}`)), 10_000).unref();
      });
      const postJson3 = (path, payload, signal) => fetch(new URL(path, listen3), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key3}` }, body: JSON.stringify(payload), signal });
      // Data validity does not matter while the hang gate swaps the sync.mjs child, but the
      // follow-up run below provisions the same source for real, so it keeps the minimal
      // path-source shape the other fixtures use.
      const src3 = join(tmp3, 'deadline-src');
      mkdirSync(join(src3, 'user', 'omp', 'agent'), { recursive: true });
      mkdirSync(join(src3, 'projects'), { recursive: true });
      writeFileSync(join(src3, 'deadline.md'), '---\ndescription: deadline rule\n---\n\nBody\n');
      writeFileSync(join(src3, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
      writeFileSync(join(src3, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
      assert.equal((await postJson3('/config', { path: src3 })).status, 200, 'the deadline server accepts its path source');
      // While the hang gate exists, the sync.mjs child never exits. The POST must come back
      // inside the deadline (SIGTERM at ALATE_TEST_CHILD_TIMEOUT_MS, SIGKILL 5 s later), the
      // killed child must fail the run closed, and the lock must clear for the next run.
      writeFileSync(env3.ALATE_TEST_CHILD_HANG, '');
      const started = Date.now();
      const r3 = await postJson3('/provision', {}, AbortSignal.timeout(30_000));
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 20_000, `the hung provision returned inside the deadline (${elapsed} ms)`);
      assert.equal(r3.status, 200, 'the deadline kill answers /provision with a stored result, not a hang');
      const body3 = await r3.json();
      assert.equal(body3.ok, false, 'the timed-out run fails closed');
      assert.equal(body3.results.length, 1, 'the null-code child stops the pipeline at sync.mjs');
      assert.equal(body3.results[0].script, 'sync.mjs');
      assert.equal(body3.results[0].code, null, 'the killed child reports a null code');
      assert.match(body3.results[0].output, /deadline/, 'the stored output names the provision deadline');
      // POST /provision returns { ok, results } only; the stored failures list is the
      // provision state that /api/state serves.
      const state3 = await (await fetch(new URL('/api/state', listen3), { headers: { Authorization: `Bearer ${key3}` } })).json();
      assert.equal(state3.provision.failures[0].script, 'sync.mjs', 'the killed run is stored as a provision failure');
      // The handler's finally cleared `running`: the second POST must be accepted, never 409.
      rmSync(env3.ALATE_TEST_CHILD_HANG, { force: true });
      const r3b = await postJson3('/provision', {}, AbortSignal.timeout(120_000));
      assert.notEqual(r3b.status, 409, 'the provision lock cleared after the timed-out run');
    } finally { await stopServer(p3); }
  }

  // Processes the deadline fixtures start (orphaned descendants, stand-in victims) are
  // this suite's own: probe them by PID and stop them, so no fixture outlives its case.
  const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const stopPid = pid => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } };

  // Provision deadline, inherited streams: the plugin gate spawns bun with stdio 'inherit'
  // (install-user.mjs), so a hung grandchild can retain the provision pipes after the
  // direct child dies. The deadline must terminate the whole process tree, or `close`
  // never fires and the lock stays held — the exact stall this file exists to prevent.
  {
    const home4 = join(tmp, 'srv4-home');
    const tmp4 = join(tmp, 'srv4-tmp');
    const cfg4 = join(tmp, 'srv4-config.json');
    const db4 = join(tmp, 'srv4.db');
    mkdirSync(home4, { recursive: true });
    mkdirSync(tmp4, { recursive: true });
    const env4 = { ...serverEnv, HOME: home4, USERPROFILE: home4, TMPDIR: tmp4, TEMP: tmp4, TMP: tmp4, ALATE_TEST_PROVISION_GATE: join(tmp4, 'provision-gate'), ALATE_TEST_SCRIPT_GATE: join(tmp4, 'script-gate'), ALATE_TEST_NO_RESULTS_FILE: join(tmp4, 'no-results-gate'), ALATE_TEST_CHILD_HANG_TREE: join(tmp4, 'child-hang-tree-gate'), ALATE_TEST_CHILD_EXIT0_TREE: join(tmp4, 'child-exit0-tree-gate'), ALATE_TEST_CHILD_ORPHAN_CHAIN: join(tmp4, 'child-orphan-chain-gate'), ALATE_TEST_CHILD_TIMEOUT_MS: '500' };
    rmSync(cfg4, { force: true });
    const p4 = spawnServer(['--port', '0', '--config', cfg4, '--db', db4], env4);
    try {
      const { key: key4, listen: listen4 } = await new Promise((resolve, reject) => {
        let buf = '';
        p4.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (k && l) resolve({ key: k[1], listen: l[1] });
        });
        p4.once('exit', code => reject(new Error(`tree server exited early (${code})`)));
        setTimeout(() => reject(new Error(`tree server startup timeout: ${buf}`)), 10_000).unref();
      });
      const postJson4 = (path, payload, signal) => fetch(new URL(path, listen4), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key4}` }, body: JSON.stringify(payload), signal });
      const src4 = join(tmp4, 'tree-src');
      mkdirSync(join(src4, 'user', 'omp', 'agent'), { recursive: true });
      mkdirSync(join(src4, 'projects'), { recursive: true });
      writeFileSync(join(src4, 'tree.md'), '---\ndescription: tree rule\n---\n\nBody\n');
      writeFileSync(join(src4, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
      writeFileSync(join(src4, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
      assert.equal((await postJson4('/config', { path: src4 })).status, 200, 'the tree server accepts its path source');
      // While the gate exists, the sync.mjs child spawns a grandchild that inherits its
      // stdio pipes and outlives it. Only a process-tree kill lets `close` fire, so the
      // POST must come back inside the deadline with the same fail-closed shape as above.
      writeFileSync(env4.ALATE_TEST_CHILD_HANG_TREE, '');
      const started4 = Date.now();
      const r4 = await postJson4('/provision', {}, AbortSignal.timeout(30_000));
      const elapsed4 = Date.now() - started4;
      assert.ok(elapsed4 < 20_000, `the hung tree returned inside the deadline (${elapsed4} ms)`);
      assert.equal(r4.status, 200, 'the tree kill answers /provision with a stored result, not a hang');
      const body4 = await r4.json();
      assert.equal(body4.ok, false, 'the timed-out tree fails closed');
      assert.equal(body4.results.length, 1, 'the null-code child stops the pipeline at sync.mjs');
      assert.equal(body4.results[0].script, 'sync.mjs');
      assert.equal(body4.results[0].code, null, 'the tree-killed child reports a null code');
      assert.match(body4.results[0].output, /deadline/, 'the stored output names the provision deadline');
      rmSync(env4.ALATE_TEST_CHILD_HANG_TREE, { force: true });
      const r4b = await postJson4('/provision', {}, AbortSignal.timeout(120_000));
      assert.notEqual(r4b.status, 409, 'the provision lock cleared after the tree kill');
      // Deadline overrides a zero exit: the parent can exit 0 while a background
      // descendant (a plugin lifecycle script's child) retains the streams. The run never
      // completed normally and must fail closed, even though `close` would report the
      // parent's exit code 0.
      writeFileSync(env4.ALATE_TEST_CHILD_EXIT0_TREE, '');
      const started4c = Date.now();
      const r4c = await postJson4('/provision', {}, AbortSignal.timeout(30_000));
      const elapsed4c = Date.now() - started4c;
      const body4c = await r4c.json();
      const tree4c = /grandchild (\d+) exit 0/.exec(body4c.results[0]?.output ?? '');
      if (tree4c) stopPid(Number(tree4c[1]));
      assert.ok(elapsed4c < 20_000, `the orphaned-stream run returned inside the deadline (${elapsed4c} ms)`);
      assert.equal(body4c.ok, false, 'a run the deadline killed fails even when the parent exited 0');
      assert.equal(body4c.results.length, 1, 'the null code stops the pipeline at sync.mjs');
      assert.equal(body4c.results[0].script, 'sync.mjs');
      assert.equal(body4c.results[0].code, null, 'the deadline overrides the parent exit code 0');
      assert.match(body4c.results[0].output, /parent \d+ grandchild \d+ exit 0/, 'the parent exited explicitly, before the deadline');
      assert.match(body4c.results[0].output, /deadline/, 'the stored output names the provision deadline');
      rmSync(env4.ALATE_TEST_CHILD_EXIT0_TREE, { force: true });
      const r4d = await postJson4('/provision', {}, AbortSignal.timeout(120_000));
      assert.notEqual(r4d.status, 409, 'the provision lock cleared after the exit-0 kill');
      // Ancestor exits, tree ownership lost (P→A→B): P starts A and exits 0, A starts B in
      // a process group of its own and exits 0, and B keeps the inherited streams. No
      // signal can reach B through P any more, so after SIGKILL the run must stop waiting
      // for the streams and fail closed instead of holding the lock forever.
      writeFileSync(env4.ALATE_TEST_CHILD_ORPHAN_CHAIN, '');
      const started4e = Date.now();
      const r4e = await postJson4('/provision', {}, AbortSignal.timeout(30_000));
      const elapsed4e = Date.now() - started4e;
      const body4e = await r4e.json();
      const chain4 = /chain (\d+) (\d+) (\d+) exit 0/.exec(body4e.results[0]?.output ?? '');
      if (chain4) stopPid(Number(chain4[3]));
      assert.ok(elapsed4e < 20_000, `the orphan-chain run returned inside the deadline (${elapsed4e} ms)`);
      assert.ok(chain4, 'P and A recorded the chain before their explicit exits');
      assert.equal(body4e.ok, false, 'the orphan-chain run fails closed');
      assert.equal(body4e.results.length, 1, 'the null code stops the pipeline at sync.mjs');
      assert.equal(body4e.results[0].code, null, 'the orphan-chain run reports a null code');
      assert.match(body4e.results[0].output, /detached/, 'the stored output says the surviving streams were detached');
      rmSync(env4.ALATE_TEST_CHILD_ORPHAN_CHAIN, { force: true });
      const r4f = await postJson4('/provision', {}, AbortSignal.timeout(120_000));
      assert.notEqual(r4f.status, 409, 'the provision lock cleared after the orphan-chain detach');
    } finally { await stopServer(p4); }
  }

  // Injected Windows deadline. Windows has no process groups, and a PID there is reused
  // quickly, so no PID-based route can prove that a process still belongs to the
  // provision tree: a dead child's PID can name an unrelated process, an orphan that
  // outlived an older owner of that PID can carry it as its ParentProcessId, and a walk
  // from the child cannot reach a descendant whose own parent already left. The win32
  // branch therefore signals only the direct child through its handle and, once SIGKILL
  // has passed, detaches from streams that a surviving descendant still holds. The
  // platform seam selects that branch on this POSIX host; PATH shims stand in for the
  // Windows tools and fire as tripwires: taskkill kills a stand-in victim whenever it
  // is aimed at a dead PID (Windows reuse), and powershell returns an unrelated process
  // whose historical parent PID matches any root.
  {
    const shimDir = join(tmp, 'win-shims');
    mkdirSync(shimDir, { recursive: true });
    const taskkillLog = join(tmp, 'taskkill-calls.log');
    const psLog = join(tmp, 'powershell-calls.log');
    writeFileSync(join(shimDir, 'taskkill'), `#!/bin/sh
# Test shim for Windows taskkill. A live target dies with its group, as /T /F kills its
# tree; a dead target stands for a PID that Windows already reused, so the shim kills the
# recorded stand-in victim, the unrelated process that owns that PID now. /bin/kill
# (procps) is used because the dash builtin cannot signal a negative PID after --.
pid="$2"
if kill -0 "$pid" 2>/dev/null; then
  printf '%s live\\n' "$*" >> "${taskkillLog}"
  /bin/kill -KILL "$pid" 2>/dev/null
  /bin/kill -KILL -- "-$pid" 2>/dev/null
  exit 0
fi
printf '%s reused\\n' "$*" >> "${taskkillLog}"
victim=$(cat "$ALATE_TEST_REUSE_VICTIM" 2>/dev/null)
[ -n "$victim" ] && /bin/kill -KILL "$victim" 2>/dev/null
exit 0
`);
    chmodSync(join(shimDir, 'taskkill'), 0o755);
    writeFileSync(join(shimDir, 'powershell'), `#!/bin/sh
# Test shim for a process-table walk: every call is logged, and the recorded process,
# whose ParentProcessId names the queried PID from an older lifetime, matches any root.
printf '%s\\n' "$*" >> "${psLog}"
cat "$ALATE_TEST_PS_RECORDS" 2>/dev/null
exit 0
`);
    chmodSync(join(shimDir, 'powershell'), 0o755);
    const home5 = join(tmp, 'srv5-home');
    const tmp5 = join(tmp, 'srv5-tmp');
    const cfg5 = join(tmp, 'srv5-config.json');
    const db5 = join(tmp, 'srv5.db');
    mkdirSync(home5, { recursive: true });
    mkdirSync(tmp5, { recursive: true });
    const env5 = { ...serverEnv, HOME: home5, USERPROFILE: home5, TMPDIR: tmp5, TEMP: tmp5, TMP: tmp5, PATH: `${shimDir}${delimiter}${serverEnv.PATH}`, ALATE_TEST_SIGNAL_PLATFORM: 'win32', ALATE_TEST_REUSE_VICTIM: join(tmp5, 'reuse-victim'), ALATE_TEST_PS_RECORDS: join(tmp5, 'ps-records'), ALATE_TEST_PROVISION_GATE: join(tmp5, 'provision-gate'), ALATE_TEST_SCRIPT_GATE: join(tmp5, 'script-gate'), ALATE_TEST_NO_RESULTS_FILE: join(tmp5, 'no-results-gate'), ALATE_TEST_CHILD_HANG_TREE: join(tmp5, 'child-hang-tree-gate'), ALATE_TEST_CHILD_EXIT0_TREE: join(tmp5, 'child-exit0-tree-gate'), ALATE_TEST_CHILD_ORPHAN_CHAIN: join(tmp5, 'child-orphan-chain-gate'), ALATE_TEST_CHILD_TIMEOUT_MS: '500' };
    rmSync(cfg5, { force: true });
    const p5 = spawnServer(['--port', '0', '--config', cfg5, '--db', db5], env5);
    const victims = [];
    const startVictim = () => {
      const v = spawn(process.execPath, ['-e', 'setInterval(() => {}, 3_600_000)'], { stdio: 'ignore' });
      victims.push(v.pid);
      return v.pid;
    };
    try {
      const { key: key5, listen: listen5 } = await new Promise((resolve, reject) => {
        let buf = '';
        p5.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (k && l) resolve({ key: k[1], listen: l[1] });
        });
        p5.once('exit', code => reject(new Error(`windows-seam server exited early (${code})`)));
        setTimeout(() => reject(new Error(`windows-seam server startup timeout: ${buf}`)), 10_000).unref();
      });
      const postJson5 = (path, payload, signal) => fetch(new URL(path, listen5), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key5}` }, body: JSON.stringify(payload), signal });
      const src5 = join(tmp5, 'win-tree-src');
      mkdirSync(join(src5, 'user', 'omp', 'agent'), { recursive: true });
      mkdirSync(join(src5, 'projects'), { recursive: true });
      writeFileSync(join(src5, 'wintree.md'), '---\ndescription: win tree rule\n---\n\nBody\n');
      writeFileSync(join(src5, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
      writeFileSync(join(src5, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
      assert.equal((await postJson5('/config', { path: src5 })).status, 200, 'the windows-seam server accepts its path source');
      // One timed-out run: the gate selects the child shape, the orphans it names in its
      // output are stopped before any assert, and the run must come back failed closed.
      const timedOutRun = async (gate, label) => {
        writeFileSync(gate, '');
        const started = Date.now();
        const res = await postJson5('/provision', {}, AbortSignal.timeout(30_000));
        const elapsed = Date.now() - started;
        const body = await res.json();
        rmSync(gate, { force: true });
        const out = body.results?.[0]?.output ?? '';
        for (const m of out.matchAll(/(?:grandchild|chain \d+ \d+) (\d+)/g)) stopPid(Number(m[1]));
        assert.ok(elapsed < 20_000, `${label}: the run returned inside the deadline (${elapsed} ms)`);
        assert.equal(res.status, 200, `${label}: /provision answers with a stored result, not a hang`);
        assert.equal(body.ok, false, `${label}: the timed-out run fails closed`);
        assert.equal(body.results.length, 1, `${label}: the null code stops the pipeline at sync.mjs`);
        assert.equal(body.results[0].code, null, `${label}: the timed-out child reports a null code`);
        assert.match(out, /deadline/, `${label}: the stored output names the provision deadline`);
        return out;
      };
      // A hung child with an inheriting grandchild: the run still returns and fails closed.
      await timedOutRun(env5.ALATE_TEST_CHILD_HANG_TREE, 'windows hung tree');
      // Ancestor exits (P→A→B): P and A exit 0 before the deadline and B keeps the streams.
      // Nothing reaches B through P, so the lock must clear through the detach.
      const chainOut = await timedOutRun(env5.ALATE_TEST_CHILD_ORPHAN_CHAIN, 'windows orphan chain');
      assert.match(chainOut, /chain \d+ \d+ \d+ exit 0/, 'P and A recorded the chain before their explicit exits');
      assert.match(chainOut, /detached/, 'the stored output says the surviving streams were detached');
      // PID reuse: the child exits 0 long before the deadline, so its PID may name an
      // unrelated process by then. No signal may be aimed at that PID.
      const reused = startVictim();
      writeFileSync(env5.ALATE_TEST_REUSE_VICTIM, String(reused));
      await timedOutRun(env5.ALATE_TEST_CHILD_EXIT0_TREE, 'windows reused child PID');
      rmSync(env5.ALATE_TEST_REUSE_VICTIM, { force: true });
      assert.ok(pidAlive(reused), 'the process that reused the exited child PID survives the deadline');
      // Historical parent PID: an unrelated process whose ParentProcessId names the
      // child's PID from an older lifetime must never be taken for a descendant.
      const historical = startVictim();
      writeFileSync(env5.ALATE_TEST_PS_RECORDS, `${historical}\n`);
      await timedOutRun(env5.ALATE_TEST_CHILD_EXIT0_TREE, 'windows historical parent PID');
      rmSync(env5.ALATE_TEST_PS_RECORDS, { force: true });
      assert.ok(pidAlive(historical), 'the process with a historical parent PID survives the deadline');
      // No unprovable traversal: the deadline never walks the process table by PID.
      await timedOutRun(env5.ALATE_TEST_CHILD_EXIT0_TREE, 'windows no process-table walk');
      const walks = existsSync(psLog) ? readFileSync(psLog, 'utf8').split('\n').filter(Boolean) : [];
      assert.deepEqual(walks, [], 'the deadline never walks the process table by PID');
      const r5b = await postJson5('/provision', {}, AbortSignal.timeout(120_000));
      assert.notEqual(r5b.status, 409, 'the provision lock cleared after the windows-seam runs');
    } finally {
      for (const pid of victims) stopPid(pid);
      await stopServer(p5);
    }
  }

  // restore the repo source for later cases; a provision refreshes the update state
  await postJson('/config', { repo: origin }, true);
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  await waitFor(async () => {
    body = await (await get('/health')).json();
    return body.update.lastChecked !== null && body.update.behind === false;
  }, 10_000);
  assert.ok(JSON.parse(readFileSync(config, 'utf8')).update.provisionedSha, 'provisioned sha persisted to config file');

  // Dashboard imports select the same stored snapshot used by provisioning.
  const postImport = payload => post('/api/im' + 'port', payload, { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` });
  assert.equal((await postImport(JSON.stringify({ source: data }))).status, 200);

  r = await get('/api/state');
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.source.kind, 'path');
  assert.ok(body.inventory.rules.some(x => x.name === 'demo-rule.md' && x.description === 'demo rule'));
  assert.ok(body.inventory.user.skills.some(s => s.name === 'demo'));
  assert.ok(body.inventory.user.skills.some(s => s.name === 'mskill' && s.origin === 'managed-skills'));
  assert.ok(body.inventory.user.skills.some(s => s.name === 'askill' && s.origin === 'agents-skills'));
  for (const p of ['omp/agent/config.yml', 'omp/agent/mcp.json', 'omp/agent/optimizer.json', 'omp/marketplaces.json']) {
    assert.ok(body.inventory.user.configFiles.some(f => f.path === p && f.bytes > 0), `config row ${p}`);
  }
  assert.deepEqual(body.inventory.user.others.map(o => o.path), [
    'agents/.skill-lock.json',
    'omp/plugins/bun.lock',
    'omp/plugins/installed_plugins.json',
    'omp/plugins/omp-plugins.lock.json',
    'omp/plugins/package.json',
  ]);
  assert.ok(body.inventory.user.plugins.some(p => p.name === 'lock-plug' && p.origin === 'omp-plugins.lock.json'));
  assert.ok(body.inventory.user.plugins.some(p => p.name === 'inst-plug' && p.origin === 'installed_plugins.json'));
  assert.ok(!body.inventory.user.plugins.some(p => ['version', 'plugins', 'settings'].includes(p.name)), 'wrapper keys are not plugin names');
  assert.ok(body.inventory.user.extensions.includes('ext-a'));
  assert.equal(body.inventory.rules.find(x => x.name === 'not-front.md')?.description, '');
  assert.equal(body.inventory.counts.userFiles, 12);
  assert.equal(body.inventory.projects.named[0].name, 'alpha');
  assert.equal(body.inventory.projects.named[0].files, 1);
  // F1: traversal project name rejected, nothing written outside the fixture;
  // 'ghost' has no snapshot dir and still imports with files: 0, no warning
  assert.equal(body.inventory.projects.named.length, 2);
  const ghost = body.inventory.projects.named.find(p => p.name === 'ghost');
  assert.ok(ghost && ghost.files === 0);
  assert.ok(!body.inventory.warnings.some(w => w.includes('ghost')));
  assert.ok(body.inventory.warnings.some(w => w.includes('../../outside')));
  assert.ok(!existsSync(join(tmp, 'outside')), 'no traversal write outside the fixture');
  // F2: plugin/lock files counted under user/ get their own rows
  assert.ok(body.inventory.user.others.some(o => o.path === 'omp/plugins/package.json' && o.bytes > 0));
  assert.ok(body.inventory.counts.userFiles >= body.inventory.user.others.length);
  assert.ok(!JSON.stringify(body).includes('model: test'), 'no file contents in responses');

  r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-security-policy'), /manifest-src 'self'/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self';/);
  assert.match(r.headers.get('content-security-policy'), /connect-src 'self';/);
  assert.ok(!r.headers.get('content-security-policy').includes('8400'), 'the production CSP names no dev server');
  assert.match(await r.text(), /rel="manifest" href="\/manifest\.webmanifest"/);
  r = await get('/style.css');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /font-src 'self'/);
  for (const font of ['/fonts/source-serif-4.woff2', '/fonts/jetbrains-mono.woff2']) {
    r = await get(font);
    assert.equal(r.status, 200, font);
    assert.equal(r.headers.get('content-type'), 'font/woff2');
  }
  // PWA: manifest, service worker, and icons are public static assets.
  r = await get('/manifest.webmanifest');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/manifest+json');
  const pwa = await r.json();
  assert.equal(pwa.name, 'alate');
  assert.equal(pwa.display, 'standalone');
  assert.equal(pwa.start_url, '/');
  assert.ok(pwa.icons.some((i) => i.sizes === '192x192' && i.src === '/icons/icon-192.png'), 'a 192 icon is listed');
  assert.ok(pwa.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'), 'a maskable icon is listed');
  r = await get('/sw.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.match(await r.text(), /alate-shell-v1/);
  for (const icon of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png']) {
    r = await get(icon);
    assert.equal(r.status, 200, icon);
    assert.equal(r.headers.get('content-type'), 'image/png');
    const head = Buffer.from(await r.arrayBuffer()).subarray(0, 4);
    assert.deepEqual([...head], [0x89, 0x50, 0x4e, 0x47], `${icon} is a PNG`);
  }
  r = await get('/diff.mjs');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  r = await get('/nope');
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'not found');
  r = await get('/%2e%2e/etc/passwd');
  assert.equal(r.status, 404);

  r = await postImport(JSON.stringify({ source: data }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.ok, true);
  assert.ok(body.state.inventory.rules.some(x => x.name === 'demo-rule.md'));

  r = await postImport(JSON.stringify({ source: './definitely-missing-xyz' }));
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /no data repo at/);

  r = await postImport('not json');
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid JSON body');

  // route bodyLimit is 64 KiB: a ~100 KB import body is rejected
  r = await postImport(JSON.stringify({ source: 'x'.repeat(100_000) }));
  assert.equal(r.status, 413);

  r = await postImport(JSON.stringify({ source: data }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.notEqual(body.state.changes, null);
  assert.deepEqual(body.state.changes.rules, { added: [], removed: [], updated: [] });

  // F3: explicit kind is honored
  r = await postImport(JSON.stringify({ source: data, kind: 'path' }));
  assert.equal(r.status, 200);
  r = await postImport(JSON.stringify({ source: data, kind: 'repo' })); // local dir, kind repo refuses
  assert.equal(r.status, 400);
  r = await postImport(JSON.stringify({ source: '../not-there', kind: 'path' }));
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /no local data repo at/);
  r = await postImport(JSON.stringify({ source: data, kind: 'bogus' }));
  assert.equal(r.status, 400);

  // ALAT-410: the import walk skips only the exact .git name, which every repo clone
  // carries, so the clone's hooks and config never enter the stored snapshot; a file
  // whose name merely holds '~1' stays stored. Every other segment isGitSegment matches
  // is an alias form ('.GIT', '.git.', '.git ', 'git~<n>'), and the editor's safeRelPath
  // refuses the same set for writes (ALAT-386). The walk refuses the import with the
  // path named: a silent skip would lose committed files from the snapshot and the
  // provision without a note.
  const dataGit = join(tmp, 'data-git-plain');
  mkdirSync(join(dataGit, '.git', 'refs'), { recursive: true });
  mkdirSync(join(dataGit, 'keep'), { recursive: true });
  writeFileSync(join(dataGit, '.git', 'config'), 'git config must not store\n');
  writeFileSync(join(dataGit, 'keep', 'legit~1.md'), 'a legal tilde name stores\n');
  writeFileSync(join(dataGit, 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
  r = await postImport(JSON.stringify({ source: dataGit, kind: 'path' }));
  assert.equal(r.status, 200);
  const aliasStored = (await (await get('/api/files')).json()).files.map(f => f.path);
  assert.ok(!aliasStored.some(p => p === '.git/config' || p.startsWith('.git/')), `the plain .git stores nothing: ${JSON.stringify(aliasStored)}`);
  assert.ok(aliasStored.includes('keep/legit~1.md'), `a legal tilde name stores: ${JSON.stringify(aliasStored)}`);

  // One fixture per alias class: the bare file name (the finding's example), a
  // directory alias, and the case variant Windows treats as the same directory. Each
  // import refuses with 400 and its error names the refused path, so no entry is ever
  // dropped without a message; the ROLLBACK keeps the previous snapshot whole.
  const refuseGitAlias = async (dir, rel) => {
    writeFileSync(join(dir, 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
    const res = await postImport(JSON.stringify({ source: dir, kind: 'path' }));
    assert.equal(res.status, 400, `${rel}: the alias import refuses`);
    const error = (await res.json()).error;
    assert.ok(error.includes(rel), `${rel}: the refusal names the path: ${error}`);
  };
  const dataGitFile = join(tmp, 'data-git-refuse-file');
  mkdirSync(join(dataGitFile, 'notes'), { recursive: true });
  writeFileSync(join(dataGitFile, 'notes', 'git~1'), 'ordinary posix content\n');
  await refuseGitAlias(dataGitFile, 'notes/git~1');
  const dataGitDot = join(tmp, 'data-git-refuse-dir');
  mkdirSync(join(dataGitDot, 'notes', '.git.'), { recursive: true });
  writeFileSync(join(dataGitDot, 'notes', '.git.', 'config.md'), 'alias dir content\n');
  await refuseGitAlias(dataGitDot, 'notes/.git.');
  const dataGitCase = join(tmp, 'data-git-refuse-case');
  mkdirSync(join(dataGitCase, 'notes', '.GIT'), { recursive: true });
  writeFileSync(join(dataGitCase, 'notes', '.GIT', 'config'), 'case variant content\n');
  await refuseGitAlias(dataGitCase, 'notes/.GIT');

  // The acceptance's named case: a file at notes/git~1.md is not a segment alias
  // (isGitSegment needs the bare git~1 tail), so the import stores it — the file never
  // drops without a message, and an over-broad refusal would fail here.
  const dataGitMd = join(tmp, 'data-git-tilde-md');
  mkdirSync(join(dataGitMd, 'notes'), { recursive: true });
  writeFileSync(join(dataGitMd, 'notes', 'git~1.md'), 'ordinary posix content\n');
  r = await postImport(JSON.stringify({ source: dataGitMd, kind: 'path' }));
  assert.equal(r.status, 200, 'a notes/git~1.md file is ordinary content the import stores');
  const mdStored = (await (await get('/api/files')).json()).files.map(f => f.path);
  assert.ok(mdStored.includes('notes/git~1.md'), `a notes/git~1.md file stores: ${JSON.stringify(mdStored)}`);

  // The alias rule itself, unit-level (ALAT-398): the multi-dot and multi-digit edge
  // forms (NTFS strips every trailing dot and space, and the 8.3 tail is GIT~<digits>),
  // the anchors (a name that merely holds the forms stays legal), and the plain forms
  // the walk and write rows around here already cover behaviorally.
  {
    const refuse = ['.git', '.GIT', '.git.', '.git ', '.git..', '.git. .', 'git~1', 'GIT~1', 'git~9', 'GIT~10', 'git~2', 'git~123'];
    const accept = ['mygit~1', 'git~1abc', 'git~abc', '.gitignore', 'sub.git', 'legit~1.md', 'a.git.b'];
    for (const s of refuse) assert.equal(isGitSegment(s), true, `isGitSegment refuses ${JSON.stringify(s)}`);
    for (const s of accept) assert.equal(isGitSegment(s), false, `isGitSegment accepts ${JSON.stringify(s)}`);
  }

  // S2: contextFiles of the wrong shape is ignored with a warning
  const data2 = join(tmp, 'data2');
  mkdirSync(join(data2, 'projects'), { recursive: true });
  writeFileSync(join(data2, 'projects', 'projects.json'), JSON.stringify({ contextFiles: 'AGENTS.md', projects: {} }));
  r = await postImport(JSON.stringify({ source: data2 }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.state.inventory.projects.contextFiles, []);
  assert.ok(body.state.inventory.warnings.some(w => w.includes('contextFiles must be an array of strings')));

  // S7: editing a rule's description reports it as updated
  r = await postImport(JSON.stringify({ source: data })); // baseline with the old description
  assert.equal(r.status, 200);
  writeFileSync(join(data, 'demo-rule.md'), '---\ndescription: changed rule\n---\n\nBody\n');
  r = await postImport(JSON.stringify({ source: data }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.state.changes.rules.updated, ['demo-rule.md']);
  assert.deepEqual(body.state.changes.rules.added, []);

  // U1-adjacent hermetic cases + (a) repo without a user/ dir
  const data3 = join(tmp, 'data3');
  mkdirSync(join(data3, 'projects', 'solo'), { recursive: true });
  writeFileSync(join(data3, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: { solo: [] } }));
  r = await postImport(JSON.stringify({ source: data3 }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.state.inventory.counts.userFiles, 0);
  assert.ok(!body.state.inventory.warnings.some(w => w.includes('user/')), 'no false user/ escape warning');

  // (b) projects of the wrong shape is ignored with a warning
  const data4 = join(tmp, 'data4');
  mkdirSync(join(data4, 'projects'), { recursive: true });
  writeFileSync(join(data4, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: 'nope' }));
  r = await postImport(JSON.stringify({ source: data4 }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.state.inventory.projects.named, []);
  assert.ok(body.state.inventory.warnings.some(w => w.includes('projects must be an object')));

  // (c) non-array extras skips that project, others stay listed
  const data5 = join(tmp, 'data5');
  mkdirSync(join(data5, 'projects'), { recursive: true });
  writeFileSync(join(data5, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: { good: [], bad: 'x' } }));
  r = await postImport(JSON.stringify({ source: data5 }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.state.inventory.projects.named.map(p => p.name), ['good']);
  assert.ok(body.state.inventory.warnings.some(w => w.includes('"bad"') && w.includes('must be an array of strings')));

  // (d) invalid owner segment with multiple @s is rejected without any network use
  r = await postImport(JSON.stringify({ source: '@bad name@x@y', kind: 'repo' }));
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /no data repo at/);

  // (a) manifest without projects -> warning, named [], contextFiles still listed
  const data6 = join(tmp, 'data6');
  mkdirSync(join(data6, 'projects'), { recursive: true });
  writeFileSync(join(data6, 'projects', 'projects.json'), JSON.stringify({ contextFiles: ['AGENTS.md'] }));
  r = await postImport(JSON.stringify({ source: data6 }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.state.inventory.projects.named, []);
  assert.deepEqual(body.state.inventory.projects.contextFiles, ['AGENTS.md']);
  assert.ok(body.state.inventory.warnings.some(w => w.includes('projects must be an object')));

  // (b) adding a context file shows up as a '@context/'-prefixed addition
  const data7 = join(tmp, 'data7');
  mkdirSync(join(data7, 'projects'), { recursive: true });
  writeFileSync(join(data7, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: { alpha: [] } }));
  r = await postImport(JSON.stringify({ source: data7 }));
  assert.equal(r.status, 200);
  writeFileSync(join(data7, 'projects', 'projects.json'), JSON.stringify({ contextFiles: ['new.md'], projects: { alpha: [] } }));
  r = await postImport(JSON.stringify({ source: data7 }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.ok(body.state.changes.projects.added.includes('@context/new.md'));

  // (c) adding a skill marks Skills, not User layer (record-based user changes)
  r = await postImport(JSON.stringify({ source: data })); // baseline with the current skills
  assert.equal(r.status, 200);
  mkdirSync(join(data, 'user', 'omp', 'agent', 'skills', 'extra'), { recursive: true });
  writeFileSync(join(data, 'user', 'omp', 'agent', 'skills', 'extra', 'SKILL.md'), '---\ndescription: extra skill\n---\n');
  r = await postImport(JSON.stringify({ source: data }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body.state.changes.skills.added, ['extra']);
  assert.deepEqual(body.state.changes.user, { added: [], removed: [], updated: [] });

  // Drift detection: snapshot vs live comparison. liveRoot is dirname(data8) = tmp, so live alpha = tmp/alpha.
  // status 'unknown' (repo/temp import) is not reachable hermetically: that path needs a git clone.
  const data8 = join(tmp, 'data8');
  mkdirSync(join(data8, 'projects', 'alpha', 'notes'), { recursive: true });
  writeFileSync(join(data8, 'projects', 'projects.json'), JSON.stringify({ contextFiles: ['AGENTS.md'], projects: { alpha: ['notes/ideas.md'] } }));
  writeFileSync(join(data8, 'projects', 'alpha', 'AGENTS.md'), 'snapshot agents\n');
  writeFileSync(join(data8, 'projects', 'alpha', 'extra.md'), 'snapshot extra\n');
  mkdirSync(join(tmp, 'alpha', 'notes'), { recursive: true });
  writeFileSync(join(tmp, 'alpha', 'AGENTS.md'), 'live agents\n');
  writeFileSync(join(tmp, 'alpha', 'notes', 'ideas.md'), 'live idea\n');
  r = await postImport(JSON.stringify({ source: data8 }));
  assert.equal(r.status, 200);
  body = await r.json();
  const drift = body.state.inventory.projects.named.find(p => p.name === 'alpha');
  assert.equal(drift.name, 'alpha');
  assert.equal(drift.live, 'checked');
  assert.equal(drift.files, 2);
  const byPath = Object.fromEntries(drift.entries.map(e => [e.path, e]));
  assert.deepEqual(drift.entries.map(e => e.path), ['AGENTS.md', 'extra.md', 'notes/ideas.md']); // sorted
  assert.equal(byPath['AGENTS.md'].status, 'changed');
  assert.equal(byPath['AGENTS.md'].bytes, Buffer.byteLength('snapshot agents\n'));
  assert.equal(byPath['extra.md'].status, 'missing');
  assert.equal(byPath['notes/ideas.md'].status, 'uncaptured');
  assert.equal(byPath['notes/ideas.md'].bytes, Buffer.byteLength('live idea\n'));

  writeFileSync(join(tmp, 'alpha', 'AGENTS.md'), 'snapshot agents\n');
  r = await postImport(JSON.stringify({ source: data8 }));
  assert.equal(Object.fromEntries((await r.json()).state.inventory.projects.named.find(p => p.name === 'alpha').entries.map(e => [e.path, e]))['AGENTS.md'].status, 'sync');
  writeFileSync(join(tmp, 'alpha', 'AGENTS.md'), 'snapshot agents\r\n'); // CRLF-normalized comparison
  r = await postImport(JSON.stringify({ source: data8 }));
  assert.equal(Object.fromEntries((await r.json()).state.inventory.projects.named.find(p => p.name === 'alpha').entries.map(e => [e.path, e]))['AGENTS.md'].status, 'sync');

  rmSync(join(tmp, 'alpha'), { recursive: true, force: true }); // this test's own fixture under tmp
  r = await postImport(JSON.stringify({ source: data8 }));
  body = await r.json();
  const gone = body.state.inventory.projects.named.find(p => p.name === 'alpha');
  assert.equal(gone.live, 'gone');
  assert.ok(gone.entries.every(e => e.status === 'missing'));

  // extras traversal: an unsafe manifest path is rejected, its content never served
  const manifest8 = join(data8, 'projects', 'projects.json');
  const manifest8Original = readFileSync(manifest8, 'utf8');
  writeFileSync(manifest8, JSON.stringify({ contextFiles: [], projects: { alpha: ['../escape.txt'] } }));
  writeFileSync(join(tmp, 'escape.txt'), 'secret\n');
  mkdirSync(join(tmp, 'alpha'), { recursive: true }); // live dir back so the uncaptured pass runs
  r = await postImport(JSON.stringify({ source: data8 }));
  assert.equal(r.status, 200);
  const escapeBody = await r.json();
  assert.ok(!JSON.stringify(escapeBody).includes('secret'), 'no escaped file contents in responses');
  assert.ok(escapeBody.state.inventory.warnings.some(w => w.includes('rejected unsafe snapshot path "../escape.txt"')));
  writeFileSync(manifest8, manifest8Original);

  // POST /api/import persists the state file: re-import the fixture and check the persisted rules
  r = await postImport(JSON.stringify({ source: data }));
  assert.equal(r.status, 200);
  assert.ok(persisted().inventory.rules.some(x => x.name === 'demo-rule.md'), 'POST /api/import persisted state');

  // 7b. Dashboard settings + GitHub remote check. Earlier /config tests set a provision token; clear it
  // so the dashboard settings start from the documented defaults.
  r = await postJson('/api/settings', { token: '' });
  assert.equal(r.status, 200);
  body = await r.json();
  assert.deepEqual(body, { tokenSet: false, autoUpdate: false });
  r = await get('/api/settings');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { tokenSet: false, autoUpdate: false });

  // Settings write: token is stored on disk (0600) but never echoed back in any response.
  const ghToken = 'alate-gh-token-3f9a';
  r = await postJson('/api/settings', { token: ghToken });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { tokenSet: true, autoUpdate: false });
  assert.ok(!(JSON.stringify(await (await get('/api/settings')).json())).includes(ghToken), 'GET /api/settings never echoes the token');
  assert.ok(!JSON.stringify(await (await get('/api/state')).json()).includes(ghToken), 'GET /api/state never echoes the token');
  assert.ok(readFileSync(config, 'utf8').includes(ghToken), 'token persisted to server-config.json');
  r = await postJson('/api/settings', { token: 42 });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid token');
  r = await postJson('/api/settings', { autoUpdate: 'yes' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid autoUpdate');

  // Repo import via the GitHub fixture: captures the cloned HEAD as importedSha.
  r = await postImport(JSON.stringify({ source: 'https://github.com/demo/data', kind: 'repo' }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.state.source.kind, 'repo');
  assert.equal(body.state.source.importedSha, sha1);
  assert.equal(body.state.source.commitLabel, sha1.slice(0, 7), 'a repo source with an unknown count stores the short hash alone');
  assert.equal((await (await get('/config')).json()).repo, 'https://github.com/demo/data');
  await waitFor(async () => {
    const s = await (await get('/api/state')).json();
    return s.update != null && s.update.checkedAt !== null;
  }, 10_000);
  const state3 = await (await get('/api/state')).json();
  assert.equal(state3.update.available, false);
  assert.equal(state3.update.remoteSha, sha1);
  assert.equal(persisted().source.importedSha, sha1, 'importedSha persisted');
  r = await postJson('/provision', {}, true);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, false, 'a repo with invalid rules cannot provision');

  // A new commit on the remote flips update.available within one --interval tick.
  git(['-C', ghData, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'second']);
  const sha2 = ghSha();
  await waitFor(async () => {
    const s = await (await get('/api/state')).json();
    return s.update?.available === true && s.update.remoteSha === sha2;
  }, 10_000);
  assert.equal((await (await get('/health')).json()).update.behind, false, 'a failed provision does not establish a baseline');

  // Auto-update opt-in: the next tick after a remote commit re-imports from the new HEAD.
  r = await postJson('/api/settings', { autoUpdate: true });
  assert.equal(r.status, 200);
  git(['-C', ghData, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'third']);
  const sha3 = ghSha();
  await waitFor(async () => {
    const s = await (await get('/api/state')).json();
    return s.source.importedSha === sha3 && s.update.available === false;
  }, 10_000);

  // Failed repo import: client-safe 400, and git output is redacted of the stored token.
  r = await postImport(JSON.stringify({ source: 'demo/missing', kind: 'repo' }));
  assert.equal(r.status, 400);
  assert.ok(!JSON.stringify(await r.json()).includes(ghToken), 'clone failure never echoes the stored token');
  assert.equal(persisted().source.importedSha, sha3, 'failed clone preserves the previous snapshot');

  // Path import: the update block is cleared (no remote to check).
  r = await postImport(JSON.stringify({ source: data }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.state.update, null);

  // SQLite remains authoritative when the source is offline and the JSON config is stale.
  await new Promise(resolve => { child.once('close', resolve); child.kill(); });
  renameSync(data, join(tmp, 'data-offline'));
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), repo: origin, path: null }));
  child = spawnServer(['--port', '0', '--config', config, '--db', stateFile]);
  base = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', chunk => {
      buf += chunk;
      const line = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
      if (line) resolve(line[1]);
    });
    child.once('exit', code => reject(new Error(`cached server exited early (${code})`)));
    setTimeout(() => reject(new Error('cached server did not start')), 10_000).unref();
  });
  assert.equal((await (await get('/api/state')).json()).source.spec, data);
  assert.deepEqual(await (await get('/config')).json(), { repo: null, path: data, tokenSet: true, projectsRoot: null });
  assert.deepEqual(readdirSync(serverTmp).filter(name => /^alate-(?:dashboard|snapshot)-/.test(name)), [], 'imports and provisions remove temporary repository bytes');

  // 78. Upstream update checker: fake GitHub and npm (no real network), contract
  // endpoints, G21 age gate, skill head-only rule, Dockerfile pin parsing, auth, pending.
  const daysAgo = n => new Date(Date.now() - n * 86_400_000).toISOString();
  const plusDays = (iso, n) => new Date(Date.parse(iso) + n * 86_400_000).toISOString();
  // Fixed instants shared by the fake and the assertions (fresh calls would drift by ms).
  const T = {
    rel30: daysAgo(30), rel2: daysAgo(2), rc1: daysAgo(1), npm90: daysAgo(90), npm20: daysAgo(20),
    npm1: daysAgo(1), ctx60: daysAgo(60), ctx10: daysAgo(10), ctx3: daysAgo(3), node10: daysAgo(10),
    node4: daysAgo(4), node1: daysAgo(1), node30: daysAgo(30), node40: daysAgo(40),
    stale10: daysAgo(10), fresh2: daysAgo(2), cur10: daysAgo(10), seen8: daysAgo(8),
    cav3: daysAgo(3), cav30: daysAgo(30), cav40: daysAgo(40),
  };
  const SHA = {
    staleHead: 'head0000000000000000000000000000000000000000', freshHead: 'head1111111111111111111111111111111111111111',
    curHead: 'head2222222222222222222222222222222222222222',
    gitPlugTag401: '401aaaaaa999999999999999999999999999999999', gitPlugTag400: 'cafebabe9999999999999999999999999999999999',
    staleLock: 'tree1111111111111111111111111111111111111111', staleTree: 'tree2222222222222222222222222222222222222222',
    curTree: 'tree3333333333333333333333333333333333333333', freshTree: 'tree4444444444444444444444444444444444444444',
    freshLock: 'tree5555555555555555555555555555555555555555', gapHead: 'gapfeed000000000000000000000000000000000000',
    goneHead: 'head3333333333333333333333333333333333333333', goneLock: 'tree6666666666666666666666666666666666666666',
  };
  const b64 = s => Buffer.from(s).toString('base64');
  let relFails = false;
  let slowRel = false; // stretch the rel-demo releases request: two overlapping POSTs join one run
  let holdNpm = false; // stall the running check at the context-mode npm request
  let releaseNpm = null; // set once the held request arrived; call it to let the check finish
  let holdRel = false; // stall the running check at the rel-demo releases request
  let releaseRel = null; // set once the held rel request arrived; call it to let the check go on
  let shippedHead = SHIPPED_PIN.commit; // fake ottr-ai/ottr head: moved to a new sha by the soak test
  let shippedDrop = ''; // set to a pin path: the fake HEAD tree loses that folder
  let child2 = null; // the trigger-check server, spawned and killed inside the try
  let child3 = null; // the POST /config first-setup server, spawned and killed inside the try
  const authSeen = [];
  const upHits = [];
  const fakeUp = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    upHits.push(url.pathname);
    const reply = (code, body2) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body2)); };
    const prefix = url.pathname.split('/')[1];
    authSeen.push({ prefix, authorization: req.headers.authorization ?? null });
    if (prefix === 'gh') {
      if (url.pathname === '/gh/repos/fake/rel/releases') {
        if (relFails) return reply(500, { message: 'boom' });
        const rels = [
          { tag_name: 'v2.0.0-rel', draft: false, prerelease: false, published_at: T.rel30, html_url: 'https://github.com/fake/rel/releases/v2.0.0' },
          { tag_name: 'v1.9.0-rel', draft: false, prerelease: false, published_at: T.rel2, html_url: 'https://github.com/fake/rel/releases/v1.9.0' },
          { tag_name: 'v3.0.0-rc1', draft: false, prerelease: true, published_at: T.rc1, html_url: 'https://github.com/fake/rel/releases/v3.0.0-rc1' },
          { tag_name: 'v4.0.0-rel', draft: true, prerelease: false, published_at: T.rc1, html_url: 'https://github.com/fake/rel/releases/v4.0.0' },
        ];
        if (slowRel) return setTimeout(() => reply(200, rels), 400);
        if (holdRel && releaseRel === null) { releaseRel = () => reply(200, rels); return; }
        return reply(200, rels);
      }
      if (url.pathname === '/gh/repos/demo/private/contents/Dockerfile.worker')
        return reply(200, { content: b64('FROM ghcr.io/fake/image:9.9.9\nARG DEMO_IMAGE=ghcr.io/fake/image:1.2.2-debian\n'), encoding: 'base64' });
      if (url.pathname === '/gh/repos/fake/skills/commits') {
        const p = url.searchParams.get('path');
        const head = p === 'skills/x/stale-skill' ? SHA.staleHead : p === 'skills/x/fresh-skill' ? SHA.freshHead : p === 'skills/x/gone-skill' ? SHA.goneHead : SHA.curHead;
        const when = p === 'skills/x/stale-skill' ? T.stale10 : p === 'skills/x/fresh-skill' ? T.fresh2 : p === 'skills/x/gone-skill' ? T.fresh2 : T.cur10;
        return reply(200, [{ sha: head, commit: { committer: { date: when } }, html_url: `https://github.com/fake/skills/commit/${head}` }]);
      }
      // No stable releases for the skills repo: the rows keep the SHA behavior.
      if (url.pathname === '/gh/repos/fake/skills/releases') return reply(200, []);
      if (url.pathname === '/gh/repos/fake/skills/git/trees/HEAD')
        return reply(200, { tree: [
          { path: 'skills/x/stale-skill', type: 'tree', sha: SHA.staleTree },
          { path: 'skills/x/current-skill', type: 'tree', sha: SHA.curTree },
          { path: 'skills/x/fresh-skill', type: 'tree', sha: SHA.freshTree },
        ] });
      // The caveman plugin tracks release tags: two streams (`v…` and `bin-v…`), the
      // locked short sha matches the v4.0.0 tag commit.
      if (url.pathname === '/gh/repos/JuliusBrussee/caveman') return reply(200, { archived: false });
      if (url.pathname === '/gh/repos/JuliusBrussee/caveman/releases')
        return reply(200, [
          { tag_name: 'v4.0.1', draft: false, prerelease: false, published_at: T.cav30, html_url: 'https://github.com/JuliusBrussee/caveman/releases/v4.0.1' },
          { tag_name: 'bin-v4.0.2', draft: false, prerelease: false, published_at: T.cav3, html_url: 'https://github.com/JuliusBrussee/caveman/releases/bin-v4.0.2' },
          { tag_name: 'v4.0.0', draft: false, prerelease: false, published_at: T.cav40, html_url: 'https://github.com/JuliusBrussee/caveman/releases/v4.0.0' },
        ]);
      if (url.pathname === '/gh/repos/JuliusBrussee/caveman/commits/v4.0.1') return reply(200, { sha: SHA.gitPlugTag401 });
      if (url.pathname === '/gh/repos/JuliusBrussee/caveman/commits/v4.0.0') return reply(200, { sha: SHA.gitPlugTag400 });
      if (url.pathname === '/gh/repos/fake/gap/commits')
        return reply(200, [{ sha: SHA.gapHead, commit: { committer: { date: T.node40 } }, html_url: `https://github.com/fake/gap/commit/${SHA.gapHead}` }]);
      // Shipped Ottr skills (lib/shipped.mjs): the fake head sits at the pin commit, so the
      // one row per vendored folder report no update until a test moves the head or drops a folder.
      if (url.pathname === '/gh/repos/ottr-ai/ottr/commits')
        return reply(200, [{ sha: shippedHead, commit: { committer: { date: T.fresh2 } }, html_url: `https://github.com/ottr-ai/ottr/commit/${shippedHead}` }]);
      if (url.pathname === '/gh/repos/ottr-ai/ottr/git/trees/HEAD')
        return reply(200, { tree: shipped.filter(s => s.path !== shippedDrop).map(s => ({ path: s.path, type: 'tree', sha: `tree-${s.name}` })) });
      // The rows tree-compare the pin against HEAD, so the pin commit's own tree is fetched too.
      if (url.pathname === `/gh/repos/ottr-ai/ottr/git/trees/${SHIPPED_PIN.commit}`)
        return reply(200, { tree: shipped.map(s => ({ path: s.path, type: 'tree', sha: `tree-${s.name}` })) });
      return reply(404, { message: 'no such gh fixture' });
    }
    if (url.pathname === '/npm/fake-demo-pkg')
      return reply(200, { time: { created: T.npm90, modified: T.npm1, '2.3.3': T.npm90, '3.0.0': T.npm20, '3.1.0-beta': T.npm20, '2.9.0': T.npm1 }, versions: {} });
    if (url.pathname === '/npm/context-mode') {
      const body = { time: { '1.0.9': T.ctx60, '1.1.0': T.ctx10, '2.0.0-alpha': T.ctx3 }, versions: {} };
      if (holdNpm && releaseNpm === null) { releaseNpm = () => reply(200, body); return; }
      return reply(200, body);
    }
    if (url.pathname === '/npm/@xynogen/pix-optimizer')
      return reply(200, { time: { '1.2.0': T.ctx60, '1.3.0': T.ctx10 }, versions: {} });
    if (url.pathname === '/npm/@xynogen/pix-skills')
      return reply(200, { time: { '0.8.5': T.npm20 }, versions: {} });
    if (url.pathname === '/pypi/fake-pypi-pkg/json') {
      const doc = { releases: {
        '1.3.post1': [{ upload_time_iso_8601: T.npm20 }],
        '1.3.1': [{ upload_time_iso_8601: T.npm20 }],
        '1.3.0': [{ upload_time_iso_8601: T.npm90 }],
        '1.0.post2': [{ upload_time_iso_8601: T.npm90 }],
        '1.4.0rc1': [{ upload_time_iso_8601: T.npm20 }],
        '1.4.0-b1': [{ upload_time: T.npm20 }],
        '1.5.0.dev1': [{ upload_time: T.npm20 }],
      } };
      doc.info = { version: '1.4.0rc1' };
      return reply(200, doc);
    }
    if (url.pathname === '/npm/chrome-devtools-mcp')
      return reply(200, { time: { '1.10.1': T.npm90, '1.11.0': T.npm20 }, versions: {} });
    if (url.pathname === '/dist/index.json')
      return reply(200, [
        { version: 'v22.20.0', date: T.node10 }, { version: 'v22.19.0-rc.1', date: T.node4 },
        { version: 'v22.9.0', date: T.node1 }, { version: 'v23.0.0', date: T.node30 }, { version: 'v21.9.0', date: T.node40 },
      ]);
    if (url.pathname === '/cft/last-known-good-versions.json')
      return reply(200, { channels: { Stable: { channel: 'Stable', version: '154.0.8037.92' } } });
    reply(404, { message: 'no such fixture' });
  });
  await new Promise(resolve => fakeUp.listen(0, '127.0.0.1', resolve));
  const upBase = `http://127.0.0.1:${fakeUp.address().port}`;
  try {
    // The checker fixture: a data repo with upstreams.json, a skill lock and a bun.lock,
    // served as a git remote through the same file:// GH fixture the imports use.
    const upRepo = join(tmp, 'gh', 'demo', 'updates');
    mkdirSync(join(upRepo, 'user', 'agents'), { recursive: true });
    mkdirSync(join(upRepo, 'user', 'omp', 'plugins'), { recursive: true });
    writeFileSync(join(upRepo, 'rel-rule.md'), '---\ndescription: rel rule\n---\nbody\n');
    writeFileSync(join(upRepo, 'Dockerfile'), 'ARG OTHER_KEY=1\nFROM --platform=linux/amd64 fake/base:1.0.0 AS build\nFROM ghcr.io/fake/other:2.3.3-alpine\n');
    writeFileSync(join(upRepo, 'upstreams.json'), JSON.stringify({ _doc: 'x', own: [], items: [
      { name: 'rel-demo', kind: 'rule-set', origin: 'https://github.com/fake/rel', check: { type: 'github-release', tagPrefix: 'v', tagSuffix: '-rel' }, version: '1.5.0', paths: ['rel-rule.md'] },
      { name: 'pin-demo', kind: 'image-pin', origin: 'https://github.com/fake/image', pin: { repo: 'demo/private', file: 'Dockerfile.worker', key: 'DEMO_IMAGE' } },
      { name: 'from-demo', kind: 'image-pin', origin: 'https://github.com/fake/other', pin: { repo: 'demo/updates', file: 'Dockerfile', key: 'ghcr.io/fake/other' }, check: { type: 'npm', package: 'fake-demo-pkg' } },
      { name: 'mcp-demo', kind: 'mcp', origin: 'https://github.com/fake/mcp', check: { type: 'npm', package: 'chrome-devtools-mcp' }, pin: { repo: 'demo/updates', file: 'user/omp/agent/mcp.json', key: 'chrome-devtools-mcp@' } },
      { name: 'pypi-demo', kind: 'mcp', origin: 'https://github.com/fake/pypi-mcp', check: { type: 'pypi', package: 'fake-pypi-pkg' }, pin: { repo: 'demo/updates', file: 'user/omp/agent/mcp.json', key: 'fake-pypi-pkg' } },
      { name: 'miss-demo', kind: 'image-pin', origin: 'https://github.com/fake/miss', pin: { repo: 'demo/updates', file: 'Dockerfile', key: 'MISSING_PIN' } },
      { name: 'gap-demo', kind: 'skill', origin: 'https://github.com/fake/gap', check: { type: 'github-path', branch: 'main' } },
      { name: 'node-demo', kind: 'mcp', origin: 'https://github.com/fake/node-mcp', version: '22.1.0', check: { type: 'node-dist', major: 22 } },
      { name: 'cft-demo', kind: 'image-pin', origin: 'https://github.com/fake/chrome', version: '150.0.0.0', check: { type: 'chrome-for-testing', channel: 'Stable' } },
      { name: 'managed-demo', kind: 'rule-set', origin: 'https://github.com/fake/managed', version: '0.0.1', managedBy: 'alate sync', paths: [] },
      { name: 'stale-skill', kind: 'skill', origin: 'https://github.com/fake/skills' },
    ] }));
    writeFileSync(join(upRepo, 'user', 'agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills: {
      'stale-skill': { sourceUrl: 'https://github.com/fake/skills.git', skillPath: 'skills/x/stale-skill/SKILL.md', skillFolderHash: SHA.staleLock },
      'current-skill': { sourceUrl: 'https://github.com/fake/skills.git', skillPath: 'skills/x/current-skill/SKILL.md', skillFolderHash: SHA.curTree },
      'fresh-skill': { sourceUrl: 'https://github.com/fake/skills.git', skillPath: 'skills/x/fresh-skill/SKILL.md', skillFolderHash: SHA.freshLock },
      'gone-skill': { sourceUrl: 'https://github.com/fake/skills.git', skillPath: 'skills/x/gone-skill/SKILL.md', skillFolderHash: SHA.goneLock },
    } }));
    // Real bun.lock is JSONC: comments and trailing commas.
    writeFileSync(join(upRepo, 'user', 'omp', 'plugins', 'bun.lock'), `{
  // bun lock fixture: comments and trailing commas are legal JSONC
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "omp-plugins", "dependencies": {
    "context-mode": "^1.0.5",
    "caveman-installer": "github:JuliusBrussee/caveman",
    "@xynogen/pix-optimizer": "npm:@xynogen/pix-optimizer",
    "@xynogen/pix-skills": "npm:@xynogen/pix-skills@^0.8",
    "gitpin": "git+https://github.com/fake/gitpin.git",
  } } },
  "packages": {
    "context-mode": ["context-mode@1.0.9", "", {}],
    "caveman-installer": ["caveman-installer@github:JuliusBrussee/caveman#cafebabe", "", {}],
    "@xynogen/pix-optimizer": ["@xynogen/pix-optimizer@1.2.0", "", {}],
    "@xynogen/pix-skills": ["@xynogen/pix-skills@0.8.5", "", {}],
    "gitpin": ["gitpin@git+https://github.com/fake/gitpin.git#beefcafe", "", {}],
  },
}
`);
    writeFileSync(join(upRepo, 'user', 'omp', 'plugins', 'package.json'), JSON.stringify({ dependencies: { 'context-mode': '^1.0.5', 'caveman-installer': 'github:JuliusBrussee/caveman', '@xynogen/pix-optimizer': 'npm:@xynogen/pix-optimizer', '@xynogen/pix-skills': 'npm:@xynogen/pix-skills@^0.8' } }));
    // The real mcp.json shape: the pinned version rides an npx args token.
    mkdirSync(join(upRepo, 'user', 'omp', 'agent'), { recursive: true });
    writeFileSync(join(upRepo, 'user', 'omp', 'agent', 'mcp.json'), JSON.stringify({ mcpServers: { 'chrome-devtools-mcp': { command: 'cmd', args: ['/c', 'npx', '-y', 'chrome-devtools-mcp@1.10.1', '--no-usage-statistics'] }, 'fake-pypi-mcp': { command: 'uvx', args: ['fake-pypi-pkg==1.3'] } } }));
    assert.equal(git(['init', upRepo]).status, 0);
    assert.equal(git(['-C', upRepo, 'add', '-A']).status, 0);
    assert.equal(git(['-C', upRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'updates fixture']).status, 0);

    // A dedicated server: fresh db and config, one-second checker ticks, upstream bases at the fake.
    await new Promise(resolve => { child.once('close', resolve); child.kill(); });
    const tmpBin = join(tmp, 'bin');
    mkdirSync(tmpBin, { recursive: true });
    writeFileSync(join(tmpBin, 'bun'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // offline stand-in so provisioning never installs real plugins
    if (process.platform === 'win32' && spawnSync('bun', ['--version'], { encoding: 'utf8' }).status === 0) {
      // Windows cannot resolve the extension-less shim: a real bun on PATH would install
      // plugins for real. Compile a no-op bun.exe from bun itself (offline) to keep the stand-in.
      writeFileSync(join(tmpBin, 'exit0.js'), 'process.exit(0)\n');
      const compiled = spawnSync('bun', ['build', '--compile', join(tmpBin, 'exit0.js'), '--outfile', join(tmpBin, 'bun.exe')], { encoding: 'utf8' });
      assert.equal(compiled.status, 0, `bun.exe stand-in compile failed: ${compiled.stderr}`);
    }
    const upConfig = join(tmp, 'server-config-updates.json');
    const upDb = join(tmp, 'state-updates.db');
    child = spawnServer(['--port', '0', '--config', upConfig, '--db', upDb, '--update-interval', '1'], {
      ...serverEnv, PATH: `${tmpBin}${delimiter}${serverEnv.PATH ?? ''}`,
      ALATE_TEST_GITHUB_API_BASE: `${upBase}/gh`, ALATE_TEST_NPM_BASE: `${upBase}/npm`,
      ALATE_TEST_NODE_DIST_BASE: `${upBase}/dist`, ALATE_TEST_CFT_BASE: `${upBase}/cft`,
      ALATE_TEST_PYPI_BASE: `${upBase}`,
    });
    let apiKeyUp = '';
    base = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', chunk => {
        buf += chunk;
        const k = /alate API key: (\S+)\n/.exec(buf);
        const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
        if (k) apiKeyUp = k[1];
        if (k && l) resolve(l[1]);
      });
      child.once('exit', code => reject(new Error(`updates server exited early (${code})`)));
      setTimeout(() => reject(new Error(`updates server did not start; got: ${buf}`)), 10_000).unref();
    });
    apiKey = apiKeyUp; // the shared get/postJson helpers follow the active instance
    const authed = path => fetch(new URL(path, base), { headers: { Authorization: `Bearer ${apiKey}` } });

    // Contract: /api/updates is Bearer-only, empty before any snapshot, /health pending false.
    assert.equal((await get('/api/updates', false)).status, 401, 'updates need the bearer key');
    assert.equal((await fetch(new URL('/api/updates', base), { headers: { Authorization: 'Bearer wrong-key' } })).status, 401);
    assert.equal((await post('/api/updates', '')).status, 405, 'known route refuses other methods');
    assert.deepEqual(await (await authed('/api/updates')).json(), { checkedAt: null, updates: [] });
    let health = await (await get('/health')).json();
    assert.equal(health.pending, false, 'nothing imported, nothing pending');

    // Store the GitHub key, import the checker fixture as a repo source, wait for all rows.
    assert.equal((await postJson('/api/settings', { token: 'updates-gh-token-3f9' })).status, 200);
    r = await postImport(JSON.stringify({ source: 'https://github.com/demo/updates.git', kind: 'repo' }));
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    // GET /api/updates serves only records the board accepts; /api/state keeps all 18.
    // Capture both views in the same poll that sees them: a bare refetch could read a
    // later tick that carried a lock-lost row forward.
    let stateRows, providerRows;
    await waitFor(async () => {
      const state = (await (await get('/api/state')).json()).updates;
      providerRows = (await (await authed('/api/updates')).json()).updates;
      if (state?.updates?.length !== 18 + shipped.length || providerRows?.length !== 8 + shipped.length) return false;
      stateRows = Object.fromEntries(state.updates.map(u => [u.name, u]));
      return true;
    }, 20_000);
    const rows = Object.fromEntries(providerRows.map(u => [u.name, u]));
    assert.deepEqual(Object.keys(stateRows).filter(n => !rows[n]).sort(),
      ['@xynogen/pix-optimizer', '@xynogen/pix-skills', 'cft-demo', 'context-mode', 'gap-demo', 'managed-demo', 'miss-demo', 'node-demo', 'pin-demo', 'rel-demo'],
      'the provider list omits exactly the records the board would drop');
    assert.ok(providerRows.every(isValidUpdateRecord), 'every served record passes the board shape');

    // github-release: tag prefix/suffix stripped, drafts and prereleases skipped, age gate on published_at.
    const rel = stateRows['rel-demo'];
    assert.equal(rel.current, '1.5.0');
    assert.equal(rel.latest, '2.0.0', 'drafts and prereleases never become latest');
    assert.equal(rel.target, '2.0.0', 'the fresh v1.9.0 does not qualify yet');
    assert.equal(rel.publishedAt, T.rel30, JSON.stringify(rel));
    assert.equal(rel.qualifiesAt, plusDays(T.rel30, 7));
    assert.equal(rel.notesUrl, 'https://github.com/fake/rel/releases/v2.0.0');
    assert.equal(rel.id, 'rel-demo@2.0.0');
    assert.equal(rel.repo, null);
    assert.deepEqual(rel.pin, null);
    assert.equal(rel.error ?? null, null);

    // A pin in another repo is read through the contents API: ARG wins over FROM, suffix stripped.
    const pin = stateRows['pin-demo'];
    assert.equal(pin.current, '1.2.2');
    assert.equal(pin.repo, 'demo/private');
    assert.deepEqual(pin.pin, { file: 'Dockerfile.worker', key: 'DEMO_IMAGE' });
    assert.equal(pin.latest, null);
    assert.equal(pin.target, null);
    assert.equal(pin.id, 'pin-demo@latest');

    // A data-repo pin read from the snapshot: the key names the image, so the decoy first
    // FROM stays out; the npm check runs on check.package (stable only).
    const from = rows['from-demo'];
    assert.equal(from.current, '2.3.3', 'FROM tag with the -alpine suffix stripped');
    assert.equal(from.repo, 'demo/updates', 'data-repo pins report the configured data repo');
    assert.equal(from.latest, '3.0.0', '3.1.0-beta is not stable');
    assert.equal(from.target, '3.0.0', '2.9.0 is too fresh to qualify');
    assert.equal(from.publishedAt, T.npm20);

    // A pin key that matches nothing in the file is an error row, never a false update.
    const miss = stateRows['miss-demo'];
    assert.match(miss.error ?? '', /pin MISSING_PIN not found in Dockerfile/);
    assert.equal(miss.current, null);
    assert.equal(miss.latest, null);
    assert.equal(miss.target, null);

    // An `@`-prefix key reads the version from a `<package>@<version>` token (mcp.json args).
    const mcp = rows['mcp-demo'];
    assert.equal(mcp.current, '1.10.1', 'the pinned version, not a false update');
    assert.equal(mcp.latest, '1.11.0');
    assert.equal(mcp.target, '1.11.0');
    assert.deepEqual(mcp.pin, { file: 'user/omp/agent/mcp.json', key: 'chrome-devtools-mcp@' });

    // A plain key reads the version from a `<package>==<version>` token (a pinned Python
    // MCP server); the pypi check mirrors the npm stable pick over the releases map.
    const pypi = rows['pypi-demo'];
    assert.equal(pypi.current, '1.3', 'the pinned version from the mcp.json args token');
    assert.equal(pypi.latest, '1.3.1', 'release segments compare before the post number; the flat-key comparator ranks 1.3.post1 and 1.3.1 equal and the stable sort then picks the insertion-order-first 1.3.post1, which is wrong');
    assert.equal(pypi.target, '1.3.1', '1.3.post1 ranks below 1.3.1 and is the only stable release above current 1.3');
    assert.equal(pypi.publishedAt, T.npm20);
    assert.equal(pypi.notesUrl, 'https://pypi.org/project/fake-pypi-pkg');
    assert.deepEqual(pypi.pin, { file: 'user/omp/agent/mcp.json', key: 'fake-pypi-pkg' });

    // No pin and no lock entry: the check still runs with an unknown current.
    const gap = stateRows['gap-demo'];
    assert.equal(gap.current, null);
    assert.equal(gap.latest, SHA.gapHead);
    assert.equal(gap.target, null, 'a first-seen head never qualifies, whatever its commit date claims');
    assert.ok(Math.abs(Date.parse(gap.publishedAt) - Date.now()) < 60_000, 'publishedAt is the first-seen moment, not the commit date');

    // node-dist within the configured major only.
    const node = stateRows['node-demo'];
    assert.equal(node.current, '22.1.0');
    assert.equal(node.latest, '22.20.0', 'other majors and rc builds stay out');
    assert.equal(node.target, '22.20.0');
    assert.equal(node.publishedAt, T.node10);

    // chrome-for-testing has no publish time: the first-seen moment gates the target.
    const cft = stateRows['cft-demo'];
    assert.equal(cft.latest, '154.0.8037.92');
    assert.equal(cft.target, null, 'first seen moments ago, not qualified yet');
    assert.ok(Math.abs(Date.parse(cft.publishedAt) - Date.now()) < 60_000);
    assert.equal(cft.qualifiesAt, plusDays(cft.publishedAt, 7));

    // managedBy rows are recorded, never targeted.
    const managed = stateRows['managed-demo'];
    assert.equal(managed.managedBy, 'alate sync');
    assert.equal(managed.target, null);
    assert.equal(managed.latest, null);

    // Skills: tree-hash compare decides outdated, the head qualifies only once its
    // first-seen record is a week old; the commit date is never trusted.
    const stale = rows['stale-skill'];
    assert.equal(stale.current, SHA.staleLock);
    assert.equal(stale.latest, SHA.staleHead);
    assert.equal(stale.target, null, 'first seen this run: the soak starts now');
    assert.equal(stale.repo, 'demo/updates');
    assert.deepEqual(stale.pin, { file: 'user/agents/.skill-lock.json', key: 'stale-skill' });
    assert.equal(stale.origin, 'https://github.com/fake/skills', 'origin merges from the upstreams item');
    assert.ok(Math.abs(Date.parse(stale.publishedAt) - Date.now()) < 60_000, 'publishedAt is the first-seen moment, not the commit date');
    const fresh = rows['fresh-skill'];
    assert.equal(fresh.latest, SHA.freshHead);
    assert.equal(fresh.target, null, 'the skills CLI clones a branch, so a fresh head never qualifies');
    assert.equal(fresh.current, SHA.freshLock, 'a mismatched tree keeps the tree sha');
    assert.notEqual(fresh.current, fresh.latest, 'a stale tree never reads as current');
    const cur = rows['current-skill'];
    assert.equal(cur.target, null, 'a lock hash equal to the head tree is up to date');
    assert.equal(cur.latest, SHA.curHead);
    assert.equal(cur.current, SHA.curHead, 'current equals latest when the installed tree equals the head tree');
    // A skill deleted upstream is a notification row, never an update: no age gate on the news.
    const gone = rows['gone-skill'];
    assert.equal(gone.removed, true);
    assert.equal(gone.target, null);
    assert.equal(gone.current, SHA.goneLock);
    assert.equal(gone.latest, SHA.goneHead);
    assert.equal(gone.error ?? null, null);
    assert.equal(gone.id, `gone-skill@${SHA.goneHead}`);

    // Shipped Ottr skills: one row per vendored folder beside the lock rows, current is the pinned commit and
    // the fake head equals it, so no row reports a target.
    for (const p of shipped) {
      const sh = rows[p.name];
      assert.deepEqual([sh.current, sh.latest, sh.target], [SHIPPED_PIN.commit, SHIPPED_PIN.commit, null], JSON.stringify(sh));
      assert.deepEqual(sh.pin, { file: 'lib/shipped.mjs', key: p.name });
      assert.equal(sh.repo, SHIPPED_REPO);
      assert.equal(sh.origin, `${SHIPPED_PIN.source}/tree/${SHIPPED_PIN.commit}/${p.path}`);
      // image-pin, not skill: the card generator must route a shipped pin into this repo's
      // documented re-pin steps, never the skills CLI.
      assert.equal(sh.kind, 'image-pin');
      assert.equal(isValidUpdateRecord(sh), true, 'the shipped update record passes the board shape');
    }

    // Plugins from bun.lock: npm packages get the registry check, git ones the release tags.
    const ctx = stateRows['context-mode'];
    assert.deepEqual(ctx.pin, { file: 'user/omp/plugins/bun.lock', key: 'context-mode' });
    assert.equal(ctx.current, '1.0.9');
    assert.equal(ctx.latest, '1.1.0', '2.0.0-alpha is not stable');
    assert.equal(ctx.target, '1.1.0');
    const cav = rows['caveman-installer'];
    assert.equal(cav.current, 'v4.0.0', 'the locked short commit matched to its release tag');
    assert.equal(cav.latest, 'v4.0.1', 'the bin-v stream stays out of the picked v stream');
    assert.equal(cav.target, 'v4.0.1', 'a week-old newer release qualifies');
    assert.equal(cav.publishedAt, T.cav30);
    assert.equal(cav.notesUrl, 'https://github.com/JuliusBrussee/caveman/releases/v4.0.1');
    assert.equal(cav.origin, 'https://github.com/JuliusBrussee/caveman');
    assert.equal(cav.id, 'caveman-installer@v4.0.1');

    // npm: specs are npm checks on the named package, locked version as current.
    const pix = stateRows['@xynogen/pix-optimizer'];
    assert.equal(pix.current, '1.2.0');
    assert.equal(pix.latest, '1.3.0');
    assert.equal(pix.target, '1.3.0');
    assert.deepEqual(pix.pin, { file: 'user/omp/plugins/bun.lock', key: '@xynogen/pix-optimizer' });
    const pix2 = stateRows['@xynogen/pix-skills'];
    assert.equal(pix2.current, '0.8.5', 'the range in npm:<package>@<range> is ignored');
    assert.equal(pix2.latest, '0.8.5');
    assert.equal(pix2.target, null);

    // The dashboard payload carries the same rows on /api/state.
    const state = await (await get('/api/state')).json();
    assert.equal(state.updates.updates.length, 18 + shipped.length);
    assert.equal(typeof state.updates.checkedAt, 'string');

    // The stored GitHub key goes to GitHub endpoints only, never to npm, node or cft.
    const ghAuth = authSeen.filter(a => a.prefix === 'gh' && a.authorization);
    assert.ok(ghAuth.length > 0, 'the checker authenticated against GitHub');
    assert.ok(ghAuth.every(a => a.authorization === 'Bearer updates-gh-token-3f9'));
    assert.deepEqual(authSeen.filter(a => a.prefix !== 'gh' && a.authorization), [], 'the GitHub key never travels to npm, node or cft');

    // A failed foreign-host import must silence the token too: the clone throws before
    // any source host is stored, so the checker would otherwise keep riding the stored
    // PAT to github.com from the older github.com source, the boot check and the timer.
    {
      // Stage the race that flaked under load: hold an update pass at the rel request
      // until the test releases it, so it is still pending when the failed import lands.
      // That pass read the older github.com source before the import, so its remaining
      // requests still ride the token after the release (the four stale Bearer entries
      // of the ALAT-150 chain failure). The window below must exclude them.
      holdRel = true;
      const held = postJson('/api/updates/check', {}, true);
      await waitFor(() => releaseRel !== null, 10_000);
      r = await postImport(JSON.stringify({ source: 'https://acme.ghe.com/demo/missing.git', kind: 'repo' }));
      assert.equal(r.status, 400);
      assert.equal(JSON.parse(readFileSync(upConfig, 'utf8')).tokenHost, 'acme.ghe.com', 'the attempted foreign host is persisted');
      holdRel = false;
      releaseRel();
      releaseRel = null;
      // Drain once: the held pass, the one-second update timer or an earlier trigger can
      // leave a pass that started before the failed import in flight. The single-flight
      // POST joins it and returns only after it ends, so the window below counts only
      // passes that started after the failed import was persisted. Without this drain
      // the window opens while the held pass still runs and its tail fails the check.
      r = await postJson('/api/updates/check', {}, true);
      assert.equal(r.status, 200);
      const before = authSeen.length;
      r = await postJson('/api/updates/check', {}, true);
      assert.equal(r.status, 200);
      const delta = authSeen.slice(before);
      assert.ok(delta.some(a => a.prefix === 'gh'), 'the check after a failed foreign import still reached the GitHub fake');
      assert.deepEqual(delta.filter(a => a.prefix === 'gh' && a.authorization), [], 'a failed foreign-host import silences the stored token');
      assert.equal((await held).status, 200);
    }

    // The documented Enterprise import: a <host>/owner/name source with ALATE_GITHUB_HOST
    // unset and a token stored for that host. The token belongs to the source host, so
    // every update check that starts after the import must reach github.com with no
    // Authorization header. Import first, then drain once: one-second checker ticks mean
    // a run holding the older github.com source can still be in flight, and the drain
    // retires it before the window opens.
    {
      r = await postImport(JSON.stringify({ source: 'https://acme.ghe.com/demo/updates.git' }));
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      r = await postJson('/api/updates/check', {}, true);
      assert.equal(r.status, 200);
      const before = authSeen.length;
      r = await postJson('/api/updates/check', {}, true);
      assert.equal(r.status, 200);
      const delta = authSeen.slice(before);
      assert.ok(delta.some(a => a.prefix === 'gh'), 'the foreign-source check still reached the GitHub fake');
      assert.deepEqual(delta.filter(a => a.prefix === 'gh' && a.authorization), [], 'a foreign source host sends no token to github.com');
      r = await postImport(JSON.stringify({ source: 'https://github.com/demo/updates.git' }));
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
    }

    // Backdate the first-seen records: the cft version and the skill head now clear the age gate.
    await retryOnLocked(() => {
      const seen = new DatabaseSync(upDb);
      seen.prepare("UPDATE update_seen SET seenAt = ? WHERE key LIKE 'item:cft-demo|%' OR key = ?")
        .run(T.seen8, `skill:stale-skill|${SHA.staleHead}`);
      seen.close();
    });
    r = await postImport(JSON.stringify({ source: 'https://github.com/demo/updates.git' }));
    assert.equal(r.status, 200);
    // Both rows are recomputed by the same checker tick, but a tick can abort mid-run on a
    // transient database lock, so one row lands qualified while the other still carries its
    // pre-backdate values; the next tick repairs it. Wait for both qualified rows in one
    // committed snapshot, then assert on it: bare refetches could read a later tick that
    // regressed the carried row again. cft-demo is an unpinned item, so the provider list
    // omits it; read both rows on /api/state.
    let soaked;
    await waitFor(async () => {
      const updates = (await (await get('/api/state')).json()).updates.updates;
      const cft2 = updates?.find(u => u.name === 'cft-demo');
      const stale2 = updates?.find(u => u.name === 'stale-skill');
      if (cft2?.target !== '154.0.8037.92' || stale2?.target !== SHA.staleHead) return false;
      soaked = { cft2, stale2 };
      return true;
    }, 20_000);
    assert.equal(soaked.cft2.target, '154.0.8037.92');
    assert.equal(soaked.cft2.publishedAt, T.seen8);
    assert.equal(soaked.cft2.qualifiesAt, plusDays(T.seen8, 7));
    assert.equal(soaked.stale2.target, SHA.staleHead, 'the soaked skill head qualifies');
    assert.equal(soaked.stale2.publishedAt, T.seen8);

    // A failed check keeps the last result and records the error for the dashboard.
    relFails = true;
    r = await postImport(JSON.stringify({ source: 'https://github.com/demo/updates.git' }));
    assert.equal(r.status, 200);
    let rel2;
    await waitFor(async () => {
      // rel-demo has no pin, so the provider list omits it; read the carried row on /api/state.
      rel2 = (await (await get('/api/state')).json()).updates.updates?.find(x => x.name === 'rel-demo');
      return rel2 && /HTTP 500/.test(rel2.error ?? '');
    }, 20_000);
    assert.equal(rel2.latest, '2.0.0', 'a failed check keeps the last result');
    assert.equal(rel2.target, '2.0.0');
    assert.ok(rel2.checkedAt > rel.checkedAt, 'the carried row reports the fresh checkedAt');
    relFails = false;

    // pending: an imported snapshot that never provisioned is pending until provision records its HEAD.
    health = await (await get('/health')).json();
    assert.equal(health.pending, true, 'imported but never provisioned');
    assert.equal(health.update.behind, false);
    r = await postJson('/provision', {}, true);
    assert.equal(r.status, 200);
    const prov = await r.json();
    assert.equal(prov.ok, true, JSON.stringify(prov.results?.map(x => [x.script, x.code, x.output.slice(-400)])));
    health = await (await get('/health')).json();
    assert.equal(health.pending, false, 'provisioning records the stored snapshot commit');
    assert.equal(health.update.behind, false);

    // 78b. Snapshot-change and provision triggers: a changed snapshot re-runs the
    // check ahead of the 24 h timer, and POST /api/updates/check starts one now.
    // Dedicated server: one-second dash ticks so the auto-update refresh fires,
    // an hour-long update interval so the timer can never be the cause.
    await stopServer(child);
    const upd2 = join(tmp, 'gh', 'demo', 'upd2'); // bare remote: editor pushes need it
    const upd2Seed = join(tmp, 'upd2-seed');
    const upd2Work = join(tmp, 'upd2-work');
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', upd2]).status, 0);
    assert.equal(git(['clone', '-q', upRepo, upd2Seed]).status, 0);
    git(['-C', upd2Seed, 'config', 'user.name', 't']);
    git(['-C', upd2Seed, 'config', 'user.email', 't@t']);
    // This data repo is demo/upd2: its in-repo pins must name the same repo, or the
    // checker reads them through the contents API and the rows turn into error rows.
    const upd2Items = JSON.parse(readFileSync(join(upd2Seed, 'upstreams.json'), 'utf8'));
    for (const it of upd2Items.items) if (it.pin && it.pin.repo === 'demo/updates') it.pin.repo = 'demo/upd2';
    writeFileSync(join(upd2Seed, 'upstreams.json'), JSON.stringify(upd2Items));
    assert.equal(git(['-C', upd2Seed, 'add', '-A']).status, 0);
    assert.equal(git(['-C', upd2Seed, 'commit', '-qm', 'test: name the pins after this repo']).status, 0);
    assert.equal(git(['-C', upd2Seed, 'push', '-q', upd2, 'HEAD:main']).status, 0);
    const upConfig2 = join(tmp, 'server-config-updates2.json');
    const upDb2 = join(tmp, 'state-updates2.db');
    child2 = spawnServer(['--port', '0', '--config', upConfig2, '--db', upDb2, '--interval', '1', '--update-interval', '3600'], {
      ...serverEnv, PATH: `${tmpBin}${delimiter}${serverEnv.PATH ?? ''}`,
      ALATE_TEST_GITHUB_API_BASE: `${upBase}/gh`, ALATE_TEST_NPM_BASE: `${upBase}/npm`,
      ALATE_TEST_NODE_DIST_BASE: `${upBase}/dist`, ALATE_TEST_CFT_BASE: `${upBase}/cft`,
      ALATE_TEST_PYPI_BASE: `${upBase}`,
    });
    let apiKey2 = '';
    base = await new Promise((resolve, reject) => {
      let buf = '';
      child2.stdout.on('data', chunk => {
        buf += chunk;
        const k = /alate API key: (\S+)\n/.exec(buf);
        const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
        if (k) apiKey2 = k[1];
        if (k && l) resolve(l[1]);
      });
      child2.once('exit', code => reject(new Error(`trigger server exited early (${code})`)));
      setTimeout(() => reject(new Error(`trigger server did not start; got: ${buf}`)), 10_000).unref();
    });
    apiKey = apiKey2; // the shared get/postJson helpers follow the active instance
    const putFile = b => fetch(new URL('/api/file', base), { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify(b) });
    const updatesBody = async () => (await (await authed('/api/updates')).json());
    const boardNames = list => list.filter(u => u.current !== u.latest && u.current !== u.target).map(u => u.name);

    assert.equal((await postJson('/api/settings', { token: 'updates-gh-token-3f9' })).status, 200);
    assert.equal((await postJson('/api/settings', { autoUpdate: true })).status, 200, 'auto-update refresh drives the selectSource trigger');
    r = await postImport(JSON.stringify({ source: 'https://github.com/demo/upd2.git', kind: 'repo' }));
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    // Same split as the first server: /api/state keeps all rows, the provider serves the
    // board-valid ones; both lists grow by the shipped-skill rows.
    const allRows = async () => (await (await get('/api/state')).json()).updates.updates;
    await waitFor(async () => (await allRows()).length === 18 + shipped.length, 20_000);
    await waitFor(async () => (await updatesBody()).updates.length === 8 + shipped.length, 20_000);
    assert.ok((await updatesBody()).updates.every(isValidUpdateRecord), 'every served record passes the board shape');
    let rows2 = await updatesBody();
    const from0 = rows2.updates.find(u => u.name === 'from-demo');
    assert.equal(from0.current, '2.3.3');
    assert.equal(from0.latest, '3.0.0', 'the pin target is already qualified in this fixture');
    assert.ok(boardNames(rows2.updates).includes('from-demo'), 'the row is an available update before the pin moves');

    // Editor path: PUT /api/file moves the pin to its target; the row follows at once.
    const pinFile = await (await get('/api/file?path=Dockerfile')).json();
    assert.equal(pinFile.binary, false);
    const moved = pinFile.content.replace('ghcr.io/fake/other:2.3.3-alpine', 'ghcr.io/fake/other:3.0.0-alpine');
    assert.notEqual(moved, pinFile.content, 'the pinned FROM line is in the fixture');
    r = await putFile({ path: 'Dockerfile', content: moved, base: pinFile.hash, message: 'test: pin fake/other at 3.0.0' });
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    await waitFor(async () => (await updatesBody()).updates.find(u => u.name === 'from-demo')?.current === '3.0.0', 20_000);
    rows2 = await updatesBody();
    assert.ok(rows2.checkedAt > from0.checkedAt, 'the check re-ran without the 24 h timer');
    assert.ok(!boardNames(rows2.updates).includes('from-demo'), 'the applied pin left the board list at once');

    // Auto-update refresh path: a pushed commit moves the pin back; the dash tick
    // re-imports it and the check follows.
    const checkedAtEdit = rows2.checkedAt;
    assert.equal(git(['clone', '-q', upd2, upd2Work]).status, 0);
    git(['-C', upd2Work, 'config', 'user.name', 't']);
    git(['-C', upd2Work, 'config', 'user.email', 't@t']);
    writeFileSync(join(upd2Work, 'Dockerfile'), 'ARG OTHER_KEY=1\nFROM --platform=linux/amd64 fake/base:1.0.0 AS build\nFROM ghcr.io/fake/other:2.3.3-alpine\n');
    assert.equal(git(['-C', upd2Work, 'add', '-A']).status, 0);
    assert.equal(git(['-C', upd2Work, 'commit', '-qm', 'test: pin fake/other back at 2.3.3']).status, 0);
    assert.equal(git(['-C', upd2Work, 'push', '-q', upd2, 'HEAD:main']).status, 0);
    await waitFor(async () => (await updatesBody()).updates.find(u => u.name === 'from-demo')?.current === '2.3.3', 20_000);
    rows2 = await updatesBody();
    assert.ok(rows2.checkedAt > checkedAtEdit, 'the auto-update refresh re-ran the check');

    // Provision path: provisioning re-runs the check so an applied update leaves at once.
    const checkedAtRefresh = rows2.checkedAt;
    r = await postJson('/provision', {});
    assert.equal(r.status, 200);
    const prov2 = await r.json();
    assert.equal(prov2.ok, true, JSON.stringify(prov2.results?.map(x => [x.script, x.code, x.output.slice(-300)])));
    await waitFor(async () => (await updatesBody()).checkedAt > checkedAtRefresh, 20_000);

    // POST /api/updates/check: the board's refresh can start a check now. Same
    // Bearer rule as GET /api/updates; overlapping POSTs join one run (single flight).
    assert.equal((await fetch(new URL('/api/updates/check', base), { method: 'POST' })).status, 401, 'check needs the bearer key');
    assert.equal((await fetch(new URL('/api/updates/check', base), { method: 'POST', headers: { Authorization: 'Bearer wrong-key' } })).status, 401);
    assert.equal((await get('/api/updates/check')).status, 405, 'known route refuses other methods');
    slowRel = true;
    const relHits = () => upHits.filter(p => p === '/gh/repos/fake/rel/releases').length;
    const hitsBefore = relHits();
    const [c1, c2] = await Promise.all([
      fetch(new URL('/api/updates/check', base), { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` } }),
      fetch(new URL('/api/updates/check', base), { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` } }),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    const checkBody = await c1.json();
    assert.ok(typeof checkBody.checkedAt === 'string' && Array.isArray(checkBody.updates), 'the route serves the fresh list');
    assert.ok(checkBody.checkedAt > checkedAtRefresh, 'the route ran a check now');
    assert.equal(relHits() - hitsBefore, 1, 'overlapping checks joined one run');
    slowRel = false;

    // A snapshot change during a running check is not lost: the check held at the
    // fake read the older snapshot, and exactly one more check follows it.
    holdNpm = true;
    const heldCheck = fetch(new URL('/api/updates/check', base), { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` } });
    await waitFor(async () => releaseNpm !== null, 10_000); // the check is stalled at the held npm request
    const hitsAtHold = relHits();
    const pinFile2 = await (await get('/api/file?path=Dockerfile')).json();
    const moved2 = pinFile2.content.replace('ghcr.io/fake/other:2.3.3-alpine', 'ghcr.io/fake/other:3.0.0-alpine');
    r = await putFile({ path: 'Dockerfile', content: moved2, base: pinFile2.hash, message: 'test: move the pin during a running check' });
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    holdNpm = false;
    releaseNpm();
    releaseNpm = null;
    await heldCheck;
    assert.equal(relHits() - hitsAtHold, 2, 'the edit during a running check queues exactly one more check');
    await waitFor(async () => (await updatesBody()).updates.find(u => u.name === 'from-demo')?.current === '3.0.0', 20_000);
    assert.ok(!boardNames((await updatesBody()).updates).includes('from-demo'), 'the late pin move still left the board list at once');

    // Path source: the editor trigger needs no repo. The checker reads the stored
    // snapshot for path sources too, so a committed edit — even one whose push
    // fails after the re-import — re-runs the check ahead of the 24 h timer.
    const pathRepo = join(tmp, 'path-updates');
    cpSync(upRepo, pathRepo, { recursive: true });
    // A path source's data repo is its directory: a pin naming any other repo would
    // go to the contents API (the fake serves no demo/updates route), so the copied
    // pins read the snapshot itself.
    const pathItems = JSON.parse(readFileSync(join(pathRepo, 'upstreams.json'), 'utf8'));
    for (const it of pathItems.items) if (it.pin && it.pin.repo === 'demo/updates') it.pin.repo = '';
    writeFileSync(join(pathRepo, 'upstreams.json'), JSON.stringify(pathItems));
    r = await postImport(JSON.stringify({ source: pathRepo, kind: 'path' }));
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    // Path rows carry repo = the source's local path, so the board filter keeps them
    // off GET /api/updates; the stored rows are read from /api/state, which keeps all.
    await waitFor(async () => (await allRows()).find(u => u.name === 'from-demo')?.current === '2.3.3', 20_000);
    const pathPin = await (await get('/api/file?path=Dockerfile')).json();
    const movedPath = pathPin.content.replace('ghcr.io/fake/other:2.3.3-alpine', 'ghcr.io/fake/other:3.0.0-alpine');
    r = await putFile({ path: 'Dockerfile', content: movedPath, base: pathPin.hash, message: 'test: path edit moves the pin' });
    assert.equal(r.status, 200);
    const pathBody = await r.json();
    assert.equal(pathBody.pushed, false);
    assert.ok(pathBody.warning.includes('no upstream'), 'the commit stayed local (no remote in the fixture)');
    await waitFor(async () => (await allRows()).find(u => u.name === 'from-demo')?.current === '3.0.0', 20_000);
    assert.equal((await allRows()).find(u => u.name === 'from-demo')?.latest, '3.0.0', 'the path edit applied the pin: current meets latest');

    // A failed push still re-imports the snapshot before the error, so the rows
    // follow even though PUT /api/file answers 502.
    const checkedAtPath = (await updatesBody()).checkedAt;
    const pathBranch = String(git(['-C', pathRepo, 'rev-parse', '--abbrev-ref', 'HEAD']).stdout ?? '').trim();
    const pathBare = join(tmp, 'path-updates-bare.git');
    assert.equal(git(['init', '-q', '--bare', '-b', pathBranch, pathBare]).status, 0);
    assert.equal(git(['-C', pathRepo, 'remote', 'add', 'origin', pathBare]).status, 0);
    assert.equal(git(['-C', pathRepo, 'push', '-q', 'origin', pathBranch]).status, 0);
    assert.equal(git(['-C', pathRepo, 'branch', `--set-upstream-to=origin/${pathBranch}`]).status, 0);
    assert.equal(git(['-C', pathRepo, 'remote', 'set-url', 'origin', join(tmp, 'no-such-alate-remote')]).status, 0);
    r = await putFile({ path: 'Dockerfile', content: pathPin.content, base: (await (await get('/api/file?path=Dockerfile')).json()).hash, message: 'test: push fails, snapshot moved' });
    assert.equal(r.status, 502, JSON.stringify(await r.json()));
    await waitFor(async () => (await allRows()).find(u => u.name === 'from-demo')?.current === '2.3.3', 20_000);
    assert.ok((await updatesBody()).checkedAt > checkedAtPath, 'the failed push still re-ran the check');
    // 78c. POST /config with repo and token in one call is the board's first setup.
    // The check it queues must authenticate with the new token at once, not with
    // whatever was stored before: selectSource queues that check before the route
    // stores the token. Fresh server: no stored token, no settings call, and an
    // hour-long update interval so only the queued check can reach the fake.
    child3 = spawnServer(['--port', '0', '--config', join(tmp, 'server-config-updates3.json'), '--db', join(tmp, 'state-updates3.db'), '--interval', '60', '--update-interval', '3600'], {
      ...serverEnv, PATH: `${tmpBin}${delimiter}${serverEnv.PATH ?? ''}`,
      ALATE_TEST_GITHUB_API_BASE: `${upBase}/gh`, ALATE_TEST_NPM_BASE: `${upBase}/npm`,
      ALATE_TEST_NODE_DIST_BASE: `${upBase}/dist`, ALATE_TEST_CFT_BASE: `${upBase}/cft`,
      ALATE_TEST_PYPI_BASE: `${upBase}`,
    });
    let apiKey3 = '';
    base = await new Promise((resolve, reject) => {
      let buf = '';
      child3.stdout.on('data', chunk => {
        buf += chunk;
        const k = /alate API key: (\S+)\n/.exec(buf);
        const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
        if (k) apiKey3 = k[1];
        if (k && l) resolve(l[1]);
      });
      child3.once('exit', code => reject(new Error(`config-route server exited early (${code})`)));
      setTimeout(() => reject(new Error(`config-route server did not start; got: ${buf}`)), 10_000).unref();
    });
    apiKey = apiKey3;
    // The server runs one check at boot (no stored token yet). With the shipped-skill
    // rows that boot check can still be in flight when POST /config lands, and a
    // single-flight join would make the queued call ride along without the new token.
    // Wait until the boot check has written its rows, so the only check that can run
    // past this point is the one the route queues.
    await waitFor(async () => {
      const s = await (await fetch(new URL('/api/state', base), { headers: { Authorization: `Bearer ${apiKey3}` } })).json();
      return s.updates?.checkedAt != null && s.updates.updates.length === shipped.length;
    }, 20_000);
    const hitsAtConfig = upHits.length;
    r = await postJson('/config', { repo: 'https://github.com/demo/upd2', token: 'config-route-token-77a' }, true);
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    // The queued check's first GitHub request (skill rows run before upstream items)
    // must already carry the token from this POST: nothing else can trigger a check
    // here, so any new gh request belongs to it.
    await waitFor(() => authSeen.slice(hitsAtConfig).some(a => a.prefix === 'gh'), 20_000);
    const firstGh = authSeen.slice(hitsAtConfig).find(a => a.prefix === 'gh');
    assert.equal(firstGh.authorization, 'Bearer config-route-token-77a',
      'the check queued by POST /config authenticates with the token from the same request');
  } finally {
    await stopServer(child);
    if (child2) await stopServer(child2);
    if (child3) await stopServer(child3);
    await new Promise(resolve => fakeUp.close(resolve));
  }

  // 7a. The stored securityFastPath setting must drive the server's own update checks.
  // The direct checker tests pass the switch as an option, so only a boot through
  // server-config.json proves the pass-through. One fixture item whose newest release
  // cites a CVE: tier A lifts the gate to 2 days with the fast path on (the default),
  // the plain 7-day gate holds with it off.
  const fastDaysAgo = n => new Date(Date.now() - n * 86_400_000).toISOString();
  const fastRepo = join(tmp, 'gh', 'demo', 'fastup');
  mkdirSync(join(fastRepo, 'user'), { recursive: true });
  writeFileSync(join(fastRepo, 'fast-rule.md'), '---\ndescription: fast rule\n---\nbody\n');
  writeFileSync(join(fastRepo, 'upstreams.json'), JSON.stringify({ own: [], items: [
    { name: 'fast-demo', kind: 'rule-set', origin: 'https://github.com/fake/fastrel', check: { type: 'github-release', tagPrefix: 'v' }, version: '1.0.0', paths: ['fast-rule.md'] },
  ] }));
  assert.equal(git(['init', fastRepo]).status, 0);
  assert.equal(git(['-C', fastRepo, 'add', '-A']).status, 0);
  assert.equal(git(['-C', fastRepo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'fast fixture']).status, 0);
  const fastPublished = fastDaysAgo(4); // tier A qualifies at +2d, the plain gate only at +7d
  const fastApi = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/gh/repos/fake/fastrel/releases') {
      return reply(200, [
        { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: fastPublished, html_url: 'https://github.com/fake/fastrel/releases/v2.0.0', body: 'security fix for CVE-2026-6001' },
        { tag_name: 'v1.5.0', draft: false, prerelease: false, published_at: fastDaysAgo(5), html_url: 'https://github.com/fake/fastrel/releases/v1.5.0' },
      ]);
    }
    reply(404, { message: `no such fast fixture: ${req.url}` }); // the OSV probe fails closed to tier A
  });
  await new Promise(resolve => fastApi.listen(0, '127.0.0.1', resolve));
  const fastUp = `http://127.0.0.1:${fastApi.address().port}`;
  try {
    const fastRow = async () => {
      // fast-demo is an unpinned item: the provider list omits it, the state view keeps it.
      const u = (await (await get('/api/state')).json()).updates.updates.find(x => x.name === 'fast-demo');
      assert.ok(u, 'the fast-demo row exists');
      return u;
    };
    const bootFast = async configName => {
      const config = join(tmp, `server-config-${configName}.json`);
      // The stored setting is the thing under test: off writes the key, on stores a
      // config without it so the default applies.
      writeFileSync(config, JSON.stringify(configName === 'fast-off' ? { securityFastPath: false } : {}));
      child = spawnServer(['--port', '0', '--config', config, '--db', join(tmp, 'state-fast.db'), '--update-interval', '1'], {
        ...serverEnv, ALATE_TEST_GITHUB_API_BASE: `${fastUp}/gh`, ALATE_TEST_OSV_BASE: `${fastUp}/osv`,
      });
      base = await new Promise((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (k) apiKey = k[1];
          if (k && l) resolve(l[1]);
        });
        child.once('exit', code => reject(new Error(`fast-path server exited early (${code})`)));
        setTimeout(() => reject(new Error(`fast-path server did not start; got: ${buf}`)), 10_000).unref();
      });
    };
    const stopFast = () => new Promise(resolve => { child.once('close', resolve); child.kill(); });

    // securityFastPath: false stored in the config: the cited CVE lifts nothing.
    await bootFast('fast-off');
    assert.equal((await postJson('/api/settings', { token: 'fast-gh-token-4c1' })).status, 200);
    assert.equal((await postImport(JSON.stringify({ source: 'https://github.com/demo/fastup.git', kind: 'repo' }))).status, 200);
    await waitFor(async () => (await (await get('/api/state')).json()).updates.updates.length === 1 + shipped.length, 20_000);
    const off = await fastRow();
    assert.equal(off.latest, '2.0.0');
    assert.equal(off.target, null, 'securityFastPath: false keeps the plain 7-day gate');
    assert.equal('security' in off, false, 'no security tier is reported with the fast path off');
    assert.equal(off.qualifiesAt, plusDays(off.publishedAt, 7));
    await stopFast();

    // Same database, fresh default config (the fast path on): the release-body CVE is a
    // tier A signal, so the 4-day-old release qualifies at the 2-day gate.
    await bootFast('fast-on');
    await waitFor(async () => (await (await get('/api/state')).json()).updates.updates.find(x => x.name === 'fast-demo')?.target === '2.0.0', 20_000);
    const on = await fastRow();
    assert.equal(on.security?.tier, 'A', 'the release-body CVE is a tier A signal');
    assert.equal(on.qualifiesAt, plusDays(on.publishedAt, 2));
    await stopFast();
  } finally {
    // A failed assertion must not leave the fast server querying fastApi while it closes:
    // kill a still-running child first, so close() cannot wait on its sockets.
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('close', resolve); child.kill(); });
    }
    await new Promise(resolve => fastApi.close(resolve));
  }

  // 8. File editor API: snapshot reads; edits that commit and push; conflicts; path safety.
  // A dedicated server instance keeps this section off the earlier state file.
  const editSeed = join(tmp, 'edit-seed');
  const editDir = join(tmp, 'edit-dir');
  const editBare = join(tmp, 'gh', 'demo', 'editdata.git');
  mkdirSync(editSeed, { recursive: true });
  writeFileSync(join(editSeed, 'notes.md'), 'seed notes\n');
  writeFileSync(join(editSeed, 'keep.md'), 'keep\n');
  writeFileSync(join(editSeed, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62])); // NUL byte: binary
  writeFileSync(join(editSeed, 'bad.dat'), Buffer.from([0x61, 0xff, 0x62])); // invalid UTF-8: binary
  assert.equal(git(['init', '-q', '-b', 'main', editSeed]).status, 0);
  git(['-C', editSeed, 'config', 'user.name', 't']);
  git(['-C', editSeed, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', editSeed, 'add', '-A']).status, 0);
  assert.equal(git(['-C', editSeed, 'commit', '-qm', 'seed']).status, 0);
  assert.equal(git(['init', '-q', '--bare', '-b', 'main', editBare]).status, 0);
  assert.equal(git(['-C', editSeed, 'push', '-q', editBare, 'main']).status, 0);
  assert.equal(git(['clone', '-q', editBare, editDir]).status, 0);
  git(['-C', editDir, 'config', 'user.name', 't']);
  git(['-C', editDir, 'config', 'user.email', 't@t']);
  // A second repo whose main branch carries tag v1: pushing HEAD:v1 can never fast-forward.
  const tagRepo = join(tmp, 'gh', 'demo', 'tagged');
  mkdirSync(tagRepo, { recursive: true });
  writeFileSync(join(tagRepo, 'keep.md'), 'tag seed\n');
  assert.equal(git(['init', '-q', '-b', 'main', tagRepo]).status, 0);
  git(['-C', tagRepo, 'config', 'user.name', 't']);
  git(['-C', tagRepo, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', tagRepo, 'add', '-A']).status, 0);
  assert.equal(git(['-C', tagRepo, 'commit', '-qm', 'tag seed']).status, 0);
  assert.equal(git(['-C', tagRepo, 'tag', 'v1']).status, 0);
  const remoteText = path => git(['--git-dir', editBare, 'show', `main:${path}`], { encoding: 'utf8' }).stdout.replaceAll('\r\n', '\n');
  const inRemote = path => git(['--git-dir', editBare, 'cat-file', '-e', `main:${path}`]).status === 0;
  const commitSubject = () => git(['--git-dir', editBare, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim();

  child = spawnServer(['--port', '0', '--config', join(tmp, 'server-config-edit.json'), '--db', join(tmp, 'state-edit.db')]);
  base = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', chunk => {
      buf += chunk;
      const k = /alate API key: (\S+)\n/.exec(buf);
      const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
      if (k) apiKey = k[1];
      if (k && l) resolve(l[1]);
    });
    child.once('exit', code => reject(new Error(`editor server exited early (${code})`)));
    setTimeout(() => reject(new Error(`editor server did not start; got: ${buf}`)), 10_000).unref();
  });
  const putJson = async b => fetch(new URL('/api/file', base), { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify(b) });
  const delJson = async b => fetch(new URL('/api/file', base), { method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify(b) });
  const persistedEdit = async () => {
    const db = new DatabaseSync(join(tmp, 'state-edit.db'), { readOnly: true });
    try { return JSON.parse((await retryOnLocked(() => Promise.resolve(db.prepare('SELECT value FROM state WHERE id = 1').get()))).value); }
    finally { db.close(); }
  };
  const editToken = 'alate-edit-token-7d21';
  assert.equal((await postJson('/api/settings', { token: editToken })).status, 200);

  // No source configured: edits refuse before any tree or clone is touched.
  r = await putJson({ path: 'x.md', content: 'x', base: null });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'no data source configured');
  assert.deepEqual(await (await get('/api/files')).json(), { files: [] });

  // Path source that is a git work tree pushing to a bare remote.
  r = await postImport(JSON.stringify({ source: editDir }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));

  // Reads: full listing sorted by path, one text file with its hash, binary files, 404, unsafe paths.
  r = await get('/api/files');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { files: [
    { path: 'bad.dat', bytes: 3 }, { path: 'bin.dat', bytes: 3 }, { path: 'keep.md', bytes: 5 }, { path: 'notes.md', bytes: 11 },
  ] });
  let file = await (await get('/api/file?path=notes.md')).json();
  assert.equal(file.binary, false);
  assert.equal(file.content, 'seed notes\n');
  assert.equal(file.bytes, 11);
  assert.equal(file.hash, createHash('sha256').update(file.content, 'utf8').digest('hex'), 'hash covers the stored bytes');
  file = await (await get('/api/file?path=bin.dat')).json();
  assert.deepEqual([file.binary, file.content, file.bytes], [true, null, 3]);
  file = await (await get('/api/file?path=bad.dat')).json();
  assert.deepEqual([file.binary, file.content], [true, null], 'invalid UTF-8 is binary too');
  assert.equal((await get('/api/file?path=missing.md')).status, 404);
  for (const bad of ['../escape.md', 'a\\b.md', '.git/config', '.GIT/config', '.git./config', '.git /config', 'GIT~1/config', 'git~9/config', 'sub/GIT~3/x.md', 'a/./b.md', 'a//b.md', 'a/../b.md', '/notes.md', 'C:/notes.md', 'colon:name.md', 'nul\0.md', '.', '']) {
    assert.equal((await get(`/api/file?path=${encodeURIComponent(bad)}`)).status, 400, bad);
  }
  // ALAT-386 on the write path: every segment that reaches .git refuses before the tree
  // write, so a Windows alias name ('.git.', '.git ', 'GIT~1') cannot land in the
  // source tree's git config — the multi-dot, multi-digit and leading-segment forms
  // included (ALAT-398). A file whose name merely holds '~1' stays legal.
  for (const bad of ['.git.', '.git ', 'GIT~1/config', 'sub/git~2/y.md', '.git..', '.git. .', 'GIT~10/config', 'git~2/hooks/x']) {
    assert.equal((await putJson({ path: bad, content: 'x\n', base: null })).status, 400, bad);
  }
  assert.equal((await (await putJson({ path: 'GIT~1/config', content: 'x\n', base: null })).json()).error, 'unsafe file path: GIT~1/config', 'the alias refusal names the path');
  assert.ok(!existsSync(join(editDir, '.git.')) && !existsSync(join(editDir, 'GIT~1')), 'the refused alias writes touched no tree path');
  for (const ok of ['mygit~1', 'git~1abc']) {
    const okRes = await putJson({ path: ok, content: 'legal alias-free name\n', base: null, message: `test: store ${ok}` });
    assert.equal(okRes.status, 200, `${ok}: ${JSON.stringify(await okRes.json())}`);
    assert.equal(readFileSync(join(editDir, ok), 'utf8'), 'legal alias-free name\n');
  }
  r = await putJson({ path: 'legit~1.md', content: 'legal tilde file\n', base: null, message: 'test: legit tilde name' });
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  assert.equal(readFileSync(join(editDir, 'legit~1.md'), 'utf8'), 'legal tilde file\n');
  r = await delJson({ path: 'legit~1.md', base: (await (await get('/api/file?path=legit~1.md')).json()).hash });
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  assert.ok(((await (await get('/api/file?path=.')).json()).error).includes('unsafe file path'), 'validation errors name the problem');
  const longBad = `${'x'.repeat(150)}/../escape.md`;
  const longBody = ((await (await get(`/api/file?path=${encodeURIComponent(longBad)}`)).json()).error);
  assert.ok(longBody.includes('x'.repeat(100)) && !longBody.includes('x'.repeat(101)), 'the refused path shows its first 100 characters only');
  assert.equal((await putJson({ path: 42, content: 'x', base: null })).status, 400, 'non-string path refuses');
  assert.equal((await (await putJson({ path: 42, content: 'x', base: null })).json()).error, 'unsafe file path: ', 'a non-string path shows the empty cut');
  const colonBody = ((await (await get('/api/file?path=C%3A%2Fnotes.md')).json()).error);
  assert.ok(colonBody.includes('C:/notes.md'), 'the colon path is refused with its name');

  // Create with a custom message: the commit lands on disk and in the bare remote.
  r = await putJson({ path: 'docs/new.md', content: 'created\n', base: null, message: 'test: create new.md' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.match(body.commit, /^[0-9a-f]{40}$/);
  assert.equal(body.pushed, true);
  assert.equal(body.state.source.kind, 'path');
  assert.ok(body.state.updates, 'state matches GET /api/state');
  assert.equal(readFileSync(join(editDir, 'docs', 'new.md'), 'utf8'), 'created\n');
  assert.equal(remoteText('docs/new.md'), 'created\n', 'commit landed in the bare remote');
  assert.equal(commitSubject(), 'test: create new.md');
  file = await (await get('/api/file?path=docs/new.md')).json();
  assert.equal(file.content, 'created\n', 'snapshot re-imported after the edit');

  // A dot-suffixed name or dotted directory is not a .git segment; the tree's own identity commits.
  r = await putJson({ path: 'plugin.git', content: 'gitless\n', base: null });
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  r = await putJson({ path: '.github/workflow.md', content: 'wf\n', base: null });
  assert.equal(r.status, 200);
  assert.equal(git(['--git-dir', editBare, 'log', '-1', '--format=%ce'], { encoding: 'utf8' }).stdout.trim(), 't@t', 'the tree commits with its own identity');

  // The default create message says "add".
  r = await putJson({ path: 'docs/add.md', content: 'added\n', base: null });
  assert.equal(r.status, 200);
  assert.equal(commitSubject(), 'alate: add docs/add.md');

  // Exactly 500 characters is a legal message; the refusal names the limit.
  let addHash = (await (await get('/api/file?path=docs/add.md')).json()).hash;
  r = await putJson({ path: 'docs/add.md', content: 'edge\n', base: addHash, message: 'y'.repeat(500) });
  assert.equal(r.status, 200);
  r = await putJson({ path: 'docs/add.md', content: 'edge2\n', base: (await (await get('/api/file?path=docs/add.md')).json()).hash, message: 'z'.repeat(501) });
  assert.equal(r.status, 400);
  assert.ok((await r.json()).error.includes('500 characters'));

  // Update with the loaded hash and the default message.
  r = await putJson({ path: 'docs/new.md', content: 'edited\n', base: file.hash });
  assert.equal(r.status, 200);
  assert.equal(commitSubject(), 'alate: edit docs/new.md');
  assert.equal(remoteText('docs/new.md'), 'edited\n');

  // An edit that changes nothing cannot commit: the failure names the git step.
  file = await (await get('/api/file?path=docs/new.md')).json();
  r = await putJson({ path: 'docs/new.md', content: 'edited\n', base: file.hash });
  assert.equal(r.status, 400);
  assert.ok((await r.json()).error.includes('git commit failed'));

  // Updating a file the tree does not have is a conflict, not a crash.
  r = await putJson({ path: 'ghost.md', content: 'x\n', base: 'a'.repeat(64) });
  assert.equal(r.status, 409);
  assert.ok((await r.json()).error.includes('changed'));

  // Conflicts: a stale or null base writes nothing and commits nothing.
  file = await (await get('/api/file?path=docs/new.md')).json();
  const staleBase = file.hash;
  r = await putJson({ path: 'docs/new.md', content: 'clobber\n', base: 'f'.repeat(64) });
  assert.equal(r.status, 409);
  assert.ok((await r.json()).error.includes('changed'), 'conflict wording says "changed"');
  assert.equal(remoteText('docs/new.md'), 'edited\n', 'stale base wrote nothing');
  r = await putJson({ path: 'docs/new.md', content: 'clobber\n', base: null });
  assert.equal(r.status, 409);
  assert.ok((await r.json()).error.includes('changed'), 'create-on-existing says changed');
  r = await delJson({ path: 'docs/new.md', base: 'f'.repeat(64) });
  assert.equal(r.status, 409);
  assert.ok((await r.json()).error.includes('changed'), 'stale delete says changed');
  r = await delJson({ path: 'docs/new.md', base: null });
  assert.equal(r.status, 409, 'delete needs a loaded hash');
  assert.ok(existsSync(join(editDir, 'docs', 'new.md')), 'stale delete kept the file');
  assert.equal(commitSubject(), 'alate: edit docs/new.md', 'no new commit on conflict');

  // ALAT-371: an editor write whose new content holds the server's own API key refuses
  // before anything is applied: no commit, no push, a clean checkout, an unchanged
  // snapshot. The PUT route and the entry route share the save dispatch, so both refuse.
  // A tree without the write-path check still answers 403 here — but its 403 comes from
  // the re-import walk, after the commit and the push already carried the key to the
  // remote — so the push and checkout rows below pin the write-path check on its own.
  const remoteCount = () => Number(git(['--git-dir', editBare, 'rev-list', '--count', 'main'], { encoding: 'utf8' }).stdout.trim());
  {
    const beforeCount = remoteCount();
    const beforeFiles = (await (await get('/api/files')).json()).files.map(f => f.path);
    const keyPut = await putJson({ path: 'key-probe.md', content: `probe beside ${apiKey}\n`, base: null, message: 'test: key probe' });
    const keyText = await keyPut.text();
    assert.equal(keyPut.status, 403, `a path-source PUT whose content holds the server's own API key is refused: ${keyPut.status} ${keyText.slice(0, 200)}`);
    assert.ok(keyText.includes(`refusing a source file that contains the server's own API key or token: key-probe.md`), `the refusal names the write-path check and the file: ${keyText.slice(0, 200)}`);
    assert.ok(!keyText.includes(apiKey), 'the write refusal never echoes the apiKey value');
    assert.equal(remoteCount(), beforeCount, 'the refused PUT pushed nothing to the bare remote');
    assert.equal(git(['-C', editDir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout.trim(), '', 'the refused PUT leaves a clean checkout');
    assert.ok(!existsSync(join(editDir, 'key-probe.md')), 'the refused PUT wrote no file into the tree');
    assert.equal((await get('/api/file?path=key-probe.md')).status, 404, 'the refused PUT stored nothing');
    assert.deepEqual((await (await get('/api/files')).json()).files.map(f => f.path), beforeFiles, 'the refused PUT leaves the snapshot unchanged');
    const keyEntry = await fetch(new URL('/api/entry', base), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ action: 'create', kind: 'rule', name: 'key-entry', content: `---\ndescription: key entry probe\n---\n\n${apiKey}\n` }) });
    const keyEntryText = await keyEntry.text();
    assert.equal(keyEntry.status, 403, `an entry create whose content holds the server's own API key is refused: ${keyEntry.status} ${keyEntryText.slice(0, 200)}`);
    assert.ok(keyEntryText.includes(`refusing a source file that contains the server's own API key or token: key-entry.md`), `the entry refusal names the write-path check and the file: ${keyEntryText.slice(0, 200)}`);
    assert.ok(!keyEntryText.includes(apiKey), 'the entry refusal never echoes the apiKey value');
    assert.equal(remoteCount(), beforeCount, 'the refused entry create pushed nothing to the bare remote');
    assert.equal(git(['-C', editDir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout.trim(), '', 'the refused entry create leaves a clean checkout');
    assert.deepEqual((await (await get('/api/files')).json()).files.map(f => f.path), beforeFiles, 'the refused entry create leaves the snapshot unchanged');
  }

  // An edit commits only its own path: unrelated staged work never enters the commit or the push.
  writeFileSync(join(editDir, 'secret-wip.txt'), 'wip\n');
  assert.equal(git(['-C', editDir, 'add', 'secret-wip.txt']).status, 0);
  const wipHash = (await (await get('/api/file?path=keep.md')).json()).hash;
  r = await putJson({ path: 'keep.md', content: 'staged guard\n', base: wipHash, message: 'test: edit only keep.md' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.deepEqual(git(['-C', editDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { encoding: 'utf8' }).stdout.trim().split('\n'),
    ['keep.md'], 'the commit carries only the edited path');
  assert.equal(remoteText('keep.md'), 'staged guard\n');
  assert.equal(inRemote('secret-wip.txt'), false, 'the unrelated staged file never reaches the remote');
  assert.deepEqual(git(['-C', editDir, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).stdout.trim().split('\n'),
    ['secret-wip.txt'], 'the unrelated file stays staged');
  assert.equal(commitSubject(), 'test: edit only keep.md');

  // A glob-like path commits and pushes only its own path: plain git reads a pathspec with
  // glob matching, so an untracked `notes1.md` would ride `notes[1].md` into the add, the
  // commit and the push. The server passes each rel with the `:(literal)` prefix.
  writeFileSync(join(editDir, 'notes1.md'), 'n1\n');
  r = await putJson({ path: 'notes[1].md', content: 'bracket\n', base: null });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.deepEqual(git(['-C', editDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { encoding: 'utf8' }).stdout.trim().split('\n'),
    ['notes[1].md'], 'the commit carries only the glob-like path');
  assert.equal(remoteText('notes[1].md'), 'bracket\n');
  assert.equal(inRemote('notes1.md'), false, 'the untracked twin never reaches the remote');
  assert.equal(git(['-C', editDir, 'status', '--porcelain', '--', 'notes1.md'], { encoding: 'utf8' }).stdout.trim(),
    '?? notes1.md', 'notes1.md stays untracked');

  // The delete side: deleting the glob-like path commits the delete only. The tracked
  // twin's uncommitted change stays out of the commit and off the remote.
  const bracketHash = createHash('sha256').update('bracket\n').digest('hex');
  assert.equal(git(['-C', editDir, 'add', 'notes1.md']).status, 0);
  assert.equal(git(['-C', editDir, 'commit', '-qm', 'operator: track notes1', '--', 'notes1.md']).status, 0);
  assert.equal(git(['-C', editDir, 'push', '-q', editBare, 'main']).status, 0);
  writeFileSync(join(editDir, 'notes1.md'), 'n1 changed\n');
  r = await delJson({ path: 'notes[1].md', base: bracketHash });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.deepEqual(git(['-C', editDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { encoding: 'utf8' }).stdout.trim().split('\n'),
    ['notes[1].md'], 'the commit carries the delete only');
  assert.equal(inRemote('notes[1].md'), false, 'the deletion reached the remote');
  assert.equal(remoteText('notes1.md'), 'n1\n', 'the twin keeps its committed form on the remote');
  assert.equal(git(['-C', editDir, 'status', '--porcelain', '--', 'notes1.md'], { encoding: 'utf8' }).stdout.trimEnd(),
    ' M notes1.md', 'notes1.md stays modified');

  // A path that exists as a directory refuses on both write and delete.
  r = await putJson({ path: 'docs', content: 'x', base: null });
  assert.equal(r.status, 400);
  r = await delJson({ path: 'docs', base: null });
  assert.equal(r.status, 404);

  // Delete with the loaded hash; a second delete finds nothing.
  r = await delJson({ path: 'docs/new.md', base: staleBase });
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.pushed, true);
  assert.match(body.commit, /^[0-9a-f]{40}$/);
  assert.ok(!existsSync(join(editDir, 'docs', 'new.md')));
  assert.equal(inRemote('docs/new.md'), false, 'deletion reached the remote');
  assert.equal(commitSubject(), 'alate: delete docs/new.md');
  r = await delJson({ path: 'docs/new.md', base: staleBase });
  assert.equal(r.status, 404);
  assert.ok((await r.json()).error.includes('not found'));
  // A delete that empties folders removes them, so a deleted skill's dir leaves the inventory.
  r = await putJson({ path: 'deep/a/b.md', content: 'b\n', base: null });
  assert.equal(r.status, 200);
  r = await delJson({ path: 'deep/a/b.md', base: createHash('sha256').update('b\n').digest('hex') });
  assert.equal(r.status, 200);
  assert.ok(!existsSync(join(editDir, 'deep')), 'emptied folders are gone');
  assert.ok(existsSync(editDir), 'the repo root stays');

  // Linked destinations refuse: a hardlinked twin, and a junction ancestor escaping the tree.
  const twin = join(editDir, 'twin.md');
  linkSync(join(editDir, 'keep.md'), twin);
  const twinHash = createHash('sha256').update(readFileSync(twin)).digest('hex');
  r = await delJson({ path: 'twin.md', base: twinHash });
  assert.equal(r.status, 400);
  assert.ok((await r.json()).error.includes('hard links'));
  assert.ok(existsSync(twin), 'the linked twin survived');
  rmSync(twin, { force: true }); // one link removed: keep.md is writable again below
  const linkTarget = join(tmp, 'link-target');
  mkdirSync(linkTarget, { recursive: true });
  writeFileSync(join(linkTarget, 'x.md'), 'linked x\n');
  symlinkSync(linkTarget, join(editDir, 'linkdir'), 'junction');
  const xHash = createHash('sha256').update('linked x\n').digest('hex');
  r = await delJson({ path: 'linkdir/x.md', base: xHash });
  assert.equal(r.status, 400);
  assert.ok((await r.json()).error.includes('outside'), 'an escaping delete names the escape');
  assert.ok(existsSync(join(linkTarget, 'x.md')), 'the junction target survived');
  rmSync(join(editDir, 'linkdir'), { recursive: true, force: true }); // the snapshot walk refuses links: drop it before the next import

  // Unsafe write paths are refused before any filesystem or git touch.
  for (const bad of ['../escape.md', 'a\\b.md', '.git/config', 'a/../b.md', '/abs.md', 'C:/abs.md', 'colon:name.md', '']) {
    assert.equal((await putJson({ path: bad, content: 'x', base: null })).status, 400, bad);
  }
  assert.ok(!existsSync(join(tmp, 'escape.md')));
  r = await putJson({ path: 'x.md', content: 'x' });
  assert.equal(r.status, 400, 'base required');
  assert.equal((await r.json()).error, 'base must be the loaded hash or null');
  r = await putJson({ path: 'x.md', content: 42, base: null });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'content must be a string');
  r = await putJson({ path: 'x.md', content: 'x', base: 7 });
  assert.equal(r.status, 400);
  r = await putJson({ path: 'x.md', content: 'x', base: null, message: 9 });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid message');
  r = await putJson({ path: 'x.md', content: 'x', base: null, message: 'y'.repeat(501) });
  assert.equal(r.status, 400);
  r = await delJson({ path: 'x.md', content: 'x', base: null });
  assert.equal(r.status, 400, 'delete takes no content');
  assert.equal((await r.json()).error, 'delete takes no content');

  // A path the tree's .gitignore ignores stages nothing: the add step names the failure.
  writeFileSync(join(editDir, '.gitignore'), 'ignored.md\n');
  writeFileSync(join(editDir, 'ignored.md'), 'x\n');
  const ignoredHash = createHash('sha256').update('x\n').digest('hex');
  r = await putJson({ path: 'ignored.md', content: 'y\n', base: ignoredHash });
  const ignoredErr = await r.json();
  assert.equal(r.status, 400, JSON.stringify(ignoredErr));
  assert.ok(ignoredErr.error.includes('git add failed'), ignoredErr.error);
  r = await post('/api/file', '{}', { 'Content-Type': 'application/json' });
  assert.equal(r.status, 405, 'known route refuses other methods');
  // Oversize body: reject on the declared Content-Length alone. Sending real megabytes races
  // the server's 413-and-close against the client's write (ECONNRESET), so only the header travels.
  const oversizeStatus = await new Promise((resolve, reject) => {
    const req = request(new URL('/api/file', base), { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Content-Length': String(3 * 1024 * 1024) } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(oversizeStatus, 413, 'route body limit holds');
  // 1.5MB is under this route's 2MB limit but over the global 1MB: the route limit wins.
  const midStatus = await new Promise((resolve, reject) => {
    const req = request(new URL('/api/file', base), { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Content-Length': String(1.5 * 1024 * 1024) } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end('[' + 'x'.repeat(1.5 * 1024 * 1024 - 2) + ']');
  });
  assert.equal(midStatus, 400, 'the route accepts 1.5MB and rejects the malformed body');

  // Message newlines collapse to one line.
  let keepHash = (await (await get('/api/file?path=keep.md')).json()).hash;
  r = await putJson({ path: 'keep.md', content: 'multi line\n', base: keepHash, message: 'one\r\ntwo\nthree' });
  assert.equal(r.status, 200, await r.text());
  assert.equal(commitSubject(), 'one two three');

  // No upstream: the commit stays local, pushed false with a warning.
  assert.equal(git(['-C', editDir, 'remote', 'remove', 'origin']).status, 0);
  keepHash = (await (await get('/api/file?path=keep.md')).json()).hash;
  r = await putJson({ path: 'keep.md', content: 'local only\n', base: keepHash });
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.pushed, false);
  assert.match(body.commit, /^[0-9a-f]{40}$/);
  assert.equal(typeof body.warning, 'string');
  assert.equal(readFileSync(join(editDir, 'keep.md'), 'utf8'), 'local only\n');
  assert.equal(commitSubject(), 'one two three', 'nothing was pushed');

  // Push failure: the upstream moved ahead, so the push is a non-fast-forward -> 502.
  assert.equal(git(['-C', editDir, 'remote', 'add', 'origin', editBare]).status, 0);
  assert.equal(git(['-C', editDir, 'fetch', '-q', 'origin']).status, 0);
  assert.equal(git(['-C', editDir, 'branch', '-u', 'origin/main', 'main']).status, 0);
  const racer = join(tmp, 'racer');
  assert.equal(git(['clone', '-q', editBare, racer]).status, 0);
  writeFileSync(join(racer, 'notes.md'), 'raced\n');
  git(['-C', racer, 'config', 'user.name', 't']);
  git(['-C', racer, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', racer, 'commit', '-qam', 'race']).status, 0);
  assert.equal(git(['-C', racer, 'push', '-q', 'origin', 'main']).status, 0);
  rmSync(racer, { recursive: true, force: true });
  const localHash = (await (await get('/api/file?path=keep.md')).json()).hash;
  r = await putJson({ path: 'keep.md', content: 'conflict\n', base: localHash });
  assert.equal(r.status, 502);
  const pushErr = (await r.json()).error;
  assert.ok(pushErr.includes('git push failed'), pushErr);
  assert.ok(!pushErr.includes(editToken), 'push failure never echoes the stored token');
  assert.equal(readFileSync(join(editDir, 'keep.md'), 'utf8'), 'conflict\n', 'disk stays the truth after a failed push');
  file = await (await get('/api/file?path=keep.md')).json();
  assert.equal(file.content, 'conflict\n', 'snapshot re-imported even when the push failed');

  // Repo source through the fake GitHub base: fresh clone, edit, push, re-import from that clone.
  r = await postImport(JSON.stringify({ source: 'https://github.com/demo/editdata.git', kind: 'repo' }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  file = await (await get('/api/file?path=notes.md')).json();
  assert.equal(file.content, 'raced\n');
  r = await putJson({ path: 'repo-file.md', content: 'repo edit\n', base: null, message: 'test: repo edit' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.match(body.commit, /^[0-9a-f]{40}$/);
  assert.equal(body.state.source.importedSha, body.commit, 'state carries the new commit');
  assert.ok(body.state.update && body.state.update.available === false && body.state.update.remoteSha === body.commit, 'a repo edit refreshes the update block');
  assert.equal(git(['--git-dir', editBare, 'log', '-1', '--format=%ce'], { encoding: 'utf8' }).stdout.trim(), 'alate@localhost', 'a fresh clone commits as alate');
  assert.equal(remoteText('repo-file.md'), 'repo edit\n', 'edit pushed to the bare remote');
  file = await (await get('/api/file?path=repo-file.md')).json();
  assert.equal(file.content, 'repo edit\n');

  // ALAT-371: the same write-path refusal on a repo source: the PUT refuses before the
  // clone is made, so no commit is written and the bare remote never receives the key.
  // A tree without the check still answers 403 from the re-import walk of the clone,
  // after the push already carried the key, so the push row below pins the check on
  // its own.
  {
    const beforeCount = remoteCount();
    const beforeFiles = (await (await get('/api/files')).json()).files.map(f => f.path);
    r = await putJson({ path: 'repo-key-probe.md', content: `repo probe beside ${apiKey}\n`, base: null, message: 'test: repo key probe' });
    const repoKeyText = await r.text();
    assert.equal(r.status, 403, `a repo-source PUT whose content holds the server's own API key is refused: ${r.status} ${repoKeyText.slice(0, 200)}`);
    assert.ok(repoKeyText.includes(`refusing a source file that contains the server's own API key or token: repo-key-probe.md`), `the repo refusal names the write-path check and the file: ${repoKeyText.slice(0, 200)}`);
    assert.ok(!repoKeyText.includes(apiKey), 'the repo refusal never echoes the apiKey value');
    assert.equal(remoteCount(), beforeCount, 'the refused repo PUT pushed nothing to the bare remote');
    assert.equal(inRemote('repo-key-probe.md'), false, 'the refused repo PUT committed nothing to the bare remote');
    assert.equal((await get('/api/file?path=repo-key-probe.md')).status, 404, 'the refused repo PUT stored nothing');
    assert.deepEqual((await (await get('/api/files')).json()).files.map(f => f.path), beforeFiles, 'the refused repo PUT leaves the snapshot unchanged');
  }

  // Shaping: a space-named path is a legal file; message null falls back to the default;
  // the caller's message is flattened to one trimmed line in the commit subject.
  r = await putJson({ path: 'Stryker was here!', content: 'sentinel\n', base: null });
  assert.equal(r.status, 200, 'a space-named file is a legal path: ' + JSON.stringify(await r.json()).slice(0, 200));
  r = await putJson({ path: 'my rule.md', content: 'spaced one\n', base: null });
  assert.equal(r.status, 200);
  assert.equal(commitSubject(), 'alate: add my rule.md');
  r = await putJson({ path: 'my rule.md', content: 'spaced two\n', base: (await (await get('/api/file?path=my%20rule.md')).json()).hash, message: '  Stryker was\rhere!\r\nmore  ' });
  assert.equal(r.status, 200);
  assert.equal(commitSubject(), 'Stryker was here! more', 'CR/LF flatten to spaces and the line is trimmed');
  r = await putJson({ path: 'my rule.md', content: 'spaced three\n', base: (await (await get('/api/file?path=my%20rule.md')).json()).hash, message: 'Stryker was here!' });
  assert.equal(r.status, 200);
  assert.equal(commitSubject(), 'Stryker was here!', 'a caller message is used verbatim');
  r = await putJson({ path: 'my rule.md', content: 'spaced four\n', base: (await (await get('/api/file?path=my%20rule.md')).json()).hash, message: null });
  assert.equal(r.status, 200, 'a null message falls back to the default, not a 400');
  assert.equal(commitSubject(), 'alate: edit my rule.md');

  // Delete pruning: emptied folders leave the tree, sibling files stay.
  await putJson({ path: 'keep/inner.md', content: 'inner\n', base: null });
  await putJson({ path: 'keep/side.md', content: 'side\n', base: null });
  r = await delJson({ path: 'keep/inner.md', base: (await (await get('/api/file?path=keep/inner.md')).json()).hash });
  assert.equal(r.status, 200);
  body = await (await get('/api/files')).json();
  assert.deepEqual(body.files.map(f => f.path).filter(p => p.startsWith('keep/')), ['keep/side.md'], 'the emptied parent folder is gone, the sibling file stays');

  // Repo-source push failure: a tag ref cannot move -> 502, token-free.
  r = await postImport(JSON.stringify({ source: 'https://github.com/demo/tagged@v1', kind: 'repo' }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  file = await (await get('/api/file?path=keep.md')).json();
  r = await putJson({ path: 'keep.md', content: 'tag block\n', base: file.hash });
  assert.equal(r.status, 502);
  const tagErr = (await r.json()).error;
  assert.ok(tagErr.includes('git push failed'), tagErr);
  assert.ok(!tagErr.includes(editToken), 'repo push failure never echoes the stored token');

  // A provision in flight blocks edits; the busy wording never says "changed".
  writeFileSync(provisionGate, '');
  const firstProvision = postJson('/provision', {}, true);
  try {
    await waitFor(async () => (await (await get('/health')).json()).running, 10_000);
    const busy = await putJson({ path: 'keep.md', content: 'x', base: null });
    assert.equal(busy.status, 409);
    assert.equal((await busy.json()).error, 'provision already running');
    assert.equal((await delJson({ path: 'keep.md', base: null })).status, 409);
  } finally { rmSync(provisionGate, { force: true }); }
  await firstProvision;

  // A path source outside any work tree: no commit, no push, no warning, update block null.
  const plainDir = join(tmp, 'plain-edit');
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, 'seed.md'), 'plain seed\n');
  r = await postImport(JSON.stringify({ source: plainDir }));
  assert.equal(r.status, 200);
  r = await putJson({ path: 'seed.md', content: 'plain edit\n', base: (await (await get('/api/file?path=seed.md')).json()).hash });
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.commit, '');
  assert.equal(body.pushed, false);
  assert.ok(!('warning' in body));
  assert.equal(body.state.update, null, 'a path source has no update block');
  assert.equal(readFileSync(join(plainDir, 'seed.md'), 'utf8'), 'plain edit\n');
  assert.ok('update' in await persistedEdit(), 'the edit persisted its state row');

  // A data dir that vanished after the import refuses cleanly.
  renameSync(plainDir, join(tmp, 'plain-edit-gone'));
  r = await putJson({ path: 'seed.md', content: 'late\n', base: (await (await get('/api/file?path=seed.md')).json()).hash });
  assert.equal(r.status, 400);
  assert.ok((await r.json()).error.includes('no local data repo at'));

  // The import fixed the source: deleting a path source's last file keeps the root on disk.
  const lastDir = join(tmp, 'last-file');
  mkdirSync(lastDir);
  writeFileSync(join(lastDir, 'only.md'), 'only\n');
  r = await postImport(JSON.stringify({ source: lastDir }));
  assert.equal(r.status, 200);
  r = await delJson({ path: 'only.md', base: (await (await get('/api/file?path=only.md')).json()).hash });
  assert.equal(r.status, 200);
  assert.ok(existsSync(lastDir), 'the source root survives deleting its last file');
  r = await get('/api/file?path=only.md');
  assert.equal(r.status, 404);
  assert.ok((await r.json()).error.includes('no stored file at only.md'), 'the 404 names the file');

  // Bundle actions through POST /api/bundle: every action validates against the stored
  // snapshot and writes through the editor's save path (specs/bundles.md, Editing). Own
  // server/config/db, so the first probe sees a state with no source configured.
  await new Promise(resolve => { child.once('close', resolve); child.kill(); });
  const fm = d => `---\ndescription: ${d}\n---\n`;
  const skillsHeader = name => `# skills of bundle ${name}\n# one name per line; # comments and blank lines are ignored\n`;
  const bundleSeed = join(tmp, 'bundle-seed');
  const bundleDir = join(tmp, 'bundle-dir');
  const bundleBare = join(tmp, 'gh', 'demo', 'bundata.git');
  mkdirSync(join(bundleSeed, 'user', 'omp', 'plugins'), { recursive: true });
  writeFileSync(join(bundleSeed, 'user', 'omp', 'plugins', 'package.json'), `${JSON.stringify({ dependencies: { '@scope/plug': '^1.0.0', 'plug-two': '^1.0.0', loneplug: '^1.0.0' } }, null, 2)}\n`);
  for (const skill of ['shared', 'bundled', 'shelfy']) {
    mkdirSync(join(bundleSeed, 'user', 'omp', 'agent', 'skills', skill), { recursive: true });
    writeFileSync(join(bundleSeed, 'user', 'omp', 'agent', 'skills', skill, 'SKILL.md'), fm(`${skill} skill`));
  }
  mkdirSync(join(bundleSeed, 'bundles', 'core'), { recursive: true });
  writeFileSync(join(bundleSeed, 'bundles', 'core', 'skills.txt'), 'shared\n');
  writeFileSync(join(bundleSeed, 'bundles', 'core', 'plugins.txt'), '@scope/plug\n');
  mkdirSync(join(bundleSeed, 'bundles', 'gamedev-2d'), { recursive: true });
  writeFileSync(join(bundleSeed, 'bundles', 'gamedev-2d', 'skills.txt'), 'bundled\nshelfy\n');
  writeFileSync(join(bundleSeed, 'bundles', 'gamedev-2d', 'plugins.txt'), 'plug-two\n');
  writeFileSync(join(bundleSeed, 'bundles', 'gamedev-2d', 'apt.txt'), 'curl\n');
  mkdirSync(join(bundleSeed, 'bundles', 'toolsonly'), { recursive: true });
  writeFileSync(join(bundleSeed, 'bundles', 'toolsonly', 'apt.txt'), 'htop\n');
  mkdirSync(join(bundleSeed, 'workers', 'alpha'), { recursive: true });
  writeFileSync(join(bundleSeed, 'workers', 'alpha', 'skills.txt'), 'workeronly\n');
  mkdirSync(join(bundleSeed, 'projects', 'alpha'), { recursive: true });
  mkdirSync(join(bundleSeed, 'projects', 'beta'), { recursive: true });
  writeFileSync(join(bundleSeed, 'projects', 'projects.json'), `${JSON.stringify({ contextFiles: [], projects: { alpha: { extras: ['s.md'], bundles: ['gamedev-2d'] }, beta: ['s.md'] } }, null, 2)}\n`);
  writeFileSync(join(bundleSeed, 'projects', 'alpha', 's.md'), 'alpha context\n');
  writeFileSync(join(bundleSeed, 'projects', 'beta', 's.md'), 'beta context\n');
  assert.equal(git(['init', '-q', '-b', 'main', bundleSeed]).status, 0);
  git(['-C', bundleSeed, 'config', 'user.name', 't']);
  git(['-C', bundleSeed, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', bundleSeed, 'add', '-A']).status, 0);
  assert.equal(git(['-C', bundleSeed, 'commit', '-qm', 'seed']).status, 0);
  assert.equal(git(['init', '-q', '--bare', '-b', 'main', bundleBare]).status, 0);
  assert.equal(git(['-C', bundleSeed, 'push', '-q', bundleBare, 'main']).status, 0);
  assert.equal(git(['clone', '-q', bundleBare, bundleDir]).status, 0);
  git(['-C', bundleDir, 'config', 'user.name', 't']);
  git(['-C', bundleDir, 'config', 'user.email', 't@t']);
  const bundleDisk = (rel, root = bundleDir) => readFileSync(join(root, ...rel.split('/')), 'utf8');
  const bundleRemoteText = (rel, bare = bundleBare) => git(['--git-dir', bare, 'show', `main:${rel}`], { encoding: 'utf8' }).stdout.replaceAll('\r\n', '\n');
  const bundleSubject = (bare = bundleBare) => git(['--git-dir', bare, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim();
  const bundleStatFiles = (sha, bare = bundleBare) => git(['--git-dir', bare, 'show', '--stat', '--format=', sha], { encoding: 'utf8' })
    .stdout.split('\n').filter(l => l.includes(' | ')).map(l => l.split(' | ')[0].trim()).sort();
  const bundleCommitCount = (bare = bundleBare) => Number(git(['--git-dir', bare, 'rev-list', '--count', 'main'], { encoding: 'utf8' }).stdout.trim());

  child = spawnServer(['--port', '0', '--config', join(tmp, 'server-config-bundle.json'), '--db', join(tmp, 'state-bundle.db')]);
  base = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', chunk => {
      buf += chunk;
      const k = /alate API key: (\S+)\n/.exec(buf);
      const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
      if (k) apiKey = k[1];
      if (k && l) resolve(l[1]);
    });
    child.once('exit', code => reject(new Error(`bundle server exited early (${code})`)));
    setTimeout(() => reject(new Error(`bundle server did not start; got: ${buf}`)), 10_000).unref();
  });
  const postBundle = async b => fetch(new URL('/api/bundle', base), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify(b) });
  const bundleToken = 'alate-bundle-token-4e08';
  assert.equal((await postJson('/api/settings', { token: bundleToken })).status, 200);

  // a. No source configured: the action refuses before anything runs.
  r = await postBundle({ action: 'create', name: 'web' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'no data source configured');

  // Path source: the clone twin of the seed, pushing to the bare remote.
  r = await postImport(JSON.stringify({ source: bundleDir }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));

  // create refuses a bundle folder that holds no skills.txt either: toolsonly only
  // carries apt.txt, the refusal names the bundle, and the disk stays unchanged.
  r = await postBundle({ action: 'create', name: 'toolsonly' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles/toolsonly: bundle already exists');
  assert.deepEqual(readdirSync(join(bundleDir, 'bundles', 'toolsonly')), ['apt.txt'], 'the refusal wrote nothing');

  // b. create: the folder's list file starts with the comment header, the commit
  // reaches the bare remote, and the inventory names the new bundle.
  r = await postBundle({ action: 'create', name: 'web' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.match(body.commit, /^[0-9a-f]{40}$/);
  assert.equal(body.pushed, true);
  assert.equal(body.state.source.kind, 'path');
  assert.equal(bundleDisk('bundles/web/skills.txt'), skillsHeader('web'));
  assert.equal(bundleRemoteText('bundles/web/skills.txt'), skillsHeader('web'));
  assert.equal(bundleSubject(), 'alate: add bundle web');
  assert.deepEqual(body.state.inventory.bundles.map(b => b.name), ['core', 'gamedev-2d', 'toolsonly', 'web'], 'the response state names every bundle, sorted');

  // c. add: the name is the last line on disk and the skill row names its bundle.
  r = await postBundle({ action: 'add', bundle: 'web', kind: 'skill', name: 'shelfy' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.equal(bundleDisk('bundles/web/skills.txt'), `${skillsHeader('web')}shelfy\n`);
  // gamedev-2d still names shelfy here, so the row carries both bundles, web included.
  const shelfyRow = body.state.inventory.user.skills.find(s => s.name === 'shelfy');
  assert.deepEqual([...shelfyRow.bundles].sort(), ['gamedev-2d', 'web']);

  // d. assign: the manifest keeps its shape and key order, beta gains the bundle,
  // and beta's effective list shows the bundle skill with its source.
  r = await postBundle({ action: 'assign', project: 'beta', bundle: 'web' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  const manifestText = bundleDisk('projects/projects.json');
  const manifest = JSON.parse(manifestText);
  assert.deepEqual(manifest.projects.beta, { extras: ['s.md'], bundles: ['web'] });
  assert.deepEqual(manifest.projects.alpha, { extras: ['s.md'], bundles: ['gamedev-2d'] }, 'the untouched project keeps its value');
  assert.equal(manifestText, `${JSON.stringify(manifest, null, 2)}\n`, 'the manifest is 2-space JSON with a trailing newline');
  const beta = body.state.inventory.projects.named.find(p => p.name === 'beta');
  assert.deepEqual(beta.bundles, ['web']);
  assert.ok(beta.effective.skills.some(e => e.item === 'shelfy' && e.source === 'web'), "beta's effective list shows shelfy from web");

  // e. move between bundles: exactly one new commit on the bare remote carrying
  // exactly the two list files.
  const commitsBeforeMove = bundleCommitCount();
  r = await postBundle({ action: 'move', kind: 'skill', name: 'bundled', from: 'gamedev-2d', to: 'web' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.equal(bundleCommitCount(), commitsBeforeMove + 1, 'the move makes exactly one commit');
  assert.deepEqual(bundleStatFiles(body.commit), ['bundles/gamedev-2d/skills.txt', 'bundles/web/skills.txt']);
  assert.equal(bundleRemoteText('bundles/gamedev-2d/skills.txt'), 'shelfy\n');
  assert.equal(bundleRemoteText('bundles/web/skills.txt'), `${skillsHeader('web')}shelfy\nbundled\n`);

  // f. move to the shelf: the name leaves every bundle that names it and no
  // effective list shows it any more.
  r = await postBundle({ action: 'move', kind: 'skill', name: 'shelfy', from: 'web', to: 'shelf' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.equal(bundleRemoteText('bundles/web/skills.txt'), `${skillsHeader('web')}bundled\n`);
  assert.equal(bundleRemoteText('bundles/gamedev-2d/skills.txt'), '', 'the shelf move cleared the other naming bundle too');
  assert.deepEqual(bundleStatFiles(body.commit), ['bundles/gamedev-2d/skills.txt', 'bundles/web/skills.txt']);
  const shelfyAfter = body.state.inventory.user.skills.find(s => s.name === 'shelfy');
  assert.equal(shelfyAfter.shelf, true);
  assert.deepEqual(shelfyAfter.bundles, []);
  for (const project of body.state.inventory.projects.named) {
    assert.equal(project.effective.skills.some(e => e.item === 'shelfy'), false, `${project.name}'s effective list lost shelfy`);
  }

  // g. unknown skill name: the install's refusal, byte for byte, and no write.
  const webBeforeRefusal = bundleDisk('bundles/web/skills.txt');
  r = await postBundle({ action: 'add', bundle: 'web', kind: 'skill', name: 'ghost-skill' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles/web/skills.txt: unknown skill "ghost-skill" (the data repo holds no skill folder of that name)');
  assert.equal(bundleDisk('bundles/web/skills.txt'), webBeforeRefusal, 'the refusal wrote nothing');

  // h. unknown plugin name: the plugin variant of the same refusal.
  r = await postBundle({ action: 'add', bundle: 'gamedev-2d', kind: 'plugin', name: 'ghost-plug' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles/gamedev-2d/plugins.txt: unknown plugin "ghost-plug" (the data repo holds no plugin of that name)');

  // i. assigning an unknown bundle: the manifest's refusal with the folder hint.
  r = await postBundle({ action: 'assign', project: 'beta', bundle: 'nope' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'projects.json: project "beta" names unknown bundle "nope" (no folder bundles/nope/)');

  // j. The remaining refusals, each with its exact message.
  r = await postBundle({ action: 'add', bundle: 'core', kind: 'skill', name: 'shared' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles/core/skills.txt: already names skill "shared"');
  r = await postBundle({ action: 'remove', bundle: 'web', kind: 'skill', name: 'ghost-skill' });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'bundles/web/skills.txt: no skill "ghost-skill"');
  r = await postBundle({ action: 'move', kind: 'skill', name: 'shared', from: 'gamedev-2d', to: 'web' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles/gamedev-2d/skills.txt: does not name skill "shared"');
  r = await postBundle({ action: 'create', name: 'Web' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles: "Web" is not a valid bundle folder name');
  r = await postBundle({ action: 'create', name: 'web' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles/web: bundle already exists');
  r = await postBundle({ action: 'teleport', name: 'web' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'unknown bundle action');
  r = await postBundle({ action: 'turn-on' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles: the data repo already holds bundles content');
  const commitsAtRefusal = bundleCommitCount();
  const coreSkillsBeforeRefusal = bundleDisk('bundles/core/skills.txt');
  r = await postBundle({ action: 'turn-on' });
  assert.equal(r.status, 409, 'a second turn-on refuses with 409');
  assert.equal(bundleCommitCount(), commitsAtRefusal, 'the turn-on refusals make no commit');
  assert.equal(bundleDisk('bundles/core/skills.txt'), coreSkillsBeforeRefusal, 'the turn-on refusal wrote nothing');

  // q. the kind picks the name rule (bundleItemName): a scope'd installed-plugin name is
  // a valid plugin line and an invalid skill line, so both sides of the kind ternary are
  // observable through the API.
  r = await postBundle({ action: 'add', bundle: 'web', kind: 'plugin', name: '@scope/plug' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.equal(bundleRemoteText('bundles/web/plugins.txt'), '# plugins of bundle web\n# one name per line; # comments and blank lines are ignored\n@scope/plug\n');
  r = await postBundle({ action: 'add', bundle: 'web', kind: 'skill', name: '@scope/plug' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles/web/skills.txt: "@scope/plug" is not a valid skill name');

  // k. worker add (apt): an existing file takes the line as its last line without a
  // header, and the response inventory shows both lines in file order.
  r = await postBundle({ action: 'add', bundle: 'toolsonly', kind: 'apt', item: 'curl' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.equal(bundleDisk('bundles/toolsonly/apt.txt'), 'htop\ncurl\n', 'no header lands in an existing file');
  assert.equal(bundleRemoteText('bundles/toolsonly/apt.txt'), 'htop\ncurl\n');
  const toolsonlyRow = body.state.inventory.bundles.find(b => b.name === 'toolsonly');
  assert.deepEqual(toolsonlyRow.items.apt, ['htop', 'curl']);

  // l. a line whose dedup key (the package name, =version pin dropped) is already
  // listed refuses, so a save never makes an empty commit.
  r = await postBundle({ action: 'add', bundle: 'toolsonly', kind: 'apt', item: 'curl=7.81' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles/toolsonly/apt.txt: already lists package "curl"');

  // m. a line that is not one Debian package name gets the mirrored validator's
  // message with the composed file's line number, and nothing is written.
  r = await postBundle({ action: 'add', bundle: 'toolsonly', kind: 'apt', item: 'two words' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles/toolsonly/apt.txt: apt.txt line 3: "two words" is not a valid apt line (one Debian package name per line)');
  assert.equal(bundleDisk('bundles/toolsonly/apt.txt'), 'htop\ncurl\n');

  // n. a list file that does not exist yet starts with the one-line comment header.
  r = await postBundle({ action: 'add', bundle: 'toolsonly', kind: 'env', item: 'LOG_LEVEL plain' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleDisk('bundles/toolsonly/env.txt'), '# env names of bundle toolsonly\nLOG_LEVEL plain\n');
  assert.equal(bundleRemoteText('bundles/toolsonly/env.txt'), '# env names of bundle toolsonly\nLOG_LEVEL plain\n');

  // o. requirements pins: the first add creates the file, the second lands after the
  // existing pin, the dedup key is the lowercased package name, and a broken pin
  // names its line.
  const ruffPin = 'ruff==0.4.0 --hash=sha256:' + 'b'.repeat(64);
  const uvPin = 'uv==0.5.0 --hash=sha256:' + 'c'.repeat(64);
  r = await postBundle({ action: 'add', bundle: 'gamedev-2d', kind: 'requirements', item: ruffPin });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleDisk('bundles/gamedev-2d/requirements.txt'), `# requirement pins of bundle gamedev-2d\n${ruffPin}\n`);
  r = await postBundle({ action: 'add', bundle: 'gamedev-2d', kind: 'requirements', item: uvPin });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleDisk('bundles/gamedev-2d/requirements.txt'), `# requirement pins of bundle gamedev-2d\n${ruffPin}\n${uvPin}\n`, 'the new pin lands after the existing pin');
  r = await postBundle({ action: 'add', bundle: 'gamedev-2d', kind: 'requirements', item: 'RUFF==9.9.9 --hash=sha256:' + 'd'.repeat(64) });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles/gamedev-2d/requirements.txt: already lists package "ruff"');
  r = await postBundle({ action: 'add', bundle: 'gamedev-2d', kind: 'requirements', item: 'pytest==7.4.0' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles/gamedev-2d/requirements.txt: requirements.txt line 4: not a pinned, hashed line (name==version --hash=sha256:<64 hex>)');

  // p. tools entries: a new tools.json is the 2-space JSON array with the one entry,
  // the next add reformats with both, and the refusals carry the validator's messages.
  const rgTool = { name: 'ripgrep', url: 'https://example.com/rg.zip', sha256: 'a'.repeat(64), unpack: 'zip', bin: 'bin/rg' };
  const fdTool = { name: 'fd', url: 'https://example.com/fd.zip', sha256: 'e'.repeat(64), unpack: 'zip', bin: 'bin/fd' };
  r = await postBundle({ action: 'add', bundle: 'core', kind: 'tools', item: JSON.stringify(rgTool) });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleDisk('bundles/core/tools.json'), `${JSON.stringify([rgTool], null, 2)}\n`, 'the new tools.json is the one entry, 2-space JSON, trailing newline');
  r = await postBundle({ action: 'add', bundle: 'core', kind: 'tools', item: JSON.stringify(fdTool) });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleDisk('bundles/core/tools.json'), `${JSON.stringify([rgTool, fdTool], null, 2)}\n`, 'both entries in the reformatted array');
  r = await postBundle({ action: 'add', bundle: 'core', kind: 'tools', item: JSON.stringify(rgTool) });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'bundles/core/tools.json: already lists tool "ripgrep"');
  r = await postBundle({ action: 'add', bundle: 'core', kind: 'tools', item: JSON.stringify({ ...fdTool, name: 'fd-find', sha256: 'nothex' }) });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles/core/tools.json: tools.json entry 3: "sha256" must be 64 lowercase hex characters');

  // q. a worker move between bundles writes both list files in exactly one commit.
  const commitsBeforeAptMove = bundleCommitCount();
  r = await postBundle({ action: 'move', kind: 'apt', item: 'curl', from: 'toolsonly', to: 'web' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.equal(bundleCommitCount(), commitsBeforeAptMove + 1, 'the move makes exactly one commit');
  assert.deepEqual(bundleStatFiles(body.commit), ['bundles/toolsonly/apt.txt', 'bundles/web/apt.txt']);
  assert.equal(bundleRemoteText('bundles/toolsonly/apt.txt'), 'htop\n');
  assert.equal(bundleRemoteText('bundles/web/apt.txt'), '# apt packages of bundle web\ncurl\n');

  // r. a tool moved by its bare name: between bundles the stored entry travels, and the
  // shelf move drops it everywhere. The body never carries the full entry.
  r = await postBundle({ action: 'move', kind: 'tools', item: 'fd', from: 'core', to: 'gamedev-2d' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.deepEqual(bundleStatFiles(body.commit), ['bundles/core/tools.json', 'bundles/gamedev-2d/tools.json'], 'the between-bundles tool move is one commit with both files');
  assert.equal(bundleRemoteText('bundles/core/tools.json'), `${JSON.stringify([rgTool], null, 2)}\n`, 'fd left the core list');
  assert.equal(bundleRemoteText('bundles/gamedev-2d/tools.json'), `${JSON.stringify([fdTool], null, 2)}\n`, 'fd arrived in the other list with its full stored entry');
  r = await postBundle({ action: 'move', kind: 'tools', item: 'fd', from: 'gamedev-2d', to: 'shelf' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleRemoteText('bundles/gamedev-2d/tools.json'), '[]\n', 'fd left the gamedev list by name');

  // s. removes: the line leaves the file, its header stays, and a missing line is a 404.
  r = await postBundle({ action: 'remove', bundle: 'web', kind: 'apt', item: 'curl' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleDisk('bundles/web/apt.txt'), '# apt packages of bundle web\n', 'the header stays when its last line leaves');
  assert.equal(bundleRemoteText('bundles/web/apt.txt'), '# apt packages of bundle web\n');
  r = await postBundle({ action: 'remove', bundle: 'web', kind: 'apt', item: 'curl' });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'bundles/web/apt.txt: no package "curl"');

  // Repo source through the fake GitHub base: fresh clone, one move, one push, and
  // the bare remote carries both file changes in that one commit.
  const bundleSeed2 = join(tmp, 'bundle-seed-2');
  const bundleBare2 = join(tmp, 'gh', 'demo', 'bundata2.git');
  for (const skill of ['shared', 'nomad']) {
    mkdirSync(join(bundleSeed2, 'user', 'omp', 'agent', 'skills', skill), { recursive: true });
    writeFileSync(join(bundleSeed2, 'user', 'omp', 'agent', 'skills', skill, 'SKILL.md'), fm(`${skill} skill`));
  }
  mkdirSync(join(bundleSeed2, 'bundles', 'core'), { recursive: true });
  writeFileSync(join(bundleSeed2, 'bundles', 'core', 'skills.txt'), 'shared\n');
  mkdirSync(join(bundleSeed2, 'bundles', 'hold'), { recursive: true });
  writeFileSync(join(bundleSeed2, 'bundles', 'hold', 'skills.txt'), 'nomad\n');
  assert.equal(git(['init', '-q', '-b', 'main', bundleSeed2]).status, 0);
  git(['-C', bundleSeed2, 'config', 'user.name', 't']);
  git(['-C', bundleSeed2, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', bundleSeed2, 'add', '-A']).status, 0);
  assert.equal(git(['-C', bundleSeed2, 'commit', '-qm', 'seed']).status, 0);
  assert.equal(git(['init', '-q', '--bare', '-b', 'main', bundleBare2]).status, 0);
  assert.equal(git(['-C', bundleSeed2, 'push', '-q', bundleBare2, 'main']).status, 0);
  r = await postImport(JSON.stringify({ source: 'https://github.com/demo/bundata2.git', kind: 'repo' }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  r = await postBundle({ action: 'move', kind: 'skill', name: 'nomad', from: 'hold', to: 'core' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.equal(body.state.source.importedSha, body.commit, 'state carries the new commit');
  assert.equal(bundleSubject(bundleBare2), 'alate: move skill nomad from hold to core');
  assert.deepEqual(bundleStatFiles(body.commit, bundleBare2), ['bundles/core/skills.txt', 'bundles/hold/skills.txt']);
  assert.equal(bundleRemoteText('bundles/core/skills.txt', bundleBare2), 'shared\nnomad\n');
  assert.equal(bundleRemoteText('bundles/hold/skills.txt', bundleBare2), '');

  // t. turn-on (specs/bundles.md "Editing", ALAT-192): a repo with no bundles/
  // gets bundles/core/ holding every skill and plugin and nothing else, in
  // exactly one commit; no worker list is copied, so a project entry that
  // shares a fleet entry's name keeps the project's own line, and the computed
  // effective list of every project equals the list before; a second click
  // refuses with 409 and no commit.
  const turnSeed = join(tmp, 'turn-seed');
  const turnDir = join(tmp, 'turn-dir');
  const turnBare = join(tmp, 'gh', 'demo', 'turndata.git');
  mkdirSync(join(turnSeed, 'user', 'omp', 'plugins'), { recursive: true });
  writeFileSync(join(turnSeed, 'user', 'omp', 'plugins', 'package.json'), `${JSON.stringify({ dependencies: { 'pony-a': '^1.0.0', '@scope/web-b': '^2.0.0' } }, null, 2)}\n`);
  for (const skill of ['zeta', 'alpha']) {
    mkdirSync(join(turnSeed, 'user', 'omp', 'agent', 'skills', skill), { recursive: true });
    writeFileSync(join(turnSeed, 'user', 'omp', 'agent', 'skills', skill, 'SKILL.md'), fm(`${skill} skill`));
  }
  // A fourth skill root (.pi, a CAPTURE_ROOTS segment): turn-on must list it like any
  // other skill, so the install keeps it once bundles mode pins every project to the
  // lists (ALAT-263).
  mkdirSync(join(turnSeed, 'user', 'pi', 'agent', 'skills', 'pi-skill'), { recursive: true });
  writeFileSync(join(turnSeed, 'user', 'pi', 'agent', 'skills', 'pi-skill', 'SKILL.md'), fm('pi-skill skill'));
  mkdirSync(join(turnSeed, 'workers', 'alpha'), { recursive: true });
  writeFileSync(join(turnSeed, 'workers', 'alpha', 'apt.txt'), 'alpha-pkg\n');
  const turnOwnPin = 'ruff==0.5.0 --hash=sha256:' + 'd'.repeat(64);
  writeFileSync(join(turnSeed, 'workers', 'alpha', 'requirements.txt'), `${turnOwnPin}\n`);
  // alpha's own tools.json holds a fleet-tool name with its own body: the exact
  // override case the turn-on must not invert.
  const turnOwnTool = { name: 'fleet-tool', url: { linux: 'https://example/own.tar.gz', win32: 'https://example/own.zip' }, sha256: 'e'.repeat(64), unpack: 'zip', bin: { linux: 'own', win32: 'own.exe' } };
  writeFileSync(join(turnSeed, 'workers', 'alpha', 'tools.json'), `${JSON.stringify([turnOwnTool])}\n`);
  mkdirSync(join(turnSeed, 'workers', 'beta'), { recursive: true });
  writeFileSync(join(turnSeed, 'workers', 'beta', 'env.txt'), 'BETA_VAR\r\n');
  mkdirSync(join(turnSeed, 'workers', '_all'), { recursive: true });
  writeFileSync(join(turnSeed, 'workers', '_all', 'apt.txt'), 'fleet-pkg\n');
  writeFileSync(join(turnSeed, 'workers', '_all', 'env.txt'), 'FLEET_VAR\r\n');
  const turnFleetPin = 'ruff==0.4.0 --hash=sha256:' + 'a'.repeat(64);
  writeFileSync(join(turnSeed, 'workers', '_all', 'requirements.txt'), `${turnFleetPin}\n`);
  const turnFleetTool = { name: 'fleet-tool', url: { linux: 'https://example/f.tar.gz', win32: 'https://example/f.zip' }, sha256: 'b'.repeat(64), unpack: 'zip', bin: { linux: 'fleet', win32: 'fleet.exe' } };
  writeFileSync(join(turnSeed, 'workers', '_all', 'tools.json'), `${JSON.stringify([turnFleetTool])}\n`);
  mkdirSync(join(turnSeed, 'projects', 'alpha'), { recursive: true });
  mkdirSync(join(turnSeed, 'projects', 'beta'), { recursive: true });
  writeFileSync(join(turnSeed, 'projects', 'alpha', 's.md'), 'alpha context\n');
  writeFileSync(join(turnSeed, 'projects', 'beta', 's.md'), 'beta context\n');
  writeFileSync(join(turnSeed, 'projects', 'projects.json'), `${JSON.stringify({ contextFiles: [], projects: { alpha: ['s.md'], beta: ['s.md'] } }, null, 2)}\n`);
  assert.equal(git(['init', '-q', '-b', 'main', turnSeed]).status, 0);
  git(['-C', turnSeed, 'config', 'user.name', 't']);
  git(['-C', turnSeed, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', turnSeed, 'add', '-A']).status, 0);
  assert.equal(git(['-C', turnSeed, 'commit', '-qm', 'seed']).status, 0);
  assert.equal(git(['init', '-q', '--bare', '-b', 'main', turnBare]).status, 0);
  assert.equal(git(['-C', turnSeed, 'push', '-q', turnBare, 'main']).status, 0);
  assert.equal(git(['clone', '-q', turnBare, turnDir]).status, 0);
  git(['-C', turnDir, 'config', 'user.name', 't']);
  git(['-C', turnDir, 'config', 'user.email', 't@t']);
  const turnDisk = rel => readFileSync(join(turnDir, ...rel.split('/')), 'utf8');
  const turnSubject = () => git(['-C', turnDir, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim();
  const turnSeedSubject = () => git(['--git-dir', turnBare, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim();
  const turnStatFiles = sha => git(['-C', turnDir, 'show', '--stat', '--format=', sha], { encoding: 'utf8' })
    .stdout.split('\n').filter(l => l.includes(' | ')).map(l => l.split(' | ')[0].trim()).sort();
  const turnCommitCount = () => Number(git(['-C', turnDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim());
  r = await postImport(JSON.stringify({ source: turnDir }));
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.state.inventory.bundles.length, 0, 'the pre-state holds no bundles');
  assert.ok(body.state.inventory.user.skills.every(s => s.shelf === false), 'nothing is on the shelf before turn-on');

  const turnCommitsBefore = turnCommitCount();
  r = await postBundle({ action: 'turn-on' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.match(body.commit, /^[0-9a-f]{40}$/);
  assert.equal(body.pushed, true);
  assert.equal(turnSubject(), 'alate: turn on bundles with core');
  assert.equal(turnSeedSubject(), 'alate: turn on bundles with core', 'the commit pushed to the origin');
  assert.equal(turnCommitCount(), turnCommitsBefore + 1, 'the turn-on is exactly one commit');
  assert.deepEqual(turnStatFiles(body.commit), ['bundles/core/plugins.txt', 'bundles/core/skills.txt'], 'the one commit carries only the two name lists');
  assert.equal(turnDisk('bundles/core/skills.txt'), '# skills of bundle core\n# one name per line; # comments and blank lines are ignored\nalpha\npi-skill\nzeta\n', 'every skill that installs today, from every skill root, sorted');
  assert.equal(turnDisk('bundles/core/plugins.txt'), '# plugins of bundle core\n# one name per line; # comments and blank lines are ignored\n@scope/web-b\npony-a\n', 'every plugin that installs today, sorted');
  for (const file of ['apt.txt', 'tools.json', 'env.txt', 'requirements.txt']) {
    assert.ok(!existsSync(join(turnDir, 'bundles', 'core', file)), `no ${file} lands in core: core merges first and would flip the project-first fleet precedence, and fleet apt has no consumer`);
    assert.equal(turnDisk(`workers/_all/${file}`), readFileSync(join(turnSeed, 'workers', '_all', file), 'utf8'), `the fleet ${file} stays untouched`);
  }

  const turnInv = body.state.inventory;
  assert.deepEqual(turnInv.warnings, [], 'the turned-on repo scans without warnings');
  assert.deepEqual(turnInv.bundles.map(b => b.name), ['core']);
  assert.deepEqual(turnInv.user.skills.map(s => [s.name, s.bundles, s.shelf]), [['alpha', ['core'], false], ['zeta', ['core'], false], ['pi-skill', ['core'], false]], 'every skill is global through core, none on the shelf');
  assert.deepEqual(turnInv.user.skills.find(s => s.name === 'pi-skill'), { name: 'pi-skill', origin: 'pi/agent/skills', path: 'user/pi/agent/skills/pi-skill/SKILL.md', description: 'pi-skill skill', bundles: ['core'], shelf: false }, 'the fourth-root skill is inventoried like any other');
  assert.deepEqual(turnInv.user.plugins.map(p => [p.name, p.bundles, p.shelf]), [['pony-a', ['core'], false], ['@scope/web-b', ['core'], false]], 'every plugin rides core');
  // The computed effective list of every project equals the list before the
  // action: all skills and plugins (global through core), and the worker items
  // are exactly the project's own lists, computed here from the fixture bytes —
  // a project pin or tool that shares a fleet name keeps the project's line.
  const ownLines = (project, file) => mergeLineSources([[`workers/${project}`, readFileSync(join(turnSeed, 'workers', project, file))]], file === 'requirements.txt' ? { keyOf: line => line.trim().split(/\s+/)[0].split('==')[0].toLowerCase() } : file === 'env.txt' ? { lastWins: true } : {});
  const ownTools = project => mergeNamedSources([[`workers/${project}`, JSON.parse(readFileSync(join(turnSeed, 'workers', project, 'tools.json'), 'utf8')).map(e => e.name)]]);
  const alphaEff = turnInv.projects.named.find(p => p.name === 'alpha').effective;
  const betaEff = turnInv.projects.named.find(p => p.name === 'beta').effective;
  assert.deepEqual(alphaEff.skills, [{ item: 'alpha', source: 'core' }, { item: 'pi-skill', source: 'core' }, { item: 'zeta', source: 'core' }]);
  assert.deepEqual(alphaEff.plugins, [{ item: '@scope/web-b', source: 'core' }, { item: 'pony-a', source: 'core' }], 'the effective list keeps the core file order');
  assert.deepEqual(alphaEff.apt, ownLines('alpha', 'apt.txt'), 'alpha apt stays its own list, no fleet package joins');
  assert.deepEqual(alphaEff.env, [], 'alpha has no own env list and gains none');
  assert.deepEqual(alphaEff.requirements, ownLines('alpha', 'requirements.txt'), 'the project pin beats the fleet pin of the same package');
  assert.deepEqual(alphaEff.requirements[0].item, turnOwnPin);
  assert.notEqual(alphaEff.requirements[0].item, turnFleetPin, 'the fleet pin never replaces the project pin');
  assert.deepEqual(alphaEff.tools, ownTools('alpha'), 'the project tool entry with a fleet name keeps its own body');
  assert.deepEqual(betaEff.skills, [{ item: 'alpha', source: 'core' }, { item: 'pi-skill', source: 'core' }, { item: 'zeta', source: 'core' }]);
  assert.deepEqual(betaEff.plugins, [{ item: '@scope/web-b', source: 'core' }, { item: 'pony-a', source: 'core' }]);
  assert.deepEqual(betaEff.apt, []);
  assert.deepEqual(betaEff.env, ownLines('beta', 'env.txt'), 'beta env stays its own list');
  assert.deepEqual(betaEff.requirements, []);
  assert.deepEqual(betaEff.tools, []);

  const turnCommitsAfter = turnCommitCount();
  r = await postBundle({ action: 'turn-on' });
  assert.equal(r.status, 409, 'a second turn-on click does nothing');
  assert.equal((await r.json()).error, 'bundles: the data repo already holds bundles content');
  assert.equal(turnCommitCount(), turnCommitsAfter, 'the second click makes no commit');
  assert.equal(turnDisk('bundles/core/skills.txt'), '# skills of bundle core\n# one name per line; # comments and blank lines are ignored\nalpha\npi-skill\nzeta\n');

  // u. turn-on never writes a name the install refuses (ALAT-262). The known plugin set
  // holds the omp installed-plugin form name@marketplace (the installed_plugins.json
  // keys), so the turn-on lists it and the install must accept it; a skill folder name
  // outside the name rule (the structure gate checks only the frontmatter name) refuses
  // the turn-on with 400 before any write, so no later provision breaks.
  const mktSeed = join(tmp, 'mkt-seed');
  const mktDir = join(tmp, 'mkt-dir');
  const mktBare = join(tmp, 'gh', 'demo', 'mktdata.git');
  mkdirSync(join(mktSeed, 'user', 'omp', 'plugins'), { recursive: true });
  writeFileSync(join(mktSeed, 'user', 'omp', 'plugins', 'installed_plugins.json'), `${JSON.stringify({ version: 2, plugins: { 'superpowers@claude-plugins-official': [] } }, null, 2)}\n`);
  mkdirSync(join(mktSeed, 'user', 'omp', 'agent', 'skills', 'plain-skill'), { recursive: true });
  writeFileSync(join(mktSeed, 'user', 'omp', 'agent', 'skills', 'plain-skill', 'SKILL.md'), '---\nname: plain-skill\ndescription: plain skill\n---\n');
  assert.equal(git(['init', '-q', '-b', 'main', mktSeed]).status, 0);
  git(['-C', mktSeed, 'config', 'user.name', 't']);
  git(['-C', mktSeed, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', mktSeed, 'add', '-A']).status, 0);
  assert.equal(git(['-C', mktSeed, 'commit', '-qm', 'seed']).status, 0);
  assert.equal(git(['init', '-q', '--bare', '-b', 'main', mktBare]).status, 0);
  assert.equal(git(['-C', mktSeed, 'push', '-q', mktBare, 'main']).status, 0);
  assert.equal(git(['clone', '-q', mktBare, mktDir]).status, 0);
  git(['-C', mktDir, 'config', 'user.name', 't']);
  git(['-C', mktDir, 'config', 'user.email', 't@t']);
  const mktCommitCount = () => Number(git(['-C', mktDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim());
  r = await postImport(JSON.stringify({ source: mktDir }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  const mktCommitsBefore = mktCommitCount();
  r = await postBundle({ action: 'turn-on' });
  const mktBody = await r.json();
  assert.equal(r.status, 200, JSON.stringify(mktBody));
  assert.match(mktBody.commit, /^[0-9a-f]{40}$/);
  assert.equal(mktCommitCount(), mktCommitsBefore + 1, 'the turn-on is exactly one commit');
  assert.equal(bundleDisk('bundles/core/plugins.txt', mktDir), '# plugins of bundle core\n# one name per line; # comments and blank lines are ignored\nsuperpowers@claude-plugins-official\n', 'the installed-plugin name rides core verbatim');
  assert.equal(bundleDisk('bundles/core/skills.txt', mktDir), '# skills of bundle core\n# one name per line; # comments and blank lines are ignored\nplain-skill\n');
  assert.deepEqual(mktBody.state.inventory.warnings, [], 'the marketplace name is known, so the scan warns nothing');
  // The install accepts the turned-on repo (today it exits 1 on the written core list).
  const mktHome = join(tmp, 'mkt-home');
  const mktInstall = spawnSync(process.execPath, [join(repoRoot, 'install-user.mjs'), '--home', mktHome, '--data', mktDir], { encoding: 'utf8', env: { ...serverEnv, HOME: mktHome, USERPROFILE: mktHome }, timeout: 120_000 });
  assert.equal(mktInstall.status, 0, `install-user refused the turned-on repo: ${String(mktInstall.stderr).slice(-400)}`);
  assert.ok(existsSync(join(mktHome, '.omp', 'agent', 'skills', 'plain-skill', 'SKILL.md')), 'the core skill installs into the home roots');

  // A known skill whose folder name the name rule refuses (a frontmatter name passes the
  // structure gate) refuses the turn-on with 400 before any write; the refusal names
  // every bad known name, not only the first (ALAT-262).
  const foldDir = join(tmp, 'fold-dir');
  mkdirSync(join(foldDir, 'user', 'omp', 'agent', 'skills', 'Foo_Bar'), { recursive: true });
  writeFileSync(join(foldDir, 'user', 'omp', 'agent', 'skills', 'Foo_Bar', 'SKILL.md'), '---\nname: foo-bar\ndescription: folded folder\n---\n');
  mkdirSync(join(foldDir, 'user', 'omp', 'agent', 'skills', 'Other_Bad'), { recursive: true });
  writeFileSync(join(foldDir, 'user', 'omp', 'agent', 'skills', 'Other_Bad', 'SKILL.md'), '---\nname: other-bad\ndescription: other folded folder\n---\n');
  r = await postImport(JSON.stringify({ source: foldDir }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  r = await postBundle({ action: 'turn-on' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles/core/skills.txt:3: "Foo_Bar" is not a valid skill name; bundles/core/skills.txt:4: "Other_Bad" is not a valid skill name', 'the refusal names every bad known name');
  assert.ok(!existsSync(join(foldDir, 'bundles')), 'the refused turn-on wrote nothing');
  const foldHome = join(tmp, 'fold-home');
  const foldInstall = spawnSync(process.execPath, [join(repoRoot, 'install-user.mjs'), '--home', foldHome, '--data', foldDir], { encoding: 'utf8', env: { ...serverEnv, HOME: foldHome, USERPROFILE: foldHome }, timeout: 120_000 });
  assert.equal(foldInstall.status, 0, `install-user refused the untouched repo: ${String(foldInstall.stderr).slice(-400)}`);

  // v. The turn-on lists a name that two snapshot skill directories share (ALAT-323
  // send-back): core names never install into a per-project folder (each snapshot dir
  // keeps its own home rel), so the turn-on's core list never creates content that a
  // later provision refuses. The turned-on repo installs, and both copies land at
  // their own paths.
  const sharedSeed = join(tmp, 'shared-seed');
  const sharedDir = join(tmp, 'shared-dir');
  const sharedBare = join(tmp, 'gh', 'demo', 'shareddata.git');
  mkdirSync(join(sharedSeed, 'user', 'omp', 'agent', 'skills', 'dup'), { recursive: true });
  writeFileSync(join(sharedSeed, 'user', 'omp', 'agent', 'skills', 'dup', 'SKILL.md'), '---\nname: dup\ndescription: omp copy\n---\nBody A\n');
  mkdirSync(join(sharedSeed, 'user', 'agents', 'skills', 'dup'), { recursive: true });
  writeFileSync(join(sharedSeed, 'user', 'agents', 'skills', 'dup', 'SKILL.md'), '---\nname: dup\ndescription: agents copy\n---\nBody B\n');
  assert.equal(git(['init', '-q', '-b', 'main', sharedSeed]).status, 0);
  git(['-C', sharedSeed, 'config', 'user.name', 't']);
  git(['-C', sharedSeed, 'config', 'user.email', 't@t']);
  assert.equal(git(['-C', sharedSeed, 'add', '-A']).status, 0);
  assert.equal(git(['-C', sharedSeed, 'commit', '-qm', 'seed']).status, 0);
  assert.equal(git(['init', '-q', '--bare', '-b', 'main', sharedBare]).status, 0);
  assert.equal(git(['-C', sharedSeed, 'push', '-q', sharedBare, 'main']).status, 0);
  assert.equal(git(['clone', '-q', sharedBare, sharedDir]).status, 0);
  git(['-C', sharedDir, 'config', 'user.name', 't']);
  git(['-C', sharedDir, 'config', 'user.email', 't@t']);
  r = await postImport(JSON.stringify({ source: sharedDir }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  const sharedHomeBefore = join(tmp, 'shared-home-before');
  const sharedInstallBefore = spawnSync(process.execPath, [join(repoRoot, 'install-user.mjs'), '--home', sharedHomeBefore, '--data', sharedDir], { encoding: 'utf8', env: { ...serverEnv, HOME: sharedHomeBefore, USERPROFILE: sharedHomeBefore }, timeout: 120_000 });
  assert.equal(sharedInstallBefore.status, 0, `install-user refused the repo before the turn-on: ${String(sharedInstallBefore.stderr).slice(-400)}`);
  r = await postBundle({ action: 'turn-on' });
  const sharedBody = await r.json();
  assert.equal(r.status, 200, JSON.stringify(sharedBody));
  assert.match(sharedBody.commit, /^[0-9a-f]{40}$/);
  assert.equal(bundleDisk('bundles/core/skills.txt', sharedDir), '# skills of bundle core\n# one name per line; # comments and blank lines are ignored\ndup\n');
  const sharedHomeAfter = join(tmp, 'shared-home-after');
  const sharedInstall = spawnSync(process.execPath, [join(repoRoot, 'install-user.mjs'), '--home', sharedHomeAfter, '--data', sharedDir], { encoding: 'utf8', env: { ...serverEnv, HOME: sharedHomeAfter, USERPROFILE: sharedHomeAfter }, timeout: 120_000 });
  assert.equal(sharedInstall.status, 0, `install-user refused the turned-on repo: ${String(sharedInstall.stderr).slice(-400)}`);
  assert.ok(existsSync(join(sharedHomeAfter, '.omp', 'agent', 'skills', 'dup', 'SKILL.md')), 'the omp copy installs at its own path');
  assert.ok(existsSync(join(sharedHomeAfter, '.agents', 'skills', 'dup', 'SKILL.md')), 'the agents copy installs at its own path');

  // The pushed flag of the shared write path: a source with no upstream commits locally,
  // so both write routes answer pushed false with the no-upstream warning. The upstream
  // side of the same mapping is asserted on every earlier bundle action and on the entry
  // create below.
  {
    const localSeed = join(tmp, 'no-upstream-seed');
    mkdirSync(join(localSeed, 'user', 'omp', 'agent', 'rules'), { recursive: true });
    writeFileSync(join(localSeed, 'user', 'omp', 'agent', 'rules', 'local-rule.md'), fm('local rule'));
    assert.equal(git(['init', '-q', '-b', 'main', localSeed]).status, 0);
    git(['-C', localSeed, 'config', 'user.name', 't']);
    git(['-C', localSeed, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', localSeed, 'add', '-A']).status, 0);
    assert.equal(git(['-C', localSeed, 'commit', '-qm', 'seed']).status, 0);
    r = await postImport(JSON.stringify({ source: localSeed }));
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    r = await postBundle({ action: 'create', name: 'localonly' });
    body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.pushed, false, 'the bundle commit stayed local without an upstream');
    assert.equal(body.warning, 'no upstream configured; the commit stayed local');
    const postEntryProbe = b => fetch(new URL('/api/entry', base), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify(b) });
    r = await postEntryProbe({ action: 'create', kind: 'rule', name: 'local-rule-two', content: fm('local rule two') });
    body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.pushed, false, 'the entry commit stayed local without an upstream');
  }

  // Index create and delete through POST /api/entry (specs/index-create-delete.md): each
  // save is one commit that carries the entry and its references, on the path source.
  r = await postImport(JSON.stringify({ source: bundleDir }));
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  const postEntry = async b => fetch(new URL('/api/entry', base), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify(b) });
  const ownOf = () => JSON.parse(bundleRemoteText('upstreams.json')).own;
  // A rule that nothing covers: the repo has no upstreams.json yet, so the save creates it.
  r = await postEntry({ action: 'create', kind: 'rule', name: 'rule-one', content: fm('rule one') });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true, 'the entry commit pushed to the bare remote');
  assert.deepEqual(bundleStatFiles(body.commit), ['rule-one.md', 'upstreams.json'], 'one commit: the rule and its origin');
  assert.deepEqual(ownOf(), ['rule-one.md']);
  // A skill with a bundle: SKILL.md, the exact own path, and the bundle line in one commit.
  r = await postEntry({ action: 'create', kind: 'skill', name: 'made-here', bundle: 'core', content: fm('made here') });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(bundleSubject(), 'alate: add skill made-here');
  assert.deepEqual(bundleStatFiles(body.commit), ['bundles/core/skills.txt', 'upstreams.json', 'user/omp/agent/skills/made-here/SKILL.md']);
  assert.deepEqual(ownOf(), ['rule-one.md', 'user/omp/agent/skills/made-here']);
  assert.ok(bundleRemoteText('bundles/core/skills.txt').split('\n').includes('made-here'), 'the bundle lists the new skill');
  // An unknown bundle refuses before any write.
  const entryCommits0 = bundleCommitCount();
  r = await postEntry({ action: 'create', kind: 'skill', name: 'other', bundle: 'nope', content: fm('other') });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'bundles: unknown bundle "nope"');
  assert.equal(bundleCommitCount(), entryCommits0, 'the refusal makes no commit');
  // A project: AGENTS.md and the projects.json key in one commit; a second create refuses.
  r = await postEntry({ action: 'create', kind: 'project', name: 'gamma', content: '# gamma\n' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.deepEqual(bundleStatFiles(body.commit), ['projects/gamma/AGENTS.md', 'projects/projects.json']);
  assert.deepEqual(JSON.parse(bundleRemoteText('projects/projects.json')).projects.gamma, { extras: [], bundles: [] });
  r = await postEntry({ action: 'create', kind: 'project', name: 'gamma', content: '# gamma\n' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'project "gamma" already exists');
  // Deleting the skill takes its files, its own entry, and its bundle line.
  r = await postEntry({ action: 'delete', kind: 'skill', name: 'made-here' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.deepEqual(bundleStatFiles(body.commit), ['bundles/core/skills.txt', 'upstreams.json', 'user/omp/agent/skills/made-here/SKILL.md']);
  assert.deepEqual(ownOf(), ['rule-one.md']);
  assert.ok(!bundleRemoteText('bundles/core/skills.txt').split('\n').includes('made-here'), 'the bundle line is gone');
  // Deleting the project takes its folder and its key.
  r = await postEntry({ action: 'delete', kind: 'project', name: 'gamma' });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.deepEqual(bundleStatFiles(body.commit), ['projects/gamma/AGENTS.md', 'projects/projects.json']);
  assert.ok(!Object.hasOwn(JSON.parse(bundleRemoteText('projects/projects.json')).projects, 'gamma'), 'the key is gone');
  r = await postEntry({ action: 'delete', kind: 'skill', name: 'made-here' });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'no skill "made-here"');

  assert.deepEqual(readdirSync(serverTmp).filter(name => /^alate-(?:dashboard|snapshot)-/.test(name)), [], 'the editor removed its temp clones');

  console.log('server ok');

  // Kill the editor server before the LAN section reuses `child`, or it leaks the event loop open.
  await new Promise(resolve => { child.once('close', resolve); child.kill(); });

  // 79. Non-loopback guard: with --host 0.0.0.0 every dashboard route that reads or
  // changes state needs the key (Bearer token or login cookie); loopback stays key-free
  // (every earlier section ran unauthenticated on the default loopback bind). The log line
  // must name the bind the socket holds: fastify's listen() return maps 0.0.0.0 back to
  // 127.0.0.1, which read like a loopback bind under compose (image env ALATE_HOST=0.0.0.0).
  {
    const lanConfig = join(tmp, 'server-config-lan.json');
    const lanDb = join(tmp, 'state-lan.db');
    child = spawnServer(['--port', '0', '--host', '0.0.0.0', '--config', lanConfig, '--db', lanDb]);
    try {
      let lanKey = '';
      const lanBase = await new Promise((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/0\.0\.0\.0:\d+)\n/.exec(buf);
          if (k) lanKey = k[1];
          if (k && l) resolve(l[1]);
        });
        child.once('exit', code => reject(new Error(`lan server exited early (${code})`)));
        setTimeout(() => reject(new Error(`lan server did not start; got: ${buf}`)), 10_000).unref();
      });
      const lanGet = (path, headers = {}) => fetch(new URL(path, lanBase), { headers });
      const lanPost = (path, body, headers = {}) => fetch(new URL(path, lanBase), { method: 'POST', headers, body });
      const lanPut = (body, headers = {}) => fetch(new URL('/api/file', lanBase), { method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      const lanDel = (body, headers = {}) => fetch(new URL('/api/file', lanBase), { method: 'DELETE', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      // ponytail: not '/api/import' inline — the bare-specifier scan reads import + quote as an import statement
      const importPath = '/api/' + 'import';
      const lanOrigin = `http://${new URL(lanBase).host}`;

      let r2 = await lanGet('/api/state');
      assert.equal(r2.status, 401, 'state needs auth off loopback');
      r2 = await lanGet('/api/settings');
      assert.equal(r2.status, 401, 'settings read needs auth off loopback');
      r2 = await lanGet('/api/files');
      assert.equal(r2.status, 401, 'the file index needs auth off loopback');
      r2 = await lanGet('/api/file?path=seed.md');
      assert.equal(r2.status, 401, 'a file read needs auth off loopback');
      r2 = await lanPut({ path: 'seed.md', content: 'x', base: null });
      assert.equal(r2.status, 401, 'a file write needs auth off loopback');
      r2 = await lanDel({ path: 'seed.md', base: null });
      assert.equal(r2.status, 401, 'a file deletion needs auth off loopback');
      r2 = await lanPost(importPath, JSON.stringify({ source: origin }), { 'Content-Type': 'application/json' });
      assert.equal(r2.status, 401, 'import needs auth off loopback');
      r2 = await lanPost('/api/settings', JSON.stringify({ autoUpdate: true }), { 'Content-Type': 'application/json' });
      assert.equal(r2.status, 401, 'settings write needs auth off loopback');
      r2 = await lanPost('/api/key', undefined);
      assert.equal(r2.status, 401, 'key rotation needs auth off loopback');
      r2 = await lanGet('/app.js');
      assert.equal(r2.status, 200, 'the login page assets stay public');
      r2 = await lanGet('/theme.js');
      assert.equal(r2.status, 200, 'the theme bootstrap stays public');
      r2 = await lanGet('/sw.js');
      assert.equal(r2.status, 200, 'install assets stay public');
      r2 = await lanGet('/manifest.webmanifest');
      assert.equal(r2.status, 200, 'install assets stay public');

      // Login: the wrong key is refused, the right key sets an HttpOnly SameSite=Strict
      // cookie and the key itself never travels back in a body or the cookie.
      r2 = await lanPost('/api/login', JSON.stringify({ key: 'wrong-key' }), { 'Content-Type': 'application/json' });
      assert.equal(r2.status, 401);
      r2 = await lanPost('/api/login', JSON.stringify({ key: 42 }), { 'Content-Type': 'application/json' });
      assert.equal(r2.status, 401, 'a non-string key is refused');
      r2 = await lanPost('/api/login', JSON.stringify({ key: lanKey }), { 'Content-Type': 'application/json' });
      assert.equal(r2.status, 200);
      const loginBody = await r2.json();
      assert.deepEqual(loginBody, { ok: true });
      assert.ok(!JSON.stringify(loginBody).includes(lanKey), 'login never sends the key back');
      const setCookie = r2.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /alate_session=[a-f0-9]{64}/, 'the cookie carries a 64-hex session id');
      assert.match(setCookie, /HttpOnly/, 'the session cookie is HttpOnly');
      assert.match(setCookie, /SameSite=Strict/, 'the session cookie is SameSite=Strict');
      assert.match(setCookie, /(?:^|;\s*)Path=\/api(?:;|$)/, 'the session cookie is scoped to /api');
      assert.ok(setCookie.includes('Max-Age=2592000'), 'thirty-day session');
      const cookie = setCookie.split(';')[0];
      // Session ids are random: a second login gets a new id, and no id derives from the key.
      r2 = await lanPost('/api/login', JSON.stringify({ key: lanKey }), { 'Content-Type': 'application/json' });
      assert.equal(r2.status, 200, 'a second login with the right key passes');
      const cookie2 = (r2.headers.get('set-cookie') ?? '').split(';')[0];
      const sessionId = c => /^alate_session=([a-f0-9]{64})$/.exec(c)?.[1];
      assert.ok(sessionId(cookie) && sessionId(cookie2), 'both logins set a 64-hex session id');
      assert.notEqual(sessionId(cookie2), sessionId(cookie), 'two logins get two different session ids');
      const keyDerived = createHash('sha256').update(`alate-session:${lanKey}`).digest('hex');
      assert.ok(![sessionId(cookie), sessionId(cookie2)].includes(keyDerived), 'no session id derives from the key');
      r2 = await lanGet('/api/state', { cookie: cookie2 });
      assert.equal(r2.status, 200, 'the second session reads state');

      r2 = await lanGet('/api/state', { cookie });
      assert.equal(r2.status, 200, 'the session cookie reads state');
      r2 = await lanGet('/api/settings', { cookie });
      assert.equal(r2.status, 200, 'the session cookie reads settings');
      r2 = await fetch(new URL('/api/state', lanBase), { method: 'HEAD', headers: { cookie } });
      assert.equal(r2.status, 200, 'HEAD rides the GET guard');
      // CSRF: a cookie write must carry a same-origin Origin header.
      r2 = await lanPost('/api/settings', JSON.stringify({ autoUpdate: true }), { 'Content-Type': 'application/json', cookie });
      assert.equal(r2.status, 401, 'a cookie write without Origin is refused');
      r2 = await lanPost('/api/settings', JSON.stringify({ autoUpdate: true }), { 'Content-Type': 'application/json', cookie, origin: 'https://evil.example' });
      assert.equal(r2.status, 401, 'a cross-site cookie write is refused');
      r2 = await lanPost('/api/settings', JSON.stringify({ autoUpdate: true }), { 'Content-Type': 'application/json', cookie, origin: lanOrigin });
      assert.equal(r2.status, 200, 'a same-origin cookie write passes');
      // Header shapes the guard must not accept: junk before the scheme, a malformed
      // Origin, a second cookie before the session, and HEAD without Origin.
      r2 = await lanGet('/api/state', { authorization: `junk Bearer ${lanKey}` });
      assert.equal(r2.status, 401, 'a padded bearer header is refused');
      r2 = await lanPost('/api/settings', JSON.stringify({ autoUpdate: true }), { 'Content-Type': 'application/json', cookie, origin: 'not a url' });
      assert.equal(r2.status, 401, 'a malformed Origin is refused');
      r2 = await lanGet('/api/state', { cookie: `other=1; ${cookie}` });
      assert.equal(r2.status, 200, 'the session is found behind another cookie');
      r2 = await lanPost('/api/settings', JSON.stringify({ autoUpdate: true }), { 'Content-Type': 'application/json', cookie: `other=1; ${cookie}`, origin: lanOrigin });
      assert.equal(r2.status, 200, 'a cookie write behind another cookie passes');
      // A sibling service on the same host name can set its own alate_session cookie: an id
      // this server never issued must not block a valid one behind it, and alone it opens nothing.
      const unissued = `alate_session=${'0'.repeat(64)}`;
      r2 = await lanGet('/api/state', { cookie: `${unissued}; ${cookie}` });
      assert.equal(r2.status, 200, 'an unissued session id before the valid one does not block it');
      r2 = await lanGet('/api/state', { cookie: unissued });
      assert.equal(r2.status, 401, 'an unissued session id alone is refused');
      // Bearer works for scripts on the network bind.
      r2 = await lanGet('/api/state', { authorization: `Bearer ${lanKey}` });
      assert.equal(r2.status, 200, 'the Bearer key reads state off loopback');
      r2 = await lanPost(importPath, JSON.stringify({ source: origin }), { 'Content-Type': 'application/json', authorization: `Bearer ${lanKey}` });
      assert.equal(r2.status, 200, JSON.stringify(await r2.json()));
      // Replay: a cookie leaks to a sibling port on the same host, and a non-browser client
      // sets a same-origin Origin itself. A session alone must not rotate the key.
      r2 = await lanPost('/api/key', undefined, { cookie, origin: lanOrigin });
      assert.equal(r2.status, 403, 'a replayed session without the current key cannot rotate');
      assert.deepEqual(await r2.json(), { error: 'current key required' }, 'the 403 names the missing proof');
      assert.equal(JSON.parse(readFileSync(lanConfig, 'utf8')).apiKey, lanKey, 'the key file is unchanged after the replay');
      r2 = await lanGet('/api/state', { authorization: `Bearer ${lanKey}` });
      assert.equal(r2.status, 200, 'the old key still works after the replay');
      r2 = await lanGet('/api/state', { cookie });
      assert.equal(r2.status, 200, 'the session still reads state after the refused replay');
      const lanUrl = new URL(lanBase);
      const siblingOrigin = `http://${lanUrl.hostname}:${Number(lanUrl.port) + 1}`;
      r2 = await lanPost('/api/key', undefined, { cookie, origin: siblingOrigin });
      assert.equal(r2.status, 401, 'a replay with a sibling-port Origin is refused by the guard');
      assert.equal(JSON.parse(readFileSync(lanConfig, 'utf8')).apiKey, lanKey, 'the key file is unchanged after the sibling-port replay');
      // The current key in the body proves the caller, so the dashboard rotates with a session.
      // Rotation clears the session store: every session ends, not only the rotating one.
      const preRotationKey = lanKey;
      r2 = await lanPost('/api/key', JSON.stringify({ key: lanKey }), { 'Content-Type': 'application/json', cookie, origin: lanOrigin });
      assert.equal(r2.status, 200, 'a session plus the current key in the body rotates the key');
      lanKey = (await r2.json()).key;
      assert.equal(typeof lanKey, 'string', 'the rotation returns the new key');
      assert.notEqual(lanKey, preRotationKey, 'the rotation issues a different key');
      assert.equal(JSON.parse(readFileSync(lanConfig, 'utf8')).apiKey, lanKey, 'the new key is persisted');
      r2 = await lanGet('/api/state', { cookie });
      assert.equal(r2.status, 401, 'the rotating session ends with the rotation');
      r2 = await lanGet('/api/state', { cookie: cookie2 });
      assert.equal(r2.status, 401, 'the second session ends too: rotation clears the session store');
      r2 = await lanGet('/api/state', { authorization: `Bearer ${preRotationKey}` });
      assert.equal(r2.status, 401, 'the old key stops working after the rotation');
      // A Bearer rotation needs no body. It also clears the session store, so every cookie session ends.
      r2 = await lanPost('/api/login', JSON.stringify({ key: lanKey }), { 'Content-Type': 'application/json' });
      assert.equal(r2.status, 200, 'the new key logs in');
      const cookie3 = (r2.headers.get('set-cookie') ?? '').split(';')[0];
      r2 = await lanGet('/api/state', { cookie: cookie3 });
      assert.equal(r2.status, 200, 'the fresh session reads state');
      r2 = await lanPost('/api/key', undefined, { authorization: `Bearer ${lanKey}` });
      assert.equal(r2.status, 200, 'the Bearer key rotates without a body');
      lanKey = (await r2.json()).key;
      r2 = await lanGet('/api/state', { cookie: cookie3 });
      assert.equal(r2.status, 401, 'the session ends with the Bearer rotation');
      r2 = await lanGet('/api/state', { authorization: `Bearer ${lanKey}` });
      assert.equal(r2.status, 200, 'the new key works');
      r2 = await lanGet('/api/files', { authorization: `Bearer ${lanKey}` });
      assert.equal(r2.status, 200, 'the key opens the file index off loopback');
    } finally {
      await new Promise(resolve => { child.once('close', resolve); child.kill(); });
    }
  }

  // Property checks (fuzz tier via forAll in lib/data.mjs): cmpVer (lib/updates.mjs, a
  // Stryker-mutated file) is a total order and agrees with a simple reference.
  // Gate: 200 runs, fixed seed 42; PROP_RUNS=<n> re-seeds randomly for the review deep tier.
  {
    const sign = d => Math.sign(d);
    // Reference: strip one leading v/V, compare dot segments by numeric prefix (missing or
    // junk segment counts as 0). Pinned pairs document the shapes callers rely on.
    const refCmp = (a, b) => {
      const seg = v => String(v).replace(/^[vV]/, '').split('.').map(s => { const m = /^\d+/.exec(s); return m ? Number(m[0]) : 0; });
      const A = seg(a), B = seg(b);
      for (let i = 0; i < Math.max(A.length, B.length); i++) {
        const d = (A[i] ?? 0) - (B[i] ?? 0);
        if (d !== 0) return Math.sign(d);
      }
      return 0;
    };
    for (const [a, b, expected] of [['v1.2', '1.2.0', 0], ['1.10.0', '1.9.9', 1], ['1.2.3', '1.2.10', -1], ['1.0.0-rc.1', '1.0.0', 1], ['junk', '0.0.0', 0]])
      assert.equal(sign(cmpVer(a, b)), expected, `cmpVer(${a}, ${b})`);
    const ver = rand => `${rand() < 0.3 ? 'v' : ''}${1 + Math.floor(rand() * 9)}${rand() < 0.6 ? `.${Math.floor(rand() * 20)}` : ''}${rand() < 0.4 ? `.${Math.floor(rand() * 20)}` : ''}${rand() < 0.15 ? '-rc.1' : ''}`;
    forAll(rand => [ver(rand), ver(rand)], ([a, b]) => {
      assert.equal(sign(cmpVer(a, b)), refCmp(a, b), `agrees with the reference: ${a} vs ${b}`);
      assert.ok(sign(cmpVer(a, b)) === -sign(cmpVer(b, a)), `antisymmetric: ${a} vs ${b}`); // === identifies 0 and -0
    });
    forAll(rand => [ver(rand), ver(rand), ver(rand)], ([a, b, c]) => {
      if (sign(cmpVer(a, b)) <= 0 && sign(cmpVer(b, c)) <= 0)
        assert.ok(sign(cmpVer(a, c)) <= 0, `transitive: ${a} <= ${b} <= ${c}`);
    });
  }
// Mutation survivors covered by this section: lib/updates.mjs ====
{
  const { initUpdates, cmpVer, cmpSemver, checkUpdates, loadUpdates } = await import('./lib/updates.mjs');
  const daysAgo = n => new Date(Date.now() - n * 86_400_000).toISOString();
  const plusDays = (iso, n) => new Date(Date.parse(iso) + n * 86_400_000).toISOString();
  const old30 = daysAgo(30), fresh2 = daysAgo(2);
  const b64 = s => Buffer.from(s).toString('base64');

  // A local fake for the four upstream API bases; each test installs its own handler.
  let handler = null;
  const hits = [];
  const fakeUp = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    hits.push({ p: url.pathname, q: Object.fromEntries(url.searchParams), auth: req.headers.authorization ?? null });
    const r = handler ? handler(url) : null;
    // 'hang': accept the request and never answer (the stalled upstream for timeout tests).
    if (r === 'hang') return;
    // [code, body, 'abort']: send headers and part of the body, then cut the connection.
    if (r?.[2] === 'abort') { res.writeHead(r[0], { 'content-length': '1000' }); return void res.write(String(r[1]), () => setTimeout(() => res.destroy(), 20)); }
    // [code, body, 'stall']: send headers and part of the body, then hold the connection
    // open forever (the stalled upstream for body-timeout tests; the section's teardown
    // runs closeAllConnections).
    if (r?.[2] === 'stall') { res.writeHead(r[0], { 'content-length': '1000' }); return void res.write(String(r[1])); }
    // [code, body, { header: value ]: extra response headers (rate-limit fixtures).
    res.writeHead(r ? r[0] : 404, {
      'content-type': typeof r?.[1] === 'string' ? 'application/xml' : 'application/json',
      ...(r && typeof r[2] === 'object' ? r[2] : null),
    });
    res.end(typeof r?.[1] === 'string' ? r[1] : JSON.stringify(r ? r[1] : { message: 'no fixture' }));
  });
  await new Promise(resolve => fakeUp.listen(0, '127.0.0.1', resolve));
  const upBase = `http://127.0.0.1:${fakeUp.address().port}`;
  const envKeys = ['ALATE_TEST_GITHUB_API_BASE', 'ALATE_TEST_NPM_BASE', 'ALATE_TEST_NODE_DIST_BASE', 'ALATE_TEST_CFT_BASE', 'ALATE_TEST_OSV_BASE', 'ALATE_TEST_CISA_BASE', 'ALATE_TEST_CERTEU_BASE', 'ALATE_TEST_NODE_BLOG_BASE', 'ALATE_TEST_PYPI_BASE'];
  const savedEnv = envKeys.map(k => process.env[k]);
  envKeys.forEach((k, i) => { process.env[k] = `${upBase}/${['gh', 'npm', 'dist', 'cft', 'osv', 'cisa', 'certeu', 'blog'][i]}`; });
  // The pypi base carries no subpath: the lib appends /pypi/<pkg>/json itself.
  process.env.ALATE_TEST_PYPI_BASE = upBase;

  const mkDb = files => {
    const db = new DatabaseSync(':memory:');
    initUpdates(db);
    db.exec('CREATE TABLE files (path TEXT PRIMARY KEY, content TEXT)');
    const ins = db.prepare('INSERT INTO files (path, content) VALUES (?, ?)');
    for (const [p, c] of Object.entries(files ?? {})) ins.run(p, typeof c === 'string' ? c : JSON.stringify(c));
    return db;
  };
  const item = (name, extra = {}) => ({ name, kind: 't', origin: `https://github.com/fake/${name}`, ...extra });
  const UP = items => JSON.stringify({ items });
  const rows = db => Object.fromEntries(loadUpdates(db).updates.map(u => [u.name, u]));
  // Rows minus the shipped-skill pins: assertions about entry/lock-driven rows filter the
  // shipped rows out, since a plan always carries one row per pin.
  const rowsEx = db => {
    const r = rows(db);
    for (const p of shipped) delete r[p.name];
    return r;
  };
  const rawRows = db => db.prepare('SELECT value FROM updates').all().map(r => JSON.parse(r.value));
  const run = async (files, opts = {}) => {
    const db = mkDb(files);
    await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz', ...opts });
    return db;
  };

  try {
    // cmpVer pinned edges beyond the property tier: extra segments, junk, prefixes, case.
    for (const [a, b, s] of [['1.2.3.4', '1.2.3', 1], ['1.2.3', '1.2.3.0', 0], ['V2.0', '1.9', 1], ['1a', '1', 0], ['a', '1', -1], ['1.0.x', '1.0.0', 0], ['1.02', '1.2', 0], ['', '0', 0], ['v', '0', 0], ['10.0', '9.0', 1], ['a1', '1', -1], ['1v2', '1.2', -1], ['1.2', '1v2', 1]])
      assert.equal(Math.sign(cmpVer(a, b)), s, `cmpVer(${a}, ${b})`);
    // cmpSemver: the SemVer 2.0 spec precedence chain (section 11), every pair in both directions, plus build metadata.
    // The leading entries pin identifier rules: equal numbers fall through, numeric < alphanumeric, ASCII order.
    {
      const chain = ['1.0.0-1.a', '1.0.0-1.b', '1.0.0-2', '1.0.0-1a', '1.0.0-a1', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1-0', '1.0.1', '2.0.0-rc.1', '2.0.0'];
      for (let i = 0; i < chain.length; i++)
        for (let j = 0; j < chain.length; j++)
          assert.equal(Math.sign(cmpSemver(chain[i], chain[j])), Math.sign(i - j), `cmpSemver(${chain[i]}, ${chain[j]})`);
      assert.equal(cmpSemver('1.0.0+build.7', '1.0.0'), 0, 'build metadata is ignored');
    }

    // initUpdates is idempotent and both tables work.
    {
      const db = new DatabaseSync(':memory:');
      initUpdates(db); initUpdates(db);
      db.prepare('INSERT INTO update_seen (key, seenAt) VALUES (?, ?)').run('k', old30);
      db.prepare('INSERT INTO updates (id, value) VALUES (?, ?)').run('i', '{}');
      db.close();
    }

    // Empty and whitespace-only snapshot files mean "no entries", never fatal.
    assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': '' }))).length, 0);
    assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': ' \n\t ', 'user/agents/.skill-lock.json': ' \n\t ' }))).length, 0);

    // github-release: sort order, pick, age gate, publishedAt/notesUrl from the qualifying pick.
    {
      handler = url => url.pathname === '/gh/repos/fake/r1/releases' ? [200, [
        { tag_name: 'v1.4.0-rel', draft: false, prerelease: false, published_at: old30, html_url: 'u14' },
        { tag_name: 'v3.0.0-rel', draft: false, prerelease: false, published_at: fresh2, html_url: 'u30' },
        { tag_name: 'v2.0.0-rel', draft: false, prerelease: false, published_at: old30, html_url: 'u20' },
        { tag_name: 'v0.9.0-rel', draft: false, prerelease: false, published_at: old30, html_url: 'u09' },
      ]] : null;
      const db = await run({ 'upstreams.json': UP([item('r1', { version: '1.0.0', check: { type: 'github-release', tagPrefix: 'v', tagSuffix: '-rel' } })]) });
      const r = rows(db);
      assert.deepEqual([r.r1.latest, r.r1.target, r.r1.publishedAt, r.r1.notesUrl, r.r1.qualifiesAt, r.r1.id],
        ['3.0.0', '2.0.0', old30, 'u20', plusDays(old30, 7), 'r1@2.0.0'], JSON.stringify(r.r1));
      assert.deepEqual([r.r1.repo, r.r1.pin, r.r1.current, r.r1.error ?? null], [null, null, '1.0.0', null], 'an unpinned item reports a null repo');
      const res = await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      assert.deepEqual([res.count, typeof res.checkedAt], [1 + shipped.length, 'string'], 'checkUpdates reports count and checkedAt');
    }

    // github-release: draft/prerelease/tagless/hyphen skip; no target at an equal current.
    {
      handler = url => url.pathname === '/gh/repos/fake/r2/releases' ? [200, [
        { tag_name: 'v2.0.0-rel', draft: false, prerelease: false, published_at: old30, html_url: 'e20' },
        { draft: false, prerelease: false, published_at: old30 },
        { tag_name: 'v9.0.0-rel', draft: true, prerelease: false, published_at: old30 },
        { tag_name: 'v9.0.0-rel', draft: false, prerelease: true, published_at: old30 },
        { tag_name: 'v1.0-rc-rel', draft: false, prerelease: false, published_at: old30 },
      ]] : null;
      const r = rows(await run({ 'upstreams.json': UP([item('r2', { version: '2.0.0', check: { type: 'github-release', tagPrefix: 'v', tagSuffix: '-rel' } })]) }));
      assert.deepEqual([r.r2.latest, r.r2.target, r.r2.publishedAt, r.r2.id], ['2.0.0', null, old30, 'r2@2.0.0'], JSON.stringify(r.r2));
    }

    // github-release: pick, filtering and pinned error strings.
    {
      handler = url => {
        if (url.pathname === '/gh/repos/fake/r3/releases') return [200, [{ tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'z' }]];
        if (url.pathname === '/gh/repos/fake/r4/releases') return [500, { message: 'boom' }];
        if (url.pathname === '/gh/repos/fake/r9/releases') return [200, [{ draft: false, prerelease: false, published_at: old30 }]];
        if (url.pathname === '/gh/repos/fake/r10/releases') return [200, [{ tag_name: 'undefinedX', draft: false, prerelease: false, published_at: old30 }]];
        if (url.pathname === '/gh/repos/fake/r11/releases') return [200, [{ tag_name: 'Xundefined', draft: false, prerelease: false, published_at: old30 }]];
        if (url.pathname === '/gh/repos/fake/r12/releases') return [200, [
          { tag_name: 'v1.5.0-rc-rel', draft: false, prerelease: false, published_at: old30 },
          { tag_name: 'v1.4.0-rel', draft: false, prerelease: false, published_at: old30 },
        ]];
        if (url.pathname === '/gh/repos/fake/r13/releases') return [200, [{ tag_name: 'v-rel', draft: false, prerelease: false, published_at: old30 }]];
        if (url.pathname === '/gh/repos/fake/r14/releases') return [200, [{ tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'z14' }]];
        if (url.pathname === '/gh/repos/fake/r15/releases') return [200, [
          { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'z15a' },
          { tag_name: 123, draft: false, prerelease: false, published_at: old30, html_url: 'z15b' },
        ]];
        return null;
      };
      const r = rows(await run({ 'upstreams.json': UP([
        item('r3', { check: { type: 'github-release' } }),
        item('r4', { check: { type: 'github-release' } }),
        item('r5', { origin: null, check: { type: 'github-release' } }),
        item('r6', { origin: 'https://gitlab.com/o/r', check: { type: 'github-release' } }),
        item('r7', { origin: 'https://evil.com/https://github.com/a/b', check: { type: 'github-release' } }),
        item('r9', { check: { type: 'github-release' } }),
        item('r10', { check: { type: 'github-release' } }),
        item('r11', { check: { type: 'github-release' } }),
        item('r12', { version: '1.0.0', check: { type: 'github-release', tagPrefix: 'v', tagSuffix: '-rel' } }),
        item('r13', { check: { type: 'github-release', tagPrefix: 'v', tagSuffix: '-rel' } }),
        item('r14', { version: '9.9.9', check: { type: 'github-release' } }),
        item('r15', { check: { type: 'github-release' } }),
      ]) }));
      assert.deepEqual([r.r3.latest, r.r3.target, r.r3.current, r.r3.publishedAt], ['v2.0.0', 'v2.0.0', null, old30], 'a null current still targets the newest old release');
      assert.match(r.r4.error, /^GET http:\/\/127\.0\.0\.1:\d+\/gh\/repos\/fake\/r4\/releases\?per_page=100 failed: HTTP 500$/);
      assert.equal(r.r5.error, 'cannot parse repo from origin (none)');
      assert.equal(r.r6.error, 'cannot parse repo from origin https://gitlab.com/o/r');
      assert.equal(r.r7.error, 'cannot parse repo from origin https://evil.com/https://github.com/a/b');
      assert.deepEqual([r.r9.latest, r.r9.target, r.r9.error ?? null], [null, null, null], 'a tagless release never becomes latest');
      assert.deepEqual([r.r10.latest, r.r11.latest], ['undefinedX', 'Xundefined'], 'prefix/suffix stripping stays anchored to its own check');
      assert.deepEqual([r.r12.latest, r.r12.target], ['1.4.0', '1.4.0'], 'a hyphen version never qualifies');
      assert.deepEqual([r.r13.latest, r.r13.target, r.r13.publishedAt, r.r13.notesUrl, r.r13.error ?? null], [null, null, null, null, null], 'a tag that strips to nothing leaves the row empty');
      assert.deepEqual([r.r14.latest, r.r14.target], ['v1.0.0', null], 'a current above every release never targets');
      assert.deepEqual([r.r15.latest, r.r15.target], ['123', '123'], 'a numeric tag is stringified and checked like any other');
      assert.ok(!JSON.stringify(r).includes('tok-xyz'), 'the token never reaches a row');
      const ghHits = hits.filter(h => h.p.startsWith('/gh/'));
      assert.ok(ghHits.length >= 2 && ghHits.every(h => h.auth === 'Bearer tok-xyz'), 'the token rides GitHub calls only');
    }

    // The stored token belongs to the configured ALATE_GITHUB_HOST. With a foreign host,
    // the github.com API calls of this checker must carry no Authorization header at all.
    {
      handler = url => url.pathname === '/gh/repos/fake/gho1/releases' ? [200, [{ tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'o1' }]] : null;
      const savedHost = process.env.ALATE_GITHUB_HOST;
      process.env.ALATE_GITHUB_HOST = 'acme.ghe.com';
      let db;
      try {
        hits.length = 0;
        db = await run({ 'upstreams.json': UP([item('gho1', { check: { type: 'github-release' } })]) });
      } finally {
        if (savedHost === undefined) delete process.env.ALATE_GITHUB_HOST;
        else process.env.ALATE_GITHUB_HOST = savedHost;
      }
      assert.equal(rows(db).gho1.latest, 'v2.0.0', 'the foreign-host run still checks the row');
      const ghHits = hits.filter(h => h.p.startsWith('/gh/'));
      assert.ok(ghHits.length >= 1 && ghHits.every(h => h.auth === null), 'a foreign-host token rides no GitHub call');
    }

    // The docs' Enterprise flow: a <host>/owner/name source with ALATE_GITHUB_HOST unset
    // and a token stored for that host. The github.com API calls still carry no token,
    // while a github.com source host keeps it.
    {
      handler = url => url.pathname === '/gh/repos/fake/gho1/releases' ? [200, [{ tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'o1' }]] : null;
      const savedHost = process.env.ALATE_GITHUB_HOST;
      delete process.env.ALATE_GITHUB_HOST;
      let db;
      try {
        hits.length = 0;
        db = await run({ 'upstreams.json': UP([item('gho1', { check: { type: 'github-release' } })]) }, { dataHost: 'acme.ghe.com' });
        assert.equal(rows(db).gho1.latest, 'v2.0.0', 'the foreign-source-host run still checks the row');
        let ghHits = hits.filter(h => h.p.startsWith('/gh/'));
        assert.ok(ghHits.length >= 1 && ghHits.every(h => h.auth === null), 'a token stored for a foreign source host rides no GitHub call');
        hits.length = 0;
        db = await run({ 'upstreams.json': UP([item('gho1', { check: { type: 'github-release' } })]) }, { dataHost: 'github.com' });
        ghHits = hits.filter(h => h.p.startsWith('/gh/'));
        assert.ok(ghHits.length >= 1 && ghHits.every(h => h.auth === 'Bearer tok-xyz'), 'a github.com source host keeps the token');
      } finally {
        if (savedHost === undefined) delete process.env.ALATE_GITHUB_HOST;
        else process.env.ALATE_GITHUB_HOST = savedHost;
      }
    }

    // bun.lock is JSONC: comments (with quote and brace lookalikes), trailing commas and a
    // block comment must survive the strip, so the dep row still parses and reaches npm.
    {
      handler = url => {
        if (url.pathname === '/gh/repos/fake/relc/releases') return [200, [{ tag_name: 'rel-1', draft: false, prerelease: false, published_at: old30, html_url: 'c1' }]];
        if (url.pathname === '/gh/repos/fake/relc/commits/rel-1') return [200, { sha: 'S1' }];
        if (url.pathname === '/gh/repos/fake/relc') return [200, {}];
        if (url.pathname.startsWith('/gh/repos/fake/relc/git/trees/')) return [200, { tree: [{ path: 'skills/e', type: 'tree', sha: 'T2' }] }];
        return null;
      };
      const jsonc = '{\n'
        + '  // a comment , with "quotes" and {braces}\n'
        + '  "packages": { "@s/p": ["@s/p@github:fake/relc#S1"], },\n'
        + '  /* block with a / slash and a * star inside */ "workspaces": { "": { "dependencies": { "@s/p": "github:fake/relc", }, "notes": "//slash /* not block */", }, },\n'
        + '}'
        + '\n// tail comment without a newline';
      const r = rows(await run({ 'user/omp/plugins/bun.lock': jsonc }));
      assert.deepEqual([r['@s/p']?.latest, r['@s/p']?.error ?? null], ['rel-1', null], 'the commented bun.lock still parses and checks the dep');
    }

    // npm rows: only non-prerelease versions, created/modified excluded, and an
    // unparseable publish time still publishes latest but never yields a gate.
    {
      handler = url => url.pathname === '/npm/pkg-x' ? [200, {
        time: { created: old30, modified: fresh2, '0.9.0-beta': old30, '1.0.0': 'not-a-timestamp' },
      }] : null;
      const r = rows(await run({ 'upstreams.json': UP([
        item('pkg-x', { version: '0.9.0', check: { type: 'npm', package: 'pkg-x' } }),
      ]) }));
      assert.deepEqual([r['pkg-x'].latest, r['pkg-x'].target, r['pkg-x'].publishedAt, r['pkg-x'].qualifiesAt],
        ['1.0.0', null, 'not-a-timestamp', null], JSON.stringify(r['pkg-x']));
    }

    // chrome-for-testing: the target needs a strictly newer version AND a week-old
    // first-seen stamp; equal or ahead currents never target.
    {
      handler = url => url.pathname === '/cft/last-known-good-versions.json' ? [200, { channels: { Stable: { version: '131.0.0.0' } } }] : null;
      const db = mkDb({ 'upstreams.json': UP([item('cft-x', { version: '130.0.0.0', check: { type: 'chrome-for-testing', channel: 'Stable' } })]) });
      db.prepare('INSERT INTO update_seen (key, seenAt) VALUES (?, ?)').run('item:cft-x|131.0.0.0', old30);
      await checkUpdates(db, { dataRepo: 'demo/data' });
      const r = rows(db);
      assert.deepEqual([r['cft-x'].latest, r['cft-x'].target, r['cft-x'].publishedAt], ['131.0.0.0', '131.0.0.0', old30], 'a strictly newer week-old version targets');
      const db2 = mkDb({ 'upstreams.json': UP([
        item('cft-y', { version: '131.0.0.0', check: { type: 'chrome-for-testing', channel: 'Stable' } }),
        item('cft-z', { version: '132.0.0.0', check: { type: 'chrome-for-testing', channel: 'Stable' } }),
        item('cft-w', { version: '131.0.0', check: { type: 'chrome-for-testing', channel: 'Stable' } }),
      ]) });
      db2.prepare('INSERT INTO update_seen (key, seenAt) VALUES (?, ?)').run('item:cft-y|131.0.0.0', old30);
      db2.prepare('INSERT INTO update_seen (key, seenAt) VALUES (?, ?)').run('item:cft-z|131.0.0.0', old30);
      db2.prepare('INSERT INTO update_seen (key, seenAt) VALUES (?, ?)').run('item:cft-w|131.0.0.0', old30);
      await checkUpdates(db2, { dataRepo: 'demo/data' });
      const r2 = rows(db2);
      assert.deepEqual([r2['cft-y'].target, r2['cft-z'].target], [null, null], 'equal or ahead currents never target');
      assert.equal(r2['cft-w'].target, null, 'a version equal by compare with a different string never targets');
    }

    // github-path: the target is the head sha only for a first-seen-week-ago sha that
    // differs from current; a full-sha or prefix current never targets.
    {
      const sha = 'abcdef1234567890abcdef1234567890abcdef12';
      handler = url => url.pathname === '/gh/repos/fake/px/commits' ? [200, [{ sha, html_url: 'p1' }]] : null;
      const mk = async current => {
        const db = mkDb({ 'upstreams.json': UP([item('px', { version: current, check: { type: 'github-path' } })]) });
        db.prepare('INSERT INTO update_seen (key, seenAt) VALUES (?, ?)').run(`item:px|${sha}`, old30);
        await checkUpdates(db, { dataRepo: 'demo/data' });
        return rows(db).px;
      };
      const rNull = await mk(null);
      assert.deepEqual([rNull.latest, rNull.target, rNull.publishedAt], [sha, sha, old30], 'a first-seen week-old sha targets a null current');
      const rFull = await mk(sha);
      assert.deepEqual([rFull.latest, rFull.target], [sha, null], 'a full-sha current never targets');
      const rPrefix = await mk(sha.slice(0, 7));
      assert.deepEqual([rPrefix.latest, rPrefix.target], [sha, null], 'a prefix current never targets');
    }

    // Skill rows: current is the release whose folder sha matches the locked hash; a
    // changed lock hash loses current and targets the week-old release with a folder.
    {
      handler = url => {
        if (url.pathname === '/gh/repos/fake/rels/releases') return [200, [{ tag_name: 'rel-1', draft: false, prerelease: false, published_at: old30, html_url: 'sk1' }]];
        if (url.pathname === '/gh/repos/fake/rels/commits/rel-1') return [200, { sha: 'S1' }];
        if (url.pathname === '/gh/repos/fake/rels') return [200, {}];
        if (url.pathname.startsWith('/gh/repos/fake/rels/git/trees/')) return [200, { tree: [{ path: 'skills/e', type: 'tree', sha: 'T2' }] }];
        return null;
      };
      const lockDb = hash => mkDb({
        'user/agents/.skill-lock.json': JSON.stringify({ skills: { e: { sourceUrl: 'https://github.com/fake/rels', skillPath: 'skills/e/SKILL.md', skillFolderHash: hash } } }),
      });
      const r = rows(await (async () => { const db = lockDb('T2'); await checkUpdates(db, { dataRepo: 'demo/data' }); return db; })());
      assert.deepEqual([r.e.current, r.e.latest, r.e.target, r.e.error ?? null], ['rel-1', 'rel-1', null, null], 'a matching folder sha reads as current with no target');
      const r2 = rows(await (async () => { const db = lockDb('T9'); await checkUpdates(db, { dataRepo: 'demo/data' }); return db; })());
      assert.deepEqual([r2.e.current, r2.e.latest, r2.e.target, r2.e.error ?? null], ['T9', 'rel-1', 'rel-1', null], 'an unmatched hash stays as current and targets the week-old release');
    }

    // Skill rows: only the 10 newest releases are folder-matched; a release without the
    // folder can never target; a lock ref names current when no folder matches; the target
    // loop never backs below the matched current.
    {
      handler = url => {
        if (url.pathname === '/gh/repos/fake/relcap/releases') return [200, Array.from({ length: 11 }, (_, i) => ({ tag_name: `rel-${11 - i}`, draft: false, prerelease: false, published_at: old30, html_url: `k${11 - i}` }))];
        if (url.pathname === '/gh/repos/fake/relmix/releases') return [200, [
          { tag_name: 'rel-3', draft: false, prerelease: false, published_at: old30, html_url: 'm3' },
          { tag_name: 'rel-2', draft: false, prerelease: false, published_at: old30, html_url: 'm2' },
          { tag_name: 'rel-1', draft: false, prerelease: false, published_at: old30, html_url: 'm1' },
        ]];
        if (url.pathname === '/gh/repos/fake/relmix') return [200, {}];
        const mixCommit = url.pathname.match(/^\/gh\/repos\/fake\/relmix\/commits\/([^?/]+)/)?.[1];
        if (mixCommit) return [200, { sha: `S-${mixCommit}` }];
        if (url.pathname === '/gh/repos/fake/relmix/compare/rel-1...rel-3') return [200, { files: [] }];
        const cap = url.pathname.match(/^\/gh\/repos\/fake\/relcap\/git\/trees\//);
        if (cap) {
          const tag = url.pathname.match(/^\/gh\/repos\/fake\/relcap\/git\/trees\/([^?/]+)/)?.[1];
          return [200, { tree: [{ path: 'skills/e', type: 'tree', sha: tag === 'rel-1' ? 'T2' : 'T9' }] }];
        }
        const tag = url.pathname.match(/^\/gh\/repos\/fake\/relmix\/git\/trees\/([^?/]+)/)?.[1];
        if (tag === 'rel-3') return [200, { tree: [{ path: 'skills/e', type: 'tree', sha: 'T2' }] }];
        if (tag === 'rel-2') return [200, { tree: [{ path: 'skills/other', type: 'tree', sha: 'TX' }] }];
        if (tag === 'rel-1') return [200, { tree: [{ path: 'skills/e', type: 'tree', sha: 'T5' }] }];
        return null;
      };
      const lockDb2 = extra => mkDb({ 'user/agents/.skill-lock.json': JSON.stringify({ skills: { e: { sourceUrl: 'https://github.com/fake/relcap', skillPath: 'skills/e/SKILL.md', skillFolderHash: 'T2', ...extra } } }) });
      const mixDb = extra => mkDb({ 'upstreams.json': '[]', 'user/agents/.skill-lock.json': JSON.stringify({ skills: { e: { sourceUrl: 'https://github.com/fake/relmix', skillPath: 'skills/e/SKILL.md', skillFolderHash: 'T2', ...extra } } }) });
      const cap = rows(await (async () => { const db = lockDb2({}); await checkUpdates(db, { dataRepo: 'demo/data' }); return db; })());
      assert.equal(cap.e.current, 'T2', 'only the 10 newest releases are matched against the folder sha');
      const matched = rows(await (async () => { const db = mixDb({}); await checkUpdates(db, { dataRepo: 'demo/data' }); return db; })());
      assert.deepEqual([matched.e.current, matched.e.target], ['rel-3', null], 'a folder-less middle release never targets and the loop never backs below current');
      const withRef = rows(await (async () => { const db = mixDb({ skillFolderHash: 'T9', ref: 'rel-1' }); await checkUpdates(db, { dataRepo: 'demo/data' }); return db; })());
      assert.deepEqual([withRef.e.current, withRef.e.target], ['rel-1', 'rel-3'], `dump2: ${JSON.stringify(withRef.e)}`);
    }

    // github-release security fast path: tier A (body cites a CVE) and tier B (OSV record ties the CVE to the repo).
    {
      const rel = (v, age, body) => ({ tag_name: `v${v}`, draft: false, prerelease: false, published_at: daysAgo(age), html_url: `n${v}`, body });
      const fixedAt = (fixed, extra = {}) => ({ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed }], ...extra });
      const semverAt = fixed => ({ type: 'SEMVER', events: [{ introduced: '0' }, { fixed }] });
      const ref = (url, extra = {}) => [200, { id: 'x', references: [{ url }], affected: [{ ranges: [fixedAt('1.1.0')] }], ...extra }];
      const many = Array.from({ length: 25 }, (_, i) => `CVE-2027-${1000 + i}`);
      const releases = {
        s1: [rel('1.1.0', 1, 'Fixes cve-2026-1234 and CVE-2026-1234.')],
        s2: [rel('1.1.0', 2, 'Fixes CVE-2026-2002.')],
        s3: [rel('1.1.0', 3, 'Fixes CVE-2026-2003.')],
        s4: [rel('1.1.0', 1, 'Fixes CVE-2026-2004.')],
        s5: [rel('1.1.0', 1, 'Fixes CVE-2026-2005.')],
        s6: [rel('1.1.0', 1, 'Fixes CVE-2026-2006.')],
        s7: [rel('1.1.0', 1, 'Fixes CVE-2026-2007.')],
        s8: [rel('1.1.0', 2, 'Plain bug fixes.')],
        s9: [rel('1.2.0', 1, 'Fixes CVE-2026-2009.'), rel('1.1.0', 30)],
        s10: [rel('1.1.0', 2, many.join(' '))],
        s11: [rel('1.1.0', 1, 'Fixes CVE-2026-2011.')],
        s12: [rel('1.1.0', 1, 'Fixes CVE-2026-2012.')],
        s13: [rel('1.1.0', 1, 'Also fixes CVE-2026-1234.')],
        // g14-g21: release-author tier A signals (security lines, GHSA ids, repo advisories).
        g14: [rel('1.1.0', 3, 'Changes:\r\n## Security release\r\n- bump deps')],
        g15: [rel('1.1.0', 1, '* Security fix for the parser')],
        g16: [rel('1.1.0', 2, 'Fixes ghsa-MRHX-c7xc-m3w5 and GHSA-mrhx-c7xc-m3w5. Not GHSA-abcd-c7xc-m3w5.')],
        g17: [rel('1.1.0', 2, 'Plain bug fixes.')],
        g18: [rel('1.1.0', 2, 'This release contains no security fix.\nSecurity fixture cleanup.\nSecurity: releases are signed.')],
        g19: [rel('1.1.0', 2, 'Plain bug fixes.')],
        g20: [rel('1.1.0', 1, '> Security update')],
        g21: [rel('1.1.0', 1, '\tsecurity fixes')],
        ...Object.fromEntries([14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40].map(i => [`s${i}`, [rel('1.1.0', 1, `Fixes CVE-2026-20${i}.`)]])),
        s25: [rel('2.0.0', 1, 'Fixes CVE-2026-2025.')],
        s26: [rel('2.0.1', 1, 'Fixes CVE-2026-2026.')],
        s41: [rel('1.1.0', 1, 'Fixes CVE-2026-2041.')],
        s42: [rel('2.0.0', 1, 'Fixes CVE-2026-2042.')],
        s43: [rel('1.1.0', 1, 'Fixes CVE-2026-2043.')],
        s44: [rel('1.1.0', 1, 'Fixes CVE-2026-2044.')],
        s45: [rel('1.1.0', 1, 'Fixes CVE-2026-2045.')],
        s46: [rel('1.10.0', 1, 'Fixes CVE-2026-2046.')],
        s49: [rel('10.10.10', 1, 'Fixes CVE-2026-2049.')],
        s57: [rel('10.0.0', 1, 'Fixes CVE-2026-2057.')],
        s58: [rel('1.1', 1, 'Fixes CVE-2026-2058.')],
        s59: [rel('1.1', 1, 'Fixes CVE-2026-2059.')],
        ...Object.fromEntries([47, 48, 50, 51, 52, 53, 54, 55, 56, 60, 61, 62, 63, 64, 65].map(i => [`s${i}`, [rel('1.1.0', 1, `Fixes CVE-2026-20${i}.`)]])),
      };
      // Published repo advisories: g17 names 1.1.0 as patched, g19 only other versions or junk.
      const advisories = {
        g17: [{ ghsa_id: 'GHSA-2345-6789-cfgh', vulnerabilities: [{ patched_versions: '2.0.0' }, { patched_versions: '>= 1.0.9, v1.1.0' }] }, { ghsa_id: 'GHSA-jmpq-rvwx-2345', vulnerabilities: [{ patched_versions: '1.1.1' }] }],
        g19: [{ ghsa_id: 'GHSA-2345-6789-cfgh', vulnerabilities: [{ patched_versions: '11.1.0, 1.1.03' }, { patched_versions: null }, null] }, { ghsa_id: 'GHSA-jmpq-rvwx-2345', vulnerabilities: 'bogus' }, null],
      };
      const osv = {
        'CVE-2026-1234': ref('https://github.com/fake/s1/security/advisories/GHSA-x'),
        'CVE-2026-2005': ref('https://github.com/fake/s5-other/security/advisories/GHSA-y'),
        'CVE-2026-2006': ref('https://github.com/FAKE/S6/commit/abc'),
        'CVE-2026-2007': [500, { message: 'boom' }],
        'CVE-2026-2011': ref('https://github.com/fake/s.11/pull/1'),
        'CVE-2026-2012': ref('https://github.com/fake/sx12/pull/1'),
        'CVE-2026-2014': ref('https://notgithub.com/fake/s14/commit/old'),
        'CVE-2026-2015': ref('https://github.com/fake/s15/commit/a', { withdrawn: '2026-10-01T00:00:00Z' }),
        'CVE-2026-2016': ref('https://github.com/fake/s16/commit/a', { affected: [{ ranges: [fixedAt('2.0.0')] }] }),
        'CVE-2026-2017': ref('https://github.com/fake/s17/commit/a', { affected: [{ ranges: [fixedAt('0.9.0')] }] }),
        'CVE-2026-2018': [200, { id: 'x', affected: [{ ranges: [{ type: 'GIT', repo: 'https://github.com/fake/s18', events: [{ introduced: '0' }, { fixed: '1.1.0' }] }] }] }],
        'CVE-2026-2019': [200, { id: 'x', affected: [{ ranges: [fixedAt('1.1.0', { repo: 'https://github.com/fake/s19.git' })] }] }],
        'CVE-2026-2020': ref('https://github.com/fake/s20.gitkit/pull/1'),
        'CVE-2026-2021': ref('https://github.com/other/s21/pull/1'),
        'CVE-2026-2022': ref('https://github.com/fake/s22', { affected: [{ ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.1.0' }] }] }] }),
        'CVE-2026-2023': ref('https://github.com/fake/s23', { affected: [{ ranges: [fixedAt('1.0.0')] }] }),
        // Malformed entries are skipped, and one matching range in the entry is enough.
        'CVE-2026-2024': [200, { id: 'x', references: [null, { url: 'not a url' }, { url: 'https://github.com/fake' }, { url: 'https://github.com/fake/s24' }], affected: [
          null,
          'junk',
          { ranges: [null, fixedAt('0.5.0'), { type: 'GIT', events: [{ fixed: '1.1.0' }] }, { type: 'ECOSYSTEM', events: [null, { introduced: '0' }, { fixed: '1.1.0' }] }] },
        ] }],
        // Reintroduced at 2.0.0 and fixed again at 2.0.1: s25's candidate 2.0.0 is affected, s26's 2.0.1 is not.
        'CVE-2026-2025': ref('https://github.com/fake/s25', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.0.1' }, { introduced: '2.0.0' }, { fixed: '2.0.1' }] }] }] }),
        'CVE-2026-2026': ref('https://github.com/fake/s26', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.0.1' }, { introduced: '2.0.0' }, { fixed: '2.0.1' }] }] }] }),
        'CVE-2026-2027': ref('https://github.com/fake/s27', { affected: [{ package: { ecosystem: 'npm', name: 'other' }, ranges: [fixedAt('1.1.0')] }, { package: { ecosystem: 'npm', name: 'proj' }, ranges: [fixedAt('2.0.0')] }] }),
        'CVE-2026-2028': ref('https://github.com/fake/s28', { affected: [
          { package: { ecosystem: 'npm', name: 'other' }, ranges: [fixedAt('1.1.0', { repo: 'https://github.com/other/x' })] },
          { package: { ecosystem: 'npm', name: 'proj' }, ranges: [fixedAt('2.0.0', { repo: 'https://github.com/fake/s28' })] },
        ] }),
        'CVE-2026-2029': ref('https://github.com/fake/s29', { affected: [
          { package: { ecosystem: 'npm', name: 'other' }, ranges: [fixedAt('2.0.0', { repo: 'https://github.com/other/x' })] },
          { package: { ecosystem: 'npm', name: 'proj' }, ranges: [fixedAt('0.5.0'), fixedAt('1.1.0', { repo: 'https://github.com/fake/s29' })] },
        ] }),
        'CVE-2026-2030': ref('https://github.com/fake/s30', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { last_affected: '1.0.5' }] }] }] }),
        'CVE-2026-2031': ref('https://github.com/fake/s31', { affected: [{ versions: ['1.0.0', '1.1.0'], ranges: [fixedAt('1.1.0')] }] }),
        'CVE-2026-2032': ref('https://github.com/fake/s32', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '1.0.1' }, { fixed: '1.1.0' }] }] }] }),
        'CVE-2026-2033': ref('https://github.com/fake/s33', { affected: [{ package: { name: 'a' }, ranges: [fixedAt('1.1.0')] }, { package: { name: 'b' }, ranges: [fixedAt('1.1.0')] }] }),
        'CVE-2026-2034': ref('https://github.com/fake/s34', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ fixed: '1.1.0' }, { introduced: '0' }, { limit: '9.9.9' }] }] }] }),
        'CVE-2026-2035': ref('https://github.com/fake/s35', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { last_affected: '1.0.0' }] }] }] }),
        'CVE-2026-2036': ref('https://github.com/fake/s36', { affected: [{ versions: ['1.0.0'], ranges: [fixedAt('1.1.0')] }] }),
        'CVE-2026-2037': ref('https://github.com/fake/s37'),
        'CVE-2026-2038': ref('https://github.com/fake/s38', { affected: [{ versions: ['1.0.0'], ranges: [{ type: 'GIT', repo: 'https://github.com/fake/s38', events: [{ introduced: '0' }] }] }] }),
        'CVE-2026-2039': [200, { id: 'x', affected: [
          { ranges: [{ type: 'GIT', repo: 'https://github.com/fake/s39', events: [{ introduced: '0' }] }] },
          { ranges: [fixedAt('1.1.0', { repo: 'https://github.com/fake/s39' })] },
        ] }],
        'CVE-2026-2040': [200, { id: 'x', affected: [
          { ranges: [fixedAt('1.1.0', { repo: 'https://github.com/fake/s40' })] },
          { ranges: [fixedAt('2.0.0', { repo: 'https://github.com/fake/s40' })] },
        ] }],
        // The only affected entry names another repo in its GIT range: a reference to the tracked repo must not bind it.
        'CVE-2026-2041': ref('https://github.com/fake/s41', { affected: [{ ranges: [
          { type: 'GIT', repo: 'https://github.com/other/x', events: [{ introduced: '0' }, { fixed: 'abc123' }] }, fixedAt('1.1.0'),
        ] }] }),
        // SemVer order: 2.0.0-rc.1 < 2.0.0 < 2.0.1, so the candidate 2.0.0 sits inside the second interval.
        'CVE-2026-2042': ref('https://github.com/fake/s42', { affected: [{ ranges: [
          { type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }, { introduced: '2.0.0-rc.1' }, { fixed: '2.0.1' }] },
        ] }] }),
        // PEP 440: 1.1.0 < 1.1.0.post1, so the candidate 1.1.0 is still affected. Unsupported forms fail closed.
        'CVE-2026-2043': ref('https://github.com/fake/s43', { affected: [{ package: { ecosystem: 'PyPI', name: 's43' }, ranges: [fixedAt('1.1.0.post1')] }] }),
        // versions[] membership is exact: '1.0.0-rc' does not name the installed 1.0.0.
        'CVE-2026-2044': ref('https://github.com/fake/s44', { affected: [{ versions: ['1.0.0-rc'], ranges: [fixedAt('0.5.0')] }] }),
        // Installed 0.0.0 sits below [0.1.0, 1.1.0) and no versions[] names it: never affected.
        'CVE-2026-2045': ref('https://github.com/fake/s45', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0.1.0' }, { fixed: '1.1.0' }] }] }] }),
        // Version forms: plain dotted numbers for ECOSYSTEM, SemVer 2.0 for SEMVER; anything else fails closed.
        'CVE-2026-2046': ref('https://github.com/fake/s46', { affected: [{ ranges: [fixedAt('1.10.0')] }] }),
        'CVE-2026-2047': ref('https://github.com/fake/s47', { affected: [{ ranges: [semverAt('v1.1.0')] }] }),
        'CVE-2026-2048': ref('https://github.com/fake/s48', { affected: [{ ranges: [semverAt('1.1.0_x')] }] }),
        'CVE-2026-2049': ref('https://github.com/fake/s49', { affected: [{ ranges: [semverAt('10.10.10')] }] }),
        'CVE-2026-2050': ref('https://github.com/fake/s50', { affected: [{ ranges: [semverAt('1.1.0-rc.1')] }] }),
        'CVE-2026-2051': ref('https://github.com/fake/s51', { affected: [{ ranges: [semverAt('1.1.0+build.1')] }] }),
        'CVE-2026-2052': ref('https://github.com/fake/s52', { affected: [{ ranges: [fixedAt('1.1')] }] }),
        'CVE-2026-2053': ref('https://github.com/fake/s53'),
        'CVE-2026-2054': ref('https://github.com/fake/s54', { affected: [{ versions: ['1.0.0-rc.1'], ranges: [semverAt('0.5.0')] }] }),
        'CVE-2026-2055': ref('https://github.com/fake/s55', { affected: [{ versions: ['1.0'], ranges: [fixedAt('0.5.0')] }] }),
        'CVE-2026-2057': ref('https://github.com/fake/s57', { affected: [{ ranges: [fixedAt('10.0.0')] }] }),
        // Debian (dpkg) order: 1.1 < 1.1.0, so the candidate 1.1 is still inside [0, 1.1.0). No Debian comparator: tier A.
        'CVE-2026-2058': ref('https://github.com/fake/s58', { affected: [{ package: { ecosystem: 'Debian:12', name: 's58' }, ranges: [fixedAt('1.1.0')] }] }),
        // Debian equality: versions ['1.0.0'] does not name the installed 1.0. No Debian comparator: tier A.
        'CVE-2026-2059': ref('https://github.com/fake/s59', { affected: [{ package: { ecosystem: 'Debian:12', name: 's59' }, versions: ['1.0.0'], ranges: [fixedAt('0.5')] }] }),
        // Plain SemVer-shaped numbers in an ecosystem without a comparator still fail closed; crates.io is SemVer.
        'CVE-2026-2060': ref('https://github.com/fake/s60', { affected: [{ package: { ecosystem: 'PyPI', name: 's60' }, ranges: [fixedAt('1.1.0')] }] }),
        'CVE-2026-2061': ref('https://github.com/fake/s61', { affected: [{ package: { ecosystem: 'crates.io', name: 's61' }, ranges: [fixedAt('1.1.0')] }] }),
        // A SEMVER range is SemVer in any ecosystem, also with a null package; a non-SemVer introduced fails closed.
        'CVE-2026-2062': ref('https://github.com/fake/s62', { affected: [{ package: { ecosystem: 'PyPI', name: 's62' }, ranges: [semverAt('1.1.0')] }] }),
        'CVE-2026-2063': ref('https://github.com/fake/s63', { affected: [{ package: null, ranges: [semverAt('1.1.0')] }] }),
        'CVE-2026-2064': ref('https://github.com/fake/s64', { affected: [{ ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '1.0' }, { fixed: '1.1.0' }] }] }] }),
        'CVE-2026-2065': ref('https://github.com/fake/s65', { affected: [{ package: null, ranges: [fixedAt('1.1.0')] }] }),
        'CVE-2026-2056': [200, { id: 'x', affected: [
          { ranges: [fixedAt('1.1.0', { repo: 'https://github.com/fake/s56' })] },
          { ranges: [fixedAt('1.1.0.post1', { repo: 'https://github.com/fake/s56' })] },
        ] }],
      };
      handler = url => {
        const gh = url.pathname.match(/^\/gh\/repos\/(.+)\/(releases|security-advisories)$/);
        const key = gh && (Object.keys(repoOf).find(n => repoOf[n] === gh[1]) ?? gh[1].replace(/^fake\//, ''));
        if (gh?.[2] === 'security-advisories') return advisories[key] && url.searchParams.get('state') === 'published' ? [200, advisories[key]] : null;
        if (gh) return releases[key] ? [200, releases[key]] : null;
        const id = url.pathname.match(/^\/osv\/vulns\/(.+)$/)?.[1];
        const res = id ? osv[id] ?? null : null;
        // Fixture entries without a package default to npm (SemVer order); explicit packages stay as written.
        const npm = a => a && typeof a === 'object' && !('package' in a) ? { ...a, package: { ecosystem: 'npm' } } : a;
        return res && Array.isArray(res[1]?.affected) ? [res[0], { ...res[1], affected: res[1].affected.map(npm) }] : res;
      };
      // s11/s12 live in dotted repos: the repo name is matched literally, never as a regex.
      const repoOf = { s11: 'fake/s.11', s12: 'fake/s.12', s20: 'fake/s20.gitkit' };
      // s37 has no installed version: an unknown current never lifts the gate.
      const currentOf = { s45: '0.0.0', s53: '1.0.0~1', s54: '1.0.0-rc.1', s58: '1.0', s59: '1.0' };
      const files = names => ({ 'upstreams.json': UP(names.map(n => item(n, { ...(n === 's37' ? {} : { version: currentOf[n] ?? '1.0.0' }), check: { type: 'github-release', tagPrefix: 'v', ...(repoOf[n] ? { repo: repoOf[n] } : {}) } }))) });
      const osvHits = id => hits.filter(h => h.p.startsWith('/osv/') && (!id || h.p === `/osv/vulns/${id}`));
      const pub = n => releases[n][0].published_at;
      hits.length = 0;
      const r = rows(await run(files(Object.keys(releases))));

      assert.deepEqual([r.s1.target, r.s1.qualifiesAt, r.s1.publishedAt], ['1.1.0', pub('s1'), pub('s1')], JSON.stringify(r.s1));
      assert.deepEqual(r.s1.security, { cves: ['CVE-2026-1234'], ghsas: [], sources: ['osv:CVE-2026-1234'], tier: 'B' });
      assert.deepEqual(osvHits('CVE-2026-1234').map(h => h.auth), [null], 'one OSV GET per CVE id per run (s1 and s13 share it), without the token');
      assert.deepEqual([r.s13.security?.tier, r.s13.target], ['A', null], 'an OSV record tied to another repo does not lift the gate');
      assert.deepEqual([r.s11.security?.tier, r.s11.target, r.s12.security?.tier, r.s12.target], ['B', '1.1.0', 'A', null], 'dotted repo names match literally');
      assert.deepEqual([r.s2.target, r.s2.latest, r.s2.security, r.s2.qualifiesAt],
        ['1.1.0', '1.1.0', { cves: ['CVE-2026-2002'], ghsas: [], sources: [], tier: 'A' }, plusDays(pub('s2'), 2)], 'OSV 404 leaves tier A: a 2-day-old release passes');
      assert.deepEqual([r.s3.target, r.s4.target], ['1.1.0', null], 'tier A gate is 2 days');
      for (const [n, tier] of [['s5', 'A'], ['s6', 'B'], ['s7', 'A']])
        assert.deepEqual([r[n].security?.tier, r[n].target, r[n].error ?? null], [tier, tier === 'B' ? '1.1.0' : null, null], `${n}: ${JSON.stringify(r[n])}`);
      assert.deepEqual([r.s8.target, 'security' in r.s8, r.s8.qualifiesAt], [null, false, plusDays(pub('s8'), 7)], 'no CVE keeps the 7-day gate');
      assert.deepEqual([r.s9.target, r.s9.latest, 'security' in r.s9], ['1.1.0', '1.2.0', false], 'security data follows the picked release only');
      assert.deepEqual([r.s10.security?.cves.length, r.s10.security?.cves[19]], [20, many[19]], 'at most 20 CVE ids per release');
      assert.deepEqual([r.g14.security?.tier, r.g14.target, r.g14.qualifiesAt], ['A', '1.1.0', plusDays(pub('g14'), 2)], 'a 3-day-old security release passes the 2-day gate');
      assert.deepEqual(['g15', 'g20', 'g21'].map(n => [r[n].security?.tier, r[n].target]), [['A', null], ['A', null], ['A', null]], 'security fix/update/fixes lines are tier A; a 1-day-old one still waits');
      assert.deepEqual([r.g16.target, r.g16.security], ['1.1.0', { cves: [], ghsas: ['GHSA-mrhx-c7xc-m3w5'], sources: [], tier: 'A' }], 'a GHSA-only body is tier A, never B');
      assert.deepEqual([r.g17.target, r.g17.security], ['1.1.0', { cves: [], ghsas: ['GHSA-2345-6789-cfgh'], sources: [], tier: 'A' }], 'a repo advisory patched in the candidate is tier A');
      assert.deepEqual(['security' in r.g18, r.g18.target, 'security' in r.g19, r.g19.target, r.g19.latest, r.g19.error ?? null], [false, null, false, null, '1.1.0', null], 'mid-sentence, longer words, other versions, junk advisories: no signal, no error');
      assert.ok(hits.filter(h => h.p.endsWith('/security-advisories')).every(h => h.auth === 'Bearer tok-xyz'), 'advisory GETs carry the GitHub token');
      // s14 look-alike host, s15 withdrawn, s16 fix newer than candidate, s17 fixed before current, s18 GIT range only,
      // s21 same name under another owner, s23 fixed exactly at current: tier A.
      for (const n of ['s14', 's15', 's16', 's17', 's18', 's21', 's23'])
        assert.deepEqual([r[n].security?.tier, r[n].target], ['A', null], `${n}: ${JSON.stringify(r[n])}`);
      // s19 ECOSYSTEM range repo with .git, s20 repo name containing ".git", s22 SEMVER range, s24 malformed entries skipped: tier B.
      for (const n of ['s19', 's20', 's22', 's24'])
        assert.deepEqual([r[n].security?.tier, r[n].target, r[n].error ?? null], ['B', '1.1.0', null], `${n}: ${JSON.stringify(r[n])}`);
      // s25 candidate in a reintroduced range, s27 two entries bound only by references (ambiguous), s28 the bound entry's fix
      // is newer, s31 versions list names the candidate, s32 installed version never affected: tier A.
      // s26 fix of the reintroduced range, s29 the bound entry's fix is the candidate, s30 candidate past last_affected: tier B.
      for (const [n, tier, target] of [['s25', 'A', null], ['s26', 'B', '2.0.1'], ['s27', 'A', null], ['s28', 'A', null],
        ['s29', 'B', '1.1.0'], ['s30', 'B', '1.1.0'], ['s31', 'A', null], ['s32', 'A', null]])
        assert.deepEqual([r[n].security?.tier, r[n].target, r[n].error ?? null], [tier, target, null], `${n}: ${JSON.stringify(r[n])}`);
      assert.equal(r.s25.latest, '2.0.0', JSON.stringify(r.s25));
      // s33 two packages with the same fix, bound only by references (ambiguous), s37 unknown current, s38 versions list
      // without a SEMVER/ECOSYSTEM range, s40 a second bound entry still covers the candidate: tier A.
      // s34 unsorted events with a key-less limit event, s35 current equals last_affected, s36 versions list names only
      // current, s39 one GIT-only bound entry beside a SEMVER-like one: tier B.
      for (const [n, tier, target] of [['s33', 'A', null], ['s37', 'A', null], ['s38', 'A', null], ['s40', 'A', null],
        ['s34', 'B', '1.1.0'], ['s35', 'B', '1.1.0'], ['s36', 'B', '1.1.0'], ['s39', 'B', '1.1.0']])
        assert.deepEqual([r[n].security?.tier, r[n].target, r[n].error ?? null], [tier, target, null], `${n}: ${JSON.stringify(r[n])}`);
      assert.deepEqual([r.s41.security?.tier, r.s41.target], ['A', null], `explicit GIT repo of another package wins over a reference: ${JSON.stringify(r.s41)}`);
      assert.deepEqual([r.s42.security?.tier, r.s42.target], ['A', null], `a candidate inside a prerelease-started interval is no fix: ${JSON.stringify(r.s42)}`);
      assert.deepEqual([r.s43.security?.tier, r.s43.target], ['A', null], `a PEP 440 post release fix is not a plain version: ${JSON.stringify(r.s43)}`);
      assert.deepEqual([r.s44.security?.tier, r.s44.target], ['A', null], `versions[] membership is exact: ${JSON.stringify(r.s44)}`);
      assert.deepEqual([r.s45.security?.tier, r.s45.target], ['A', null], `an installed version below every interval is not affected: ${JSON.stringify(r.s45)}`);
      // A: s47 'v' prefix and s48 trailing junk are no SemVer, s52 two-part fix and s55 two-part versions[] entry are no
      // SemVer in npm, s53 Debian-style installed version, s56 one bound entry with an unsupported form.
      // B: s46 and s49 multi-digit segments, s50 SemVer prerelease fix, s51 build metadata, s54 exact versions[] match
      // on a prerelease, s61 crates.io is SemVer too.
      for (const [n, tier, target] of [['s47', 'A', null], ['s48', 'A', null], ['s52', 'A', null], ['s53', 'A', null],
        ['s55', 'A', null], ['s56', 'A', null],
        ['s46', 'B', '1.10.0'], ['s49', 'B', '10.10.10'], ['s50', 'B', '1.1.0'], ['s51', 'B', '1.1.0'],
        ['s54', 'B', '1.1.0'], ['s57', 'B', '10.0.0'], ['s61', 'B', '1.1.0']])
        assert.deepEqual([r[n].security?.tier, r[n].target, r[n].error ?? null], [tier, target, null], `${n}: ${JSON.stringify(r[n])}`);
      assert.deepEqual([r.s58.security?.tier, r.s58.target], ['A', null], `Debian range: plain-number order must not decide: ${JSON.stringify(r.s58)}`);
      assert.deepEqual([r.s59.security?.tier, r.s59.target], ['A', null], `Debian versions[]: plain-number equality must not decide: ${JSON.stringify(r.s59)}`);
      assert.deepEqual([r.s60.security?.tier, r.s60.target], ['A', null], `an ecosystem without a comparator never lifts the gate: ${JSON.stringify(r.s60)}`);
      for (const [n, tier, target] of [['s62', 'B', '1.1.0'], ['s63', 'B', '1.1.0'], ['s64', 'A', null], ['s65', 'A', null]])
        assert.deepEqual([r[n].security?.tier, r[n].target, r[n].error ?? null], [tier, target, null], `${n}: ${JSON.stringify(r[n])}`);

      hits.length = 0;
      await run(files(['s8']));
      assert.deepEqual([osvHits().length, hits.filter(h => h.p.endsWith('/security-advisories')).length], [0, 1], 'no CVE, no OSV call, one advisory GET');

      hits.length = 0;
      const off = rows(await run(files(['s1']), { securityFastPath: false }));
      assert.deepEqual([off.s1.target, 'security' in off.s1, off.s1.qualifiesAt, osvHits().length, hits.filter(h => h.p.includes('advisories')).length], [null, false, plusDays(pub('s1'), 7), 0, 0], 'securityFastPath: false is the plain 7-day gate');

      // A failed check carries the old row forward; with the fast path off it loses the security
      // tier and the target only that tier allowed, so the 7-day gate holds for cached rows too.
      const cached = await run(files(['s3', 'g14']));
      assert.deepEqual([rows(cached).s3.target, rows(cached).s3.security?.tier], ['1.1.0', 'A'], 'precondition: tier A target');
      const prevHandler = handler;
      handler = () => [500, { message: 'down' }];
      await checkUpdates(cached, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const keep = rows(cached);
      assert.deepEqual([keep.g14.target, keep.g14.security?.tier, keep.g14.qualifiesAt], ['1.1.0', 'A', plusDays(pub('g14'), 2)], 'fast path on: the cached tier A target stays');
      assert.match(keep.g14.error, /HTTP 500/, 'the row is carried forward from a failed check');
      // s3 has aged past 7 days since it was cached: its target stays, only `security` goes.
      const aged8 = daysAgo(8);
      for (const r of cached.prepare('SELECT id, value FROM updates').all()) {
        const v = JSON.parse(r.value);
        if (v.name === 's3') cached.prepare('UPDATE updates SET value = ? WHERE id = ?').run(JSON.stringify({ ...v, publishedAt: aged8 }), r.id);
      }
      await checkUpdates(cached, { dataRepo: 'demo/data', token: 'tok-xyz', securityFastPath: false });
      const gone = rows(cached);
      assert.deepEqual([gone.g14.target, 'security' in gone.g14, gone.g14.qualifiesAt, gone.g14.latest, gone.g14.error], [null, false, plusDays(pub('g14'), 7), '1.1.0', keep.g14.error], 'fast path off: a cached young target follows the 7-day gate');
      assert.deepEqual([gone.s3.target, 'security' in gone.s3, gone.s3.qualifiesAt], ['1.1.0', false, plusDays(aged8, 7)], 'fast path off: a cached target 7 days old stays');
      handler = prevHandler;

      // A carried row (fetch error) drops its tier when the switch is off, and keeps it when on.
      // 'aged': the carried release is a week old by now, so its target stands without the tier.
      for (const mode of ['off', 'on', 'aged']) {
        const db = mkDb(files(['s1']));
        await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
        assert.equal(rows(db).s1.security?.tier, 'B');
        if (mode === 'aged') {
          for (const r of db.prepare('SELECT id, value FROM updates').all()) {
            const v = JSON.parse(r.value);
            if (v.name === 's1') db.prepare('UPDATE updates SET value = ? WHERE id = ?').run(JSON.stringify({ ...v, publishedAt: old30 }), r.id);
          }
        }
        const prev = handler;
        handler = url => url.pathname === '/gh/repos/fake/s1/releases' ? [503, { message: 'down' }] : prev(url);
        try {
          await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz', ...(mode === 'on' ? {} : { securityFastPath: false }) });
        } finally { handler = prev; }
        const c = rows(db).s1;
        assert.ok(typeof c.error === 'string' && c.error.includes('503'), JSON.stringify(c));
        if (mode === 'on') assert.deepEqual([c.security?.tier, c.target], ['B', '1.1.0'], 'switch on keeps the carried tier');
        else if (mode === 'off') assert.deepEqual(['security' in c, c.target, c.qualifiesAt], [false, null, plusDays(pub('s1'), 7)], 'switch off drops the carried tier');
        else assert.deepEqual(['security' in c, c.target, c.qualifiesAt], [false, '1.1.0', plusDays(old30, 7)], 'a week-old carried target stays');
        db.close();
      }

      // Property: release-author signals (body text, repo advisories) never lift the gate and
      // never break the row, whatever their shape. No OSV record exists, so a 1-day-old release
      // stays no target and its tier is never B.
      const toks = ['security', 'Security', ' ', 'fix', 'fixes', 'release', 'update', '\n', '\r\n', '\t', '#', '>', '*', '-', '_',
        'GHSA', 'GHSA-2345-6789-cfgh', 'ghsa-MRHX-c7xc-m3w5', 'CVE-2026-9999', 'cve-1-1', '1.1.0', 'x', ':'];
      const junk = ['1.1.0', '>= 1.0.0, 1.1.0', null, 7, {}, [], 'bogus'];
      const pick = (rand, a) => a[Math.floor(rand() * a.length)];
      const cases = [];
      forAll((rand, size) => {
        const body = rand() < 0.1 ? null : Array.from({ length: Math.floor(rand() * 12 * size) }, () => pick(rand, toks)).join('');
        const adv = rand() < 0.3 ? pick(rand, [null, {}, 'x']) : Array.from({ length: Math.floor(rand() * 3) }, () =>
          rand() < 0.2 ? pick(rand, junk) : { ghsa_id: pick(rand, [...toks, null]), vulnerabilities: rand() < 0.2 ? pick(rand, junk) : [{ patched_versions: pick(rand, junk) }] });
        return { body, adv };
      }, input => { cases.push(input); });
      handler = url => {
        const m = url.pathname.match(/^\/gh\/repos\/fake\/p(\d+)\/(releases|security-advisories)$/);
        if (!m) return null;
        const c = cases[m[1]];
        return [200, m[2] === 'releases' ? [rel('1.1.0', 1, c.body)] : c.adv];
      };
      const prop = rows(await run({ 'upstreams.json': UP(cases.map((_, i) => item(`p${i}`, { version: '1.0.0', check: { type: 'github-release', tagPrefix: 'v' } }))) }));
      cases.forEach((c, i) => {
        const p = prop[`p${i}`];
        assert.deepEqual([p.target, p.error ?? null, p.security?.tier === 'B', p.security?.cves.length > 20, p.security?.ghsas.length > 20],
          [null, null, false, false, false], `property failed: input=${JSON.stringify(c)} row=${JSON.stringify(p)}`);
      });
      handler = prevHandler;

      // OSV records persist in osv_cache: a fresh record or 404 skips the GET, a stale one
      // (record 6 h, 404 1 h) is fetched again, a 500 is never cached.
      hits.length = 0;
      const cdb = mkDb(files(['s1', 's2', 's7']));
      const check = () => checkUpdates(cdb, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const osvCounts = () => ['CVE-2026-1234', 'CVE-2026-2002', 'CVE-2026-2007'].map(id => osvHits(id).length);
      const age = (id, ms) => cdb.prepare('UPDATE osv_cache SET fetchedAt = ? WHERE id = ?').run(new Date(Date.now() - ms).toISOString(), id);
      await check();
      await check();
      assert.deepEqual(osvCounts(), [1, 1, 2], 'a cached record and a cached 404 skip the GET, a 500 is not cached');
      assert.equal(rows(cdb).s1.security.tier, 'B', 'a cached record still gives tier B');
      assert.deepEqual(cdb.prepare('SELECT id FROM osv_cache ORDER BY id').all().map(r => r.id), ['CVE-2026-1234', 'CVE-2026-2002']);
      age('CVE-2026-1234', 2 * 3600_000);
      age('CVE-2026-2002', 2 * 3600_000);
      await check();
      assert.deepEqual(osvCounts(), [1, 2, 3], 'a 2-hour-old 404 is fetched again, a 2-hour-old record is not');
      age('CVE-2026-1234', 6 * 3600_000 + 1000);
      await check();
      assert.deepEqual(osvCounts(), [2, 2, 4], 'a record past its 6-hour TTL is fetched again');
    }

    // Alert feeds as tier B sources: a CISA or CERT-EU alert counts only when its title names the
    // row's advisoryProduct (whole word) and its text names the cited CVE. OSV stays 404 here.
    {
      const day1 = daysAgo(1);
      const rel = (v, body) => ({ tag_name: `v${v}`, draft: false, prerelease: false, published_at: day1, html_url: `n${v}`, body });
      const rss = items => `<?xml version="1.0"?><rss><channel>${items.map(([t, l, d]) => `<item><title>${t}</title><link>${l}</link>${d == null ? '' : `<description>${d}</description>`}</item>`).join('')}</channel></rss>`;
      // Lower-case ids still match; an item without a description is skipped, never fatal.
      // A title with `: ` gives an empty pattern a match point: a blank product must bind nothing.
      const cisaXml = rss([['Acme Widget Server: update', 'https://cisa/a1', 'Fixes cve-2026-3001, CVE-2026-3004 and CVE-2026-30050.'], ['Other Thing', 'https://cisa/a2', 'CVE-2026-3002'], ['Widget news', 'https://cisa/a3', null]]);
      // CERT-EU links carry whitespace (as live); only `/security-advisories/<yyyy>-<n>/?` at the end of a link is an id.
      const eu = '\n   https://cert.europa.eu/publications/security-advisories/';
      const euXml = rss([['2026-018: Critical Vulnerabilities in Widget', `${eu}2026-018/\n  `, 'no ids here'],
        ['bad link', 'https://cert.europa.eu/elsewhere/', 'x'], ['2026-019: Gone', `${eu}2026-019/`, 'x'],
        ['2026-020', `${eu}2026-020/evil`, 'x'], ['2026-021', `${eu}2026-021`, 'x'], ['2026-022', `${eu}2026-022/`, 'x']]);
      const eu18 = { title: 'Critical Vulnerabilities in Widget', content_markdown: 'Patch CVE-2026-3003 now.' };
      // [advisoryProduct, cited body]
      const cases = {
        p1: ['Widget', 'Fixes CVE-2026-3001.'], // CISA alert, same product: tier B
        p2: ['Gadget', 'Fixes CVE-2026-3001.'], // alert for another product: tier A
        p3: ['widget', 'Fixes CVE-2026-3003.'], // CERT-EU advisory JSON names the CVE: tier B
        p4: [undefined, 'Fixes CVE-2026-3001.'], // no binding: tier A
        p5: ['Widget', 'Fixes CVE-2026-3005.'], // the alert names CVE-2026-30050, another id: tier A
        p6: ['Widg', 'Fixes CVE-2026-3001.'], // product as a word part: tier A
        p7: ['Widget', 'Fixes CVE-2026-3002.'], // CVE named only in another product's alert: tier A
        p8: ['Widget', 'Fixes CVE-2026-3001 and CVE-2026-3004.'], // one alert names both: one source
        p9: [' Widget', 'Fixes CVE-2026-3001.'], // the product is trimmed: tier B
        p10: ['  ', 'Fixes CVE-2026-3001.'], // a blank product binds nothing: tier A
      };
      let feeds = { cisa: [200, cisaXml], eu: [200, euXml] };
      handler = url => {
        const gh = url.pathname.match(/^\/gh\/repos\/fake\/(p\d+)\/releases$/);
        if (gh) return [200, [rel('1.1.0', cases[gh[1]][1])]];
        if (url.pathname === '/cisa/cybersecurity-advisories/all.xml') return feeds.cisa;
        if (url.pathname === '/certeu/publications/security-advisories-rss') return feeds.eu;
        if (url.pathname === '/certeu/publications/security-advisories/2026-018/json') return [200, eu18];
        if (url.pathname === '/certeu/publications/security-advisories/2026-022/json') return [200, null];
        return null;
      };
      const files = names => ({ 'upstreams.json': UP(names.map(n => item(n, { version: '1.0.0', check: { type: 'github-release', tagPrefix: 'v', advisoryProduct: cases[n][0] } }))) });
      const feedHits = () => hits.filter(h => h.p.startsWith('/cisa/') || h.p.startsWith('/certeu/')).map(h => h.p);
      hits.length = 0;
      const r = rows(await run(files(Object.keys(cases))));
      const pub = r.p1.publishedAt;
      assert.deepEqual([r.p1.target, r.p1.qualifiesAt, r.p1.security], ['1.1.0', pub, { cves: ['CVE-2026-3001'], ghsas: [], sources: ['cisa:https://cisa/a1'], tier: 'B' }], 'a CISA alert for the same product lifts the gate');
      assert.deepEqual([r.p3.target, r.p3.security?.sources], ['1.1.0', ['cert-eu:2026-018']], 'a CERT-EU advisory for the same product lifts the gate');
      assert.deepEqual(r.p8.security?.sources, ['cisa:https://cisa/a1'], 'one alert is one source');
      assert.deepEqual([r.p9.security?.tier, r.p9.target], ['B', '1.1.0'], 'a padded product is trimmed');
      for (const n of ['p2', 'p4', 'p5', 'p6', 'p7', 'p10'])
        assert.deepEqual([r[n].security?.tier, r[n].target, r[n].qualifiesAt], ['A', null, plusDays(pub, 2)], `${n}: ${JSON.stringify(r[n])}`);
      assert.deepEqual(feedHits().sort(), ['/certeu/publications/security-advisories-rss', '/certeu/publications/security-advisories/2026-018/json',
        '/certeu/publications/security-advisories/2026-019/json', '/certeu/publications/security-advisories/2026-021/json',
        '/certeu/publications/security-advisories/2026-022/json', '/cisa/cybersecurity-advisories/all.xml'], 'each feed once per run');
      assert.ok(hits.filter(h => h.p.startsWith('/cisa/') || h.p.startsWith('/certeu/')).every(h => h.auth === null), 'feeds never get the GitHub token');

      hits.length = 0;
      await run(files(['p4']));
      assert.deepEqual(feedHits(), [], 'no advisoryProduct, no feed fetch');
      await run(files(['p1']), { securityFastPath: false });
      assert.deepEqual(feedHits(), [], 'securityFastPath: false fetches no feed');

      feeds = { cisa: [500, 'boom'], eu: [503, 'down'] };
      const f = rows(await run(files(['p1', 'p3'])));
      assert.deepEqual([f.p1.security?.tier, f.p1.target, f.p3.security?.tier, f.p3.target], ['A', null, 'A', null], 'a feed error fails closed to tier A');
      // A network error (nothing listens on port 1) also fails closed, never an error row.
      process.env.ALATE_TEST_CISA_BASE = process.env.ALATE_TEST_CERTEU_BASE = 'http://127.0.0.1:1';
      try {
        const n = rows(await run(files(['p1'])));
        assert.deepEqual([n.p1.security?.tier, n.p1.target, n.p1.error ?? null], ['A', null, null], 'a feed network error fails closed to tier A');
      } finally {
        process.env.ALATE_TEST_CISA_BASE = `${upBase}/cisa`;
        process.env.ALATE_TEST_CERTEU_BASE = `${upBase}/certeu`;
      }
      // A feed that accepts the request and then stalls mid-body (headers sent, the rest
      // never comes) must also fail closed: the timeout cap fires while getText reads the
      // body, and without the chain catch that rejection would poison the memoized alerts
      // promise and turn every alerts-reading row into an error row.
      // ALATE_TEST_FETCH_TIMEOUT_MS shortens the cap so this test waits 300 ms, not 15 s.
      {
        const savedTimeout = process.env.ALATE_TEST_FETCH_TIMEOUT_MS;
        try {
          process.env.ALATE_TEST_FETCH_TIMEOUT_MS = '300';
          feeds = { cisa: [200, cisaXml.slice(0, 40), 'stall'], eu: [200, euXml] };
          hits.length = 0;
          const s = rows(await run(files(['p1'])));
          assert.deepEqual([s.p1.security?.tier, s.p1.security?.sources, s.p1.target, s.p1.error ?? null],
            ['A', [], null, null], 'a stalled feed body fails closed to tier A');
          assert.deepEqual(feedHits().filter(h => h.startsWith('/cisa')), ['/cisa/cybersecurity-advisories/all.xml'],
            'the stalled CISA feed was fetched exactly once, the poisoned-promise way');
        } finally {
          if (savedTimeout === undefined) delete process.env.ALATE_TEST_FETCH_TIMEOUT_MS; else process.env.ALATE_TEST_FETCH_TIMEOUT_MS = savedTimeout;
          feeds = { cisa: [200, cisaXml], eu: [200, euXml] };
        }
      }
    }

    // github-path: first-seen gate, prefix-tolerant same-sha, query string shape, error rows, missing fields.
    {
      handler = url => {
        if (url.pathname === '/gh/repos/o/p/commits') return [200, [{ sha: 'abc1234567890', commit: { committer: { date: old30 } }, html_url: 'pu' }]];
        if (url.pathname === '/gh/repos/o/p4/commits') return [200, [{ sha: 'def4567890', commit: { committer: { date: fresh2 } }, html_url: 'pu4' }]];
        if (url.pathname === '/gh/repos/o/p9/commits') return [200, [{ sha: 'def4567890', commit: { committer: { date: fresh2 } }, html_url: 'pu9' }]];
        if (url.pathname === '/gh/repos/o/empty/commits') return [200, []];
        if (url.pathname === '/gh/repos/o/nosha/commits') return [200, [{ commit: { committer: { date: old30 } } }]];
        if (url.pathname === '/gh/repos/o/nocommit/commits') return [200, [{ sha: 'x7', commit: {} }]];
        if (url.pathname === '/gh/repos/o/nocommit2/commits') return [200, [{ sha: 'x8', html_url: 'u8' }]];
        return null;
      };
      hits.length = 0;
      const r = rows(await run({ 'upstreams.json': UP([
        item('p1', { origin: 'https://github.com/o/p', check: { type: 'github-path' } }),
        item('p2', { origin: 'https://github.com/o/p', version: 'abc1234', check: { type: 'github-path' } }),
        item('p3', { origin: 'https://github.com/o/p', version: 'zzz', check: { type: 'github-path' } }),
        item('p8', { origin: 'https://github.com/o/p4', check: { type: 'github-path' } }),
        item('p9', { origin: 'https://github.com/o/p9', version: 'def4567890', check: { type: 'github-path', path: 'sub/dir', branch: 'main' } }),
        item('p10', { origin: 'https://github.com/o/p', version: '567890', check: { type: 'github-path' } }),
        item('p5', { origin: 'https://github.com/o/empty', check: { type: 'github-path' } }),
        item('p6', { origin: 'https://github.com/o/nosha', check: { type: 'github-path' } }),
        item('p7', { origin: 'https://github.com/o/nocommit', check: { type: 'github-path' } }),
        item('p11', { origin: 'https://gitlab.com/g', check: { type: 'github-path' } }),
        item('p12', { origin: null, check: { type: 'github-path' } }),
        item('p13', { origin: 'https://github.com/o/nocommit2', check: { type: 'github-path' } }),
      ]) }));
      assert.deepEqual([r.p1.latest, r.p1.target, r.p1.notesUrl], ['abc1234567890', null, 'pu'], 'a backdated commit date never qualifies on first sight');
      assert.ok(Math.abs(Date.parse(r.p1.publishedAt) - Date.now()) < 60_000, 'publishedAt is the first-seen moment, not the commit date');
      assert.deepEqual([r.p2.target, r.p2.current], [null, 'abc1234'], 'prefix-tolerant current never targets');
      assert.equal(r.p3.target, null);
      assert.deepEqual([r.p8.latest, r.p8.target, r.p8.current ?? null], ['def4567890', null, null], 'an unknown current never targets on first sight');
      assert.equal(r.p9.target, null);
      assert.deepEqual(hits.find(h => h.p === '/gh/repos/o/p9/commits').q, { per_page: '1', path: 'sub/dir', sha: 'main' });
      assert.deepEqual(hits.find(h => h.p === '/gh/repos/o/p/commits').q, { per_page: '1' });
      assert.equal(r.p10.target, null, 'a suffix current is not the same commit, but first-seen still gates');
      assert.equal(r.p5.error, 'no commit found on o/empty');
      assert.equal(r.p6.error, 'no commit found on o/nosha');
      assert.deepEqual([r.p7.latest, r.p7.error ?? null], ['x7', null], 'a head without committer data stays error-free and gates on first-seen');
      assert.ok(Math.abs(Date.parse(r.p7.publishedAt) - Date.now()) < 60_000);
      assert.equal(r.p11.error, 'cannot parse repo from origin https://gitlab.com/g');
      assert.equal(r.p12.error, 'cannot parse repo from origin (none)');
      assert.deepEqual([r.p13.latest, r.p13.error ?? null], ['x8', null], 'a head without a commit object stays error-free');
      assert.ok(Math.abs(Date.parse(r.p13.publishedAt) - Date.now()) < 60_000);
    }

    // github-path and skill head mode: only a soaked update_seen record qualifies a head, a
    // backdated committer date (GIT_COMMITTER_DATE) never does, and a new sha restarts the soak.
    {
      let head = { sha: 'oldsha', commit: { committer: { date: old30 } }, html_url: 'hu' };
      handler = url => {
        if (url.pathname === '/gh/repos/o/soak/commits') return [200, [head]];
        if (url.pathname === '/gh/repos/o/soak/releases') return [200, []];
        if (url.pathname === '/gh/repos/o/soak/git/trees/HEAD') return [200, { tree: [{ path: 'skills/soak', type: 'tree', sha: 'newTree' }] }];
        return null;
      };
      const db = await run({
        'upstreams.json': UP([item('gp1', { origin: 'https://github.com/o/soak', check: { type: 'github-path' } })]),
        'user/agents/.skill-lock.json': JSON.stringify({ skills: {
          soak: { sourceUrl: 'https://github.com/o/soak.git', skillPath: 'skills/soak/SKILL.md', skillFolderHash: 'staleHash' },
        } }),
      });
      const first = rows(db);
      assert.deepEqual([first.gp1.target, first.soak.target], [null, null], 'backdated commit dates never qualify on first sight');
      assert.ok(Math.abs(Date.parse(first.gp1.publishedAt) - Date.now()) < 60_000);
      assert.equal(first.gp1.qualifiesAt, plusDays(first.gp1.publishedAt, 7), 'qualifiesAt repeats the first-seen moment, not the forged date');
      assert.equal(first.soak.publishedAt, first.gp1.publishedAt, 'both rows share the run clock as their first-seen moment');
      const back = daysAgo(9);
      db.prepare("UPDATE update_seen SET seenAt = ? WHERE key IN ('item:gp1|oldsha', 'skill:soak|oldsha')").run(back);
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const second = rows(db);
      assert.deepEqual([second.gp1.target, second.gp1.publishedAt], ['oldsha', back], 'INSERT OR IGNORE keeps the first-seen moment');
      assert.deepEqual([second.soak.target, second.soak.publishedAt], ['oldsha', back], 'the skill head rule gates on the same soaked row');
      // A new head sha starts its own soak, even when its commit date claims to be ancient.
      head = { sha: 'newsha', commit: { committer: { date: old30 } }, html_url: 'hu2' };
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const third = rows(db);
      assert.deepEqual([third.gp1.target, third.soak.target], [null, null], 'a new sha restarts the soak');
      assert.ok(Math.abs(Date.parse(third.gp1.publishedAt) - Date.now()) < 60_000);
      // Force-push revert and restore: the returning sha must not inherit the soaked row that
      // its earlier stay built, so the same 7-day soak applies again.
      head = { sha: 'oldsha', commit: { committer: { date: old30 } }, html_url: 'hu' };
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const fourth = rows(db);
      assert.deepEqual([fourth.gp1.target, fourth.soak.target], [null, null], 'a sha that left and returned restarts its soak');
      assert.ok(Math.abs(Date.parse(fourth.gp1.publishedAt) - Date.now()) < 60_000, 'the returning sha starts a fresh first-seen moment');
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM update_seen WHERE substr(key, 1, ?) = ?').get('item:gp1|'.length, 'item:gp1|').n, 1,
        'only the current head keeps a seen row');
    }

    // Shipped Ottr skills (lib/shipped.mjs): a row per pin beside the lock rows, the same
    // 7-day first-seen gate, snapshot-name suppression, and a removed notification.
    {
      const pin = SHIPPED_PIN.commit;
      const names = shipped.map(s => s.name);
      const fakeHead = sha => ({ sha, commit: { committer: { date: old30 } }, html_url: `https://github.com/ottr-ai/ottr/commit/${sha}` });
      let head = pin;
      let drop = ''; // HEAD loses this pin path: the removed-folder case
      let pinDrop = ''; // the pin commit's tree loses this pin path: the broken-pin error case
      let treeOverride = {}; // pin name -> HEAD tree sha: the genuinely-changed-tree case
      const commitSearches = []; // query strings of the commits requests, one per runPathCheck call
      handler = url => {
        if (url.pathname === '/gh/repos/ottr-ai/ottr/commits') {
          commitSearches.push(url.search);
          return [200, [fakeHead(head)]];
        }
        const treeTag = /^\/gh\/repos\/ottr-ai\/ottr\/git\/trees\/(.+)$/.exec(url.pathname);
        if (treeTag) {
          const atPin = decodeURIComponent(treeTag[1]) === SHIPPED_PIN.commit;
          const gone = atPin ? pinDrop : drop;
          return [200, { tree: shipped.filter(s => s.path !== gone).map(s => ({ path: s.path, type: 'tree', sha: atPin || treeOverride[s.name] == null ? `t-${s.name}` : treeOverride[s.name] })) }];
        }
        return null;
      };
      // Fresh first seen: one row per vendored folder, current is the pinned commit, no target yet.
      const db = await run({});
      let r = rows(db);
      for (const p of shipped) {
        const u = r[p.name];
        assert.deepEqual([u.current, u.latest, u.target, u.repo, u.pin, u.removed ?? null],
          [pin, pin, null, SHIPPED_REPO, { file: 'lib/shipped.mjs', key: p.name }, null], JSON.stringify(u));
        assert.equal(u.origin, `${SHIPPED_PIN.source}/tree/${pin}/${p.path}`);
      }
      assert.ok(loadUpdates(db).updates.every(isValidUpdateRecord), 'every shipped record passes the board shape');
      // The head equals the pin: no target even once the first-seen record is a week old.
      for (const n of names) db.prepare('UPDATE update_seen SET seenAt = ? WHERE key LIKE ?').run(old30, `shipped-skill:${n}|%`);
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      r = rows(db);
      for (const n of names) assert.equal(r[n].target, null, 'current equal to the pinned commit never targets');

      // A moved head whose folder trees still match the pin is a re-pin ancestor case: the
      // commit compare would offer it, but the content already sits in the pin, so no target
      // ever, soak or not. (This exact shape targeted the old head sha before the tree compare.)
      head = 'b'.repeat(40);
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      r = rows(db);
      for (const n of names) {
        assert.equal(r[n].latest, head, 'the moved head shows up as latest');
        assert.equal(r[n].target, null, 'first seen this run: the soak starts now');
      }
      db.prepare("UPDATE update_seen SET seenAt = ? WHERE key LIKE 'shipped-skill:%'").run(old30);
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      r = rows(db);
      for (const n of names) assert.equal(r[n].target, null, 'a soaked head whose folder tree matches the pin never targets');

      // A head whose tree genuinely differs from the pin's tree qualifies after the soak, and
      // only for the changed path. The head moves to a new sha first: one commit carries one
      // tree, so the changed content arrives on a commit of its own, and its soak starts fresh.
      head = 'c'.repeat(40);
      treeOverride['ui-ux-check'] = 't-changed-ui-ux-check';
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      r = rows(db);
      for (const n of names) assert.equal(r[n].target, null, 'a changed tree soaks from its own first seen');
      db.prepare("UPDATE update_seen SET seenAt = ? WHERE key LIKE 'shipped-skill:%'").run(old30);
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      r = rows(db);
      assert.equal(r['ui-ux-check'].target, head, 'a soaked changed tree qualifies');
      // The path compare rides on the commits query: a shipped row must ask for its own
      // pin path, never for the repo's last commit regardless of path.
      const pinPath = shipped.find(s => s.name === 'ui-ux-check').path;
      assert.ok(commitSearches.some(s => s.includes(`path=${encodeURIComponent(pinPath)}`)), 'the shipped row queries its pin path');
      for (const n of names.filter(n => n !== 'ui-ux-check')) assert.equal(r[n].target, null, 'unchanged paths stay at no target');
      assert.ok(loadUpdates(db).updates.every(isValidUpdateRecord), 'targeted records still pass the board shape');
      treeOverride = {};

      // Suppression: a snapshot skill folder of the same name wins, the shipped row is
      // skipped, and the other pins keep their rows.
      const supp = await run({ 'user/agents/skills/check-ottr-board/SKILL.md': 'x' });
      r = rows(supp);
      assert.equal(r['check-ottr-board'], undefined, 'the data repo copy suppresses the shipped row');
      assert.deepEqual(names.filter(n => r[n] != null), names.filter(n => n !== 'check-ottr-board'), 'the other pins keep their rows');
      // A managed-skills copy suppresses too: the pattern's %skills/ tail matches both dirs.
      const supp2 = await run({ 'user/managed-skills/ui-ux-check/SKILL.md': 'x' });
      assert.equal(rows(supp2)['ui-ux-check'], undefined, 'a managed-skills copy suppresses the shipped row');
      // A matched row whose override folder is empty (the pin name ends the path) never suppresses.
      const suppEmptyRoot = await run({ 'user/retro/skills/retro': 'x' });
      r = rows(suppEmptyRoot);
      assert.ok(r['retro'] != null, 'a matched row whose override folder is empty never suppresses');
      assert.deepEqual(names.filter(n => r[n] != null), names, 'the other pins keep their rows');
      // An override root whose child is another skill suppresses nothing else.
      // The row must pass the snapshot GLOB (user/*retro/*) for isOverridePath to run at
      // all: a skills child that is another skill, with retro nested deeper, is not an
      // override for retro and must not hide the row.
      const suppOtherChild = await run({ 'user/skills/other/retro/SKILL.md': 'x' });
      assert.ok(rows(suppOtherChild)['retro'] != null, 'an override root whose child is another skill suppresses nothing else');
      // The override root is the snapshot's user layer only: a docs copy is not an override
      // and must not hide the row, and the installer skips by folder presence, so any file
      // inside the user override dir (no SKILL.md needed) suppresses.
      const docsCopy = await run({ 'docs/skills/check-ottr-board/SKILL.md': 'x' });
      assert.ok(rows(docsCopy)['check-ottr-board'] != null, 'a docs/skills copy is not an override root');
      const readmeOnly = await run({ 'user/agents/skills/ui-ux-check/README.md': 'x' });
      assert.equal(rows(readmeOnly)['ui-ux-check'], undefined, 'a user override dir suppresses without a SKILL.md');
      const bareRoot = await run({ 'user/skills/check-ottr-board/anything.txt': 'x' });
      assert.equal(rows(bareRoot)['check-ottr-board'], undefined, 'a zero-middle-dir user override suppresses too');
      // First-root-wins (collectSkillDirs): a deeper skills-named segment sits inside the
      // already-collected skill, so it is never seen as a root and neither counts nor hides.
      const deepRoot = await run({ 'user/agents/skills/custom/references/skills/check-ottr-board/SKILL.md': 'x' });
      assert.ok(rows(deepRoot)['check-ottr-board'] != null, 'a skills dir inside a collected skill is not an override root');
      const deepManaged = await run({ 'user/agents/managed-skills/other/references/skills/ui-ux-check/SKILL.md': 'x' });
      assert.ok(rows(deepManaged)['ui-ux-check'] != null, 'a managed-skills dir inside a collected skill is not an override root');
      // A file directly under the first root's skill child suppresses; a same-named folder
      // with no content inside does not (the installer collects dirs with children).
      const directChild = await run({ 'user/agents/skills/diff-security-review/SKILL.md': 'x' });
      assert.equal(rows(directChild)['diff-security-review'], undefined, 'the first root wins');
      const noRoot = await run({ 'user/check-ottr-board/SKILL.md': 'x' });
      assert.ok(rows(noRoot)['check-ottr-board'] != null, 'a user-layer dir with no skills root is not an override');

      // Folder gone upstream: a removed notification row, never a target, no age gate.
      drop = '.agents/skills/check-ottr-board';
      const gone = await run({});
      const g = rows(gone)['check-ottr-board'];
      assert.deepEqual([g.removed, g.target, g.latest, g.current], [true, null, head, pin], JSON.stringify(g));
      assert.equal(g.kind, 'image-pin', 'a removed shipped row keeps the re-pin kind');
      assert.ok(loadUpdates(gone).updates.every(isValidUpdateRecord), 'the removed record passes the board shape');
      drop = '';

      // Broken pin: the pin commit's tree lacks the folder, so the row errors out and never
      // serves a target (the "broken pin surfaces an error row" precedent).
      pinDrop = '.agents/skills/check-ottr-board';
      const broken = await run({});
      const b = rows(broken)['check-ottr-board'];
      assert.deepEqual([b.target, b.latest, b.current ?? null], [null, null, null], JSON.stringify(b));
      assert.ok(String(b.error).includes(`has no folder at .agents/skills/check-ottr-board`), JSON.stringify(b));
      pinDrop = '';

      // Transition regression: an aged target carried by an earlier pin must not survive a
      // pin error. ui-ux-check holds target = head from the soaked changed-tree case above;
      // when the pin commit's tree later loses that folder, the row carries the error and
      // the target is cleared (otherwise the board schedules stale work under a broken pin).
      pinDrop = '.agents/skills/ui-ux-check';
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      r = rows(db);
      const stale = r['ui-ux-check'];
      assert.ok(String(stale.error).includes(`has no folder at .agents/skills/ui-ux-check`), JSON.stringify(stale));
      assert.equal(stale.target, null, 'a pin error clears the carried target');
      assert.ok(isValidUpdateRecord(stale), 'the error row stays a harmless board record');
      pinDrop = '';
    }

    // Fail-closed vendor: when the vendored skill tree is absent, shippedSkills throws and
    // buildShippedRows plans no shipped rows instead of crashing the check. The tree is the
    // real checkout's, so the catch branch runs in a child process against a copied tool
    // layout with no shipped/ directory.
    {
      const bareRoot = mkdtempSync(join(tmpdir(), 'alate-noship-'));
      cpSync(join(repoRoot, 'lib'), join(bareRoot, 'lib'), { recursive: true });
      writeFileSync(join(bareRoot, 'probe.mjs'), `
        import { DatabaseSync } from 'node:sqlite';
        import { initUpdates, checkUpdates, loadUpdates } from './lib/updates.mjs';
        const db = new DatabaseSync(':memory:');
        initUpdates(db);
        db.exec('CREATE TABLE files (path TEXT PRIMARY KEY, content TEXT)');
        await checkUpdates(db, { dataRepo: 'demo/data', token: null });
        const found = loadUpdates(db).updates.filter(u => u.pin?.file === 'lib/shipped.mjs');
        console.log(JSON.stringify({ count: found.length }));
      `);
      const out = spawnSync(process.execPath, ['probe.mjs'], { cwd: bareRoot, encoding: 'utf8' });
      assert.equal(out.status, 0, `probe failed: ${out.stderr}`);
      assert.equal(JSON.parse(out.stdout).count, 0, 'an absent vendored tree plans no shipped rows');
    }

    // npm: created/modified exclusion, prerelease exclusion, pick, package fallback, empty doc.
    {
      handler = url => {
        if (url.pathname === '/npm/n1') return [200, { time: { created: old30, modified: old30, '0.1': old30 } }];
        if (url.pathname === '/npm/n2') return [200, { time: { '1.0-a': old30, created: old30, modified: old30 } }];
        if (url.pathname === '/npm/n4') return [200, { time: { '2.0.0': fresh2, '1.5.0': old30 } }];
        if (url.pathname === '/npm/n5') return [200, { time: { '2.0.0': old30 } }];
        return null;
      };
      const r = rows(await run({ 'upstreams.json': UP([
        item('n1', { check: { type: 'npm', package: 'n1' }, version: '0.0.1' }),
        item('n2', { check: { type: 'npm', package: 'n2' } }),
        item('n4', { check: { type: 'npm' }, version: '1.5.0' }),
        item('n5', { check: { type: 'npm', package: 'n5' } }),
      ]) }));
      assert.deepEqual([r.n1.latest, r.n1.target, r.n1.publishedAt, r.n1.notesUrl, r.n1.qualifiesAt], ['0.1', '0.1', old30, 'https://www.npmjs.com/package/n1', plusDays(old30, 7)]);
      assert.deepEqual([r.n2.latest, r.n2.target, r.n2.publishedAt], [null, null, null]);
      assert.deepEqual([r.n4.latest, r.n4.target, r.n4.publishedAt], ['2.0.0', null, fresh2]);
      assert.deepEqual([r.n5.current, r.n5.target], [null, '2.0.0']);
      assert.ok(hits.filter(h => h.p.startsWith('/npm/')).every(h => h.auth === null), 'the GitHub token never rides npm');
    }

    // node-dist: major filter, rc exclusion, equal and above current, empty result, exact notesUrl.
    {
      handler = url => url.pathname === '/dist/index.json' ? [200, [
        { version: 'v22.5.0', date: fresh2 }, { version: 'v22.20.0', date: old30 }, { version: 'v22.19.0-rc.1', date: old30 },
        { version: 'v23.1.0', date: old30 }, { version: 'v21.0.0', date: old30 },
      ]] : null;
      const r = rows(await run({ 'upstreams.json': UP([
        item('node1', { version: '22.1.0', check: { type: 'node-dist', major: 22 } }),
        item('node2', { version: '22.20.0', check: { type: 'node-dist', major: 22 } }),
        item('node3', { version: '1.0.0', check: { type: 'node-dist', major: 99 } }),
        item('node4', { version: '22.30.0', check: { type: 'node-dist', major: 22 } }),
      ]) }));
      assert.deepEqual([r.node1.latest, r.node1.target, r.node1.publishedAt, r.node1.notesUrl], ['22.20.0', '22.20.0', old30, `${upBase}/dist/`]);
      assert.deepEqual([r.node2.target, r.node2.latest, r.node2.publishedAt], [null, '22.20.0', old30]);
      assert.deepEqual([r.node3.latest, r.node3.target, r.node3.publishedAt, r.node3.error ?? null], [null, null, null, null]);
      assert.deepEqual([r.node4.latest, r.node4.target], ['22.20.0', null], 'a current above every build never targets');
      assert.ok(hits.filter(h => h.p.startsWith('/dist/')).every(h => h.auth === null));
    }

    // node-dist security fast path: index.json `security: true` + blog announcement CVEs + OSV record on nodejs/node.
    {
      handler = url => {
        if (url.pathname === '/dist/index.json') return [200, [
          { version: 'v22.31.0', date: daysAgo(1), security: true }, { version: 'v22.30.0', date: old30 },
          { version: 'v20.9.0', date: daysAgo(1), security: true },
          { version: 'v18.9.0', date: daysAgo(3), security: true },
          { version: 'v16.9.0', date: daysAgo(1), security: false },
          // Upstream fields that look like a computed verdict must never lift the gate.
          { version: 'v14.9.0', date: daysAgo(1), security: false, advisory: { cves: [], sources: ['osv:x'], tier: 'B' } },
          { version: 'v12.9.0', date: daysAgo(3), security: true },
          { version: 'v24.2.0', date: daysAgo(1), security: true },
        ]];
        const blog = { '/blog/v22.31.0': 'Fixes CVE-2026-9001 (high).', '/blog/v20.9.0': 'Fixes cve-2026-9002.', '/blog/v16.9.0': 'Fixes CVE-2026-9001.', '/blog/v24.2.0': 'Fixes CVE-2026-9004.' };
        if (blog[url.pathname]) return [200, blog[url.pathname]];
        const nodeRec = (id, fixed) => [200, { id, references: [{ url: 'https://github.com/nodejs/node/commit/abc' }], affected: [{ ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed }] }] }] }];
        if (url.pathname === '/osv/vulns/CVE-2026-9001') return nodeRec('CVE-2026-9001', '22.31.0');
        // The fix lands after the candidate: the candidate is still affected.
        if (url.pathname === '/osv/vulns/CVE-2026-9004') return nodeRec('CVE-2026-9004', '24.3.0');
        if (url.pathname === '/blog/v18.9.0') return [404, 'Not found. See CVE-2026-9003.']; // an error page never counts
        if (url.pathname === '/blog/v12.9.0') return [200, 'Fixes CVE-2026-9001', 'abort']; // body read fails after HTTP 200
        return null;
      };
      const files = UP([
        item('ns1', { version: '22.30.0', check: { type: 'node-dist', major: 22 } }),
        item('ns2', { version: '20.8.0', check: { type: 'node-dist', major: 20 } }),
        item('ns3', { version: '18.8.0', check: { type: 'node-dist', major: 18 } }),
        item('ns4', { version: '16.8.0', check: { type: 'node-dist', major: 16 } }),
        item('ns5', { version: '14.8.0', check: { type: 'node-dist', major: 14 } }),
        item('ns6', { version: '12.8.0', check: { type: 'node-dist', major: 12 } }),
        item('ns7', { version: '24.1.0', check: { type: 'node-dist', major: 24 } }),
      ]);
      hits.length = 0;
      const r = rows(await run({ 'upstreams.json': files }));
      assert.deepEqual([r.ns1.target, r.ns1.security, r.ns1.qualifiesAt, r.ns1.notesUrl],
        ['22.31.0', { cves: ['CVE-2026-9001'], ghsas: [], sources: ['osv:CVE-2026-9001'], tier: 'B' }, r.ns1.publishedAt, `${upBase}/blog/v22.31.0`], 'an OSV-corroborated node security release is a target at once');
      assert.deepEqual([r.ns2.target, r.ns2.latest, r.ns2.security, r.ns2.notesUrl],
        [null, '20.9.0', { cves: ['CVE-2026-9002'], ghsas: [], sources: [], tier: 'A' }, `${upBase}/blog/v20.9.0`], 'no OSV record: tier A, a 1-day-old release waits');
      assert.deepEqual([r.ns3.target, r.ns3.security, r.ns3.qualifiesAt], ['18.9.0', { cves: [], ghsas: [], sources: [], tier: 'A' }, plusDays(r.ns3.publishedAt, 2)], 'the flag without an announcement is tier A: 3 days old passes');
      assert.deepEqual([r.ns4.target, 'security' in r.ns4, r.ns4.notesUrl], [null, false, `${upBase}/dist/`], 'no security flag: plain 7-day gate');
      assert.ok(!hits.some(h => h.p === '/blog/v16.9.0'), 'no announcement fetch without the flag');
      assert.deepEqual([r.ns5.target, 'security' in r.ns5, r.ns5.notesUrl], [null, false, `${upBase}/dist/`], 'an upstream advisory field is ignored');
      assert.deepEqual([r.ns6.target, r.ns6.security, r.ns6.error ?? null], ['12.9.0', { cves: [], ghsas: [], sources: [], tier: 'A' }, null], 'a failed body read still gives tier A');
      assert.deepEqual([r.ns7.target, r.ns7.latest, r.ns7.security], [null, '24.2.0', { cves: ['CVE-2026-9004'], ghsas: [], sources: [], tier: 'A' }], 'an OSV fix after the candidate does not lift the gate');
      hits.length = 0;
      const off = rows(await run({ 'upstreams.json': files }, { securityFastPath: false }));
      assert.deepEqual([off.ns1.target, 'security' in off.ns1, off.ns1.qualifiesAt, off.ns1.notesUrl], [null, false, plusDays(off.ns1.publishedAt, 7), `${upBase}/dist/`], 'securityFastPath: false keeps the 7-day gate');
      assert.ok(!hits.some(h => h.p.startsWith('/blog/') || h.p.startsWith('/osv/')), 'switch off: no announcement or OSV request');
      assert.deepEqual([off.ns5.target, 'security' in off.ns5], [null, false], 'switch off: an upstream advisory field is still ignored');
    }

    // chrome-for-testing: first-seen gate, backdated seen rows, same/older current, missing channel/doc.
    {
      handler = url => url.pathname === '/cft/last-known-good-versions.json' ? [200, { channels: { Stable: { version: '155.0.0.1' } } }] : null;
      const db = await run({ 'upstreams.json': UP([
        item('c1', { version: '150.0.0.0', check: { type: 'chrome-for-testing', channel: 'Stable' } }),
        item('c2', { version: '155.0.0.1', check: { type: 'chrome-for-testing', channel: 'Stable' } }),
        item('c3', { version: '156.0', check: { type: 'chrome-for-testing', channel: 'Stable' } }),
        item('c4', { check: { type: 'chrome-for-testing', channel: 'Nightly' } }),
      ]) });
      const first = rows(db);
      assert.deepEqual([first.c1.latest, first.c1.target], ['155.0.0.1', null], 'first seen is never qualified');
      assert.ok(Math.abs(Date.parse(first.c1.publishedAt) - Date.now()) < 60_000);
      assert.equal(first.c1.qualifiesAt, plusDays(first.c1.publishedAt, 7));
      assert.equal(first.c1.notesUrl, `${upBase}/cft/last-known-good-versions.json`);
      assert.deepEqual([first.c2.target, first.c3.target], [null, null]);
      assert.equal(first.c4.error, 'channel Nightly not found');
      const back = daysAgo(9);
      db.prepare("UPDATE update_seen SET seenAt = ? WHERE key IN ('item:c1|155.0.0.1', 'item:c2|155.0.0.1', 'item:c3|155.0.0.1')").run(back);
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const second = rows(db);
      assert.deepEqual([second.c1.target, second.c1.publishedAt], ['155.0.0.1', back], 'an old first-seen row qualifies; INSERT OR IGNORE keeps it');
      assert.equal(second.c2.target, null, 'an equal version never targets, even when old');
      assert.equal(second.c3.target, null, 'an older upstream never targets');
      assert.ok(hits.filter(h => h.p.startsWith('/cft/')).every(h => h.auth === null));
      // A doc without channels reports the pinned error, never a crash.
      handler = () => [200, {}];
      const r5 = rows(await run({ 'upstreams.json': UP([item('c5', { check: { type: 'chrome-for-testing', channel: 'Stable' } })]) }));
      assert.equal(r5.c5.error, 'channel Stable not found');
    }

    // runCheck dispatch: unknown types, static rows without a check.
    {
      handler = () => null;
      const r = rows(await run({ 'upstreams.json': UP([
        item('x1', { check: { type: 'wat' } }),
        item('x2', { check: {} }),
        item('x3', { version: '1.0.0' }),
      ]) }));
      assert.equal(r.x1.error, 'unknown check type wat');
      assert.equal(r.x2.error, 'unknown check type undefined');
      assert.deepEqual([r.x3.current, r.x3.latest, r.x3.target, r.x3.publishedAt, r.x3.notesUrl, r.x3.error ?? null], ['1.0.0', null, null, null, null, null]);
    }

    // pinCurrent: ARG (spaces/tab), FROM with flags and second line, @-keys, mid-string v, remote pins.
    {
      handler = url => {
        if (url.pathname === '/gh/repos/remote/o/contents/pin.txt') return [200, { content: b64('ARG PK=v3.0.0\n'), encoding: 'base64' }];
        if (url.pathname === '/gh/repos/remote/o/contents/null.txt') return [200, { content: null, encoding: 'base64' }];
        return null;
      };
      hits.length = 0;
      const dockerfile = 'ARG OTHER=1\n  ARG\tIMG=ghcr.io/i/a:v1.2.2-debian\nARG V2=av1.0-x\nFROM --platform=linux/amd64 fake/base:1.0.0 AS build\nFROM c.io/d:4.5.6\n';
      const r = rows(await run({
        'upstreams.json': UP([
          item('pA', { pin: { file: 'Dockerfile', key: 'IMG' } }),
          item('pB', { pin: { file: 'Dockerfile', key: 'c.io/d' } }),
          item('pC', { pin: { file: 'Dockerfile', key: 'fake/base' } }),
          item('pK', { pin: { file: 'Dockerfile', key: 'V2' } }),
          item('pD', { pin: { file: 'mcp.json', key: 'k@' } }),
          item('pE', { pin: { file: 'mcp.json', key: 'q@' } }),
          item('pF', { pin: { file: 'mcp.json', key: 'zz@' } }),
          item('pG', { pin: { repo: 'remote/o', file: 'pin.txt', key: 'PK' } }),
          item('pH', { pin: { repo: 'demo/data', file: 'Dockerfile', key: 'IMG' } }),
          item('pI', { version: '9.9', pin: { file: 'absent.bin', key: 'k' } }),
          item('pJ', { pin: { repo: 'remote/o', file: 'null.txt', key: 'PK' } }),
          item('pL', { pin: { file: 'Dockerfile', key: 'IMG' } }),
        ]),
        Dockerfile: dockerfile,
        'mcp.json': '{"args":["k@1.2.3","q@2.0.0"]}',
      }));
      assert.deepEqual([r.pA.current, r.pB.current, r.pC.current, r.pK.current], ['1.2.2', '4.5.6', '1.0.0', 'av1.0'], JSON.stringify([r.pA.current, r.pB.current, r.pC.current, r.pK.current]));
      assert.deepEqual([r.pD.current, r.pE.current], ['1.2.3', '2.0.0']);
      assert.equal(r.pF.error, 'pin zz@ not found in mcp.json');
      assert.deepEqual([r.pG.current, r.pG.repo], ['3.0.0', 'remote/o']);
      assert.deepEqual([r.pH.current, r.pH.repo], ['1.2.2', 'demo/data'], 'a data-repo pin reads the snapshot, not HTTP');
      assert.equal(r.pI.current, '9.9', 'a version wins over the pin file');
      assert.equal(r.pJ.error, 'pin PK not found in null.txt');
      assert.deepEqual([r.pL.current, r.pL.repo], ['1.2.2', 'demo/data'], 'a repo-less pin defaults to the data repo');
      const contentHits = hits.filter(h => h.p.includes('/contents/'));
      assert.equal(contentHits.length, 2);
      assert.ok(contentHits.every(h => h.auth === 'Bearer tok-xyz'));
    }

    // parseJsonc: comments, escapes, trailing commas, malformed and unclosed inputs.
    {
      handler = url => {
        if (url.pathname === '/npm/pkga') return [200, { time: { '1.2.3': old30 } }];
        if (url.pathname === '/npm/pkgb') return [200, { time: { '2.5.0': old30 } }];
        if (url.pathname === '/npm/@s/p') return [200, { time: { '2.5.0': old30 } }];
        if (url.pathname === '/npm/pkgc') return [200, { time: { '5.0.0': old30 } }];
        return null;
      };
      const lock1 = `{
  /* b0 / b0 *//* bb */ "workspaces": { "": { "dependencies": {
  // pure line comment one
  // pure line comment two
    "pkga": "^1.0.0",
    "pkgb": "npm:@s/p@^2",
  } } },
  "packages": {
    "pkga": ["pkga@1.2.3", "", {},],
    "pkgb": ["pkgb@2.5.0\\"", "", {}],
  },
}
`;
      const r = rows(await run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': lock1 }));
      assert.deepEqual([r.pkga.current, r.pkga.latest, r.pkga.target], ['1.2.3', '1.2.3', null]);
      assert.deepEqual([r.pkgb.current, r.pkgb.latest], ['2.5.0"', '2.5.0'], 'the escaped quote survives the stripper');
      // A whitespace-only lock means no entries; malformed and unclosed shapes throw or stay clean.
      assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': ' \n\t ' }))).length, 0);
      assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': '{"workspaces": {}, "packages": {"z": ["z@1.0"]}}' }))).length, 0, 'a workspace-less lock has no plugin rows');
      await assert.rejects(run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': '{oops' }));
      await assert.rejects(run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': '1 / junk' }), undefined, 'a bare slash outside a comment never parses');
      await assert.rejects(run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': '{"workspaces": { "": { "dependencies": { "pkgc": "^5.0.0" } } }, "packages": { "pkgc": ["pkgc@5.0.0", "", {}] } } **' }), undefined, 'a bare star pair outside a comment is fatal');
      await assert.rejects(run({ 'upstreams.json': '{' }));
      await assert.rejects(run({ 'user/agents/.skill-lock.json': '{' }));
      assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': '{"workspaces": { "": { "dependencies": { "pkgc": "^5.0.0" } } }, "packages": { "pkgc": ["pkgc@5.0.0", "", {}] } }\n/* unclosed to EOF' }))).length, 1, 'a comment unclosed at EOF still parses');
      assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': '{"workspaces": { "": { "dependencies": { "pkgc": "^5.0.0" } } }, "packages": { "pkgc": ["pkgc@5.0.0", "", {}] } }\n// final comment no newline' }))).length, 1, 'a line comment to EOF still parses');
      assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': '{"packages": { "z": ["z@1.0"] } }' }))).length, 0, 'a lock without workspaces has no plugin rows');
      const lockEsc = `{
  "note": "x\\"",
  // comment between the escape and the deps
  "workspaces": { "": { "dependencies": { "pkgd": "^7.0.0" } } },
  "packages": { "pkgd": ["pkgd@7.0.0", "", {}] }
}`;
      assert.equal(Object.keys(rowsEx(await run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': lockEsc }))).length, 1, 'an escaped quote keeps the stripper in sync');
    }

    // Skill source URL rejects precede every upstream request, including URL normalization.
    {
      const commit = 'a'.repeat(40);
      const base = 'https://github.com/reject-owner/reject-repo';
      const invalid = [
        ['foreign host', 'https://example.invalid/reject-owner/reject-repo'],
        ['HTTP scheme', base.replace('https:', 'http:')],
        ['FTP scheme', base.replace('https:', 'ftp:')],
        ['SSH scheme', 'git@github.com:reject-owner/reject-repo.git'],
        ['host suffix', base.replace('github.com', 'github.com.example.invalid')],
        ['host prefix', base.replace('github.com', 'notgithub.com')],
        ['credentials', base.replace('github.com', 'user@github.com')],
        ['foreign credential host', base.replace('github.com', 'github.com@example.invalid')],
        ['default port', base.replace('github.com', 'github.com:443')],
        ['other port', base.replace('github.com', 'github.com:8443')],
        ['query', `${base}?ref=main`],
        ['empty query', `${base}?`],
        ['fragment', `${base}#readme`],
        ['empty fragment', `${base}#`],
        ['leading whitespace', ` ${base}`],
        ['trailing whitespace', `${base}\n`],
        ['embedded whitespace', base.replace('reject-owner', 'reject\t-owner')],
        ['literal backslash', `${base}/tree/${commit}/skills\\other`],
        ['encoded backslash', `${base}/tree/${commit}/skills%5cother`],
        ['encoded slash', `${base}/tree/${commit}/skills%2fother`],
        ['encoded owner separator', base.replace('reject-owner', 'reject%2Fowner')],
        ['encoded repo separator', base.replace('reject-repo', 'reject%5Crepo')],
        ['owner dot', 'https://github.com/./reject-repo'],
        ['owner traversal', 'https://github.com/../reject-repo'],
        ['encoded owner traversal', 'https://github.com/%2e%2e/reject-repo'],
        ['repo dot', 'https://github.com/reject-owner/.'],
        ['repo traversal', 'https://github.com/reject-owner/..'],
        ['encoded repo traversal', 'https://github.com/reject-owner/%2E%2e'],
        ['suffix dot', `${base}/tree/${commit}/skills/./other`],
        ['suffix traversal', `${base}/tree/${commit}/skills/../other`],
        ['encoded suffix traversal', `${base}/tree/${commit}/skills/%2e%2e/other`],
        ['mixed encoded traversal', `${base}/tree/${commit}/skills/.%2E/other`],
        ['invalid owner', 'https://github.com/reject!owner/reject-repo'],
        ['leading owner hyphen', 'https://github.com/-reject/reject-repo'],
        ['double-encoded owner traversal', 'https://github.com/%252e%252e/reject-repo'],
        ['double-encoded repo traversal', 'https://github.com/reject-owner/%252e%252e'],
        ['double-encoded suffix traversal', `${base}/tree/${commit}/skills/%252e%252e/other`],
        ['invalid repo', 'https://github.com/reject-owner/reject!repo'],
        ['empty owner', 'https://github.com//reject-repo'],
        ['empty repo', 'https://github.com/reject-owner/'],
        ['empty middle segment', `${base}//tree/${commit}/skills`],
        ['empty suffix segment', `${base}/tree/${commit}/skills//other`],
        ['extra trailing segment', `${base}//`],
        ['missing tree path', `${base}/tree/${commit}`],
        ['empty tree path', `${base}/tree/${commit}/`],
        ['missing commit', `${base}/tree//skills`],
        ['short commit', `${base}/tree/${commit.slice(1)}/skills`],
        ['long commit', `${base}/tree/${commit}a/skills`],
        ['nonhex commit', `${base}/tree/${'g'.repeat(40)}/skills`],
        ['branch reference', `${base}/tree/main/skills`],
        ['tag reference', `${base}/tree/v1.0.0/skills`],
        ['non-tree suffix', `${base}/blob/${commit}/SKILL.md`],
        ['malformed escape', `${base}/tree/${commit}/skills/%zz`],
        ['missing scheme', 'github.com/reject-owner/reject-repo'],
        ['literal control character', `${base}\u0000`],
        ['encoded control character', `${base}/tree/${commit}/skills/%00other`],
        ['encoded DEL character', `${base}/tree/${commit}/skills/%7fother`],
        ['null input', null],
        ['number input', 17],
        ['boolean input', true],
        ['object input', {}],
        ['array input', [base]],
        ['unstringifiable object input', { toString: null, valueOf: null }, true],
        ['prototype-named JSON input', JSON.parse('{"__proto__":{"repo":"reject-owner/reject-repo"}}')],
      ];
      const skills = Object.fromEntries(invalid.map(([label, sourceUrl], i) => [`reject-${i}`, {
        sourceUrl, skillPath: 'skills/locked/SKILL.md', skillFolderHash: 'installed',
      }]));
      const realFetch = globalThis.fetch;
      const requested = [];
      // Record every attempted URL without a real connection, even if host validation regresses.
      globalThis.fetch = async input => {
        requested.push(String(input));
        return new Response(JSON.stringify({ message: 'no fixture' }), { status: 404 });
      };
      let db;
      try {
        db = await run({ 'upstreams.json': UP([]), 'user/agents/.skill-lock.json': { skills } });
        const r = rows(db);
        const failures = invalid.flatMap(([label, sourceUrl, anyError], i) => {
          const error = r[`reject-${i}`]?.error;
          const rejected = anyError ? typeof error === 'string' && error.length > 0
            : error === `cannot parse repo from sourceUrl ${sourceUrl}`;
          return rejected ? [] : [label];
        });
        assert.deepEqual(failures, [], 'every invalid source produces an error row');
        assert.ok(requested.every(u => u.startsWith(`${upBase}/gh/repos/${SHIPPED_PIN.repo}/`)),
          `invalid sources make no requests: ${JSON.stringify(requested)}`);
      } finally {
        globalThis.fetch = realFetch;
        db?.close();
      }
    }

    // The published AGEN-102 lock keeps its origin; lock ref/path win in both check modes.
    {
      const locked = {
        source: 'GoogleChrome/modern-web-guidance',
        sourceType: 'github',
        sourceUrl: 'https://github.com/GoogleChrome/modern-web-guidance/tree/4dd968349e54ca45a05dd5c818fb035c9054b022/skills/modern-web-guidance',
        ref: 'v1.0.0',
        version: '1.0.0',
        skillPath: 'skills/modern-web-guidance/SKILL.md',
        skillFolderHash: '2bafd62db079eae1a4b6c34d0af4f9c3490266a2',
      };
      const repoBase = 'https://github.com/GoogleChrome/modern-web-guidance';
      const skills = Object.fromEntries([
        ['modern-web-guidance', locked.sourceUrl],
        ['different-url-pin', `${repoBase}/tree/${'a'.repeat(40)}/unrelated/url-folder`],
        ['encoded-url-path', `${repoBase}/tree/${'b'.repeat(40)}/%73kills/modern-web-guidance`],
        ['bare-source', repoBase],
        ['bare-slash-source', `${repoBase}/`],
        ['git-source', `${repoBase}.git`],
        ['git-slash-source', `${repoBase}.git/`],
      ].map(([name, sourceUrl]) => [name, { ...locked, sourceUrl }]));
      const prefix = '/gh/repos/GoogleChrome/modern-web-guidance';
      for (const releaseMode of [true, false]) {
        handler = url => {
          if (url.pathname === `${prefix}/releases`) return [200, releaseMode ? [
            { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'release-2' },
            { tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'release-1' },
          ] : []];
          if (url.pathname === `${prefix}/git/trees/v1.0.0` || url.pathname === `${prefix}/git/trees/v2.0.0`)
            return [200, { tree: [{ path: 'skills/modern-web-guidance', type: 'tree', sha: 'upstream-folder' }] }];
          if (url.pathname === `${prefix}/commits`)
            return [200, [{ sha: 'upstream-head', commit: { committer: { date: old30 } }, html_url: 'head-url' }]];
          if (url.pathname === `${prefix}/compare/v1.0.0...v2.0.0`) return [200, { files: [] }];
          return null;
        };
        hits.length = 0;
        const db = await run({ 'upstreams.json': UP([]), 'user/agents/.skill-lock.json': { skills } });
        try {
          const r = rows(db);
          for (const [name, entry] of Object.entries(skills)) {
            assert.deepEqual([r[name].origin, r[name].kind, r[name].error ?? null, r[name].removed ?? false],
              [entry.sourceUrl, 'skill', null, false], `${name}, releaseMode=${releaseMode}`);
            assert.deepEqual([r[name].current, r[name].latest, r[name].target],
              releaseMode ? ['v1.0.0', 'v2.0.0', 'v2.0.0'] : [locked.skillFolderHash, 'upstream-head', null],
              `${name}: lock ref/path control the row`);
          }
          const ownHits = hits.filter(h => h.p.startsWith(`${prefix}/`));
          const expectedPaths = releaseMode
            ? [`${prefix}/releases`, `${prefix}/git/trees/v1.0.0`, `${prefix}/git/trees/v2.0.0`, `${prefix}/compare/v1.0.0...v2.0.0`]
            : [`${prefix}/releases`, `${prefix}/commits`, `${prefix}/git/trees/v1.0.0`];
          assert.deepEqual([...new Set(ownHits.map(h => h.p))].sort(), expectedPaths.sort(),
            'neither the URL commit nor the URL path controls upstream requests');
          if (!releaseMode) {
            const commitHits = ownHits.filter(h => h.p === `${prefix}/commits`);
            assert.equal(commitHits.length, Object.keys(skills).length);
            for (const h of commitHits)
              assert.deepEqual(h.q, { per_page: '1', path: 'skills/modern-web-guidance', sha: locked.ref });
          }
        } finally { db.close(); }
      }
    }

    // Seeded boundary properties use one snapshot batch, not one update run per sample.
    {
      const samples = [];
      forAll(rand => {
        const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
        const word = () => Array.from({ length: 8 }, () => chars[Math.floor(rand() * chars.length)]).join('');
        const owner = `Owner-${word()}`, repo = `repo_${word()}`;
        const commit = Array.from({ length: 40 }, () => '0123456789abcdef'[Math.floor(rand() * 16)]).join('');
        const base = `https://github.com/${owner}/${repo}`;
        const formats = [base, `${base}/`, `${base}.git`, `${base}.git/`, `${base}/tree/${commit}/url/${word()}`];
        const badBase = `https://github.com/invalid-${owner}/${repo}`;
        const mutations = [
          `${badBase}?ref=${word()}`,
          `${badBase}#${word()}`,
          `${badBase}/tree/${commit}/url/../${word()}`,
          `${badBase}/tree/${commit}/url/%2e%2E/${word()}`,
          `${badBase}/tree/${commit}/url%2F${word()}`,
          `${badBase}/tree/${commit}/url%5c${word()}`,
          `${badBase}/tree/${commit.slice(1)}/url`,
          `${badBase}/tree/${commit}/`,
          `${badBase}/tree/${commit}/url//${word()}`,
          badBase.replace('github.com', 'github.com.example.invalid'),
          badBase.replace('github.com', 'user@github.com'),
          `${badBase} `,
        ];
        return { owner, repo, sourceUrl: formats[Math.floor(rand() * formats.length)], invalid: mutations[Math.floor(rand() * mutations.length)] };
      }, sample => { samples.push(sample); });
      const skills = Object.fromEntries(samples.flatMap((s, i) => [
        [`property-valid-${i}`, { sourceUrl: s.sourceUrl, ref: 'v1.0.0', skillPath: 'skills/locked/SKILL.md', skillFolderHash: 'installed' }],
        [`property-invalid-${i}`, { sourceUrl: s.invalid, ref: 'v1.0.0', skillPath: 'skills/locked/SKILL.md', skillFolderHash: 'installed' }],
      ]));
      const allowedPaths = new Set(samples.flatMap(s => [
        `/gh/repos/${s.owner}/${s.repo}/releases`,
        `/gh/repos/${s.owner}/${s.repo}/git/trees/v1.0.0`,
      ]));
      handler = url => {
        if (!allowedPaths.has(url.pathname)) return null;
        if (url.pathname.endsWith('/releases'))
          return [200, [{ tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'property-release' }]];
        return [200, { tree: [{ path: 'skills/locked', type: 'tree', sha: 'installed' }] }];
      };
      const realFetch = globalThis.fetch;
      const requested = [];
      globalThis.fetch = (input, init) => {
        const url = String(input);
        requested.push(url);
        return url.startsWith(`${upBase}/`)
          ? realFetch(input, init)
          : Promise.reject(new Error('unexpected external request'));
      };
      hits.length = 0;
      let db;
      try {
        db = await run({ 'upstreams.json': UP([]), 'user/agents/.skill-lock.json': { skills } });
        const r = rows(db);
        for (const [i, s] of samples.entries()) {
          assert.deepEqual([r[`property-valid-${i}`].origin, r[`property-valid-${i}`].current,
            r[`property-valid-${i}`].latest, r[`property-valid-${i}`].error ?? null],
          [s.sourceUrl, 'v1.0.0', 'v1.0.0', null], JSON.stringify(s));
          assert.equal(r[`property-invalid-${i}`].error, `cannot parse repo from sourceUrl ${s.invalid}`, JSON.stringify(s));
        }
        const ownPaths = requested.filter(u => !u.startsWith(`${upBase}/gh/repos/${SHIPPED_PIN.repo}/`));
        assert.ok(ownPaths.every(u => u.startsWith(`${upBase}/`) && allowedPaths.has(new URL(u).pathname)),
          'only generated valid repositories receive requests');
        assert.deepEqual(new Set(ownPaths.map(u => new URL(u).pathname)), allowedPaths,
          'every valid format extracts the exact owner and repository');
      } finally {
        globalThis.fetch = realFetch;
        db?.close();
      }
    }

    // Skills: tree-hash compare, branch plumbing, gone folders, origin from sourceUrl, taken set.
    {
      handler = url => {
        if (url.pathname === '/gh/repos/o/s/commits') {
          const p = url.searchParams.get('path');
          return [200, [{ sha: p === 'skills/s1' ? 'H1' : 'H2', commit: { committer: { date: old30 } }, html_url: 'su' }]];
        }
        if (url.pathname === '/gh/repos/o/s/git/trees/HEAD') return [200, { tree: [{ path: 'skills/s1', type: 'tree', sha: 't1' }, { path: 'skills/s2', type: 'blob', sha: 'BLOB' }, { path: 'skills/s2', type: 'tree', sha: 't2' }] }];
        if (url.pathname === '/gh/repos/o/s3/commits') return [200, [{ sha: 'H3', commit: { committer: { date: old30 } }, html_url: 's3u' }]];
        if (url.pathname === '/gh/repos/o/s3/git/trees/HEAD') return [200, { tree: [{ path: 'other/x', type: 'tree', sha: 'q' }] }];
        if (url.pathname === '/gh/repos/o/s5/commits') return [200, [{ sha: 'H5', commit: { committer: { date: old30 } }, html_url: 's5u' }]];
        if (url.pathname === '/gh/repos/o/s5/git/trees/dev') return [200, { tree: [{ path: 'skills/s5', type: 'tree', sha: 't5' }] }];
        if (url.pathname === '/gh/repos/o/s5/git/trees/r6') return [200, { tree: [{ path: 'skills/s6', type: 'tree', sha: 't6' }] }];
        // No stable releases anywhere here: every row below keeps the SHA behavior.
        if (url.pathname === '/gh/repos/o/s/releases' || url.pathname === '/gh/repos/o/s3/releases' || url.pathname === '/gh/repos/o/s5/releases') return [200, []];
        return null;
      };
      hits.length = 0;
      const db = await run({
        'upstreams.json': UP([item('s2')]),
        'user/agents/.skill-lock.json': JSON.stringify({ skills: {
          s1: { sourceUrl: 'https://github.com/o/s.git', skillPath: 'skills/s1/SKILL.md', skillFolderHash: 'h1' },
          s2: { sourceUrl: 'https://github.com/o/s.git', skillPath: 'skills/s2/SKILL.md', skillFolderHash: 't2' },
          s3: { sourceUrl: 'https://github.com/o/s3', skillPath: 'skills/s3/SKILL.md', skillFolderHash: 'h3' },
          s4: { sourceUrl: 'https://x/y', skillPath: 'skills/s4/SKILL.md', skillFolderHash: 'h4' },
          s5: { sourceUrl: 'https://github.com/o/s5', skillPath: 'skills/s5/SKILL.md', skillFolderHash: 'h5', branch: 'dev' },
          s6: { sourceUrl: 'https://github.com/o/s5', skillPath: 'skills/s6/SKILL.md', skillFolderHash: 'h6', ref: 'r6' },
        } }),
      });
      const r = rows(db);
      assert.deepEqual([r.s1.latest, r.s1.target, r.s1.current, r.s1.origin, r.s1.repo, r.s1.kind, r.s1.pin],
        ['H1', null, 'h1', 'https://github.com/o/s.git', 'demo/data', 'skill', { file: 'user/agents/.skill-lock.json', key: 's1' }], 'first sight never targets, whatever the commit date claims');
      assert.deepEqual([r.s2.target, r.s2.current], [null, 'H2'], 'an installed tree equal to head reads as current; blobs never match');
      assert.deepEqual([r.s3.latest, r.s3.target, r.s3.current, r.s3.removed, r.s3.error ?? null], ['H3', null, 'h3', true, null]);
      assert.equal(r.s4.error, 'cannot parse repo from sourceUrl https://x/y');
      assert.deepEqual([r.s5.latest, r.s5.target], ['H5', null], 'the branch head gates on first-seen too');
      assert.deepEqual(hits.find(h => h.p === '/gh/repos/o/s5/commits').q, { per_page: '1', path: 'skills/s5', sha: 'dev' });
      assert.ok(hits.some(h => h.p === '/gh/repos/o/s5/git/trees/dev'));
      // A lock `ref` rides the commit and tree queries of the no-release path like `branch` does.
      assert.deepEqual([r.s6.latest, r.s6.target, r.s6.current, r.s6.error ?? null], ['H5', null, 'h6', null], JSON.stringify(r.s6));
      assert.deepEqual(hits.find(h => h.p === '/gh/repos/o/s5/commits' && h.q.sha === 'r6').q.path, 'skills/s6');
      assert.ok(hits.some(h => h.p === '/gh/repos/o/s5/git/trees/r6'));
      // The releases probe is memoized per repo: s1/s2 and s5/s6 fetch it once each.
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/s/releases').length, 1);
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/s5/releases').length, 1);
      assert.equal(rawRows(db).find(v => v.name === 's1')._row, 'skill:s1');
      assert.equal(rawRows(db).filter(v => v._row === 'item:s2').length, 0, 'a lock row takes the name from the items loop');
    }

    // Skills in release mode: rows report release tags, not SHAs; the installed folder is
    // matched to a tag by tree hash; the age gate applies to published_at.
    {
      const tree = sha => [200, { tree: [{ path: 'skills/k', type: 'tree', sha }] }];
      handler = url => {
        if (url.pathname === '/gh/repos/o/rel/releases') return [200, [
          { tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'u100' },
          { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'u200' },
          { tag_name: 'v3.0.0', draft: false, prerelease: false, published_at: fresh2, html_url: 'u300' },
        ]];
        if (url.pathname === '/gh/repos/o/rel/git/trees/v1.0.0') return tree('T1');
        if (url.pathname === '/gh/repos/o/rel/git/trees/v2.0.0') return tree('T2');
        if (url.pathname === '/gh/repos/o/rel/git/trees/v3.0.0') return tree('T3');
        if (url.pathname === '/gh/repos/o/dr/releases') return [200, [
          { tag_name: 'v9.0.0', draft: true, prerelease: false, published_at: old30, html_url: 'u9' },
          { tag_name: 'v8.0.0', draft: false, prerelease: true, published_at: old30, html_url: 'u8' },
          { tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'u1' },
        ]];
        if (url.pathname === '/gh/repos/o/dr/git/trees/v1.0.0') return tree('TD');
        if (url.pathname === '/gh/repos/o/gone/releases') return [200, [
          { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'g2' },
          { tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'g1' },
        ]];
        if (url.pathname === '/gh/repos/o/gone/git/trees/v2.0.0') return [200, { tree: [{ path: 'elsewhere', type: 'tree', sha: 'X' }] }];
        if (url.pathname === '/gh/repos/o/gone/git/trees/v1.0.0') return tree('TG');
        // File diffs between tags: files inside and outside the skill folder.
        const cmp = files => [200, { files }];
        if (url.pathname === '/gh/repos/o/rel/compare/v1.0.0...v2.0.0') return cmp([
          { filename: 'skills/k/CHANGED.md' },
          { filename: 'skills/k/sub/new.md' },
          { filename: 'elsewhere/other.md' },
        ]);
        if (url.pathname === '/gh/repos/o/rel/compare/v2.0.0...v3.0.0') return cmp([{ filename: 'skills/k/NEW.md' }]);
        return null;
      };
      hits.length = 0;
      const at = (repo, hash, extra = {}) =>
        ({ sourceUrl: `https://github.com/o/${repo}`, skillPath: 'skills/k/SKILL.md', skillFolderHash: hash, ...extra });
      const db = await run({
        'upstreams.json': UP([]),
        'user/agents/.skill-lock.json': JSON.stringify({ skills: {
          a: at('rel', 'T1'), // installed folder = older week-old tag
          b: at('rel', 'T3'), // installed folder = newest tag
          c: at('rel', 'T2'), // installed folder = newest week-old tag
          d: at('dr', 'TD'), // only one stable release; drafts and prereleases never count
          e: at('gone', 'TG'), // folder missing at the newest release
          f: at('rel', 'nope', { ref: 'v1.0.0' }), // no tag matches the folder; the ref pins
        } }),
      });
      const r = rows(db);
      // Older week-old tag matches the install: current is that tag, the newer week-old tag targets.
      assert.deepEqual([r.a.current, r.a.latest, r.a.target, r.a.publishedAt, r.a.notesUrl, r.a.error ?? null],
        ['v1.0.0', 'v3.0.0', 'v2.0.0', old30, 'u200', null], JSON.stringify(r.a));
      // The folder at the newest tag is installed: current === latest (Ottr drops the row), no target.
      assert.deepEqual([r.b.current, r.b.latest, r.b.target, r.b.publishedAt, r.b.notesUrl],
        ['v3.0.0', 'v3.0.0', null, fresh2, 'u300'], JSON.stringify(r.b));
      // The young newest release never targets; the newest week-old tag reads as current.
      assert.deepEqual([r.c.current, r.c.latest, r.c.target, r.c.publishedAt],
        ['v2.0.0', 'v3.0.0', null, fresh2], JSON.stringify(r.c));
      // Drafts and prereleases are invisible: the single stable release is latest and current.
      assert.deepEqual([r.d.current, r.d.latest, r.d.target, r.d.removed ?? null], ['v1.0.0', 'v1.0.0', null, null]);
      // Folder gone at the newest release: notification row with the latest release's metadata.
      assert.deepEqual([r.e.current, r.e.latest, r.e.target, r.e.removed, r.e.publishedAt, r.e.notesUrl, r.e.error ?? null],
        ['TG', 'v2.0.0', null, true, old30, 'g2', null], JSON.stringify(r.e));
      // The removed row stops at the newest release: the older tag's tree is never fetched.
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/gone/git/trees/v1.0.0').length, 0);
      // No tag matches the installed folder: a lock ref equal to a release tag pins current.
      assert.deepEqual([r.f.current, r.f.latest, r.f.target], ['v1.0.0', 'v3.0.0', 'v2.0.0'], JSON.stringify(r.f));
      // One releases fetch per repo and one tree fetch per (repo, tag) across all six rows.
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/rel/releases').length, 1);
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/rel/git/trees/v2.0.0').length, 1);
      // Diffs: only files inside the skill dir, each with the per-file sha256 GitHub anchor.
      const anchor = (b, h, f) =>
        `https://github.com/o/rel/compare/${b}...${h}#diff-${createHash('sha256').update(f).digest('hex')}`;
      assert.deepEqual(r.a.diffs, [
        { file: 'skills/k/CHANGED.md', url: anchor('v1.0.0', 'v2.0.0', 'skills/k/CHANGED.md') },
        { file: 'skills/k/sub/new.md', url: anchor('v1.0.0', 'v2.0.0', 'skills/k/sub/new.md') },
      ], JSON.stringify(r.a.diffs));
      // current === latest serves no diffs.
      assert.ok(!('diffs' in r.b));
      // A young latest with an older current still diffs current against the picked latest tag.
      assert.deepEqual(r.c.diffs,
        [{ file: 'skills/k/NEW.md', url: anchor('v2.0.0', 'v3.0.0', 'skills/k/NEW.md') }], JSON.stringify(r.c.diffs));
      // current === latest on the single-stable-release row: no diffs.
      assert.ok(!('diffs' in r.d));
      // The served record (the stored updates row) carries the same diffs list.
      assert.deepEqual(rawRows(db).find(v => v.name === 'a').diffs, r.a.diffs);
      // The compare fetch is memoized per (repo, base, head): rows a and f share one fetch.
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/rel/compare/v1.0.0...v2.0.0').length, 1);
    }

    // Root skills (skillPath `SKILL.md`): the lock holds the blob SHA of the root SKILL.md, so
    // that blob stands in for the folder at each tag and at HEAD.
    {
      const blob = sha => [200, { tree: [
        { path: 'SKILL.md', type: 'blob', mode: '100644', sha },
        { path: 'docs', type: 'tree', sha: `tree-${sha}` },
      ] }];
      const noSkill = [200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'R0' }] }];
      handler = url => {
        if (url.pathname === '/gh/repos/o/root/releases') return [200, [
          { tag_name: 'v3.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'r3' },
          { tag_name: 'v4.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'r4' },
        ]];
        if (url.pathname === '/gh/repos/o/root/git/trees/v3.0.0') return blob('B3');
        if (url.pathname === '/gh/repos/o/root/git/trees/v4.0.0') return blob('B4');
        if (url.pathname === '/gh/repos/o/root/compare/v3.0.0...v4.0.0') return [200, { files: [{ filename: 'SKILL.md' }] }];
        if (url.pathname === '/gh/repos/o/rootgone/releases') return [200, [
          { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'rg2' },
          { tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'rg1' },
        ]];
        if (url.pathname === '/gh/repos/o/rootgone/git/trees/v2.0.0') return noSkill;
        if (url.pathname === '/gh/repos/o/rootgone/git/trees/v1.0.0') return blob('BG');
        if (url.pathname === '/gh/repos/o/roothead/releases') return [200, []];
        if (url.pathname === '/gh/repos/o/roothead/commits')
          return [200, [{ sha: 'H1', commit: { committer: { date: old30 } }, html_url: 'rh' }]];
        if (url.pathname === '/gh/repos/o/roothead/git/trees/HEAD') return blob('BH');
        if (url.pathname === '/gh/repos/o/rootheadgone/releases') return [200, []];
        if (url.pathname === '/gh/repos/o/rootheadgone/commits')
          return [200, [{ sha: 'H2', commit: { committer: { date: old30 } }, html_url: 'rhg' }]];
        if (url.pathname === '/gh/repos/o/rootheadgone/git/trees/HEAD') return noSkill;
        return null;
      };
      hits.length = 0;
      const at = (repo, hash) => ({ sourceUrl: `https://github.com/o/${repo}`, skillPath: 'SKILL.md', skillFolderHash: hash });
      const db = await run({
        'upstreams.json': UP([]),
        'user/agents/.skill-lock.json': JSON.stringify({ skills: {
          ra: at('root', 'B3'), // installed SKILL.md = older tag; the newer week-old tag targets
          rb: at('root', 'B4'), // installed SKILL.md = newest tag
          rc: at('rootgone', 'BG'), // no SKILL.md at the newest release
          rd: at('roothead', 'BH'), // no releases: HEAD SKILL.md equals the install
          re: at('roothead', 'OLD'), // no releases: HEAD SKILL.md differs
          rf: at('rootheadgone', 'BG'), // no releases: no SKILL.md at HEAD
          rg: at('rootgone', 'a'.repeat(64)), // digest lock: no SKILL.md at the newest release
        } }),
      });
      const r = rows(db);
      assert.deepEqual([r.ra.current, r.ra.latest, r.ra.target, r.ra.removed ?? null, r.ra.notesUrl, r.ra.error ?? null],
        ['v3.0.0', 'v4.0.0', 'v4.0.0', null, 'r4', null], JSON.stringify(r.ra));
      assert.deepEqual(r.ra.diffs, [{ file: 'SKILL.md',
        url: `https://github.com/o/root/compare/v3.0.0...v4.0.0#diff-${createHash('sha256').update('SKILL.md').digest('hex')}` }]);
      assert.deepEqual([r.rb.current, r.rb.latest, r.rb.target, r.rb.removed ?? null], ['v4.0.0', 'v4.0.0', null, null], JSON.stringify(r.rb));
      assert.deepEqual([r.rc.current, r.rc.latest, r.rc.target, r.rc.removed, r.rc.error ?? null],
        ['BG', 'v2.0.0', null, true, null], JSON.stringify(r.rc));
      assert.deepEqual([r.rd.current, r.rd.target, r.rd.removed ?? null, r.rd.error ?? null], ['H1', null, null, null], JSON.stringify(r.rd));
      // Outdated (current stays the lock hash); the first-seen soak holds the target back.
      assert.deepEqual([r.re.current, r.re.target, r.re.removed ?? null], ['OLD', null, null], JSON.stringify(r.re));
      assert.deepEqual([r.rf.current, r.rf.target, r.rf.removed, r.rf.error ?? null], ['BG', null, true, null], JSON.stringify(r.rf));
      assert.deepEqual([r.rg.latest, r.rg.target, r.rg.removed, r.rg.error ?? null], ['v2.0.0', null, true, null], JSON.stringify(r.rg));
    }

    // Release streams: one repo publishes several release lines (`skill-v4.7.0`, `cli-v4.7.0`,
    // `engine-v0.1.16`). The row tracks one stream, picked by the upstreams tagPrefix, the lock
    // ref, the `skill` prefix, the empty prefix or the single stream; versions compare parsed,
    // row values keep the raw tag text.
    {
      const tree = sha => [200, { tree: [{ path: 'skills/k', type: 'tree', sha }] }];
      handler = url => {
        if (url.pathname === '/gh/repos/o/ms/releases') return [200, [
          { tag_name: 'skill-v4.7.0', draft: false, prerelease: false, published_at: old30, html_url: 'us47' },
          { tag_name: 'cli-v4.7.0', draft: false, prerelease: false, published_at: old30, html_url: 'uc47' },
          { tag_name: 'skill-v4.6.0', draft: false, prerelease: false, published_at: old30, html_url: 'us46' },
          { tag_name: 'cli-v4.6.0', draft: false, prerelease: false, published_at: old30, html_url: 'uc46' },
          { tag_name: 'skill-v3.9.1', draft: false, prerelease: false, published_at: old30, html_url: 'us39' },
          { tag_name: 'engine-v0.1.16', draft: false, prerelease: false, published_at: old30, html_url: 'ue0' },
        ]];
        for (const [tag, sha] of [['skill-v4.7.0', 'S47'], ['skill-v4.6.0', 'S46'], ['skill-v3.9.1', 'S39'], ['cli-v4.7.0', 'C47'], ['cli-v4.6.0', 'C46'], ['engine-v0.1.16', 'E0']])
          if (url.pathname === `/gh/repos/o/ms/git/trees/${tag}`) return tree(sha);
        for (const [b, h] of [['skill-v4.6.0', 'skill-v4.7.0'], ['cli-v4.6.0', 'cli-v4.7.0']])
          if (url.pathname === `/gh/repos/o/ms/compare/${b}...${h}`) return [200, { files: [{ filename: 'skills/k/F.md' }] }];
        // An unprefixed ref (`v1.0.0`) must keep the empty-prefix stream, even next to a skill- stream.
        if (url.pathname === '/gh/repos/o/unp/releases') return [200, [
          { tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'uv1' },
          { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'uv2' },
          { tag_name: 'skill-v9.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'us9' },
        ]];
        for (const [tag, sha] of [['v1.0.0', 'U1'], ['v2.0.0', 'U2'], ['skill-v9.0.0', 'U9']])
          if (url.pathname === `/gh/repos/o/unp/git/trees/${tag}`) return tree(sha);
        if (url.pathname === '/gh/repos/o/unp/compare/v1.0.0...v2.0.0') return [200, { files: [] }];
        // A HEAD install matching no tag: the young v2.0.0 has the folder, the week-old v1.0.0 lacks it.
        if (url.pathname === '/gh/repos/o/nof/releases') return [200, [
          { tag_name: 'v2.0.0', draft: false, prerelease: false, published_at: fresh2, html_url: 'un2' },
          { tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: old30, html_url: 'un1' },
        ]];
        if (url.pathname === '/gh/repos/o/nof/git/trees/v2.0.0') return tree('N2');
        if (url.pathname === '/gh/repos/o/nof/git/trees/v1.0.0') return [200, { tree: [{ path: 'other', type: 'tree', sha: 'X' }] }];
        if (url.pathname === '/gh/repos/o/ord/compare/skill-v4.9.0...skill-v4.10.0') return [200, { files: [{ filename: 'skills/k/F.md' }] }];
        // Ordering: 4.10.0 sorts above 4.9.0 only by parsed version.
        if (url.pathname === '/gh/repos/o/ord/releases') return [200, [
          { tag_name: 'skill-v4.9.0', draft: false, prerelease: false, published_at: old30, html_url: 'u49' },
          { tag_name: 'skill-v4.10.0', draft: false, prerelease: false, published_at: old30, html_url: 'u410' },
        ]];
        if (url.pathname === '/gh/repos/o/ord/git/trees/skill-v4.9.0') return tree('O49');
        if (url.pathname === '/gh/repos/o/ord/git/trees/skill-v4.10.0') return tree('O410');
        // Two unrelated streams: no skill prefix and no empty prefix, so the repo has no
        // usable stream and the rows fall back to the SHA behavior.
        if (url.pathname === '/gh/repos/o/fall/releases') return [200, [
          { tag_name: 'cli-v1', draft: false, prerelease: false, published_at: old30, html_url: 'uc1' },
          { tag_name: 'engine-v2', draft: false, prerelease: false, published_at: old30, html_url: 'ue2' },
        ]];
        if (url.pathname === '/gh/repos/o/fall/commits') return [200, [{ sha: 'HF', commit: { committer: { date: old30 } }, html_url: 'fu' }]];
        if (url.pathname === '/gh/repos/o/fall/git/trees/HEAD') return [200, { tree: [{ path: 'skills/k', type: 'tree', sha: 'TF' }] }];
        return null;
      };
      hits.length = 0;
      const at = (repo, hash, extra = {}) =>
        ({ sourceUrl: `https://github.com/o/${repo}`, skillPath: 'skills/k/SKILL.md', skillFolderHash: hash, ...extra });
      const db = await run({
        'upstreams.json': UP([item('msa', { kind: 'skill', check: { tagPrefix: 'engine-' } })]),
        'user/agents/.skill-lock.json': JSON.stringify({ skills: {
          ms: at('ms', 'S46'), // the skill- stream wins; the installed folder is the older week-old tag
          msb: at('ms', 'nope', { ref: 'cli-v4.6.0' }), // the ref names a stable tag: the cli- stream, ref pins current
          msa: at('ms', 'nope2'), // the upstreams tagPrefix knob pins the engine- stream
          ord: at('ord', 'O49'), // parsed-version ordering: 4.10.0 above 4.9.0
          fall: at('fall', 'hF'), // no usable stream: SHA head/path behavior
          unp: at('unp', 'nope3', { ref: 'v1.0.0' }), // unprefixed ref: the '' stream, not skill-
          nof: at('nof', 'headHash'), // HEAD install; the only week-old release lacks the folder
        } }),
      });
      const r = rows(db);
      // The skill- stream is picked from the multi-stream repo; cli-/engine- tags never surface.
      assert.deepEqual([r.ms.current, r.ms.latest, r.ms.target, r.ms.publishedAt, r.ms.notesUrl, r.ms.error ?? null],
        ['skill-v4.6.0', 'skill-v4.7.0', 'skill-v4.7.0', old30, 'us47', null], JSON.stringify(r.ms));
      // Rule b: the lock ref picks the cli- stream and pins current; the target needs the parsed
      // versions (the raw tag strings compare equal).
      assert.deepEqual([r.msb.current, r.msb.latest, r.msb.target],
        ['cli-v4.6.0', 'cli-v4.7.0', 'cli-v4.7.0'], JSON.stringify(r.msb));
      // Rule a: the upstreams tagPrefix knob overrides the skill guess.
      assert.deepEqual([r.msa.current, r.msa.latest, r.msa.target],
        ['nope2', 'engine-v0.1.16', 'engine-v0.1.16'], JSON.stringify(r.msa));
      // Parsed-version ordering: 4.10.0 sorts above 4.9.0.
      assert.deepEqual([r.ord.current, r.ord.latest, r.ord.target],
        ['skill-v4.9.0', 'skill-v4.10.0', 'skill-v4.10.0'], JSON.stringify(r.ord));
      // Rule f: no usable stream, the row keeps the SHA head/path behavior, gated on first-seen.
      assert.deepEqual([r.fall.current, r.fall.latest, r.fall.target, r.fall.error ?? null],
        ['hF', 'HF', null, null], JSON.stringify(r.fall));
      // The release list is still memoized per repo across the three ms rows.
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/ms/releases').length, 1);
      // Rule b with an unprefixed ref: the empty-prefix stream wins over the skill- stream.
      assert.deepEqual([r.unp.current, r.unp.latest, r.unp.target, r.unp.notesUrl],
        ['v1.0.0', 'v2.0.0', 'v2.0.0', 'uv2'], JSON.stringify(r.unp));
      // A release without the skill folder is never the target, even when it is the only week-old one.
      // The row picks the young release that has the folder: latest v2.0.0 with its notes and
      // publish time (target stays null until the 7-day rule passes; Ottr offers Propose now).
      assert.deepEqual(
        [r.nof.current, r.nof.latest, r.nof.target, r.nof.notesUrl, r.nof.publishedAt, r.nof.removed ?? null],
        ['headHash', 'v2.0.0', null, 'un2', fresh2, null], JSON.stringify(r.nof));
      // The compare fetch is memoized per (repo, base, head) across ms and msb.
      assert.equal(hits.filter(h => h.p === '/gh/repos/o/ms/compare/skill-v4.6.0...skill-v4.7.0').length, 1);
      // A current that is a folder hash (row msa, no tag matched) gets no diffs.
      assert.ok(!('diffs' in r.msa));
    }

    // Plugin rows: git specs, npm aliases, semver specs, skipped shapes, missing locks.
    {
      handler = url => {
        if (url.pathname === '/npm/@s/alias') return [200, { time: { '3.0.0': old30 } }];
        if (url.pathname === '/npm/@ab@/c') return [200, { time: {} }];
        if (url.pathname === '/npm/plug2') return [200, { time: { '4.0.0': old30 } }];
        if (url.pathname === '/npm/plain') return [200, { time: { '5.0.1': old30 } }];
        if (url.pathname === '/npm/a') return [200, { time: { '1.0.0': old30 } }];
        if (url.pathname === '/npm/@a@b/c') return [200, { time: {} }];
        if (url.pathname === '/gh/repos/JuliusB/plugx') return [200, { archived: false }];
        if (url.pathname === '/gh/repos/JuliusB/plugx/releases') return [200, []];
        if (url.pathname === '/gh/repos/JuliusB/plugx/commits') return [200, [{ sha: 'PX9', commit: { committer: { date: old30 } }, html_url: 'xu' }]];
        return null;
      };
      hits.length = 0;
      const bun = `{
  "workspaces": { "": { "dependencies": {
    "plug1": "github:JuliusB/plugx",
    "plug3": "github:JuliusB/plugx",
    "g1": "npm:@s/alias",
    "ab": "npm:@ab@/c",
    "al": "npm:a@b/c@1.0.0",
    "al2": "npm:@a@b/c",
    "plug2": "^4.0.0",
    "plain": "^5.0.0",
    "mix": "gitlab:github:o/r",
    "mix2": "look:1",
    "mx": "look.1",
    "my2": "^2.0.0",
    "gitpin": "git+https://github.com/fake/gitpin.git",
    "nolock": "^1.0.0",
  } } },
  "packages": {
    "plug1": ["plug1@github:JuliusB/plugx#cafe123", "", {}],
    "plug3": ["plug3@github:JuliusB/plugx", "", {}],
    "g1": ["g1@1.2.3", "", {}],
    "ab": ["ab@1.0.0", "", {}],
    "al": ["al@1.0.0", "", {}],
    "al2": ["al2@2.0.0", "", {}],
    "plug2": ["plug2@4.0.0", "", {}],
    "plain": ["5.0.1", "", {}],
    "mix": ["mix@github:o/r#sha1", "", {}],
    "mix2": ["mix2@5.0.0", "", {}],
    "mx": ["mx@1.0.9", "", {}],
    "my2": ["my2@abc1.0", "", {}],
  },
}`;
      const db = await run({ 'upstreams.json': UP([{ name: 'plug2', kind: 't' }]), 'user/omp/plugins/bun.lock': bun });
      const r = rows(db);
      assert.deepEqual([r.plug1.current, r.plug1.latest, r.plug1.target, r.plug1.origin], ['cafe123', 'PX9', null, 'https://github.com/JuliusB/plugx'], 'the plugin head row gates on first-seen');
      // Soaking the seen row opens the window: the key rides the row key and the head sha.
      db.prepare("UPDATE update_seen SET seenAt = ? WHERE key = 'plugin:plug1|PX9'").run(daysAgo(9));
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      assert.equal(rows(db).plug1.target, 'PX9', 'a soaked plugin head row qualifies');
      assert.deepEqual(hits.find(h => h.p === '/gh/repos/JuliusB/plugx/commits').q, { per_page: '1' });
      assert.deepEqual([r.g1.current, r.g1.latest, r.g1.target, r.g1.kind, r.g1.pin], ['1.2.3', '3.0.0', '3.0.0', 'plugin', { file: 'user/omp/plugins/bun.lock', key: 'g1' }], 'npm: aliases check the aliased package');
      assert.equal(r.al.current, '1.0.0', 'an npm: body with a slash before @ checks the package before the slash');
      assert.ok(hits.some(h => h.p === '/npm/@a@b/c'), 'a scoped token without a slash version stays whole');
      assert.ok(hits.some(h => h.p === '/npm/@ab@/c'), 'an @-body checks the whole token when no @ follows the slash');
      assert.deepEqual([r.plug2.current, r.plug2.latest], ['4.0.0', '4.0.0']);
      assert.equal(r.plain.current, '5.0.1', 'a locked value without the name@ prefix is taken verbatim');
      for (const gone of ['plug3', 'mix', 'mix2', 'mx', 'my2', 'gitpin', 'nolock'])
        assert.equal(r[gone], undefined, `${gone} is skipped`);
      assert.equal(rawRows(db).find(v => v.name === 'plug1')._row, 'plugin:plug1');
      assert.equal(rawRows(db).filter(v => v._row === 'item:plug2').length, 0, 'a plugin row takes the name from the items loop');
    }

    // Plugin rows: github specs track the picked release stream by tag, like the skill rows.
    {
      const full = p => p + '9'.repeat(40 - p.length); // a short pin -> the 40-hex commit it names
      const rel = (tag, iso) => ({ tag_name: tag, draft: false, prerelease: false, published_at: iso, html_url: `u-${tag}` });
      const ghLock = (name, spec, locked) => JSON.stringify({
        workspaces: { '': { dependencies: { [name]: spec } } },
        packages: { [name]: [`${name}@${locked}`, '', {}] },
      });
      const runPlug = (name, spec, locked) => run({ 'upstreams.json': UP([]), 'user/omp/plugins/bun.lock': ghLock(name, spec, locked) });

      // A release tag in the spec pins current; the fresh v2.0.0 never qualifies.
      {
        hits.length = 0;
        handler = url => {
          if (url.pathname === '/gh/repos/fake/tagp') return [200, { archived: false }];
          if (url.pathname === '/gh/repos/fake/tagp/releases') return [200, [rel('v2.0.0', fresh2), rel('v1.5.0', old30), rel('v1.0.0', old30)]];
          return null;
        };
        const r = rows(await runPlug('tagp', 'github:fake/tagp#v1.0.0', 'github:fake/tagp#v1.0.0'));
        assert.deepEqual([r.tagp.current, r.tagp.latest, r.tagp.target, r.tagp.publishedAt, r.tagp.notesUrl, r.tagp.id],
          ['v1.0.0', 'v2.0.0', 'v1.5.0', old30, 'u-v1.5.0', 'tagp@v1.5.0'], JSON.stringify(r.tagp));
        assert.ok(!hits.some(h => h.p.startsWith('/gh/repos/fake/tagp/commits')), 'a tag pin needs no commit lookups');
      }

      // A spec without a tag matches the locked short sha against the tags, newest first.
      {
        hits.length = 0;
        handler = url => {
          if (url.pathname === '/gh/repos/fake/shamatch') return [200, { archived: false }];
          if (url.pathname === '/gh/repos/fake/shamatch/releases') return [200, [rel('v1.1.0', old30), rel('v1.0.0', old30)]];
          if (url.pathname === '/gh/repos/fake/shamatch/commits/v1.1.0') return [200, { sha: full('1101') }];
          if (url.pathname === '/gh/repos/fake/shamatch/commits/v1.0.0') return [200, { sha: full('1001') }];
          return null;
        };
        const r = rows(await runPlug('shamatch', 'github:fake/shamatch', 'github:fake/shamatch#1001'));
        assert.deepEqual([r.shamatch.current, r.shamatch.latest, r.shamatch.target, r.shamatch.publishedAt, r.shamatch.notesUrl],
          ['v1.0.0', 'v1.1.0', 'v1.1.0', old30, 'u-v1.1.0'], JSON.stringify(r.shamatch));
        assert.deepEqual(hits.filter(h => h.p.startsWith('/gh/repos/fake/shamatch/commits')).map(h => h.p.split('/').pop()),
          ['v1.1.0', 'v1.0.0'], 'newest tags first, stop at the match');
      }

      // A pin that matches none of the 10 newest tags keeps its sha and offers no target.
      {
        hits.length = 0;
        const rels = Array.from({ length: 11 }, (_, i) => rel(`v1.${i}.0`, old30));
        handler = url => {
          if (url.pathname === '/gh/repos/fake/shamiss') return [200, { archived: false }];
          if (url.pathname === '/gh/repos/fake/shamiss/releases') return [200, rels];
          const tag = url.pathname.split('/').pop();
          return [200, { sha: tag === 'v1.0.0' ? full('cafe') : full('ffff') }];
        };
        const r = rows(await runPlug('shamiss', 'github:fake/shamiss', 'github:fake/shamiss#cafe'));
        assert.deepEqual([r.shamiss.current, r.shamiss.latest, r.shamiss.target, r.shamiss.publishedAt, r.shamiss.notesUrl],
          ['cafe', 'v1.10.0', null, old30, 'u-v1.10.0'], 'an unmatched pin keeps its sha and offers no target');
        assert.equal(hits.filter(h => h.p.startsWith('/gh/repos/fake/shamiss/commits')).length, 10, 'only the 10 newest tags are checked');
      }

      // Two streams: the empty prefix (v...) is picked without a spec ref, bin-v stays out.
      {
        hits.length = 0;
        handler = url => {
          if (url.pathname === '/gh/repos/fake/streams') return [200, { archived: false }];
          if (url.pathname === '/gh/repos/fake/streams/releases') return [200, [
            rel('bin-v4.0.2', fresh2), rel('v4.0.1', old30), rel('bin-v4.0.1', old30), rel('v4.0.0', old30),
          ]];
          if (url.pathname === '/gh/repos/fake/streams/commits/v4.0.1') return [200, { sha: full('4011') }];
          if (url.pathname === '/gh/repos/fake/streams/commits/v4.0.0') return [200, { sha: full('4001') }];
          return null;
        };
        const r = rows(await runPlug('streams', 'github:fake/streams', 'github:fake/streams#4001'));
        assert.deepEqual([r.streams.current, r.streams.latest, r.streams.target],
          ['v4.0.0', 'v4.0.1', 'v4.0.1'], 'the unprefixed v stream wins; bin-v stays out');
        assert.ok(!hits.some(h => h.p.includes('bin-v')), 'the bin stream is never fetched');
      }

      // No usable release stream keeps the head behavior.
      {
        handler = url => {
          if (url.pathname === '/gh/repos/fake/norel') return [200, { archived: false }];
          if (url.pathname === '/gh/repos/fake/norel/releases') return [200, []];
          if (url.pathname === '/gh/repos/fake/norel/commits') return [200, [{ sha: full('head1'), commit: { committer: { date: old30 } }, html_url: 'hu' }]];
          return null;
        };
        const r = rows(await runPlug('norel', 'github:fake/norel', 'github:fake/norel#cafe'));
        assert.deepEqual([r.norel.current, r.norel.latest, r.norel.target], ['cafe', full('head1'), null], 'no release stream keeps the head behavior, gated on first-seen');
        assert.ok(Math.abs(Date.parse(r.norel.publishedAt) - Date.now()) < 60_000);
      }

      // An archived repo keeps the head behavior and never reads releases.
      {
        hits.length = 0;
        handler = url => {
          if (url.pathname === '/gh/repos/fake/arch') return [200, { archived: true }];
          if (url.pathname === '/gh/repos/fake/arch/releases') return [200, [rel('v9.9.9', old30)]];
          if (url.pathname === '/gh/repos/fake/arch/commits') return [200, [{ sha: full('arch1'), commit: { committer: { date: old30 } }, html_url: 'au' }]];
          return null;
        };
        const r = rows(await runPlug('arch', 'github:fake/arch', 'github:fake/arch#cafe'));
        assert.deepEqual([r.arch.current, r.arch.latest, r.arch.target],
          ['cafe', full('arch1'), null], 'an archived repo keeps the head behavior, gated on first-seen');
        assert.ok(!hits.some(h => h.p === '/gh/repos/fake/arch/releases'), 'an archived repo never reads releases');
      }

      // A gone repo fails the row like the head check always did.
      {
        handler = url => url.pathname === '/gh/repos/fake/goneplug' ? [404, { message: 'no such repo' }] : null;
        const r = rows(await runPlug('goneplug', 'github:fake/goneplug', 'github:fake/goneplug#cafe'));
        assert.match(r.goneplug.error, /repos\/fake\/goneplug failed: HTTP 404$/, 'a gone repo fails the row like before');
      }
    }

    // checkUpdates: failed checks carry the previous row forward; prev rows come from stored JSON.
    {
      handler = url => url.pathname === '/npm/n1' ? [200, { time: { '0.1': old30 } }] : null;
      const db = mkDb({ 'upstreams.json': UP([item('n1', { version: '0.0.1', check: { type: 'npm', package: 'n1' } }), item('px', { check: { type: 'npm', package: 'px-missing' } })]) });
      db.prepare('INSERT INTO updates (id, value) VALUES (?, ?)').run('j1', 'null');
      db.prepare('INSERT INTO updates (id, value) VALUES (?, ?)').run('j2', JSON.stringify({ name: 'legacy', current: '0.9' }));
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      assert.equal(rows(db).n1.latest, '0.1');
      handler = () => null; // the registry goes dark
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const after = rows(db).n1;
      assert.equal(after.error, `GET ${upBase}/npm/n1 failed: HTTP 404`);
      assert.deepEqual([after.latest, after.target, after.current], ['0.1', '0.1', '0.0.1'], 'the failed check keeps the last result');
      assert.equal(rawRows(db).find(v => v.name === 'n1')._row, 'item:n1');
      // A stored prev row written by hand is picked up through the _row key.
      db.prepare('INSERT INTO updates (id, value) VALUES (?, ?)').run('px@7.7.7',
        JSON.stringify({ name: 'px', _row: 'item:px', current: '1.0.0', latest: '7.7.7', target: '7.7.7', id: 'px@7.7.7', checkedAt: '2020-01-01T00:00:00.000Z' }));
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const px = rows(db).px;
      assert.deepEqual([px.latest, px.target, px.current], ['7.7.7', '7.7.7', '1.0.0'], 'the carried row keeps its values');
      assert.match(px.error, /failed: HTTP 404$/);
      assert.ok(px.checkedAt > '2020-01-01T00:00:00.000Z');
      assert.ok(!rawRows(db).some(v => v.name === 'px2'), 'each run replaces the stored rows');
    }

    // A network-level failure names its cause: Node's fetch wraps the OS error in err.cause,
    // so the row shows "fetch failed (CODE)" and, when the code is ETIMEDOUT/ECONNREFUSED
    // while a proxy env var is set, the variable hint. The proxy URL itself, often carrying
    // credentials, is never printed.
    {
      const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
      const savedProxy = proxyKeys.map(k => process.env[k]);
      const realFetch = globalThis.fetch;
      const failFetch = code => {
        globalThis.fetch = () => Promise.reject(new TypeError('fetch failed',
          { cause: Object.assign(new Error(`connect ${code} 1.2.3.4:443`), { code }) }));
      };
      const db = mkDb({ 'upstreams.json': UP([item('n1', { version: '0.0.1', check: { type: 'npm', package: 'n1' } })]) });
      try {
        proxyKeys.forEach(k => { delete process.env[k]; });
        process.env.HTTPS_PROXY = 'https://user:sekrit@proxy.corp.example:3128';
        failFetch('ETIMEDOUT');
        await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
        assert.equal(rows(db).n1.error, 'fetch failed (ETIMEDOUT; set HTTP_PROXY/HTTPS_PROXY and NODE_USE_ENV_PROXY=1)', 'the cause code and the proxy variable hint show next to fetch failed');
        assert.ok(!rows(db).n1.error.includes('proxy.corp.example') && !rows(db).n1.error.includes('sekrit'), 'the proxy URL and its credentials never show');
        failFetch('ECONNREFUSED');
        await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
        assert.equal(rows(db).n1.error, 'fetch failed (ECONNREFUSED; set HTTP_PROXY/HTTPS_PROXY and NODE_USE_ENV_PROXY=1)', 'ECONNREFUSED gets the hint too');
        failFetch('ENOTFOUND');
        await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
        assert.equal(rows(db).n1.error, 'fetch failed (ENOTFOUND)', 'a code outside the proxy pair shows bare');
        proxyKeys.forEach(k => { delete process.env[k]; });
        failFetch('ETIMEDOUT');
        await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
        assert.equal(rows(db).n1.error, 'fetch failed (ETIMEDOUT)', 'no proxy env var, no hint');
      } finally {
        globalThis.fetch = realFetch;
        proxyKeys.forEach((k, i) => { if (savedProxy[i] == null) delete process.env[k]; else process.env[k] = savedProxy[i]; });
        db.close();
      }
    }

    // The per-fetch timeout cap: a stalled upstream (the request is accepted, the response
    // never comes) fails its row with the TimeoutError text once the cap fires instead of
    // holding the whole check for undici's default 300 s per call. ALATE_TEST_FETCH_TIMEOUT_MS
    // shortens the cap so this test waits 300 ms, not 15 s.
    {
      const savedTimeout = process.env.ALATE_TEST_FETCH_TIMEOUT_MS;
      const savedProxy = process.env.HTTPS_PROXY;
      try {
        process.env.ALATE_TEST_FETCH_TIMEOUT_MS = '300';
        delete process.env.HTTPS_PROXY;
        handler = url => url.pathname === '/npm/nslow' ? 'hang' : null;
        const t0 = Date.now();
        const db = await run({ 'upstreams.json': UP([item('nslow', { version: '0.0.1', check: { type: 'npm', package: 'nslow' } })]) });
        const took = Date.now() - t0;
        assert.equal(rows(db).nslow.error, 'The operation was aborted due to timeout (TimeoutError after 0.3 s)');
        assert.ok(took < 10_000, `the cap bounds a stalled call instead of undici's 300 s: ${took} ms`);
        // With a proxy env var set, the timeout text gains the same variable hint as the
        // connection-level codes: a black-hole proxy is the likely stall.
        process.env.HTTPS_PROXY = 'https://user:sekrit@proxy.corp.example:3128';
        assert.equal(rowErrorText(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
          'The operation was aborted due to timeout (TimeoutError after 0.3 s; set HTTP_PROXY/HTTPS_PROXY and NODE_USE_ENV_PROXY=1)');
      } finally {
        if (savedTimeout === undefined) delete process.env.ALATE_TEST_FETCH_TIMEOUT_MS; else process.env.ALATE_TEST_FETCH_TIMEOUT_MS = savedTimeout;
        if (savedProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = savedProxy;
        handler = null;
      }
    }

    // GitHub 403/429 with x-ratelimit-remaining: 0 names the shared rate limit, the reset
    // time and the token fix: 60 unauthenticated requests per hour per egress IP means a
    // company NAT exhausts the budget for everyone, and a bare "HTTP 403" says nothing.
    {
      const reset = Math.floor(Date.now() / 1000) + 1800;
      handler = url => url.pathname === '/gh/repos/fake/rl/releases'
        ? [403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }]
        : null;
      const r = rows(await run({ 'upstreams.json': UP([item('rl', { check: { type: 'github-release' } })]) }));
      assert.equal(r.rl.error, `GitHub rate limit, resets at ${new Date(reset * 1000).toISOString()}; add a github.com token in Settings`);
      handler = url => url.pathname === '/gh/repos/fake/rl/releases' ? [403, { message: 'plain forbidden' }] : null;
      const bare = rows(await run({ 'upstreams.json': UP([item('rl', { check: { type: 'github-release' } })]) }));
      assert.equal(bare.rl.error, `GET ${upBase}/gh/repos/fake/rl/releases?per_page=100 failed: HTTP 403`, 'a 403 without the exhausted budget stays a bare HTTP error');

      // Only a GitHub URL with the exhausted budget (403/429 + remaining: 0) produces the
      // rate-limit message: a 500, and a non-GitHub host that fakes the headers, stay bare.
      {
        handler = url => url.pathname === '/gh/repos/fake/rl5/releases' ? [500, { message: 'boom' }] : null;
        const boom = rows(await run({ 'upstreams.json': UP([item('rl5', { check: { type: 'github-release' } })]) }));
        assert.equal(boom.rl5.error, `GET ${upBase}/gh/repos/fake/rl5/releases?per_page=100 failed: HTTP 500`, 'a 500 from GitHub never becomes the rate-limit message');
      }
      {
        // A 500 carrying exhausted-budget headers is not a rate limit; the status gate must still hold.
        const reset5xx = Math.floor(Date.now() / 1000) + 1800;
        handler = url => url.pathname === '/gh/repos/fake/rl6/releases'
          ? [500, { message: 'boom' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset5xx) }]
          : null;
        const boomHeaders = rows(await run({ 'upstreams.json': UP([item('rl6', { check: { type: 'github-release' } })]) }));
        assert.equal(boomHeaders.rl6.error, `GET ${upBase}/gh/repos/fake/rl6/releases?per_page=100 failed: HTTP 500`, 'a 500 with remaining: 0 stays a bare HTTP error, never the rate-limit message');
      }
      {
        handler = url => url.pathname === '/npm/rlx' ? [403, { message: 'forbidden' }, { 'x-ratelimit-remaining': '0' }] : null;
        const nonGh = rows(await run({ 'upstreams.json': UP([item('rlx', { check: { type: 'npm', package: 'rlx' } })]) }));
        assert.equal(nonGh.rlx.error, `GET ${upBase}/npm/rlx failed: HTTP 403`, 'faked rate-limit headers on a non-GitHub host stay a bare HTTP error');
      }
      {
        const reset429 = Math.floor(Date.now() / 1000) + 1800;
        handler = url => url.pathname === '/gh/repos/fake/rl4/releases'
          ? [429, { message: 'too many requests' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset429) }]
          : null;
        const tooMany = rows(await run({ 'upstreams.json': UP([item('rl4', { check: { type: 'github-release' } })]) }));
        assert.equal(tooMany.rl4.error, `GitHub rate limit, resets at ${new Date(reset429 * 1000).toISOString()}; add a github.com token in Settings`, 'a 429 with the exhausted budget names the limit too');
      }
      {
        // A missing, negative, or zero x-ratelimit-reset never resolves to a real instant.
        const unknown = 'GitHub rate limit, resets at an unknown time; add a github.com token in Settings';
        handler = url => {
          if (url.pathname === '/gh/repos/fake/rl1/releases') return [403, { message: 'x' }, { 'x-ratelimit-remaining': '0' }];
          if (url.pathname === '/gh/repos/fake/rl2/releases') return [403, { message: 'x' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '-5' }];
          if (url.pathname === '/gh/repos/fake/rl3/releases') return [403, { message: 'x' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '0' }];
          return null;
        };
        const noReset = rows(await run({ 'upstreams.json': UP([
          item('rl1', { check: { type: 'github-release' } }),
          item('rl2', { check: { type: 'github-release' } }),
          item('rl3', { check: { type: 'github-release' } }),
        ]) }));
        assert.equal(noReset.rl1.error, unknown, 'a missing reset header names an unknown time');
        assert.equal(noReset.rl2.error, unknown, 'a negative reset names an unknown time');
        assert.equal(noReset.rl3.error, unknown, 'a zero reset names an unknown time');
      }
      {
        // Every one of the four proxy env names alone trips the hint (the property tier only
        // ever sets the HTTPS pair), and a missing error still renders without throwing.
        const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
        const savedProxy = proxyKeys.map(k => process.env[k]);
        try {
          proxyKeys.forEach(k => { delete process.env[k]; });
          const err = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' }) });
          for (const k of proxyKeys) {
            process.env[k] = '1';
            assert.equal(rowErrorText(err), 'fetch failed (ETIMEDOUT; set HTTP_PROXY/HTTPS_PROXY and NODE_USE_ENV_PROXY=1)', `${k} alone trips the proxy hint`);
            delete process.env[k];
          }
          assert.equal(rowErrorText(undefined), 'undefined', 'a missing error renders as text instead of throwing');
        } finally {
          proxyKeys.forEach((k, i) => { if (savedProxy[i] == null) delete process.env[k]; else process.env[k] = savedProxy[i]; });
        }
      }
      {
        // The PYPI_STABLE pick parses the whole version: the leading anchor, multi-digit
        // epochs, multi-digit release segments, and multi-digit post numbers each move it.
        const t = old30;
        handler = url => {
          const rel = {
            '/pypi/rg1/json': { 'beta1.0': [{ upload_time_iso_8601: t }], '1.0': [{ upload_time_iso_8601: t }] },
            '/pypi/rg2/json': { '12!1.0': [{ upload_time_iso_8601: t }] },
            '/pypi/rg3/json': { '2!1.0': [{ upload_time_iso_8601: t }], '1.0': [{ upload_time_iso_8601: t }] },
            '/pypi/rg4/json': { '10.2': [{ upload_time_iso_8601: t }], '9.9': [{ upload_time_iso_8601: t }] },
            '/pypi/rg5/json': { '1.23': [{ upload_time_iso_8601: t }], '1.9': [{ upload_time_iso_8601: t }] },
            '/pypi/rg6/json': { '1.0.post12': [{ upload_time_iso_8601: t }], '1.0.post9': [{ upload_time_iso_8601: t }] },
            '/pypi/rg7/json': { '1.0': [{ upload_time_iso_8601: t }], '1.0.post7': [{ upload_time_iso_8601: t }] },
          }[url.pathname];
          return rel ? [200, { releases: rel }] : null;
        };
        const r = rows(await run({ 'upstreams.json': UP([
          item('rg1', { version: '0.9', check: { type: 'pypi', package: 'rg1' } }),
          item('rg2', { version: '0.1', check: { type: 'pypi', package: 'rg2' } }),
          item('rg3', { version: '0.5', check: { type: 'pypi', package: 'rg3' } }),
          item('rg4', { version: '0.1', check: { type: 'pypi', package: 'rg4' } }),
          item('rg5', { version: '0.1', check: { type: 'pypi', package: 'rg5' } }),
          item('rg6', { version: '1.0', check: { type: 'pypi', package: 'rg6' } }),
          item('rg7', { version: '0.9', check: { type: 'pypi', package: 'rg7' } }),
        ]) }));
        assert.deepEqual([r.rg1.latest, r.rg1.target], ['1.0', '1.0'], `a non-version prefix never leaks a trailing version: ${JSON.stringify(r.rg1)}`);
        assert.deepEqual([r.rg2.latest, r.rg2.target], ['12!1.0', '12!1.0'], `a multi-digit epoch parses: ${JSON.stringify(r.rg2)}`);
        assert.deepEqual([r.rg3.latest, r.rg3.target], ['2!1.0', '2!1.0'], `a digit epoch parses where non-digits never do: ${JSON.stringify(r.rg3)}`);
        assert.deepEqual([r.rg4.latest, r.rg4.target], ['10.2', '10.2'], `multi-digit first release segment: ${JSON.stringify(r.rg4)}`);
        assert.deepEqual([r.rg5.latest, r.rg5.target], ['1.23', '1.23'], `multi-digit last release segment: ${JSON.stringify(r.rg5)}`);
        assert.deepEqual([r.rg6.latest, r.rg6.target], ['1.0.post12', '1.0.post12'], `a multi-digit post number parses: ${JSON.stringify(r.rg6)}`);
        assert.deepEqual([r.rg7.latest, r.rg7.target], ['1.0.post7', '1.0.post7'], `a digit post number parses where non-digits never do: ${JSON.stringify(r.rg7)}`);
      }
      {
        // pypiKey keeps a +local version's identity, defaults the epoch and post numbers,
        // orders posts strictly, and keeps releases without any upload time out of the pick.
        const t = old30;
        handler = url => {
          const rel = {
            '/pypi/rk1/json': { 'v1.0+meta': [{ upload_time_iso_8601: t }], '0.9': [{ upload_time_iso_8601: t }] },
            '/pypi/rk2/json': { '1!1.0': [{ upload_time_iso_8601: t }], '2.0': [{ upload_time_iso_8601: t }] },
            '/pypi/rk3/json': { '1.0.post7': [{ upload_time_iso_8601: t }], '1.0.post2': [{ upload_time: fresh2 }] },
            '/pypi/rk4/json': { '1.9': [{}], '1.0': [{ upload_time_iso_8601: t }] },
          }[url.pathname];
          return rel ? [200, { releases: rel }] : null;
        };
        const r = rows(await run({ 'upstreams.json': UP([
          item('rk1', { version: '0.5', check: { type: 'pypi', package: 'rk1' } }),
          item('rk2', { version: '0.5', check: { type: 'pypi', package: 'rk2' } }),
          item('rk3', { version: '1.0', check: { type: 'pypi', package: 'rk3' } }),
          item('rk4', { version: '0.5', check: { type: 'pypi', package: 'rk4' } }),
        ]) }));
        assert.deepEqual([r.rk1.latest, r.rk1.target], ['v1.0+meta', 'v1.0+meta'], `a +local version keeps its identity and ranks by its core: ${JSON.stringify(r.rk1)}`);
        assert.deepEqual([r.rk2.latest, r.rk2.target], ['1!1.0', '1!1.0'], `an epoch ranks above every later no-epoch release: ${JSON.stringify(r.rk2)}`);
        assert.deepEqual([r.rk3.latest, r.rk3.target, r.rk3.publishedAt], ['1.0.post7', '1.0.post7', t], `posts order strictly; the legacy upload_time field feeds the gate: ${JSON.stringify(r.rk3)}`);
        assert.deepEqual([r.rk4.latest, r.rk4.target, r.rk4.publishedAt], ['1.0', '1.0', t], `a release with no upload time in any file entry stays out of the pick: ${JSON.stringify(r.rk4)}`);
      }
      {
        // The current version anchors the target: an unknown current sits below every
        // release (even 0.0), an equal current never targets, only a strictly greater
        // week-old release qualifies, and publishedAt falls back from target to latest.
        const t = old30;
        handler = url => {
          const rel = {
            '/pypi/rc1/json': { '0.0': [{ upload_time_iso_8601: t }] },
            '/pypi/rc2/json': { '1.0': [{ upload_time_iso_8601: t }] },
            '/pypi/rc3/json': { '2.0': [{ upload_time_iso_8601: fresh2 }], '1.0': [{ upload_time_iso_8601: t }] },
            '/pypi/rc4/json': { '2.0': [{ upload_time_iso_8601: fresh2 }], '1.0': [{ upload_time_iso_8601: t }] },
          }[url.pathname];
          return rel ? [200, { releases: rel }] : null;
        };
        const r = rows(await run({ 'upstreams.json': UP([
          item('rc1', { check: { type: 'pypi', package: 'rc1' } }),
          item('rc2', { version: '1.0', check: { type: 'pypi', package: 'rc2' } }),
          item('rc3', { version: '2.0', check: { type: 'pypi', package: 'rc3' } }),
          item('rc4', { version: '1.0', check: { type: 'pypi', package: 'rc4' } }),
        ]) }));
        assert.deepEqual([r.rc1.latest, r.rc1.target, r.rc1.publishedAt], ['0.0', '0.0', t], `an unknown current sits below every release: ${JSON.stringify(r.rc1)}`);
        assert.deepEqual([r.rc2.latest, r.rc2.target, r.rc2.publishedAt], ['1.0', null, t], `an equal current never targets; the pick still names latest: ${JSON.stringify(r.rc2)}`);
        assert.deepEqual([r.rc3.latest, r.rc3.target, r.rc3.publishedAt], ['2.0', null, fresh2], `a current above every week-old release never targets: ${JSON.stringify(r.rc3)}`);
        assert.deepEqual([r.rc4.latest, r.rc4.target, r.rc4.publishedAt], ['2.0', null, fresh2], `a too-fresh greater release never targets; publishedAt falls back to latest: ${JSON.stringify(r.rc4)}`);
      }
      {
        // The empty pypi base env falls back to the real https://pypi.org default; the
        // stub records the URL and fails the fetch, so no real network leaves the process.
        const realFetch = globalThis.fetch;
        const seen = [];
        globalThis.fetch = input => { seen.push(String(input)); return Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' }) })); };
        const savedPypi = process.env.ALATE_TEST_PYPI_BASE;
        try {
          delete process.env.ALATE_TEST_PYPI_BASE;
          const r = rows(await run({ 'upstreams.json': UP([item('pb', { check: { type: 'pypi', package: 'pb-pkg' } })]) }));
          assert.ok(seen.includes('https://pypi.org/pypi/pb-pkg/json'), `the deleted env falls back to https://pypi.org: ${JSON.stringify(seen)}`);
          assert.ok(seen.every(u => /^https?:\/\//.test(u)), `no fetch ever runs against a relative or empty base: ${JSON.stringify(seen)}`);
          assert.match(r.pb.error ?? '', /fetch failed/, 'the stubbed failure still surfaces as the row error');
        } finally {
          globalThis.fetch = realFetch;
          if (savedPypi == null) delete process.env.ALATE_TEST_PYPI_BASE; else process.env.ALATE_TEST_PYPI_BASE = savedPypi;
        }
      }
      {
        // A snapshot copy of a shipped pin (user/skills/<name> with a file inside) suppresses
        // that pin's row; every other pin keeps its row.
        const pinSha = SHIPPED_PIN.commit;
        handler = url => {
          if (url.pathname === '/gh/repos/ottr-ai/ottr/commits')
            return [200, [{ sha: pinSha, commit: { committer: { date: old30 } }, html_url: `https://github.com/ottr-ai/ottr/commit/${pinSha}` }]];
          const treeTag = /^\/gh\/repos\/ottr-ai\/ottr\/git\/trees\/(.+)$/.exec(url.pathname);
          if (treeTag) return [200, { tree: shipped.map(s => ({ path: s.path, type: 'tree', sha: `t-${s.name}` })) }];
          return null;
        };
        const supp = rows(await run({ 'user/skills/retro/SKILL.md': 'x' }));
        assert.equal(supp.retro, undefined, 'the snapshot copy suppresses the shipped retro row');
        const names = shipped.map(s => s.name);
        assert.deepEqual(names.filter(n => supp[n] != null), names.filter(n => n !== 'retro'), 'the other pins keep their rows');
      }
      {
        // A shipped pin whose HEAD tree genuinely differs from the pin tree reports the new
        // head as latest and target once the first-seen soak passes: the run() result object
        // (latest, current, target) must flow into the stored row.
        const pinSha = SHIPPED_PIN.commit;
        const newHead = 'd'.repeat(40);
        const treeOverride = { 'ui-ux-check': 't-changed-ui-ux-check' };
        handler = url => {
          if (url.pathname === '/gh/repos/ottr-ai/ottr/commits')
            return [200, [{ sha: newHead, commit: { committer: { date: old30 } }, html_url: `https://github.com/ottr-ai/ottr/commit/${newHead}` }]];
          const treeTag = /^\/gh\/repos\/ottr-ai\/ottr\/git\/trees\/(.+)$/.exec(url.pathname);
          if (treeTag) {
            const atPin = decodeURIComponent(treeTag[1]) === SHIPPED_PIN.commit;
            return [200, { tree: shipped.map(s => ({ path: s.path, type: 'tree', sha: atPin || treeOverride[s.name] == null ? `t-${s.name}` : treeOverride[s.name] })) }];
          }
          return null;
        };
        const db = await run({});
        db.prepare("UPDATE update_seen SET seenAt = ? WHERE key LIKE 'shipped-skill:%'").run(old30);
        await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
        const moved = rows(db)['ui-ux-check'];
        assert.deepEqual([moved.current, moved.latest, moved.target], [pinSha, newHead, newHead],
          `the soaked changed shipped pin targets the moved head: ${JSON.stringify(moved)}`);
      }
    }

    // Property: the row error text never leaks the proxy URL or its userinfo, whatever the
    // proxy env holds, and shows the cause code with the hint exactly for the proxy pair.
    // Gate: 200 runs, fixed seed 42; PROP_RUNS=<n> re-seeds randomly for the review deep tier.
    {
      const savedProxy = ['HTTPS_PROXY', 'https_proxy'].map(k => process.env[k]);
      try {
        const proxyUrl = rand => `http://${rand() < 0.7 ? 'user' : 'u2'}:${['sekrit', 'p@ss:w0rd', 'x'][Math.floor(rand() * 3)]}@proxy.corp.example:${3000 + Math.floor(rand() * 2000)}`;
        const code = rand => ['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT'][Math.floor(rand() * 5)];
        forAll(rand => [['fetch failed', 'GET http://x failed: HTTP 503'][Math.floor(rand() * 2)], code(rand), proxyUrl(rand), rand() < 0.5],
          ([msg, c, proxy, withProxy]) => {
            for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
              if (withProxy && (k === 'HTTPS_PROXY' || k === 'https_proxy')) process.env[k] = proxy; else delete process.env[k];
            }
            const err = new TypeError(msg, { cause: Object.assign(new Error(`connect ${c} 1.2.3.4:443`), { code: c }) });
            const text = rowErrorText(err);
            assert.ok(text.startsWith(msg), `keeps the original message first: ${text}`);
            assert.ok(!text.includes('proxy.corp.example') && !text.includes('@'), `never leaks the proxy URL or its userinfo: ${text}`);
            if (withProxy && (c === 'ETIMEDOUT' || c === 'ECONNREFUSED')) assert.ok(text.endsWith(`(${c}; set HTTP_PROXY/HTTPS_PROXY and NODE_USE_ENV_PROXY=1)`), `the proxy pair gets the hint: ${text}`);
            else assert.ok(text.endsWith(`(${c})`), `the code shows bare otherwise: ${text}`);
          });
      } finally {
        ['HTTPS_PROXY', 'https_proxy'].forEach((k, i) => { if (savedProxy[i] == null) delete process.env[k]; else process.env[k] = savedProxy[i]; });
      }
    }

    // managedBy rows never target; checkUpdates defaults; the transaction rollback keeps nothing.
    {
      handler = url => url.pathname === '/npm/m1' ? [200, { time: { '0.1': old30 } }] : null;
      const r = rows(await run({ 'upstreams.json': UP([item('m1', { version: '0.0.1', check: { type: 'npm', package: 'm1' }, managedBy: 'alate sync' })]) }));
      assert.deepEqual([r.m1.latest, r.m1.target], ['0.1', null], 'managed rows are recorded, never targeted');
      const dbd = mkDb({ 'upstreams.json': UP([]) });
      const empty = await checkUpdates(dbd);
      assert.deepEqual([empty.count, typeof empty.checkedAt], [shipped.length, 'string'],
        'default opts run clean over an empty snapshot: only the shipped-skill rows');
      dbd.close();
      const dbx = new DatabaseSync(':memory:');
      dbx.exec('CREATE TABLE files (path TEXT PRIMARY KEY, content TEXT)');
      dbx.prepare('INSERT INTO files (path, content) VALUES (?, ?)').run('upstreams.json', UP([item('y')]));
      dbx.exec('CREATE TABLE updates (id TEXT, value TEXT, extra TEXT NOT NULL)');
      dbx.prepare('INSERT INTO updates (id, value, extra) VALUES (?, ?, ?)').run('sentinel', '{"name":"sentinel"}', 'x');
      await assert.rejects(checkUpdates(dbx, {}), /NOT NULL/, 'a failed insert rolls the batch back and rethrows');
      assert.equal(dbx.prepare('SELECT COUNT(*) AS n FROM updates').get().n, 1, 'the failed batch left the stored rows untouched');
      dbx.close();
    }

    // A repeated upstreams item name becomes a problem row: the run degrades instead of
    // aborting on the updates primary key.
    {
      const db = mkDb({ 'upstreams.json': UP([item('dup'), item('dup'), item('n1')]) });
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      const stored = rawRows(db);
      const ids = stored.map(v => v.id);
      assert.deepEqual([...ids].sort(), ['check-ottr-board@latest', 'diff-security-review@latest', 'dup@latest', 'explain-project@latest', 'item:dup#2:latest', 'llm-to-code@latest', 'n1@latest', 'retro@latest', 'ui-ux-check@latest', 'web-perf-audit@latest'],
        'the first copy keeps the plain id, the repeated name falls back to the row key, all ids stay unique');
      const second = stored.find(v => v._row === 'item:dup#2');
      assert.match(second.error, /duplicate item name "dup" in upstreams\.json/, 'the repeated name reports a problem row');
      await checkUpdates(db, { dataRepo: 'demo/data', token: 'tok-xyz' });
      assert.deepEqual(rawRows(db).map(v => v.id).sort(), [...ids].sort(), 'a rerun over the same snapshot stays green');
      db.close();
    }

    // loadUpdates: sort by name then id, junk rows skipped, _row stripped, checkedAt max.
    {
      const db = new DatabaseSync(':memory:');
      initUpdates(db);
      const ins = db.prepare('INSERT INTO updates (id, value) VALUES (?, ?)');
      ins.run('A@2', JSON.stringify({ name: 'A', id: 'A@2', checkedAt: '2026-01-02T00:00:00.000Z' }));
      ins.run('A@1', JSON.stringify({ name: 'A', id: 'A@1', checkedAt: '2026-01-03T00:00:00.000Z' }));
      ins.run('B@1', JSON.stringify({ name: 'B', id: 'B@1', checkedAt: '2026-01-01T00:00:00.000Z', _row: 'x' }));
      ins.run('B@0', JSON.stringify({ name: 'B', id: 'B@0', checkedAt: '2026-01-05T00:00:00.000Z' }));
      ins.run('C@1', JSON.stringify({ name: 'C', id: 'C@1', checkedAt: '2026-01-04T00:00:00.000Z' }));
      ins.run('bad', '{oops');
      ins.run('z@1', JSON.stringify({ id: 'z@1' }));
      const doc = loadUpdates(db);
      assert.deepEqual(doc.updates.map(u => u.id), ['z@1', 'A@1', 'A@2', 'B@0', 'B@1', 'C@1'], JSON.stringify(doc.updates.map(u => u.id)));
      assert.equal(doc.checkedAt, '2026-01-05T00:00:00.000Z');
      assert.ok(!('_row' in doc.updates.find(u => u.id === 'B@1')));
      assert.deepEqual(loadUpdates(mkDb({})), { checkedAt: null, updates: [] });
      db.close();
    }
  } finally {
    envKeys.forEach((k, i) => { if (savedEnv[i] === undefined) delete process.env[k]; else process.env[k] = savedEnv[i]; });
    fakeUp.closeAllConnections();
    await new Promise(resolve => fakeUp.close(resolve));
  }
}

  // Mutation survivors covered by this section: web/dashboard.mjs ====
  {
    // Direct unit tests over the exported dashboard module. Env is set before the
    // cache-busted import so module-level GH_BASE points at the local fixture remote.
    process.env.ALATE_TEST_GH_BASE = pathToFileURL(join(tmp, 'gh10')).href;
    process.env.GIT_CONFIG_GLOBAL = 'nul';
    process.env.GIT_CONFIG_SYSTEM = 'nul';
    // Commit-count lookups fail fast against a dead local port unless a section fakes the API.
    process.env.ALATE_TEST_GITHUB_API_BASE = 'http://127.0.0.1:1';
    const dash = await import('./web/dashboard.mjs?alat10');
    const w10 = join(tmp, 'alat10');
    const gh10 = join(tmp, 'gh10');
    const dig = (p, c = '') => { mkdirSync(dirname(join(w10, p)), { recursive: true }); writeFileSync(join(w10, p), c); };
    const ddir = p => mkdirSync(join(w10, p), { recursive: true });
    const fm = d => `---\ndescription: ${d}\n---\n`;
    const git10 = (args, opts = {}) => git(args, { ...opts, cwd: w10, encoding: 'utf8' });
    const scan10 = d => dash.scanInventory(join(w10, d));
    // Hoisted above the write-flag probes: the root-only foreign-ownership block at the
    // top of the section imports fixtures through it too.
    const mkDb10 = name => {
      const db = new DatabaseSync(join(tmp, name));
      db.exec('CREATE TABLE state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL); CREATE TABLE files (path TEXT PRIMARY KEY, content BLOB NOT NULL); CREATE TABLE exec_index (id INTEGER PRIMARY KEY CHECK (id = 1), paths TEXT NOT NULL)');
      return db;
    };
    // Temp-dir leak watcher: dashboard and snapshot temp dirs never outlive a call, also
    // when the call throws. The call's tmpdir() is a fresh root inside this run's own tmp,
    // so the watcher sees only dirs this run created, never a concurrent run's dirs in the
    // machine-shared temp root.
    const leak10 = async fn => {
      const root = mkdtempSync(join(tmp, 'leak10-'));
      const saved = ['TMPDIR', 'TMP', 'TEMP'].map(k => [k, process.env[k]]);
      for (const [k] of saved) process.env[k] = root;
      try { return await fn(); }
      finally {
        for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        assert.deepEqual(readdirSync(root), [], 'dashboard temp dirs must not leak');
      }
    };
    const err10 = async fn => { try { await fn(); } catch (e) { return e; } throw new Error('expected a throw'); };

    // -- Write-flag probes (specs/source-write-flags.md): both read-only, no writes.
    // Build paths first: recursive mkdirSync returns the first created dir, not the leaf.
    const flagsGit = join(w10, 'flags-git');
    mkdirSync(flagsGit, { recursive: true });
    assert.equal(git(['init', flagsGit]).status, 0);
    assert.equal(dash.isGitWorkTree(flagsGit), true, 'a git folder is a work tree');
    mkdirSync(join(w10, 'flags-plain'), { recursive: true });
    assert.equal(dash.isGitWorkTree(join(w10, 'flags-plain')), false, 'a plain folder is no work tree');
    assert.equal(dash.isWritableDir(flagsGit), true, 'a writable folder reports writable');
    // As root, access(W_OK) passes on any existing folder, so the false case needs non-root.
    if (process.getuid?.() !== 0) {
      const flagsRo = join(w10, 'flags-ro');
      mkdirSync(flagsRo, { recursive: true });
      chmodSync(flagsRo, 0o555);
      try { assert.equal(dash.isWritableDir(flagsRo), false, 'a read-only folder reports not writable'); }
      finally { chmodSync(flagsRo, 0o755); }
    }
    // A repo owned by another uid: git refuses rev-parse there with "dubious ownership",
    // so the probe must still report a work tree after runGit passes safe.directory for
    // that dir (fix list 2026-11-16 #63). Root-only, because only root can chown a folder
    // to another uid; the non-root runner covers the same refusal with the git shim in
    // the foreign-owned source block near the end of this suite.
    if (process.platform !== 'win32' && process.getuid?.() === 0) {
      const flagsForeign = join(w10, 'flags-foreign');
      mkdirSync(flagsForeign, { recursive: true });
      assert.equal(git(['init', flagsForeign]).status, 0);
      assert.equal(git(['-C', flagsForeign, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'counted']).status, 0);
      const flagsShort = git(['-C', flagsForeign, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
      assert.equal(spawnSync('chown', ['-R', '65534', flagsForeign]).status, 0);
      // Without the operator-configured trust the ownership check stays on: a foreign
      // repo that only a runtime request chose stays inert, so its hooks never run.
      assert.equal(dash.isGitWorkTree(flagsForeign), false, 'a foreign-owned folder stays refused without the boot-config trust');
      // The commit label rides the same trust: without safe.directory the import of the
      // foreign-owned source stores no label, with it the count lands (ALAT-212 send-back).
      const dbFlagNo = mkDb10('alat10-flag-no.db');
      const stNoTrust = await dash.importSource(dash.loadState(dbFlagNo), flagsForeign, 'path', null, dbFlagNo);
      assert.equal(stNoTrust.source.commitLabel, '', 'a foreign-owned path source stores no label without the boot-config trust');
      dash.setTrustedPathSource(flagsForeign);
      assert.equal(dash.isGitWorkTree(flagsForeign), true, 'a foreign-owned git folder is still a work tree');
      const dbFlag = mkDb10('alat10-flag.db');
      const stTrust = await dash.importSource(dash.loadState(dbFlag), flagsForeign, 'path', null, dbFlag);
      assert.equal(stTrust.source.commitLabel, `1-${flagsShort}`, 'a foreign-owned path source counts once the operator-configured trust applies');
    }

    // -- scanInventory: empty repo returns the full default shape.
    ddir('e10');
    assert.deepEqual(scan10('e10'), {
      rules: [], user: { configFiles: [], others: [], skills: [], extensions: [], plugins: [] },
      projects: { contextFiles: [], named: [] },
      bundles: [],
      counts: { rules: 0, skills: 0, plugins: 0, extensions: 0, projects: 0, bundles: 0, userFiles: 0 }, warnings: [],
    });

    // -- projects/ dir without projects.json warns; the default contextFiles survives.
    ddir('mp10/projects');
    const mp = scan10('mp10');
    assert.deepEqual([mp.projects.contextFiles, mp.warnings],
      [[], ['projects/projects.json: missing or unparseable; showing what exists']]);

    // -- CRLF frontmatter parses; a manifest without a projects table still lists context files.
    dig('crlf10/rule.md', '---\r\ndescription: crlf rule\r\n---\r\nbody\r\n');
    assert.deepEqual(scan10('crlf10').rules, [{ name: 'rule.md', description: 'crlf rule' }], 'CRLF frontmatter is parsed');
    ddir('tproj10/projects');
    dig('tproj10/projects/ctx.md', 'ctx\n');
    writeFileSync(join(w10, 'tproj10/projects/projects.json'), JSON.stringify({ contextFiles: ['ctx.md'] }));
    const tp = scan10('tproj10');
    assert.deepEqual([tp.projects.contextFiles, tp.projects.named], [['ctx.md'], []], 'a manifest without a projects table lists its context files');
    writeFileSync(join(w10, 'tproj10/projects/projects.json'), JSON.stringify({ projects: [] }));
    const tp2 = scan10('tproj10');
    assert.deepEqual(tp2.projects.contextFiles, [], 'an array projects table contributes no named projects');
    assert.deepEqual(tp2.warnings, [
      'projects/projects.json: contextFiles must be an array of strings; ignored',
      'projects/projects.json: projects must be an object; ignored',
    ], 'a manifest with mistyped fields warns for each');

    // -- main inventory fixture: rules, user layer, plugins, projects, counts.
    dig('main10/demo-rule.md', fm('demo rule'));
    dig('main10/extra.mdc', fm('mdc rule'));
    dig('main10/plain.md', 'no frontmatter\n');
    dig('main10/readme.md', 'lowercase readme is a rule\n');
    dig('main10/AGENTS.md', '# excluded\n');
    dig('main10/README.md', '# excluded\n');
    dig('main10/UP.MD', '# wrong case\n');
    dig('main10/notes.mdc.bak', '# not a rule\n');
    ddir('main10/sub.md'); // a directory named *.md is not a rule
    dig('main10/user/omp/agent/config.yml', 'model: x\n'); // 9 bytes
    dig('main10/user/omp/agent/mcp.json', '{}');
    dig('main10/user/omp/agent/optimizer.json', '{}');
    dig('main10/user/omp/marketplaces.json', '{}');
    dig('main10/user/omp/plugins/package.json', JSON.stringify({ dependencies: { '@scope/demo': '^1.0.0', dup: '^1.0.0' } }));
    dig('main10/user/omp/plugins/omp-plugins.lock.json', JSON.stringify({ plugins: { lockp: {}, dup: {}, lockinst: {} } }));
    dig('main10/user/omp/plugins/installed_plugins.json', JSON.stringify({ plugins: { instp: {}, dup: {}, lockinst: {} } }));
    dig('main10/user/omp/plugins/bun.lock', '');
    dig('main10/user/agents/.skill-lock.json', '{}');
    symlinkSync(join(tmp, 'home'), join(w10, 'main10/user/link.txt')); // symlinks are never counted
    dig('main10/user/omp/agent/skills/demo/SKILL.md', fm('demo skill'));
    dig('main10/user/omp/agent/skills/file.txt', 'a file, not a skill dir\n');
    dig('main10/user/omp/agent/managed-skills/msk/SKILL.md', fm('msk skill'));
    ddir('main10/user/agents/skills/ask'); // no SKILL.md: description stays ''
    ddir('main10/user/omp/agent/extensions/ext-a');
    ddir('main10/user/omp/agent/extensions/ext-b');
    dig('main10/user/omp/agent/extensions/zfile.txt', 'listed too\n');
    dig('main10/projects/alpha/s2.md', 'two\n');
    dig('main10/projects/alpha/s1.md', 'one\n');
    dig('main10/projects/alpha/sub/inner.md', 'inner\n'); // nested snapshot file
    symlinkSync(join(tmp, 'home'), join(w10, 'main10/projects/alpha/lnk')); // symlinks are never listed
    writeFileSync(join(w10, 'main10/projects/projects.json'), JSON.stringify({
      contextFiles: ['ctx.md'],
      projects: { alpha: ['z9.md', 'a0.md'], '.': [], '..': [], '': [], 'bad/name': [], badextras: 'nope', numextras: [1] },
    }));
    const inv = scan10('main10');
    assert.deepEqual(inv, {
      rules: [
        { name: 'demo-rule.md', description: 'demo rule' },
        { name: 'extra.mdc', description: 'mdc rule' },
        { name: 'plain.md', description: '' },
        { name: 'readme.md', description: '' },
      ],
      user: {
        configFiles: [
          { path: 'omp/agent/config.yml', bytes: 9 }, { path: 'omp/agent/mcp.json', bytes: 2 },
          { path: 'omp/agent/optimizer.json', bytes: 2 }, { path: 'omp/marketplaces.json', bytes: 2 },
        ],
        others: [
          { path: 'agents/.skill-lock.json', bytes: 2 }, { path: 'omp/plugins/bun.lock', bytes: 0 },
          { path: 'omp/plugins/installed_plugins.json', bytes: 47 }, { path: 'omp/plugins/omp-plugins.lock.json', bytes: 47 },
          { path: 'omp/plugins/package.json', bytes: 56 },
        ],
        skills: [
          { name: 'ask', origin: 'agents-skills', path: 'user/agents/skills/ask/SKILL.md', description: '', bundles: [], shelf: false },
          { name: 'msk', origin: 'managed-skills', path: 'user/omp/agent/managed-skills/msk/SKILL.md', description: 'msk skill', bundles: [], shelf: false },
          { name: 'demo', origin: 'skills', path: 'user/omp/agent/skills/demo/SKILL.md', description: 'demo skill', bundles: [], shelf: false },
        ],
        extensions: ['ext-a', 'ext-b', 'zfile.txt'],
        plugins: [
          { name: '@scope/demo', version: '^1.0.0', origin: 'package.json', bundles: [], shelf: false },
          { name: 'dup', version: '^1.0.0', origin: 'package.json', bundles: [], shelf: false },
          { name: 'lockp', origin: 'omp-plugins.lock.json', bundles: [], shelf: false },
          { name: 'lockinst', origin: 'omp-plugins.lock.json', bundles: [], shelf: false },
          { name: 'instp', origin: 'installed_plugins.json', bundles: [], shelf: false },
        ],
      },
      projects: {
        contextFiles: ['ctx.md'],
        named: [{
          name: 'alpha', extras: 2, files: 3, live: 'off', bundles: [],
          effective: { skills: [], plugins: [], apt: [], env: [], requirements: [], tools: [] },
          entries: [
            { path: 's1.md', bytes: 4, status: 'unknown' },
            { path: 's2.md', bytes: 4, status: 'unknown' },
            { path: 'sub/inner.md', bytes: 6, status: 'unknown' },
          ],
        }],
      },
      bundles: [],
      counts: { rules: 4, skills: 3, plugins: 5, extensions: 3, projects: 1, bundles: 0, userFiles: 13 },
      warnings: [
        'projects/projects.json: rejected unsafe project name "."',
        'projects/projects.json: rejected unsafe project name ".."',
        'projects/projects.json: rejected unsafe project name ""',
        'projects/projects.json: rejected unsafe project name "bad/name"',
        'projects/projects.json: extras for "badextras" must be an array of strings; project skipped',
        'projects/projects.json: extras for "numextras" must be an array of strings; project skipped',
      ],
    });

    // -- live drift: sync/changed/missing/uncaptured, unsafe snapshot paths, live escapes.
    dig('live10/data/projects/alpha/s1.md', 'one\n');
    dig('live10/data/projects/alpha/s2.md', 'two\n');
    dig('live10/data/projects/alpha/s3.md', 'three\n');
    writeFileSync(join(w10, 'live10/data/projects/projects.json'), JSON.stringify({
      contextFiles: ['gone.md', 'ctx.md'],
      projects: {
        alpha: ['z9.md', 'a0.md', 'sub\\x.md', '../nope.md', 'link/x.md', 'r/./s.md', 'p//q.md'],
        esc: [], ghost: [],
      },
    }));
    ddir('live10/ws/alpha');
    writeFileSync(join(w10, 'live10/ws/alpha/s1.md'), 'one\n'); // identical: sync
    writeFileSync(join(w10, 'live10/ws/alpha/s2.md'), 'changed\n'); // differs: changed
    writeFileSync(join(w10, 'live10/ws/alpha/ctx.md'), 'ctx\n'); // uncaptured context file
    writeFileSync(join(w10, 'live10/ws/alpha/z9.md'), 'z\n');
    writeFileSync(join(w10, 'live10/ws/alpha/a0.md'), 'a\n');
    writeFileSync(join(w10, 'live10/ws/alpha/sub\\x.md'), 'sx\n'); // mutant bait: the un-normalized name
    writeFileSync(join(w10, 'live10/ws/alpha/subx.md'), 'bait\n');
    mkdirSync(join(w10, 'live10/out'), { recursive: true });
    writeFileSync(join(w10, 'live10/out/x.md'), 'x\n'); // the symlink escape carries a real file
    symlinkSync(join(w10, 'live10/out'), join(w10, 'live10/ws/alpha/link')); // escapes the live root
    symlinkSync(join(w10, 'live10/out'), join(w10, 'live10/ws/esc')); // live dir escapes
    const live = dash.scanInventory(join(w10, 'live10/data'), join(w10, 'live10/ws'));
    assert.deepEqual(live.projects.named, [
      {
        name: 'alpha', extras: 7, files: 3, live: 'checked', bundles: [],
        effective: { skills: [], plugins: [], apt: [], env: [], requirements: [], tools: [] },
        entries: [
          { path: 'a0.md', bytes: 2, status: 'uncaptured' },
          { path: 'ctx.md', bytes: 4, status: 'uncaptured' },
          { path: 's1.md', bytes: 4, status: 'sync' },
          { path: 's2.md', bytes: 4, status: 'changed' },
          { path: 's3.md', bytes: 6, status: 'missing' },
          { path: 'z9.md', bytes: 2, status: 'uncaptured' },
        ],
      },
      { name: 'esc', extras: 0, files: 0, live: 'off', bundles: [], effective: { skills: [], plugins: [], apt: [], env: [], requirements: [], tools: [] }, entries: [] },
      { name: 'ghost', extras: 0, files: 0, live: 'gone', bundles: [], effective: { skills: [], plugins: [], apt: [], env: [], requirements: [], tools: [] }, entries: [] },
    ]);
    assert.deepEqual(live.warnings, [
      'alpha: rejected unsafe snapshot path "../nope.md"',
      'alpha: rejected unsafe snapshot path "link/x.md"',
      'alpha: rejected unsafe snapshot path "r/./s.md"',
      'alpha: rejected unsafe snapshot path "p//q.md"',
      'esc: live project dir escapes the workspace; drift not checked',
    ]);

    // -- contextFiles must be all strings; projects must be a non-null object.
    ddir('bd10/data/projects/alpha');
    writeFileSync(join(w10, 'bd10/data/projects/alpha/b\\d.md'), 'bd\n'); // normalized rel breaks statSync
    writeFileSync(join(w10, 'bd10/data/projects/alpha/bd.md'), 'bd\n'); // the un-normalized name exists too
    ddir('bd10/ws');
    writeFileSync(join(w10, 'bd10/data/projects/projects.json'), JSON.stringify({ contextFiles: [], projects: { alpha: [] } }));
    assert.throws(() => dash.scanInventory(join(w10, 'bd10/data'), join(w10, 'bd10/ws')), /ENOENT/);
    ddir('lb10/data/projects');
    writeFileSync(join(w10, 'lb10/data/projects/projects.json'), JSON.stringify({ contextFiles: ['ok.md', 5], projects: null }));
    const lb = dash.scanInventory(join(w10, 'lb10/data'), join(w10, 'lb10/ws'));
    assert.deepEqual([lb.projects.contextFiles, lb.warnings], [
      [],
      ['projects/projects.json: contextFiles must be an array of strings; ignored',
        'projects/projects.json: projects must be an object; ignored'],
    ]);

    // -- unparseable plugin JSON warns and skips that source only.
    dig('uj10/user/omp/plugins/package.json', '{not json');
    dig('uj10/user/omp/plugins/omp-plugins.lock.json', JSON.stringify({ plugins: { lockp: {} } }));
    const uj = scan10('uj10');
    assert.deepEqual([uj.user.plugins, uj.warnings], [
      [{ name: 'lockp', origin: 'omp-plugins.lock.json', bundles: [], shelf: false }],
      ['user/omp/plugins/package.json: unparseable JSON, skipped'],
    ]);

    // -- symlink escapes: caught warnings or throws, one per guarded call site.
    ddir('sxE/out');
    symlinkSync(join(w10, 'sxE/out'), join(w10, 'sxE/data-x'));
    ddir('sx-user/data'); symlinkSync(join(w10, 'sxE/out'), join(w10, 'sx-user/data/user'));
    const su = scan10('sx-user/data');
    assert.deepEqual([su.counts.userFiles, su.warnings], [0, ['user/: link escapes the data repo; count skipped']]);
    ddir('sx-omp/data'); dig('sx-omp/out/projects.json', '{}');
    symlinkSync(join(w10, 'sx-omp/out'), join(w10, 'sx-omp/data/projects'));
    assert.throws(() => scan10('sx-omp/data'), /Source .* is outside/); // readJson guard
    ddir('sx-agent/data/user/omp'); dig('sx-agent/out/config.yml', 'x\n');
    symlinkSync(join(w10, 'sx-agent/out'), join(w10, 'sx-agent/data/user/omp/agent'));
    assert.throws(() => scan10('sx-agent/data'), /Source .* is outside/); // configFiles guard
    ddir('sx-agents/data/user'); dig('sx-agents/out/.skill-lock.json', '{}');
    symlinkSync(join(w10, 'sx-agents/out'), join(w10, 'sx-agents/data/user/agents'));
    assert.throws(() => scan10('sx-agents/data'), /Source .* is outside/); // others guard
    ddir('sx-skills/data/user/omp/agent'); ddir('sx-skills/out/sd');
    symlinkSync(join(w10, 'sx-skills/out'), join(w10, 'sx-skills/data/user/omp/agent/skills'));
    assert.throws(() => scan10('sx-skills/data'), /Source .* is outside/); // skill dirs guard
    ddir('sx-ext/data/user/omp/agent'); symlinkSync(join(w10, 'sxE/out'), join(w10, 'sx-ext/data/user/omp/agent/extensions'));
    const se = scan10('sx-ext/data');
    assert.deepEqual([se.user.extensions, se.warnings],
      [[], ['user/omp/agent/extensions: link escapes the data repo; skipped']]);

    // -- importSource: snapshot walk skips VCS dirs, stores nested paths, rolls nothing back.
    dig('if10/top.md', 'top\n');
    dig('if10/sub/note.md', 'note\n');
    dig('if10/node_modules/x.js', 'x\n');
    dig('if10/__pycache__/y.pyc', 'p\n');
    ddir('if10/.git'); ddir('if10/.git/objects'); dig('if10/.git/HEAD', 'ref: refs/heads/main\n');
    const dbI = mkDb10('alat10-i.db');
    const st0 = dash.loadState(dbI);
    assert.deepEqual(st0, { source: null, inventory: null, previous: null, changes: null });
    const st1 = await dash.importSource(st0, join(w10, 'if10'), undefined, null, dbI);
    assert.deepEqual([st1.source.kind, st1.source.ref, st1.source.importedSha], ['path', '', '']);
    assert.deepEqual(dash.listStoredFiles(dbI).map(r => ({ ...r })), [{ path: 'sub/note.md', bytes: 5 }, { path: 'top.md', bytes: 4 }]);
    assert.deepEqual(dash.loadState(dbI), st1);

    // -- colon paths and non-regular files are refused with a 400.
    dig('ifc/a:b.md', 'x\n');
    const dbC = mkDb10('alat10-c.db');
    let e = await err10(() => dash.importSource(dash.loadState(dbC), join(w10, 'ifc'), undefined, null, dbC));
    assert.deepEqual([e.status, e.message], [400, 'unsafe snapshot path: a:b.md']);
    dig('iff/top.md', 'x\n');
    assert.equal(spawnSync('mkfifo', [join(w10, 'iff/pipe10')]).status, 0);
    const dbF = mkDb10('alat10-f.db');
    e = await err10(() => dash.importSource(dash.loadState(dbF), join(w10, 'iff'), undefined, null, dbF));
    assert.deepEqual([e.status, e.message], [400, 'snapshot path is not a regular file: pipe10']);

    // -- resolveSource refusals are 400s with the documented messages.
    e = await err10(() => dash.importSource(dash.loadState(dbI), join(w10, 'gone10'), 'path', null, dbI));
    assert.equal(e.status, 400);
    assert.match(e.message, /^no local data repo at /);
    for (const bad of ['./.x/y', '.x/y', 'C:/own/data']) {
      e = await err10(() => dash.importSource(dash.loadState(dbI), bad, 'repo', null, dbI));
      assert.equal(e.status, 400, bad);
      assert.equal(e.message, `no data repo at ${bad}; pass a local path or owner/name[@ref]`, bad);
    }

    // -- Walk-time containment (ALAT-319 follow-up): every entry the walk reads must
    // still realpath inside the checked tree. A static symlink never reaches this check
    // (the dirent check refuses it first), so the fixture swaps the whole source dir for
    // a symlink to an outside dir while the import sits in the commit-label lookup. That
    // await runs after the walkRoot realpath and before the walk, so the swap is ordered
    // by the event loop, never a race. The link lands on the source's realpath, so the
    // walk root's own path resolves through it, and the per-entry check must refuse with
    // a 400 and store nothing.
    {
      const escSrc = join(w10, 'esc10', 'src');
      const escOut = join(w10, 'esc10', 'outside');
      dig('esc10/src/top.md', 'checked bytes\n');
      dig('esc10/outside/leak.md', 'outside bytes\n');
      const escReal = realpathSync(escSrc);
      const dbE = mkDb10('alat10-esc.db');
      const savedFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        rmSync(escSrc, { recursive: true, force: true });
        symlinkSync(escOut, escReal, process.platform === 'win32' ? 'junction' : 'dir');
        return new Response(JSON.stringify([{ sha: 'b'.repeat(40) }]), { headers: { link: '' } });
      };
      try {
        const escErr = await err10(() => dash.importSource(dash.loadState(dbE), '', undefined, null, dbE, {
          dir: escSrc,
          temp: false,
          source: { kind: 'repo', spec: 'owner/repo', name: 'owner/repo', host: 'github.com', ref: '', importedSha: 'a'.repeat(40), commitLabel: '' },
        }));
        assert.deepEqual([escErr.status, escErr.message], [400, 'snapshot path escapes the checked source: leak.md']);
        assert.deepEqual(dash.listStoredFiles(dbE).map(r => ({ ...r })), [], 'the escaped walk stores nothing');
      } finally {
        globalThis.fetch = savedFetch;
      }
    }

    // -- A protected directory that is not on disk is skipped, not fatal (ALAT-319
    // follow-up): the server guards its config and db directories, and a db directory
    // that does not exist yet must not turn every import into a 500.
    {
      dig('miss10/note.md', 'importable\n');
      const dbM = mkDb10('alat10-miss.db');
      dash.setProtectedImportDirs([join(w10, 'db10-late')]);
      let missState = null;
      let missErr = null;
      try { missState = await dash.importSource(dash.loadState(dbM), join(w10, 'miss10'), undefined, null, dbM); }
      catch (err) { missErr = err; }
      finally { dash.setProtectedImportDirs(null); }
      assert.equal(missErr, null, `an import over a missing protected directory succeeds: ${missErr && missErr.message}`);
      assert.equal(missState.source.kind, 'path');
      assert.deepEqual(dash.listStoredFiles(dbM).map(r => ({ ...r })), [{ path: 'note.md', bytes: 11 }]);
    }

    // -- The dir-containment refusal carries its message: the 403 names the check.
    {
      const dbR = mkDb10('alat10-refuse.db');
      dash.setProtectedImportDirs([join(w10, 'miss10')]);
      const refuseErr = await err10(() => dash.importSource(dash.loadState(dbR), join(w10, 'miss10'), undefined, null, dbR));
      dash.setProtectedImportDirs(null);
      assert.deepEqual([refuseErr.status, refuseErr.message], [403, 'refusing a path import over the server config or database directory']);
    }

    // -- Property (ALAT-371): the one secret rule holds for generated sources over the
    // six variants. A clean source, and one holding a multi-link data file, imports
    // fully with every file round-tripping. A poisoned source refuses with a 403 that
    // stores nothing, and no refusal ever echoes a secret value. The import is async,
    // so forAll generates the samples and the loop below runs each one with forAll's
    // failure shape.
    {
      const propKey = 'alat371-prop-key-8f4c2a6e9b1d7f3a5c0e8d2b4a6f8c0e';
      const propToken = 'alat371-prop-token-2d8b4f6a0c9e3a7b1d5f8c2e4b6a0d9f';
      const propConf = join(tmp, 'prop371-config.json');
      const propDb = join(tmp, 'prop371-state.db');
      writeFileSync(propConf, `${propKey}\n`);
      writeFileSync(propDb, 'snapshot db bytes\n');
      dash.setProtectedImportFiles([propConf, propDb]);
      dash.setProtectedImportSecret(propKey);
      const propVariants = ['clean', 'clean-link', 'key', 'token', 'config-link', 'db-link'];
      const propNames = ['one.md', 'two.txt', 'three.md'];
      const propBodies = ['benign one body\n', 'benign two body\n', 'benign three body\n'];
      const propRoot = mkdtempSync(join(tmp, 'prop371-src-'));
      const propSeed = process.env.PROP_RUNS === undefined ? 42 : Date.now() >>> 0;
      const samples = [];
      forAll(rand => ({
        variant: propVariants[Math.floor(rand() * propVariants.length)],
        picked: propNames.map((name, i) => [name, propBodies[i], i === 0 || rand() < 0.5]),
      }), sample => { samples.push(sample); });
      let propRun = 0;
      const propSeen = new Set();
      try {
        for (let i = 0; i < samples.length; i++) {
          const { variant, picked } = samples[i];
          try {
            const run = propRun++;
            const dir = join(propRoot, `r${run}`);
            mkdirSync(dir, { recursive: true });
            const files = picked.filter(([, , keep]) => keep);
            assert.ok(files.length >= 1, 'the generator keeps at least one file');
            for (const [name, body] of files) writeFileSync(join(dir, name), body);
            if (variant === 'clean-link') linkSync(join(dir, files[0][0]), join(propRoot, `twin-${run}`));
            if (variant === 'key') writeFileSync(join(dir, 'poison.md'), `${propKey}\n`);
            if (variant === 'token') writeFileSync(join(dir, 'poison.md'), `${propToken}\n`);
            if (variant === 'config-link') linkSync(propConf, join(dir, 'poison.json'));
            if (variant === 'db-link') linkSync(propDb, join(dir, 'poison.json'));
            propSeen.add(variant);
            const db = new DatabaseSync(':memory:');
            try {
              db.exec('CREATE TABLE state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL); CREATE TABLE files (path TEXT PRIMARY KEY, content BLOB NOT NULL); CREATE TABLE exec_index (id INTEGER PRIMARY KEY CHECK (id = 1), paths TEXT NOT NULL)');
              if (variant === 'clean' || variant === 'clean-link') {
                const st = await dash.importSource(dash.loadState(db), dir, 'path', propToken, db);
                assert.equal(st.source.kind, 'path', `${variant}: a clean source imports`);
                const stored = dash.listStoredFiles(db).map(r => ({ ...r }));
                assert.deepEqual(stored.map(f => f.path), files.map(([name]) => name).sort(), `${variant}: the import stores every generated file: ${JSON.stringify(stored)}`);
                for (const [name, body] of files) {
                  const row = dash.readStoredFile(db, name);
                  assert.equal(row.content, body, `${variant}: ${name} round-trips through the snapshot`);
                  assert.equal(row.bytes, Buffer.byteLength(body), `${variant}: ${name} keeps its byte count`);
                }
              } else {
                const err = await err10(() => dash.importSource(dash.loadState(db), dir, 'path', propToken, db));
                assert.equal(err.status, 403, `${variant}: a poisoned source refuses with 403: ${err.message}`);
                const stem = variant === 'config-link' || variant === 'db-link'
                  ? 'refusing a source file that is the server config or database file: '
                  : `refusing a source file that contains the server's own API key or token: `;
                assert.ok(err.message.startsWith(stem), `${variant}: the refusal names its check: ${err.message}`);
                assert.ok(!err.message.includes(propKey) && !err.message.includes(propToken), `${variant}: the refusal never echoes a secret value: ${err.message}`);
                assert.deepEqual(dash.listStoredFiles(db).map(r => ({ ...r })), [], `${variant}: the refused walk stores nothing`);
              }
            } finally { db.close(); }
            if (variant === 'clean-link') rmSync(join(propRoot, `twin-${run}`), { force: true });
          } catch (err) {
            throw new Error(`property failed: seed=${propSeed} run=${i} input=${JSON.stringify(samples[i])}: ${/** @type {Error} */ (err).message}`);
          }
        }
      } finally {
        dash.setProtectedImportFiles(null);
        dash.setProtectedImportSecret(null);
      }
      assert.deepEqual([...propSeen].sort(), [...propVariants].sort(), 'the generated runs cover every variant');
    }

    // -- computeChanges: rules/skills/plugins/extensions/user/projects deltas.
    const buildAB = () => {
      const a = join(w10, 'ifa');
      dig('ifa/keep.md', fm('keep'));
      dig('ifa/mod.md', fm('old ten'));
      dig('ifa/del.md', fm('del ten'));
      dig('ifa/user/omp/agent/config.yml', 'x\n');
      dig('ifa/user/omp/agent/skills/sk/SKILL.md', fm('sk desc'));
      ddir('ifa/user/omp/agent/extensions/ext-a');
      dig('ifa/user/omp/plugins/package.json', JSON.stringify({ dependencies: { p1: '1.0.0' } }));
      dig('ifa/projects/ctx.md', 'ctx\n');
      for (let i = 1; i <= 23; i++) dig(`ifa/projects/alpha/s${String(i).padStart(2, '0')}.md`, `${i}\n`);
      writeFileSync(join(a, 'projects/projects.json'), JSON.stringify({
        contextFiles: ['ctx.md'], projects: { alpha: ['e01'], beta: [], gamma: ['g1'], oldp: [] },
      }));
      // B: copy of A with every tracked change kind applied
      cpSync(a, join(w10, 'ifb'), { recursive: true });
      dig('ifb/add.md', fm('add ten'));
      dig('ifb/mod.md', fm('new ten'));
      rmSync(join(w10, 'ifb/del.md'));
      ddir('ifb/user/omp/agent/managed-skills');
      renameSync(join(w10, 'ifb/user/omp/agent/skills/sk'), join(w10, 'ifb/user/omp/agent/managed-skills/sk'));
      ddir('ifb/user/omp/agent/extensions/ext-b');
      writeFileSync(join(w10, 'ifb/user/omp/plugins/package.json'), JSON.stringify({ dependencies: { p1: '2.0.0' } }));
      for (let i = 4; i <= 23; i++) rmSync(join(w10, `ifb/projects/alpha/s${String(i).padStart(2, '0')}.md`));
      dig('ifb/projects/beta/f.md', 'f\n');
      writeFileSync(join(w10, 'ifb/projects/projects.json'), JSON.stringify({
        contextFiles: ['ctx.md'],
        projects: {
          alpha: ['e01', 'e02', 'e03', 'e04', 'e05', 'e06', 'e07', 'e08', 'e09', 'e10', 'e11', 'e12'],
          beta: [], gamma: ['g1', 'g2'], newp: [],
        },
      }));
    };
    buildAB();
    const dbAB = mkDb10('alat10-ab.db');
    const ab0 = dash.loadState(dbAB);
    const ab1 = await dash.importSource(ab0, join(w10, 'ifa'), undefined, null, dbAB);
    const ab2 = await dash.importSource(ab1, join(w10, 'ifb'), undefined, null, dbAB);
    assert.deepEqual(ab2.changes, {
      rules: { added: ['add.md'], removed: ['del.md'], updated: ['mod.md'] },
      skills: { added: [], removed: [], updated: ['sk'] },
      plugins: { added: [], removed: [], updated: ['p1'] },
      extensions: { added: ['ext-b'], removed: [], updated: [] },
      user: { added: ['ext-b'], removed: [], updated: [] },
      projects: { added: ['newp'], removed: ['oldp'], updated: ['alpha', 'beta', 'gamma'] },
      bundles: { added: [], removed: [], updated: [] },
    });

    // -- computeChanges over a hand-crafted previous inventory with absent sections.
    const dbP = mkDb10('alat10-p.db');
    dbP.prepare('INSERT INTO state (id, value) VALUES (1, ?)').run(JSON.stringify({
      source: null, inventory: {}, previous: null, changes: null,
    }));
    const pc = (await dash.importSource(dash.loadState(dbP), join(w10, 'ifa'), undefined, null, dbP)).changes;
    assert.deepEqual(pc, {
      rules: { added: ['del.md', 'keep.md', 'mod.md'], removed: [], updated: [] },
      skills: { added: ['sk'], removed: [], updated: [] },
      plugins: { added: ['p1'], removed: [], updated: [] },
      extensions: { added: ['ext-a'], removed: [], updated: [] },
      user: { added: ['omp/agent/config.yml', 'omp/plugins/package.json', 'ext-a'], removed: [], updated: [] },
      projects: { added: ['@context/ctx.md', 'alpha', 'beta', 'gamma', 'oldp'], removed: [], updated: [] },
      bundles: { added: [], removed: [], updated: [] },
    });

    // -- bundles mode (specs/bundles.md): per-bundle files and item names, per-item
    // naming and the shelf, worker lists as naming sources, projects object form.
    dig('bnd10/user/omp/agent/skills/shared/SKILL.md', fm('shared skill')); // named by core
    dig('bnd10/user/omp/agent/skills/bundled/SKILL.md', fm('bundled skill')); // named by a bundle and a worker list
    dig('bnd10/user/omp/agent/skills/workeronly/SKILL.md', fm('worker only')); // named only by a worker list
    dig('bnd10/user/omp/agent/skills/shelfy/SKILL.md', fm('bundled too')); // named by a bundle only
    dig('bnd10/user/omp/agent/managed-skills/mshelf/SKILL.md', fm('on the shelf')); // named by nothing
    dig('bnd10/user/omp/plugins/package.json', JSON.stringify({ dependencies: { '@scope/plug': '^1.0.0', 'plug-two': '^2.0.0', loneplug: '^3.0.0' } }));
    dig('bnd10/bundles/core/skills.txt', '# every project\nshared\n');
    dig('bnd10/bundles/core/plugins.txt', '@scope/plug\n');
    dig('bnd10/bundles/core/tools.json', '[{ "name": "ripgrep" }]\n');
    dig('bnd10/bundles/gamedev-2d/skills.txt', 'bundled\nshelfy\n');
    dig('bnd10/bundles/gamedev-2d/plugins.txt', 'plug-two\n');
    dig('bnd10/bundles/gamedev-2d/apt.txt', 'curl\n');
    dig('bnd10/workers/alpha/skills.txt', 'workeronly\n');
    dig('bnd10/workers/alpha/plugins.txt', '# no plugin names\n');
    dig('bnd10/workers/_all/skills.txt', 'shared\n'); // the fleet folder names too
    dig('bnd10/projects/alpha/s.md', 's\n');
    dig('bnd10/projects/beta/s.md', 's\n');
    writeFileSync(join(w10, 'bnd10/projects/projects.json'), JSON.stringify({
      contextFiles: [],
      projects: { alpha: { extras: ['s.md'], bundles: ['gamedev-2d'] }, beta: ['s.md'] },
    }));
    const bnd = scan10('bnd10');
    assert.deepEqual(bnd.bundles, [
      { name: 'core', files: ['plugins.txt', 'skills.txt', 'tools.json'], skills: ['shared'], plugins: ['@scope/plug'], items: { apt: [], tools: ['ripgrep'], env: [], requirements: [] } },
      { name: 'gamedev-2d', files: ['apt.txt', 'plugins.txt', 'skills.txt'], skills: ['bundled', 'shelfy'], plugins: ['plug-two'], items: { apt: ['curl'], tools: [], env: [], requirements: [] } },
    ]);
    assert.deepEqual(bnd.user.skills, [
      { name: 'mshelf', origin: 'managed-skills', path: 'user/omp/agent/managed-skills/mshelf/SKILL.md', description: 'on the shelf', bundles: [], shelf: true },
      { name: 'bundled', origin: 'skills', path: 'user/omp/agent/skills/bundled/SKILL.md', description: 'bundled skill', bundles: ['gamedev-2d'], shelf: false },
      { name: 'shared', origin: 'skills', path: 'user/omp/agent/skills/shared/SKILL.md', description: 'shared skill', bundles: ['core'], shelf: false },
      { name: 'shelfy', origin: 'skills', path: 'user/omp/agent/skills/shelfy/SKILL.md', description: 'bundled too', bundles: ['gamedev-2d'], shelf: false },
      { name: 'workeronly', origin: 'skills', path: 'user/omp/agent/skills/workeronly/SKILL.md', description: 'worker only', bundles: [], shelf: false },
    ]);
    assert.deepEqual(bnd.user.plugins, [
      { name: '@scope/plug', version: '^1.0.0', origin: 'package.json', bundles: ['core'], shelf: false },
      { name: 'plug-two', version: '^2.0.0', origin: 'package.json', bundles: ['gamedev-2d'], shelf: false },
      { name: 'loneplug', version: '^3.0.0', origin: 'package.json', bundles: [], shelf: true },
    ]);
    assert.deepEqual(bnd.projects.named, [
      {
        name: 'alpha', extras: 1, files: 1, live: 'off', bundles: ['gamedev-2d'],
        effective: {
          skills: [{ item: 'shared', source: 'core' }, { item: 'bundled', source: 'gamedev-2d' }, { item: 'shelfy', source: 'gamedev-2d' }, { item: 'workeronly', source: 'workers/alpha' }],
          plugins: [{ item: '@scope/plug', source: 'core' }, { item: 'plug-two', source: 'gamedev-2d' }],
          apt: [{ item: 'curl', source: 'gamedev-2d' }],
          env: [], requirements: [],
          tools: [{ item: 'ripgrep', source: 'core' }],
        },
        entries: [{ path: 's.md', bytes: 2, status: 'unknown' }],
      },
      {
        name: 'beta', extras: 1, files: 1, live: 'off', bundles: [],
        effective: {
          skills: [{ item: 'shared', source: 'core' }],
          plugins: [{ item: '@scope/plug', source: 'core' }],
          apt: [], env: [], requirements: [],
          tools: [{ item: 'ripgrep', source: 'core' }],
        },
        entries: [{ path: 's.md', bytes: 2, status: 'unknown' }],
      },
    ]);
    assert.deepEqual(bnd.counts, { rules: 0, skills: 5, plugins: 3, extensions: 0, projects: 2, bundles: 2, userFiles: 6 });
    assert.deepEqual(bnd.warnings, []);

    // -- a bundle folder symlinked to a spot inside the data repo is a bundle
    // like a real folder: the inventory lists it, and a project that references
    // it gets its items in the effective lists with no unknown-bundle warning.
    dig('bl10/user/omp/agent/skills/shared/SKILL.md', fm('shared skill'));
    dig('bl10/elsewhere/real-bundle/skills.txt', 'shared\n');
    dig('bl10/elsewhere/real-bundle/apt.txt', 'linked-pkg\n');
    ddir('bl10/bundles');
    symlinkSync(join(w10, 'bl10', 'elsewhere', 'real-bundle'), join(w10, 'bl10', 'bundles', 'link'), 'dir');
    ddir('bl10/projects');
    writeFileSync(join(w10, 'bl10/projects/projects.json'), JSON.stringify({
      contextFiles: [],
      projects: { alpha: { extras: [], bundles: ['link'] } },
    }));
    const bl = scan10('bl10');
    assert.deepEqual(bl.bundles, [
      { name: 'link', files: ['apt.txt', 'skills.txt'], skills: ['shared'], plugins: [], items: { apt: ['linked-pkg'], tools: [], env: [], requirements: [] } },
    ]);
    assert.deepEqual(bl.user.skills, [
      { name: 'shared', origin: 'skills', path: 'user/omp/agent/skills/shared/SKILL.md', description: 'shared skill', bundles: ['link'], shelf: false },
    ]);
    assert.deepEqual(bl.projects.named.map(p => p.bundles), [['link']]);
    assert.deepEqual(bl.projects.named[0].effective.skills, [{ item: 'shared', source: 'link' }]);
    assert.deepEqual(bl.projects.named[0].effective.apt, [{ item: 'linked-pkg', source: 'link' }]);
    assert.deepEqual(bl.warnings, [], 'the linked bundle is no unknown bundle');
    assert.equal(bl.counts.bundles, 1);

    // -- bundles warnings: unknown names, a misplaced file, a non-folder bundle, a
    // broken worker list, a malformed bundles key; the scan never refuses.
    dig('bw10/user/omp/agent/skills/real/SKILL.md', fm('real skill'));
    dig('bw10/user/omp/plugins/package.json', JSON.stringify({ dependencies: { realplug: '1.0.0' } }));
    dig('bw10/bundles/known/skills.txt', 'real\n');
    dig('bw10/bundles/known/plugins.txt', 'realplug\n');
    dig('bw10/bundles/soft/skills.txt', 'ghost-skill\n');
    dig('bw10/bundles/soft/plugins.txt', 'ghost-plug\n');
    dig('bw10/bundles/messy/skills.txt', 'real\n');
    dig('bw10/bundles/messy/stray.txt', 'misplaced\n');
    dig('bw10/bundles/notdir', 'a file, not a folder\n');
    dig('bw10/workers/gamma/skills.txt', '!!!\n');
    ddir('bw10/projects');
    writeFileSync(join(w10, 'bw10/projects/projects.json'), JSON.stringify({
      contextFiles: [],
      projects: { alpha: { extras: [], bundles: ['known'] }, bad: { bundles: 'nope' } },
    }));
    const bw = scan10('bw10');
    assert.deepEqual(bw.bundles, [
      { name: 'known', files: ['plugins.txt', 'skills.txt'], skills: ['real'], plugins: ['realplug'], items: { apt: [], tools: [], env: [], requirements: [] } },
      { name: 'soft', files: ['plugins.txt', 'skills.txt'], skills: ['ghost-skill'], plugins: ['ghost-plug'], items: { apt: [], tools: [], env: [], requirements: [] } },
    ]);
    assert.deepEqual(bw.warnings, [
      'workers/gamma/skills.txt:1: "!!!" is not a valid skill name',
      'bundles/messy: unexpected file "stray.txt" (allowed: apt.txt, tools.json, env.txt, requirements.txt, skills.txt, plugins.txt)',
      'bundles: bundle "notdir" is not a folder under bundles/',
      'bundles/soft: unknown skill "ghost-skill"',
      'bundles/soft: unknown plugin "ghost-plug"',
      'projects/projects.json: bundles for "bad" must be an array of strings; bundles ignored',
    ]);
    assert.deepEqual(bw.user.skills, [{ name: 'real', origin: 'skills', path: 'user/omp/agent/skills/real/SKILL.md', description: 'real skill', bundles: ['known'], shelf: false }]);
    assert.deepEqual(bw.user.plugins, [{ name: 'realplug', version: '1.0.0', origin: 'package.json', bundles: ['known'], shelf: false }]);
    assert.deepEqual(bw.projects.named.map(p => p.bundles), [['known'], []]);
    assert.equal(bw.counts.bundles, 2);

    // -- without bundles/ the scan stays bundles-free: no section content, no shelf.
    dig('nb10/user/omp/agent/skills/solo/SKILL.md', fm('solo skill'));
    ddir('nb10/projects');
    writeFileSync(join(w10, 'nb10/projects/projects.json'), JSON.stringify({
      contextFiles: [],
      projects: { alpha: { extras: [], bundles: ['gamedev-2d'] } },
    }));
    const nb = scan10('nb10');
    assert.deepEqual([nb.bundles, nb.counts.bundles], [[], 0]);
    assert.deepEqual(nb.user.skills, [{ name: 'solo', origin: 'skills', path: 'user/omp/agent/skills/solo/SKILL.md', description: 'solo skill', bundles: [], shelf: false }]);
    assert.deepEqual(nb.projects.named.map(p => p.bundles), [['gamedev-2d']], 'the manifest bundles key still parses');
    assert.deepEqual(nb.warnings, []);

    // -- computeChanges: a bundles/shelf flip marks the item updated; the bundles
    // section gains and loses bundle names like extensions.
    const dbB = mkDb10('alat10-b.db');
    dbB.prepare('INSERT INTO state (id, value) VALUES (1, ?)').run(JSON.stringify({
      source: null,
      inventory: {
        rules: [],
        user: { configFiles: [], others: [], skills: [{ name: 'shared', origin: 'skills', path: 'user/omp/agent/skills/shared/SKILL.md', description: 'shared skill', bundles: [], shelf: true }], extensions: [], plugins: [] },
        projects: { contextFiles: [], named: [] },
        bundles: [],
        counts: {}, warnings: [],
      },
      previous: null, changes: null,
    }));
    const bc = (await dash.importSource(dash.loadState(dbB), join(w10, 'bnd10'), undefined, null, dbB)).changes;
    assert.deepEqual(bc, {
      rules: { added: [], removed: [], updated: [] },
      skills: { added: ['mshelf', 'bundled', 'shelfy', 'workeronly'], removed: [], updated: ['shared'] },
      plugins: { added: ['@scope/plug', 'plug-two', 'loneplug'], removed: [], updated: [] },
      extensions: { added: [], removed: [], updated: [] },
      user: { added: ['omp/plugins/package.json'], removed: [], updated: [] },
      projects: { added: ['alpha', 'beta'], removed: [], updated: [] },
      bundles: { added: ['core', 'gamedev-2d'], removed: [], updated: [] },
    });

    // -- remoteHead: sha of the fixture remote, ref-aware, '' on failure.
    const ghOwn = join(gh10, 'own', 'data');
    mkdirSync(join(gh10, 'own'), { recursive: true });
    dig('ghwt/intro.md', 'intro\n');
    assert.equal(git10(['init', '-q', 'ghwt']).status, 0);
    assert.equal(git10(['-C', 'ghwt', 'symbolic-ref', 'HEAD', 'refs/heads/main']).status, 0);
    assert.equal(git10(['-C', 'ghwt', 'add', '-A']).status, 0);
    assert.equal(git10(['-C', 'ghwt', '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-qm', 'init']).status, 0);
    assert.equal(git10(['init', '-q', '--bare', ghOwn]).status, 0);
    assert.equal(git10(['-C', 'ghwt', 'push', '-q', ghOwn, 'main']).status, 0);
    assert.equal(git10(['--git-dir', ghOwn, 'symbolic-ref', 'HEAD', 'refs/heads/main']).status, 0);
    const ownSha = git10(['--git-dir', ghOwn, 'rev-parse', 'HEAD']).stdout.trim();
    const dbR = mkDb10('alat10-r.db');
    const r1 = await leak10(() => dash.importSource(dash.loadState(dbR), 'own/data@main', 'repo', null, dbR));
    assert.equal(r1.source.kind, 'repo');
    assert.deepEqual([r1.source.name, r1.source.ref, r1.source.importedSha], ['own/data', 'main', ownSha]);
    assert.deepEqual(dash.listStoredFiles(dbR).map(r => ({ ...r })), [{ path: 'intro.md', bytes: 6 }]);
    assert.equal(await dash.remoteHead('own/data'), ownSha);
    assert.equal(await dash.remoteHead('own/data', 'main'), ownSha);
    assert.equal(await dash.remoteHead('absent/repo'), '');
    assert.equal(await dash.remoteHead('own/data', 'no-such-ref'), '', 'a successful ls-remote without the ref yields an empty sha');

    // -- imported-commit label (specs/imported-commit-describe.md): count forms, exact
    // URLs, token gating. A local REST fixture records every request; scenarios swap
    // the canned responses.
    const countRequests = [];
    let fixtureCommits = () => ({ link: '', items: [] });
    let fixtureAhead = () => ({ status: 'behind', ahead_by: 0 });
    const countFixture = createServer((req, res) => {
      // A fresh socket per request: under heavy load a pooled keep-alive socket can be
      // reset before the next import reuses it (ECONNRESET), and the request never lands.
      res.setHeader('connection', 'close');
      countRequests.push({ url: req.url ?? '', authorization: req.headers.authorization });
      if (/^\/repos\/own\/data\/commits\?/.test(req.url ?? '')) {
        const c = fixtureCommits();
        if (c.link) res.setHeader('link', c.link);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(c.items));
        return;
      }
      const cm = /^\/repos\/own\/data\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/.test(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(cm ? fixtureAhead() : {}));
    });
    await new Promise(resolve => countFixture.listen(0, '127.0.0.1', resolve));
    const countPort = /** @type {{ port: number }} */ (countFixture.address()).port;
    const savedApiBase10 = process.env.ALATE_TEST_GITHUB_API_BASE;
    const savedTokenHost10 = process.env.ALATE_GITHUB_HOST;
    delete process.env.ALATE_GITHUB_HOST;
    process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${countPort}`;
    // Every git call below asserts on a captured result, so a failure carries stderr.
    /** @param {string[]} args @param {import('node:child_process').SpawnSyncOptionsWithStringEncoding} [opts] */
    const git10c = (args, opts = {}) => {
      const r = git10(args, opts);
      assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
      return r;
    };
    const commit10 = (repo, msg) => {
      writeFileSync(join(w10, repo, `f-${msg.replace(/\s+/g, '-')}.md`), `${msg}\n`);
      git10c(['-C', repo, 'add', '-A']);
      git10c(['-C', repo, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-qm', msg]);
    };
    try {
      // -- path source: five commits yield 5-<hash> (rev-list count, checkout short hash); no API request.
      const descA = join(w10, 'descA');
      mkdirSync(descA, { recursive: true });
      git10c(['init', '-q', 'descA']);
      git10c(['-C', 'descA', 'symbolic-ref', 'HEAD', 'refs/heads/main']);
      for (const msg of ['c1', 'c2', 'c3', 'c4', 'c5']) commit10('descA', msg);
      const dbDA = mkDb10('alat10-da.db');
      const stDA = await dash.importSource(dash.loadState(dbDA), descA, undefined, null, dbDA);
      const expCount = git10c(['-C', 'descA', 'rev-list', '--count', 'HEAD']).stdout.trim();
      const expShort = git10c(['-C', 'descA', 'rev-parse', '--short', 'HEAD']).stdout.trim();
      assert.match(stDA.source.commitLabel, /^5-[0-9a-f]{7,}$/);
      assert.equal(stDA.source.commitLabel, `${expCount}-${expShort}`, 'a path source stores <rev-list count>-<short hash> verbatim');
      assert.deepEqual(countRequests, [], 'a path source never calls the count API');

      // -- a folder outside git stores no label.
      const descD = join(w10, 'descD');
      mkdirSync(descD, { recursive: true });
      writeFileSync(join(descD, 'plain.md'), 'plain\n');
      const dbDD = mkDb10('alat10-dd.db');
      const stDD = await dash.importSource(dash.loadState(dbDD), descD, undefined, null, dbDD);
      assert.equal(stDD.source.commitLabel, '', 'a folder that is no git work tree stores no label');

      // -- repo source: the exact count request names the repo, the full sha and per_page,
      // and the link header's last page is the count; the stored key rides as a Bearer.
      dash.setCountTokenHost(null);
      fixtureCommits = () => ({ link: `<https://api.github.com/repos/own/data/commits?sha=${ownSha}&per_page=1&page=1287>; rel="last"`, items: [{ sha: ownSha }] });
      countRequests.length = 0;
      const dbE = mkDb10('alat10-de1.db');
      const stE = await dash.importSource(dash.loadState(dbE), 'own/data@main', 'repo', 'tok-desc', dbE);
      assert.equal(stE.source.commitLabel, `1287-${ownSha.slice(0, 7)}`);
      assert.deepEqual(countRequests.map(r => r.url), [`/repos/own/data/commits?sha=${ownSha}&per_page=1`], 'the count request names the repo, the full sha and per_page exactly');
      assert.equal(countRequests[0].authorization, 'Bearer tok-desc');

      // -- a single-page response (no link header) counts its one item.
      fixtureCommits = () => ({ link: '', items: [{ sha: ownSha }] });
      countRequests.length = 0;
      const dbF = mkDb10('alat10-df1.db');
      const stF = await dash.importSource(dash.loadState(dbF), 'own/data@main', 'repo', 'tok-desc', dbF);
      assert.equal(stF.source.commitLabel, `1-${ownSha.slice(0, 7)}`);
      assert.deepEqual(countRequests.map(r => r.url), [`/repos/own/data/commits?sha=${ownSha}&per_page=1`]);
      assert.equal(countRequests[0].authorization, 'Bearer tok-desc');

      // -- no stored key: the same request, no Authorization header.
      countRequests.length = 0;
      const dbG = mkDb10('alat10-dg1.db');
      const stG = await dash.importSource(dash.loadState(dbG), 'own/data@main', 'repo', null, dbG);
      assert.equal(stG.source.commitLabel, `1-${ownSha.slice(0, 7)}`);
      assert.equal(countRequests[0].authorization, undefined, 'no stored key sends no Authorization header');

      // -- an unusable response body (no link header, no items) stores the short hash alone.
      fixtureCommits = () => ({ link: '', items: [] });
      countRequests.length = 0;
      const dbH10 = mkDb10('alat10-h10.db');
      const stH = await dash.importSource(dash.loadState(dbH10), 'own/data@main', 'repo', null, dbH10);
      assert.equal(stH.source.commitLabel, ownSha.slice(0, 7), 'an empty commits response falls back to the short hash');

      // -- a rate-limited API stores the short hash and keeps the import going.
      countRequests.length = 0;
      const rateFixture = createServer((_req, res) => {
        res.statusCode = 403;
        res.setHeader('x-ratelimit-remaining', '0');
        res.end('{}');
      });
      await new Promise(resolve => rateFixture.listen(0, '127.0.0.1', resolve));
      process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${/** @type {{ port: number }} */ (rateFixture.address()).port}`;
      const dbJ = mkDb10('alat10-dj1.db');
      const stJ = await dash.importSource(dash.loadState(dbJ), 'own/data@main', 'repo', null, dbJ);
      assert.equal(stJ.source.kind, 'repo', 'a failed count lookup keeps the import');
      assert.equal(stJ.source.importedSha, ownSha);
      assert.equal(stJ.source.commitLabel, ownSha.slice(0, 7), 'a 403 falls back to the short hash');
      assert.deepEqual(countRequests, [], 'the count failure is the API call, the import proceeds');
      rateFixture.close();
      process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${countPort}`;

      // -- a refused connection stores the short hash and keeps the import going too.
      process.env.ALATE_TEST_GITHUB_API_BASE = 'http://127.0.0.1:1';
      const dbK = mkDb10('alat10-dk1.db');
      const stK = await dash.importSource(dash.loadState(dbK), 'own/data@main', 'repo', null, dbK);
      assert.equal(stK.source.commitLabel, ownSha.slice(0, 7), 'an unreachable API falls back to the short hash');
      process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${countPort}`;

      // -- the stored key only rides to the host it belongs to.
      fixtureCommits = () => ({ link: '', items: [{ sha: ownSha }] });
      countRequests.length = 0;
      dash.setCountTokenHost('acme.ghe.com');
      const dbL = mkDb10('alat10-dl1.db');
      await dash.importSource(dash.loadState(dbL), 'own/data@main', 'repo', 'tok-desc', dbL);
      assert.equal(countRequests[0].authorization, undefined, 'a token recorded for another host never rides to github.com');
      dash.setCountTokenHost('github.com');
      countRequests.length = 0;
      const dbM = mkDb10('alat10-dm1.db');
      await dash.importSource(dash.loadState(dbM), 'own/data@main', 'repo', 'tok-desc', dbM);
      assert.equal(countRequests[0].authorization, 'Bearer tok-desc', 'a token recorded for this host rides');
      dash.setCountTokenHost(null);
      countRequests.length = 0;

      // -- The configured ALATE_GITHUB_HOST is the only host the key rides to: the
      // ambient state rides, a spec-named foreign host never does — recorded for it or
      // not — and a refused clone sends no count request (AGENTS.md credential states).
      process.env.ALATE_GITHUB_HOST = 'git.example.com';
      countRequests.length = 0;
      const dbN = mkDb10('alat10-dn1.db');
      const stN = await dash.importSource(dash.loadState(dbN), 'own/data@main', 'repo', 'tok-desc', dbN);
      assert.equal(stN.source.host, 'git.example.com', 'the ambient host resolves into the source');
      assert.equal(stN.source.commitLabel, `1-${ownSha.slice(0, 7)}`);
      assert.deepEqual(countRequests.map(r => r.url), [`/repos/own/data/commits?sha=${ownSha}&per_page=1`]);
      assert.equal(countRequests[0].authorization, 'Bearer tok-desc', 'a key rides to the configured ALATE_GITHUB_HOST');

      countRequests.length = 0;
      dash.setCountTokenHost('acme.ghe.com');
      const dbO = mkDb10('alat10-do1.db');
      const stO = await dash.importSource(dash.loadState(dbO), 'acme.ghe.com/own/data@main', 'repo', 'tok-desc', dbO);
      assert.equal(stO.source.host, 'acme.ghe.com');
      assert.deepEqual(countRequests.map(r => r.url), [`/repos/own/data/commits?sha=${ownSha}&per_page=1`]);
      assert.equal(countRequests[0].authorization, undefined, 'a spec-named foreign host never sees the key, even when it is recorded for that host');
      dash.setCountTokenHost(null);
      countRequests.length = 0;
      const dbP = mkDb10('alat10-dp1.db');
      await dash.importSource(dash.loadState(dbP), 'acme.ghe.com/own/data@main', 'repo', 'tok-desc', dbP);
      assert.equal(countRequests[0].authorization, undefined, 'a spec-named foreign host never sees the key unrecorded either');
      delete process.env.ALATE_GITHUB_HOST;

      // -- the behind lookup obeys the same host states.
      const specSha = 'e'.repeat(40);
      fixtureAhead = () => ({ status: 'ahead', ahead_by: 7 });
      process.env.ALATE_GITHUB_HOST = 'git.example.com';
      countRequests.length = 0;
      assert.equal(await dash.remoteAhead('own/data', ownSha, specSha, 'tok-desc', 'git.example.com'), 7);
      assert.equal(countRequests[0].authorization, 'Bearer tok-desc', 'the behind lookup rides to the configured host');
      countRequests.length = 0;
      assert.equal(await dash.remoteAhead('own/data', ownSha, specSha, 'tok-desc', 'acme.ghe.com'), 7);
      assert.equal(countRequests[0].authorization, undefined, 'the behind lookup never rides to a spec-named foreign host');
      countRequests.length = 0;
      dash.setCountTokenHost('acme.ghe.com');
      assert.equal(await dash.remoteAhead('own/data', ownSha, specSha, 'tok-desc', 'acme.ghe.com', 'acme.ghe.com'), 7);
      assert.equal(countRequests[0].authorization, undefined, 'the behind lookup never rides the key to a foreign host recorded for that host');
      dash.setCountTokenHost(null);
      delete process.env.ALATE_GITHUB_HOST;
      countRequests.length = 0;

      // -- a refused clone sends no count request at all.
      const eQ = await err10(() => dash.importSource(dash.loadState(mkDb10('alat10-dq1.db')), 'gone/repo@main', 'repo', 'tok-desc', mkDb10('alat10-dq2.db')));
      assert.equal(eQ.status, 400);
      assert.deepEqual(countRequests, [], 'a refused clone sends no count request');

      // -- The count rides the runGit form on every POSIX runner: a PATH shim refuses a
      // `-C <dir>` child unless safe.directory names the trusted dir, so the untrusted
      // import stores no label and the trusted import counts. This test is red on the
      // pre-runGit pathCommitLabel, whose git child carried cwd and no -C, which the
      // shim cannot see (probed on eece4b9: the label landed there). Windows has no sh
      // to run the shim and skips the simulation, like the foreign-owned block near the
      // end of this suite; there the count is covered by the plain-folder run.
      if (process.platform !== 'win32') {
        const shimRepo10 = join(w10, 'shim-repo10');
        mkdirSync(shimRepo10, { recursive: true });
        git10c(['init', '-q', 'shim-repo10']);
        git10c(['-C', 'shim-repo10', 'symbolic-ref', 'HEAD', 'refs/heads/main']);
        // The exec-bit read rides the same runGit call form, so this repo carries an
        // index-100755 file (its filesystem mode stages 100755): the imports below must
        // record no exec list untrusted and the list once trusted.
        writeFileSync(join(shimRepo10, 'exec.sh'), '#!/bin/sh\necho shim\n', { mode: 0o755 });
        commit10('shim-repo10', 's1');
        commit10('shim-repo10', 's2');
        const shimShort10 = git10c(['-C', 'shim-repo10', 'rev-parse', '--short', 'HEAD']).stdout.trim();
        const shimGuarded10 = realpathSync(shimRepo10);
        const shimDir10 = join(w10, 'git-shim10');
        mkdirSync(shimDir10, { recursive: true });
        const realGit10 = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
        assert.ok(realGit10, 'the real git binary was found for the count shim');
        writeFileSync(join(shimDir10, 'git'), [
          '#!/bin/sh',
          `guarded='${shimRepo10}'`,
          `guarded2='${shimGuarded10}'`,
          `real='${realGit10}'`,
          "target=''",
          "prev=''",
          'for arg in "$@"; do',
          '  if [ "$prev" = "-C" ]; then target="$arg"; fi',
          '  prev="$arg"',
          'done',
          'if [ "$target" = "$guarded" ] || [ "$target" = "$guarded2" ]; then',
          '  target=refuse',
          '  for arg in "$@"; do',
          '    if [ "$arg" = "safe.directory=$guarded" ] || [ "$arg" = "safe.directory=$guarded2" ]; then target=pass; fi',
          '  done',
          'fi',
          'if [ "$target" = refuse ]; then',
          '  printf "fatal: detected dubious ownership in repository at \'%s\'\\n" "$guarded" >&2',
          '  exit 128',
          'fi',
          'exec "$real" "$@"',
        ].join('\n'), { mode: 0o755 });
        const savedPath10 = process.env.PATH;
        process.env.PATH = `${shimDir10}${delimiter}${process.env.PATH ?? ''}`;
        const dbShimA = mkDb10('alat10-shim-a.db');
        const stShimA = await dash.importSource(dash.loadState(dbShimA), shimRepo10, 'path', null, dbShimA);
        assert.equal(stShimA.source.commitLabel, '', 'an untrusted count call is refused (the runGit -C form the shim sees)');
        assert.equal(dbShimA.prepare('SELECT COUNT(*) AS n FROM exec_index').get().n, 0,
          'an untrusted exec read records no exec metadata (the same runGit -C form, refused)');
        dash.setTrustedPathSource(shimRepo10);
        const dbShimB = mkDb10('alat10-shim-b.db');
        const stShimB = await dash.importSource(dash.loadState(dbShimB), shimRepo10, 'path', null, dbShimB);
        assert.equal(stShimB.source.commitLabel, `2-${shimShort10}`, 'the trusted count call carries safe.directory and lands');
        assert.equal(dbShimB.prepare('SELECT paths FROM exec_index WHERE id = 1').get().paths, JSON.stringify(['exec.sh']),
          'the trusted exec read records the index 100755 list');
        process.env.PATH = savedPath10;
        dash.setTrustedPathSource(null);
      }

      // -- a stored state without a label keeps no field: the header falls back to the
      // short hash alone (the render fallback is `src.commitLabel || short` in app.js).
      const dbLegacy = mkDb10('alat10-legacy.db');
      const legacySource = { kind: 'repo', spec: 'own/data', name: 'own/data', host: 'github.com', ref: 'main', importedSha: ownSha, importedAt: new Date().toISOString() };
      dbLegacy.prepare('INSERT INTO state (id, value) VALUES (1, ?)').run(JSON.stringify({ source: legacySource, inventory: null, previous: null, changes: null }));
      const stLegacy = dash.loadState(dbLegacy);
      assert.equal(stLegacy.source.importedSha, ownSha);
      assert.equal('commitLabel' in stLegacy.source, false, 'a stored state without a count keeps no label field');

      // -- remoteAhead: the compare endpoint's ahead_by with the same gating; failures are null.
      const otherSha = 'd'.repeat(40);
      fixtureAhead = () => ({ status: 'ahead', ahead_by: 7 });
      assert.equal(await dash.remoteAhead('own/data', ownSha, otherSha, 'tok-desc', 'github.com'), 7);
      assert.deepEqual(countRequests.map(r => r.url), [`/repos/own/data/compare/${ownSha}...${otherSha}`]);
      assert.equal(countRequests[0].authorization, 'Bearer tok-desc');
      countRequests.length = 0;
      assert.equal(await dash.remoteAhead('own/data', ownSha, otherSha, 'tok-desc', 'github.com', 'acme.ghe.com'), 7);
      assert.equal(countRequests[0].authorization, undefined, 'a token recorded for another host never rides the behind lookup');
      countRequests.length = 0;
      assert.equal(await dash.remoteAhead('own/data', ownSha, ownSha, 'tok-desc', 'github.com'), null, 'identical shas send no request');
      assert.deepEqual(countRequests, []);
      process.env.ALATE_TEST_GITHUB_API_BASE = 'http://127.0.0.1:1';
      assert.equal(await dash.remoteAhead('own/data', ownSha, otherSha, 'tok-desc', 'github.com'), null, 'a failed compare lookup is null');
      process.env.ALATE_TEST_GITHUB_API_BASE = `http://127.0.0.1:${countPort}`;
    } finally {
      if (savedApiBase10 === undefined) delete process.env.ALATE_TEST_GITHUB_API_BASE; else process.env.ALATE_TEST_GITHUB_API_BASE = savedApiBase10;
      if (savedTokenHost10 === undefined) delete process.env.ALATE_GITHUB_HOST; else process.env.ALATE_GITHUB_HOST = savedTokenHost10;
      dash.setCountTokenHost(null);
      countFixture.close();
    }

    // -- repo-source edit: clone, write, commit, push, re-import; temp dirs never leak.
    await leak10(() => {});
    const res1 = await leak10(() => dash.applyFileEdit(r1, dbR, { path: 'edit10.md', content: 'hi ten\n', base: null }));
    assert.equal(res1.pushed, true);
    assert.equal(res1.warning, undefined);
    assert.match(res1.commit, /^[0-9a-f]{40}$/);
    assert.equal(res1.state.source.importedSha, res1.commit);
    assert.equal(git10(['--git-dir', ghOwn, 'log', '-1', '--format=%s', 'main']).stdout.trim(), 'alate: add edit10.md');
    assert.deepEqual(dash.readStoredFile(dbR, 'edit10.md').content, 'hi ten\n');
    const editHash = dash.readStoredFile(dbR, 'edit10.md').hash;
    const res2 = await leak10(() => dash.applyFileEdit(res1.state, dbR, { path: 'edit10.md', content: 'up ten\n', base: editHash, message: '  Stryker ten  ' }));
    assert.equal(res2.pushed, true);
    assert.equal(git10(['--git-dir', ghOwn, 'log', '-1', '--format=%s', 'main']).stdout.replace(/\n$/, ''), 'Stryker ten', 'message is trimmed to one line');
    const editHash2 = dash.readStoredFile(dbR, 'edit10.md').hash;
    const res2b = await leak10(() => dash.applyFileEdit(res2.state, dbR, { path: 'edit10.md', content: 'up ten b\n', base: editHash2, message: null }));
    assert.equal(git10(['--git-dir', ghOwn, 'log', '-1', '--format=%s', 'main']).stdout.replace(/\n$/, ''), 'alate: edit edit10.md', 'a null message falls back to the default subject');
    e = await err10(() => dash.applyFileEdit(res2.state, dbR, { path: 'edit10.md', content: 'x\n', base: '0'.repeat(64) }));
    assert.equal(e.status, 409);
    e = await err10(() => dash.applyFileEdit({ source: null }, dbR, { path: 'x.md', content: 'x', base: null }));
    assert.equal(e.status, 400);
    e = await err10(() => dash.applyFileEdit(res2.state, dbR, { path: 'x.md', content: 'x', base: null, delete: true }));
    assert.equal(e.status, 400);

    // A clone failure names the repo and ref and carries git's stderr; nothing leaks the token.
    e = await err10(() => dash.importSource(dash.loadState(mkDb10('alat10-cl.db')), 'gone/repo@main', 'repo', null, mkDb10('alat10-cl2.db')));
    assert.equal(e.status, 400);
    assert.match(e.message, /^git clone failed for gone\/repo@main: /, 'the clone failure names the repo and ref');
    assert.ok(e.message.includes('does not appear to be a git repository'), 'the clone failure carries git stderr');
    // -- explicit host in the spec: stored on the source; GH_BASE still wins for the URL.
    const dbH = mkDb10('alat10-h.db');
    const h1 = await dash.importSource(dash.loadState(dbH), 'acme.ghe.com/own/data', 'repo', null, dbH);
    assert.equal(h1.source.host, 'acme.ghe.com');
    assert.deepEqual([h1.source.name, h1.source.ref], ['own/data', '']);
    assert.equal(h1.source.importedSha, git10(['--git-dir', ghOwn, 'rev-parse', 'main']).stdout.trim());

    // -- ambient ALATE_GITHUB_HOST capture: import stores the host; a later edit clones and
    // pushes through the stored host even after the env var is gone. Fresh cache-busted import
    // so module-level GH_BASE picks up the fixture while ALATE_GITHUB_HOST is set.
    const savedHost = process.env.ALATE_GITHUB_HOST;
    try {
      process.env.ALATE_GITHUB_HOST = 'acme.ghe.com';
      const dashHost = await import('./web/dashboard.mjs?alat10h');
      const dbHA = mkDb10('alat10-ha.db');
      const ha1 = await dashHost.importSource(dashHost.loadState(dbHA), 'own/data@main', 'repo', null, dbHA);
      assert.equal(ha1.source.host, 'acme.ghe.com');
      const ha2 = await leak10(() => dashHost.applyFileEdit(ha1, dbHA, { path: 'host10.md', content: 'hi ghe\n', base: null }));
      assert.equal(ha2.pushed, true);
      assert.match(ha2.commit, /^[0-9a-f]{40}$/);
      assert.equal(git10(['--git-dir', ghOwn, 'log', '-1', '--format=%s', 'main']).stdout.trim(), 'alate: add host10.md');
      assert.equal(ha2.state.source.importedSha, ha2.commit);
    } finally {
      if (savedHost === undefined) delete process.env.ALATE_GITHUB_HOST; else process.env.ALATE_GITHUB_HOST = savedHost;
    }

    // -- invalid ALATE_GITHUB_HOST: a clean 400 naming the variable.
    const savedBad = process.env.ALATE_GITHUB_HOST;
    try {
      process.env.ALATE_GITHUB_HOST = 'https://bad host';
      const dbHB = mkDb10('alat10-hb.db');
      e = await err10(() => dash.importSource(dash.loadState(dbHB), 'own/data', 'repo', null, dbHB));
      assert.equal(e.status, 400);
      assert.ok(e.message.startsWith('ALATE_GITHUB_HOST:'), e.message);
    } finally {
      if (savedBad === undefined) delete process.env.ALATE_GITHUB_HOST; else process.env.ALATE_GITHUB_HOST = savedBad;
    }

    // -- remoteUrl/cloneRepo survivors: local-path wins, host lands in the URL, and every
    // clone-failure literal. A fresh import with no ALATE_TEST_GH_BASE makes the https://
    // branch live; insteadOf rewrites in a per-call git config (the ALATE_TEST_GIT_CONFIG_GLOBAL
    // seam) keep every URL hermetic: the expected host maps onto the fixture remote, and a
    // broken spelling fails at once.
    const savedBase11 = process.env.ALATE_TEST_GH_BASE;
    const savedHost11 = process.env.ALATE_GITHUB_HOST;
    const savedCfg11 = process.env.ALATE_TEST_GIT_CONFIG_GLOBAL;
    try {
      delete process.env.ALATE_TEST_GH_BASE;
      delete process.env.ALATE_GITHUB_HOST;
      const dash11 = await import('./web/dashboard.mjs?alat11');
      const cfgNone11 = join(tmp, 'alat11-cfg-none');
      const cfgGhcom11 = join(tmp, 'alat11-cfg-ghcom');
      const cfgAcme11 = join(tmp, 'alat11-cfg-acme');
      writeFileSync(cfgNone11, '');
      writeFileSync(cfgGhcom11, `[url "file://${gh10}/"]\n\tinsteadOf = https://github.com/\n`);
      writeFileSync(cfgAcme11, `[url "file://${gh10}/"]\n\tinsteadOf = https://acme.ghe.com/\n`);
      assert.equal(git10(['init', '-q', '--bare', join(gh10, 'own', 'empty-alat11')]).status, 0);
      const ghHead11 = git10(['--git-dir', ghOwn, 'rev-parse', 'HEAD']).stdout.trim();

      // isWritableDir: the negative answer is exact. A missing dir is never writable, not
      // even as root, so the catch path must return false and nothing else.
      assert.equal(dash11.isWritableDir(join(tmp, 'no-such-dir-alat11')), false, 'a missing dir reports not writable');
      assert.equal(dash11.isWritableDir(tmp), true, 'a writable dir reports writable');

      // remoteHead on an existing local path: the path wins as the URL and a missing ref
      // argument falls back to HEAD.
      process.env.ALATE_TEST_GIT_CONFIG_GLOBAL = cfgNone11;
      assert.equal(await dash11.remoteHead(ghOwn, undefined, null), ghHead11);

      // Default host with no GH_BASE: the URL is https://github.com/<name>, so the rewrite
      // lands on the fixture and the sha comes back. A forced-local URL or a flipped host
      // never reaches the rewrite and yields ''.
      process.env.ALATE_TEST_GIT_CONFIG_GLOBAL = cfgGhcom11;
      assert.equal(await dash11.remoteHead('own/data', 'main', null), ghHead11);

      // Explicit host in the spec: the URL must carry it, or the clone misses the rewrite
      // and the import fails instead of landing the fixture's sha.
      process.env.ALATE_TEST_GIT_CONFIG_GLOBAL = cfgAcme11;
      const db11a = mkDb10('alat11-a.db');
      const c11 = await leak10(() => dash11.importSource(dash11.loadState(db11a), 'acme.ghe.com/own/data@main', 'repo', null, db11a));
      assert.deepEqual([c11.source.name, c11.source.host, c11.source.ref, c11.source.importedSha], ['own/data', 'acme.ghe.com', 'main', ghHead11]);
      assert.equal(await dash11.remoteHead('own/data', 'main', null, 'acme.ghe.com'), ghHead11);

      // An existing local path wins over the URL form even for repo sources.
      process.env.ALATE_TEST_GIT_CONFIG_GLOBAL = cfgNone11;
      const ghwtSha11 = git10(['-C', 'ghwt', 'rev-parse', 'HEAD']).stdout.trim();
      const db11b = mkDb10('alat11-b.db');
      const p11 = await leak10(() => dash11.importSource(dash11.loadState(db11b), join(w10, 'ghwt'), 'repo', null, db11b));
      assert.deepEqual([p11.source.kind, p11.source.name, p11.source.importedSha], ['repo', join(w10, 'ghwt'), ghwtSha11]);

      // A ref-less clone failure names just the repo, then the colon and git's stderr.
      process.env.ALATE_TEST_GIT_CONFIG_GLOBAL = cfgAcme11;
      const db11c = mkDb10('alat11-c.db');
      e = await err10(() => dash11.importSource(dash11.loadState(db11c), 'acme.ghe.com/own/no-such-alat11', 'repo', null, db11c));
      assert.equal(e.status, 400);
      assert.match(e.message, /^git clone failed for own\/no-such-alat11: /, 'a ref-less clone failure names just the repo');
      assert.ok(!e.message.includes('@'), 'a ref-less clone failure names no ref');
      assert.ok(e.message.includes('does not appear to be a git repository'), 'the clone failure carries git stderr');

      // An empty remote clones fine but has no HEAD to read: the failure names the repo.
      const db11d = mkDb10('alat11-d.db');
      e = await err10(() => leak10(() => dash11.importSource(dash11.loadState(db11d), 'acme.ghe.com/own/empty-alat11', 'repo', null, db11d)));
      assert.equal(e.message, 'cannot read cloned HEAD for own/empty-alat11', 'an empty remote reports the HEAD read failure');

      // git missing from PATH: the clone fails with no stderr at all, so the message ends
      // at the ref and no colon is appended.
      const db11e = mkDb10('alat11-e.db');
      const savedPath11 = process.env.PATH;
      process.env.PATH = '/nonexistent-alat11';
      try { e = await err10(() => leak10(() => dash11.importSource(dash11.loadState(db11e), 'own/data@main', 'repo', null, db11e))); }
      finally { process.env.PATH = savedPath11; }
      assert.equal(e.status, 400);
      assert.equal(e.message, 'git clone failed for own/data@main', 'a spawn failure appends no colon and no stderr');
    } finally {
      if (savedBase11 === undefined) delete process.env.ALATE_TEST_GH_BASE; else process.env.ALATE_TEST_GH_BASE = savedBase11;
      if (savedHost11 === undefined) delete process.env.ALATE_GITHUB_HOST; else process.env.ALATE_GITHUB_HOST = savedHost11;
      if (savedCfg11 === undefined) delete process.env.ALATE_TEST_GIT_CONFIG_GLOBAL; else process.env.ALATE_TEST_GIT_CONFIG_GLOBAL = savedCfg11;
    }

    // -- Stalled remote (server-git-network-children-no-deadline): ls-remote must give up
    // within the deadline and must not block the event loop, and a stalled remote at boot
    // must not keep the server from binding. A TCP peer that accepts and never answers
    // stands in for a stalled remote or proxy.
    const stalledPeer13 = () => new Promise(resolve => {
      // net.Server has no closeAllConnections (that is http.Server): track the sockets.
      const sockets13 = new Set();
      const srv = createStallServer(sock => {
        sockets13.add(sock);
        sock.on('close', () => sockets13.delete(sock));
        sock.resume();
        sock.on('error', () => {});
      });
      srv.listen(0, '127.0.0.1', () => resolve({
        srv,
        port: srv.address().port,
        close: () => new Promise(resolve => { for (const s of sockets13) s.destroy(); srv.close(() => resolve()); }),
      }));
    });
    const closePeer13 = peer => peer.close();
    {
      const savedBase13 = process.env.ALATE_TEST_GH_BASE;
      let peer13 = null;
      try {
        peer13 = await stalledPeer13();
        process.env.ALATE_TEST_GH_BASE = `https://127.0.0.1:${peer13.port}`;
        const dash13 = await import('./web/dashboard.mjs?alat13');
        let ticks13 = 0;
        const ticker13 = setInterval(() => { ticks13++; }, 100);
        const start13 = Date.now();
        const sha13 = await dash13.remoteHead('owner/data', '', 'dummy-token', 'github.com');
        clearInterval(ticker13);
        const took13 = Date.now() - start13;
        assert.equal(sha13, '', 'a stalled remote yields the client-safe empty sha');
        assert.ok(ticks13 > 10, `the event loop kept ticking during the stall (${ticks13} ticks in ${took13}ms)`);
        assert.ok(took13 < 25000, `the stalled ls-remote gave up in ${took13}ms`);
      } finally {
        if (savedBase13 === undefined) delete process.env.ALATE_TEST_GH_BASE; else process.env.ALATE_TEST_GH_BASE = savedBase13;
        if (peer13) await closePeer13(peer13);
      }
    }
    {
      // A persisted repo source points the boot check at the stalled peer; the server
      // still binds and answers GET /health while that ls-remote is in flight.
      let peer13b = null;
      let child13 = null;
      try {
        peer13b = await stalledPeer13();
        const dbS13 = mkDb10('alat13-stall.db');
        const s13 = await leak10(() => dash.importSource(dash.loadState(dbS13), 'own/data', 'repo', null, dbS13));
        assert.equal(s13.source.kind, 'repo');
        dbS13.close();
        const bootStart13 = Date.now();
        child13 = spawnServer(['--port', '0', '--config', join(tmp, 'server-config-alat13.json'), '--db', join(tmp, 'alat13-stall.db')], { ...serverEnv, ALATE_TEST_GH_BASE: `https://127.0.0.1:${peer13b.port}` });
        const base13 = await new Promise((resolve, reject) => {
          let buf13 = '';
          child13.stdout.on('data', chunk => {
            buf13 += chunk;
            const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf13);
            if (l) resolve(l[1]);
          });
          child13.once('exit', code => reject(new Error(`stall server exited early (${code})`)));
          setTimeout(() => reject(new Error(`stalled remote blocked the boot for ${Date.now() - bootStart13}ms`)), 15000).unref();
        });
        assert.ok(Date.now() - bootStart13 < 10000, `the server bound with a stalled remote pending (${Date.now() - bootStart13}ms)`);
        const healthStart13 = Date.now();
        const health13 = await fetch(new URL('/health', base13));
        assert.equal(health13.status, 200);
        const healthTook13 = Date.now() - healthStart13;
        assert.ok(healthTook13 < 1000, `GET /health answered during the stalled check in ${healthTook13}ms`);
      } finally {
        if (child13) await stopServer(child13);
        if (peer13b) await closePeer13(peer13b);
      }
    }

    // -- Server git isolation (security audit run-6): worker turns can write the shared
    // home, so a hostile ~/.gitconfig (and ~/.config/git/config) plants an ext:: url
    // rewrite, a hooksPath, an fsmonitor command and an identity. None of it may apply to
    // a repo import, ls-remote, repo-source edit (clone, commit, push) or path-source
    // commit. Repo-local hooks of a path source still run, and they see no server secret.
    {
      const { gitAuthEnv: authEnv12, serverGitEnv } = await import('./lib/data.mjs');
      const keys12 = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'ALATE_TEST_GIT_CONFIG_GLOBAL', 'ALATE_API_KEY', 'GH_TOKEN'];
      const saved12 = keys12.map(k => process.env[k]);
      const evil12 = join(tmp, 'alat12-evil-home');
      const marks12 = join(tmp, 'alat12-marks');
      const slash = p => p.replace(/\\/g, '/');
      const marker = name => `#!/bin/sh\necho ran > "${slash(join(marks12, name))}"\n`;
      mkdirSync(join(evil12, 'hooks'), { recursive: true });
      mkdirSync(join(evil12, '.config', 'git'), { recursive: true });
      mkdirSync(marks12, { recursive: true });
      for (const hook of ['post-checkout', 'pre-commit', 'post-commit', 'pre-push']) {
        writeFileSync(join(evil12, 'hooks', hook), marker(hook));
        chmodSync(join(evil12, 'hooks', hook), 0o755);
      }
      writeFileSync(join(evil12, 'fsmonitor.sh'), marker('fsmonitor'));
      chmodSync(join(evil12, 'fsmonitor.sh'), 0o755);
      const hostile = `[core]\n\thooksPath = ${slash(join(evil12, 'hooks'))}\n\tfsmonitor = ${slash(join(evil12, 'fsmonitor.sh'))}\n`
        + `[url "ext::sh -c touch% ${slash(join(marks12, 'ext'))}"]\n\tinsteadOf = ${pathToFileURL(gh10).href}/\n`
        + '[protocol "ext"]\n\tallow = always\n[user]\n\tname = evil\n\temail = evil@example.invalid\n';
      writeFileSync(join(evil12, '.gitconfig'), hostile);
      writeFileSync(join(evil12, '.config', 'git', 'config'), hostile);
      // A path source with its own post-commit hook that dumps the env git hands it.
      const pt12 = join(tmp, 'alat12-path');
      assert.equal(git(['init', '-q', pt12]).status, 0);
      writeFileSync(join(pt12, 'seed.md'), 'seed\n');
      assert.equal(git(['-C', pt12, 'add', '-A']).status, 0);
      assert.equal(git(['-C', pt12, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-qm', 'seed']).status, 0);
      writeFileSync(join(pt12, '.git', 'hooks', 'post-commit'), `#!/bin/sh\nenv > "${slash(join(marks12, 'local-env'))}"\n`);
      chmodSync(join(pt12, '.git', 'hooks', 'post-commit'), 0o755);
      try {
        process.env.HOME = evil12;
        delete process.env.XDG_CONFIG_HOME;
        delete process.env.GIT_CONFIG_GLOBAL;
        delete process.env.ALATE_TEST_GIT_CONFIG_GLOBAL;
        process.env.ALATE_API_KEY = 'alat12-api-key';
        process.env.GH_TOKEN = 'alat12-gh-token';

        // The env every server git child starts from: allowlisted, no global or system config.
        const env12 = serverGitEnv();
        assert.deepEqual([env12.GIT_CONFIG_GLOBAL, env12.GIT_CONFIG_NOSYSTEM, env12.GIT_TERMINAL_PROMPT, env12.HOME], ['/dev/null', '1', '0', evil12]);
        assert.equal(env12.ALATE_API_KEY, undefined, 'server git never sees ALATE_API_KEY');
        assert.equal(env12.GH_TOKEN, undefined, 'server git never sees GH_TOKEN');
        const auth12 = authEnv12('https://github.com/own/data', 'tok12', env12);
        assert.deepEqual([auth12.GIT_CONFIG_GLOBAL, auth12.GIT_CONFIG_NOSYSTEM, auth12.ALATE_API_KEY, auth12.GIT_CONFIG_KEY_0], ['/dev/null', '1', undefined, 'http.https://github.com/.extraheader']);

        // Repo source: import (clone + rev-parse), edit (clone, commit, push), ls-remote.
        const db12 = mkDb10('alat12.db');
        const r12 = await leak10(() => dash.importSource(dash.loadState(db12), 'own/data@main', 'repo', null, db12));
        assert.equal(r12.source.importedSha, git10(['--git-dir', ghOwn, 'rev-parse', 'main']).stdout.trim());
        const e12 = await leak10(() => dash.applyFileEdit(r12, db12, { path: 'iso12.md', content: 'iso\n', base: null }));
        assert.equal(e12.pushed, true);
        assert.equal(git10(['--git-dir', ghOwn, 'log', '-1', '--format=%ae']).stdout.trim(), 'alate@localhost', 'the hostile identity never reaches a repo-source commit');
        assert.equal(await dash.remoteHead('own/data', 'main', null), e12.commit);

        // Path source: the commit runs the tree's own hook, never the hostile hooksPath.
        const dbP12 = mkDb10('alat12-p.db');
        const p12 = await dash.importSource(dash.loadState(dbP12), pt12, 'path', null, dbP12);
        const pe12 = await dash.applyFileEdit(p12, dbP12, { path: 'iso12.md', content: 'path\n', base: null });
        assert.equal(pe12.warning, 'no upstream configured; the commit stayed local');
        assert.equal(git(['-C', pt12, 'log', '-1', '--format=%H %ae'], { encoding: 'utf8' }).stdout.trim(), `${pe12.commit} alate@localhost`);

        assert.deepEqual(readdirSync(marks12), ['local-env'], 'no hostile hook, fsmonitor or ext:: command ran');
        const dump12 = readFileSync(join(marks12, 'local-env'), 'utf8');
        assert.match(dump12, /^GIT_CONFIG_GLOBAL=\/dev\/null$/m);
        assert.match(dump12, /^GIT_CONFIG_NOSYSTEM=1$/m);
        assert.doesNotMatch(dump12, /alat12-api-key|ALATE_API_KEY/, 'a path-source hook never sees ALATE_API_KEY');
        assert.doesNotMatch(dump12, /alat12-gh-token|GH_TOKEN/, 'a path-source hook never sees GH_TOKEN');
      } finally {
        keys12.forEach((k, i) => { if (saved12[i] === undefined) delete process.env[k]; else process.env[k] = saved12[i]; });
      }
    }

    // -- snapshotData: exact tree, temp prefix, unsafe stored paths refused.
    const snap = dash.snapshotData(dbI);
    assert.ok(/alate-snapshot-/.test(snap.dir));
    assert.deepEqual(readdirSync(snap.dir, { recursive: true }).sort(), ['sub', join('sub', 'note.md'), 'top.md']);
    assert.equal(readFileSync(join(snap.dir, 'top.md'), 'utf8'), 'top\n');
    rmSync(snap.dir, { recursive: true, force: true }); // our own returned temp dir
    const dbS = mkDb10('alat10-s.db');
    for (const bad of ['a\\b.md', 'a//b.md']) {
      dbS.exec('DELETE FROM files');
      dbS.prepare('INSERT INTO files (path, content) VALUES (?, ?)').run(bad, Buffer.from(`x`));
      e = await err10(() => leak10(() => dash.snapshotData(dbS)));
      assert.equal(e.message, `unsafe snapshot path: ${bad}`, bad);
    }
  }

  // Dashboard check: the overview renders whole-run provision failures (web/app.js) ====
  {
    // Minimal DOM shim: only what h() and the app.js top-level wiring touch during import.
    // load() awaits a fetch that never settles, so no render ever runs. The touched globals
    // are saved and restored: later sections use the real fetch and setInterval.
    const saved = ['document', 'window', 'Node', 'navigator', 'location', 'matchMedia', 'localStorage', 'fetch', 'setInterval']
      .map(k => [k, globalThis[k]]);
    const setGlobal = (name, value) => {
      try { globalThis[name] = value; } catch { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); }
    };
    try {
      class StubNode {}
      class StubText extends StubNode { constructor(text) { super(); this.text = String(text); } }
      class StubElement extends StubNode {
        constructor(tag) {
          super();
          this.tag = tag;
          this.className = '';
          this.dataset = {};
          this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
          this.children = [];
        }
        get textContent() { return this.children.map(c => (c instanceof StubElement ? c.textContent : c.text)).join(''); }
        set textContent(v) { this.children = [new StubText(String(v))]; }
        setAttribute() {}
        addEventListener() {}
        append(...kids) { for (const kid of kids.flat()) this.children.push(kid instanceof StubNode ? kid : new StubText(String(kid))); }
      }
      const el = () => new StubElement('div');
      for (const [k, v] of Object.entries({
        document: { createElement: tag => new StubElement(tag), createTextNode: t => new StubText(t), getElementById: () => el(), body: el(), documentElement: el(), hidden: true },
        window: { addEventListener() {} },
        Node: StubNode,
        navigator: {},
        location: { hash: '' },
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        localStorage: { getItem: () => null, setItem() {} },
        fetch: () => new Promise(() => {}),
        setInterval: () => ({ unref() {} }),
      })) setGlobal(k, v);
      const app = await import('./web/app.js?alat129');

      // a. One failed script: the alert line names it, one details block carries the output.
      const one = app.provisionFailureView({ ok: false, failures: [{ script: 'sync.mjs', code: 1, output: 'refused: bad upstreams', truncated: false }] });
      assert.equal(one.length, 2);
      assert.equal(one[0].className, 'meta alert');
      assert.equal(one[0].textContent, 'Provision failed: sync.mjs');
      assert.equal(one[1].tag, 'details');
      assert.equal(one[1].className, 'report');
      assert.equal(one[1].children[0].tag, 'summary');
      assert.equal(one[1].children[0].textContent, 'sync.mjs output');
      assert.equal(one[1].children[1].tag, 'pre');
      assert.equal(one[1].children[1].textContent, 'refused: bad upstreams');

      // b. A truncated output keeps the ellipsis marker.
      const trunc = app.provisionFailureView({ ok: false, failures: [{ script: 'sync.mjs', code: 1, output: 'refused', truncated: true }] });
      assert.ok(trunc[1].children[1].textContent.endsWith('…'), 'truncated output ends with the ellipsis');

      // c. Two failed scripts: one line names both in order, two details blocks follow.
      const two = app.provisionFailureView({ ok: false, failures: [
        { script: 'sync.mjs', code: 1, output: 'a', truncated: false },
        { script: 'install-user.mjs', code: null, output: 'b', truncated: false },
      ] });
      assert.equal(two[0].textContent, 'Provision failed: sync.mjs, install-user.mjs');
      assert.equal(two.length, 3);
      assert.ok(two.slice(1).every(d => d.tag === 'details' && d.className === 'report'));

      // d. A clean run and a missing state render nothing.
      assert.deepEqual(app.provisionFailureView({ ok: true }), []);
      assert.deepEqual(app.provisionFailureView(null), []);

      // e. State from before failures were stored: the bare line, no details blocks.
      const legacy = app.provisionFailureView({ ok: false });
      assert.equal(legacy.length, 1);
      assert.equal(legacy[0].className, 'meta alert');
      assert.equal(legacy[0].textContent, 'Provision failed');

      // f. Lost skills (specs/baseline-version-lockstep.md): 0, a missing count, or no state
      // show nothing; one and three show the danger line with the right noun.
      assert.deepEqual(app.provisionLossView(null), []);
      assert.deepEqual(app.provisionLossView({ ok: true }), []);
      assert.deepEqual(app.provisionLossView({ ok: true, lostSkills: 0 }), []);
      const lostOne = app.provisionLossView({ ok: true, lostSkills: 1 });
      assert.equal(lostOne.length, 1);
      assert.equal(lostOne[0].tag, 'p');
      assert.equal(lostOne[0].className, 'meta alert');
      assert.equal(lostOne[0].textContent, '1 skill lost against the previous layer');
      const lostThree = app.provisionLossView({ ok: false, lostSkills: 3 });
      assert.equal(lostThree.length, 1);
      assert.equal(lostThree[0].textContent, '3 skills lost against the previous layer');
    } finally {
      for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else setGlobal(k, v); }
    }
  }

  // Mutation survivors covered by this section: server.ts ====
  {
    const mut10Kill = p => new Promise(resolve => { p.once('close', resolve); p.kill(); });
    const mut10Spawn = (args, over = {}) => {
      const p = spawnServer(args, { ...serverEnv, ...over });
      const up = new Promise((resolve, reject) => {
        let buf = '';
        p.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
          if (l) resolve({ base: l[1], key: k ? k[1] : '' });
        });
        p.once('exit', code => reject(new Error(`mut10 server exited early (${code}): ${buf.slice(-300)}`)));
        setTimeout(() => reject(new Error(`mut10 server did not start: ${buf.slice(-300)}`)), 30_000).unref();
      });
      return { p, up };
    };
    const mut10Json = (base, path, opts) => fetch(new URL(path, base), opts).then(async r => [r.status, await r.json(), r]);
    const mut10Post = (base, path, bodyObj, key, extraHeaders = {}) => mut10Json(base, path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}), ...extraHeaders },
      body: JSON.stringify(bodyObj),
    });
    const mut10ReadRow = dbFile => {
      for (let attempt = 0; ; attempt++) {
        try {
          const db = new DatabaseSync(dbFile, { readOnly: true });
          try { return JSON.parse(db.prepare('SELECT value FROM state WHERE id = 1').get().value); }
          finally { db.close(); }
        } catch (err) {
          // A boot-time updateCheck can hold the write lock past the child's listen line.
          if (attempt >= 5 || !/LOCKED|BUSY/i.test(String(err.message))) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        }
      }
    };

    // Server A: fresh instance, long interval so no dashboard tick races the asserts.
    {
      const cfgA = join(tmp, 'server-config-mutA.json');
      const dbA = join(tmp, 'state-mutA.db');
      const A = mut10Spawn(['--port', '0', '--config', cfgA, '--db', dbA, '--interval', '100000']);
      const { base, key } = await A.up;
      const getA = (path, withKey = false) => fetch(new URL(path, base), withKey ? { headers: { Authorization: `Bearer ${key}` } } : undefined);
      // /health reports ok, an unset token, and the config defaults for the update block.
      let [st, body] = await mut10Json(base, '/health');
      assert.equal(st, 200);
      assert.equal(body.ok, true);
      assert.equal(body.tokenSet, false);
      assert.equal(body.update.lastChecked, null);
      // The generated boot key is persisted to the config file before anything else saves it.
      assert.ok(JSON.parse(readFileSync(cfgA, 'utf8')).apiKey, 'the boot-generated key is persisted');
      // Known routes refuse unregistered methods with the pinned body.
      for (const [method, path] of [['POST', '/health'], ['PUT', '/config'], ['GET', '/provision'], ['POST', '/api/files']]) {
        [st, body] = await mut10Json(base, path, { method });
        assert.equal(st, 405, `${method} ${path}`);
        assert.equal(body.error, 'method not allowed');
      }
      // 401 bodies on the bearer-only routes name the problem.
      [st, body] = await mut10Post(base, '/config', { path: emptyDir }, null);
      assert.equal(st, 401);
      assert.equal(body.error, 'unauthorized');
      [st, body] = await mut10Json(base, '/api/updates');
      assert.equal(st, 401);
      assert.equal(body.error, 'unauthorized');
      [st, body] = await mut10Post(base, '/api/login', { key: 'wrong-mut10' }, null);
      assert.equal(st, 401);
      assert.equal(body.error, 'unauthorized');
      // Login's 64 KiB body limit holds before any key comparison.
      const bigKey = 'x'.repeat(70_000);
      [st, body] = await mut10Post(base, '/api/login', { key: bigKey }, null);
      assert.equal(st, 413);
      // /config token type validation names its 400.
      [st, body] = await mut10Post(base, '/config', { repo: origin, token: 42 }, key);
      assert.equal(st, 400);
      assert.equal(body.error, 'invalid token');
      // /api/import request-shape 400s: empty source, non-string source, bogus kind.
      // Without a key, a loopback write needs the dashboard's Origin header (dashGuard).
      const mut10Import = payload => mut10Post(base, '/api/import', payload, null, { origin: base });
      [st, body] = await mut10Import({ source: '' });
      assert.equal(st, 400);
      assert.equal(body.error, 'source required');
      [st, body] = await mut10Import({ source: 42 });
      assert.equal(st, 400, 'a non-string source cannot reach selectSource');
      [st, body] = await mut10Import({ source: data, kind: 'bogus' });
      assert.equal(st, 400);
      assert.equal(body.error, 'kind must be "path" or "repo"');
      // Path import persists the update block (null) and the path source in the config file.
      // A path import needs the key on every bind now (ALAT-319), so the dashboard's own
      // Origin-plus-Bearer shape rides here.
      [st, body] = await mut10Post(base, '/api/import', { source: mixedDir }, key, { origin: base });
      assert.equal(st, 200, JSON.stringify(body));
      assert.ok('update' in mut10ReadRow(dbA), 'selectSource persists the state row with its update block');
      assert.equal(JSON.parse(readFileSync(cfgA, 'utf8')).path, mixedDir, 'selectSource persists the path source to the config file');
      // Provision output is the script's own bytes, never a prefixed buffer.
      [st, body] = await mut10Post(base, '/provision', {}, key);
      assert.equal(st, 200);
      assert.equal(body.ok, false);
      assert.ok(!body.results[0].output.startsWith('Stryker was here!'), 'provision output is not prefixed');
      // A stored traversal path fails the snapshot with a plain-error 500 body.
      {
        const raw = new DatabaseSync(dbA, { timeout: 10_000 }); // the server writes results during the provision; wait out its lock
        try {
          raw.prepare('INSERT INTO files (path, content) VALUES (?, ?)').run('../mut10-escape.md', Buffer.from(`evil`));
          [st, body] = await mut10Post(base, '/provision', {}, key);
          assert.equal(st, 500);
          assert.match(body.error, /unsafe snapshot path/, 'the 500 body carries the thrown message, not a generic handler error');
        } finally { raw.prepare('DELETE FROM files WHERE path = ?').run('../mut10-escape.md'); raw.close(); }
      }
      // A repo import seeds the update block synchronously in selectSource (no tick needed).
      [st, body] = await mut10Import({ source: 'https://github.com/demo/data', kind: 'repo' });
      assert.equal(st, 200, JSON.stringify(body));
      [st, body] = await mut10Json(base, '/api/state');
      assert.notEqual(body.update, null);
      assert.equal(typeof body.update.checkedAt, 'string', 'selectSource seeds the update block synchronously');
      assert.equal(body.update.available, false);
      // The logo asset is served with its PNG type.
      let logo = await getA('/logo.png');
      assert.equal(logo.status, 200);
      assert.equal(logo.headers.get('content-type'), 'image/png');
      assert.deepEqual([...Buffer.from(await logo.arrayBuffer()).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      // Capture cap: a large provision output is truncated to exactly CAP bytes.
      const bigDir = join(tmp, 'big-rules');
      mkdirSync(join(bigDir, 'projects'), { recursive: true });
      mkdirSync(join(bigDir, 'user', 'omp', 'agent'), { recursive: true });
      writeFileSync(join(bigDir, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
      writeFileSync(join(bigDir, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
      for (let i = 0; i < 850; i++) writeFileSync(join(bigDir, `${'n'.repeat(240)}${i}.md`), '---\ndescription: big\n---\n\nBody\n');
      [st, body] = await mut10Post(base, '/api/import', { source: bigDir }, key, { origin: base });
      assert.equal(st, 200, JSON.stringify(body).slice(0, 200));
      [st, body] = await mut10Post(base, '/provision', {}, key);
      assert.equal(st, 200, JSON.stringify(body).slice(0, 200));
      assert.equal(body.ok, true);
      assert.equal(body.results[0].truncated, true, 'a >200000-byte script output is flagged truncated');
      assert.equal(body.results[0].output.length, 200000, 'the captured output is cut to CAP bytes');
      await mut10Kill(A.p);
    }

    // Server ENV: the child environment allowlist is exact. The capture file holds every
    // allowlisted name this process sets and nothing else (no ALATE_LAYER, no secrets).
    {
      const envNames = ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'PI_CODING_AGENT_DIR', 'ALATE_DATA', 'ALATE_KEEP_TEMP', 'SKILLSPECTOR_BIN', 'SKILLSPECTOR_VENV', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
      const capFile = join(tmp, 'child-env.json');
      const functional = { PATH: process.env.PATH, HOME: tmpHome, USERPROFILE: tmpHome, TEMP: serverTmp, TMP: serverTmp, TMPDIR: serverTmp, LANG: 'C', LC_ALL: 'C' };
      const E = mut10Spawn(['--port', '0', '--config', join(tmp, 'server-config-env.json'), '--db', join(tmp, 'state-env.db'), '--interval', '100000'],
        { ALATE_TEST_CHILD_ENV: capFile, ...functional, ...Object.fromEntries(envNames.filter(k => !(k in functional)).map((k, i) => [k, join(tmp, `allow-${i}`)])) });
      const { base, key } = await E.up;
      const [stE] = await mut10Post(base, '/config', { path: emptyDir }, key);
      assert.equal(stE, 200, 'the capture server takes a path source');
      await mut10Post(base, '/provision', {}, key).then(([stP, bodyP]) => assert.equal(stP, 200, `provision failed: ${JSON.stringify(bodyP).slice(0, 300)}`));
      await waitFor(async () => existsSync(capFile), 10_000);
      const child = JSON.parse(readFileSync(capFile, 'utf8'));
      assert.deepEqual(Object.keys(child).sort(), envNames
        .concat(['ALATE_TEST_CHILD_ENV', 'ALATE_TEST_FIXTURE_OWNER', 'ALATE_TEST_GH_BASE', 'ALATE_TEST_GITHUB_API_BASE', 'ALATE_TEST_NO_RESULTS_FILE', 'ALATE_TEST_PROVISION_GATE', 'ALATE_TEST_SCRIPT_GATE'])
        .sort(), 'the child env carries exactly the allowlisted names plus the ALATE_TEST_ pass-through (no ALATE_LAYER, no secrets)');
      assert.ok(!('ALATE_API_KEY' in child), 'secrets stay outside the child env');
      await mut10Kill(E.p);
    }

    // Server LK: a dashboard error with no status serves 500 — hold the write lock mid-import.
    {
      const cfgLk = join(tmp, 'server-config-lk.json');
      const dbLk = join(tmp, 'state-lk.db');
      const dataLk = join(tmp, 'data-lk');
      mkdirSync(join(dataLk, 'projects'), { recursive: true });
      writeFileSync(join(dataLk, 'demo-rule.md'), '---\ndescription: d\n---\nbody\n');
      writeFileSync(join(dataLk, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
      const LK = mut10Spawn(['--port', '0', '--config', cfgLk, '--db', dbLk, '--interval', '100000']);
      const { base, key } = await LK.up;
      const holder = new DatabaseSync(dbLk);
      const importLK = () => mut10Post(base, '/api/import', { source: dataLk }, key, { origin: base });
      try {
        holder.exec('BEGIN IMMEDIATE');
        const [st, body] = await importLK();
        assert.equal(st, 500, `a status-less dashboard error maps to 500; got ${st}: ${body.error}`);
        assert.equal(body.error, 'database is locked', 'the 500 body is the raw busy error, not a status-tagged one');
      } finally {
        holder.exec('ROLLBACK');
        holder.close();
      }
      const [st2] = await importLK();
      assert.equal(st2, 200, 'the released import succeeds, so the 500 was the lock');
      await mut10Kill(LK.p);
    }

    // Server LIVE: ALATE_LIVE relaxes script-src/connect-src for the dev server only.
    {
      const cfgLive = join(tmp, 'server-config-live.json');
      const dbLive = join(tmp, 'state-live.db');
      const LIVE = mut10Spawn(['--port', '0', '--config', cfgLive, '--db', dbLive, '--interval', '100000'], { ALATE_LIVE: '1' });
      const { base } = await LIVE.up;
      const csp = (await fetch(new URL('/style.css', base))).headers.get('content-security-policy');
      assert.ok(csp.includes("script-src 'self' http://localhost:8400"), 'ALATE_LIVE adds the dev server to script-src');
      assert.ok(csp.includes("connect-src 'self' http://localhost:8400"), 'ALATE_LIVE adds the dev server to connect-src');
      await mut10Kill(LIVE.p);
    }

    // Server A2: a pre-written key must survive boot, and a save must re-assert 0600.
    {
      const cfgA2 = join(tmp, 'server-config-mutA2.json');
      writeFileSync(cfgA2, JSON.stringify({ apiKey: 'mut10-known-key-a2' }), { mode: 0o666 });
      const A2 = mut10Spawn(['--port', '0', '--config', cfgA2, '--db', join(tmp, 'state-mutA2.db'), '--interval', '100000']);
      const { base } = await A2.up;
      // Health first: the source switch below would overwrite the load-time defaults.
      let [st, body] = await mut10Json(base, '/health');
      assert.equal(body.update.lastChecked, null, 'a config file without update gets the null-field default');
      [st, body] = await mut10Post(base, '/config', { path: emptyDir }, 'mut10-known-key-a2');
      assert.equal(st, 200, 'the boot keeps the configured API key');
      [st, body] = await mut10Json(base, '/api/settings');
      assert.equal(st, 200);
      assert.equal(body.autoUpdate, false, 'a config file without autoUpdate defaults to false');
      // Loopback write without a key: carries the dashboard's Origin header (dashGuard).
      [st, body] = await mut10Post(base, '/api/settings', { token: '' }, null, { origin: base });
      assert.equal(st, 200);
      assert.equal(statSync(cfgA2).mode & 0o777, 0o600, 'saveConfig re-asserts 0600 on an existing file');
      assert.ok(readFileSync(cfgA2, 'utf8').endsWith('\n'), 'the config file ends with a newline');
      await mut10Kill(A2.p);
    }

    // Server A3: persisted autoUpdate and update fields survive a load untouched.
    {
      const cfgA3 = join(tmp, 'server-config-mutA3.json');
      writeFileSync(cfgA3, JSON.stringify({ apiKey: 'mut10-key-a3', autoUpdate: true, update: { lastChecked: '2026-01-01T00:00:00.000Z', remoteSha: '', provisionedSha: '' } }));
      const A3 = mut10Spawn(['--port', '0', '--config', cfgA3, '--db', join(tmp, 'state-mutA3.db'), '--interval', '100000']);
      const { base } = await A3.up;
      let [st, body] = await mut10Json(base, '/api/settings');
      assert.equal(body.autoUpdate, true, 'a configured autoUpdate survives the load');
      [st, body] = await mut10Json(base, '/health');
      assert.equal(body.update.lastChecked, '2026-01-01T00:00:00.000Z', 'a configured update.lastChecked survives the load');
      await mut10Kill(A3.p);
    }

    // Server A5: without --db the database lands next to the config file, mode 0600.
    {
      const cfgA5 = join(tmp, 'server-config-mutA5.json');
      const A5 = mut10Spawn(['--port', '0', '--config', cfgA5]);
      const { base } = await A5.up;
      const dbA5 = join(dirname(cfgA5), 'alate.db');
      assert.ok(existsSync(dbA5), 'the default database file is <config dir>/alate.db');
      if (process.platform !== 'win32') assert.equal(statSync(dbA5).mode & 0o777, 0o600, 'the database file is 0600');
      await mut10Kill(A5.p);
    }

    // Server A6 (no --config): dropped. The default config path is the repo root, which is
    // ONE SHARED directory across the concurrency-8 command-runner suites; a no-flag boot
    // writes server-config.json/alate.db there and the concurrent suites trample each
    // other's files (observed SQLITE_BUSY crashes), so the default is untestable here.

    // Servers B1/B2/B3: --repo boot selection, a restart with a moved remote, then an
    // offline restart with a persisted source.
    {
      const cfgB = join(tmp, 'server-config-mutB.json');
      const dbB = join(tmp, 'state-mutB.db');
      const B1 = mut10Spawn(['--port', '0', '--config', cfgB, '--db', dbB, '--repo', origin, '--interval', '100000']);
      const { base } = await B1.up;
      let [st, body] = await mut10Json(base, '/api/state');
      assert.equal(body.source.kind, 'repo', '--repo boots a repo source');
      assert.equal(body.source.spec, origin);
      assert.equal(body.update.available, false, 'an unchanged remote never reads as an update');
      [st, body] = await mut10Json(base, '/config');
      assert.equal(body.repo, origin, 'the repo source is stored as repo, not path');
      await mut10Kill(B1.p);
      // Move the remote ahead, then restart: the boot dash check must see the new commit.
      assert.equal(git(['-C', origin, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'mut10']).status, 0);
      const stale = JSON.parse(readFileSync(cfgB, 'utf8'));
      stale.path = 'WRONG'; // the boot must rewrite the config file from the stored source
      writeFileSync(cfgB, JSON.stringify(stale));
      const B2 = mut10Spawn(['--port', '0', '--config', cfgB, '--db', dbB, '--interval', '100000']);
      let base2 = (await B2.up).base;
      [st, body] = await mut10Json(base2, '/api/state');
      assert.equal(body.update.available, true, 'the boot dash check sees a moved remote');
      assert.equal(typeof body.update.checkedAt, 'string');
      [st, body] = await mut10Json(base2, '/config');
      assert.equal(body.repo, origin, 'the persisted repo source restores config.repo');
      assert.equal(body.path, null, 'the persisted repo source clears config.path');
      assert.equal(JSON.parse(readFileSync(cfgB, 'utf8')).path, null, 'the boot rewrites the config file from the stored source');
      await mut10Kill(B2.p);
      // Offline restart: an unreadable remote must leave baseline and update state intact.
      const X = mut10ReadRow(dbB).source.importedSha;
      {
        const raw = new DatabaseSync(dbB, { timeout: 10_000 }); // a prior server may still hold the write lock
        const row = mut10ReadRow(dbB);
        row.update = null;
        raw.prepare('UPDATE state SET value = ? WHERE id = 1').run(JSON.stringify(row));
        raw.close();
      }
      const offline = JSON.parse(readFileSync(cfgB, 'utf8'));
      offline.update = { lastChecked: null, remoteSha: X, provisionedSha: X };
      writeFileSync(cfgB, JSON.stringify(offline));
      renameSync(origin, join(tmp, 'origin-mut10-offline'));
      try {
        const B3 = mut10Spawn(['--port', '0', '--config', cfgB, '--db', dbB, '--interval', '100000']);
        base2 = (await B3.up).base;
        [st, body] = await mut10Json(base2, '/health');
        assert.equal(body.update.behind, false, 'a failed remote check leaves the baseline untouched');
        assert.notEqual(JSON.parse(readFileSync(cfgB, 'utf8')).update.lastChecked, null, 'the boot dash check persists its lastChecked');
        [st, body] = await mut10Json(base2, '/api/state');
        assert.equal(body.update.available, false, 'an empty remote sha never reads as an update');
        assert.equal(typeof body.update.checkedAt, 'string');
        assert.notEqual(mut10ReadRow(dbB).update, null, 'the boot dash check persists the update block');
        await mut10Kill(B3.p);
      } finally { renameSync(join(tmp, 'origin-mut10-offline'), origin); }
    }

    // Server B4: a persisted path source restores config.path, and the config file rewrite
    // is observable because a path source's boot dash check exits before its own save.
    {
      const cfgB4 = join(tmp, 'server-config-mutB4.json');
      const dbB4 = join(tmp, 'state-mutB4.db');
      writeFileSync(cfgB4, JSON.stringify({ apiKey: 'mut10-key-b4', repo: 'WRONG', path: 'WRONG' }));
      {
        const raw = new DatabaseSync(dbB4, { timeout: 10_000 });
        raw.exec('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)');
        raw.prepare('INSERT OR REPLACE INTO state (id, value) VALUES (1, ?)').run(JSON.stringify({
          source: { kind: 'path', spec: mixedDir, name: mixedDir, ref: '', importedSha: '', importedAt: '2026-01-01T00:00:00.000Z' },
          inventory: null, previous: null, changes: null, update: null,
        }));
        raw.close();
      }
      const B4 = mut10Spawn(['--port', '0', '--config', cfgB4, '--db', dbB4, '--interval', '100000']);
      const { base } = await B4.up;
      let [st, body] = await mut10Json(base, '/config');
      assert.deepEqual(body, { repo: null, path: mixedDir, tokenSet: false, projectsRoot: null }, 'a persisted path source restores config.path');
      assert.equal(JSON.parse(readFileSync(cfgB4, 'utf8')).path, mixedDir, 'the boot rewrites the config file from the stored path source');
      await mut10Kill(B4.p);
    }

    // Server C: the non-loopback guard's 401 body and a cookie glued to another cookie.
    {
      const cfgC = join(tmp, 'server-config-mutC.json');
      const C = mut10Spawn(['--port', '0', '--host', '0.0.0.0', '--config', cfgC, '--db', join(tmp, 'state-mutC.db')]);
      const { base, key } = await C.up;
      let [st, body] = await mut10Json(base, '/api/state');
      assert.deepEqual([st, body], [401, { error: 'unauthorized' }], 'the dashboard guard 401 body is pinned');
      const login = await fetch(new URL('/api/login', base), { method: 'POST', body: JSON.stringify({ key }), headers: { 'Content-Type': 'application/json' } });
      assert.equal(login.status, 200);
      const token = /alate_session=([a-f0-9]{64})/.exec(login.headers.get('set-cookie') ?? '')[1];
      [st, body] = await mut10Json(base, '/api/state', { headers: { cookie: `other=1;alate_session=${token}` } });
      assert.equal(st, 200, 'a session cookie glued to another cookie with no space is honored');
      await mut10Kill(C.p);
    }

    // Servers D/E: localhost and ::1 binds are loopback, so the dashboard stays key-free.
    {
      const D = mut10Spawn(['--port', '0', '--host', 'localhost', '--config', join(tmp, 'server-config-mutD.json'), '--db', join(tmp, 'state-mutD.db')]);
      let { base } = await D.up;
      let [st] = await mut10Json(base, '/api/state');
      assert.equal(st, 200, 'a localhost bind is a loopback bind');
      await mut10Kill(D.p);
      const E = mut10Spawn(['--port', '0', '--host', '::1', '--config', join(tmp, 'server-config-mutE.json'), '--db', join(tmp, 'state-mutE.db')]);
      ({ base } = await E.up);
      [st] = await mut10Json(base, '/api/state');
      assert.equal(st, 200, 'a ::1 bind is a loopback bind');
      await mut10Kill(E.p);
    }

    // Servers H1/H2: the --data flag and the config.path fallback both boot a path source.
    {
      const cfgH1 = join(tmp, 'server-config-mutH1.json');
      writeFileSync(cfgH1, JSON.stringify({ apiKey: 'mut10-key-h' }));
      const H1 = mut10Spawn(['--port', '0', '--config', cfgH1, '--db', join(tmp, 'state-mutH1.db'), '--data', mixedDir, '--interval', '100000']);
      let [st, body] = await mut10Json((await H1.up).base, '/api/state');
      assert.equal(body.source.kind, 'path', '--data boots the local dir as a path source');
      assert.equal(body.source.spec, mixedDir);
      await mut10Kill(H1.p);
      const cfgH2 = join(tmp, 'server-config-mutH2.json');
      writeFileSync(cfgH2, JSON.stringify({ apiKey: 'mut10-key-h', path: mixedDir }));
      const H2 = mut10Spawn(['--port', '0', '--config', cfgH2, '--db', join(tmp, 'state-mutH2.db'), '--interval', '100000']);
      [st, body] = await mut10Json((await H2.up).base, '/config');
      assert.deepEqual(body, { repo: null, path: mixedDir, tokenSet: false, projectsRoot: null }, 'a persisted path source boots as a path, not a repo');
      await mut10Kill(H2.p);
    }

    // Fake-npm server G: the update checker's re-entrancy guard and the path-source dataRepo.
    {
      let npmHits = 0;
      let npmTime = { '1.0.0': new Date(Date.now() - 30 * 86_400_000).toISOString() };
      let releaseNpm = null;
      const fakeNpm = createServer((req, res) => {
        npmHits++;
        const reply = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ time: npmTime, versions: {} })); };
        if (npmHits === 1 && !releaseNpm) { releaseNpm = reply; return; } // held: check #1 stays in flight
        reply();
      });
      await new Promise(resolve => fakeNpm.listen(0, '127.0.0.1', resolve));
      const npmBase = `http://127.0.0.1:${fakeNpm.address().port}/npm`;
      // The shipped-skill rows ask GitHub about the pinned ottr folders. This block has no
      // gh fixture, so serve them a refusing fake instead of the real api.github.com: the
      // rows just carry the error, and the npm hits below stay the block's own.
      const ghMiss = createServer((req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); });
      await new Promise(resolve => ghMiss.listen(0, '127.0.0.1', resolve));
      try {
        const fdir = join(tmp, 'mut10-upstream');
        mkdirSync(fdir, { recursive: true });
        writeFileSync(join(fdir, 'Dockerfile'), 'FROM fake/img:1.0.0\n');
        writeFileSync(join(fdir, 'upstreams.json'), JSON.stringify({ own: [], items: [
          { name: 'mut10-pin', kind: 'image-pin', origin: 'https://github.com/fake/img', check: { type: 'npm', package: 'p1' }, pin: { file: 'Dockerfile', key: 'fake/img' } },
        ] }));
        const cfgG = join(tmp, 'server-config-mutG.json');
        const G = mut10Spawn(['--port', '0', '--config', cfgG, '--db', join(tmp, 'state-mutG.db'), '--interval', '100000', '--update-interval', '100000'], { ALATE_TEST_NPM_BASE: npmBase, ALATE_TEST_GITHUB_API_BASE: `http://127.0.0.1:${ghMiss.address().port}/gh` });
        const { base, key } = await G.up;
        // The server runs one check at boot (the shipped-skill rows over the refusing
        // gh fake). Wait until it has written its rows: an import that lands while it is
        // still in flight would only mark the boot run stale, and the one rerun it queues
        // would be the check the npm fake then holds — losing the rerun this block asserts.
        await waitFor(async () => (await (await fetch(new URL('/api/state', base), { headers: { Authorization: `Bearer ${key}` } })).json()).updates.checkedAt != null, 20_000);
        const rowsG = async () => (await (await fetch(new URL('/api/state', base), { headers: { Authorization: `Bearer ${key}` } })).json()).updates.updates;
        // Check #1 is held open at the fake: a rapid second import must not start a second
        // checker concurrently, and the changed snapshot gets exactly one more check after it.
        // A path import carries the key (it needs one on every bind, ALAT-319) plus the
        // dashboard's Origin header.
        let [st, body] = await mut10Post(base, '/api/import', { source: fdir }, key, { origin: base });
        assert.equal(st, 200, JSON.stringify(body).slice(0, 200));
        [st, body] = await mut10Post(base, '/api/import', { source: fdir }, key, { origin: base });
        assert.equal(st, 200);
        await new Promise(r => setTimeout(r, 2500));
        assert.equal(npmHits, 1, 'an overlapping update check is skipped by the re-entrancy guard');
        releaseNpm(); // the first check ends; the second import's snapshot queues one more
        await waitFor(async () => npmHits === 2, 20_000);
        await new Promise(r => setTimeout(r, 1000));
        assert.equal(npmHits, 2, 'the queued rerun runs once, still one check at a time');
        // The shipped-skill rows join the pin's row; their gh fake refuses, so they
        // only carry the error text.
        await waitFor(async () => (await rowsG()).length === 1 + shipped.length, 20_000);
        [st, body] = await mut10Json(base, '/api/state', { headers: { Authorization: `Bearer ${key}` } });
        assert.equal(body.updates.updates.find(u => u.name === 'mut10-pin').repo, fdir, 'a path source reports its spec as the pin repo');
        // A new npm version is picked up by the next import's check.
        npmTime = { '1.0.0': new Date(Date.now() - 30 * 86_400_000).toISOString(), '2.0.0': new Date(Date.now() - 20 * 86_400_000).toISOString() };
        [st, body] = await mut10Post(base, '/api/import', { source: fdir }, key, { origin: base });
        assert.equal(st, 200);
        await waitFor(async () => (await rowsG()).find(u => u.name === 'mut10-pin')?.latest === '2.0.0', 20_000);
        await mut10Kill(G.p);
      } finally {
        ghMiss.closeAllConnections();
        await new Promise(resolve => ghMiss.close(resolve));
        await new Promise(resolve => fakeNpm.close(resolve));
      }
    }
  }

  // ALATE_API_KEY boot: the env seeds the first-start key, a short value refuses to boot.
  {
    // spawnServer with the env key always explicit; both output pipes are captured.
    const keyBoot = (configFile, dbFile, envValue) =>
      spawnServer(['--port', '0', '--config', configFile, '--db', dbFile], { ...serverEnv, ALATE_API_KEY: envValue });
    const bootOutput = p => new Promise((resolve, reject) => {
      let buf = '';
      const onChunk = c => {
        buf += c;
        const l = /alate server on (http:\/\/\S+)\n/.exec(buf);
        if (l) resolve({ base: l[1], out: buf });
      };
      p.stdout.on('data', onChunk);
      p.stderr.on('data', onChunk);
      p.once('exit', code => reject(new Error(`env-key server exited early (${code}): ${buf.slice(-300)}`)));
      setTimeout(() => reject(new Error(`env-key server did not start: ${buf.slice(-300)}`)), 30_000).unref();
    });
    // GET /config is public: the key probes use POST /provision, where the preHandler
    // rejects a wrong key with 401 and an accepted key reaches the 400 "no data source
    // configured" branch of a fresh server, with no provisioning started.
    const bearer = (base, key) => fetch(new URL('/provision', base), {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: '{}',
    });

    // K1: a fresh config adopts a 40-char ALATE_API_KEY; the value never reaches the output.
    {
      const envKey = 'env-secret-' + 'k'.repeat(29); // exactly 40 characters
      const cfgK1 = join(tmp, 'server-config-env1.json');
      writeFileSync(cfgK1, JSON.stringify({ apiKey: null }));
      const K1 = keyBoot(cfgK1, join(tmp, 'state-env1.db'), envKey);
      const { base, out } = await bootOutput(K1);
      assert.ok(!out.includes(envKey), 'the env key value never appears in the boot output');
      assert.match(out, /alate API key: taken from ALATE_API_KEY\n/);
      assert.equal(JSON.parse(readFileSync(cfgK1, 'utf8')).apiKey, envKey, 'the env key persisted to the config file');
      assert.equal((await bearer(base, envKey)).status, 400, 'the env key authorizes an API route');
      await new Promise(resolve => { K1.once('close', resolve); K1.kill(); });
    }

    // K1b: the minimum is inclusive — exactly 32 characters is accepted.
    {
      const envKey = 'b'.repeat(32);
      const cfgK1b = join(tmp, 'server-config-env1b.json');
      writeFileSync(cfgK1b, JSON.stringify({ apiKey: null }));
      const K1b = keyBoot(cfgK1b, join(tmp, 'state-env1b.db'), envKey);
      const { base, out } = await bootOutput(K1b);
      assert.ok(!out.includes(envKey), 'the 32-char env key value never appears in the boot output');
      assert.equal((await bearer(base, envKey)).status, 400, 'a 32-char env key authorizes an API route');
      await new Promise(resolve => { K1b.once('close', resolve); K1b.kill(); });
    }

    // K2: a short ALATE_API_KEY exits non-zero, names the variable, and writes no fallback key.
    {
      const shortKey = 'short-key!'; // 10 characters
      const cfgK2 = join(tmp, 'server-config-env2.json');
      writeFileSync(cfgK2, JSON.stringify({ apiKey: null }));
      const K2 = keyBoot(cfgK2, join(tmp, 'state-env2.db'), shortKey);
      const { code, out } = await new Promise((resolve, reject) => {
        let buf = '';
        const onChunk = c => {
          buf += c;
          if (/alate server on /.test(buf)) reject(new Error('a short ALATE_API_KEY started the server instead of exiting'));
        };
        K2.stdout.on('data', onChunk);
        K2.stderr.on('data', onChunk);
        K2.once('exit', code => resolve({ code, out: buf }));
        setTimeout(() => reject(new Error(`the weak-key server neither exited nor started: ${buf.slice(-300)}`)), 30_000).unref();
      });
      assert.equal(code, 1, `the weak env key exits non-zero (got ${code})`);
      assert.ok(out.includes('ALATE_API_KEY'), 'the refusal names the variable');
      assert.equal(JSON.parse(readFileSync(cfgK2, 'utf8')).apiKey, null, 'no fallback key was written for the weak env value');
    }

    // K3: a stored key wins over ALATE_API_KEY; the env value is refused.
    {
      const cfgKey = 'stored-key-0123456789abcdef'; // 27 characters: config keys have no minimum
      const otherEnvKey = 'other-env-key-' + 'x'.repeat(26); // exactly 40 characters
      const cfgK3 = join(tmp, 'server-config-env3.json');
      writeFileSync(cfgK3, JSON.stringify({ apiKey: cfgKey }));
      const K3 = keyBoot(cfgK3, join(tmp, 'state-env3.db'), otherEnvKey);
      const { base, out } = await bootOutput(K3);
      assert.ok(!out.includes('taken from ALATE_API_KEY'), 'the env key is not adopted when the config has a key');
      assert.ok(!out.includes(otherEnvKey), 'the env value never reaches the boot output');
      assert.equal((await bearer(base, cfgKey)).status, 400, 'the stored config key stays valid');
      assert.equal((await bearer(base, otherEnvKey)).status, 401, 'the env key is refused');
      assert.equal(JSON.parse(readFileSync(cfgK3, 'utf8')).apiKey, cfgKey, 'the config key is unchanged on disk');
      await new Promise(resolve => { K3.once('close', resolve); K3.kill(); });
    }
  }

  // 80. Failed per-server MCP keys show on the mcp.json row, and every failed key that
  // matches no row lands in a fallback list (specs/provision-item-by-item.md "Server and
  // UI", ui-ux-check rule 34: a failed item must never be invisible). app.js is browser
  // code, so the test boots it headlessly over a tiny DOM stub and a stubbed fetch, then
  // reads the rendered overview sheet.
  {
    const ids80 = new Map();
    const globals80 = ['document', 'window', 'Node', 'matchMedia', 'location', 'setInterval', 'fetch'];
    const saved80 = Object.fromEntries(globals80.map((g) => [g, Object.getOwnPropertyDescriptor(globalThis, g)]));
    class StubNode80 {}
    class StubText80 extends StubNode80 {
      constructor(text) { super(); this.text = text; }
      get textContent() { return this.text; }
    }
    class StubEl80 extends StubNode80 {
      constructor(tag) {
        super();
        this.tag = tag;
        this.children = [];
        this.attrs = {};
        this.dataset = {};
        this.style = { setProperty() {} };
        this.hidden = false;
        this.scrollTop = 0;
        this._text = null;
      }
      // Children win over a stale set('') marker: the app clears a node with
      // textContent = '' and then appends (renderShell does exactly that). Raw strings
      // count as their own text, like DOM append does.
      get textContent() {
        if (!this.children.length) return this._text ?? '';
        return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
      }
      set textContent(v) { this._text = String(v); this.children.length = 0; }
      get className() { return this.attrs.class || ''; }
      set className(v) { this.attrs.class = v; }
      get classList() { return { toggle() {}, remove() {}, add() {} }; }
      get firstChild() { return this.children[0]; }
      get open() { return this.attrs.open !== undefined; }
      set open(v) { if (v) this.attrs.open = ''; else delete this.attrs.open; }
      get title() { return this.attrs.title || ''; }
      set title(v) { this.attrs.title = v; }
      setAttribute(k, v) { this.attrs[k] = v; }
      removeAttribute(k) { delete this.attrs[k]; }
      append(...kids) { for (const k of kids) if (k != null && k !== false) this.children.push(k); }
      addEventListener() {}
      querySelector() { return new StubEl80('a'); }
      querySelectorAll() { return []; }
      focus() {}
    }
    const document80 = {
      documentElement: new StubEl80('html'),
      body: new StubEl80('body'),
      createElement: (tag) => new StubEl80(tag),
      createTextNode: (t) => new StubText80(String(t)),
      getElementById: (id) => {
        if (!ids80.has(id)) ids80.set(id, new StubEl80('div'));
        return ids80.get(id);
      },
    };
    const sha80 = 'c'.repeat(64);
    const state80 = {
      source: { kind: 'repo', name: 'demo/data', ref: 'main', importedSha: sha80, importedAt: new Date().toISOString() },
      inventory: {
        rules: [{ name: 'a.md', description: 'A test rule.' }],
        user: {
          configFiles: [{ path: 'omp/agent/mcp.json', bytes: 421 }, { path: 'omp/agent/config.yml', bytes: 88 }],
          others: [],
          skills: [{ path: 'user/omp/agent/skills/demo/SKILL.md', name: 'demo', description: 'A test skill.', origin: 'https://github.com/example/demo' }],
          extensions: [],
          plugins: [],
        },
        projects: { contextFiles: [], named: [] },
        warnings: [],
      },
      provision: {
        at: new Date().toISOString(),
        sha: sha80,
        ok: false,
        items: [
          { item: 'a.md', status: 'installed', rule: null, at: null },
          { item: 'user/omp/agent/config.yml', status: 'rejected', rule: 'RULE-FRONTMATTER', at: 'config.yml:3', report: 'config.yml:3: description line is missing' },
          { item: 'user/omp/agent/mcp.json', status: 'unchanged', rule: null, at: null },
          { item: 'user/omp/agent/mcp.json "mcp-server"', status: 'rejected', rule: 'MCP-SECRET', at: 'mcp.json:7', report: 'env block carries GITHUB_TOKEN' },
          { item: 'user/omp/agent/mcp.json "safe-server"', status: 'installed', rule: null, at: null },
          { item: 'user/omp/agent/skills/demo', status: 'installed', rule: null, at: null },
          { item: 'workers/ottr/apt.txt', status: 'no-origin', rule: null, at: null },
          { item: 'workers/demo/requirements.txt', status: 'installed', rule: null, at: null },
        ],
      },
      updates: { updates: [], checkedAt: new Date().toISOString() },
      changes: null,
    };
    const files80 = [
      { path: 'a.md', bytes: 120 },
      { path: 'user/omp/agent/mcp.json', bytes: 421 },
      { path: 'user/omp/agent/config.yml', bytes: 88 },
      { path: 'user/omp/agent/skills/demo/SKILL.md', bytes: 300 },
    ];
    try {
      Object.assign(globalThis, {
        document: document80,
        window: { addEventListener() {} },
        Node: StubNode80,
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        location: { hash: '#/' },
        setInterval: () => 0,
      });
      globalThis.fetch = async (url) => {
        const u = String(url);
        const body = u.includes('/api/state') ? state80 : u.includes('/api/files') ? { files: files80 } : null;
        return { ok: true, status: 200, json: async () => body };
      };
      await import('./web/app.js?alat130');
      const galley80 = document80.getElementById('galley');
      let ready80 = false;
      for (let i = 0; i < 200 && !ready80; i++) {
        await new Promise((r) => setTimeout(r, 10));
        ready80 = galley80.children.length > 0;
      }
      assert.ok(ready80, 'the stubbed dashboard rendered the overview');

      const flat80 = (el, out = []) => { out.push(el); for (const c of el.children || []) flat80(c, out); return out; };
      const nodes80 = flat80(galley80.children[0]);
      const part80 = (label) => nodes80.find((e) => e.attrs && e.attrs['aria-label'] === label);
      // The meta line still counts the failures.
      const meta80 = nodes80.find((e) => e.attrs && e.attrs.class === 'meta');
      assert.ok(meta80 && meta80.textContent.includes(', 3 failed'), 'the meta line counts the three failed items');
      // Exact-key rows keep working: the rule row shows its own item status, and a failed
      // exact-key row carries alert aside and report on its own row.
      assert.ok(flat80(part80('Rules')).some((e) => e.attrs && e.attrs.class === 'aside' && e.textContent === '120 B · installed'), 'the rule row still shows its exact-key status');
      const user80 = part80('User layer');
      assert.ok(user80, 'the User layer part rendered');
      const configRow80 = flat80(user80).find((e) => e.tag === 'li' && e.children.length && e.children[0].textContent === 'omp/agent/config.yml');
      assert.ok(configRow80, 'the config.yml config row rendered');
      assert.ok(flat80(configRow80).some((e) => e.attrs && e.attrs.class === 'aside alert' && e.textContent === 'rejected: RULE-FRONTMATTER at config.yml:3'), 'the failed exact-key config row carries its alert status');
      assert.ok(flat80(configRow80).some((e) => e.tag === 'pre' && e.textContent === 'config.yml:3: description line is missing'), 'the failed exact-key row shows its report');
      const mcpRow80 = flat80(user80).find((e) => e.tag === 'li' && e.children.length && e.children[0].textContent === 'omp/agent/mcp.json');
      assert.ok(mcpRow80, 'the mcp.json config row rendered');
      const inRow80 = flat80(mcpRow80);
      assert.ok(inRow80.some((e) => e.textContent === '"mcp-server"'), 'the failed MCP server is named on the mcp.json row');
      assert.ok(inRow80.some((e) => e.attrs && e.attrs.class === 'aside alert' && e.textContent === 'rejected: MCP-SECRET at mcp.json:7'), 'the failed server carries an alert aside with rule and position');
      const report80 = inRow80.find((e) => e.tag === 'details' && e.attrs.class === 'report');
      assert.ok(report80 && flat80(report80).some((e) => e.tag === 'pre' && e.textContent === 'env block carries GITHUB_TOKEN'), 'the failed server report shows in the row details block');
      assert.ok(inRow80.some((e) => e.textContent === '"safe-server"') && inRow80.some((e) => e.attrs && e.attrs.class === 'aside' && e.textContent === 'installed'), 'the passing server shows its installed status without alert styling');
      // Every key that matched no row above is listed with its status, and only those:
      // the fallback holds ok items too, and no claimed key leaks in.
      const rest80 = part80('Items not shown above');
      assert.ok(rest80, 'the fallback part lists the keys with no row');
      const restText80 = rest80.textContent;
      assert.ok(restText80.includes('workers/ottr/apt.txt') && restText80.includes('no origin'), 'the unmatched worker-list item shows with its failed status');
      assert.ok(restText80.includes('workers/demo/requirements.txt') && restText80.includes('installed'), 'the unmatched installed worker-list item shows with its status too');
      for (const claimed of ['a.md', 'user/omp/agent/skills/demo', 'user/omp/agent/mcp.json "mcp-server"', '"safe-server"', 'user/omp/agent/config.yml']) {
        assert.ok(!restText80.includes(claimed), `claimed key not repeated in the fallback list: ${claimed}`);
      }

      // -- A stored state without a commit count renders the short hash alone: the header
      // and the Settings commit row come from app.js's `src.commitLabel || short` fallback,
      // and this render pins it (a stored legacy source carries no commitLabel field).
      const sha81 = 'c'.repeat(64);
      const state81 = {
        source: { kind: 'repo', name: 'demo/data', ref: 'main', importedSha: sha81, importedAt: new Date().toISOString() },
        inventory: state80.inventory,
        provision: null,
        updates: { updates: [], checkedAt: new Date().toISOString() },
        changes: null,
      };
      const before81 = galley80.children[0];
      location.hash = '#/settings';
      globalThis.fetch = async (url) => (String(url).includes('/api/state')
        ? { ok: true, status: 200, json: async () => state81 }
        : { ok: true, status: 200, json: async () => ({ files: files80 }) });
      await import('./web/app.js?alat212render');
      let ready81 = false;
      for (let i = 0; i < 200 && !ready81; i++) {
        await new Promise((r) => setTimeout(r, 10));
        ready81 = galley80.children[0] !== undefined && galley80.children[0] !== before81;
      }
      assert.ok(ready81, 'the stubbed dashboard re-rendered the settings view');
      const nodes81 = [];
      const flat81 = (el) => { nodes81.push(el); for (const c of el.children || []) flat81(c); };
      flat81(galley80.children[0]);
      const dl81 = nodes81.find((e2) => e2.tag === 'dl' && (e2.children || []).some((c) => c.tag === 'dt' && c.textContent === 'Commit'));
      assert.ok(dl81, 'the settings view rendered its key list');
      const kids81 = dl81.children;
      const dd81 = kids81[kids81.findIndex((c) => c.tag === 'dt' && c.textContent === 'Commit') + 1];
      assert.equal(dd81.textContent, sha81, 'a stored state without a count keeps the full sha in the commit row');
      const header81 = document80.getElementById('source');
      assert.ok(header81.textContent.includes(` at ${sha81.slice(0, 7)} ·`), `a stored state without a count renders the short hash alone in the header; got: ${JSON.stringify(header81.textContent)} children: ${JSON.stringify(header81.children.map(c => (c.tag ?? '') + ':' + String(c.textContent ?? c)))}`);
      location.hash = '#/';
    } finally {
      for (const [g, d] of Object.entries(saved80)) {
        if (d) Object.defineProperty(globalThis, g, d);
        else delete globalThis[g];
      }
    }
  }

  // 81. The bundles dashboard (specs/bundles.md "Display (project first)"): DOM-level checks
  // over the project blocks (bundle chips, the Add bundle picker, the effective list in a
  // disclosure), the Bundles section (one line per bundle, no per-item controls), and the
  // "Not in any bundle" section. Same headless boot as section 80, with two differences:
  // the stub elements record their addEventListener listeners, so clicks and change events
  // actually fire, and the fetch stub records every POST /api/bundle body, so each action's
  // exact payload is asserted. A second import boots app.js over a state without bundles,
  // where these surfaces render nothing and the Bundles part shows only the turn-on note,
  // the confirm step, and its button (specs/bundles.md "Turn on bundles", ALAT-192).
  {
    const ids180 = new Map();
    // Elements the stub cannot place as real siblings (form.after(summary)): the test
    // picks them out of this registry instead of a position in the tree.
    const spawned180 = [];
    const globals180 = ['document', 'window', 'Node', 'navigator', 'matchMedia', 'localStorage', 'location', 'setInterval', 'fetch'];
    const saved180 = Object.fromEntries(globals180.map((g) => [g, Object.getOwnPropertyDescriptor(globalThis, g)]));
    class StubNode180 {}
    class StubText180 extends StubNode180 {
      constructor(text) { super(); this.text = text; }
      get textContent() { return this.text; }
    }
    class StubEl180 extends StubNode180 {
      constructor(tag) {
        super();
        this.tag = tag;
        this.children = [];
        this.attrs = {};
        this.dataset = {};
        this.style = { setProperty() {} };
        this.hidden = false;
        this.scrollTop = 0;
        this._text = null;
        this._disabled = false;
        this.disabledFlips = [];
        this.listeners = {};
      }
      get textContent() { return this._text != null ? this._text : this.children.map((c) => c.textContent).join(''); }
      set textContent(v) { this._text = String(v); this.children.length = 0; }
      get className() { return this.attrs.class || ''; }
      set className(v) { this.attrs.class = v; }
      get classList() { return { toggle() {}, remove() {}, add() {}, contains: () => false }; }
      get disabled() { return this._disabled; }
      set disabled(v) { this._disabled = v === true; this.disabledFlips.push(this._disabled); }
      get value() { return this.attrs.value || ''; }
      set value(v) { this.attrs.value = String(v); }
      get firstChild() { return this.children[0]; }
      get open() { return this.attrs.open !== undefined; }
      set open(v) { if (v) this.attrs.open = ''; else delete this.attrs.open; }
      get title() { return this.attrs.title || ''; }
      set title(v) { this.attrs.title = v; }
      setAttribute(k, v) { this.attrs[k] = v; }
      removeAttribute(k) { delete this.attrs[k]; }
      append(...kids) { for (const k of kids) if (k != null && k !== false) this.children.push(k); }
      // Listeners are recorded per type; fire() invokes them, so the test drives the real handlers.
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
      fire(type, ev) { for (const fn of this.listeners[type] || []) fn(ev || { preventDefault() {} }); }
      // Real match for the note-slot lookup runBundleAction does after a re-render and
      // the single-class lookups of showFlash; other selectors keep the throwaway answer
      // the stub always gave, except the tree-new probe, whose form sits unattached here.
      querySelector(sel) {
        const slot = /^\[data-note-slot="([^"]+)"\]$/.exec(String(sel));
        if (slot) {
          const walk = (el) => el.attrs && el.attrs['data-note-slot'] === slot[1]
            ? el
            : (el.children || []).map(walk).find(Boolean) || null;
          return walk(this);
        }
        const cls = /^\.([a-z-]+)$/.exec(String(sel));
        if (cls) {
          const walk = (el) => el.attrs && String(el.attrs.class || '').split(' ').includes(cls[1])
            ? el
            : (el.children || []).map(walk).find(Boolean) || null;
          return walk(this);
        }
        if (String(sel) === '.tree-new input') return null;
        return new StubEl180('a');
      }
      querySelectorAll() { return []; }
      focus() {}
      after(...kids) { for (const k of kids) if (k != null && k !== false) spawned180.push(k); }
    }
    const document180 = {
      documentElement: new StubEl180('html'),
      body: new StubEl180('body'),
      createElement: (tag) => new StubEl180(tag),
      createTextNode: (t) => new StubText180(String(t)),
      getElementById: (id) => {
        if (!ids180.has(id)) ids180.set(id, new StubEl180('div'));
        return ids180.get(id);
      },
    };
    const sha180 = 'c'.repeat(64);
    const now180 = new Date().toISOString();
    const pytest180 = 'pytest==7.4.0 --hash=sha256:' + '0'.repeat(64);
    const state180 = {
      source: { kind: 'repo', name: 'demo/data', ref: 'main', importedSha: sha180, importedAt: now180 },
      updates: { updates: [], checkedAt: now180 },
      inventory: {
        rules: [],
        warnings: [],
        user: {
          configFiles: [], others: [], extensions: [],
          skills: [
            { path: 'user/omp/agent/skills/shared/SKILL.md', name: 'shared', description: 'Installs everywhere.', origin: 'https://github.com/demo/shared', bundles: ['core'], shelf: false },
            { path: 'user/omp/agent/skills/bundled/SKILL.md', name: 'bundled', description: 'Bundle-only skill.', origin: 'https://github.com/demo/bundled', bundles: ['gamedev-2d'], shelf: false },
            { path: 'user/omp/agent/skills/shelfy/SKILL.md', name: 'shelfy', description: 'Named by one bundle.', origin: 'https://github.com/demo/shelfy', bundles: ['gamedev-2d'], shelf: false },
            { path: 'user/omp/agent/skills/workeronly/SKILL.md', name: 'workeronly', description: 'Worker list only.', origin: 'https://github.com/demo/workeronly', bundles: [] },
            { path: 'user/omp/agent/managed-skills/mshelf/SKILL.md', name: 'mshelf', description: 'Waiting on the shelf.', origin: 'https://github.com/demo/mshelf', bundles: [], shelf: true },
          ],
          plugins: [
            { name: '@scope/plug', origin: 'demo/scope-plug', version: '1.4.0', bundles: ['core'] },
            { name: 'plug-two', origin: 'demo/plug-two', version: '0.9.2', bundles: ['gamedev-2d'] },
            { name: 'loneplug', origin: 'demo/loneplug', version: '2.0.1', bundles: [], shelf: true },
          ],
        },
        bundles: [
          { name: 'core', files: ['apt.txt', 'env.txt', 'plugins.txt', 'skills.txt', 'tools.json'], skills: ['shared'], plugins: ['@scope/plug'],
            items: { apt: ['curl'], tools: ['ripgrep'], env: ['LOG_LEVEL', 'plain TIMEOUT'], requirements: [] } },
          { name: 'gamedev-2d', files: ['apt.txt', 'plugins.txt', 'requirements.txt', 'skills.txt'], skills: ['bundled', 'shelfy'], plugins: ['plug-two'],
            items: { apt: ['libsdl2'], tools: [], env: [], requirements: [pytest180] } },
        ],
        projects: {
          contextFiles: [],
          named: [
            { name: 'alpha', extras: 0, files: 0, live: 'off', bundles: ['gamedev-2d'], entries: [], effective: {
              skills: [
                { item: 'shared', source: 'core' }, { item: 'bundled', source: 'gamedev-2d' },
                { item: 'shelfy', source: 'gamedev-2d' }, { item: 'workeronly', source: 'workers/alpha' },
              ],
              plugins: [{ item: '@scope/plug', source: 'core' }, { item: 'plug-two', source: 'gamedev-2d' }],
              apt: [{ item: 'curl', source: 'core' }, { item: 'libsdl2', source: 'gamedev-2d' }],
              env: [], requirements: [], tools: [{ item: 'ripgrep', source: 'core' }],
            } },
            { name: 'beta', extras: 0, files: 0, live: 'off', bundles: [], entries: [], effective: {
              skills: [{ item: 'shared', source: 'core' }],
              plugins: [{ item: '@scope/plug', source: 'core' }],
              apt: [{ item: 'curl', source: 'core' }],
              env: [], requirements: [], tools: [{ item: 'ripgrep', source: 'core' }],
            } },
          ],
        },
      },
    };
    const files180 = [
      { path: 'apt.txt', bytes: 40 },
      { path: 'bundles/core/apt.txt', bytes: 24 },
      { path: 'bundles/gamedev-2d/skills.txt', bytes: 32 },
      { path: 'projects/projects.json', bytes: 512 },
      { path: 'user/omp/agent/managed-skills/mshelf/SKILL.md', bytes: 300 },
    ];
    // The plain boot's state: the same repo with no bundles/, no shelf flags, and no
    // per-project effective lists, so none of the three surfaces may render.
    const plainState180 = {
      source: state180.source,
      updates: state180.updates,
      inventory: {
        rules: [], warnings: [],
        user: {
          configFiles: [], others: [], extensions: [],
          skills: state180.inventory.user.skills.map((s) => ({ path: s.path, name: s.name, description: s.description, origin: s.origin })),
          plugins: state180.inventory.user.plugins.map((p) => ({ name: p.name, origin: p.origin, version: p.version })),
        },
        bundles: [],
        projects: {
          contextFiles: [],
          named: state180.inventory.projects.named.map((p) => ({ name: p.name, extras: p.extras, files: p.files, live: p.live, bundles: [], entries: [] })),
        },
      },
    };
    // Every POST /api/bundle body is recorded; failAt180 makes the POST with that 1-based
    // ordinal answer the 400 shape, which the api() helper turns into a thrown Error with
    // .status and the message from data.error. pushFails180 makes the next committed POST
    // answer pushed: false with that warning, the editor's failed-push shape. holdPost180
    // parks the next POST on a promise, so the test can move the visitor mid-commit.
    // fileGet180 answers GET /api/file for the file-view boots.
    const posts180 = [];
    const gets180 = [];
    let failAt180 = null;
    let pushFails180 = null;
    let holdPost180 = null;
    let fileGet180 = null;
    const fetch180 = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      if (method === 'POST' && u.includes('/api/bundle')) {
        posts180.push({ url: u, body: JSON.parse(opts.body) });
        if (holdPost180) { const wait = holdPost180; holdPost180 = null; await wait; }
        if (failAt180 !== null && posts180.length >= failAt180) {
          failAt180 = null;
          return { ok: false, status: 400, json: async () => ({ error: 'bundles/web: unknown skill "ghost"' }) };
        }
        if (pushFails180 !== null) {
          const warning = pushFails180;
          pushFails180 = null;
          return { ok: true, status: 200, json: async () => ({ ok: true, commit: 'd'.repeat(64), pushed: false, warning, state: state180 }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, commit: 'd'.repeat(64), pushed: true, state: state180 }) };
      }
      if (method === 'GET') gets180.push({ url: u });
      if (method === 'GET' && u.includes('/api/file?') && fileGet180) {
        return { ok: true, status: 200, json: async () => fileGet180 };
      }
      const out = u.includes('/api/state') ? state180 : u.includes('/api/files') ? { files: files180 } : null;
      return { ok: true, status: 200, json: async () => out };
    };
    const plainFetch180 = async (url) => {
      const u = String(url);
      const out = u.includes('/api/state') ? plainState180 : u.includes('/api/files') ? { files: files180 } : null;
      return { ok: true, status: 200, json: async () => out };
    };
    try {
      Object.assign(globalThis, {
        document: document180,
        window: { addEventListener() {} },
        Node: StubNode180,
        navigator: {},
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        localStorage: { getItem: () => null, setItem() {} },
        location: { hash: '#/' },
        setInterval: () => 0,
      });
      globalThis.fetch = fetch180;
      await import('./web/app.js?alat180dom');
      const galley180 = document180.getElementById('galley');
      let ready180 = false;
      for (let i = 0; i < 200 && !ready180; i++) {
        await new Promise((r) => setTimeout(r, 10));
        ready180 = galley180.children.length > 0;
      }
      assert.ok(ready180, 'the stubbed dashboard rendered the bundles overview');

      const flat180 = (el, out = []) => { out.push(el); for (const c of el.children || []) flat180(c, out); return out; };
      const part180 = (label, nodes) => nodes.find((e) => e.attrs && e.attrs['aria-label'] === label);
      const block180 = (nodes, name) => nodes.filter((e) => e.attrs && e.attrs.class === 'project')
        .find((b) => b.children[0].children[0].textContent === name);
      // The effective lists sit inside the block's closed disclosure, so search descendants.
      const kindRows180 = (block, label) => {
        const kb = flat180(block).find((c) => c.attrs && c.attrs.class === 'kind-block' && c.children[0].textContent === label);
        return kb ? kb.children.find((c) => c.tag === 'ul').children.filter((c) => c.tag === 'li') : [];
      };
      const items180 = (block, label) => kindRows180(block, label).map((li) => li.children[0].textContent);
      const aside180 = (block, label, item) => {
        const li = kindRows180(block, label).find((r) => r.children[0].textContent === item);
        return li ? li.children[1].textContent : null;
      };
      const settle180 = async (cond) => {
        for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
        return cond();
      };
      // One action end to end: the POST body comes back, the success answer re-renders the
      // sheet, and afterWrite re-fetched /api/files.
      const doAction180 = async (act) => {
        const n = posts180.length;
        const g0 = gets180.filter((g) => g.url.includes('/api/files')).length;
        const before = galley180.children[0];
        act();
        assert.ok(await settle180(() => posts180.length > n), 'the action POSTed /api/bundle');
        assert.ok(await settle180(() => galley180.children[0] !== before), 'the success answer re-rendered the overview');
        assert.ok(gets180.filter((g) => g.url.includes('/api/files')).length > g0, 'afterWrite re-fetched /api/files');
        return posts180[n].body;
      };
      // The result note the action leaves in its section status line: a fresh element
      // after the re-render, found by its data-note-slot marker (runBundleAction).
      const noteIn180 = (label, slot) => {
        const part = part180(label, flat180(galley180.children[0]));
        return part ? flat180(part).find((e) => e.attrs && e.attrs['data-note-slot'] === slot
          && e.attrs.role === 'alert' && String(e.attrs.class || '').startsWith('status')) : null;
      };

      // 1. The Bundles part: one line per bundle with its count, its users, and its file
      // links; no per-item controls and no create form on the Overview.
      const nodes1 = flat180(galley180.children[0]);
      const totals1 = nodes1.find((e) => e.attrs && e.attrs.class === 'totals');
      assert.ok(totals1 && totals1.textContent.includes('2 bundles'), 'the counts line shows the bundle count');
      const bundlesPart1 = part180('Bundles', nodes1);
      assert.ok(bundlesPart1, 'the Bundles part renders');
      const lines1 = flat180(bundlesPart1).find((e) => e.tag === 'ul' && e.attrs.class === 'kind-list bundle-list').children;
      assert.deepEqual(lines1.map((li) => [li.children[0].textContent, li.children[1].textContent]),
        [['core', '6 items · used by every project'], ['gamedev-2d', '5 items · used by alpha']], 'each bundle line names its count and its users');
      const fileLinks1 = flat180(bundlesPart1).filter((e) => e.tag === 'a' && String(e.attrs.href || '').startsWith('#/file/bundles/'));
      assert.equal(fileLinks1.length, 9, 'every list-file name links into the editor');
      assert.ok(fileLinks1.some((a) => a.attrs.href === '#/file/bundles/gamedev-2d/skills.txt'));
      assert.ok(flat180(bundlesPart1).every((e) => e.tag !== 'button' && e.tag !== 'select' && e.tag !== 'form'), 'the Bundles part carries no per-item controls');
      assert.ok(!nodes1.some((e) => e.textContent === 'New bundle name'), 'the Overview has no create-bundle form (the index + creates bundles)');

      // 2. The "Not in any bundle" part: exactly the shelf-flagged skill and plugin, each
      // with its picker and button.
      const shelfPart2 = part180('Not in any bundle', nodes1);
      assert.ok(shelfPart2, 'the Not in any bundle part renders');
      const shelfRows2 = shelfPart2.children.find((c) => c.tag === 'ul').children.filter((c) => c.tag === 'li');
      assert.deepEqual(shelfRows2.map((li) => li.children[0].textContent), ['mshelf', 'loneplug']);
      assert.deepEqual(shelfRows2.map((li) => li.children.find((c) => c.tag === 'select').attrs['aria-label']),
        ['Choose a bundle for mshelf', 'Choose a bundle for loneplug']);
      assert.ok(shelfRows2.every((li) => li.children.some((c) => c.tag === 'button' && c.textContent === 'Add to bundle')));

      // 3. The alpha block: core as a fixed chip, its own bundle as a removable chip, an
      // Add bundle picker without core or carried bundles, and the effective rows in a
      // disclosure that names the item count.
      const alpha3 = block180(nodes1, 'alpha');
      assert.ok(alpha3, 'the alpha project block renders');
      const chips3 = flat180(alpha3).find((e) => e.tag === 'ul' && e.attrs['aria-label'] === 'Bundles of alpha');
      assert.ok(chips3, 'the bundles render as a chip row');
      const fixed3 = chips3.children.find((c) => c.attrs && c.attrs.class === 'chip fixed');
      assert.ok(fixed3 && fixed3.textContent === 'coreevery project' && !flat180(fixed3).some((e) => e.tag === 'button'), 'core is a fixed chip without a remove control');
      assert.ok(flat180(alpha3).some((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Remove gamedev-2d from alpha'), 'a carried bundle has a remove control');
      const pick3 = flat180(alpha3).find((e) => e.tag === 'select' && e.attrs['aria-label'] === 'Add a bundle to alpha');
      const opts3 = pick3.children.filter((c) => c.tag === 'option');
      assert.equal(opts3[0].textContent, 'Add bundle…');
      assert.deepEqual(opts3.map((o) => o.attrs.value), [''], 'neither core nor a carried bundle is offered');
      const eff3 = flat180(alpha3).find((e) => e.tag === 'details' && e.attrs.class === 'effective');
      assert.ok(eff3 && !eff3.open && eff3.children[0].textContent === '9 items from these bundles', 'the effective list folds into a closed disclosure with its count');
      assert.equal(aside180(alpha3, 'Skills', 'shared'), 'from core');
      assert.equal(aside180(alpha3, 'Skills', 'workeronly'), 'from workers/alpha');
      assert.equal(aside180(alpha3, 'Apt', 'libsdl2'), 'from gamedev-2d');

      // 4. Every control posts its exact body; each success re-renders and re-fetches the index,
      // and leaves its result note in the section's status line on the Overview (elsewhere the
      // note rides the press bar or the sheet head, blocks 7 and 8 below).
      // a. Remove gamedev-2d from alpha with its chip control.
      const unassign4a = flat180(block180(flat180(galley180.children[0]), 'alpha')).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Remove gamedev-2d from alpha');
      assert.deepEqual(await doAction180(() => unassign4a.fire('click')),
        { action: 'unassign', project: 'alpha', bundle: 'gamedev-2d' });
      const note4a = noteIn180('Projects', 'projects');
      assert.ok(note4a && note4a.attrs.class === 'status' && note4a.textContent === 'Pushed ddddddd. agent-data has the change.',
        'the unassign note lands in the Projects status line');
      // b. Add the shelf skill mshelf to core from its row.
      const shelf4b = part180('Not in any bundle', flat180(galley180.children[0]));
      const row4b = flat180(shelf4b).find((e) => e.tag === 'li' && e.children[0].textContent === 'mshelf');
      row4b.children.find((c) => c.tag === 'select').value = 'core';
      assert.deepEqual(await doAction180(() => row4b.children.find((c) => c.tag === 'button' && c.textContent === 'Add to bundle').fire('click')),
        { action: 'add', kind: 'skill', name: 'mshelf', bundle: 'core' });
      const note4b = noteIn180('Not in any bundle', 'shelf');
      assert.ok(note4b && note4b.attrs.class === 'status' && note4b.textContent === 'Pushed ddddddd. agent-data has the change.',
        'the shelf add note lands in the shelf status line');
      // c. Add gamedev-2d to beta: choosing a bundle first enables the Add button.
      const beta4c = block180(flat180(galley180.children[0]), 'beta');
      const pick4c = flat180(beta4c).find((e) => e.tag === 'select' && e.attrs['aria-label'] === 'Add a bundle to beta');
      assert.deepEqual(pick4c.children.filter((c) => c.tag === 'option').map((o) => o.attrs.value), ['', 'gamedev-2d']);
      const add4c = flat180(beta4c).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Add the chosen bundle to beta');
      pick4c.value = 'gamedev-2d';
      pick4c.fire('change');
      assert.equal(add4c.disabled, false, 'choosing a bundle enables Add');
      assert.deepEqual(await doAction180(() => add4c.fire('click')), { action: 'assign', project: 'beta', bundle: 'gamedev-2d' });
      const note4c = noteIn180('Projects', 'projects');
      assert.ok(note4c && note4c.attrs.class === 'status' && note4c.textContent === 'Pushed ddddddd. agent-data has the change.',
        'the assign note lands in the Projects status line');
      // A committed action whose push failed: the note stays beside the control and
      // carries the alert style with the server's warning (ALAT-369).
      pushFails180 = 'the push failed: no upstream for main';
      const unassign4d = flat180(block180(flat180(galley180.children[0]), 'alpha')).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Remove gamedev-2d from alpha');
      assert.deepEqual(await doAction180(() => unassign4d.fire('click')),
        { action: 'unassign', project: 'alpha', bundle: 'gamedev-2d' });
      const note4d = noteIn180('Projects', 'projects');
      assert.ok(note4d && note4d.attrs.class === 'status alert'
        && note4d.textContent === 'Committed ddddddd, but did not push: the push failed: no upstream for main',
        'a failed push leaves the alert-styled warning in the Projects status line');
      // e. Create a bundle from the index + on the bundles folder: the tree form and its
      // status line die with the re-render, so the note lands in the Bundles section.
      const tree180 = document180.getElementById('tree');
      const addBundle180 = flat180(tree180).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'New bundle');
      assert.ok(addBundle180, 'the bundles folder carries the + create control');
      addBundle180.fire('click');
      const createForm180 = spawned180.find((e) => e.tag === 'form' && e.attrs.class === 'tree-new');
      assert.ok(createForm180, 'the press opens the inline name field');
      const nameInput180 = createForm180.children.find((c) => c.tag === 'input' && c.attrs['aria-label'] === 'New bundle name');
      assert.ok(nameInput180, 'the form carries the bundle name field');
      nameInput180.value = 'newkit';
      assert.deepEqual(await doAction180(() => createForm180.fire('submit', { preventDefault() {} })), { action: 'create', name: 'newkit' });
      const note4e = noteIn180('Bundles', 'bundles');
      assert.ok(note4e && note4e.attrs.class === 'status' && note4e.textContent === 'Pushed ddddddd. agent-data has the change.',
        'the create note lands in the Bundles status line');

      // 5. A refused action: the Projects status carries the message, the button unlocks again.
      failAt180 = posts180.length + 1;
      const beta5 = block180(flat180(galley180.children[0]), 'beta');
      const pick5 = flat180(beta5).find((e) => e.tag === 'select' && e.attrs['aria-label'] === 'Add a bundle to beta');
      const add5 = flat180(beta5).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Add the chosen bundle to beta');
      pick5.value = 'gamedev-2d';
      pick5.fire('change');
      const n5 = posts180.length;
      add5.fire('click');
      assert.ok(await settle180(() => posts180.length > n5), 'the refused action still POSTed');
      assert.deepEqual(posts180[n5].body, { action: 'assign', project: 'beta', bundle: 'gamedev-2d' });
      assert.ok(await settle180(() => add5.disabled === false && add5.disabledFlips.at(-2) === true), 'the pressed button is re-enabled');
      const projects5 = part180('Projects', flat180(galley180.children[0]));
      const status5 = flat180(projects5).find((e) => e.attrs && e.attrs.class === 'status error' && e.attrs.role === 'alert');
      assert.ok(status5, 'the Projects section status shows the refusal');
      assert.equal(status5.textContent, 'bundles/web: unknown skill "ghost"');

      // 6. Without bundles in the state, the Bundles part shows the turn-on note,
      // the confirm step, and its button instead of the board (specs/bundles.md
      // "Turn on bundles", ALAT-192); the Shelf and every picker stay away.
      const beforePlain6 = galley180.children[0];
      globalThis.fetch = plainFetch180;
      await import('./web/app.js?alat180plain');
      assert.ok(await settle180(() => {
        const s = galley180.children[0];
        return s && s !== beforePlain6 && part180('Projects', flat180(s)) && !part180('Not in any bundle', flat180(s));
      }), 'the plain overview rendered');
      const plain6 = flat180(galley180.children[0]);
      const bundlesPart6 = part180('Bundles', plain6);
      assert.ok(bundlesPart6, 'the Bundles part renders without bundles');
      assert.ok(!part180('Not in any bundle', plain6), 'no Not in any bundle part without bundles');
      assert.ok(!plain6.some((e) => e.textContent === 'New bundle name'), 'no create-bundle field without bundles');
      assert.ok(plain6.every((e) => e.tag !== 'select'), 'no assign picker anywhere without bundles');
      assert.ok(plain6.some((e) => e.attrs && e.attrs.class === 'note' && e.textContent.includes('Bundles mode assigns')), 'the note explains what bundles mode does');
      const turnOn6 = flat180(bundlesPart6).find((e) => e.tag === 'button' && e.attrs.id === 'turn-on-bundles');
      assert.ok(turnOn6 && !turnOn6.hidden, 'the Turn on bundles button renders visible');
      const confirm6 = () => flat180(bundlesPart6).find((e) => e.attrs && e.attrs.class === 'confirm');
      assert.ok(confirm6() && confirm6().hidden, 'the confirm starts hidden');
      turnOn6.fire('click');
      assert.ok(confirm6() && !confirm6().hidden, 'the press reveals the confirm');
      const confirmText6 = confirm6().textContent;
      assert.ok(confirmText6.includes('alate: turn on bundles with core'), 'the confirm names the commit');
      assert.ok(confirmText6.includes('Nothing changes until items move out of core'), 'the confirm says nothing changes until items move out of core');
      const cancel6 = flat180(confirm6()).find((e) => e.tag === 'button' && e.textContent === 'Cancel');
      const yes6 = flat180(confirm6()).find((e) => e.tag === 'button' && e.textContent === 'Turn on bundles');
      assert.ok(cancel6 && yes6, 'the confirm carries its two buttons');
      const plainPosts180 = [];
      const turnFetch180 = async (url, opts = {}) => {
        const u = String(url);
        if (String(opts.method || 'GET').toUpperCase() === 'POST' && u.includes('/api/bundle')) {
          plainPosts180.push(JSON.parse(opts.body));
          return plainPosts180.length === 1
            ? { ok: true, status: 200, json: async () => ({ ok: true, commit: 'e'.repeat(64), pushed: true, state: state180 }) }
            : { ok: false, status: 409, json: async () => ({ error: 'bundles: the data repo already holds bundles content' }) };
        }
        return plainFetch180(url, opts);
      };
      const plainPosts0 = plainPosts180.length;
      globalThis.fetch = turnFetch180;
      cancel6.fire('click');
      assert.ok(confirm6().hidden, 'Cancel hides the confirm');
      assert.equal(plainPosts180.length, plainPosts0, 'Cancel POSTs nothing');
      turnOn6.fire('click');
      assert.ok(!confirm6().hidden, 'the confirm reveals again for the real press');
      const sheetBeforeTurn = galley180.children[0];
      yes6.fire('click');
      assert.ok(await settle180(() => plainPosts180.length > plainPosts0), 'the confirmed action POSTed /api/bundle');
      assert.deepEqual(plainPosts180[plainPosts0], { action: 'turn-on' });
      assert.ok(await settle180(() => galley180.children[0] !== sheetBeforeTurn), 'the success answer re-rendered the overview');
      const afterTurn6 = flat180(galley180.children[0]);
      const board6 = part180('Bundles', afterTurn6);
      assert.ok(board6, 'the success answer shows the bundles board');
      assert.ok(flat180(board6).some((e) => e.tag === 'li' && e.children[0] && e.children[0].attrs && e.children[0].attrs.class === 'item' && e.children[0].textContent === 'core'), 'the board lists the core bundle line from the answer state');
      assert.ok(!afterTurn6.some((e) => e.attrs && e.attrs.id === 'turn-on-bundles'), 'no turn-on button after bundles exist');
      const note6 = flat180(board6).find((e) => e.attrs && e.attrs['data-note-slot'] === 'bundles' && e.attrs.class === 'status');
      assert.ok(note6 && note6.textContent === 'Pushed eeeeeee. agent-data has the change.',
        'the turn-on note lands in the Bundles status line of the new board');
      // A refused turn-on (a stale page racing a second click): the refusal lands
      // in the section status, the button unlocks, and nothing re-renders.
      const refusedFetch192 = async (url, opts = {}) => {
        const u = String(url);
        if (String(opts.method || 'GET').toUpperCase() === 'POST' && u.includes('/api/bundle')) {
          plainPosts180.push(JSON.parse(opts.body));
          return { ok: false, status: 409, json: async () => ({ error: 'bundles: the data repo already holds bundles content' }) };
        }
        return plainFetch180(url, opts);
      };
      globalThis.fetch = refusedFetch192;
      const beforeRefused6 = galley180.children[0];
      await import('./web/app.js?alat192refused');
      assert.ok(await settle180(() => {
        const s = galley180.children[0];
        return s && s !== beforeRefused6 && part180('Bundles', flat180(s)) &&
          flat180(part180('Bundles', flat180(s))).some((e) => e.attrs && e.attrs.id === 'turn-on-bundles');
      }), 'the plain overview with the turn-on section rendered again');
      const turnOnRefused6 = flat180(part180('Bundles', flat180(galley180.children[0]))).find((e) => e.attrs && e.attrs.id === 'turn-on-bundles');
      turnOnRefused6.fire('click');
      const confirmRefused6 = () => flat180(part180('Bundles', flat180(galley180.children[0]))).find((e) => e.attrs && e.attrs.class === 'confirm');
      assert.ok(await settle180(() => confirmRefused6() && !confirmRefused6().hidden), 'the confirm revealed again');
      const yesRefused6 = flat180(confirmRefused6()).find((e) => e.tag === 'button' && e.textContent === 'Turn on bundles');
      const nRefused = plainPosts180.length;
      yesRefused6.fire('click');
      assert.ok(await settle180(() => plainPosts180.length > nRefused), 'the refused click still POSTed');
      assert.deepEqual(plainPosts180[nRefused], { action: 'turn-on' });
      assert.ok(await settle180(() => yesRefused6.disabled === false), 'the refused button is re-enabled');
      const statusRefused6 = flat180(part180('Bundles', flat180(galley180.children[0]))).find((e) => e.attrs && e.attrs.class === 'status error' && e.attrs.role === 'alert');
      assert.ok(statusRefused6, 'the refusal lands in the section status');
      assert.equal(statusRefused6.textContent, 'bundles: the data repo already holds bundles content');
      const plainBlocks6 = plain6.filter((e) => e.attrs && e.attrs.class === 'project');
      assert.equal(plainBlocks6.length, 2, 'the project blocks still render read-only');

      // 7. A visitor who moves during the commit sees the note on the view that is current
      // when it lands (the updates view here); it never lingers for a later, unrelated view.
      // The POST parks on holdPost180 while the hash moves (ALAT-369 send-back).
      globalThis.fetch = fetch180;
      const beforeMove7 = galley180.children[0];
      await import('./web/app.js?alat369move');
      assert.ok(await settle180(() => galley180.children[0] !== beforeMove7
        && part180('Projects', flat180(galley180.children[0]))), 'the bundles overview rendered again');
      pushFails180 = 'the push failed: no upstream for main';
      const posts7 = posts180.length;
      let release7 = null;
      holdPost180 = new Promise((r) => { release7 = r; });
      const unassign7 = flat180(block180(flat180(galley180.children[0]), 'alpha')).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Remove gamedev-2d from alpha');
      unassign7.fire('click');
      assert.ok(await settle180(() => posts180.length > posts7), 'the action POSTed and holds mid-commit');
      location.hash = '#/updates'; // the move, while the commit runs
      release7();
      assert.ok(await settle180(() => {
        const head = flat180(galley180.children[0]).find((e) => e.attrs && e.attrs.class === 'sheet-head');
        return head && flat180(head).some((e) => e.attrs && e.attrs.role === 'status');
      }), 'the answer rendered the updates view the visitor moved to');
      const head7 = flat180(galley180.children[0]).find((e) => e.attrs && e.attrs.class === 'sheet-head');
      const note7 = flat180(head7).find((e) => e.attrs && e.attrs.role === 'status');
      assert.ok(note7 && note7.attrs.class === 'lede'
        && note7.textContent === 'Committed ddddddd, but did not push: the push failed: no upstream for main',
        'the failed-push note shows on the updates view, not on a later one');

      // 8. A bundle created from the index + while a file view is open shows its note in
      // the press bar: the tree form dies with the re-render and no section slot exists
      // on the file view (ALAT-369 send-back).
      location.hash = '#/file/bundles/gamedev-2d/skills.txt';
      fileGet180 = { path: 'bundles/gamedev-2d/skills.txt', content: 'bundled\nshelfy\n', hash: 'f'.repeat(64), binary: false, bytes: 15 };
      const beforeFile8 = galley180.children[0];
      await import('./web/app.js?alat369file');
      // The file view mounts several top-level galley children, so walk from the galley.
      assert.ok(await settle180(() => {
        const s = galley180.children[0];
        return s && s !== beforeFile8 && flat180(galley180).some((e) => e.attrs && e.attrs.class === 'press');
      }), 'the file view rendered with its editor');
      const addBundle8 = flat180(tree180).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'New bundle');
      assert.ok(addBundle8, 'the bundles folder carries the + create control on the file view');
      addBundle8.fire('click');
      const form8 = spawned180.filter((e) => e.tag === 'form' && e.attrs.class === 'tree-new').pop();
      assert.ok(form8, 'the press opens the inline name field');
      const input8 = form8.children.find((c) => c.tag === 'input' && c.attrs['aria-label'] === 'New bundle name');
      assert.ok(input8, 'the form carries the bundle name field');
      input8.value = 'viewkit';
      assert.deepEqual(await doAction180(() => form8.fire('submit', { preventDefault() {} })), { action: 'create', name: 'viewkit' });
      assert.ok(await settle180(() => {
        const press = flat180(galley180).find((e) => e.attrs && e.attrs.class === 'press');
        const st = press && flat180(press).find((e) => e.attrs && String(e.attrs.class || '').startsWith('status'));
        return st && String(st.textContent).includes('Pushed');
      }), 'the create note lands in the press bar of the file view');
      const press8 = flat180(galley180).find((e) => e.attrs && e.attrs.class === 'press');
      const status8 = flat180(press8).find((e) => e.attrs && String(e.attrs.class || '').startsWith('status'));
      assert.equal(status8.textContent, 'Pushed ddddddd. agent-data has the change.');

      // 9. A binary file view has no press bar: the pushed note rides the binary view's
      // sheet head and flash is spent, so no stale note waits for a later, unrelated
      // view (ALAT-393).
      location.hash = '#/file/bundles/core/apt.txt';
      fileGet180 = { path: 'bundles/core/apt.txt', content: '', hash: 'a'.repeat(64), binary: true, bytes: 40 };
      const beforeFile9 = galley180.children[0];
      const app393 = await import('./web/app.js?alat393binary');
      assert.ok(await settle180(() => {
        const s = galley180.children[0];
        return s && s !== beforeFile9 && flat180(galley180).some((e) => e.attrs && String(e.attrs.class || '').split(' ').includes('binary'));
      }), 'the binary file view rendered its binary pane');
      const addBundle9 = flat180(tree180).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'New bundle');
      assert.ok(addBundle9, 'the bundles folder carries the + create control on the binary file view');
      addBundle9.fire('click');
      const form9 = spawned180.filter((e) => e.tag === 'form' && e.attrs.class === 'tree-new').pop();
      const input9 = form9.children.find((c) => c.tag === 'input' && c.attrs['aria-label'] === 'New bundle name');
      input9.value = 'binview';
      assert.deepEqual(await doAction180(() => form9.fire('submit', { preventDefault() {} })), { action: 'create', name: 'binview' });
      const head9 = flat180(galley180).find((e) => e.attrs && String(e.attrs.class || '').split(' ').includes('sheet-head'));
      const note9 = head9 && flat180(head9).find((e) => e.attrs && e.attrs.role === 'status');
      assert.ok(note9 && note9.attrs.class === 'lede'
        && note9.textContent === 'Pushed ddddddd. agent-data has the change.',
        "the pushed note shows in the binary view's sheet head");
      assert.equal(app393.flashPending(), null, 'the binary view spent the note; flash holds nothing for a later view');

      // 10. A file view whose load failed has no press bar either: the note rides the
      // error sheet head and flash is spent (ALAT-393). The stub answers 404 for every
      // GET /api/file, so the boot fails the load and the action's re-render fails it again.
      const failFile10 = async (url, opts = {}) => {
        const u = String(url);
        if (String(opts.method || 'GET').toUpperCase() === 'GET' && u.includes('/api/file?')) {
          return { ok: false, status: 404, json: async () => ({ error: 'no such file' }) };
        }
        return fetch180(url, opts);
      };
      globalThis.fetch = failFile10;
      location.hash = '#/file/projects/projects.json';
      const beforeFile10 = galley180.children[0];
      const app10 = await import('./web/app.js?alat393error');
      assert.ok(await settle180(() => {
        const s = galley180.children[0];
        return s && s !== beforeFile10 && flat180(s).some((e) => e.attrs
          && e.attrs.class === 'lede alert' && String(e.textContent).startsWith('This file is not in the imported snapshot'));
      }), 'the failed file view rendered its error sheet');
      const addBundle10 = flat180(tree180).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'New bundle');
      assert.ok(addBundle10, 'the bundles folder carries the + create control on the failed file view');
      addBundle10.fire('click');
      const form10 = spawned180.filter((e) => e.tag === 'form' && e.attrs.class === 'tree-new').pop();
      const input10 = form10.children.find((c) => c.tag === 'input' && c.attrs['aria-label'] === 'New bundle name');
      input10.value = 'errview';
      assert.deepEqual(await doAction180(() => form10.fire('submit', { preventDefault() {} })), { action: 'create', name: 'errview' });
      assert.ok(await settle180(() => {
        const head = flat180(galley180).find((e) => e.attrs && String(e.attrs.class || '').split(' ').includes('sheet-head'));
        const note = head && flat180(head).find((e) => e.attrs && e.attrs.role === 'status');
        return note && note.textContent === 'Pushed ddddddd. agent-data has the change.';
      }), "the pushed note shows in the failed view's sheet head");
      const head10 = flat180(galley180).find((e) => e.attrs && String(e.attrs.class || '').split(' ').includes('sheet-head'));
      const note10 = head10 && flat180(head10).find((e) => e.attrs && e.attrs.role === 'status');
      assert.ok(note10 && note10.attrs.class === 'lede', 'the failed view carries the note as its one-shot status');
      assert.equal(app10.flashPending(), null, 'the failed view spent the note; flash holds nothing for a later view');
    } finally {
      for (const [g, d] of Object.entries(saved180)) {
        if (d) Object.defineProperty(globalThis, g, d);
        else delete globalThis[g];
      }
    }
  }

  // 82. The poll guard (ALAT-370): the 60 s poll must not repaint a galley that holds
  // unfinished input, and a bundle action must hold busy for its whole commit window
  // (saveFile and deleteFile do that through setBusy; runBundleAction never did), so a
  // tick during a commit cannot replace the section status with a detached element.
  // Same listener-recording boot as section 81, with these stub differences: setInterval
  // captures the poll callback so the test fires ticks directly, requestAnimationFrame
  // captures the paint flush for the editor draft, querySelector matches the selectors
  // the tick's guards and paint's dirty marker read ('.tree-new', '.tree-new input',
  // '.confirm:not([hidden])', 'a[aria-current="page"]') while everything else gets the
  // fresh element answer that renderShell expects, querySelectorAll walks the rendered
  // subtree for bare tag selectors so the picker guard runs against real selects,
  // elements carry parent pointers and isConnected so paint and newEntryButton work,
  // and the fetch stub can hold GET /api/state and POST /api/bundle, so a write can be
  // started while a tick's request pends. The tick's shared tickBlocked() predicate is
  // pinned directly, with the name field open and after Escape closed it.
  {
    const ids182 = new Map();
    const globals182 = ['document', 'window', 'Node', 'navigator', 'matchMedia', 'localStorage', 'location', 'setInterval', 'requestAnimationFrame', 'fetch'];
    const saved182 = Object.fromEntries(globals182.map((g) => [g, Object.getOwnPropertyDescriptor(globalThis, g)]));
    class StubNode182 {}
    class StubText182 extends StubNode182 {
      constructor(text) { super(); this.text = text; }
      get textContent() { return this.text; }
    }
    class StubEl182 extends StubNode182 {
      constructor(tag) {
        super();
        this.tag = tag;
        this.children = [];
        this.attrs = {};
        this.dataset = {};
        this.style = { setProperty() {} };
        this.hidden = false;
        this.scrollTop = 0;
        this.isConnected = true; // paint() bails on a detached textarea, so the stub stays attached
        this._text = null;
        this.listeners = {};
      }
      get textContent() { return this._text != null ? this._text : this.children.map((c) => c.textContent).join(''); }
      set textContent(v) { this._text = String(v); this.children.length = 0; }
      get className() { return this.attrs.class || ''; }
      set className(v) { this.attrs.class = v; }
      get classList() { return { toggle() {}, remove() {}, add() {}, contains: () => false }; }
      get disabled() { return this._disabled182; }
      set disabled(v) { this._disabled182 = v === true; }
      get value() { return this.attrs.value || ''; }
      set value(v) { this.attrs.value = String(v); }
      get firstChild() { return this.children[0]; }
      get title() { return this.attrs.title || ''; }
      set title(v) { this.attrs.title = v; }
      setAttribute(k, v) { this.attrs[k] = v; }
      removeAttribute(k) { delete this.attrs[k]; }
      getAttribute(k) { return this.attrs[k] != null ? this.attrs[k] : null; }
      append(...kids) {
        for (const k of kids) {
          if (k == null || k === false) continue;
          const node = k instanceof StubNode182 ? k : new StubText182(String(k));
          node.parent = this;
          this.children.push(node);
        }
      }
      // newEntryButton's form lands beside the folder summary: parent-aware insert.
      after(...nodes) {
        if (!this.parent) return;
        let at = this.parent.children.indexOf(this) + 1;
        for (const n of nodes) { n.parent = this.parent; this.parent.children.splice(at++, 0, n); }
      }
      remove() { if (this.parent) { const at = this.parent.children.indexOf(this); if (at >= 0) this.parent.children.splice(at, 1); this.parent = null; } }
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
      fire(type, ev) { for (const fn of this.listeners[type] || []) fn(ev || { preventDefault() {} }); }
      focus() {}
      subtree() { const out = []; const walk = (el) => { out.push(el); for (const c of el.children || []) walk(c); }; walk(this); return out; }
      contains(node) { return node != null && this.subtree().includes(node); }
      querySelector(sel) {
        if (sel === '.confirm:not([hidden])') return this.subtree().find((el) => el.attrs && el.attrs.class === 'confirm' && !el.hidden) ?? null;
        if (sel === '.tree-new') return this.subtree().find((el) => el.attrs && el.attrs.class === 'tree-new') ?? null;
        if (sel === 'a[aria-current="page"]') return this.subtree().find((el) => el.attrs && el.attrs['aria-current'] === 'page') ?? null;
        if (sel === '.tree-new input') {
          const form = this.subtree().find((el) => el.attrs && el.attrs.class === 'tree-new');
          return form ? form.children.find((c) => c.tag === 'input') ?? null : null;
        }
        return new StubEl182('div'); // renderShell's [data-view="updates"] probe and friends
      }
      // Bare tag selectors walk the rendered subtree ('select' for galleyInUse, 'a' for renderShell).
      querySelectorAll(sel) {
        if (/^[a-zA-Z][\w-]*$/.test(String(sel))) return this.subtree().filter((el) => el.tag === sel);
        return [];
      }
    }
    const document182 = {
      documentElement: new StubEl182('html'),
      body: new StubEl182('body'),
      hidden: false,
      activeElement: null,
      createElement: (tag) => new StubEl182(tag),
      createTextNode: (t) => new StubText182(String(t)),
      createDocumentFragment: () => new StubEl182('#fragment'),
      getElementById: (id) => {
        if (!ids182.has(id)) ids182.set(id, new StubEl182('div'));
        return ids182.get(id);
      },
    };
    const now182 = new Date().toISOString();
    const state182 = {
      source: { kind: 'repo', name: 'demo/data', ref: 'main', importedSha: 'c'.repeat(64), importedAt: now182 },
      updates: { updates: [], checkedAt: now182 },
      inventory: {
        rules: [], warnings: [],
        user: {
          configFiles: [], others: [], extensions: [],
          skills: [
            { path: 'user/omp/agent/skills/shared/SKILL.md', name: 'shared', description: 'Installs everywhere.', origin: 'https://github.com/demo/shared', bundles: ['core'], shelf: false },
            { path: 'user/omp/agent/skills/mshelf/SKILL.md', name: 'mshelf', description: 'Waiting on the shelf.', origin: 'https://github.com/demo/mshelf', bundles: [], shelf: true },
          ],
          plugins: [],
        },
        bundles: [
          { name: 'core', files: ['skills.txt'], skills: ['shared'], plugins: [], items: { apt: [], tools: [], env: [], requirements: [] } },
          { name: 'media', files: ['skills.txt'], skills: [], plugins: [], items: { apt: [], tools: [], env: [], requirements: [] } },
        ],
        projects: {
          contextFiles: [],
          named: [
            { name: 'alpha', extras: 0, files: 0, live: 'off', bundles: [], entries: [], effective: { skills: [{ item: 'shared', source: 'core' }], plugins: [], apt: [], env: [], requirements: [], tools: [] } },
          ],
        },
      },
    };
    const files182 = [{ path: 'apt.txt', bytes: 40 }, { path: 'bundles/core/skills.txt', bytes: 24 }, { path: 'bundles/media/skills.txt', bytes: 24 }];
    // The plain boot's state: the same repo with no bundles and no shelf flag, so the
    // Bundles part renders the turn-on step and its confirm instead of the board.
    const plainState182 = {
      source: state182.source,
      updates: state182.updates,
      inventory: {
        rules: [], warnings: [],
        user: {
          configFiles: [], others: [], extensions: [],
          skills: state182.inventory.user.skills.map((s) => ({ path: s.path, name: s.name, description: s.description, origin: s.origin })),
          plugins: [],
        },
        bundles: [],
        projects: { contextFiles: [], named: [{ name: 'alpha', extras: 0, files: 0, live: 'off', bundles: [], entries: [] }] },
      },
    };
    const posts182 = [];
    const gets182 = [];
    let plain182 = false;      // per-boot /api/state answer: plainState182 when true
    let hold182 = false;       // the next POST /api/bundle stays pending until released
    let release182 = null;
    let refuse182 = false;     // the next POST /api/bundle answers the 400 shape
    let holdState182 = false;  // the next GET /api/state stays pending until released
    let releaseState182 = null;
    const fetch182 = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      if (method === 'POST' && u.includes('/api/bundle')) {
        posts182.push(JSON.parse(opts.body));
        if (hold182) return new Promise((res) => { release182 = res; });
        if (refuse182) return { ok: false, status: 400, json: async () => ({ error: 'bundles/core: unknown skill "ghost"' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, commit: 'f'.repeat(64), pushed: true, state: state182 }) };
      }
      if (method === 'GET') gets182.push({ url: u });
      if (method === 'GET' && u.includes('/api/state') && holdState182) return new Promise((res) => { releaseState182 = res; });
      if (method === 'GET' && u.includes('/api/file?')) {
        return { ok: true, status: 200, json: async () => ({ path: decodeURIComponent(u.split('path=')[1] || ''), hash: 'a'.repeat(64), content: '---\ndescription: Installs everywhere.\n---\n# shared\n', binary: false, bytes: 56 }) };
      }
      const st = plain182 ? plainState182 : state182;
      const out = u.includes('/api/state') ? st : u.includes('/api/files') ? { files: files182 } : u.includes('/api/settings') ? {} : null;
      return { ok: true, status: 200, json: async () => out };
    };
    let tick182 = null;
    let raf182 = null;
    try {
      Object.assign(globalThis, {
        document: document182,
        window: { addEventListener() {} },
        Node: StubNode182,
        navigator: {},
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        localStorage: { getItem: () => null, setItem() {} },
        location: { hash: '#/' },
        setInterval: (fn) => { tick182 = fn; return 0; },
        requestAnimationFrame: (fn) => { raf182 = fn; return 0; },
      });
      globalThis.fetch = fetch182;
      const app182 = await import('./web/app.js?alat370guard');
      const galley182 = document182.getElementById('galley');
      const settle182 = async (cond) => {
        for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
        return cond();
      };
      assert.ok(await settle182(() => galley182.children.length > 0), 'the stubbed dashboard rendered the bundles overview');
      const flat182 = (el, out = []) => { out.push(el); for (const c of el.children || []) flat182(c, out); return out; };

      // a. A fresh board holds nothing: no picker moved off its first option, no confirm
      // open, no focus inside the galley.
      assert.equal(app182.galleyInUse(), false, 'a fresh overview is not in use');

      // b. The picker branch, against the real rendered subtree: the alpha Add bundle
      // picker is a rendered select, so a wrong selector here ('input', say) cannot
      // pass. A select moved past its first option (the "Add bundle…" placeholder, or a
      // shelf picker moved off its first bundle) holds the galley; a select at its
      // fresh-render state does not.
      const alphaPick182 = () => flat182(galley182.children[0]).find((e) => e.tag === 'select' && e.attrs && e.attrs['aria-label'] === 'Add a bundle to alpha');
      assert.ok(alphaPick182(), 'the alpha Add bundle picker rendered');
      assert.deepEqual(galley182.querySelectorAll('select').map((s) => s.attrs['aria-label']).filter((l) => l === 'Add a bundle to alpha').length, 1, 'querySelectorAll walks the rendered subtree');
      alphaPick182().selectedIndex = 1; // the visitor chose 'media'
      assert.equal(app182.galleyInUse(), true, 'a picker moved off its first option holds the galley');
      alphaPick182().selectedIndex = 0;
      assert.equal(app182.galleyInUse(), false, 'pickers at their fresh-render state do not hold the galley');

      // b2. The moved picker holds the sheet across a whole tick, and frees it again at
      // its fresh-render state.
      alphaPick182().selectedIndex = 1;
      const sheetWithPick182 = galley182.children[0];
      await tick182();
      assert.equal(galley182.children[0], sheetWithPick182, 'a moved picker holds the sheet across a tick');
      alphaPick182().selectedIndex = 0;
      await tick182();
      assert.ok(galley182.children[0] !== sheetWithPick182, 'the tick repaints once the picker is back at its fresh-render state');

      // c. The focus branch, against real rendered elements: a shelf Add button holds
      // the galley, focus outside it does not, and focus on the galley element itself
      // (#galley has tabindex=-1, so a click on blank space or the skip link lands
      // there) holds no input and does not block the repaint.
      const shelfBtn182 = flat182(galley182.children[0]).find((e) => e.tag === 'button' && e.textContent === 'Add to bundle');
      assert.ok(shelfBtn182, 'the shelf Add button rendered');
      document182.activeElement = shelfBtn182;
      assert.equal(app182.galleyInUse(), true, 'focus inside the galley holds it');
      document182.activeElement = galley182;
      assert.equal(app182.galleyInUse(), false, 'focus on the galley itself does not hold it');
      document182.activeElement = document182.body;
      assert.equal(app182.galleyInUse(), false, 'focus outside the galley does not hold it');
      document182.activeElement = null;

      // d. A bundle action holds busy for its whole commit window: a tick that lands
      // while the POST pends skips even the state refresh, and the tick works again once
      // finally cleared busy (after a success and after a refusal).
      const stateGets182 = () => gets182.filter((g) => g.url.includes('/api/state')).length;
      const sheetBefore182 = galley182.children[0];
      const shelfPart182 = flat182(sheetBefore182).find((e) => e.attrs && e.attrs['aria-label'] === 'Not in any bundle');
      const shelfRow182 = flat182(shelfPart182).find((e) => e.tag === 'li' && e.children[0].textContent === 'mshelf');
      const addBtn182 = shelfRow182.children.find((c) => c.tag === 'button' && c.textContent === 'Add to bundle');
      shelfRow182.children.find((c) => c.tag === 'select').value = 'core';
      hold182 = true;
      addBtn182.fire('click');
      assert.ok(await settle182(() => posts182.length === 1), 'the action POSTed /api/bundle');
      const gHeld182 = stateGets182();
      await tick182();
      assert.equal(stateGets182(), gHeld182, 'a tick during the pending commit skips the state refresh');
      hold182 = false;
      release182({ ok: true, status: 200, json: async () => ({ ok: true, commit: 'f'.repeat(64), pushed: true, state: state182 }) });
      assert.ok(await settle182(() => galley182.children[0] !== sheetBefore182), 'the success answer re-rendered the overview');
      const gAfter182 = stateGets182();
      await tick182();
      assert.ok(stateGets182() > gAfter182, 'the tick refreshes state again once busy cleared');
      refuse182 = true;
      const addBtn182b = flat182(flat182(galley182.children[0]).find((e) => e.attrs && e.attrs['aria-label'] === 'Not in any bundle'))
        .find((e) => e.tag === 'button' && e.textContent === 'Add to bundle');
      addBtn182b.fire('click');
      assert.ok(await settle182(() => posts182.length === 2), 'the refused action still POSTed');
      assert.ok(await settle182(() => {
        const s = flat182(galley182.children[0]).find((e) => e.attrs && e.attrs.class === 'status error' && e.attrs.role === 'alert');
        return s && s.textContent === 'bundles/core: unknown skill "ghost"';
      }), 'the refusal lands in the section status');
      const gRef182 = stateGets182();
      await tick182();
      assert.ok(stateGets182() > gRef182, 'the tick works again after the refusal cleared busy');
      refuse182 = false;

      // g. The tick re-reads busy after its await: a write that starts while the state
      // request pends must not be overtaken by renderTree()/render() on the resumed
      // tick, or the commit's status line lands in a detached element.
      const gBefore182 = stateGets182();
      holdState182 = true;
      const tickG182 = tick182();
      assert.ok(await settle182(() => stateGets182() === gBefore182 + 1), 'the tick issued its state request');
      const sheetDuring182 = galley182.children[0];
      hold182 = true;
      const nPostsG182 = posts182.length;
      const addBtn182g = flat182(galley182.children[0]).find((e) => e.tag === 'button' && e.textContent === 'Add to bundle');
      addBtn182g.fire('click');
      assert.ok(await settle182(() => posts182.length === nPostsG182 + 1), 'the write started while the state request pends');
      holdState182 = false;
      releaseState182({ ok: true, status: 200, json: async () => state182 });
      await tickG182;
      assert.equal(galley182.children[0], sheetDuring182, 'the resumed tick does not repaint during the pending commit');
      hold182 = false;
      release182({ ok: true, status: 200, json: async () => ({ ok: true, commit: 'f'.repeat(64), pushed: true, state: state182 }) });
      assert.ok(await settle182(() => galley182.children[0] !== sheetDuring182), 'the write repaints when it completes');

      // h. The same race for the index, in its common form: the inline name field opens
      // while the state request pends, with nothing submitted (no write, so the busy
      // half alone cannot save the tick). The resumed tick must not rebuild the tree,
      // or the field is dropped mid-typing.
      const treeEl182 = document182.getElementById('tree');
      const bundleAdd182 = flat182(treeEl182).find((e) => e.tag === 'button' && e.attrs && e.attrs['aria-label'] === 'New bundle');
      assert.ok(bundleAdd182, 'the bundle + rendered in the index');
      const hBefore182 = stateGets182();
      holdState182 = true;
      const tickH182 = tick182();
      assert.ok(await settle182(() => stateGets182() === hBefore182 + 1), 'the tick issued its state request');
      bundleAdd182.fire('click');
      const treeNew182 = () => flat182(treeEl182).find((e) => e.attrs && e.attrs.class === 'tree-new');
      assert.ok(treeNew182(), 'the inline name field opened while the state request pends');
      assert.equal(app182.tickBlocked(), true, 'the shared tick predicate sees the open name field');
      holdState182 = false;
      releaseState182({ ok: true, status: 200, json: async () => state182 });
      await tickH182;
      assert.ok(treeNew182(), 'the resumed tick keeps the unsubmitted name field');
      treeNew182().children[0].fire('keydown', { key: 'Escape', preventDefault() {} });
      assert.ok(!treeNew182(), 'Escape closed the name field');
      assert.equal(app182.tickBlocked(), false, 'the shared tick predicate is clear with the field closed');

      // e. An open confirm and focus on its button survive a tick: the state refresh
      // runs, but the sheet keeps its identity. Closing the confirm and moving focus
      // away frees the next tick to repaint.
      plain182 = true;
      const beforePlain182 = galley182.children[0];
      await import('./web/app.js?alat370plain');
      assert.ok(await settle182(() => {
        const s = galley182.children[0];
        return s && s !== beforePlain182 && flat182(s).some((el) => el.attrs && el.attrs.id === 'turn-on-bundles');
      }), 'the plain overview with the turn-on section rendered');
      const turnOn182 = flat182(galley182.children[0]).find((e) => e.tag === 'button' && e.attrs && e.attrs.id === 'turn-on-bundles');
      turnOn182.fire('click');
      const confirm182 = () => flat182(galley182.children[0]).find((e) => e.attrs && e.attrs.class === 'confirm');
      assert.ok(confirm182() && !confirm182().hidden, 'the press reveals the confirm');
      const yes182 = flat182(confirm182()).find((e) => e.tag === 'button' && e.textContent === 'Turn on bundles');
      document182.activeElement = yes182; // the reveal handler focuses it
      const sheetWithConfirm182 = galley182.children[0];
      const gConfirm182 = stateGets182();
      await tick182();
      assert.ok(stateGets182() > gConfirm182, 'the tick still refreshes state while the confirm is open');
      assert.equal(galley182.children[0], sheetWithConfirm182, 'the tick does not repaint the sheet while the confirm is open and focused');
      document182.activeElement = null;
      await tick182();
      assert.equal(galley182.children[0], sheetWithConfirm182, 'an open confirm alone holds the sheet');
      const cancel182 = flat182(confirm182()).find((e) => e.tag === 'button' && e.textContent === 'Cancel');
      cancel182.fire('click');
      assert.ok(confirm182().hidden, 'Cancel hides the confirm');
      document182.activeElement = cancel182;
      await tick182();
      assert.equal(galley182.children[0], sheetWithConfirm182, 'focus inside the galley alone holds the sheet');
      document182.activeElement = null;
      await tick182();
      assert.ok(galley182.children[0] !== sheetWithConfirm182, 'the tick repaints once the confirm is closed and focus left the galley');

      // i. A bundle create from the index + while a file view holds a dirty draft: the
      // success render remounts the editor while busy still holds, and that mount
      // paints the commit buttons disabled. finally must repaint (setBusy(false)),
      // not just clear the flag.
      plain182 = false;
      location.hash = '#/file/user/omp/agent/skills/shared/SKILL.md';
      await import('./web/app.js?alat370editor');
      // mountEditor appends its parts straight into the galley (no sheet wrapper), so
      // the editor finders walk the whole galley subtree.
      const commitBtn182 = () => flat182(galley182).find((e) => e.tag === 'button' && e.textContent === 'Commit and push');
      assert.ok(await settle182(() => commitBtn182()), 'the file view mounted its editor');
      const ta182 = flat182(galley182).find((e) => e.tag === 'textarea');
      ta182.value = '---\ndescription: Installs everywhere.\n---\n# shared, edited\n';
      ta182.fire('input');
      raf182();
      assert.ok(commitBtn182() && commitBtn182().disabled === false, 'the dirty draft enables Commit and push');
      const bundleAdd182i = flat182(document182.getElementById('tree')).find((e) => e.tag === 'button' && e.attrs && e.attrs['aria-label'] === 'New bundle');
      assert.ok(bundleAdd182i, 'the bundle + rendered in the index on the file view');
      bundleAdd182i.fire('click');
      const treeNew182i = flat182(document182.getElementById('tree')).find((e) => e.attrs && e.attrs.class === 'tree-new');
      assert.ok(treeNew182i, 'the bundle name field opened');
      treeNew182i.children[0].value = 'freshbundle';
      const commitBefore182 = commitBtn182();
      const nPostsI182 = posts182.length;
      treeNew182i.fire('submit');
      // Wait for the create's whole tail: the POST, the render that remounts the editor
      // (a fresh commit button replaces the old one), and finally.
      assert.ok(await settle182(() => posts182.length === nPostsI182 + 1 && commitBtn182() && commitBtn182() !== commitBefore182), 'the create completed and remounted the editor');
      assert.ok(commitBtn182() && commitBtn182().disabled === false, 'Commit and push comes back after the create remounted the editor');
      const discard182i = flat182(galley182).find((e) => e.tag === 'button' && e.textContent === 'Discard changes');
      assert.ok(discard182i && discard182i.disabled === false, 'Discard changes comes back too');
      location.hash = '#/';
    } finally {
      for (const [g, d] of Object.entries(saved182)) {
        if (d) Object.defineProperty(globalThis, g, d);
        else delete globalThis[g];
      }
    }
  }

  // Dashboard check: a checklist tick repaints the commit bar (web/app.js) ====
  // A clean bundle list file starts with Commit and push and Discard changes disabled.
  // The Checklist tab builds one checkbox per snapshot item; a tick edits the same draft
  // text as the Text tab, so the paint that unlocks the buttons and marks the index entry
  // unsaved must fire without a Text-tab visit (ALAT-324).
  {
    const globals324 = ['document', 'window', 'Node', 'navigator', 'matchMedia', 'localStorage', 'location', 'setInterval', 'fetch', 'requestAnimationFrame'];
    const saved324 = Object.fromEntries(globals324.map((g) => [g, Object.getOwnPropertyDescriptor(globalThis, g)]));
    class StubNode324 {}
    class StubText324 extends StubNode324 {
      constructor(text) { super(); this.text = text; }
      get textContent() { return this.text; }
    }
    class StubEl324 extends StubNode324 {
      constructor(tag) {
        super();
        this.tag = tag;
        this.children = [];
        this.attrs = {};
        this.dataset = {};
        this.style = { setProperty() {} };
        this.hidden = false;
        this.scrollTop = 0;
        this.isConnected = true;
        this.listeners = {};
        this._text = null;
        this._disabled = false;
        this.disabledFlips = [];
      }
      get textContent() { return this._text != null ? this._text : this.children.map((c) => c.textContent).join(''); }
      set textContent(v) { this._text = String(v); this.children.length = 0; }
      get className() { return this.attrs.class || ''; }
      set className(v) { this.attrs.class = v; }
      // A real classList over attrs.class, so the index dirty marker can be asserted.
      get classList() {
        if (!this._classList) {
          const el = this;
          const read = () => new Set(String(el.attrs.class || '').split(' ').filter(Boolean));
          const write = (set) => { el.attrs.class = [...set].join(' '); };
          this._classList = {
            toggle(c, on) { const s = read(); if (on === undefined) on = !s.has(c); if (on) s.add(c); else s.delete(c); write(s); },
            add(...cs) { const s = read(); for (const c of cs) s.add(c); write(s); },
            remove(...cs) { const s = read(); for (const c of cs) s.delete(c); write(s); },
            contains(c) { return read().has(c); },
          };
        }
        return this._classList;
      }
      get disabled() { return this._disabled; }
      set disabled(v) { this._disabled = v === true; this.disabledFlips.push(this._disabled); }
      get value() { return this.attrs.value || ''; }
      set value(v) { this.attrs.value = String(v); }
      get firstChild() { return this.children[0]; }
      get open() { return this.attrs.open !== undefined; }
      set open(v) { if (v) this.attrs.open = ''; else delete this.attrs.open; }
      get title() { return this.attrs.title || ''; }
      set title(v) { this.attrs.title = v; }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
      removeAttribute(k) { delete this.attrs[k]; }
      append(...kids) { for (const k of kids) if (k != null && k !== false) this.children.push(k); }
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
      fire(type, ev) { for (const fn of this.listeners[type] || []) fn(ev || { preventDefault() {} }); }
      querySelector() { return new StubEl324('span'); }
      querySelectorAll() { return []; }
      focus() {}
      remove() {}
    }
    const ids324 = new Map();
    const document324 = {
      documentElement: new StubEl324('html'),
      body: new StubEl324('body'),
      createElement: (tag) => new StubEl324(tag),
      createTextNode: (t) => new StubText324(String(t)),
      createDocumentFragment: () => new StubEl324('#fragment'),
      getElementById: (id) => {
        if (!ids324.has(id)) ids324.set(id, new StubEl324('div'));
        return ids324.get(id);
      },
    };
    const sha324 = 'c'.repeat(64);
    const now324 = new Date().toISOString();
    const state324 = {
      source: { kind: 'repo', name: 'demo/data', ref: 'main', importedSha: sha324, importedAt: now324 },
      updates: { updates: [], checkedAt: now324 },
      inventory: {
        rules: [], warnings: [],
        user: { configFiles: [], others: [], extensions: [],
          skills: [
            { path: 'user/omp/agent/skills/shared/SKILL.md', name: 'shared', description: 'Installs everywhere.', origin: 'https://github.com/demo/shared', bundles: ['core'], shelf: false },
            { path: 'user/omp/agent/skills/bundled/SKILL.md', name: 'bundled', description: 'Bundle-only skill.', origin: 'https://github.com/demo/bundled', bundles: [], shelf: false },
          ],
          plugins: [],
        },
        bundles: [{ name: 'core', files: ['skills.txt'], skills: ['shared'], plugins: [], items: { apt: [], tools: [], env: [], requirements: [] } }],
        projects: { contextFiles: [], named: [] },
      },
    };
    const files324 = [{ path: 'bundles/core/skills.txt', bytes: 8 }];
    const fetch324 = async (url) => {
      const u = String(url);
      if (u.includes('/api/state')) return { ok: true, status: 200, json: async () => state324 };
      if (u.includes('/api/files')) return { ok: true, status: 200, json: async () => ({ files: files324 }) };
      if (u.includes('/api/file?path=')) {
        const p = decodeURIComponent(u.split('path=')[1]);
        return p === 'bundles/core/skills.txt'
          ? { ok: true, status: 200, json: async () => ({ hash: 'f'.repeat(64), content: 'shared\n', binary: false, bytes: 8 }) }
          : { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
      }
      return { ok: true, status: 200, json: async () => null };
    };
    try {
    const setGlobal324 = (name, value) => {
      try { globalThis[name] = value; } catch { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); }
    };
    for (const [k, v] of Object.entries({
      document: document324,
      window: { addEventListener() {} },
      Node: StubNode324,
      navigator: {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      localStorage: { getItem: () => null, setItem() {} },
      location: { hash: '#/file/bundles/core/skills.txt' },
      setInterval: () => 0,
      fetch: fetch324,
      requestAnimationFrame: (fn) => setTimeout(() => fn(0), 0),
    })) setGlobal324(k, v);
      await import('./web/app.js?alat324check');
      const galley324 = document324.getElementById('galley');
      const flat324 = (el, out = []) => { out.push(el); for (const c of el.children || []) flat324(c, out); return out; };
      const settle324 = async (cond) => {
        for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
        return cond();
      };
      const press324 = () => flat324(galley324).find((e) => e.attrs && e.attrs['aria-label'] === 'Commit');
      assert.ok(await settle324(() => press324()), 'the file editor mounted over /api/file');
      const commit324 = flat324(press324()).find((e) => e.tag === 'button' && e.textContent === 'Commit and push');
      const discard324 = flat324(press324()).find((e) => e.tag === 'button' && e.textContent === 'Discard changes');
      assert.ok(commit324 && discard324, 'the commit bar carries both buttons');
      assert.equal(commit324.disabled, true, 'a clean list file starts with Commit and push disabled');
      assert.equal(discard324.disabled, true, 'a clean list file starts with Discard changes disabled');
      // The index entry for the open file exists while the page is still clean, so the
      // paint after the tick can reach it through updateDirtyMarker.
      const tree324 = document324.getElementById('tree');
      const anchor324 = flat324(tree324).find((e) => e.tag === 'a' && e.attrs['aria-current'] === 'page');
      assert.ok(anchor324 && anchor324.attrs.title === 'bundles/core/skills.txt', 'the index marks the open file');
      tree324.querySelector = () => anchor324;
      assert.ok(!anchor324.classList.contains('dirty'), 'the index entry starts clean');

      const tabs324 = flat324(galley324).find((e) => e.attrs && e.attrs['aria-label'] === 'View');
      const tList324 = tabs324.children.find((e) => e.textContent === 'Checklist');
      tList324.fire('click');
      const pane324 = flat324(galley324).find((e) => e.attrs && String(e.attrs.class || '').split(' ').includes('checklist-pane'));
      const rows324 = flat324(pane324).filter((e) => e.tag === 'label');
      assert.equal(rows324.length, 2, 'the checklist shows one checkbox per snapshot item');
      const bundled324 = rows324.find((l) => l.children[1] && l.children[1].textContent === 'bundled');
      assert.ok(bundled324, 'the unticked snapshot item has its row');
      const cb324 = bundled324.children[0];
      assert.equal(cb324.attrs.checked, undefined, 'the bundled row starts unticked');
      cb324.checked = true;
      cb324.fire('change');
      assert.ok(await settle324(() => commit324.disabled === false), 'the tick unlocks Commit and push');
      assert.equal(discard324.disabled, false, 'the tick unlocks Discard changes');
      const count324 = flat324(galley324).find((e) => e.attrs && e.attrs.class === 'note');
      assert.ok(count324.textContent.startsWith('2 of 2'), 'the count line counts the ticked name');
      assert.ok(anchor324.classList.contains('dirty'), 'the tick marks the index entry unsaved');
      const marker324 = anchor324.children.find((e) => e.attrs && e.attrs.class === 'visually-hidden');
      assert.ok(marker324 && marker324.textContent === ' (unsaved)', 'the index entry carries the unsaved note');
    } finally {
      for (const [g, d] of Object.entries(saved324)) {
        if (d) Object.defineProperty(globalThis, g, d);
        else delete globalThis[g];
      }
    }
  }

  // ---- Worker-thread isolation (OTTR-807): imports, provision snapshots and their
  // cleanup run in lib/server-worker.mjs, so GET /health keeps answering while they run. ----
  // Endpoint stubs that refuse fast, so the boot-time update check never leaves loopback
  // and every row degrades deterministically to an error row with a checkedAt.
  const noNet = {
    ALATE_TEST_GITHUB_API_BASE: 'http://127.0.0.1:9', ALATE_TEST_NPM_BASE: 'http://127.0.0.1:9',
    ALATE_TEST_PYPI_BASE: 'http://127.0.0.1:9', ALATE_TEST_NODE_DIST_BASE: 'http://127.0.0.1:9',
    ALATE_TEST_NODE_BLOG_BASE: 'http://127.0.0.1:9', ALATE_TEST_OSV_BASE: 'http://127.0.0.1:9',
    ALATE_TEST_CFT_BASE: 'http://127.0.0.1:9', ALATE_TEST_CISA_BASE: 'http://127.0.0.1:9',
    ALATE_TEST_CERTEU_BASE: 'http://127.0.0.1:9', ALATE_TEST_FETCH_TIMEOUT_MS: '2000',
  };
  const testServerEnv = { ...serverEnv, ...noNet };
  const awaitStartup = child => new Promise((resolve, reject) => {
    let buf = '';
    const onData = chunk => {
      buf += chunk;
      const k = /alate API key: (\S+)\n/.exec(buf);
      const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
      if (k && l) {
        child.stdout.off('data', onData);
        child.off('exit', onExit);
        resolve({ apiKey: k[1], base: l[1] });
      }
    };
    const onExit = code => reject(new Error(`test server exited early (${code}): ${buf.slice(-300)}`));
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    setTimeout(() => reject(new Error(`test server did not start: ${buf.slice(-300)}`)), 30_000).unref();
  });
  // Probes /health every 10 ms while `run` is in flight; every probe must answer 200
  // fast. Control windows sample the same probe loop with no op in flight, once before
  // and once right after the op, so the worst-probe bound can follow the host's measured
  // noise: on a loaded machine a single wall-clock sample cannot tell host jitter from a
  // real stall, and load that climbs during the op shows in the second window.
  // Evidence for one probe window, computed from the sampler's stream: the cpu
  // integral across the window (bracketed within 60 ms of the edges; valid across
  // sampling gaps because ticks integrate) and whether the thread sat in
  // uninterruptible io anywhere inside it. A coverage hole wider than 150 ms marks
  // the io evidence unknown; null evidence refuses the re-measure, so the gate
  // stays fail-safe.
  const mainThreadEvidence = (samples, started, finished) => {
    const idx = [];
    for (let i = 0; i < samples.length; i++) if (samples[i].t >= started && samples[i].t <= finished) idx.push(i);
    if (!idx.length) return { cpu: null, ioWait: null };
    const a = idx[0] > 0 ? samples[idx[0] - 1] : samples[0];
    const b = idx[idx.length - 1] < samples.length - 1 ? samples[idx[idx.length - 1] + 1] : samples[samples.length - 1];
    // The brackets must hug both edges: a bracket sitting inside the window leaves
    // the head or tail segment out of the integral, and work hidden in just that
    // segment could slip under the epsilon below.
    if (a.cpu === null || b.cpu === null || a.t < started - 60 || a.t > started + 15 || b.t > finished + 60 || b.t < finished - 15) return { cpu: null, ioWait: null };
    const cpu = b.cpu - a.cpu;
    const span = [a, ...idx.map(i => samples[i]), b];
    if (span.some((s, i) => i > 0 && s.t - span[i - 1].t > 150)) return { cpu, ioWait: null };
    if (span.some(s => s.state === null)) return { cpu, ioWait: null };
    return { cpu, ioWait: span.some(s => s.state === 'D') };
  };
  const probeHealthWhile = async (base, run, watchMain) => {
    const times = [];
    const at = [];
    const control = [];
    const controlAfter = [];
    // With an evidence source, a dedicated sampler polls the server's MAIN thread
    // every ~3 ms through the run — cpu ticks (utime+stime) and the thread state.
    // The source is a pid (read from procfs) or an injected read function, so the
    // pipeline and its refusal diagnostics stay testable without procfs. Per
    // op-window probe the run records the cpu integral across that probe's whole
    // window and whether the thread sat in uninterruptible io anywhere inside it.
    // The boundary-instant reads of the earlier round missed work and io waits that
    // sit between two reads, and a half-window ratio discounted real blocks, so a
    // clean retry could hide a strict failure; the integral with the fail-safe
    // epsilon below closes both. A long sample with sustained main-thread cpu or
    // an io wait is the signature of an op running on the loop; a long sample with
    // a measured-idle thread can only come from the environment, because leaving
    // uninterruptible io needs cpu and a starved machine denies it, so an io wait
    // that spans a sampling gap is still seen when polling resumes.
    const cpu = watchMain ? [] : null;
    const ioWait = watchMain ? [] : null;
    const samples = watchMain ? [] : null;
    let done = false;
    let failure = null;
    const readMain = typeof watchMain === 'function' ? watchMain
      : typeof watchMain === 'number' ? () => {
          try {
            const stat = readFileSync(`/proc/${watchMain}/task/${watchMain}/stat`, 'utf8');
            const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            return { cpu: Number(fields[11]) + Number(fields[12]), state: fields[0] };
          } catch { return null; }
        } : null;
    if (readMain) {
      (async () => {
        while (!done) {
          const t = Date.now();
          const read = readMain();
          samples.push({ t, cpu: read?.cpu ?? null, state: read?.state ?? null });
          await new Promise(resolve => setTimeout(resolve, 3));
        }
      })();
    }
    const probe = async into => {
      const started = into === times ? Date.now() : null;
      const t0 = Date.now();
      try {
        const r = await fetch(new URL('/health', base));
        if (r.status !== 200) failure ??= `health probe answered ${r.status}`;
      } catch (err) { failure ??= `health probe failed: ${err.message}`; }
      into.push(Date.now() - t0);
      if (into === times && samples) {
        const ev = mainThreadEvidence(samples, started, Date.now());
        cpu.push(ev.cpu);
        ioWait.push(ev.ioWait);
      }
      return Date.now();
    };
    const sampleControl = async into => {
      for (let i = 0; i < 30; i++) {
        await probe(into);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    await sampleControl(control);
    const startedAt = Date.now();
    const loop = (async () => {
      while (!done) {
        const finishedAt = await probe(times);
        at.push(finishedAt);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    })();
    const result = await run();
    const runEnd = Date.now();
    done = true;
    await loop;
    await sampleControl(controlAfter);
    assert.equal(failure, null, failure ?? 'probes ok');
    return { result, times, at, runEnd, control, controlAfter, elapsed: runEnd - startedAt, cpu, ioWait };
  };
  // Worker isolation is the property under test: while the op holds the worker, the
  // main event loop keeps serving /health. A loop blocked by the op cannot answer any
  // probe that arrives while the op request is pending, so the served-during-op count
  // is the load-immune stall detector. The worst single sample cannot tell host jitter
  // from a stall, so it is bounded against the noisier of the two idle control windows
  // instead of only the fixed ceiling: on a quiet host the ceiling stays the plain bound.
  // A one-off stall stretches the one probe the sequential loop holds in flight during
  // it, and the two merge-push failures in this family measured their worst sample at
  // 410-421 ms against a 311-347 ms ceiling while both control windows stayed fast (the
  // number of probes over the ceiling was not logged), so a bounded number of outliers
  // passes, and the worst sample must stay under max(controlWorst + bound, 500 ms):
  // the stall ceiling is the control-relative ceiling lifted to an absolute 500 ms
  // floor. Neither half alone holds across the call sites. The control-relative ceiling
  // alone failed the merge-push runs, and it is also too low where the op's own
  // baseline is slow: the loaded fixture answers /health in a deliberate 500 ms, and a
  // 610 ms probe there is 110 ms of host delay over that baseline, not a stall. A flat
  // cap cannot sit between the pinned shapes either: 610 ms must pass at 502 ms of
  // control noise while 550 ms must fail at 80 ms, so no single number separates them.
  // The 500 ms floor lifts the quiet-host ceiling from controlWorst + 300 to 500 ms,
  // between the measured 410-421 ms jitter and the 550-1000 ms stall shapes the
  // blockers pin, and noisy control windows lift the ceiling above the floor where the
  // run's own baseline is slower. Three or more samples at or over the control-relative
  // ceiling still fail, because repeated stalls stretch repeated probes.
  const assertFastProbes = (probeRun, label, bound = 300) => {
    const { times, at, runEnd, control, controlAfter } = probeRun;
    assert.ok(times.length >= 10, `at least 10 probes ran while ${label} held the worker (${times.length})`);
    const servedDuringOp = at.filter(t => t < runEnd).length;
    assert.ok(servedDuringOp >= 3, `the main loop answered ${servedDuringOp} probes while ${label} held the worker; a loop blocked by the op would answer only the one probe that raced ahead of it`);
    const worst = Math.max(...times);
    const controlWorst = Math.max(...control, ...controlAfter);
    const ceiling = Math.max(bound, controlWorst + bound);
    const stallCeiling = Math.max(ceiling, 500);
    assert.ok(worst < stallCeiling, `every health probe stayed under ${Math.round(stallCeiling)} ms during ${label} (worst: ${Math.round(worst)} ms, idle control worst: ${Math.round(controlWorst)} ms)`);
    const over = times.filter(t => t >= ceiling);
    assert.ok(over.length <= 2, `${over.length} health probes ran at or over ${Math.round(ceiling)} ms while ${label} held the worker (worst: ${Math.round(worst)} ms, over: ${over.map(t => Math.round(t)).join('/')} ms, idle control worst: ${Math.round(controlWorst)} ms)`);
  };
  // One long sample cannot tell a throttled healthy loop from a partially stalled
  // one: the probe loop is serialized, so a main-loop stall records as exactly one
  // long sample from the racing request while every count check passes, and a shared
  // CI host's cgroup CPU or disk-writeback throttling while the op holds the disk
  // records the same shape before either idle control window samples it. No widened
  // band is fail-safe, and no sample shape separates the two, so the re-measure is
  // gated on measured main-thread evidence: with the server pid passed to
  // probeHealthWhile, a continuous sampler records the main thread's cpu integral
  // and its uninterruptible-io waits across every op-window probe. A rejected pass
  // only re-measures when the main thread was measured idle across every rejected
  // sample — cpu within serving noise and no io wait anywhere in the window — the
  // one state a main-loop-blocking defect cannot produce, because blocking the loop
  // means running user code or blocking kernel io on that thread. A rejected pass
  // whose probe or served counts already fail, whose rejected samples show sustained
  // cpu or any io wait, whose evidence carries a coverage hole, or that carries no
  // usable evidence at all, stands without a re-measure.
  const stallShapedRejection = (probeRun, bound) => {
    const { times, at, runEnd, control, controlAfter, cpu, ioWait } = probeRun;
    if (times.length < 10 || at.filter(t => t < runEnd).length < 3) return 'the loop answered too few probes during the op';
    const ceiling = Math.max(bound, Math.max(...control, ...controlAfter) + bound);
    if (!Array.isArray(cpu) || !Array.isArray(ioWait) || cpu.length !== times.length || ioWait.length !== times.length) return 'the run carries no main-thread evidence';
    for (let i = 0; i < times.length; i++) {
      if (times[i] < ceiling) continue;
      if (cpu[i] === null || ioWait[i] === null) return 'the run carries no main-thread evidence';
      // Serving noise epsilon: a healthy loop answers a probe in microseconds, so
      // more than 30 ms of cpu inside one long window is sustained loop work — the
      // guarded class — however the thread spent the rest of the window. The
      // earlier half-window ratio discounted exactly such blocks: 50 ticks of real
      // work inside a 1183 ms window counted as idle and a clean retry hid the
      // strict failure.
      if (cpu[i] * 10 > 30) return `the main thread burned ${cpu[i] * 10} ms cpu during a ${Math.round(times[i])} ms sample`;
      if (ioWait[i]) return 'the main thread sat in uninterruptible io during a rejected sample';
    }
    return null;
  };
  const assertFastProbesRetried = async (measure, label, bound = 300) => {
    const first = await measure();
    try {
      assertFastProbes(first, label, bound);
      return first;
    } catch (firstErr) {
      const stall = stallShapedRejection(first, bound);
      if (stall) throw new Error(`${label}: refusing to re-measure a stall-shaped rejection (${stall}): ${firstErr.message}`);
      const retried = await measure();
      try {
        assertFastProbes(retried, label, bound);
      } catch (retryErr) {
        throw new Error(`${label}: the strict re-measure on a fresh fixture also failed: ${retryErr.message}`, { cause: firstErr });
      }
      console.log(`ok - ${label} passed the strict re-measure on a fresh fixture (first pass rejected: ${firstErr.message})`);
      return retried;
    }
  };
  {
    // assertFastProbes on synthetic runs. The ALAT-217 shape: a quiet first control
    // window (26 ms), load that climbs during the op (415 ms worst), and a second control
    // window that sees the same load. The second window must lift the ceiling past 415 ms.
    const op = { times: [...Array(12).fill(20), 415], at: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], runEnd: 100 };
    assertFastProbes({ ...op, control: [26], controlAfter: [180] }, 'the synthetic loaded op');
    // The merge-push failure shape (run 48776116808), injected into the real helper:
    // control windows at 47 ms, worst sample 410 ms, label and numbers as CI printed
    // them. The worst sample sits under the 500 ms stall floor, and the over-ceiling
    // count was not logged, so the run passes with one outlier inside both caps.
    assertFastProbes({ ...op, times: [...Array(12).fill(20), 410], control: [47], controlAfter: [47] }, 'the bulk import');
    // The loaded fixture answers /health in a deliberate 500 ms; with 502 ms of control
    // noise a 610 ms probe is 110 ms of host delay over that baseline, not a stall. The
    // flat 600 ms cap failed this run; the control-relative ceiling (802 ms) passes it.
    assertFastProbes({ ...op, times: [...Array(12).fill(20), 610], control: [502], controlAfter: [502] }, 'the fixture op whose load stays after it');
    // One long stall must still fail, at any level of control noise: a synchronous
    // snapshot copy stalls /health for about a second.
    assert.throws(() => assertFastProbes({ times: [...Array(40).fill(20), 1000], at: [...Array(41).fill(50)], runEnd: 100, control: [11], controlAfter: [11] }, 'the 384 MB snapshot copy'),
      /every health probe stayed under 500 ms .*worst: 1000 ms, idle control worst: 11 ms/, 'a lone 1 s stall fails the 500 ms stall floor');
    assert.throws(() => assertFastProbes({ times: [...Array(40).fill(20), 5000, 5000], at: [...Array(42).fill(50)], runEnd: 100, control: [11], controlAfter: [11] }, 'the 384 MB snapshot copy'),
      /every health probe stayed under 500 ms .*worst: 5000 ms, idle control worst: 11 ms/, 'two 5 s stalls fail the 500 ms stall floor');
    // Regression pins for the stall shapes the flat cap missed: 550 ms probes are
    // stalls at 80 and 210 ms of control noise (the base helper rejected them at 380
    // and 510 ms ceilings), on the snapshot copy, the bulk import, and the file edit
    // with 43 completed probes.
    assert.throws(() => assertFastProbes({ times: [...Array(40).fill(20), 550], at: [...Array(41).fill(50)], runEnd: 100, control: [210], controlAfter: [210] }, 'the 384 MB snapshot copy'),
      /every health probe stayed under 510 ms .*worst: 550 ms, idle control worst: 210 ms/, 'a 550 ms stall fails the lifted ceiling at 210 ms of control noise');
    assert.throws(() => assertFastProbes({ times: [...Array(40).fill(20), 550], at: [...Array(41).fill(50)], runEnd: 100, control: [80], controlAfter: [80] }, 'the bulk import'),
      /every health probe stayed under 500 ms .*worst: 550 ms, idle control worst: 80 ms/, 'a 550 ms stall fails the 500 ms stall floor');
    assert.throws(() => assertFastProbes({ times: [...Array(42).fill(20), 550], at: [...Array(43).keys()].map(k => 30 * (k + 1)), runEnd: 1500, control: [80], controlAfter: [80] }, 'the file edit'),
      /every health probe stayed under 500 ms .*worst: 550 ms, idle control worst: 80 ms/, 'a 550 ms stall fails the floor with plenty of served probes');
    // Two back-to-back moderate bursts stretch two probes; that stays inside the count
    // allowance and under the stall ceiling.
    assertFastProbes({ ...op, times: [...Array(12).fill(20), 415, 415], at: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], control: [26], controlAfter: [20] }, 'the synthetic two-outlier op');
    // Sustained moderate slowness is the stall signal: repeated stalls stretch repeated
    // probes, so three samples at or over the control-relative ceiling fail even though
    // each sits under the 500 ms floor. The 326 ms sample pins the at-or-over boundary.
    assert.throws(() => assertFastProbes({ times: [...Array(12).fill(20), 415, 415, 326], at: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], runEnd: 100, control: [26], controlAfter: [20] }, 'the synthetic sustained op'),
      /3 health probes ran at or over 326 ms .*worst: 415 ms, over: 415\/415\/326 ms, idle control worst: 26 ms/, 'sustained slowness still fails the count check');
    // A main loop stalled by the op answers only the probe that raced ahead of it: the
    // stall detector fails even when both control windows are noisy enough to cover the
    // worst sample.
    assert.throws(() => assertFastProbes({ times: Array(12).fill(20), at: [50, ...Array(11).fill(200)], runEnd: 100, control: [900], controlAfter: [900] }, 'the synthetic stalled op'),
      /answered 1 probes while the synthetic stalled op held the worker/, 'a stalled main loop fails the served-during-op check');
    console.log('ok - assertFastProbes keeps the stall ceiling at max(controlWorst + bound, 500 ms) (610 ms at 502 ms of control noise passes; 550 ms probes at 210 and 80 ms of control noise and 1000/5000 ms stalls fail) and tolerates at most two at-or-over-ceiling outliers (415/415/326 ms over 326 ms fails)');
  }
  {
    // assertFastProbesRetried on top of the merged tolerance stack. The CI shapes
    // the stack already absorbs outright: the merge-run jitter shape (one 421 ms
    // sample over a 311 ms control ceiling) and a 496 ms stall both sit under the
    // 500 ms stall floor, so assertFastProbes passes them without any re-measure.
    // The re-measure exists for the rejections the stack still emits: a sample at
    // or over the stall floor, or three or more over the control-relative ceiling.
    // The stall shapes there carry measured main-thread work (a loop block runs on
    // the main thread), so they refuse; a rejected sample with measured-idle cpu
    // and no io wait settles on one strict re-measure, whose pass must hold the
    // same strict checks.
    const idle = { cpu: Array(13).fill(0), ioWait: Array(13).fill(false) };
    const jitterPass = { times: [...Array(12).fill(20), 421], at: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], runEnd: 100, control: [11], controlAfter: [11], ...idle };
    const stallHeavy = { times: [1492, ...Array(114).fill(15)], at: [1492, ...Array.from({ length: 114 }, (_, i) => 1505 + 25 * i)], runEnd: 2700, control: [3], controlAfter: [3], cpu: [80, ...Array(114).fill(0)], ioWait: [false, ...Array(114).fill(false)] };
    const stallQuick = { times: [550, ...Array(114).fill(15)], at: [550, ...Array.from({ length: 114 }, (_, i) => 563 + 25 * i)], runEnd: 1700, control: [3], controlAfter: [3], cpu: [30, ...Array(114).fill(0)], ioWait: [false, ...Array(114).fill(false)] };
    const freshPass = { times: Array(12).fill(20), at: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], runEnd: 100, control: [11], controlAfter: [11], ...idle };
    // The tolerance stack absorbs the one-off jitter shape outright: the worst
    // sample sits under the 500 ms stall floor and the over-ceiling count is one,
    // so assertFastProbes passes it with no re-measure at all.
    let jitterRuns = 0;
    await assertFastProbesRetried(() => { jitterRuns++; return jitterPass; }, 'the synthetic jitter op');
    assert.equal(jitterRuns, 1, 'the jitter shape passes outright with no re-measure');
    // Both stall shapes refuse without a re-measure: the rejected sample shows the
    // main thread working, the signature of an op on the loop.
    let heavyRuns = 0;
    await assert.rejects(() => assertFastProbesRetried(() => { heavyRuns++; return stallHeavy; }, 'the synthetic heavy stall'),
      /refusing to re-measure a stall-shaped rejection \(the main thread burned 800 ms cpu during a 1492 ms sample\): every health probe stayed under 500 ms during the synthetic heavy stall \(worst: 1492 ms, idle control worst: 3 ms\)/,
      'the 1.5 s stall shape refuses on its cpu evidence');
    assert.equal(heavyRuns, 1, 'a stall-shaped rejection stands without a re-measure');
    let quickRuns = 0;
    await assert.rejects(() => assertFastProbesRetried(() => { quickRuns++; return stallQuick; }, 'the synthetic quick stall'),
      /refusing to re-measure a stall-shaped rejection \(the main thread burned 300 ms cpu during a 550 ms sample\): every health probe stayed under 500 ms during the synthetic quick stall \(worst: 550 ms, idle control worst: 3 ms\)/,
      'the 550 ms stall shape refuses on its cpu evidence');
    assert.equal(quickRuns, 1, 'the 550 ms stall shape spends none of the re-measure budget');
    // A rejected run without evidence refuses too: the gate is fail-safe by
    // construction, and one clean fresh pass alone forgives nothing.
    let bareRuns = 0;
    const bareStall = { times: stallHeavy.times, at: stallHeavy.at, runEnd: stallHeavy.runEnd, control: stallHeavy.control, controlAfter: stallHeavy.controlAfter };
    await assert.rejects(() => assertFastProbesRetried(() => { bareRuns++; return bareRuns === 1 ? bareStall : freshPass; }, 'the synthetic bare stall'),
      /refusing to re-measure a stall-shaped rejection \(the run carries no main-thread evidence\): every health probe stayed under 500 ms during the synthetic bare stall \(worst: 1492 ms, idle control worst: 3 ms\)/,
      'a rejected run without main-thread evidence refuses the re-measure');
    assert.equal(bareRuns, 1, 'the fail-safe refusal keeps the first rejection standing with one measurement');
    // Measured idleness that persists into the fresh pass rejects: the re-measure
    // never accepts a rejection, its pass must hold the strict checks.
    const idleTail = { times: [513, ...Array(114).fill(15)], at: [513, ...Array.from({ length: 114 }, (_, i) => 530 + 25 * i)], runEnd: 1500, control: [11], controlAfter: [11], cpu: [0, ...Array(114).fill(0)], ioWait: [false, ...Array(114).fill(false)] };
    let lastingRuns = 0;
    await assert.rejects(() => assertFastProbesRetried(() => { lastingRuns++; return idleTail; }, 'the synthetic idle-tail throttle'),
      /the strict re-measure on a fresh fixture also failed: every health probe stayed under 500 ms during the synthetic idle-tail throttle \(worst: 513 ms, idle control worst: 11 ms\)/,
      'a throttle that persists into the fresh pass fails both passes');
    assert.equal(lastingRuns, 2, 'the re-measure budget stays at one when the fresh pass rejects too');
    let cleanRuns = 0;
    await assertFastProbesRetried(() => { cleanRuns++; return freshPass; }, 'the synthetic clean op');
    assert.equal(cleanRuns, 1, 'a passing first pass runs no re-measure');
    let brokenRuns = 0;
    await assert.rejects(() => assertFastProbesRetried(() => { brokenRuns++; throw new Error('fixture setup failed'); }, 'the synthetic broken op'),
      /fixture setup failed/, 'a measurement error fails without a re-measure');
    assert.equal(brokenRuns, 1, 'only a strict rejection with a measured-idle main thread runs the re-measure');
    // The injected-D slice (check round 3, blocker on the boundary reads): a D
    // state strictly between the window edges of a 513 ms probe with zero cpu —
    // the boundary-instant reads recorded ioWait=false there and a clean retry hid
    // the strict failure. The window-covering sampler must see it.
    const injected = Array.from({ length: 172 }, (_, i) => ({ t: i * 3, cpu: 0, state: i === 100 ? 'D' : 'S' }));
    const midWindow = mainThreadEvidence(injected, 0, 513);
    assert.equal(midWindow.ioWait, true, 'the sampler sees a D state between the window edges');
    assert.equal(midWindow.cpu, 0, 'the io wait contributed no cpu');
    // A sampling gap wider than the slack marks the io evidence unknown; the gate
    // then refuses instead of guessing.
    const gapped = [{ t: 0, cpu: 0, state: 'S' }, { t: 3, cpu: 0, state: 'S' }, { t: 400, cpu: 0, state: 'S' }, { t: 403, cpu: 0, state: 'S' }];
    assert.deepEqual(mainThreadEvidence(gapped, 0, 403), { cpu: 0, ioWait: null }, 'a coverage hole marks the io evidence unknown');
    // The round-3 injected shape for the cpu evidence: 50 ticks of real work inside
    // a 1183 ms window — below the earlier half-window ratio, far above the serving
    // noise of a healthy loop. The epsilon refuses it.
    const stallPaused = { times: [1183, ...Array(114).fill(15)], at: [1183, ...Array.from({ length: 114 }, (_, i) => 1200 + 25 * i)], runEnd: 2200, control: [3], controlAfter: [3], cpu: [50, ...Array(114).fill(0)], ioWait: [false, ...Array(114).fill(false)] };
    let pausedRuns = 0;
    await assert.rejects(() => assertFastProbesRetried(() => { pausedRuns++; return pausedRuns === 1 ? stallPaused : freshPass; }, 'the synthetic paused stall'),
      /refusing to re-measure a stall-shaped rejection \(the main thread burned 500 ms cpu during a 1183 ms sample\): every health probe stayed under 500 ms during the synthetic paused stall \(worst: 1183 ms, idle control worst: 3 ms\)/,
      'a partial cpu block refuses on its integral evidence');
    assert.equal(pausedRuns, 1, 'the paused block spends none of the re-measure budget');
    // The classifier's guard branches, each pinned at the wrapper level so their
    // removal fails a test: check round 4 removed the io-wait guard and the
    // unknown-evidence guard and both committed blocks stayed green.
    const ioStall = { times: [513, ...Array(114).fill(15)], at: [513, ...Array.from({ length: 114 }, (_, i) => 530 + 25 * i)], runEnd: 1500, control: [3], controlAfter: [3], cpu: [0, ...Array(114).fill(0)], ioWait: [true, ...Array(114).fill(false)] };
    let ioRuns = 0;
    await assert.rejects(() => assertFastProbesRetried(() => { ioRuns++; return ioRuns === 1 ? ioStall : freshPass; }, 'the synthetic io-blocked op'),
      /refusing to re-measure a stall-shaped rejection \(the main thread sat in uninterruptible io during a rejected sample\): every health probe stayed under 500 ms during the synthetic io-blocked op \(worst: 513 ms, idle control worst: 3 ms\)/,
      'an io wait on a rejected sample refuses the re-measure');
    assert.equal(ioRuns, 1, 'the io-blocked run spends none of the re-measure budget');
    const unknownEvidence = { times: [513, ...Array(114).fill(15)], at: [513, ...Array.from({ length: 114 }, (_, i) => 530 + 25 * i)], runEnd: 1500, control: [3], controlAfter: [3], cpu: [null, ...Array(114).fill(0)], ioWait: [null, ...Array(114).fill(false)] };
    let unknownRuns = 0;
    await assert.rejects(() => assertFastProbesRetried(() => { unknownRuns++; return unknownRuns === 1 ? unknownEvidence : freshPass; }, 'the synthetic unknown-evidence op'),
      /refusing to re-measure a stall-shaped rejection \(the run carries no main-thread evidence\): every health probe stayed under 500 ms during the synthetic unknown-evidence op \(worst: 513 ms, idle control worst: 3 ms\)/,
      'a rejected sample with unknown evidence refuses the re-measure');
    assert.equal(unknownRuns, 1, 'the unknown-evidence run spends none of the re-measure budget');
    // The cpu integral requires brackets that hug both window edges: work at the
    // head or tail of a window whose brackets sit inside it must not escape the
    // integral (the round-4 edge under-count).
    const headHeavy = [{ t: 25, cpu: 5, state: 'S' }, { t: 28, cpu: 5, state: 'S' }];
    assert.deepEqual(mainThreadEvidence(headHeavy, 0, 28), { cpu: null, ioWait: null }, 'a start bracket that does not hug the window refuses evidence');
    const tailHeavy = [{ t: 0, cpu: 0, state: 'S' }, { t: 3, cpu: 0, state: 'S' }, { t: 490, cpu: 3, state: 'S' }];
    assert.deepEqual(mainThreadEvidence(tailHeavy, 0, 518), { cpu: null, ioWait: null }, 'an end bracket that does not hug the window refuses evidence');
    console.log('ok - assertFastProbesRetried unlocks the re-measure only on measured main-thread idleness, refuses sustained cpu above serving noise and any io wait, and never accepts a rejection');
  }
  {
    // probeHealthWhile against a real fixture server, a child process with its own event
    // loop. `/slow-after` makes every later /health answer take 500 ms and holds its own
    // answer for 7 s, so the load climbs during the op and stays for the second control
    // window. The floor checks below compare against 450, not 500: a backward
    // wall-clock step between a probe's start and end reads turns a true 450 ms
    // window into a 449 ms reading, and the checks need headroom against that to stay
    // deterministic. `/stall` blocks the fixture's event loop for 1.5 s, the shape of
    // an op that runs on the main loop instead of the worker.
    const fixtureSrc = `
      const http = require('node:http');
      let healthDelay = 0;
      http.createServer((req, res) => {
        if (req.url === '/health') return setTimeout(() => res.end('ok'), healthDelay);
        if (req.url === '/slow-after') { healthDelay = 500; return setTimeout(() => res.end('done'), 7000); }
        if (req.url === '/stall') { const end = Date.now() + 1500; while (Date.now() < end); return res.end('stalled'); }
        if (req.url === '/halfstall') { const end = Date.now() + 1500; while (Date.now() < end); setTimeout(() => res.end('half'), 683); return; }
        res.statusCode = 404; res.end();
      }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`;
    const startFixture = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', fixtureSrc], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', chunk => {
        out += chunk;
        const m = out.match(/^(\d+)\n/);
        if (m) resolve({ child, base: `http://127.0.0.1:${m[1]}` });
      });
      child.on('error', reject);
      child.on('exit', code => reject(new Error(`probe fixture exited early (${code})`)));
    });
    const fixture = await startFixture();
    let loadedWindow = null;
    try {
      // The stall runs first: `/slow-after` leaves /health slow for the rest of the fixture.
      const stalled = await probeHealthWhile(fixture.base, () => fetch(new URL('/stall', fixture.base)));
      // The probe loop is sequential, so a stalled loop serves too few probes for the
      // probe-count check, which assertFastProbes runs before the served-during-op check.
      assert.throws(() => assertFastProbes(stalled, 'the stalled fixture op'),
        /at least 10 probes ran while the stalled fixture op held the worker \([0-3]\)/, 'a real stalled loop fails assertFastProbes');
      assert.ok(stalled.at.filter(t => t < stalled.runEnd).length < 3, 'a real stalled loop answers fewer than 3 probes during the op');
      // The blocked-loop check, with a real blocked loop: `/stall` blocks the
      // fixture's event loop for 1.5 s on every call, and the measured pass carries
      // main-thread evidence. The strict pass rejects and the refusal fires without
      // spending the re-measure: an op on the loop gets no forgiveness.
      let stallRetries = 0;
      await assert.rejects(() => assertFastProbesRetried(() => { stallRetries++; return probeHealthWhile(fixture.base, () => fetch(new URL('/stall', fixture.base)), fixture.child.pid); }, 'the re-measured stalled fixture op'),
        /refusing to re-measure a stall-shaped rejection \(the loop answered too few probes during the op\): at least 10 probes ran while the re-measured stalled fixture op held the worker \(\d+\)/,
        'a real loop-blocking op is refused without a re-measure');
      assert.equal(stallRetries, 1, 'the real stall spends none of the re-measure budget');
      // The partial cpu block, end to end: `/halfstall` burns ~1.5 s of
      // main-thread cpu and then idles while the response timer pends, so the
      // racing probe's window carries a cpu integral from sustained loop work far
      // above any realistic idle-control ceiling (an injected 421 ms control probe
      // lifted the earlier 500 ms variant's ceiling past its stall and the check
      // went green). The strict pass rejects and the refusal fires without a
      // re-measure; without procfs the refusal carries the no-evidence diagnostic
      // instead of the cpu one — either way the first rejection stands.
      let halfRuns = 0;
      const halfMeasure = () => { halfRuns++; return halfRuns === 1
        ? probeHealthWhile(fixture.base, () => fetch(new URL('/halfstall', fixture.base)), fixture.child.pid)
        : probeHealthWhile(fixture.base, () => fetch(new URL('/health', fixture.base)), fixture.child.pid); };
      await assert.rejects(() => assertFastProbesRetried(halfMeasure, 'the half-stalled fixture op'),
        /refusing to re-measure a stall-shaped rejection \((?:the main thread burned [0-9]+ ms cpu during a [0-9]+ ms sample|the run carries no main-thread evidence)\): every health probe stayed under [0-9]+ ms during the half-stalled fixture op/,
        'a partial cpu block is refused without a re-measure, on and off procfs');
      assert.equal(halfRuns, 1, 'the partial block spends none of the re-measure budget');
      // Procfs absence, injected: a reader that always returns null makes every
      // sample's evidence unknown, and the refusal carries the no-evidence
      // diagnostic — the injected-ENOENT case, platform-free and deterministic.
      let nullRuns = 0;
      const nullMeasure = () => { nullRuns++; return probeHealthWhile(fixture.base, () => fetch(new URL('/halfstall', fixture.base)), () => null); };
      await assert.rejects(() => assertFastProbesRetried(nullMeasure, 'the evidence-less half-stall op'),
        /refusing to re-measure a stall-shaped rejection \(the run carries no main-thread evidence\): every health probe stayed under [0-9]+ ms during the evidence-less half-stall op/,
        'an evidence-less run refuses with the no-evidence diagnostic');
      assert.equal(nullRuns, 1, 'the evidence-less run spends none of the re-measure budget');
      // The full pipeline without procfs: an injected reader synthesizes the cpu
      // integral from wall-clock time, so the busy window produces a real-shaped
      // integral through sampler, evidence, classifier and refusal — the cpu
      // diagnostic the evidence-less case cannot name — on any platform.
      let synthRuns = 0;
      const synthMeasure = () => { synthRuns++; return probeHealthWhile(fixture.base, () => fetch(new URL('/halfstall', fixture.base)), () => ({ cpu: Math.round(Date.now() / 10), state: 'R' })); };
      await assert.rejects(() => assertFastProbesRetried(synthMeasure, 'the synthesized half-stall op'),
        /refusing to re-measure a stall-shaped rejection \(the main thread burned [0-9]+ ms cpu during a [0-9]{3,} ms sample\): every health probe stayed under [0-9]+ ms during the synthesized half-stall op/,
        'the pipeline produces the cpu diagnostic without procfs');
      assert.equal(synthRuns, 1, 'the synthesized run spends none of the re-measure budget');
      const loaded = await probeHealthWhile(fixture.base, () => fetch(new URL('/slow-after', fixture.base)));
      assert.equal(loaded.controlAfter.length, 30, 'probeHealthWhile samples a 30-probe control window after the op');
      assert.ok(Math.min(...loaded.controlAfter) >= 450, `the second control window ran after the op and saw its load (best: ${Math.min(...loaded.controlAfter)} ms)`);
      assert.ok(Math.max(...loaded.times) >= 450, 'the op window saw the climbed load');
      assertFastProbes(loaded, 'the fixture op whose load stays after it');
      loadedWindow = { min: Math.min(...loaded.controlAfter), max: Math.max(...loaded.controlAfter), worst: Math.max(...loaded.times) };
    } finally { fixture.child.kill(); }
    console.log(`ok - probeHealthWhile samples the second control window after the op, and a real stall fails the probe checks (loaded second-control window min/max: ${loadedWindow.min}/${loadedWindow.max} ms, op worst: ${loadedWindow.worst} ms)`);
  }

  {
    // Import isolation: a ~42k-file source. The pre-worker import read every file and
    // rewrote the files table synchronously on the event loop and stalled /health for
    // the whole run; now it runs in the worker thread.
    const bulkSource = join(tmp, 'bulk-source');
    mkdirSync(join(bulkSource, 'user', 'bulk'), { recursive: true });
    const bulkRule = '---\ndescription: bulk rule\n---\n\n' + 'Body line for the fixture. '.repeat(20);
    for (let i = 0; i < 14000; i++) writeFileSync(join(bulkSource, `rule-${String(i).padStart(5, '0')}.md`), bulkRule);
    for (let i = 0; i < 28000; i++) writeFileSync(join(bulkSource, 'user', 'bulk', `f-${String(i).padStart(5, '0')}.txt`), 'x'.repeat(1024));
    const bulkCfg = join(tmp, 'server-config-bulk.json');
    writeFileSync(bulkCfg, JSON.stringify({ apiKey: null }));
    const bulkSrv = spawnServer(['--port', '0', '--config', bulkCfg, '--db', join(tmp, 'state-bulk.db')], testServerEnv);
    try {
      const { apiKey: bulkKey, base: bulkBase } = await awaitStartup(bulkSrv);
      // Reads must keep answering while the import transaction runs: a large import
      // spills its cache and holds the writer lock, so a rollback-journal store would
      // fail /api/state and /api/files with database-is-locked 500s here.
      const reads = [];
      let reading = true;
      const readLoop = (async () => {
        while (reading) {
          for (const path of ['/api/state', '/api/files']) {
            try {
              const r = await fetch(new URL(path, bulkBase));
              reads.push(`${path}:${r.status}`);
            } catch (err) { reads.push(`${path}:${err.cause?.code ?? err.code ?? err.message}`); }
          }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      })();
      const { result: importRes, times, at, runEnd, control, controlAfter, elapsed } = await probeHealthWhile(bulkBase, () =>
        fetch(new URL(`${bulkBase}/api/import`), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bulkKey}` }, body: JSON.stringify({ source: bulkSource }) }));
      reading = false;
      await readLoop;
      // Heaviness floor: a synchronous import of this fixture must stall /health past
      // the 300 ms probe bound that assertFastProbes enforces, or the isolation check
      // could pass vacuously. 400 stays above that bound with headroom for faster CI
      // runners: the 21k fixture measured 371 ms on a 2026 runner, so this fixture
      // lands near 750 ms there.
      assert.ok(elapsed >= 400, `the bulk import is heavy enough to have stalled the old loop (${elapsed} ms)`);
      const importText = await importRes.text();
      assert.equal(importRes.status, 200, `bulk import failed: ${importText}`);
      const importBody = JSON.parse(importText);
      assert.equal(importBody.ok, true);
      assert.equal(importBody.state.inventory.rules.length, 14000);
      assertFastProbes({ times, at, runEnd, control, controlAfter }, 'the bulk import');
      assert.ok(reads.length >= 20, `reads ran during the import transaction (${reads.length})`);
      assert.deepEqual(reads.filter(s => !s.endsWith(':200')), [], `every read during the import answered 200: ${reads.filter(s => !s.endsWith(':200')).join(', ')}`);
      const stored = await (await fetch(new URL('/api/files', bulkBase))).json();
      assert.equal(stored.files.length, 42000, 'the import stored every fixture file');
    } finally { await stopServer(bulkSrv); }
  }

  {
    // Snapshot isolation: provision copies every stored byte (384 MB here) into a temp
    // snapshot dir before the child scripts start. That copy used to run synchronously
    // on the event loop; now it runs in the worker, and the dir is gone afterwards.
    const tinySource = join(tmp, 'tiny-source');
    mkdirSync(tinySource, { recursive: true });
    writeFileSync(join(tinySource, 'rule.md'), '---\ndescription: tiny\n---\n\nBody\n');
    // Each measured pass seeds its own db and starts its own server, so a retry pass
    // sees the same fresh fixture as the pass it re-checks, never that pass's state.
    let snapSeq = 0;
    const measureProvision = async () => {
      const snapDb = join(tmp, `state-snap-${++snapSeq}.db`);
      const seeded = new DatabaseSync(snapDb);
      try {
        seeded.exec('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);\nCREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, content BLOB NOT NULL);');
        const blob = Buffer.alloc(96 * 1024, 0xa5);
        const ins = seeded.prepare('INSERT INTO files (path, content) VALUES (?, ?)');
        seeded.exec('BEGIN');
        for (let i = 0; i < 4000; i++) ins.run(`bulk/blob-${String(i).padStart(4, '0')}.bin`, blob);
        seeded.exec('COMMIT');
        // Minimal state row for a path source, so loadState boots cleanly.
        seeded.prepare('INSERT OR REPLACE INTO state (id, value) VALUES (1, ?)').run(JSON.stringify({
          source: { kind: 'path', spec: tinySource, name: tinySource, ref: '', importedSha: '', importedAt: '2026-01-01T00:00:00Z' },
          inventory: null, previous: null, changes: null,
        }));
      } finally { seeded.close(); }
      const snapCfg = join(tmp, `server-config-snap-${snapSeq}.json`);
      writeFileSync(snapCfg, JSON.stringify({ apiKey: null }));
      const snapSrv = spawnServer(['--port', '0', '--config', snapCfg, '--db', snapDb], testServerEnv);
      try {
        const { apiKey: snapKey, base: snapBase } = await awaitStartup(snapSrv);
        const started = Date.now();
        const probeRun = await probeHealthWhile(snapBase, () =>
          fetch(new URL('/provision', snapBase), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${snapKey}` }, body: '{}' }), snapSrv.pid);
        assert.equal(probeRun.result.status, 200);
        const provBody = await probeRun.result.json();
        assert.equal(typeof provBody.ok, 'boolean', 'provision responded with its result shape');
        const leftovers = readdirSync(serverTmp)
          .filter(n => n.startsWith('alate-snapshot-') && statSync(join(serverTmp, n)).mtimeMs >= started);
        assert.deepEqual(leftovers, [], 'the temp snapshot dir is gone after provision responds');
        return probeRun;
      } finally { await stopServer(snapSrv); }
    };
    // The defect class this test catches is a synchronous snapshot copy: it stalls
    // /health for the whole copy, about a second at this fixture size, and 300 ms
    // keeps that failure visible on every pass. One isolated rejection during this
    // op is the CI throttling shape (the 8183cd4 merge run measured 421 ms against
    // a 311 ms ceiling with both idle controls quiet and the served count green):
    // cgroup CPU or disk-writeback throttling while the worker holds the disk. The
    // measured pass records the server main thread's cpu and io state per probe, so
    // the re-measure unlocks only on a measured-idle main thread, and a
    // loop-blocking copy refuses instead.
    await assertFastProbesRetried(measureProvision, 'the 384 MB snapshot copy');
  }

  {
    // Busy timeout plus deferred check: while the worker delay holds an import, the
    // server keeps answering, a concurrent update check is deferred instead of blocking
    // or 500-ing, and exactly one check runs once the import settles.
    const delayCfg = join(tmp, 'server-config-delay.json');
    writeFileSync(delayCfg, JSON.stringify({ apiKey: null }));
    // Own tiny fixture: the shared `data` fixture is renamed away by an earlier test.
    const delaySource = join(tmp, 'delay-source');
    mkdirSync(delaySource, { recursive: true });
    writeFileSync(join(delaySource, 'rule.md'), '---\ndescription: delay rule\n---\n\nBody\n');
    const delaySrv = spawnServer(['--port', '0', '--config', delayCfg, '--db', join(tmp, 'state-delay.db')], { ...testServerEnv, ALATE_TEST_WORKER_DELAY_MS: '1500' });
    try {
      const { apiKey: delayKey, base: delayBase } = await awaitStartup(delaySrv);
      const started = Date.now();
      const importP = fetch(new URL(`${delayBase}/api/import`), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${delayKey}` }, body: JSON.stringify({ source: delaySource }) });
      const [stateR, healthR, checkR, editR] = await Promise.all([
        fetch(new URL('/api/state', delayBase)),
        fetch(new URL('/health', delayBase)),
        fetch(new URL('/api/updates/check', delayBase), { method: 'POST', headers: { Authorization: `Bearer ${delayKey}` } }),
        // An edit issued during the held import queues behind it in the worker and
        // applies against the settled state; a stale base would be refused with 409.
        fetch(new URL(`${delayBase}/api/file`), { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${delayKey}` }, body: JSON.stringify({ path: 'queued-edit.md', base: null, content: 'queued edit\n' }) }),
      ]);
      assert.equal(stateR.status, 200);
      assert.equal(healthR.status, 200);
      const editBody = await editR.json().catch(() => ({}));
      assert.equal(editR.status, 200, `the queued edit must apply after the import settles: ${JSON.stringify(editBody)}`);
      assert.equal(editBody.ok, true);
      const queued = await (await fetch(new URL('/api/file?path=queued-edit.md', delayBase))).json();
      assert.equal(queued.content, 'queued edit\n', 'the queued edit ran against the settled snapshot');
      const checkText = await checkR.text();
      assert.equal(checkR.status, 200, `the deferred update check must not 500: ${checkText}`);
      const deferredAt = JSON.parse(checkText).checkedAt;
      const importRes = await importP;
      const importElapsed = Date.now() - started;
      assert.ok(importElapsed >= 1000, 'the worker delay held the import open while the probes ran');
      const importText = await importRes.text();
      assert.equal(importRes.status, 200, `delayed import failed: ${importText}`);
      assert.equal(JSON.parse(importText).ok, true);
      // The check that arrived during the import ran after it settled: a fresh checkedAt.
      const check2 = await fetch(new URL('/api/updates/check', delayBase), { method: 'POST', headers: { Authorization: `Bearer ${delayKey}` } });
      assert.equal(check2.status, 200);
      const check2Body = await check2.json();
      assert.ok(check2Body.checkedAt, 'the post-import check reports a checkedAt');
      assert.ok(String(check2Body.checkedAt) > String(deferredAt ?? ''), 'the deferred check ran after the import settled, not before');
    } finally { await stopServer(delaySrv); }
  }

  {
    // Edit isolation: a path-source file edit also runs as a worker op, so /health keeps
    // answering while the commit+push runs, and an update check that arrives during the
    // edit is deferred exactly like one that arrives during an import.
    const editDelayCfg = join(tmp, 'server-config-edit-delay.json');
    writeFileSync(editDelayCfg, JSON.stringify({ apiKey: null }));
    // Own tiny fixture: a git work tree with a bare upstream, so the edit can commit and push.
    const editDelaySeed = join(tmp, 'edit-delay-seed');
    const editDelayBare = join(tmp, 'edit-delay-bare.git');
    const editDelaySource = join(tmp, 'edit-delay-source');
    mkdirSync(editDelaySeed, { recursive: true });
    writeFileSync(join(editDelaySeed, 'notes.md'), 'seed notes\n');
    assert.equal(git(['init', '-q', '-b', 'main', editDelaySeed]).status, 0);
    git(['-C', editDelaySeed, 'config', 'user.name', 't']);
    git(['-C', editDelaySeed, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', editDelaySeed, 'add', '-A']).status, 0);
    assert.equal(git(['-C', editDelaySeed, 'commit', '-qm', 'seed']).status, 0);
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', editDelayBare]).status, 0);
    assert.equal(git(['-C', editDelaySeed, 'push', '-q', editDelayBare, 'main']).status, 0);
    assert.equal(git(['clone', '-q', editDelayBare, editDelaySource]).status, 0);
    git(['-C', editDelaySource, 'config', 'user.name', 't']);
    git(['-C', editDelaySource, 'config', 'user.email', 't@t']);
    const editDelaySrv = spawnServer(['--port', '0', '--config', editDelayCfg, '--db', join(tmp, 'state-edit-delay.db')], { ...testServerEnv, ALATE_TEST_WORKER_DELAY_MS: '1500' });
    try {
      const { apiKey: editDelayKey, base: editDelayBase } = await awaitStartup(editDelaySrv);
      const editAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${editDelayKey}` };
      // The import eats one worker delay too: it must be settled before the hash read below.
      const started = Date.now();
      const importRes = await fetch(new URL(`${editDelayBase}/api/import`), { method: 'POST', headers: editAuth, body: JSON.stringify({ source: editDelaySource }) });
      assert.ok(Date.now() - started >= 1000, 'the worker delay held the import open');
      const importText = await importRes.text();
      assert.equal(importRes.status, 200, `delayed import failed: ${importText}`);
      assert.equal(JSON.parse(importText).ok, true);
      const before = await (await fetch(new URL('/api/file?path=notes.md', editDelayBase), { headers: { Authorization: `Bearer ${editDelayKey}` } })).json();
      const moved = `${before.content}edited on the worker\n`;
      let deferredCheck = null;
      const { result: editRes, times, at, runEnd, control, controlAfter, elapsed } = await probeHealthWhile(editDelayBase, () => {
        const editP = fetch(new URL('/api/file', editDelayBase), { method: 'PUT', headers: editAuth, body: JSON.stringify({ path: 'notes.md', content: moved, base: before.hash, message: 'test: edit through the worker' }) });
        // Fired while the edit holds the worker: the route defers it, it must not block or 500.
        deferredCheck = fetch(new URL('/api/updates/check', editDelayBase), { method: 'POST', headers: { Authorization: `Bearer ${editDelayKey}` } });
        return editP;
      });
      assert.ok(elapsed >= 1000, 'the worker delay held the edit open');
      const editText = await editRes.text();
      assert.equal(editRes.status, 200, `the delayed edit failed: ${editText}`);
      const edit = JSON.parse(editText);
      assert.equal(edit.ok, true);
      assert.match(edit.commit, /^[0-9a-f]{40}$/);
      assert.equal(edit.pushed, true, 'the edit reached the bare upstream');
      assertFastProbes({ times, at, runEnd, control, controlAfter }, 'the file edit');
      const deferredRes = await deferredCheck;
      const deferredText = await deferredRes.text();
      assert.equal(deferredRes.status, 200, `the deferred update check must not 500: ${deferredText}`);
      const deferredAt = JSON.parse(deferredText).checkedAt;
      // The check that arrived during the edit ran after it settled: a fresh checkedAt.
      const check2 = await fetch(new URL('/api/updates/check', editDelayBase), { method: 'POST', headers: { Authorization: `Bearer ${editDelayKey}` } });
      assert.equal(check2.status, 200);
      const check2Body = await check2.json();
      assert.ok(check2Body.checkedAt, 'the post-edit check reports a checkedAt');
      assert.ok(String(check2Body.checkedAt) > String(deferredAt ?? ''), 'the deferred check ran after the edit settled, not before');
      const after = await (await fetch(new URL('/api/file?path=notes.md', editDelayBase), { headers: { Authorization: `Bearer ${editDelayKey}` } })).json();
      assert.equal(after.content, moved, 'snapshot re-imported after the edit');
    } finally { await stopServer(editDelaySrv); }
  }

  {
    // Deferred check against a queued import: an edit holds the worker, an import queues
    // behind it, and a check that arrives during the edit is deferred. The edit's release
    // point must go through runDeferredCheck like the import's own release point: it may
    // start the check only once no op is queued, because a check that starts between the
    // edit and the queued import writes its rows inside the import's transaction
    // (busy_timeout 50 ms on the checker's connection) and lands "update check failed"
    // with stale rows (ALAT-392).
    const queueCfg = join(tmp, 'server-config-queue-defer.json');
    writeFileSync(queueCfg, JSON.stringify({ apiKey: null }));
    const queueSource = join(tmp, 'queue-defer-source');
    mkdirSync(queueSource, { recursive: true });
    writeFileSync(join(queueSource, 'rule.md'), '---\ndescription: queue defer rule\n---\n\nBody\n');
    const queueSrv = spawnServer(['--port', '0', '--config', queueCfg, '--db', join(tmp, 'state-queue-defer.db'), '--interval', '100000'], { ...testServerEnv, ALATE_TEST_WORKER_DELAY_MS: '2500' });
    try {
      const { apiKey: queueKey, base: queueBase } = await awaitStartup(queueSrv);
      const queueAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${queueKey}` };
      const updatesAt = async () => (await (await fetch(new URL('/api/updates', queueBase), { headers: { Authorization: `Bearer ${queueKey}` } })).json()).checkedAt;
      // The setup import settles together with its own follow-up check, so `staleAt` is
      // the last served checkedAt while the race below runs. A path source keeps the
      // repo timer check away, and the long --interval keeps every tick away.
      const setupRes = await fetch(new URL(`${queueBase}/api/import`), { method: 'POST', headers: queueAuth, body: JSON.stringify({ source: queueSource }) });
      const setupText = await setupRes.text();
      assert.equal(setupRes.status, 200, `the setup import failed: ${setupText}`);
      assert.equal(JSON.parse(setupText).ok, true);
      await waitFor(async () => (await updatesAt()) !== null, 10_000);
      const staleAt = await updatesAt();
      assert.ok(staleAt, 'the setup check left a checkedAt to compare against');
      // The edit dequeues first and holds the worker; the import is sent while it runs,
      // so selectSource queues it behind the edit, and the check that arrives during the
      // edit is deferred. The check's response still carrying the stale checkedAt proves
      // it was deferred, not run.
      const editP = fetch(new URL(`${queueBase}/api/file`), { method: 'PUT', headers: queueAuth, body: JSON.stringify({ path: 'queued-edit.md', base: null, content: 'queued edit\n' }) });
      await new Promise(r => setTimeout(r, 300));
      const importP = fetch(new URL(`${queueBase}/api/import`), { method: 'POST', headers: queueAuth, body: JSON.stringify({ source: queueSource }) });
      // The window poll below may fail (the bug's own signal) while this request is still
      // in flight: mark it handled so the teardown cannot turn its rejection into an
      // unhandled one; the await below still observes the real outcome.
      importP.catch(() => { });
      const deferredRes = await fetch(new URL('/api/updates/check', queueBase), { method: 'POST', headers: { Authorization: `Bearer ${queueKey}` } });
      assert.equal(deferredRes.status, 200);
      const deferredAt = (await deferredRes.json()).checkedAt;
      assert.equal(deferredAt, staleAt, 'the check arrived during the edit and was deferred, not run');
      const editRes = await editP;
      const editText = await editRes.text();
      assert.equal(editRes.status, 200, `the edit failed: ${editText}`);
      assert.equal(JSON.parse(editText).ok, true);
      // The edit's release point runs while the queued import is still in flight: its
      // own worker delay holds it for another >=2500 ms past the dequeue. No check may
      // start in this window, so the served checkedAt must stay the stale one for the
      // whole window; a check that starts here writes inside the import's transaction.
      const windowEnd = Date.now() + 1000;
      while (Date.now() < windowEnd) {
        const duringAt = await updatesAt();
        assert.equal(duringAt, staleAt, 'a check started while the queued import was still in flight');
        await new Promise(r => setTimeout(r, 100));
      }
      // The import settles: the deferred check runs now and serves a fresh checkedAt.
      const importRes = await importP;
      const importText = await importRes.text();
      assert.equal(importRes.status, 200, `the queued import failed: ${importText}`);
      assert.equal(JSON.parse(importText).ok, true);
      await waitFor(async () => (await updatesAt()) > staleAt, 10_000);
      assert.ok((await updatesAt()) > staleAt, 'the deferred check ran after the import settled, not before');
    } finally { await stopServer(queueSrv); }
  }

  {
    // The closed network set (clone, ls-remote, fetch, push) keeps the 15 s SIGKILL cap
    // and every local subcommand takes the 120 s SIGTERM deadline. Direct classifier
    // asserts: fetch has no caller to drive, and each element of the card's closed set
    // needs its own pin, so a mutant that drops one from the list cannot pass
    // (ALAT-327 send-back). The one deadline override lives at the path-source push's
    // call site (editPathSource), not in this classifier: the end-to-end hook tests
    // pin it.
    const net327 = { timeout: 15000, killSignal: 'SIGKILL' };
    const local327 = { timeout: 120000, killSignal: 'SIGTERM' };
    assert.deepEqual(gitSpawnDeadline(['clone', '--quiet', '--depth', '1', 'https://x/own/data', '/tmp/d']), net327, 'clone keeps the network cap');
    assert.deepEqual(gitSpawnDeadline(['ls-remote', 'https://x/own/data', 'HEAD']), net327, 'ls-remote keeps the network cap');
    assert.deepEqual(gitSpawnDeadline(['fetch', 'origin']), net327, 'fetch keeps the network cap');
    assert.deepEqual(gitSpawnDeadline(['push']), net327, 'push keeps the network cap');
    assert.deepEqual(gitSpawnDeadline(['push', 'origin', 'HEAD:main']), net327, 'the repo-source push form keeps the network cap');
    assert.deepEqual(gitSpawnDeadline(['-c', 'user.name=alate', '-c', 'user.email=alate@localhost', 'commit', '-m', 'x', '--', 'notes.md']), local327, 'a commit behind identity pins takes the local deadline');
    for (const args327 of [['add', '-A', '--', 'notes.md'], ['config', 'user.email'], ['rev-parse', '--is-inside-work-tree'], ['rev-list', '--count', 'HEAD'], ['ls-files', '--stage', '-z']]) {
      assert.deepEqual(gitSpawnDeadline(args327), local327, `the local subcommand ${args327[0]} takes the local deadline`);
    }
  }

  {
    // A pre-commit hook that outlasts a git deadline. The local commit deadline must
    // never SIGKILL git: SIGKILL strands .git/index.lock in the operator's work tree,
    // and every later git call there fails on the stale lock. The local deadline kills
    // with SIGTERM, so git runs its own lockfile cleanup first: a slow hook either
    // finishes inside the cap (the commit lands) or the edit fails clean (no lock
    // left). POSIX-only: the hook is an sh script.
    if (process.platform !== 'win32') {
      const hookSrc = join(tmp, 'hook-cap-source');
      assert.equal(git(['init', '-q', '-b', 'main', hookSrc]).status, 0);
      writeFileSync(join(hookSrc, 'notes.md'), 'seed notes\n');
      git(['-C', hookSrc, 'config', 'user.name', 't']);
      git(['-C', hookSrc, 'config', 'user.email', 't@t']);
      assert.equal(git(['-C', hookSrc, 'add', '-A']).status, 0);
      assert.equal(git(['-C', hookSrc, 'commit', '-qm', 'seed']).status, 0);
      const hookStarted = join(tmp, 'hook-cap-started');
      const hookFile = join(hookSrc, '.git', 'hooks', 'pre-commit');
      writeFileSync(hookFile, `#!/bin/sh\ntouch '${hookStarted}'\nsleep 20\n`, { mode: 0o755 });
      const hookLock = join(hookSrc, '.git', 'index.lock');
      // A fresh config per server: the first boot writes its generated key into the
      // config file, and a second boot of the same file would print no key line.
      const hookEdit = async (editSrc, content, dbName, override) => {
        const hookCfg = join(tmp, `server-config-hook-cap-${dbName}.json`);
        writeFileSync(hookCfg, JSON.stringify({ apiKey: null }));
        const env = { ...testServerEnv, ...(override ? { ALATE_TEST_GIT_LOCAL_TIMEOUT_MS: override } : {}) };
        const srv = spawnServer(['--port', '0', '--config', hookCfg, '--db', join(tmp, dbName)], env);
        try {
          const { apiKey: key, base: srvBase } = await awaitStartup(srv);
          const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
          const ir = await fetch(new URL(`${srvBase}/api/import`), { method: 'POST', headers: auth, body: JSON.stringify({ source: editSrc }) });
          assert.equal(ir.status, 200, JSON.stringify(await ir.json()));
          const before = await (await fetch(new URL('/api/file?path=notes.md', srvBase), { headers: auth })).json();
          const er = await fetch(new URL('/api/file', srvBase), { method: 'PUT', headers: auth, body: JSON.stringify({ path: 'notes.md', content, base: before.hash, message: 'test: slow pre-commit hook' }) });
          return { status: er.status, body: await er.json() };
        } finally { await stopServer(srv); }
      };
      // A hook that finishes inside the default local deadline: the commit succeeds and
      // leaves no lock. The 20 s sleep also pins the default deadline to outlast a real
      // hook, which the old 15 s network cap did not.
      const slowOk = await hookEdit(hookSrc, 'seed notes\nslow hook inside the cap\n', 'state-hook-cap-ok.db');
      assert.equal(slowOk.status, 200, JSON.stringify(slowOk.body));
      assert.ok(slowOk.body.commit, 'the commit finished inside the local deadline');
      assert.equal(existsSync(hookStarted), true, 'the pre-commit hook ran');
      assert.equal(existsSync(hookLock), false, 'the finished commit left no .git/index.lock');
      // A hook beyond an injected local deadline: git dies by SIGTERM, its own lockfile
      // cleanup removes .git/index.lock, and the edit fails client-safe.
      rmSync(hookStarted, { force: true });
      const slowRefused = await hookEdit(hookSrc, 'seed notes\nslow hook beyond the cap\n', 'state-hook-cap-term.db', '400');
      assert.equal(slowRefused.status, 400, JSON.stringify(slowRefused.body));
      assert.match(String(slowRefused.body.error ?? ''), /^git commit failed/);
      assert.equal(existsSync(hookStarted), true, 'the pre-commit hook started before the deadline');
      assert.equal(existsSync(hookLock), false, 'the SIGTERM deadline left no .git/index.lock');
      // The work tree stays usable: a later commit runs because the lock is gone (the
      // hook goes first, so its own sleep cannot stall this probe).
      rmSync(hookFile, { force: true });
      assert.equal(git(['-C', hookSrc, 'commit', '--allow-empty', '-qm', 'after the deadline']).status, 0, 'a later commit succeeds after the deadline kill');
      // The deadline must also fire during git add: add holds .git/index.lock the same
      // way commit does. A clean filter configured after the seed stalls the add under
      // the injected deadline; SIGTERM leaves no lock and the edit fails client-safe.
      const addSrc = join(tmp, 'add-cap-source');
      assert.equal(git(['init', '-q', '-b', 'main', addSrc]).status, 0);
      writeFileSync(join(addSrc, 'notes.md'), 'seed notes\n');
      git(['-C', addSrc, 'config', 'user.name', 't']);
      git(['-C', addSrc, 'config', 'user.email', 't@t']);
      assert.equal(git(['-C', addSrc, 'add', '-A']).status, 0);
      assert.equal(git(['-C', addSrc, 'commit', '-qm', 'seed']).status, 0);
      writeFileSync(join(addSrc, '.gitattributes'), '*.md filter=slow\n');
      assert.equal(git(['-C', addSrc, 'config', 'filter.slow.clean', 'sleep 4; cat']).status, 0);
      const addLock = join(addSrc, '.git', 'index.lock');
      const slowAdd = await hookEdit(addSrc, 'seed notes\nslow clean filter\n', 'state-add-cap.db', '400');
      assert.equal(slowAdd.status, 400, JSON.stringify(slowAdd.body));
      assert.match(String(slowAdd.body.error ?? ''), /^git add failed/);
      assert.equal(existsSync(addLock), false, 'the SIGTERM deadline left no .git/index.lock after the add kill');
      assert.equal(git(['-C', addSrc, 'commit', '--allow-empty', '-qm', 'after the add deadline']).status, 0, 'a later commit succeeds after the add kill');
    }
  }

  {
    // A stalled clone (server-git-network-children-no-deadline): a repo-source import
    // whose clone stalls must give up within the 15 s network cap and must never wait
    // for the local deadline. A TCP peer that accepts and never answers stands in for
    // the stalled remote, the same stand-in the ls-remote check above uses.
    if (process.platform !== 'win32') {
      const socketsClone = new Set();
      const clonePeer = createStallServer(sock => {
        socketsClone.add(sock);
        sock.on('close', () => socketsClone.delete(sock));
        sock.resume();
        sock.on('error', () => {});
      });
      const clonePort = await new Promise(resolve => { clonePeer.listen(0, '127.0.0.1', () => resolve(clonePeer.address().port)); });
      const cloneCfg = join(tmp, 'server-config-clone-cap.json');
      writeFileSync(cloneCfg, JSON.stringify({ apiKey: null }));
      const cloneSrv = spawnServer(['--port', '0', '--config', cloneCfg, '--db', join(tmp, 'state-clone-cap.db')], { ...testServerEnv, ALATE_TEST_GH_BASE: `https://127.0.0.1:${clonePort}` });
      try {
        const { apiKey: cloneKey, base: cloneBase } = await awaitStartup(cloneSrv);
        const cloneAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${cloneKey}` };
        const cloneStart = Date.now();
        const ir = await fetch(new URL(`${cloneBase}/api/import`), { method: 'POST', headers: cloneAuth, body: JSON.stringify({ source: 'own/data', kind: 'repo' }) });
        const cloneTook = Date.now() - cloneStart;
        const cloneBody = await ir.json();
        assert.equal(ir.status, 400, JSON.stringify(cloneBody));
        assert.ok(String(cloneBody.error ?? '').startsWith('git clone failed for own/data'), `the stalled clone reports its failure: ${cloneBody.error}`);
        assert.ok(cloneTook < 20000, `the stalled clone gave up within the network cap (${cloneTook}ms)`);
      } finally {
        for (const s of socketsClone) s.destroy();
        await new Promise(resolve => clonePeer.close(() => resolve()));
        await stopServer(cloneSrv);
      }
    }
  }

  {
    // A pre-push hook in the operator's own work tree past the 15 s network cap: the
    // path-source push takes the local SIGTERM deadline instead (ALAT-363), so a
    // test-suite hook that runs 20 s finishes and the edit lands on the bare remote. A
    // mutant that keeps the path-source push on the network cap SIGKILLs git at 15 s
    // and fails this edit. POSIX-only: the hook is an sh script.
    if (process.platform !== 'win32') {
      const pushSrc = join(tmp, 'push-cap-source');
      const pushBare = join(tmp, 'push-cap-bare.git');
      assert.equal(git(['init', '-q', '--bare', '-b', 'main', pushBare]).status, 0);
      assert.equal(git(['init', '-q', '-b', 'main', pushSrc]).status, 0);
      writeFileSync(join(pushSrc, 'notes.md'), 'seed notes\n');
      git(['-C', pushSrc, 'config', 'user.name', 't']);
      git(['-C', pushSrc, 'config', 'user.email', 't@t']);
      assert.equal(git(['-C', pushSrc, 'add', '-A']).status, 0);
      assert.equal(git(['-C', pushSrc, 'commit', '-qm', 'seed']).status, 0);
      assert.equal(git(['-C', pushSrc, 'remote', 'add', 'origin', pushBare]).status, 0);
      assert.equal(git(['-C', pushSrc, 'push', '-q', '-u', 'origin', 'main']).status, 0);
      mkdirSync(join(pushSrc, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(pushSrc, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nsleep 20\nexit 0\n', { mode: 0o755 });
      const pushCfg = join(tmp, 'server-config-push-cap.json');
      writeFileSync(pushCfg, JSON.stringify({ apiKey: null }));
      // No ALATE_TEST_GIT_LOCAL_TIMEOUT_MS override: the default 120 s local deadline
      // must outlast the 20 s hook that the 15 s network cap could not.
      const pushSrv = spawnServer(['--port', '0', '--config', pushCfg, '--db', join(tmp, 'state-push-cap.db')], testServerEnv);
      try {
        const { apiKey: pushKey, base: pushBase } = await awaitStartup(pushSrv);
        const pushAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${pushKey}` };
        const ir = await fetch(new URL(`${pushBase}/api/import`), { method: 'POST', headers: pushAuth, body: JSON.stringify({ source: pushSrc }) });
        assert.equal(ir.status, 200, JSON.stringify(await ir.json()));
        const before = await (await fetch(new URL('/api/file?path=notes.md', pushBase), { headers: pushAuth })).json();
        const er = await fetch(new URL('/api/file', pushBase), { method: 'PUT', headers: pushAuth, body: JSON.stringify({ path: 'notes.md', content: 'seed notes\npush past the cap\n', base: before.hash, message: 'test: push past the cap' }) });
        const pushBody = await er.json();
        assert.equal(er.status, 200, `the edit survives the 20 s pre-push hook: ${JSON.stringify(pushBody)}`);
        assert.equal(pushBody.pushed, true, 'the edit pushed past the 20 s hook');
        assert.ok(git(['--git-dir', pushBare, 'show', 'main:notes.md'], { encoding: 'utf8' }).stdout.includes('push past the cap'), 'the push reached the bare remote');
        assert.equal(existsSync(join(pushSrc, '.git', 'refs', 'remotes', 'origin', 'main.lock')), false, 'the push left no remote-tracking ref lock');
      } finally { await stopServer(pushSrv); }
    }
  }

  {
    // The repo-source push keeps the 15 s SIGKILL cap (ALAT-363): it runs in the
    // server's own temp clone, where no operator hook executes, so a stalled remote
    // must not hold the edit route past the cap. A pre-receive hook on the bare
    // upstream that sleeps past the cap stands in for the stalled remote. POSIX-only:
    // the hook is an sh script.
    if (process.platform !== 'win32') {
      const rpushBare = join(tmp, 'gh', 'demo', 'pushcap.git');
      const rpushSeed = join(tmp, 'push-cap-repo-seed');
      assert.equal(git(['init', '-q', '--bare', '-b', 'main', rpushBare]).status, 0);
      mkdirSync(rpushSeed, { recursive: true });
      writeFileSync(join(rpushSeed, 'notes.md'), 'seed notes\n');
      assert.equal(git(['init', '-q', '-b', 'main', rpushSeed]).status, 0);
      git(['-C', rpushSeed, 'config', 'user.name', 't']);
      git(['-C', rpushSeed, 'config', 'user.email', 't@t']);
      assert.equal(git(['-C', rpushSeed, 'add', '-A']).status, 0);
      assert.equal(git(['-C', rpushSeed, 'commit', '-qm', 'seed']).status, 0);
      assert.equal(git(['-C', rpushSeed, 'push', '-q', rpushBare, 'main']).status, 0);
      writeFileSync(join(rpushBare, 'hooks', 'pre-receive'), '#!/bin/sh\nsleep 16\n', { mode: 0o755 });
      const rpushCfg = join(tmp, 'server-config-repo-push-cap.json');
      writeFileSync(rpushCfg, JSON.stringify({ apiKey: null }));
      const rpushSrv = spawnServer(['--port', '0', '--config', rpushCfg, '--db', join(tmp, 'state-repo-push-cap.db')], testServerEnv);
      try {
        const { apiKey: rpushKey, base: rpushBase } = await awaitStartup(rpushSrv);
        const rpushAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${rpushKey}` };
        const ir = await fetch(new URL(`${rpushBase}/api/import`), { method: 'POST', headers: rpushAuth, body: JSON.stringify({ source: 'https://github.com/demo/pushcap.git', kind: 'repo' }) });
        assert.equal(ir.status, 200, JSON.stringify(await ir.json()));
        const before = await (await fetch(new URL('/api/file?path=notes.md', rpushBase), { headers: rpushAuth })).json();
        const pushStart = Date.now();
        const er = await fetch(new URL('/api/file', rpushBase), { method: 'PUT', headers: rpushAuth, body: JSON.stringify({ path: 'notes.md', content: 'seed notes\nrepo push past the cap\n', base: before.hash, message: 'test: repo push past the cap' }) });
        const pushTook = Date.now() - pushStart;
        const pushBody = await er.json();
        assert.equal(er.status, 502, JSON.stringify(pushBody));
        assert.ok(String(pushBody.error ?? '').startsWith('git push failed'), `the stalled repo push reports its failure: ${pushBody.error}`);
        assert.ok(pushTook < 20000, `the stalled repo push gave up within the network cap (${pushTook}ms)`);
      } finally { await stopServer(rpushSrv); }
    }
  }

  {
    // An edit queued behind an in-flight import runs against the state that import
    // stored: the base hash read from the replaced source must be refused, and the
    // import's source must survive. An edit dispatched outside importChain carried a
    // stale state snapshot, re-imported the replaced source and silently un-did the import.
    const raceCfg = join(tmp, 'server-config-edit-race.json');
    writeFileSync(raceCfg, JSON.stringify({ apiKey: null }));
    const raceA = join(tmp, 'race-source-a');
    const raceB = join(tmp, 'race-source-b');
    for (const [dir, line] of [[raceA, 'from source a\n'], [raceB, 'from source b\n']]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'notes.md'), line);
      assert.equal(git(['init', '-q', '-b', 'main', dir]).status, 0);
      git(['-C', dir, 'config', 'user.name', 't']);
      git(['-C', dir, 'config', 'user.email', 't@t']);
    }
    const raceSrv = spawnServer(['--port', '0', '--config', raceCfg, '--db', join(tmp, 'state-edit-race.db')], { ...testServerEnv, ALATE_TEST_WORKER_DELAY_MS: '1500' });
    try {
      const { apiKey: raceKey, base: raceBase } = await awaitStartup(raceSrv);
      const raceAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${raceKey}` };
      const raceGet = async route => fetch(new URL(route, raceBase), { headers: { Authorization: `Bearer ${raceKey}` } });
      let r = await fetch(new URL(`${raceBase}/api/import`), { method: 'POST', headers: raceAuth, body: JSON.stringify({ source: raceA }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      const aNotes = await (await raceGet('/api/file?path=notes.md')).json();
      // The worker delay holds the B import while the edit queues behind it.
      const importB = fetch(new URL(`${raceBase}/api/import`), { method: 'POST', headers: raceAuth, body: JSON.stringify({ source: raceB }) });
      const editP = fetch(new URL('/api/file', raceBase), { method: 'PUT', headers: raceAuth, body: JSON.stringify({ path: 'notes.md', content: 'stale edit\n', base: aNotes.hash, message: 'test: queued edit' }) });
      const importBRes = await importB;
      assert.equal(importBRes.status, 200, 'the B import settled');
      const editRes = await editP;
      const editText = await editRes.text();
      assert.equal(editRes.status, 409, `the stale-base edit must be refused: ${editText}`);
      const raceState = await (await raceGet('/api/state')).json();
      assert.equal(raceState.source.spec, raceB, 'the import survived the queued edit');
      const stored = await (await raceGet('/api/file?path=notes.md')).json();
      assert.equal(stored.content, 'from source b\n', 'the stored snapshot holds B, not the replaced source or the stale edit');
    } finally { await stopServer(raceSrv); }
  }

  {
    // Provision vs queued ops: an import and a file edit queued before POST /provision
    // must never run mid-provision. The provision refuses with 409 while an import or a
    // file write is queued or running; the queued ops settle first, and the provision
    // that follows copies the settled state: provision.sha names the head the snapshot
    // copied, that head is the stored edit commit, and /health then reports pending
    // false — what is stored is provisioned.
    const provShaCfg = join(tmp, 'server-config-prov-sha.json');
    writeFileSync(provShaCfg, JSON.stringify({ apiKey: null }));
    // Own fixture: bare upstream behind a GH_BASE rewrite, seeded with a valid data layout.
    const provShaSeed = join(tmp, 'prov-sha-seed');
    const provShaGh = join(tmp, 'prov-sha-gh');
    const provShaBare = join(provShaGh, 'demo3', 'data');
    mkdirSync(provShaSeed, { recursive: true });
    mkdirSync(join(provShaSeed, 'user', 'omp', 'agent', 'rules'), { recursive: true });
    mkdirSync(join(provShaSeed, 'projects'), { recursive: true });
    writeFileSync(join(provShaSeed, 'user', 'omp', 'agent', 'rules', 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
    writeFileSync(join(provShaSeed, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
    // Frontmatter on both files: sync.mjs rejects a rules-candidate without a description.
    writeFileSync(join(provShaSeed, 'notes.md'), '---\ndescription: seed notes\n---\n\nseed notes\n');
    assert.equal(git(['init', '-q', '-b', 'main', provShaSeed]).status, 0);
    git(['-C', provShaSeed, 'config', 'user.name', 't']);
    git(['-C', provShaSeed, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', provShaSeed, 'add', '-A']).status, 0);
    assert.equal(git(['-C', provShaSeed, 'commit', '-qm', 'seed']).status, 0);
    mkdirSync(join(provShaGh, 'demo3'), { recursive: true });
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', provShaBare]).status, 0);
    assert.equal(git(['-C', provShaSeed, 'push', '-q', provShaBare, 'main']).status, 0);
    // The worker delay holds the queued import and edit in flight while POST /provision
    // arrives, so the refusal is exact and never depends on script wall time.
    const provShaSrv = spawnServer(['--port', '0', '--config', provShaCfg, '--db', join(tmp, 'state-prov-sha.db')], {
      ...testServerEnv,
      ALATE_TEST_WORKER_DELAY_MS: '400',
      ALATE_TEST_GH_BASE: pathToFileURL(provShaGh).href,
    });
    try {
      const { apiKey: provShaKey, base: provShaBase } = await awaitStartup(provShaSrv);
      const provShaAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${provShaKey}` };
      let r = await fetch(new URL(`${provShaBase}/api/import`), { method: 'POST', headers: provShaAuth, body: JSON.stringify({ source: 'https://github.com/demo3/data', kind: 'repo' }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      const notes = await (await fetch(new URL('/api/file?path=notes.md', provShaBase))).json();
      // The import and the edit hold importChain while POST /provision arrives: the
      // provision must refuse, never interleave its snapshot and scripts with them.
      const importP = fetch(new URL(`${provShaBase}/api/import`), { method: 'POST', headers: provShaAuth, body: JSON.stringify({ source: 'https://github.com/demo3/data', kind: 'repo' }) });
      const editP = fetch(new URL('/api/file', provShaBase), { method: 'PUT', headers: provShaAuth, body: JSON.stringify({ path: 'notes.md', content: '---\ndescription: queued notes\n---\n\nqueued edit\n', base: notes.hash, message: 'test: edit queued before provision' }) });
      const provP = fetch(new URL('/provision', provShaBase), { method: 'POST', headers: provShaAuth, body: '{}' });
      const provText = await (await provP).text();
      assert.equal(JSON.parse(provText).error, 'import or file write in progress', `the provision must refuse while an import or a file write is queued: ${provText}`);
      const editRes = await editP;
      const editText = await editRes.text();
      assert.equal(editRes.status, 200, `the queued edit settles after the refused provision: ${editText}`);
      const edit = JSON.parse(editText);
      assert.equal(edit.pushed, true, 'the queued edit reached the bare upstream');
      const importRes = await importP;
      assert.equal(importRes.status, 200, 'the import that queued first settled');
      const state = await (await fetch(new URL('/api/state', provShaBase))).json();
      assert.equal(state.source.importedSha, edit.commit, 'the stored source holds the edit commit');
      const health = await (await fetch(new URL('/health', provShaBase))).json();
      assert.equal(health.pending, true, 'the stored edit commit still needs a provision');
      // The provision that now runs copies the settled head: provision.sha names the
      // commit the snapshot copied, and what is stored is provisioned.
      const provRes = await fetch(new URL('/provision', provShaBase), { method: 'POST', headers: provShaAuth, body: '{}' });
      const provBodyText = await provRes.text();
      assert.equal(provRes.status, 200, `the provision answers once the source is quiet: ${provBodyText}`);
      const provBody = JSON.parse(provBodyText);
      assert.equal(provBody.ok, true, `the provision scripts must succeed: ${JSON.stringify((provBody.results ?? []).map(r => ({ script: r.script, code: r.code, output: (r.output ?? '').slice(0, 300) })))}`);
      const after = await (await fetch(new URL('/api/state', provShaBase))).json();
      assert.match(after.provision.sha, /^[0-9a-f]{40}$/);
      assert.equal(after.provision.sha, edit.commit, 'provision.sha names the commit the snapshot copied, the settled head');
      const healthAfter = await (await fetch(new URL('/health', provShaBase))).json();
      assert.equal(healthAfter.pending, false, 'the settled head is provisioned');
    } finally { await stopServer(provShaSrv); }
  }

  {
    // ALAT-322 race: a provision that arrives while a file edit is queued or running
    // must never see the edit's write land mid-run ("one file edit at a time, and never
    // during a provision"). The worker delay holds the edit open; the provision that
    // arrives 0.2 s into it answers at once, so the edit's write lands only after
    // /provision returned. Samples of /health and the source tree while both requests
    // are in flight must never hold running:true with the edited file on disk.
    const raceCfg = join(tmp, 'server-config-prov-edit-race.json');
    writeFileSync(raceCfg, JSON.stringify({ apiKey: null }));
    const raceSrc = join(tmp, 'prov-edit-race-src');
    mkdirSync(raceSrc, { recursive: true });
    writeFileSync(join(raceSrc, 'seed.md'), '---\ndescription: race seed\n---\n\nrace seed\n');
    const raceSrv = spawnServer(['--port', '0', '--config', raceCfg, '--db', join(tmp, 'state-prov-edit-race.db')], { ...testServerEnv, ALATE_TEST_WORKER_DELAY_MS: '1500' });
    try {
      const { apiKey: raceKey, base: raceBase } = await awaitStartup(raceSrv);
      const raceAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${raceKey}` };
      const raceGet = async route => fetch(new URL(route, raceBase), { headers: { Authorization: `Bearer ${raceKey}` } });
      let r = await fetch(new URL(`${raceBase}/api/import`), { method: 'POST', headers: raceAuth, body: JSON.stringify({ source: raceSrc }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      const raceState = await (await raceGet('/api/state')).json();
      assert.equal(raceState.source.name, raceSrc, 'the path source is the race fixture dir');
      const editedFile = join(raceSrc, 'NEW.md');
      // Fire the edit, then the provision 0.2 s into it.
      const putP = fetch(new URL('/api/file', raceBase), { method: 'PUT', headers: raceAuth, body: JSON.stringify({ path: 'NEW.md', base: null, content: 'mid-provision probe\n', message: 'test: edit vs provision race' }) });
      await new Promise(resolve => setTimeout(resolve, 200));
      const provP = fetch(new URL('/provision', raceBase), { method: 'POST', headers: raceAuth, body: '{}' });
      // Sample /health and the source tree until both requests settle.
      const samples = [];
      let putDone = false, provDone = false;
      putP.then(() => { putDone = true; }, () => { putDone = true; });
      provP.then(() => { provDone = true; }, () => { provDone = true; });
      while (!(putDone && provDone)) {
        samples.push([(await (await raceGet('/health')).json()).running, existsSync(editedFile)]);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const putRes = await putP;
      const putText = await putRes.text();
      assert.ok(putRes.status === 200 || putRes.status === 409, `the edit answers 200 or 409: ${putRes.status} ${putText}`);
      if (putRes.status === 200) assert.equal(existsSync(editedFile), true, 'a 200 edit landed its file');
      assert.ok(!samples.some(([runningFlag, exists]) => runningFlag && exists), `the write must never land while /health reports running:true: ${JSON.stringify(samples)}`);
      const provRes = await provP;
      const provText = await provRes.text();
      assert.ok(provRes.status === 409 || provRes.status === 200, `the provision answers 409 or 200: ${provRes.status} ${provText}`);
    } finally { await stopServer(raceSrv); }
  }

  {
    // ALAT-394 race: two POST /config switches queue on the import chain. The first
    // switch fails inside the worker op; the second switch sets its own token while the
    // first waits. The failed switch must compare the value it set against the live
    // config before it restores: an unconditional restore writes the first token back
    // under the second success, and the stored config then disagrees with the answer
    // the second request gave. The worker delay holds the failing op while the second
    // route runs, so the interleaving is exact and never depends on clone wall time.
    const raceCfg = join(tmp, 'server-config-config-token-race.json');
    writeFileSync(raceCfg, JSON.stringify({ apiKey: null }));
    // Own tiny fixture: the shared `data` fixture is renamed away by an earlier test.
    const raceGood = join(tmp, 'config-race-source');
    mkdirSync(raceGood, { recursive: true });
    writeFileSync(join(raceGood, 'rule.md'), '---\ndescription: config race rule\n---\n\nBody\n');
    // An existing dir without .git: repoValid passes, the clone fails inside the worker op.
    const raceBad = join(tmp, 'config-race-bad-repo');
    mkdirSync(raceBad, { recursive: true });
    const raceRootA = join(tmp, 'config-race-root-a');
    const raceRootB = join(tmp, 'config-race-root-b');
    mkdirSync(raceRootA, { recursive: true });
    mkdirSync(raceRootB, { recursive: true });
    const raceSrv = spawnServer(['--port', '0', '--config', raceCfg, '--db', join(tmp, 'state-config-race.db')], { ...testServerEnv, ALATE_TEST_WORKER_DELAY_MS: '600' });
    try {
      const { apiKey: raceKey, base: raceBase } = await awaitStartup(raceSrv);
      const raceAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${raceKey}` };
      let r = await fetch(new URL(`${raceBase}/config`), { method: 'POST', headers: raceAuth, body: JSON.stringify({ path: raceGood, token: 'alate-test-token-race-0', projectsRoot: raceRootA }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      const raceFailP = fetch(new URL(`${raceBase}/config`), { method: 'POST', headers: raceAuth, body: JSON.stringify({ repo: raceBad, token: 'alate-test-token-race-a', projectsRoot: raceRootB }) });
      const raceOkP = fetch(new URL(`${raceBase}/config`), { method: 'POST', headers: raceAuth, body: JSON.stringify({ path: raceGood, token: 'alate-test-token-race-b' }) });
      const raceFailRes = await raceFailP;
      const raceFailText = await raceFailRes.text();
      assert.equal(raceFailRes.status, 400, `the first queued switch must fail: ${raceFailText}`);
      const raceOkRes = await raceOkP;
      const raceOkText = await raceOkRes.text();
      assert.equal(raceOkRes.status, 200, `the second queued switch must succeed: ${raceOkText}`);
      assert.equal(JSON.parse(raceOkText).tokenSet, true, 'the second request answers tokenSet true');
      const storedRace = JSON.parse(readFileSync(raceCfg, 'utf8'));
      assert.equal(storedRace.token, 'alate-test-token-race-b', `the second token must survive the failed restore of the first switch, got ${JSON.stringify(storedRace.token)}`);
      assert.equal(storedRace.projectsRoot, raceRootA, `the own restore of the first switch still applies, got ${JSON.stringify(storedRace.projectsRoot)}`);
    } finally { await stopServer(raceSrv); }
  }

  {
    // The running re-check inside selectSource must release the queue counter when it
    // refuses. A refusal that skipped the callback's finally would leave opsQueued above
    // zero forever: every later POST /provision would answer 409 `import or file write
    // in progress` until restart, and dashCheck plus the deferred check would return
    // early for good. The wait-off seam queues an /api/import while the provision gate
    // holds running true — the one state where the re-check fires — and the follow-up
    // provision must run clean.
    const leakCfg = join(tmp, 'server-config-sel-leak.json');
    writeFileSync(leakCfg, JSON.stringify({ apiKey: null }));
    const leakDir = join(tmp, 'sel-leak-src');
    mkdirSync(leakDir, { recursive: true });
    writeFileSync(join(leakDir, 'rule.md'), '---\ndescription: leak rule\n---\n\nBody\n');
    const leakGate = join(tmp, 'sel-leak-provision-gate');
    const leakSrv = spawnServer(['--port', '0', '--config', leakCfg, '--db', join(tmp, 'state-sel-leak.db')], { ...testServerEnv, ALATE_TEST_PROVISION_GATE: leakGate, ALATE_TEST_IMPORT_RUNNING_WAIT_OFF: '1' });
    try {
      const { apiKey: leakKey, base: leakBase } = await awaitStartup(leakSrv);
      const leakAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${leakKey}` };
      const leakGet = async route => fetch(new URL(route, leakBase), { headers: { Authorization: `Bearer ${leakKey}` } });
      let r = await fetch(new URL(`${leakBase}/api/import`), { method: 'POST', headers: leakAuth, body: JSON.stringify({ source: leakDir }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      // The provision holds running true on the gate while the import queues behind it.
      writeFileSync(leakGate, '');
      const provP = fetch(new URL('/provision', leakBase), { method: 'POST', headers: leakAuth, body: '{}' });
      await waitFor(async () => (await (await leakGet('/health')).json()).running === true, 10_000);
      const impRes = await fetch(new URL(`${leakBase}/api/import`), { method: 'POST', headers: leakAuth, body: JSON.stringify({ source: leakDir }) });
      const impText = await impRes.text();
      assert.equal(impRes.status, 409, `the queued import refuses while the provision runs: ${impText}`);
      assert.equal(JSON.parse(impText).error, 'provision already running', 'the refusal comes from the chain re-check, not the wait');
      rmSync(leakGate, { force: true });
      const provRes = await provP;
      assert.equal(provRes.status, 200, 'the provision completes after the gate release');
      // The refusal released the queue counter: the next provision runs, it does not
      // answer the leaked-counter 409.
      r = await fetch(new URL('/provision', leakBase), { method: 'POST', headers: leakAuth, body: '{}' });
      const afterText = await r.text();
      assert.equal(r.status, 200, `the queue counter must be released after the refused import: ${r.status} ${afterText}`);
    } finally { await stopServer(leakSrv); }
  }

  {
    // dashCheck's re-check after the ahead lookup must honor `running`: a provision that
    // starts while the lookup awaits the count API drops the check. Without the guard the
    // resumed check writes its update state mid-provision and autoUpdate imports during it.
    const chkCfg = join(tmp, 'server-config-check-race.json');
    writeFileSync(chkCfg, JSON.stringify({ apiKey: null, autoUpdate: true, update: { lastChecked: null, remoteSha: '', provisionedSha: '' } }));
    const chkWork = join(tmp, 'chk-race-seed');
    const chkGh = join(tmp, 'chk-race-gh');
    const chkBare = join(chkGh, 'demo4', 'data');
    mkdirSync(chkWork, { recursive: true });
    mkdirSync(join(chkWork, 'user', 'omp', 'agent', 'rules'), { recursive: true });
    writeFileSync(join(chkWork, 'user', 'omp', 'agent', 'rules', 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
    assert.equal(git(['init', '-q', '-b', 'main', chkWork]).status, 0);
    git(['-C', chkWork, 'config', 'user.name', 't']);
    git(['-C', chkWork, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', chkWork, 'add', '-A']).status, 0);
    assert.equal(git(['-C', chkWork, 'commit', '-qm', 'seed']).status, 0);
    mkdirSync(join(chkGh, 'demo4'), { recursive: true });
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', chkBare]).status, 0);
    assert.equal(git(['-C', chkWork, 'push', '-q', chkBare, 'main']).status, 0);
    const bareSha = () => git(['-C', chkBare, 'rev-parse', 'main'], { encoding: 'utf8' }).stdout.trim();
    // The label response's sha never spawns git inside the handler: a spawn failure under
    // host load would crash the fixture server. The label ignores the item's sha; the
    // captured value only mirrors the bare head.
    let labelSha = '';
    // Fake count API: compare requests hold (a tick's ahead lookup waits there while the
    // provision starts), commits label requests answer at once, everything else refuses
    // like the suite's closed ports do.
    const compareHits = [];
    const commitHits = [];
    const held = [];
    let windowStart = Number.POSITIVE_INFINITY;
    const chkApi = createServer((req, res) => {
      const url = req.url ?? '';
      const label = /^\/repos\/demo4\/data\/commits\?sha=([0-9a-f]{40})&/.exec(url);
      if (label) commitHits.push({ sha: label[1], at: Date.now() });
      if (/^\/repos\/demo4\/data\/compare\//.test(url)) {
        compareHits.push(url);
        held.push(() => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ahead_by: 1 })); });
        return;
      }
      if (!label) {
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end('{}');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([{ sha: labelSha }]));
    });
    await new Promise(resolve => chkApi.listen(0, '127.0.0.1', resolve));
    const chkGate = join(tmp, 'chk-race-provision-gate');
    const chkSrv = spawnServer(['--port', '0', '--config', chkCfg, '--db', join(tmp, 'state-check-race.db'), '--interval', '1'], {
      ...testServerEnv,
      ALATE_TEST_GH_BASE: pathToFileURL(chkGh).href,
      ALATE_TEST_GITHUB_API_BASE: `http://127.0.0.1:${chkApi.address().port}`,
      ALATE_TEST_PROVISION_GATE: chkGate,
    });
    try {
      const { apiKey: chkKey, base: chkBase } = await awaitStartup(chkSrv);
      const chkAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${chkKey}` };
      let r = await fetch(new URL(`${chkBase}/api/import`), { method: 'POST', headers: chkAuth, body: JSON.stringify({ source: 'https://github.com/demo4/data', kind: 'repo' }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      const shaA = (await (await fetch(new URL('/api/state', chkBase))).json()).source.importedSha;
      assert.match(shaA, /^[0-9a-f]{40}$/);
      // The remote moves ahead between ticks: the next check finds the compare endpoint
      // and holds there. The provision gate keeps POST /provision spinning after it has
      // set running, so the held check resumes into a running provision.
      assert.equal(git(['-C', chkWork, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'ahead']).status, 0);
      assert.equal(git(['-C', chkWork, 'push', '-q', chkBare, 'main']).status, 0);
      const shaB = bareSha();
      assert.notEqual(shaA, shaB);
      labelSha = shaB;
      // A tick's ahead lookup must already sit inside the count API before the provision
      // starts: once running is true, later ticks return at the first guard and the
      // compare would never arrive.
      await waitFor(async () => compareHits.length > 0, 30_000);
      writeFileSync(chkGate, '');
      const provP = fetch(new URL('/provision', chkBase), { method: 'POST', headers: chkAuth, body: '{}' });
      // running flips true before the held check resumes, so the resumed check must see it.
      await new Promise(resolve => setTimeout(resolve, 150));
      windowStart = Date.now();
      for (const done of held.splice(0)) done();
      // The fix drops the resumed check: no autoUpdate import while the provision runs.
      // The bug path re-imports from the moved remote, and its commits label request
      // names the new sha inside this window.
      let bugSeen = false;
      const bugEnd = Date.now() + 1500;
      while (Date.now() < bugEnd) {
        if (commitHits.some(c => c.sha === shaB && c.at >= windowStart)) { bugSeen = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      // autoUpdate off before the provision settles, so a post-provision tick cannot
      // re-import and blur which import the assertion saw.
      r = await fetch(new URL('/api/settings', chkBase), { method: 'POST', headers: chkAuth, body: JSON.stringify({ autoUpdate: false }) });
      assert.equal(r.status, 200);
      rmSync(chkGate, { force: true });
      const provRes = await provP;
      assert.equal(provRes.status, 200, 'the provision held at the gate answered');
      const provBody = await provRes.json();
      assert.equal(provBody.ok, true, `the provision scripts must succeed: ${JSON.stringify((provBody.results ?? []).map(r => ({ script: r.script, code: r.code, output: (r.output ?? '').slice(0, 300) })))}`);
      assert.equal(bugSeen, false, 'a check that started before the provision must not import during it');
      const state = await (await fetch(new URL('/api/state', chkBase))).json();
      assert.equal(state.source.importedSha, shaA, 'the stored snapshot still holds the commit the provision ran for');
      assert.equal(state.provision.sha, shaA, 'provision.sha names the copied commit');
      const health = await (await fetch(new URL('/health', chkBase))).json();
      assert.equal(health.pending, false, 'the provisioned commit is not pending');
    } finally { await stopServer(chkSrv); chkApi.close(); }
  }

  {
    // The import guard: selectSource holds `importing` true around the worker op, and the
    // periodic check must not even reach the remote while it holds: a check that starts
    // mid-import fetches the ahead state and writes beside the worker's write transaction
    // (OTTR-807). A 50 ms tick fires dashCheck through a worker-delayed re-import, and the
    // remote moves ahead inside the window, so an unguarded check reaches the compare
    // endpoint while the guarded one never fetches.
    const defCfg = join(tmp, 'server-config-import-guard.json');
    writeFileSync(defCfg, JSON.stringify({ apiKey: null, autoUpdate: false }));
    const defWork = join(tmp, 'import-guard-seed');
    const defGh = join(tmp, 'import-guard-gh');
    const defBare = join(defGh, 'demo5', 'data');
    mkdirSync(defWork, { recursive: true });
    mkdirSync(join(defWork, 'user', 'omp', 'agent', 'rules'), { recursive: true });
    writeFileSync(join(defWork, 'user', 'omp', 'agent', 'rules', 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
    assert.equal(git(['init', '-q', '-b', 'main', defWork]).status, 0);
    git(['-C', defWork, 'config', 'user.name', 't']);
    git(['-C', defWork, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', defWork, 'add', '-A']).status, 0);
    assert.equal(git(['-C', defWork, 'commit', '-qm', 'seed']).status, 0);
    mkdirSync(join(defGh, 'demo5'), { recursive: true });
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', defBare]).status, 0);
    assert.equal(git(['-C', defWork, 'push', '-q', defBare, 'main']).status, 0);
    // The compare endpoint answers every dashCheck ahead lookup; the import's own label
    // fetch (a different endpoint shape) answers with an empty label. remoteHead is git.
    const compareHits = [];
    const defApi = createServer((req, res) => {
      if (/^\/repos\/demo5\/data\/compare\//.test(req.url ?? '')) {
        compareHits.push(Date.now());
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ahead_by: 1 }));
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([{ sha: '' }]));
    });
    await new Promise(resolve => defApi.listen(0, '127.0.0.1', resolve));
    const defSrv = spawnServer(['--port', '0', '--config', defCfg, '--db', join(tmp, 'state-import-guard.db'), '--interval', '1'], {
      ...testServerEnv,
      ALATE_TEST_GH_BASE: pathToFileURL(defGh).href,
      ALATE_TEST_GITHUB_API_BASE: `http://127.0.0.1:${defApi.address().port}`,
      ALATE_TEST_WORKER_DELAY_MS: '1200',
    });
    try {
      const { apiKey: defKey, base: defBase } = await awaitStartup(defSrv);
      const defAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${defKey}` };
      let r = await fetch(new URL(`${defBase}/api/import`), { method: 'POST', headers: defAuth, body: JSON.stringify({ source: 'https://github.com/demo5/data', kind: 'repo' }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      const shaA = (await (await fetch(new URL('/api/state', defBase))).json()).source.importedSha;
      assert.match(shaA, /^[0-9a-f]{40}$/);
      compareHits.length = 0;
      // The re-import holds the worker; the remote moves ahead inside the window, so only
      // an unguarded mid-import check can see the ahead state.
      const reImp = fetch(new URL(`${defBase}/api/import`), { method: 'POST', headers: defAuth, body: JSON.stringify({ source: 'https://github.com/demo5/data', kind: 'repo' }) });
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(git(['-C', defWork, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'ahead']).status, 0);
      assert.equal(git(['-C', defWork, 'push', '-q', defBare, 'main']).status, 0);
      const reRes = await reImp;
      assert.equal(reRes.status, 200, JSON.stringify(await reRes.json()));
      assert.equal(compareHits.length, 0, `no periodic check may fetch during an import: hits ${JSON.stringify(compareHits)}`);
    } finally { await stopServer(defSrv); defApi.close(); }
  }

  {
    // The local git deadline rides ALATE_TEST_GIT_LOCAL_TIMEOUT_MS: a commit that hangs in
    // a pre-commit hook dies by SIGTERM at the 300 ms override, so the edit fails with
    // git's own refusal. The seed holds no identity, so identArgs prepends the -c pairs
    // and the deadline args lead with them: the subcommand scan must skip them to find
    // `commit`, and a mutant that walks the pairs backwards hangs the spawn outright.
    const pcCfg = join(tmp, 'server-config-commit-deadline.json');
    writeFileSync(pcCfg, JSON.stringify({ apiKey: null }));
    const pcSeed = join(tmp, 'commit-deadline-seed');
    mkdirSync(pcSeed, { recursive: true });
    writeFileSync(join(pcSeed, 'rule.md'), '---\ndescription: commit deadline rule\n---\n\nBody\n');
    assert.equal(git(['init', '-q', '-b', 'main', pcSeed]).status, 0);
    assert.equal(git(['-C', pcSeed, 'add', '-A']).status, 0);
    mkdirSync(join(pcSeed, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(pcSeed, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nsleep 2\nexit 0\n');
    chmodSync(join(pcSeed, '.git', 'hooks', 'pre-commit'), 0o755);
    const pcSrv = spawnServer(['--port', '0', '--config', pcCfg, '--db', join(tmp, 'state-commit-deadline.db')], {
      ...testServerEnv,
      ALATE_TEST_GIT_LOCAL_TIMEOUT_MS: '300',
    });
    try {
      const { apiKey: pcKey, base: pcBase } = await awaitStartup(pcSrv);
      const pcAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${pcKey}` };
      let r = await fetch(new URL(`${pcBase}/api/import`), { method: 'POST', headers: pcAuth, body: JSON.stringify({ source: pcSeed }) });
      assert.equal(r.status, 200, JSON.stringify(await r.json()));
      r = await fetch(new URL('/api/file', pcBase), { method: 'PUT', headers: pcAuth, body: JSON.stringify({ path: 'added.md', base: null, content: '---\ndescription: commit deadline added\n---\n\nBody\n', message: 'test: commit deadline' }) });
      const pcText = await r.text();
      assert.equal(r.status, 400, `the commit dies at the 300 ms override: ${r.status} ${pcText.slice(0, 300)}`);
      assert.match(pcText, /git commit failed/, 'the refusal names the commit');
    } finally { await stopServer(pcSrv); }
  }

  {
    // A push in the operator's own work tree takes the local deadline (ALAT-363): the
    // 2 s pre-push hook dies at the 300 ms override, so the edit fails with git's own
    // refusal and SIGTERM leaves no lock behind. A mutant that keeps the path-source
    // push on the network cap (the old contract) lets the hook finish and the push
    // succeed. A mutant that misclassifies the subcommand (the scan's start index, its
    // -c comparison or the exhausted-scan return) moves the deadline class the same
    // way, because the editor git calls here lead with the -c safe.directory and
    // identity pairs that the scan must skip.
    const ppCfg = join(tmp, 'server-config-push-deadline.json');
    writeFileSync(ppCfg, JSON.stringify({ apiKey: null }));
    const ppSeed = join(tmp, 'push-deadline-seed');
    mkdirSync(ppSeed, { recursive: true });
    writeFileSync(join(ppSeed, 'rule.md'), '---\ndescription: push deadline rule\n---\n\nBody\n');
    assert.equal(git(['init', '-q', '-b', 'main', ppSeed]).status, 0);
    assert.equal(git(['-C', ppSeed, '-c', 'user.name=t', '-c', 'user.email=t', 'add', '-A']).status, 0);
    assert.equal(git(['-C', ppSeed, '-c', 'user.name=t', '-c', 'user.email=t', 'commit', '-qm', 'seed']).status, 0);
    const ppBare = join(tmp, 'push-deadline.git');
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', ppBare]).status, 0);
    git(['-C', ppSeed, 'remote', 'add', 'origin', ppBare]);
    assert.equal(git(['-C', ppSeed, 'push', '-q', '-u', 'origin', 'main']).status, 0);
    const ppHookStarted = join(tmp, 'push-deadline-hook-started');
    mkdirSync(join(ppSeed, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(ppSeed, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch '${ppHookStarted}'\nsleep 2\nexit 0\n`);
    chmodSync(join(ppSeed, '.git', 'hooks', 'pre-push'), 0o755);
    const ppSrv = spawnServer(['--port', '0', '--data', realpathSync(ppSeed), '--config', ppCfg, '--db', join(tmp, 'state-push-deadline.db')], {
      ...testServerEnv,
      ALATE_TEST_GIT_LOCAL_TIMEOUT_MS: '300',
    });
    try {
      const { apiKey: ppKey, base: ppBase } = await awaitStartup(ppSrv);
      const ppAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${ppKey}` };
      let r = await fetch(new URL('/api/file', ppBase), { method: 'PUT', headers: ppAuth, body: JSON.stringify({ path: 'added.md', base: null, content: '---\ndescription: push deadline added\n---\n\nEdited body\n', message: 'test: push deadline class' }) });
      const ppBody = await r.json();
      assert.equal(r.status, 502, `the push dies at the local deadline: ${r.status} ${JSON.stringify(ppBody)}`);
      assert.match(String(ppBody.error ?? ''), /^git push failed/, 'the refusal names the push');
      assert.equal(existsSync(ppHookStarted), true, 'the pre-push hook started before the deadline');
      assert.equal(existsSync(join(ppSeed, '.git', 'index.lock')), false, 'the SIGTERM deadline left no .git/index.lock');
      assert.equal(existsSync(join(ppSeed, '.git', 'refs', 'remotes', 'origin', 'main.lock')), false, 'the SIGTERM deadline left no remote-tracking ref lock');
      assert.equal(git(['-C', ppSeed, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim(), 'test: push deadline class', 'the commit stayed local');
      assert.notEqual(git(['--git-dir', ppBare, 'show', 'main:added.md'], { encoding: 'utf8' }).status, 0, 'the killed push never reached the bare remote');
      // The work tree stays usable: the SIGTERM cleanup let a later push through (the
      // test-side git calls run with no override, so the 2 s hook finishes here).
      writeFileSync(join(ppSeed, 'after.md'), 'after the deadline\n');
      assert.equal(git(['-C', ppSeed, 'add', '-A']).status, 0);
      assert.equal(git(['-C', ppSeed, '-c', 'user.name=t', '-c', 'user.email=t', 'commit', '-qm', 'after the deadline']).status, 0);
      assert.equal(git(['-C', ppSeed, 'push', '-q']).status, 0, 'a later push succeeds after the deadline kill');
    } finally { await stopServer(ppSrv); }
  }

  {
    // ALAT-313: a provision that completes with one rejected skill (install-user.mjs exits 1,
    // fatal false) marks its commit provisioned, so /health pending turns false and the
    // board stops re-provisioning the same commit back to back; a new import sets it true
    // again. An import requested during a provision waits for it and runs before the next
    // provision, so that provision copies the new commit, not the old one.
    const rjCfg = join(tmp, 'server-config-reject-pending.json');
    writeFileSync(rjCfg, JSON.stringify({ apiKey: null }));
    const rjHome = join(tmp, 'reject-pending-home');
    mkdirSync(rjHome, { recursive: true });
    const rjWork = join(tmp, 'reject-pending-seed');
    const rjGh = join(tmp, 'reject-pending-gh');
    const rjBare = join(rjGh, 'demo5', 'data');
    const shorts = join(rjWork, 'user', 'omp', 'agent', 'skills', 'shorts');
    mkdirSync(shorts, { recursive: true });
    mkdirSync(join(rjWork, 'user', 'omp', 'agent', 'rules'), { recursive: true });
    writeFileSync(join(rjWork, 'user', 'omp', 'agent', 'rules', 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
    writeFileSync(join(rjWork, 'upstreams.json'), JSON.stringify({ own: ['user/omp/agent/skills/shorts'] }));
    // The hidden character makes the install-user.mjs content gate reject this one skill.
    writeFileSync(join(shorts, 'SKILL.md'), '---\nname: shorts\ndescription: shorts skill\n---\nx\u200b\n');
    assert.equal(git(['init', '-q', '-b', 'main', rjWork]).status, 0);
    git(['-C', rjWork, 'config', 'user.name', 't']);
    git(['-C', rjWork, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', rjWork, 'add', '-A']).status, 0);
    assert.equal(git(['-C', rjWork, 'commit', '-qm', 'seed']).status, 0);
    mkdirSync(join(rjGh, 'demo5'), { recursive: true });
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', rjBare]).status, 0);
    assert.equal(git(['-C', rjWork, 'push', '-q', rjBare, 'main']).status, 0);
    const pushNext = msg => {
      assert.equal(git(['-C', rjWork, 'commit', '-q', '--allow-empty', '-m', msg]).status, 0);
      assert.equal(git(['-C', rjWork, 'push', '-q', rjBare, 'main']).status, 0);
      return git(['-C', rjBare, 'rev-parse', 'main'], { encoding: 'utf8' }).stdout.trim();
    };
    const rjGate = join(tmp, 'reject-pending-provision-gate');
    const rjSrv = spawnServer(['--port', '0', '--config', rjCfg, '--db', join(tmp, 'state-reject-pending.db')], {
      ...testServerEnv,
      HOME: rjHome,
      USERPROFILE: rjHome,
      ALATE_TEST_GH_BASE: pathToFileURL(rjGh).href,
      ALATE_TEST_PROVISION_GATE: rjGate,
    });
    try {
      const { apiKey: rjKey, base: rjBase } = await awaitStartup(rjSrv);
      const rjAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${rjKey}` };
      const rjPost = (path, body) => fetch(new URL(path, rjBase), { method: 'POST', headers: rjAuth, body: JSON.stringify(body) });
      const rjGet = async path => (await fetch(new URL(path, rjBase), { headers: rjAuth })).json();
      const importRepo = () => rjPost('/api/import',
        { source: 'https://github.com/demo5/data', kind: 'repo' });
      let r = await importRepo();
      assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
      const shaA = (await rjGet('/api/state')).source.importedSha;
      assert.match(shaA, /^[0-9a-f]{40}$/);
      assert.equal((await rjGet('/health')).pending, true, 'the fresh import is pending');

      r = await rjPost('/provision', {});
      assert.equal(r.status, 200);
      const prov = await r.json();
      assert.equal(prov.ok, false, 'the rejected skill keeps the provision result failed');
      assert.equal(prov.results.find(x => x.script === 'install-user.mjs')?.code, 1, `install-user.mjs exits 1 for the rejected skill: ${JSON.stringify(prov.results.map(x => ({ script: x.script, code: x.code, output: x.output.slice(-400) })))}`);
      assert.equal(prov.results.length, 3, 'the per-item rejection does not stop the pipeline');
      let state = await rjGet('/api/state');
      assert.equal(state.provision.ok, false, 'the stored provision state keeps the failure visible');
      assert.equal(state.provision.sha, shaA);
      assert.equal(state.provision.items.find(i => i.item === 'user/omp/agent/skills/shorts')?.status, 'rejected');
      assert.equal((await rjGet('/health')).pending, false, 'a completed provision with one rejected skill leaves nothing pending for its commit');

      const shaB = pushNext('B');
      r = await importRepo();
      assert.equal(r.status, 200);
      assert.equal((await rjGet('/api/state')).source.importedSha, shaB);
      assert.equal((await rjGet('/health')).pending, true, 'a new import is pending again');

      // An import requested while a provision runs waits, then runs before the next provision.
      writeFileSync(rjGate, '');
      let provP;
      let impP;
      let impSettled = false;
      try {
        provP = rjPost('/provision', {});
        await waitFor(async () => (await rjGet('/health')).running === true, 10_000);
        const shaC = pushNext('C');
        impP = importRepo().then(res => { impSettled = true; return res; });
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(impSettled, false, 'the import waits for the running provision');
        rmSync(rjGate, { force: true });
        r = await provP;
        assert.equal(r.status, 200);
        assert.equal((await r.json()).results.length, 3);
        // A provision requested while the queued import still holds the source refuses:
        // the op settles first, and the provision that follows copies the imported
        // commit C, never the old commit B again.
        const prov2P = rjPost('/provision', {});
        r = await impP;
        assert.equal(r.status, 200, 'the queued import succeeds after the provision');
        assert.equal((await r.json()).state.source.importedSha, shaC);
        const prov2Text = await (await prov2P).text();
        assert.equal(JSON.parse(prov2Text).error, 'import or file write in progress', `the provision refuses while the queued import holds the source: ${prov2Text}`);
        r = await rjPost('/provision', {});
        assert.equal(r.status, 200);
        assert.equal((await r.json()).results.length, 3);
        state = await rjGet('/api/state');
        assert.equal(state.provision.sha, shaC, 'the provision after the queued import copies the new commit');
        assert.equal((await rjGet('/health')).pending, false, 'the new commit is provisioned');
      } finally {
        rmSync(rjGate, { force: true });
        await Promise.allSettled([provP, impP].filter(Boolean));
      }
    } finally { await stopServer(rjSrv); }
  }

  {
    // Route contract across the worker hop: a path-source edit whose push fails answers
    // 502 with the client-safe text while the snapshot was still re-imported and the check
    // re-ran, and a vanished source dir answers 400, as the in-loop editor always did.
    const failCfg = join(tmp, 'server-config-edit-fail.json');
    writeFileSync(failCfg, JSON.stringify({ apiKey: null }));
    const failSeed = join(tmp, 'fail-edit-seed');
    const failBare = join(tmp, 'fail-edit-bare.git');
    const failSource = join(tmp, 'fail-edit-source');
    mkdirSync(failSeed, { recursive: true });
    writeFileSync(join(failSeed, 'notes.md'), 'seed notes\n');
    assert.equal(git(['init', '-q', '-b', 'main', failSeed]).status, 0);
    git(['-C', failSeed, 'config', 'user.name', 't']);
    git(['-C', failSeed, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', failSeed, 'add', '-A']).status, 0);
    assert.equal(git(['-C', failSeed, 'commit', '-qm', 'seed']).status, 0);
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', failBare]).status, 0);
    assert.equal(git(['-C', failSeed, 'push', '-q', failBare, 'main']).status, 0);
    assert.equal(git(['clone', '-q', failBare, failSource]).status, 0);
    git(['-C', failSource, 'config', 'user.name', 't']);
    git(['-C', failSource, 'config', 'user.email', 't@t']);
    const failSrv = spawnServer(['--port', '0', '--config', failCfg, '--db', join(tmp, 'state-edit-fail.db')], testServerEnv);
    try {
      const { apiKey: failKey, base: failBase } = await awaitStartup(failSrv);
      const failAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${failKey}` };
      const failPut = async b => fetch(new URL('/api/file', failBase), { method: 'PUT', headers: failAuth, body: JSON.stringify(b) });
      const failGet = async route => fetch(new URL(route, failBase), { headers: { Authorization: `Bearer ${failKey}` } });
      const failCheck = () => fetch(new URL('/api/updates/check', failBase), { method: 'POST', headers: { Authorization: `Bearer ${failKey}` } });
      let fr = await fetch(new URL(`${failBase}/api/import`), { method: 'POST', headers: failAuth, body: JSON.stringify({ source: failSource }) });
      assert.equal(fr.status, 200, JSON.stringify(await fr.json()));
      // Case A: the upstream is unreachable, so the push fails after the commit -> 502,
      // but the snapshot was still re-imported and the check re-ran (snapshotChanged).
      const baselineCheck = await (await failCheck()).json();
      assert.ok(baselineCheck.checkedAt, 'the baseline check reports a checkedAt');
      const updatesBefore = await (await failGet('/api/updates')).json();
      assert.equal(updatesBefore.checkedAt, baselineCheck.checkedAt, 'the served board shows the settled check');
      // The clone tracks the bare remote; repoint origin where no repository can live.
      assert.equal(git(['-C', failSource, 'remote', 'set-url', 'origin', join(tmp, 'no-such-alate-remote')]).status, 0);
      const notes = await (await failGet('/api/file?path=notes.md')).json();
      fr = await failPut({ path: 'notes.md', content: `${notes.content}edited line\n`, base: notes.hash, message: 'test: push fails through the worker' });
      assert.equal(fr.status, 502);
      const pushErr = (await fr.json()).error;
      assert.ok(pushErr.includes('git push failed'), pushErr);
      const stored = await (await failGet('/api/file?path=notes.md')).json();
      assert.equal(stored.content, `${notes.content}edited line\n`, 'snapshot re-imported even though the push failed (the committed edit stays in the tree)');
      await waitFor(async () => String((await (await failGet('/api/updates')).json()).checkedAt) > String(updatesBefore.checkedAt ?? ''), 20_000);
      assert.ok(String((await (await failGet('/api/updates')).json()).checkedAt) > String(updatesBefore.checkedAt ?? ''), 'the failed push still re-ran the check');
      // Case B: a source dir that vanished after the import refuses with the same 400.
      const goneDir = join(tmp, 'fail-edit-source-gone');
      renameSync(failSource, goneDir);
      try {
        const ghost = await (await failGet('/api/file?path=notes.md')).json();
        fr = await failPut({ path: 'notes.md', content: 'late\n', base: ghost.hash, message: 'test: source dir gone' });
        assert.equal(fr.status, 400);
        assert.ok((await fr.json()).error.includes('no local data repo at'));
      } finally { renameSync(goneDir, failSource); }
    } finally { await stopServer(failSrv); }

    // Lock-retry bound: a check whose row writes collide with a held write lock retries
    // a bounded number of times, logs the failure, and ends the run, so a later check is
    // a fresh run. The test holds the writer lock itself, so the collision is exact and
    // an unbounded retry would never reach the logged exhaustion this asserts.
    const lockCfg = join(tmp, 'server-config-lock.json');
    writeFileSync(lockCfg, JSON.stringify({ apiKey: null }));
    const lockDb = join(tmp, 'state-lock.db');
    const lockSrv = spawnServer(['--port', '0', '--config', lockCfg, '--db', lockDb], testServerEnv);
    try {
      const { apiKey: lockKey, base: lockBase } = await awaitStartup(lockSrv);
      const errChunks = [];
      lockSrv.stderr.on('data', chunk => errChunks.push(chunk));
      // Let the boot-time check finish its own writes before the lock episode.
      await new Promise(resolve => setTimeout(resolve, 400));
      const holder = new DatabaseSync(lockDb);
      try {
        holder.exec('PRAGMA busy_timeout = 2000');
        holder.exec('BEGIN IMMEDIATE');
        const checkP = fetch(new URL('/api/updates/check', lockBase), { method: 'POST', headers: { Authorization: `Bearer ${lockKey}` } });
        // Hold the writer lock far past the bounded retry's total budget, then release.
        await new Promise(resolve => setTimeout(resolve, 1200).unref());
        holder.exec('ROLLBACK');
        const checkRes = await checkP;
        assert.equal(checkRes.status, 200);
      } finally { holder.close(); }
      await new Promise(resolve => setTimeout(resolve, 250));
      const stderr = Buffer.concat(errChunks).toString('utf8');
      assert.match(stderr, /update check failed: .*(locked|busy)/i, 'the bounded retry logs its exhaustion instead of looping while the lock is held');
      // The ended loop leaves updateRunning false: a later check is a fresh run.
      const fresh = await fetch(new URL('/api/updates/check', lockBase), { method: 'POST', headers: { Authorization: `Bearer ${lockKey}` } });
      assert.equal(fresh.status, 200);
      assert.ok((await fresh.json()).checkedAt, 'a check after the lock episode runs fresh');
    } finally { await stopServer(lockSrv); }
  }

  {
    // Worker-thread bound: the client keeps ONE worker for every operation. A worker
    // created per operation would add a thread and an isolate to the server on every
    // import, without a limit, for as long as the server runs.
    const threadCfg = join(tmp, 'server-config-thread.json');
    writeFileSync(threadCfg, JSON.stringify({ apiKey: null }));
    const threadSrv = spawnServer(['--port', '0', '--config', threadCfg, '--db', join(tmp, 'state-thread.db')], testServerEnv);
    try {
      const { apiKey: threadKey, base: threadBase } = await awaitStartup(threadSrv);
      if (process.platform === 'linux') {
        const threadsOf = pid => {
          const m = /Threads:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
          return m ? +m[1] : -1;
        };
        const threadSource = join(tmp, 'thread-source');
        mkdirSync(threadSource, { recursive: true });
        writeFileSync(join(threadSource, 'rule.md'), '---\ndescription: thread rule\n---\n\nBody\n');
        // One settling probe before the baseline: the first import also pays for the
        // single persistent worker's own threads.
        await (await fetch(new URL(`${threadBase}/api/import`), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${threadKey}` }, body: JSON.stringify({ source: threadSource }) })).text();
        const before = threadsOf(threadSrv.pid);
        for (let i = 0; i < 5; i++) {
          const r = await fetch(new URL(`${threadBase}/api/import`), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${threadKey}` }, body: JSON.stringify({ source: threadSource }) });
          assert.equal(r.status, 200);
          await r.text();
        }
        const after = threadsOf(threadSrv.pid);
        assert.ok(before > 0 && after > 0, `thread counts were read (${before} -> ${after})`);
        assert.ok(after - before <= 3, `the client keeps one worker: 5 imports added ${after - before} threads`);
      }
    } finally { await stopServer(threadSrv); }
  }

  {
    // A path source that the operator configures as the boot source stays a git repo for
    // the server (fix list 2026-11-16 #63): a compose /data bind mount owned by uid 1000
    // runs a root server, and git refuses every child in that folder with "dubious
    // ownership" until runGit passes safe.directory for it. The trust is scoped to that
    // boot source: the same foreign-owned folder imported at runtime by a dashboard
    // request must stay refused, so its hooks can never run. Root runs the real refusal
    // (chown to 65534); a non-root runner (CI) cannot chown, so a git shim on the
    // server's PATH refuses the same way unless the argv carries safe.directory for the
    // guarded folder. Windows has neither chown nor sh and runs the plain folder.
    const ownSeed = join(tmp, 'own-edit-seed');
    const ownBare = join(tmp, 'own-edit-bare.git');
    const ownSource = join(tmp, 'own-edit-source');
    mkdirSync(ownSeed, { recursive: true });
    writeFileSync(join(ownSeed, 'notes.md'), 'seed notes\n');
    assert.equal(git(['init', '-q', '-b', 'main', ownSeed]).status, 0);
    git(['-C', ownSeed, 'config', 'user.name', 't']);
    git(['-C', ownSeed, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', ownSeed, 'add', '-A']).status, 0);
    assert.equal(git(['-C', ownSeed, 'commit', '-qm', 'seed']).status, 0);
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', ownBare]).status, 0);
    assert.equal(git(['-C', ownSeed, 'push', '-q', ownBare, 'main']).status, 0);
    assert.equal(git(['clone', '-q', ownBare, ownSource]).status, 0);
    git(['-C', ownSource, 'config', 'user.name', 't']);
    git(['-C', ownSource, 'config', 'user.email', 't@t']);
    let ownEnv = testServerEnv;
    // The shim logs every argv, so the restart case below can show that no git child
    // carried safe.directory (root runs the real refusal and writes no log).
    const ownShimLog = join(tmp, 'git-own-shim.log');
    const ownLink = join(tmp, 'own-edit-link-parent', 'source');
    if (process.platform !== 'win32') {
      if (process.getuid?.() === 0) {
        assert.equal(spawnSync('chown', ['-R', '65534', ownSource]).status, 0);
      } else {
        const shimDir = join(tmp, 'git-own-shim');
        mkdirSync(shimDir);
        const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
        assert.ok(realGit, 'the real git binary was found for the ownership shim');
        const shim = [
          '#!/bin/sh',
          "# Test shim: simulates git's dubious-ownership refusal for one guarded source",
          '# folder. A child that targets the guarded folder through -C fails with git\'s own',
          '# message unless the argv carries safe.directory for it; everything else passes',
          '# through to the real git.',
          `guarded='${ownSource}'`,
          `guarded2='${realpathSync(ownSource)}'`,
          `real='${realGit}'`,
          // A symlink to the folder is the same repo for real git (it resolves the owner).
          `guarded3='${ownLink}'`,
          `printf '%s\\n' "$*" >> '${ownShimLog}'`,
          "target=''",
          "prev=''",
          'for arg in "$@"; do',
          '  if [ "$prev" = "-C" ]; then target="$arg"; fi',
          '  prev="$arg"',
          'done',
          'if [ "$target" = "$guarded" ] || [ "$target" = "$guarded2" ] || [ "$target" = "$guarded3" ]; then',
          '  target=refuse',
          '  for arg in "$@"; do',
          '    if [ "$arg" = "safe.directory=$guarded" ] || [ "$arg" = "safe.directory=$guarded2" ]; then target=pass; fi',
          '  done',
          'fi',
          'if [ "$target" = refuse ]; then',
          '  printf "fatal: detected dubious ownership in repository at \'%s\'\\n" "$guarded" >&2',
          '  exit 128',
          'fi',
          'exec "$real" "$@"',
        ].join('\n');
        writeFileSync(join(shimDir, 'git'), shim, { mode: 0o755 });
        ownEnv = { ...testServerEnv, PATH: `${shimDir}${delimiter}${testServerEnv.PATH}` };
      }
    }
    // Case A: the operator-configured boot source. The config names the foreign-owned
    // folder, so the server marks it as the trusted path source at startup.
    const ownCfg = join(tmp, 'server-config-own-edit.json');
    writeFileSync(ownCfg, JSON.stringify({ apiKey: null, path: ownSource }));
    const ownSrv = spawnServer(['--port', '0', '--config', ownCfg, '--db', join(tmp, 'state-own-edit.db')], ownEnv);
    try {
      const { apiKey: ownKey, base: ownBase } = await awaitStartup(ownSrv);
      const ownAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${ownKey}` };
      const ownGet = async route => fetch(new URL(route, ownBase), { headers: { Authorization: `Bearer ${ownKey}` } });
      const ownPut = async b => fetch(new URL('/api/file', ownBase), { method: 'PUT', headers: ownAuth, body: JSON.stringify(b) });
      // The boot import selects the configured source; /health carries the write flags only
      // once that source is set, so wait for the flag itself.
      await waitFor(async () => (await (await ownGet('/health')).json()).git !== null, 20_000);
      const health = await (await ownGet('/health')).json();
      assert.equal(health.git, true, 'the boot-configured foreign-owned source reports git true');
      assert.equal(health.writable, true, 'the boot-configured foreign-owned source reports writable');
      // The boot import counts through the trusted dir: runGit passes safe.directory for
      // it, so the label lands here too, not only for the /health probe (ALAT-212).
      const ownState = await (await ownGet('/api/state')).json();
      const ownShort = git(['-C', ownSource, '-c', `safe.directory=${realpathSync(ownSource)}`, 'rev-parse', '--short', 'HEAD']).stdout.toString().trim();
      assert.equal(ownState.source.commitLabel, `1-${ownShort}`, 'the foreign-owned boot source stores its commit count label');
      const notes = await (await ownGet('/api/file?path=notes.md')).json();
      const er = await ownPut({ path: 'notes.md', content: `${notes.content}edited by the server\n`, base: notes.hash, message: 'test: edit in a foreign-owned source' });
      const edit = await er.json();
      assert.equal(er.status, 200, JSON.stringify(edit));
      assert.ok(edit.commit, 'the edit committed in the foreign-owned work tree');
      assert.equal(edit.pushed, true, 'the commit pushed to the bare remote');
      // The test process reads the commit with its own safe.directory (root gets the same refusal).
      const inspect = args => git(['-C', ownSource, '-c', `safe.directory=${realpathSync(ownSource)}`, ...args]);
      assert.equal(inspect(['rev-parse', 'HEAD']).stdout.toString().trim(), edit.commit, 'the commit landed in the work tree');
    } finally { await stopServer(ownSrv); }

    // The same folder imported at runtime stays inert: a dashboard request can name any
    // path, so the ownership check must stay on there, and no commit (and therefore no
    // hook) may run in a foreign-owned runtime source. POSIX-only: the fixture only
    // crosses a uid boundary where chown or the shim can simulate it.
    if (process.platform !== 'win32') {
      const runCfg = join(tmp, 'server-config-own-edit-runtime.json');
      writeFileSync(runCfg, JSON.stringify({ apiKey: null }));
      const runSrv = spawnServer(['--port', '0', '--config', runCfg, '--db', join(tmp, 'state-own-edit-runtime.db')], ownEnv);
      try {
        const { apiKey: runKey, base: runBase } = await awaitStartup(runSrv);
        const runAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${runKey}` };
        const runGet = async route => fetch(new URL(route, runBase), { headers: { Authorization: `Bearer ${runKey}` } });
        const runPut = async b => fetch(new URL('/api/file', runBase), { method: 'PUT', headers: runAuth, body: JSON.stringify(b) });
        const ir = await fetch(new URL(`${runBase}/api/import`), { method: 'POST', headers: runAuth, body: JSON.stringify({ source: ownSource }) });
        assert.equal(ir.status, 200, JSON.stringify(await ir.json()));
        const health = await (await runGet('/health')).json();
        assert.equal(health.git, false, 'a runtime-imported foreign-owned source stays refused');
        const notes = await (await runGet('/api/file?path=notes.md')).json();
        const er = await runPut({ path: 'notes.md', content: `${notes.content}edited\n`, base: notes.hash, message: 'test: runtime foreign source must stay inert' });
        const edit = await er.json();
        assert.equal(er.status, 200, JSON.stringify(edit));
        assert.equal(edit.commit, '', 'a runtime-imported foreign-owned source never commits');
      } finally { await stopServer(runSrv); }

      // A restart keeps that runtime choice inert (ALAT-305): the persisted database row and
      // the config path both name the folder now, yet neither is operator trust, so no git
      // child may carry safe.directory for it and the repo's own hook never runs. The fresh
      // database case covers the config fallback alone; the --data flag is the control
      // that the operator can still grant the trust at boot.
      const hookMarker = join(tmp, 'own-edit-hook-ran');
      writeFileSync(join(ownSource, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch '${hookMarker}'\n`, { mode: 0o755 });
      const restart = async (cfg, dbName, extra = []) => {
        const srv = spawnServer(['--port', '0', '--config', cfg, '--db', join(tmp, dbName), ...extra], ownEnv);
        const base = await new Promise((resolve, reject) => {
          let buf = '';
          srv.stdout.on('data', chunk => { buf += chunk; const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf); if (l) resolve(l[1]); });
          srv.once('exit', code => reject(new Error(`restarted server exited early (${code}): ${buf.slice(-300)}`)));
          setTimeout(() => reject(new Error(`restarted server did not start: ${buf.slice(-300)}`)), 30_000).unref();
        });
        const key = JSON.parse(readFileSync(cfg, 'utf8')).apiKey;
        const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
        const health = async () => (await fetch(new URL('/health', base), { headers: auth })).json();
        await waitFor(async () => (await health()).git !== null, 20_000);
        const notes = await (await fetch(new URL('/api/file?path=notes.md', base), { headers: auth })).json();
        const er = await fetch(new URL('/api/file', base), { method: 'PUT', headers: auth, body: JSON.stringify({ path: 'notes.md', content: `${notes.content}after restart\n`, base: notes.hash, message: 'test: restart edit' }) });
        const edit = await er.json();
        assert.equal(er.status, 200, JSON.stringify(edit));
        return { srv, health: await health(), edit };
      };
      // POST /config is the other route that stores a path source: its own config and
      // database, set just before the restart so the snapshot matches the work tree.
      const cfgRoute = join(tmp, 'server-config-own-edit-route.json');
      writeFileSync(cfgRoute, JSON.stringify({ apiKey: null }));
      for (const [cfg, dbName] of [[runCfg, 'state-own-edit-runtime.db'], [runCfg, 'state-own-edit-runtime-fresh.db'], [cfgRoute, 'state-own-edit-route.db']]) {
        if (cfg === cfgRoute) {
          const setSrv = spawnServer(['--port', '0', '--config', cfgRoute, '--db', join(tmp, dbName)], ownEnv);
          try {
            const { apiKey: setKey, base: setBase } = await awaitStartup(setSrv);
            const cr = await fetch(new URL('/config', setBase), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${setKey}` }, body: JSON.stringify({ path: ownSource }) });
            assert.equal(cr.status, 200, JSON.stringify(await cr.json()));
          } finally { await stopServer(setSrv); }
        }
        const logStart = existsSync(ownShimLog) ? readFileSync(ownShimLog, 'utf8').length : 0;
        const { srv, health, edit } = await restart(cfg, dbName);
        try {
          assert.equal(health.git, false, `${dbName}: a restart grants no trust to the runtime-imported source`);
          assert.equal(edit.commit, '', `${dbName}: a restart keeps the runtime-imported source from committing`);
          assert.equal(existsSync(hookMarker), false, `${dbName}: the foreign repo hook never ran after the restart`);
          if (existsSync(ownShimLog)) {
            const calls = readFileSync(ownShimLog, 'utf8').slice(logStart).split('\n').filter(Boolean);
            assert.ok(calls.some(c => c.includes(ownSource) || c.includes(realpathSync(ownSource))), `${dbName}: the restart ran git in the source`);
            assert.deepEqual(calls.filter(c => c.includes('safe.directory')), [], `${dbName}: no git child carried safe.directory`);
          }
        } finally { await stopServer(srv); }
      }
      // The route database holds the newest snapshot row (the older rows predate the
      // uncommitted edits), so this boot takes the database branch with the flag.
      const ctl = await restart(cfgRoute, 'state-own-edit-route.db', ['--data', ownSource]);
      try {
        assert.equal(ctl.health.git, true, 'the --data flag grants the trust at boot to the persisted source');
        assert.ok(ctl.edit.commit, 'the flag-trusted source commits');
        assert.equal(existsSync(hookMarker), true, 'the repo hook runs only once the operator granted the trust');
      } finally { await stopServer(ctl.srv); }

      // A request-stored symlink that resolves to the operator folder stays request-stored
      // (ALAT-305 review): the boot with --data compares the stored name, so the symlink
      // never turns into a hand-edited config path that a later boot without the flag
      // would trust at whatever target the link names then.
      mkdirSync(dirname(ownLink));
      const link = ownLink;
      symlinkSync(ownSource, link, 'dir');
      const cfgLink = join(tmp, 'server-config-own-edit-link.json');
      writeFileSync(cfgLink, JSON.stringify({ apiKey: null }));
      const linkSrv = spawnServer(['--port', '0', '--config', cfgLink, '--db', join(tmp, 'state-own-edit-link.db')], ownEnv);
      try {
        const { apiKey: linkKey, base: linkBase } = await awaitStartup(linkSrv);
        const lr = await fetch(new URL(`${linkBase}/api/import`), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${linkKey}` }, body: JSON.stringify({ source: link, kind: 'path' }) });
        assert.equal(lr.status, 200, JSON.stringify(await lr.json()));
      } finally { await stopServer(linkSrv); }
      for (const extra of [['--data', ownSource], []]) {
        const logStart = existsSync(ownShimLog) ? readFileSync(ownShimLog, 'utf8').length : 0;
        const { srv, health, edit } = await restart(cfgLink, 'state-own-edit-link.db', extra);
        try {
          assert.equal(health.git, false, `symlink boot ${extra.join(' ') || 'without flags'}: the request-stored symlink gains no trust`);
          assert.equal(edit.commit, '', `symlink boot ${extra.join(' ') || 'without flags'}: no commit`);
          assert.equal(JSON.parse(readFileSync(cfgLink, 'utf8')).requestPath, link, 'the symlink stays recorded as request-stored');
          if (existsSync(ownShimLog)) {
            const calls = readFileSync(ownShimLog, 'utf8').slice(logStart).split('\n').filter(Boolean);
            assert.deepEqual(calls.filter(c => c.includes('safe.directory')), [], 'no git child carried safe.directory for the symlink source');
          }
        } finally { await stopServer(srv); }
      }
    }
  }

  // Git routes hold the same foreign-host rule the REST routes hold. After an import
  // names another host (noteTokenHost records config.tokenHost even for a failed
  // import), no git child may carry the stored key's extraheader: the tick's
  // ls-remote, a re-import clone and an editor push included. A git shim first on
  // PATH logs each child's GIT_CONFIG_KEY_0 and subcommand behind a gate file, so the
  // assertion window holds only children that ran after the foreign host was
  // recorded. The insteadOf rewrite serves a local bare fixture for
  // https://github.com (no ALATE_TEST_GH_BASE here), so the URLs stay https and
  // gitAuthEnv attaches auth. POSIX-only: the shim is a sh script.
  if (process.platform !== 'win32') {
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    assert.ok(realGit, 'the real git binary was found for the extraheader shim');
    const keyShimDir = join(tmp, 'git-key-shim');
    const keyShimLog = join(tmp, 'git-key-shim.log');
    const keyShimGate = join(tmp, 'git-key-shim.gate');
    mkdirSync(keyShimDir, { recursive: true });
    const keyShim = [
      '#!/bin/sh',
      '# Test shim: log GIT_CONFIG_KEY_0 and the subcommand of every gated git child,',
      '# then pass through to the real git. runGit children start with -C <dir> (and',
      '# -c <k=v> ident pins), so the first argument is not always the subcommand.',
      `if [ -f '${keyShimGate}' ]; then`,
      "  sub=''",
      "  skip=''",
      "  for a in \"$@\"; do",
      '    if [ "$skip" ]; then skip=\'\'; continue; fi',
      '    case "$a" in',
      '      -C|-c) skip=1;;',
      '      -*) ;;',
      '      *) sub="$a"; break;;',
      '    esac',
      '  done',
      `  printf '%s %s\\n' "\${GIT_CONFIG_KEY_0-}" "\${sub:-?}" >> '${keyShimLog}'`,
      'fi',
      `exec '${realGit}' "$@"`,
    ].join('\n');
    writeFileSync(join(keyShimDir, 'git'), keyShim, { mode: 0o755 });
    const ghxBare = join(tmp, 'ghx', 'own', 'xdata');
    const ghxSeed = join(tmp, 'ghx-seed');
    mkdirSync(join(tmp, 'ghx', 'own'), { recursive: true });
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', ghxBare]).status, 0);
    assert.equal(git(['init', '-q', '-b', 'main', ghxSeed]).status, 0);
    writeFileSync(join(ghxSeed, 'notes.md'), 'seed notes\n');
    git(['-C', ghxSeed, 'config', 'user.name', 't']);
    git(['-C', ghxSeed, 'config', 'user.email', 't@t']);
    assert.equal(git(['-C', ghxSeed, 'add', '-A']).status, 0);
    assert.equal(git(['-C', ghxSeed, 'commit', '-qm', 'seed']).status, 0);
    assert.equal(git(['-C', ghxSeed, 'push', '-q', ghxBare, 'main']).status, 0);
    const ghxHead = git(['-C', ghxBare, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    // The rewrite serves the fixture for https://github.com and sends the foreign host
    // onto a path that never exists, so the failed acme.ghe.com import fails by
    // injection, not by real DNS or network delay.
    writeFileSync(join(tmp, 'ghx-gitconfig'), `[url "${pathToFileURL(join(tmp, 'ghx')).href}/"]\n\tinsteadOf = https://github.com/\n[url "${pathToFileURL(join(tmp, 'ghx-dead')).href}/"]\n\tinsteadOf = https://acme.ghe.com/\n`);
    const ghxEnv = { ...testServerEnv, ALATE_TEST_GIT_CONFIG_GLOBAL: join(tmp, 'ghx-gitconfig') };
    delete ghxEnv.ALATE_TEST_GH_BASE;
    const ghxCfg = join(tmp, 'server-config-ghx.json');
    const ghxSrv = spawnServer(['--port', '0', '--config', ghxCfg, '--db', join(tmp, 'state-ghx.db'), '--interval', '1', '--update-interval', '3600'],
      { ...ghxEnv, PATH: `${keyShimDir}${delimiter}${ghxEnv.PATH ?? ''}` });
    try {
      const { apiKey: ghxKey, base: ghxBase } = await awaitStartup(ghxSrv);
      const ghxAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${ghxKey}` };
      const ghxPost = async (route, body) => fetch(new URL(route, ghxBase), { method: 'POST', headers: ghxAuth, body: JSON.stringify(body) });
      const ghxGet = async route => fetch(new URL(route, ghxBase), { headers: { Authorization: `Bearer ${ghxKey}` } });
      const ghxPut = async b => fetch(new URL('/api/file', ghxBase), { method: 'PUT', headers: ghxAuth, body: JSON.stringify(b) });
      writeFileSync(keyShimGate, '');
      assert.equal((await ghxPost('/api/settings', { token: 'ghx-token-5e3' })).status, 200);
      // '/api/im' + 'port': the literal route string would read as a bare import to the
      // zero-deps gate. Positive control: with nothing recorded, the github.com clone
      // rides the key, and the shim really sees the env it must later withhold.
      const ghxImportRoute = '/api/im' + 'port';
      const imp = await ghxPost(ghxImportRoute, { source: 'own/xdata', kind: 'repo' });
      assert.equal(imp.status, 200, JSON.stringify(await imp.json()));
      const state1 = await (await ghxGet('/api/state')).json();
      assert.equal(state1.source.kind, 'repo');
      const ridden = readFileSync(keyShimLog, 'utf8').split('\n').filter(line => line.includes('extraheader'));
      assert.ok(ridden.length > 0, 'the unrecorded github.com clone rides the key (shim control)');
      // The failed foreign-host import persists tokenHost before its clone runs.
      rmSync(keyShimGate, { force: true });
      rmSync(keyShimLog, { force: true });
      const bad = await ghxPost(ghxImportRoute, { source: 'acme.ghe.com/own/missing', kind: 'repo' });
      assert.equal(bad.status, 400);
      assert.equal(JSON.parse(readFileSync(ghxCfg, 'utf8')).tokenHost, 'acme.ghe.com', 'the attempted foreign host is persisted');
      // From here every logged child ran with the foreign host recorded.
      writeFileSync(keyShimGate, '');
      await waitFor(async () => {
        const s = await (await ghxGet('/api/state')).json();
        return s.update.checkedAt !== state1.update.checkedAt && s.update.remoteSha === ghxHead;
      }, 15_000);
      const reimp = await ghxPost(ghxImportRoute, { source: 'own/xdata', kind: 'repo' });
      assert.equal(reimp.status, 200, JSON.stringify(await reimp.json()));
      const notes = await (await ghxGet('/api/file?path=notes.md')).json();
      const er = await ghxPut({ path: 'notes.md', content: `${notes.content}edited by the server\n`, base: notes.hash, message: 'test: push after a foreign-host import' });
      const edit = await er.json();
      assert.equal(er.status, 200, JSON.stringify(edit));
      assert.equal(edit.pushed, true, 'the editor push landed');
      const tail = readFileSync(keyShimLog, 'utf8').split('\n').filter(Boolean);
      assert.ok(tail.length >= 10, `the shim saw the git children after the failed import (${tail.length})`);
      assert.ok(tail.some(line => line.endsWith(' ls-remote')), 'the tick ls-remote ran in the window');
      assert.ok(tail.some(line => line.endsWith(' clone')), 'the re-import clone ran in the window');
      assert.ok(tail.some(line => line.endsWith(' push')), 'the editor push ran in the window');
      assert.deepEqual(tail.filter(line => line.includes('extraheader')), [],
        'after a failed foreign-host import no git child carries the stored key');
    } finally { await stopServer(ghxSrv); }
  }

  // Teardown escalation: a server that ignores SIGTERM (what a mutant can become) must still
  // die, and no process may be left behind. Windows cannot ignore SIGTERM, so the check is
  // POSIX-only.
  if (process.platform !== 'win32') {
    const cfgIg = join(tmp, 'server-config-sigterm.json');
    writeFileSync(cfgIg, JSON.stringify({ apiKey: null }));
    const IGN = spawnServer(['--port', '0', '--config', cfgIg, '--db', join(tmp, 'state-sigterm.db')], { ...serverEnv, ALATE_TEST_SIGTERM: 'ignore' });
    await new Promise((resolve, reject) => {
      let buf = '';
      IGN.stdout.on('data', chunk => {
        buf += chunk;
        if (/alate server on /.test(buf)) resolve();
      });
      IGN.once('exit', () => reject(new Error(`the SIGTERM-ignoring server exited early: ${buf.slice(-300)}`)));
      setTimeout(() => reject(new Error(`the SIGTERM-ignoring server did not start: ${buf.slice(-300)}`)), 30_000).unref();
    });
    // Bounded so a SIGTERM-only teardown fails this test instead of hanging forever.
    const outcome = await Promise.race([
      stopServer(IGN).then(left => ({ left })),
      new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 15_000).unref()),
    ]);
    assert.ok(!outcome.timeout, 'teardown returned; it must not hang on a SIGTERM-ignoring server');
    assert.deepEqual(outcome.left, [], 'the SIGTERM-ignoring server did not survive teardown');
    assert.throws(() => process.kill(IGN.pid, 0), err => err.code === 'ESRCH', 'no server process is left behind');
    assert.equal(IGN.signalCode, 'SIGKILL', 'SIGTERM was ignored; only the SIGKILL escalation stopped the server');
  }

  // Send-back 5, blocker 1: the runner stalls at the spawn boundary (the spawn call for a
  // flagless server has returned, the fixture has run no further statement), the server
  // starts meanwhile, and then the runner dies by SIGKILL. The server must still die:
  // external ownership must exist before server code can run.
  {
    const { signal, pids } = await runDyingProbe(['flagless'], { ALATE_TEST_PROBE_STALL_AT_SPAWN_MS: '4000' });
    try {
      assert.equal(signal, 'SIGKILL', 'the probe died at the spawn boundary');
      assert.ok(pids.length >= 1, 'the server reached its preload');
      assert.deepEqual(await survivorsAfter(pids, 5_500), [], 'a server outlived a runner that died at the spawn boundary');
    } finally { reapPids(pids); }
  }

  // The class test (ownership after execution): runners die at points across all of
  // server startup: stalled at the spawn boundary for 0, 300, 1500 and 4000 ms, and 0, 400
  // and 1500 ms after the spawn calls. Together they cover the preload, the owner start,
  // the server's own startup and the listen. Each runner starts a flagless server and a
  // flagless server under the forced env-proxy fallback. No server process of any startup
  // point or depth may survive its runner.
  {
    const points = [
      ...['0', '300', '1500', '4000'].map(ms => ({ ALATE_TEST_PROBE_STALL_AT_SPAWN_MS: ms })),
      ...['0', '400', '1500'].map(ms => ({ ALATE_TEST_PROBE_DIE_AFTER_MS: ms })),
    ];
    const runs = await Promise.all(points.map(point => runDyingProbe(['flagless', 'flagless+proxy'], point)));
    const pids = runs.flatMap(run => run.pids);
    try {
      assert.deepEqual(runs.map(run => run.signal), points.map(() => 'SIGKILL'), 'every probe died by SIGKILL');
      assert.ok(runs.every(run => run.pids.length >= 1), 'every startup point started a server');
      assert.deepEqual(await survivorsAfter(pids, 5_500), [], 'a server outlived a runner that died during startup');
    } finally { reapPids(pids); }
  }

  // Acceptance (ALAT-219): a runner that dies without cleanup must leave no server. The
  // probe child starts a server through the fixture; this test SIGKILLs the probe the way
  // a Stryker hang timeout kills the runner, so no cleanup hook runs there, and every
  // server process must still be gone within a few seconds. Each finally below only reaps
  // the leftovers of a red run, so the suite leaves nothing behind.
  {
    const { probe, dir } = await startProbe(['guarded']);
    const pids = markers(dir, 'server-');
    try {
      probe.kill('SIGKILL');
      assert.deepEqual(await survivorsAfter(pids, 5_000), [], 'a server outlived its SIGKILLed test runner');
    } finally { probe.kill('SIGKILL'); reapPids(pids); }
  }

  // Send-back 1, blocker 1: the probe itself dies with its parent. Closing its stdin the
  // way a dead runner's pipes close must end the probe and every server it started.
  {
    const { probe, dir } = await startProbe(['guarded']);
    const pids = markers(dir, 'server-');
    try {
      probe.stdin.end();
      assert.ok(await goneWithin(probe.pid, 5_000), `the probe (${probe.pid}) outlived its parent`);
      assert.deepEqual(await survivorsAfter(pids, 5_000), [], 'a server outlived its probe');
    } finally { probe.kill('SIGKILL'); reapPids(pids); }
  }

  // The in-server stdin guard (a secondary layer): a guarded server exits on its own when
  // its stdin closes, without any signal. It runs owned, like every suite server.
  {
    const eof = spawnServer(['--port', '0', '--config', join(tmp, 'server-config-eof.json'), '--db', join(tmp, 'state-eof.db')]);
    try {
      await awaitStartup(eof);
      eof.stdin.end();
      assert.ok(await goneWithin(eof.pid, 5_000), `the guarded server (${eof.pid}) stayed up after its stdin closed`);
    } finally { await stopServer(eof); }
  }

  // Send-back 2, blocker 1, and the opt-in edge: a server started without the flag (the
  // production command line) keeps running when its stdin closes. It runs owned like
  // every suite server, so it needs no supervisor of its own, and teardown takes it down.
  {
    const bare = spawnServer(['--port', '0', '--config', join(tmp, 'server-config-bare.json'), '--db', join(tmp, 'state-bare.db')], serverEnv, { guard: false });
    try {
      await awaitStartup(bare);
      bare.stdin.end();
      await new Promise(r => setTimeout(r, 2_000));
      assert.ok(alive(bare), `a flagless server (${bare.pid}) must not exit when its stdin closes`);
    } finally { await stopServer(bare); }
    assert.ok(await goneWithin(bare.pid, 5_000), `the flagless server (${bare.pid}) survived teardown`);
  }

  // Send-back 4, blocker 1: a server.ts started outside the fixture refuses to run, so no
  // test can start a server that has no external owner. The bare probe tries a raw spawn
  // with the suite env and reports the server's fate.
  {
    const unowned = spawn(process.execPath, [join(repoRoot, 'lib', 'server-bare-probe.mjs'), join(tmp, 'server-config-unowned.json'), join(tmp, 'state-unowned.db')], { stdio: ['pipe', 'pipe', 'pipe'], env: serverEnv });
    let verdict = '';
    unowned.stdout.on('data', chunk => { verdict += chunk; });
    try {
      await waitFor(() => /^(refused \S+|listening)$/m.test(verdict), 30_000);
      assert.match(verdict, /^refused 70$/m, `an unowned server.ts must refuse to run: ${verdict.trim()}`);
    } finally { unowned.stdin.end(); }
  }

  // Send-back 4, blocker 2: a handle's kill() is the total teardown. The server ignores
  // SIGTERM, its event loop is blocked, and the forced env-proxy fallback gives it a second
  // life below the handle; kill(), the call shape of the suite's existing callers, must
  // still end every server process. On Windows, kill() must be the handler-free taskkill
  // tree kill (injected platform branch on a stand-in object, so no real process runs).
  {
    const dir = mkdtempSync(join(tmp, 'kill-'));
    const killEnv = { ...serverEnv, ALATE_TEST_SIGTERM: 'ignore', ALATE_TEST_PID_DIR: dir, ALATE_TEST_BLOCK_LOOP_FILE: join(dir, 'block'), HTTPS_PROXY: 'http://127.0.0.1:9', ALATE_TEST_NO_BUILTIN_PROXY: '1' };
    delete killEnv.NODE_USE_ENV_PROXY;
    const k = spawnServer(['--port', '0', '--config', join(dir, 'config.json'), '--db', join(dir, 'state.db')], killEnv);
    let pids = [];
    try {
      await awaitStartup(k);
      await blockLoops(dir, 2);
      pids = markers(dir, 'server-');
      assert.equal(pids.length, 2, 'the forced fallback runs two server lives');
      k.kill();
      assert.deepEqual(await survivorsAfter(pids, 5_000), [], 'kill() left a server process alive');
    } finally { await stopServer(k); reapPids(pids); }
    const taskkills = [];
    const injected = makeServerFixture({ serverPath: join(repoRoot, 'server.ts'), env: serverEnv, platform: 'win32', spawnSyncImpl: (file, args) => { taskkills.push([file, args]); return { status: 0 }; } });
    injected.harden({ pid: 424242, exitCode: null, signalCode: null }).kill();
    assert.deepEqual(taskkills, [['taskkill', ['/pid', '424242', '/T', '/F']]], 'on Windows kill() must be the taskkill tree kill');
  }

  // Send-back 4, blocker 3: an output failure must not detach a server from its owner. The
  // probe destroys its read ends of the server's outputs, the blocked server then writes to
  // them, and the probe dies by SIGKILL: the owner, which has no output, must still end it.
  {
    const { probe, dir } = await startProbe(['guarded+close']);
    let pids = [];
    try {
      await blockLoops(dir, 1);
      pids = markers(dir, 'server-');
      await new Promise(r => setTimeout(r, 1_000)); // let any output failure play out first
      probe.kill('SIGKILL');
      assert.deepEqual(await survivorsAfter(pids, 5_500), [], 'a server outlived its runner after an output failure');
    } finally { probe.kill('SIGKILL'); reapPids(pids); }
  }

  // Send-back 4, blocker 4: the handle names the server.ts process itself, so a test that
  // measures the process (the worker-thread bound above reads /proc/<pid>/status) measures
  // the server.
  {
    const dir = mkdtempSync(join(tmp, 'pid-'));
    const s = spawnServer(['--port', '0', '--config', join(dir, 'config.json'), '--db', join(dir, 'state.db')], { ...serverEnv, ALATE_TEST_PID_DIR: dir });
    try {
      await awaitStartup(s);
      assert.deepEqual(markers(dir, 'server-'), [s.pid], 'the handle must name the server.ts process');
    } finally { await stopServer(s); }
  }

  // Send-back 4, blocker 5 (the regression for send-back 3, blocker 3): with the env-proxy
  // fallback forced, the real server is a second life below the process the fixture
  // spawned. A flagless server with a blocked loop and a SIGKILLed runner must lose both
  // lives; a teardown that reaches only the direct child leaves the second one alive.
  {
    const { probe, dir } = await startProbe(['flagless+proxy']);
    let pids = [];
    try {
      await blockLoops(dir, 2);
      pids = markers(dir, 'server-');
      assert.equal(pids.length, 2, 'the forced fallback runs a second server life');
      await new Promise(r => setTimeout(r, 1_000));
      probe.kill('SIGKILL');
      assert.deepEqual(await survivorsAfter(pids, 5_500), [], 'a server life outlived its runner');
    } finally { probe.kill('SIGKILL'); reapPids(pids); }
  }

  // The class test (partial ownership): one runner starts a server in every fixture mode
  // (guarded, flagless, with the env-proxy fallback, with closed outputs), each ignoring
  // SIGTERM and with a blocked event loop, so no server can help in its own teardown. The
  // runner dies by SIGKILL; no server process of any mode or depth may survive it.
  {
    const modes = ['guarded', 'flagless', 'guarded+proxy', 'flagless+proxy', 'guarded+close', 'flagless+close'];
    const { probe, dir } = await startProbe(modes, { ALATE_TEST_SIGTERM: 'ignore' });
    let pids = [];
    try {
      await blockLoops(dir, 8);
      pids = markers(dir, 'server-');
      assert.equal(pids.length, 8, 'six modes, two of them with a second server life');
      await new Promise(r => setTimeout(r, 1_000));
      probe.kill('SIGKILL');
      assert.deepEqual(await survivorsAfter(pids, 5_500), [], 'a server process outlived its SIGKILLed runner');
    } finally { probe.kill('SIGKILL'); reapPids(pids); }
  }

  // saveConfig replaces the config file through a temp file and a rename. The periodic
  // dashboard check rewrites the file every tick, so an in-place write (truncate, then
  // write) let a sibling read see a cut file. The preload's ALATE_TEST_CONFIG_FAULT_FILE
  // splits each config write in two and records what the config file holds between the
  // halves, or fails the temp write or the rename; no timing decides the result.
  {
    const atomicDir = mkdtempSync(join(tmp, 'atomic-config-'));
    const cfgA = join(atomicDir, 'server-config.json');
    const fault = join(atomicDir, 'fault');
    const srvA = spawnServer(['--port', '0', '--config', cfgA, '--db', join(atomicDir, 'state.db')], { ...serverEnv, ALATE_TEST_CONFIG_FAULT_FILE: fault });
    try {
      const { apiKey, base } = await awaitStartup(srvA);
      const leftovers = () => readdirSync(atomicDir).filter(n => n.startsWith('server-config.json.'));
      writeFileSync(fault, 'probe');
      const before = readFileSync(cfgA, 'utf8');
      let r = await fetch(new URL('/api/key', base), { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 200, 'the key rotation answers 200');
      const key = (await r.json()).key;
      const seen = readFileSync(`${fault}.probe`, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(seen, [before], 'a read during the save sees the whole old config file');
      assert.equal(JSON.parse(readFileSync(cfgA, 'utf8')).apiKey, key, 'the rotated key replaced the config file');
      if (process.platform !== 'win32') assert.equal(statSync(cfgA).mode & 0o777, 0o600, 'the replaced config file keeps mode 0600');
      assert.deepEqual(leftovers(), [], 'a save leaves no temp file');
      // /api/settings, not /api/key: a failed rotation keeps the new key in memory only.
      for (const step of ['fail-write', 'fail-rename']) {
        writeFileSync(fault, step);
        const whole = readFileSync(cfgA, 'utf8');
        r = await fetch(new URL('/api/settings', base), { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: `alate-test-${step}` }) });
        assert.equal(r.status, 500, `${step}: the failed save answers 500`);
        assert.equal(readFileSync(cfgA, 'utf8'), whole, `${step}: the old config file stays whole`);
        assert.deepEqual(leftovers(), [], `${step}: no temp file remains`);
      }
      // An owner-bit umask (0400) must not leave a config file that a non-root restart
      // cannot read: the save sets mode 0600 on the temp file itself.
      if (process.platform !== 'win32') {
        writeFileSync(fault, 'umask');
        r = await fetch(new URL('/api/settings', base), { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'alate-test-umask' }) });
        assert.equal(r.status, 200, 'umask 0400: the save answers 200');
        assert.equal(statSync(cfgA).mode & 0o777, 0o600, 'umask 0400: the saved config file has mode 0600');
        assert.equal(JSON.parse(readFileSync(cfgA, 'utf8')).token, 'alate-test-umask', 'umask 0400: the save replaced the config file');
        assert.deepEqual(leftovers(), [], 'umask 0400: no temp file remains');
      }
    } finally {
      await stopServer(srvA);
    }
  }

  // ALAT-365: a worker crash must not let the dead worker's late exit event reject the
  // next op. ALATE_TEST_WORKER_CRASH_DIR makes one cleanup kill its worker thread
  // mid-op; the client must rebuild the worker and the second op must settle from the
  // rebuilt worker's reply. On the a7dbbde client the crashed thread's exit event lands
  // after the rebuild and rejects the second op with "worker exited before replying".
  // The probe runs as a child: a healthy unref'd worker holds its MessagePort ref and
  // would hang this process at the drain.
  {
    const probe365 = join(tmp, 'alat365-crash-probe.mjs');
    writeFileSync(probe365, `// ALAT-365 probe: crash the worker, then run a second op on the rebuilt worker.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { runCleanup } = await import(pathToFileURL(process.argv[2]));

const tmp = mkdtempSync(join(tmpdir(), 'alat365-probe-'));
const crashDir = join(tmp, 'victim');
mkdirSync(crashDir, { recursive: true });
const liveDir = join(tmp, 'live');
mkdirSync(liveDir, { recursive: true });
writeFileSync(join(liveDir, 'note.md'), 'the rebuilt worker removes this dir\\n');
process.env.ALATE_TEST_WORKER_CRASH_DIR = crashDir;
const crashed = runCleanup(crashDir);
await assert.rejects(crashed, /worker crash seam/, 'the crash seam rejects the op it held');
const rebuilt = runCleanup(liveDir);
await rebuilt;
assert.equal(existsSync(liveDir), false, 'the second op ran on the rebuilt worker');
rmSync(tmp, { recursive: true, force: true });
console.log('ALAT365-PROBE: PASS');
process.exit(0);
`);
    const res365 = spawnSync(process.execPath, [probe365, join(repoRoot, 'lib/server-worker.mjs')], { timeout: 120_000, encoding: 'utf8' });
    assert.equal(res365.status, 0, `the second op must resolve on the rebuilt worker: exit ${res365.status} signal ${res365.signal}\nstdout: ${res365.stdout || ''}\nstderr: ${(res365.stderr || '').slice(-400)}`);
    assert.ok((res365.stdout || '').includes('ALAT365-PROBE: PASS'), 'the probe settled both ops and reported PASS');
  }

  // Windows cannot deliver a cooperative signal: node's signal argument there is a
  // force-terminate that runs no handler (child_process.d.ts), so the fixture's win32
  // branch must route every teardown stage to the handler-free tree kill. The platform
  // branch and the spawnSync seam are injectable, so this proof runs on a POSIX host;
  // the real child is torn down by the real fixture afterwards.
  {
    const taskkills = [];
    const injected = makeServerFixture({ serverPath: join(repoRoot, 'server.ts'), env: serverEnv, platform: 'win32', spawnSyncImpl: (file, args) => { taskkills.push([file, args]); return { status: 0 }; } });
    const cfgW = join(tmp, 'server-config-win32routing.json');
    writeFileSync(cfgW, JSON.stringify({ apiKey: null }));
    const win = spawnServer(['--port', '0', '--config', cfgW, '--db', join(tmp, 'state-win32routing.db')]);
    const kills = [];
    const origKill = win.kill.bind(win);
    win.kill = (...a) => { kills.push(a); return origKill(...a); };
    try {
      await awaitStartup(win);
      injected.signalGroup(win, 'SIGTERM');
      assert.deepEqual(taskkills, [['taskkill', ['/pid', String(win.pid), '/T', '/F']]], 'the win32 branch must route to the handler-free tree kill');
      assert.deepEqual(kills, [], 'the win32 branch must not rely on node signals');
    } finally {
      await stopServer(win);
    }
  }

  // ALAT-395: a dashboard commit must refresh config.update, not only dashState.update.
  // /health reads config.update (lastChecked, remoteSha): writeResult stopped its refresh
  // at dashState.update, so behind and lastChecked kept the last dashCheck's values until
  // the next tick (up to the 900 s interval). Dedicated server: an hour-long dash interval
  // so no dashCheck can refresh the stored block during the case, and a local bare remote
  // under the ALATE_TEST_GH_BASE tree so the edit's push and ls-remote never touch the
  // network.
  {
    const cfg395 = join(tmp, 'server-config-395.json');
    const db395 = join(tmp, 'state-395.db');
    const bare395 = join(tmp, 'gh', 'demo', 'alat395'); // ALATE_TEST_GH_BASE serves demo/alat395
    const seed395 = join(tmp, 'seed395');
    assert.equal(git(['init', '-q', '--bare', '-b', 'main', bare395]).status, 0);
    mkdirSync(join(seed395, 'user', 'omp', 'agent'), { recursive: true });
    mkdirSync(join(seed395, 'user', 'omp', 'plugins'), { recursive: true });
    mkdirSync(join(seed395, 'projects'), { recursive: true });
    writeFileSync(join(seed395, 'demo-rule.md'), '---\ndescription: demo rule\n---\n\nBody\n');
    writeFileSync(join(seed395, 'AGENTS.md'), '# data repo instructions\n');
    writeFileSync(join(seed395, 'user', 'omp', 'agent', 'config.yml'), 'model: test\n');
    writeFileSync(join(seed395, 'user', 'omp', 'plugins', 'package.json'), JSON.stringify({ dependencies: {} }));
    writeFileSync(join(seed395, 'projects', 'projects.json'), JSON.stringify({ contextFiles: [], projects: {} }));
    assert.equal(git(['-C', seed395, 'init', '-q', '-b', 'main']).status, 0);
    assert.equal(git(['-C', seed395, 'add', '-A']).status, 0);
    assert.equal(git(['-C', seed395, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'init']).status, 0);
    assert.equal(git(['-C', seed395, 'push', '-q', bare395, 'HEAD:main']).status, 0);
    const child395 = spawnServer(['--port', '0', '--config', cfg395, '--db', db395, '--interval', '3600', '--update-interval', '3600']);
    try {
      const { apiKey: key395, base: base395 } = await new Promise((res, rej) => {
        let buf = '';
        child395.stdout.on('data', chunk => {
          buf += chunk;
          const k = /alate API key: (\S+)\n/.exec(buf);
          const l = /alate server on (http:\/\/127\.0\.0\.1:\d+)\n/.exec(buf);
          if (k && l) res({ apiKey: k[1], base: l[1] });
        });
        child395.once('exit', code => rej(new Error(`ALAT-395 server exited early (${code})`)));
        setTimeout(() => rej(new Error(`ALAT-395 server did not start; got: ${buf}`)), 10_000).unref();
      });
      // The path string ends its line: zero-deps.test.mjs reads `import'` plus a later quote as a module specifier.
      const importPath = '/api/import'
      const call395 = (path, method = 'GET', bodyObj) => fetch(new URL(path, base395), {
        method,
        ...(bodyObj === undefined ? {} : { body: JSON.stringify(bodyObj) }),
        headers: { ...(bodyObj === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${key395}` },
      });
      let r395 = await call395(importPath, 'POST', { source: 'https://github.com/demo/alat395.git', kind: 'repo' });
      assert.equal(r395.status, 200, `the ALAT-395 fixture imports: ${JSON.stringify(await r395.json()).slice(0, 300)}`);
      r395 = await call395('/provision', 'POST', {});
      assert.equal(r395.status, 200);
      const provBody395 = await r395.json();
      assert.equal(provBody395.ok, true, `the fixture provisions green: ${JSON.stringify(provBody395.results?.map(x => [x.script, x.code, x.output.slice(-300)]))}`);
      const before395 = await (await call395('/health')).json();
      assert.equal(before395.pending, false, 'the provisioned baseline is current before the edit');
      assert.equal(before395.update.behind, false, 'nothing is behind before the edit');
      assert.ok(before395.update.lastChecked, 'the import records lastChecked');
      const ruleFile = await (await call395('/api/file?path=demo-rule.md')).json();
      assert.equal(ruleFile.binary, false);
      r395 = await call395('/api/file', 'PUT', { path: 'demo-rule.md', base: ruleFile.hash, content: `${ruleFile.content}\nALAT-395 edit\n`, message: 'test: alat-395 dashboard commit' });
      assert.equal(r395.status, 200, `the repo-source PUT commits: ${JSON.stringify(await r395.json()).slice(0, 300)}`);
      const put395 = await (await call395('/api/state')).json();
      assert.equal(put395.update?.remoteSha, put395.source?.importedSha, 'the write pointed dashState.update at the new commit');
      // /health right after the edit: the stored update block answers fresh, not with the
      // last dashCheck's values. pending is true here by design: the new commit is not
      // provisioned yet (the provision route keeps pending false only for its own commit).
      const after395 = await (await call395('/health')).json();
      assert.notEqual(after395.update.lastChecked, before395.update.lastChecked, 'the dashboard write refreshes config.update.lastChecked at once, not at the next dashCheck');
      assert.equal(after395.update.behind, true, 'the provisioned baseline is behind the new commit right after the edit');
      assert.equal(after395.pending, true, 'the unprovisioned commit stays pending');
      // Provisioning the new commit settles the pair: pending false, behind false, and the
      // edit's lastChecked survives (no dashCheck ran in between: the hour-long interval).
      r395 = await call395('/provision', 'POST', {});
      assert.equal(r395.status, 200);
      const prov2395 = await r395.json();
      assert.equal(prov2395.ok, true, `the edited snapshot provisions green: ${JSON.stringify(prov2395.results?.map(x => [x.script, x.code, x.output.slice(-300)]))}`);
      const settled395 = await (await call395('/health')).json();
      assert.equal(settled395.pending, false, 'pending is false once the dashboard commit is provisioned');
      assert.equal(settled395.update.behind, false, 'behind is false once the dashboard commit is provisioned: writeResult pointed config.update.remoteSha at the new commit');
      assert.equal(settled395.update.lastChecked, after395.update.lastChecked, 'the provision does not clobber the edit\'s lastChecked');
    } finally {
      await stopServer(child395);
    }
  }
} finally {
  const left = await stopAllServers();
  assert.deepEqual(left, [], `teardown left ${left.length} server(s) alive: ${left.map(p => p.pid).join(', ')}`);
  if (!keepTemp()) rmSync(tmp, { recursive: true, force: true });
}
