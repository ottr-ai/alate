// Gate-pin audit: proves, by running code, that every gateControl site in web/app.js is
// pinned by the section-81 DOM-shim harness inside server.test.mjs. The site list is
// derived from web/app.js, so a new gate site joins the audit automatically and an
// unpinned site fails the chain instead of a report claim. For every site the audit
// strips that one statement into a temp copy (the repo tree is never touched), checks
// the copy still parses, runs the harness against the copy, and runs it again against
// the restored copy; each stripped run must fail and each restored run must pass. The
// printed audit-evidence lines are the proof a report may cite. The harness is the
// trimmed section 81 between the two marker comments plus the file's import block and
// one env-smoothing line, with its relative specifiers rewritten to absolute URLs (the
// app.js specifiers point at the temp copy). Marker moves or a harness that fails on
// the intact app.js fail the audit loudly. Self-check: scripts/gate-pin-audit.test.mjs.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { exit } from 'node:process';

const START_MARKER = '// 81. The bundles dashboard';
const END_MARKER = '// 82. The poll guard';
const APP_SPEC_PREFIX = 'web/app.js';

// Section 81 relies on section 80's setGlobal smoothing of the getter-only globals in
// the full server.test.mjs; the trimmed harness reproduces that smoothing itself.
const SMOOTHING = 'for (const g of ["navigator", "localStorage"]) { const d = Object.getOwnPropertyDescriptor(globalThis, g); if (d && !d.writable) Object.defineProperty(globalThis, g, { value: globalThis[g], configurable: true, writable: true }); }';

