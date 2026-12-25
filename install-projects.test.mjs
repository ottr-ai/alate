// Self-check for install-projects.mjs: node install-projects.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint, keepTemp } from './lib/data.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'alate-install-projects-'));
const script = fileURLToPath(new URL('./install-projects.mjs', import.meta.url));
const capture = fileURLToPath(new URL('./sync-projects.mjs', import.meta.url));
const data = join(tmp, 'data');
const ws = join(tmp, 'ws');
mkdirSync(join(data, 'projects'), { recursive: true });
mkdirSync(ws, { recursive: true });
const put = (base, rel, text) => { mkdirSync(dirname(join(base, rel)), { recursive: true }); writeFileSync(join(base, rel), text); };
const manifest = o => put(data, 'projects/projects.json', JSON.stringify(o, null, 2) + '\n');
const run = (args, opts = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...opts });
// The zero-deps gate flags a from-keyword directly followed by a quoted specifier, so the
// one Buffer conversion over a fixture string goes through this helper: the keyword never
// sits next to the quoted bytes.
const bytes = t => Buffer.from(t);
const withRoot = ['--data', data, '--root', ws];
const statePath = join(ws, '.alate', 'captured-projects.json');
const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
const snapOf = (name, rel) => join(data, 'projects', name, ...rel.split('/'));
const machineOf = rel => join(ws, ...rel.split('/'));

