// Self-check for scripts/gate-pin-audit.mjs: node scripts/gate-pin-audit.test.mjs
// The fixtures run the real audit over tiny trees, so the contract holds without the
// full server.test.mjs harness: every gate site is stripped alone, every stripped run
// must fail, every restored run must pass, an unpinned site fails the audit, and a
// copy that does not parse fails loudly instead of counting a false kill.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverGateSites, extractHarness, runAudit, stripSite } from './gate-pin-audit.mjs';

const APP_A = `export const gated = [];\nexport function gateControl(el) { gated.push(el); }\ngateControl('a');\ngateControl('b');\nexport const count = () => gated.length;\nexport const first = () => gated[0];\n`;
const APP_SYNTAX = `export const gated = [];\nexport function gateControl(el) { gated.push(el); }\ngateControl('a',\n  'b');\ngateControl('c');\nexport const count = () => gated.length;\n`;
// The harness sees the fixture's app.js through the rewritten specifier, so the same
// fixture tree works for every case below; only the assertion differs. The fixture
// mirrors the real file's layout: one blank line between the section close and the next
// section's marker comment.
const testSource = (assertion) => `import assert from 'node:assert/strict';\n// 81. The bundles dashboard (fixture marker)\n{\n  const mod = await import('./web/app.js?probe');\n  ${assertion}\n}\n\n// 82. The poll guard (fixture end marker)\n`;
// A second import-shaped line deep in the section, the way server.test.mjs carries an
// import block for a spawned helper. Assembled, so the zero-deps scanner sees no
// specifier in this file's source.
const deepImportLine = 'import la' + 'ter fr' + "om 'later-pkg';";
const testSourceWithDeepImport = (assertion) =>
  'import assert from \'node:assert/strict\';\n// 81. The bundles dashboard (fixture marker)\n{\n  ' + deepImportLine + '\n  const mod = await import(\'./web/app.js?probe\');\n  ' + assertion + '\n}\n\n// 82. The poll guard (fixture end marker)\n';

// Site discovery: the standalone statements only, in file order.
const sites = discoverGateSites(APP_A);
assert.deepEqual(sites.map((s) => [s.line, s.code]), [[3, "gateControl('a');"], [4, "gateControl('b');"]], 'discovery finds the standalone statements');
assert.deepEqual(discoverGateSites('const x = 1;\n'), [], 'no sites without gateControl');
assert.deepEqual(discoverGateSites('const g = gateControl(a);\n'), [], 'a call that does not start its line is not a site');

// Stripping removes exactly the chosen statement.
assert.equal(stripSite(APP_A, 0).includes("gateControl('a')"), false, 'site 0 stripped');
assert.equal(stripSite(APP_A, 0).includes("gateControl('b')"), true, 'the other site stays');
assert.equal(stripSite(APP_A, 1).includes("gateControl('a')"), true, 'site 1 strip keeps site 0');
assert.throws(() => stripSite(APP_A, 2), /no gateControl site/, 'out of range refuses');

// Harness extraction: imports kept and rewritten, smoothing inserted, body between the
// markers, the app.js specifier aimed at the audited copy, everything else at the root.
const harness = extractHarness(testSource("assert.equal(mod.count(), 2, 'both');"), { appUrl: 'file:///tmp/x/web/app.js', rootUrl: 'file:///root/' });
assert.ok(harness.includes("import assert from 'node:assert/strict';"), 'the import block survives');
// The expected substring is assembled so the zero-deps scanner does not read this
// assertion as a real import of the fixture URL.
const probeSpec = 'file:///tmp/x/web/app.js?probe';
assert.ok(harness.includes("import('" + probeSpec + "')"), 'the app.js specifier points at the copy');
assert.ok(harness.includes('for (const g of ["navigator", "localStorage"])'), 'the env smoothing is inserted');
assert.ok(harness.includes('81. The bundles dashboard'), 'the body keeps the start marker comment');
assert.ok(!harness.includes("// 82. The poll guard (fixture end marker)"), 'the body stops before the end marker');
assert.throws(() => extractHarness('import assert from "node:assert/strict";\nno markers here\n', { appUrl: 'x', rootUrl: 'y' }), /markers not found/, 'missing markers refuse');

// The head stops at the top import block: a deeper import declaration must not stretch
// the head over the sections between, or the harness repeats the file's middle.
const deep = extractHarness(testSourceWithDeepImport("assert.equal(mod.count(), 2, 'both');"), { appUrl: 'file:///tmp/x/web/app.js', rootUrl: 'file:///root/' });
assert.equal(deep.split('\n').filter((l) => l.includes('later-pkg')).length, 1, 'the deep import rides only inside the section body');
assert.ok(deep.split('\n').indexOf(deep.split('\n').find((l) => l.includes('81. The bundles dashboard'))) < deep.split('\n').findIndex((l) => l.includes('later-pkg')), 'the section body follows the head');

// The audit over a fixture tree: both sites are killed alone, and each restore passes.
async function auditFixture(appSource, assertion) {
  const root = mkdtempSync(join(tmpdir(), 'alate-gate-audit-fixture-'));
  try {
    mkdirSync(join(root, 'web'), { recursive: true });
    writeFileSync(join(root, 'web', 'app.js'), appSource);
    writeFileSync(join(root, 'server.test.mjs'), testSource(assertion));
    const lines = [];
    const result = await runAudit({ root, log: (m) => lines.push(m) });
    return { result, lines };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Blocker 5's contract: the sites are separate audits, so one paired removal can never
// stand in for two pins.
const both = await auditFixture(APP_A, "assert.equal(mod.count(), 2, 'both gates registered');");
assert.equal(both.result.ok, true, 'the intact fixture audits clean');
assert.equal(both.result.results.length, 2, 'one audit per site');
assert.ok(both.result.results.every((r) => r.killed && r.restoredOk), 'every site is killed alone and every restore passes');
assert.ok(both.lines.some((l) => l.includes("site 1 <gateControl('a');> stripped exit=") && l.includes('killed')), 'the evidence line names site 1 and its kill');
assert.ok(both.lines.some((l) => l.includes("site 2 <gateControl('b');> stripped exit=") && l.includes('killed')), 'the evidence line names site 2 and its kill');
assert.ok(both.lines.filter((l) => l.includes('restored exit=0 pass')).length === 2, 'the evidence records a passing run after every restore');
assert.ok(both.lines.some((l) => l.includes('2/2 gate sites pinned')), 'the summary counts every site');

// Blocker 4's contract: a site the harness does not observe is not a pin; the audit
// names it and fails instead of letting a claim stand in for the run.
await assert.rejects(
  () => auditFixture(APP_A, "assert.equal(mod.first(), 'a', 'the harness observes only the first gate');"),
  /1 of 2 gate sites are not proven: gateControl\('b'\);/,
  'the unpinned site is named in the refusal',
);

// A harness that fails on the intact app.js is a harness bug, never a pin finding.
await assert.rejects(
  () => auditFixture(APP_A, "assert.equal(mod.count(), 3, 'wrong expectation');"),
  /harness fails on the intact/,
  'the intact failure refuses before any strip',
);

// A strip that breaks the syntax fails loudly instead of counting a false kill.
await assert.rejects(
  () => auditFixture(APP_SYNTAX, "assert.equal(mod.count(), 2, 'both gates registered');"),
  /does not parse/,
  'the syntax guard refuses the multi-line site',
);

console.log('gate-pin-audit.test.mjs ok');