// The standalone gateControl statements, in file order. A call that does not start its
// own line is not discovered here; the syntax check then has nothing to strip, so the
// site list stays exact.
export function discoverGateSites(source) {
  const sites = [];
  for (const [i, line] of source.split('\n').entries()) {
    if (/^\s*gateControl\(/.test(line)) sites.push({ line: i + 1, code: line.trim() });
  }
  return sites;
}

export function stripSite(source, index) {
  const site = discoverGateSites(source)[index];
  if (!site) throw new Error(`no gateControl site ${index}`);
  const lines = source.split('\n');
  lines.splice(site.line - 1, 1);
  return lines.join('\n');
}

// The relative import specifiers of a module (static and dynamic, query strings kept
// out of the paths).
export function appDependencySpecs(source) {
  const specs = new Set();
  for (const m of source.matchAll(/(?:from|import\()\s*['"](\.[^'"]+)['"]/g)) specs.add(m[1].split('?')[0]);
  return [...specs];
}

// The app copy must resolve its own relative imports, so the audit carries the app's
// local dependency closure (web/diff.mjs today) into the temp tree beside the copy.
// Specs resolve against the app's folder; a dep in a deeper folder fails loudly on the
// missing read instead of copying silently wrong.
function copyAppDeps(root, tmp, appSource, appRel, log) {
  const appDir = dirname(appRel);
  const walk = (source, seen) => {
    for (const spec of appDependencySpecs(source)) {
      if (seen.has(spec)) continue;
      seen.add(spec);
      const fromPath = join(appDir, spec);
      const src = readFileSync(join(root, fromPath), 'utf8');
      mkdirSync(dirname(join(tmp, fromPath)), { recursive: true });
      writeFileSync(join(tmp, fromPath), src);
      log(`audit-evidence: dependency ${fromPath} copied to the temp tree`);
      walk(src, seen);
    }
  };
  walk(appSource, new Set());
}

// The trimmed harness text. appUrl replaces the app.js specifiers (the audited copy);
// rootUrl fronts every other relative specifier, so the harness file can live outside
// the repo tree.
export function extractHarness(testSource, { appUrl, rootUrl, startMarker = START_MARKER, endMarker = END_MARKER }) {
  const lines = testSource.split('\n');
  // The head is the file's top import block: import lines with blank lines between
  // them, ending at the first real statement or comment. A second import declaration
  // deeper in the file (server.test.mjs carries one for a spawned helper) must not
  // stretch the head over the sections between.
  let lastImport = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^import /.test(lines[i])) { lastImport = i; continue; }
    if (/^\s*(?:\/\/|$)/.test(lines[i])) continue; // the file header's comments and blanks ride along
    break; // the first real statement ends the head
  }
  if (lastImport < 0) throw new Error('no import block found');
  const start = lines.findIndex((l) => l.includes(startMarker));
  const end = lines.findIndex((l) => l.includes(endMarker));
  if (start < 0 || end < 0 || end <= start) throw new Error('section markers not found');
  const rewrite = (line) => line.replace(/(['"])\.\/([^'"]+)\1/g, (m, q, spec) =>
    q + (spec.startsWith(APP_SPEC_PREFIX) ? appUrl + spec.slice(APP_SPEC_PREFIX.length) : rootUrl + spec) + q);
  return [...lines.slice(0, lastImport + 1).map(rewrite), SMOOTHING, '', ...lines.slice(start, end - 1).map(rewrite)].join('\n') + '\n';
}

async function runAudit({ root, appRel = 'web/app.js', testRel = 'server.test.mjs', nodeCmd = process.execPath, log = (m) => console.log(m) } = {}) {
  const appSource = readFileSync(join(root, appRel), 'utf8');
  const testSource = readFileSync(join(root, testRel), 'utf8');
  const sites = discoverGateSites(appSource);
  if (!sites.length) throw new Error(`gate-pin-audit: no gateControl sites found in ${appRel}`);
  const tmp = mkdtempSync(join(tmpdir(), 'alate-gate-pin-'));
  const appUrl = pathToFileURL(join(tmp, 'web', 'app.js')).href;
  const rootUrl = pathToFileURL(root).href + '/';
  const harnessPath = join(tmp, 'harness.mjs');
  writeFileSync(harnessPath, extractHarness(testSource, { appUrl, rootUrl }));
  // The temp copy of app.js keeps the .js extension, so it needs the repo's module type
  // for node --check to parse it as ESM.
  writeFileSync(join(tmp, 'package.json'), '{"type":"module"}\n');
  copyAppDeps(root, tmp, appSource, appRel, log);
  const run = (source) => {
    mkdirSync(join(tmp, 'web'), { recursive: true });
    writeFileSync(join(tmp, 'web', 'app.js'), source);
    const parsed = spawnSync(nodeCmd, ['--check', join(tmp, 'web', 'app.js')], { encoding: 'utf8' });
    if (parsed.status !== 0) throw new Error(`gate-pin-audit: the copy does not parse; the audit strips whole statements only:\n${parsed.stderr}`);
    return spawnSync(nodeCmd, [harnessPath], { encoding: 'utf8', timeout: 180000 });
  };
  const results = [];
  try {
    // One harness run against the source of truth: a harness that fails before any
    // strip is a harness bug, never a pin finding.
    const intact = run(appSource);
    log(`audit-evidence: intact harness exit=${intact.status} ${intact.status === 0 ? 'pass' : 'FAIL'}`);
    if (intact.status !== 0) throw new Error(`gate-pin-audit: the harness fails on the intact ${appRel} (exit ${intact.status}); fix the harness before auditing pins`);
    for (const [i, site] of sites.entries()) {
      const killed = run(stripSite(appSource, i));
      log(`audit-evidence: site ${i + 1} <${site.code}> stripped exit=${killed.status} ${killed.status !== 0 ? 'killed' : 'NOT PINNED'}`);
      const restored = run(appSource);
      log(`audit-evidence: site ${i + 1} restored exit=${restored.status} ${restored.status === 0 ? 'pass' : 'FAIL'}`);
      results.push({ site, killed: killed.status !== 0, restoredOk: restored.status === 0 });
    }
    const missed = results.filter((r) => !r.killed || !r.restoredOk);
    if (missed.length) throw new Error(`gate-pin-audit: ${missed.length} of ${sites.length} gate sites are not proven: ${missed.map((m) => m.site.code).join('; ')}`);
    log(`audit-evidence: ${sites.length}/${sites.length} gate sites pinned`);
    return { results, ok: true };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  try {
    await runAudit({ root: dirnameRepo() });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    exit(1);
  }
}

function dirnameRepo() {
  return join(fileURLToPath(import.meta.url), '..', '..');
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) await main();

export { runAudit };