try {
  // (a) A changed listed file is installed into the checkout; the second run is idempotent.
  put(ws, 'alpha/AGENTS.md', '# alpha rules v0\n');
  manifest({ contextFiles: ['AGENTS.md'], projects: { alpha: [] } });
  put(data, 'projects/alpha/AGENTS.md', '# alpha rules v1\n');
  let r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(machineOf('alpha/AGENTS.md'), 'utf8'), '# alpha rules v1\n');
  assert.match(r.stdout, /replaced projects\/alpha\/AGENTS\.md into .+alpha.AGENTS\.md \(no capture baseline exists; the machine copy differed from the snapshot\)/, r.stdout);
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 added, 0 updated, 1 unchanged across 1 projects from /, `not idempotent: ${r.stdout}`);

  // (k) The baseline record is the shared capture state: same file as sync-projects.mjs,
  // '<name>/<rel>' keys, values are CRLF-normalized fingerprints over the snapshot bytes.
  assert.equal(state()['alpha/AGENTS.md'], fingerprint('alpha/AGENTS.md', readFileSync(snapOf('alpha', 'AGENTS.md'))));

  // CRLF stability: a line-endings-only difference never churns, and the machine bytes stay.
  put(ws, 'alpha/AGENTS.md', '# alpha rules v1\r\n');
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 added, 0 updated, 1 unchanged/, `CRLF churned: ${r.stdout}`);
  assert.equal(readFileSync(machineOf('alpha/AGENTS.md'), 'utf8'), '# alpha rules v1\r\n');

  // (c) Machine edit WITH a baseline: the snapshot replaces it and says so, then a following
  // capture must not recapture the replaced bytes into the snapshot.
  put(ws, 'alpha/AGENTS.md', '# alpha v2 local\n');
  put(data, 'projects/alpha/AGENTS.md', '# alpha v2 board\n');
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /replaced projects\/alpha\/AGENTS\.md into .+ \(the machine copy changed since the last capture; its local changes were replaced\)/, r.stdout);
  assert.equal(readFileSync(machineOf('alpha/AGENTS.md'), 'utf8'), '# alpha v2 board\n');
  assert.equal(state()['alpha/AGENTS.md'], fingerprint('alpha/AGENTS.md', bytes('# alpha v2 board\n')));
  const snapBefore = readFileSync(snapOf('alpha', 'AGENTS.md'));
  const cap = spawnSync(process.execPath, [capture, '--root', ws, '--data', data], { encoding: 'utf8' });
  assert.equal(cap.status, 0, cap.stderr);
  assert.match(cap.stdout, /0 added, 0 updated, 1 unchanged/, `capture recaptured the install: ${cap.stdout}`);
  assert.ok(snapBefore.equals(readFileSync(snapOf('alpha', 'AGENTS.md'))), 'capture clobbered the snapshot');

  // A corrupt baseline record is named, every file counts as no-baseline, never rewritten.
  writeFileSync(statePath, 'not json');
  put(ws, 'alpha/AGENTS.md', '# alpha v3 local\n');
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /is not a valid capture baseline/);
  assert.match(r.stdout, /replaced projects\/alpha\/AGENTS\.md into .+ \(no capture baseline exists/, r.stdout);
  assert.equal(readFileSync(statePath, 'utf8'), 'not json', 'a corrupt baseline file is left as-is');
  rmSync(statePath);

  // Containment for the capture-baseline record: the workspace's .alate dir is turn-writable
  // (the worker boot sweep hands /workspace/.alate to the worker uid), so a planted link must
  // never turn the provision child into a reader and writer of a linked file. A server config
  // (apiKey, token) read through a record link would ride the {...old, ...new} merge back into
  // the workspace record; a linked .alate dir would move the write itself into the alate
  // container's own state. The record helpers refuse links, so both moves fail closed.
  const noSecretIn = dir => {
    const walk = d => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const st = lstatSync(p);
        if (st.isSymbolicLink()) continue; // the sweep never follows a planted link
        if (st.isDirectory()) walk(p);
        else assert.ok(!readFileSync(p).includes('apiKey'), `${p} holds the secret`);
      }
    };
    walk(dir);
  };
  // A symlink at the record path keeps the path: the read refuses it, the install still runs,
  // the linked target keeps its bytes, and no file in the workspace ever holds the secret.
  {
    const container = join(tmp, 'container-state');
    mkdirSync(container, { recursive: true });
    const configBytes = '{"apiKey":"ALATEEXAMPLESECRETVALUE0001","token":"tok"}\n';
    writeFileSync(join(container, 'server-config.json'), configBytes);
    const wsM = join(tmp, 'ws-symlink');
    mkdirSync(join(wsM, 'alpha'), { recursive: true });
    put(wsM, 'alpha/AGENTS.md', '# alpha v2 local\n'); // a machine edit fires the baseline write
    mkdirSync(join(wsM, '.alate'), { recursive: true });
    symlinkSync(join(container, 'server-config.json'), join(wsM, '.alate', 'captured-projects.json'));
    const rM = run(['--data', data, '--root', wsM]);
    assert.equal(rM.status, 0, rM.stderr);
    assert.match(rM.stdout, /is not a valid capture baseline/, `the linked record must refuse: ${rM.stdout}`);
    assert.equal(readFileSync(join(container, 'server-config.json'), 'utf8'), configBytes, 'the linked target was rewritten');
    assert.ok(lstatSync(join(wsM, '.alate', 'captured-projects.json')).isSymbolicLink(), 'the planted record link was replaced by a regular file');
    assert.equal(readFileSync(join(wsM, 'alpha', 'AGENTS.md'), 'utf8'), '# alpha v2 board\n', 'the install itself still ran');
    noSecretIn(wsM);
  }
  // A symlink at the .alate component keeps the path: the read refuses the linked component,
  // and the write never resolves through it into the linked container dir.
  {
    const container = join(tmp, 'container-state-dir');
    mkdirSync(container, { recursive: true });
    const configBytes = '{"apiKey":"ALATEEXAMPLESECRETVALUE0002"}\n';
    writeFileSync(join(container, 'server-config.json'), configBytes);
    const wsN = join(tmp, 'ws-dirlink');
    mkdirSync(join(wsN, 'alpha'), { recursive: true });
    put(wsN, 'alpha/AGENTS.md', '# alpha v2 local\n');
    symlinkSync(container, join(wsN, '.alate')); // the whole .alate dir is the planted link
    const rN = run(['--data', data, '--root', wsN]);
    assert.equal(rN.status, 0, rN.stderr);
    assert.match(rN.stdout, /is not a valid capture baseline/, `the linked .alate dir must refuse: ${rN.stdout}`);
    assert.deepEqual(readdirSync(container).sort(), ['server-config.json'], 'the linked container dir gained a file');
    assert.equal(readFileSync(join(container, 'server-config.json'), 'utf8'), configBytes, 'a file was written through the dir link');
    noSecretIn(wsN);
  }

  // (d) Snapshot files missing from the checkout are created, nested parents included;
  // a name listed as context file and extra is installed once.
  manifest({ contextFiles: ['AGENTS.md', 'docs/guide.md'], projects: { beta: ['AGENTS.md', 'deep/nested/extra.md'] } });
  mkdirSync(join(ws, 'beta'), { recursive: true }); // a missing checkout is skipped whole (case f); creation is per file
  put(data, 'projects/beta/AGENTS.md', '# beta\n');
  put(data, 'projects/beta/docs/guide.md', '# guide\n');
  put(data, 'projects/beta/deep/nested/extra.md', '// extra\n');
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(machineOf('beta/AGENTS.md'), 'utf8'), '# beta\n');
  assert.equal(readFileSync(machineOf('beta/docs/guide.md'), 'utf8'), '# guide\n');
  assert.equal(readFileSync(machineOf('beta/deep/nested/extra.md'), 'utf8'), '// extra\n');
  assert.equal((r.stdout.match(/added projects\/beta\/AGENTS\.md/g) || []).length, 1, `deduped name installed twice: ${r.stdout}`);
  assert.match(r.stdout, /3 added, 0 updated, 0 unchanged across 1 projects/, r.stdout);

  // (e) Missing contextFiles names are summarized, never logged per name (they are
  // alternatives): a manifest with three alternative names and a snapshot holding only
  // AGENTS.md prints one summary line with count 2 and no per-name line. Fails on main,
  // which prints one line per name.
  manifest({ contextFiles: ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'], projects: { beta: [] } });
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('context files absent in the snapshot: 2 (normal, contextFiles lists alternatives)'), r.stdout);
  assert.ok(!r.stdout.includes('is not in the snapshot; skipped'), `per-name line leaked: ${r.stdout}`);
  assert.match(r.stdout, /0 added, 0 updated, 1 unchanged across 1 projects/, r.stdout);

  // (e3) A missing extra keeps its own line: it names a real gap. A name in both lists
  // counts as an extra, so it never joins the summary count (count 0 prints no summary).
  manifest({ contextFiles: ['AGENTS.md', 'ghost.md'], projects: { beta: ['ghost.md'] } });
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('projects/beta/ghost.md is not in the snapshot; skipped'), r.stdout);
  assert.ok(!r.stdout.includes('context files absent in the snapshot'), `summary line leaked: ${r.stdout}`);
  assert.match(r.stdout, /0 added, 0 updated, 1 unchanged across 1 projects/, r.stdout);

  // (e2) Object project values (specs/bundles.md): extras install exactly like the array
  // form, and bundles is never read here (it drives install-user only; bundles/core does not exist).
  manifest({ contextFiles: ['AGENTS.md'], projects: { beta: { extras: ['deep/nested/extra.md'], bundles: ['core'] } } });
  put(data, 'projects/beta/deep/nested/extra.md', '// extra v2\n');
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /refreshed projects\/beta\/deep\/nested\/extra\.md/, r.stdout);
  assert.equal(readFileSync(machineOf('beta/deep/nested/extra.md'), 'utf8'), '// extra v2\n', 'the object form installs extras like the array form');
  assert.match(r.stdout, /0 added, 1 updated, 1 unchanged across 1 projects/, r.stdout);

  // (f) No checkout dir: the whole project is skipped with a note, exit 0.
  manifest({ contextFiles: ['AGENTS.md'], projects: { beta: [], ghostproj: [] } });
  r = run(withRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`projects/ghostproj: no checkout at ${join(ws, 'ghostproj')}; skipped`), r.stdout);
  assert.match(r.stdout, /0 added, 0 updated, 1 unchanged across 1 projects/, r.stdout);

  // (g) An invalid manifest refuses the whole run: fatal results, nothing written.
  const resultsG = join(tmp, 'results-g.json');
  writeFileSync(join(data, 'projects/projects.json'), '{"contextFiles":"x","projects":{}}');
  r = run(withRoot, { env: { ...process.env, ALATE_PROVISION_RESULTS: resultsG } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /projects\.json: contextFiles must be an array of strings/);
  assert.equal(readFileSync(machineOf('beta/AGENTS.md'), 'utf8'), '# beta\n', 'a refusal wrote something');
  assert.deepEqual(JSON.parse(readFileSync(resultsG, 'utf8')), {
    fatal: true,
    error: 'projects.json: contextFiles must be an array of strings',
    items: [],
  });
  writeFileSync(join(data, 'projects/projects.json'), '{oops');
  r = run(withRoot);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.length > 0, 'an unparsable manifest must print the parse error');

  // (h) A destination symlink below the checkout root refuses; nothing is written through it.
  const wsH = join(tmp, 'wsH');
  mkdirSync(join(wsH, 'proj'), { recursive: true });
  manifest({ contextFiles: ['a.txt'], projects: { proj: [] } });
  put(data, 'projects/proj/a.txt', 'snap\n');
  symlinkSync(join(tmp, 'outside-h'), join(wsH, 'proj', 'a.txt')); // dangling link
  r = run(['--data', data, '--root', wsH]);
  assert.equal(r.status, 1);
  assert.ok(!existsSync(join(tmp, 'outside-h')), 'a refusal wrote through the symlink');

  // (h2) A checkout folder that is itself a symbolic link refuses like the path guards
  // below it (whole run, nothing written, exit 1): a link at <root>/<name> moves every
  // write below it outside the projects root. The folder is checked with the same guard
  // class as the paths under it, before any write, and a normal folder still installs.
  {
    const outside = join(tmp, 'outside-h2');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'mine.txt'), 'mine\n');
    const wsS = join(tmp, 'ws-h2');
    mkdirSync(wsS, { recursive: true });
    symlinkSync(outside, join(wsS, 'proj'));
    manifest({ contextFiles: ['AGENTS.md'], projects: { proj: ['sub/payload.txt'] } });
    put(data, 'projects/proj/AGENTS.md', '# linked rules\n');
    put(data, 'projects/proj/sub/payload.txt', 'payload\n');
    const resultsH2 = join(tmp, 'results-h2.json');
    r = run(['--data', data, '--root', wsS], { env: { ...process.env, ALATE_PROVISION_RESULTS: resultsH2 } });
    assert.equal(r.status, 1, `a symlinked checkout folder must refuse: ${r.stdout}`);
    assert.match(r.stderr, /symbolic link/, r.stderr);
    assert.deepEqual(readdirSync(outside).sort(), ['mine.txt'], 'a refusal wrote into the linked folder');
    assert.ok(lstatSync(join(wsS, 'proj')).isSymbolicLink(), 'the planted checkout link was replaced');
    const parsedH2 = JSON.parse(readFileSync(resultsH2, 'utf8'));
    assert.equal(parsedH2.fatal, true, 'the checkout-folder guard is a whole-run refusal');
    assert.match(parsedH2.error, /symbolic link/);
    manifest({ contextFiles: ['AGENTS.md'], projects: { plain: [] } });
    mkdirSync(join(wsS, 'plain'), { recursive: true });
    put(data, 'projects/plain/AGENTS.md', '# plain rules\n');
    r = run(['--data', data, '--root', wsS]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(wsS, 'plain', 'AGENTS.md'), 'utf8'), '# plain rules\n');
  }

  // (i) A project name with '..' refuses in the manifest validation.
  manifest({ contextFiles: [], projects: { '../outside': [] } });
  r = run(withRoot);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /projects\.json: project name: invalid segment in \.\.\/outside/);
  assert.ok(!existsSync(join(data, 'outside')), 'nothing escaped the projects dir');

  // (l) A laced .md snapshot is rejected per item: it never lands, a copy an earlier install
  // put in the checkout is removed, passing items still install, and the run exits 1.
  manifest({ contextFiles: ['AGENTS.md', 'clean.txt'], projects: { gamma: ['laced2.md'] } });
  mkdirSync(join(ws, 'gamma'), { recursive: true });
  put(data, 'projects/gamma/AGENTS.md', '# gamma \u202E rules\n');
  put(data, 'projects/gamma/clean.txt', 'clean\n');
  put(data, 'projects/gamma/laced2.md', '# laced \u202E two\n');
  put(ws, 'gamma/laced2.md', '# laced \u202E two\n'); // installed by an earlier run: ours to remove
  const resultsL = join(tmp, 'results-l.json');
  r = run(withRoot, { env: { ...process.env, ALATE_PROVISION_RESULTS: resultsL } });
  assert.equal(r.status, 1, `a laced md must fail the run: ${r.stdout}`);
  assert.ok(!existsSync(machineOf('gamma/AGENTS.md')), 'a rejected file must not install');
  assert.ok(!existsSync(machineOf('gamma/laced2.md')), 'a rejected copy installed before must be removed');
  assert.equal(readFileSync(machineOf('gamma/clean.txt'), 'utf8'), 'clean\n', 'a passing item still installs');
  assert.match(r.stdout, /removed projects\/gamma\/laced2\.md from .+ \(the snapshot copy installed here before is rejected now\)/, r.stdout);
  assert.match(r.stdout, /Failed items:/, r.stdout);
  assert.match(r.stdout, /projects\/gamma\/AGENTS\.md — rejected: .+ at .+/, r.stdout);
  const parsedL = JSON.parse(readFileSync(resultsL, 'utf8'));
  assert.equal(parsedL.fatal, false, 'a per-item rejection is not a whole-run refusal');
  const rej = parsedL.items.find(it => it.item === 'projects/gamma/AGENTS.md');
  assert.equal(rej.status, 'rejected');
  assert.ok(rej.rule && rej.at, 'the rejection names the rule and position');
  assert.ok(rej.report.length > 0, 'the rejection carries the problem lines');

  // A machine-changed laced copy is not ours to delete: it stays with a note, still rejected.
  put(ws, 'gamma/laced2.md', '# laced \u202E machine edition\n');
  r = run(withRoot);
  assert.equal(r.status, 1);
  assert.equal(readFileSync(machineOf('gamma/laced2.md'), 'utf8'), '# laced \u202E machine edition\n');
  assert.match(r.stdout, /kept projects\/gamma\/laced2\.md at .+ \(the machine copy changed since the last capture; it is not ours to delete\)/, r.stdout);

  // An uppercase extension is Markdown too: a case-insensitive filesystem (Windows, macOS)
  // opens AGENTS.MD where omp reads AGENTS.md, so the hidden-character gate must not skip it.
  manifest({ contextFiles: ['AGENTS.MD'], projects: { delta: ['notes.Mdc'] } });
  mkdirSync(join(ws, 'delta'), { recursive: true });
  put(data, 'projects/delta/AGENTS.MD', '# delta \u202E rules\n');
  put(data, 'projects/delta/notes.Mdc', '# notes \u202E mdc\n');
  r = run(withRoot);
  assert.equal(r.status, 1, `a laced uppercase-extension md must fail the run: ${r.stdout}`);
  assert.ok(!existsSync(machineOf('delta/AGENTS.MD')), 'a rejected AGENTS.MD must not install');
  assert.ok(!existsSync(machineOf('delta/notes.Mdc')), 'a rejected notes.Mdc must not install');
  assert.match(r.stdout, /projects\/delta\/AGENTS\.MD — rejected: hidden character U\+202E at .+/, r.stdout);
  assert.match(r.stdout, /projects\/delta\/notes\.Mdc — rejected: hidden character U\+202E at .+/, r.stdout);

  // (l2) A refused run writes nothing, and the plan pass's removal decision for a laced
  // checkout copy is no exception: the unlink waits for the write pass, after every path
  // guard passed. A laced AGENTS.md whose checkout copy matches the snapshot (ours to
  // remove) is followed by an item whose snapshot source is a symlink that escapes the
  // snapshot; the guard refuses the whole run, and the checkout AGENTS.md keeps its
  // original bytes. Fails on a7dbbde, which unlinked the checkout copy in the plan pass
  // before the later item's guard refused the run.
  {
    const wsR = join(tmp, 'ws-refusal');
    mkdirSync(join(wsR, 'epsilon'), { recursive: true });
    const laced = '# epsilon \u200B rules\n';
    manifest({ contextFiles: ['AGENTS.md'], projects: { epsilon: ['link.txt'] } });
    put(data, 'projects/epsilon/AGENTS.md', laced);
    writeFileSync(join(wsR, 'epsilon', 'AGENTS.md'), laced); // identical checkout copy: ours to remove
    writeFileSync(join(tmp, 'link-target'), 'target\n');
    symlinkSync(join(tmp, 'link-target'), snapOf('epsilon', 'link.txt')); // escapes the snapshot
    const resultsR = join(tmp, 'results-r.json');
    r = run(['--data', data, '--root', wsR], { env: { ...process.env, ALATE_PROVISION_RESULTS: resultsR } });
    assert.equal(r.status, 1, `the escaping symlink must refuse the run: ${r.stdout}`);
    assert.match(r.stderr, /Source .*link\.txt is outside/, r.stderr);
    assert.ok(!r.stdout.includes('removed projects/epsilon/AGENTS.md'), `a refusal removed a checkout file during the plan pass: ${r.stdout}`);
    assert.equal(readFileSync(join(wsR, 'epsilon', 'AGENTS.md'), 'utf8'), laced, 'a refused run must leave the checkout file with its original bytes');
    const parsedR = JSON.parse(readFileSync(resultsR, 'utf8'));
    assert.equal(parsedR.fatal, true, 'the guard refusal is a whole-run refusal');
    assert.match(parsedR.error, /is outside/);
    assert.deepEqual(parsedR.items.map(it => [it.item, it.status]), [['projects/epsilon/AGENTS.md', 'rejected']], `unexpected results items: ${r.stdout}`);
  }

  // (j) No --root: the exact note on both streams, exit 0.
  r = run(['--data', data]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'install-projects: no --root; project files not provisioned\n');
  assert.equal(r.stderr, 'install-projects: no --root; project files not provisioned\n');

  // Results file: one item per installed or unchanged file, manifest order.
  manifest({ contextFiles: ['AGENTS.md', 'new.md'], projects: { beta: [] } });
  put(data, 'projects/beta/AGENTS.md', '# beta\n'); // unchanged
  put(data, 'projects/beta/new.md', 'new\n'); // added
  const results = join(tmp, 'results.json');
  r = run(withRoot, { env: { ...process.env, ALATE_PROVISION_RESULTS: results } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(results, 'utf8')), {
    fatal: false,
    error: null,
    items: [
      { item: 'projects/beta/AGENTS.md', status: 'unchanged', rule: null, at: null },
      { item: 'projects/beta/new.md', status: 'added', rule: null, at: null },
    ],
  });

  // Canonical form (specs/canonical-form.md): install renders the snapshot for the target —
  // LF text, CRLF .cmd — and takes file modes from the data repo's git index, never the
  // filesystem.
  {
    const dataC = join(tmp, 'data-canonical');
    const wsC = join(tmp, 'ws-canonical');
    mkdirSync(join(dataC, 'projects'), { recursive: true });
    mkdirSync(join(wsC, 'zeta'), { recursive: true });
    mkdirSync(join(wsC, 'eta'), { recursive: true });
    put(dataC, 'projects/projects.json', JSON.stringify({ contextFiles: ['AGENTS.md'], projects: { zeta: [], eta: ['go.cmd'] } }, null, 2) + '\n');
    const runIn = (dataDir, wsDir) => spawnSync(process.execPath, [script, '--data', dataDir, '--root', wsDir], { encoding: 'utf8' });
    // A CRLF-committed snapshot installs LF text; a .cmd snapshot renders CRLF on every
    // target (cmd.exe wants CRLF batch files), and a CRLF-in-repo copy must not CRCRLF.
    put(dataC, 'projects/zeta/AGENTS.md', '# zeta\r\nrules\r\n');
    put(dataC, 'projects/eta/go.cmd', '@echo off\r\necho hi\r\n');
    let rC = runIn(dataC, wsC);
    assert.equal(rC.status, 0, rC.stderr);
    assert.equal(readFileSync(join(wsC, 'zeta', 'AGENTS.md'), 'utf8'), '# zeta\nrules\n', 'a CRLF snapshot installs LF text');
    const cmdBytes = readFileSync(join(wsC, 'eta', 'go.cmd'));
    assert.equal(cmdBytes.toString('utf8'), '@echo off\r\necho hi\r\n', 'a .cmd snapshot installs CRLF');
    assert.ok(!cmdBytes.includes('\r\r'), 'a CRLF .cmd snapshot never renders CRCRLF');
    // The rendered bytes are byte-stable: a re-install from the same snapshot is unchanged.
    rC = runIn(dataC, wsC);
    assert.equal(rC.status, 0, rC.stderr);
    assert.match(rC.stdout, /0 added, 0 updated, 2 unchanged/, `re-install churned: ${rC.stdout}`);

    const modeOf = p => statSync(p).mode & 0o777;
    const dataG = join(tmp, 'data-git');
    const wsG = join(tmp, 'ws-git');
    mkdirSync(join(dataG, 'projects', 'theta'), { recursive: true });
    mkdirSync(join(wsG, 'theta'), { recursive: true });
    put(dataG, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { theta: ['run.sh', 'notes.txt'] } }, null, 2) + '\n');
    put(dataG, 'projects/theta/run.sh', '#!/bin/sh\necho hi\n');
    put(dataG, 'projects/theta/notes.txt', 'notes\n');
    const git = (...a) => spawnSync('git', a, { cwd: dataG, encoding: 'utf8' });
    assert.equal(git('init', '-q').status, 0, 'git init is required for the index-mode case');
    assert.equal(git('add', '.').status, 0);
    assert.equal(git('update-index', '--chmod=+x', 'projects/theta/run.sh').status, 0, 'index chmod is required for the exec case');
    assert.equal(git('-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'snapshots').status, 0, 'git commit is required for the index-mode case');
    // Pin the umask so the exact-mode assertions are deterministic on any dev machine;
    // spawned children inherit it.
    const oldUmask = process.umask(0o022);
    try {
      const rG = runIn(dataG, wsG);
      assert.equal(rG.status, 0, rG.stderr);
      assert.equal(modeOf(join(wsG, 'theta', 'run.sh')), 0o755, 'an index-100755 snapshot installs 0755');
      assert.equal(modeOf(join(wsG, 'theta', 'notes.txt')), 0o644, 'an index-100644 snapshot installs 0644');

      // A data dir that is not a git checkout gives 0644 everywhere; a filesystem exec bit
      // on the source (bind-mount noise included) is never taken.
      const dataN = join(tmp, 'data-nogit');
      const wsN = join(tmp, 'ws-nogit');
      mkdirSync(join(dataN, 'projects', 'iota'), { recursive: true });
      mkdirSync(join(wsN, 'iota'), { recursive: true });
      put(dataN, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { iota: ['run.sh'] } }, null, 2) + '\n');
      writeFileSync(join(dataN, 'projects', 'iota', 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o777 });
      const rN = runIn(dataN, wsN);
      assert.equal(rN.status, 0, rN.stderr);
      assert.equal(modeOf(join(wsN, 'iota', 'run.sh')), 0o644, 'a non-git data dir installs 0644');

      // The mode holds on update, not only at creation (specs/canonical-form.md): a write
      // resets a filesystem 0777 on the dest, and an index-100755 snapshot re-applies its
      // mode to an existing file too. A changed snapshot forces the write ('unchanged'
      // entries never rewrite).
      put(dataG, 'projects/theta/notes.txt', 'notes v2\n');
      put(dataG, 'projects/theta/run.sh', '#!/bin/sh\necho hi v2\n');
      assert.equal(git('add', '.').status, 0);
      // git add stages the filesystem mode, so the index exec bit must be re-applied.
      assert.equal(git('update-index', '--chmod=+x', 'projects/theta/run.sh').status, 0, 'index chmod is required for the exec case');
      assert.equal(git('-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'snapshots v2').status, 0);
      chmodSync(join(wsG, 'theta', 'notes.txt'), 0o777);
      chmodSync(join(wsG, 'theta', 'run.sh'), 0o777);
      const rG2 = runIn(dataG, wsG);
      assert.equal(rG2.status, 0, rG2.stderr);
      assert.match(rG2.stdout, /2 updated/, `the changed snapshots refresh: ${rG2.stdout}`);
      assert.equal(modeOf(join(wsG, 'theta', 'run.sh')), 0o755, 'an updated file takes its index mode over a filesystem 0777');
      assert.equal(modeOf(join(wsG, 'theta', 'notes.txt')), 0o644, 'an updated non-exec file takes its index mode over a filesystem 0777');
      put(dataN, 'projects/iota/run.sh', '#!/bin/sh\necho hi v2\n');
      chmodSync(join(wsN, 'iota', 'run.sh'), 0o777);
      const rN2 = runIn(dataN, wsN);
      assert.equal(rN2.status, 0, rN2.stderr);
      // Without exec truth the install never demotes an existing dest: the file the
      // checkout already holds keeps its mode (a fresh file still installs 0644, as rN
      // pins above).
      assert.equal(modeOf(join(wsN, 'iota', 'run.sh')), 0o777, 'without exec truth a refreshed file keeps its mode (never demoted)');

      // The checkout's exec bit survives a refresh from a snapshot without exec truth:
      // the shape the server provision hit (an existing 0755 copy losing its bit).
      put(dataN, 'projects/iota/run.sh', '#!/bin/sh\necho hi v3\n');
      chmodSync(join(wsN, 'iota', 'run.sh'), 0o755);
      const rN3 = runIn(dataN, wsN);
      assert.equal(rN3.status, 0, rN3.stderr);
      assert.match(rN3.stdout, /1 updated/, `the changed snapshot refreshes: ${rN3.stdout}`);
      assert.equal(modeOf(join(wsN, 'iota', 'run.sh')), 0o755, 'an existing 0755 dest keeps its mode when no exec truth exists');

      // The server's recorded list (ALATE_EXEC_PATHS) is exec truth for a snapshot copy:
      // a listed file installs 0755 although the data dir has no .git. The dest starts
      // at 0644, so only the recorded list can end at 0755 — the never-demote rule
      // cannot produce this outcome.
      const execList = join(tmp, 'exec-list.json');
      writeFileSync(execList, JSON.stringify({ execPaths: ['projects/iota/run.sh'] }));
      put(dataN, 'projects/iota/run.sh', '#!/bin/sh\necho hi v5\n');
      chmodSync(join(wsN, 'iota', 'run.sh'), 0o644);
      const rE = run(['--data', dataN, '--root', wsN], { env: { ...process.env, ALATE_EXEC_PATHS: execList } });
      assert.equal(rE.status, 0, rE.stderr);
      assert.match(rE.stdout, /1 updated/, `the recorded-list refresh runs: ${rE.stdout}`);
      assert.equal(modeOf(join(wsN, 'iota', 'run.sh')), 0o755, 'the recorded list installs 0755 for a snapshot data dir');

      // The same recorded-list install through a data dir that sits untracked inside a
      // parent git work tree (a --data copy without .git under a dotfiles repo, a
      // snapshot dir under a repo checkout): git ls-files in it exits 0 with an empty
      // listing, which is no exec truth. Red on the pre-fix code: the empty listing came
      // back as an empty Set — exec "truth" that says no file is executable — so the
      // recorded list was never read and the install demoted the existing 0755 script
      // to 0644.
      const parentRepo = join(tmp, 'exec-parent-repo');
      const parentData = join(parentRepo, 'data-copy');
      mkdirSync(join(parentData, 'projects'), { recursive: true });
      mkdirSync(join(wsN, 'kappa'), { recursive: true });
      mkdirSync(join(wsN, 'lambda'), { recursive: true });
      put(parentData, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { kappa: ['run.sh'], lambda: ['run.sh'] } }, null, 2) + '\n');
      put(parentData, 'projects/kappa/run.sh', '#!/bin/sh\necho hi v6\n');
      put(parentData, 'projects/lambda/run.sh', '#!/bin/sh\necho hi v6\n');
      writeFileSync(join(parentRepo, 'anchor.txt'), 'anchor\n');
      const anchorGit = (...a) => spawnSync('git', ['-C', parentRepo, ...a], { encoding: 'utf8' });
      assert.equal(anchorGit('init', '-q').status, 0, 'git init is required for the untracked-data case');
      assert.equal(anchorGit('add', 'anchor.txt').status, 0);
      assert.equal(anchorGit('-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'anchor').status, 0, 'a real parent work tree is required for the untracked-data case');
      assert.equal(spawnSync('git', ['ls-files', '--stage'], { cwd: parentData, encoding: 'utf8' }).stdout, '', 'the fixture data dir is untracked inside the parent work tree');
      writeFileSync(join(wsN, 'kappa', 'run.sh'), '#!/bin/sh\necho old\n');
      chmodSync(join(wsN, 'kappa', 'run.sh'), 0o755);
      const parentList = join(tmp, 'parent-exec-list.json');
      writeFileSync(parentList, JSON.stringify({ execPaths: ['projects/kappa/run.sh', 'projects/lambda/run.sh'] }));
      const rP = run(['--data', parentData, '--root', wsN], { env: { ...process.env, ALATE_EXEC_PATHS: parentList } });
      assert.equal(rP.status, 0, rP.stderr);
      assert.equal(modeOf(join(wsN, 'kappa', 'run.sh')), 0o755, 'an existing 0755 dest keeps its exec bit through the recorded list under a parent repo');
      assert.equal(modeOf(join(wsN, 'lambda', 'run.sh')), 0o755, 'a fresh file installs the recorded exec mode under a parent repo');
      // Without the recorded list the same untracked dir is no truth at all: the
      // existing 0755 dest keeps its mode (never demoted), a fresh file installs 0644.
      put(parentData, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { kappa: ['run.sh'], lambda: ['run.sh'], mu: ['run.sh'] } }, null, 2) + '\n');
      mkdirSync(join(wsN, 'mu'), { recursive: true });
      writeFileSync(join(parentData, 'projects', 'kappa', 'run.sh'), '#!/bin/sh\necho hi v7\n');
      writeFileSync(join(parentData, 'projects', 'lambda', 'run.sh'), '#!/bin/sh\necho hi v7\n');
      put(parentData, 'projects/mu/run.sh', '#!/bin/sh\necho mu\n');
      const rP2 = runIn(parentData, wsN);
      assert.equal(rP2.status, 0, rP2.stderr);
      assert.equal(modeOf(join(wsN, 'kappa', 'run.sh')), 0o755, 'an existing 0755 dest keeps its mode when the untracked dir carries no exec truth');
      assert.equal(modeOf(join(wsN, 'mu', 'run.sh')), 0o644, 'a fresh file installs 0644 when the untracked dir carries no exec truth');

      // A restrictive umask never leaks into a fresh file's mode: without exec truth the
      // create still enforces the documented 0644 (writeFileSync's mode argument is
      // umask-filtered, so the fresh create enforces it with a chmod).
      process.umask(0o077);
      put(dataN, 'projects/projects.json', JSON.stringify({ contextFiles: [], projects: { iota: ['run.sh', 'next.sh'] } }, null, 2) + '\n');
      put(dataN, 'projects/iota/next.sh', '#!/bin/sh\necho next\n');
      const rU = runIn(dataN, wsN);
      assert.equal(rU.status, 0, rU.stderr);
      assert.equal(modeOf(join(wsN, 'iota', 'next.sh')), 0o644, 'a fresh file without exec truth installs exactly 0644 under umask 077');
      process.umask(0o022);
    } finally {
      process.umask(oldUmask);
    }
  }

  console.log('install-projects.mjs ok');
} finally {
  if (!keepTemp()) rmSync(tmp, { recursive: true, force: true });
}
