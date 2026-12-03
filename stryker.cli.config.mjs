import { tmpdir } from "node:os";
import { join } from "node:path";

// Mutation gate for the provisioning CLIs: `npm run test:mutation` runs this config after
// stryker.config.mjs. It mutates lib/data.mjs, the five CLI scripts, and the
// lib/bundles.mjs, lib/worker-lists.mjs and lib/env-proxy.mjs libs with the CLI
// self-checks and server.test.mjs as the runner, so the security gates that live outside
// the server (ruleProblems, redactSecrets, safeRel, checkDestination, forTarget, the
// CONFIG origin gate, the hidden-character scan) are mutated like the server half,
// together with the bundles, worker-list and env-proxy logic the range after the
// 2026-11-07 measurement added. server.test.mjs runs here because it statically reaches
// lib/data.mjs and lib/bundles.mjs and reaches lib/worker-lists.mjs through the
// dashboard import closure and lib/env-proxy.mjs through the spawned server; those
// mutants must face it, and the reach probe in scripts/mutant-run.test.mjs pins that:
// every chain test that reaches a mutated file must sit in this command.
// ponytail: the command is scripts/mutant-run.mjs, which runs only the test files that
// reach the mutated file first and the rest after, so every mutant still faces the whole
// chain. coverageAnalysis stays "off": the CLI suites exercise the scripts through
// spawned child processes, whose coverage no in-process hook can see, so per-test
// analysis cannot work here (the tap-runner keys coverage per test file; the native
// node:test runner is an unmerged PR). Upgrade path: a real test-runner integration.
export default {
  testRunner: "command",
  commandRunner: {
    command:
      // The chain mirrors npm test's script-exercising section in npm test order: the
      // 2026-11-29 growth pulled the dependency and script gates into stage 1, and the
      // four install-user-* files after install-user.test.mjs are ALAT-260's
      // survivor-kill suites — behavior probes for the install-user.mjs gate surfaces,
      // each probe proven to fail on its spliced mutants.
      "node scripts/mutant-run.mjs zero-deps.test.mjs license-gate.test.mjs sync.test.mjs install-user.test.mjs install-user-gates.test.mjs install-user-scan.test.mjs install-user-flows.test.mjs install-user-layers.test.mjs sync-user.test.mjs sync-projects.test.mjs install-projects.test.mjs lib/bundles.test.mjs lib/canonical.test.mjs install-bundles.test.mjs canonical-form.test.mjs architecture.test.mjs clone.test.mjs skills/create-data-repo/scan-secrets.test.mjs lib/env-proxy.test.mjs server.test.mjs",
  },
  coverageAnalysis: "off",
  // TypeScript 7 (the native port, since f8cc3ec) no longer exports
  // ts.parseConfigFileTextToJson. Stryker 10.1.1's TSConfigPreprocessor calls that
  // function when tsconfig.json is in the sandbox, and the TypeError killed every
  // run about three seconds in. Point tsconfigFile at a path that does not exist:
  // the preprocessor then finds no file in the sandbox and skips the TypeScript parse.
  tsconfigFile: ".no-tsconfig.json",
  // Separate cache and sandbox from stryker.config.mjs: a different mutate set, and the
  // two runs may execute concurrently.
  incremental: true,
  incrementalFile: "stryker-incremental-cli.json",
  // Stored results predate any suite or mutate-set growth: a mutant judged a survivor
  // before new tests landed is served stale. Delete this file after growing the runner
  // chain or the mutate set (as the 2026-11-29 growth did) before the next run.
  tempDirName: join(tmpdir(), "alate-stryker-cli"),
  // Eight workers, measured 2026-11-29: twenty workers on 24 cores stretched every
  // chain run about three-fold (mutant chains spawn children, and survivors never exit
  // early, so they pay the whole stretch), and the set ran 1.9 mutants per minute
  // against 4.5 per minute at eight workers. Fewer busy workers run faster here.
  concurrency: 8,
  // Budget per run = timeoutMS + timeoutFactor x dry-run net time. The CLI suites spawn
  // script processes and the scanner stub, so the 5 s default is too tight.
  // The factor is 4, not 2: on a shared box a load spike can stretch a chain run
  // several-fold, and a stretched run must fail its own assertions, not time out —
  // a timeout verdict for a merely slow mutant is a false kill.
  timeoutMS: 20000,
  timeoutFactor: 4,
  // The dry run itself gets this ceiling (default 5 minutes): the CLI chain grew to the
  // 16 behavior tests the reach probe pins (measured 6m04s on a loaded box,
  // 2026-11-29), and a several-fold load stretch puts that past the default and past
  // the old ceiling, so the calibration run must not inherit a tighter one.
  dryRunTimeoutMinutes: 15,
  mutate: ["lib/data.mjs", "sync.mjs", "install-user.mjs", "sync-user.mjs", "sync-projects.mjs",
    "install-projects.mjs", "lib/bundles.mjs", "lib/worker-lists.mjs", "lib/env-proxy.mjs"],
  reporters: ["clear-text", "progress"],
  // The break threshold holds the score of a green gate: 76. The 2026-11-07 full-set
  // quiet measurement scored 74.35 — the earlier 76.86 came from runs whose workers
  // shared one TMPDIR and did not cover this full mutate set — and the survivor-kill
  // tests added the same day restore the score over this break: 198 of the 228
  // measured survivors in the targeted clusters verify killed per mutant against the
  // chain, projecting the score to about 81. The 2026-11-29 growth added install-projects,
  // lib/bundles, lib/worker-lists and lib/env-proxy to the mutate set and nine chain
  // tests to the runner ahead of ALAT-260's kill tests, so the gate scores below this
  // break until those land; the growth must not be reverted to get a run green. The 30 still-alive targets are
  // equivalent: utf8→'' readFileSync (Buffer/string JSON.parse equivalence), [] glob
  // fallbacks no rule name can match, typeof-pin guards shadowed by their truthiness
  // check, the write-once docStarted state, end-of-line disjunct arms that carry no
  // state, `$` anchors behind greedy prefixes, quote close/reopen converging with ''
  // escapes, yamlScalar trims shadowed by SECRET_KEY greed, the layer scan guard on an
  // empty skill list, and existsSync/spawn-stdio literals that do not change
  // behavior. Raise it when the score rises; never lower it or shrink the mutate set.
  // Remaining survivors in the gates (ruleProblems, redactSecrets, safeRel,
  // checkDestination, forTarget, the CONFIG origin gate, the hidden-character scan),
  // each justified:
  // - forTarget: the emptied catch falls through to the same `{ bytes, notes: [] }`
  //   return; split('') empties are absorbed by findIndex/posix.join; the roots set
  //   holds dot-dirs, so parts[0] (a drive segment) never matches and `i < 0` == `i <= 0`;
  //   a non-mcp rel or a null/plain doc re-serializes to the captured bytes; `??` equals
  //   `&&` on boolean operands; `Object.values` always exists; the surviving typeof shape
  //   walks primitive entries without pushing anything; non-object env yields no
  //   WIN_PATH-matching entries; the `?? ''` default cannot match WIN_ONLY_COMMAND;
  //   `added` is read only as truthiness.
  // - assertSourceInside: `||` to `??` on all-boolean operands is equivalent, and the
  //   `rel === ''` disjunct is absorbed by the escape clause.
  // - descriptionText: 307:24 (drop the split's leading empty element) and 308:11 (skip
  //   only exact-empty lines) mask each other and are absorbed by the final trim; a `$`
  //   anchor is redundant behind a greedy `.*`; the trim at 321:10 is a no-op after the
  //   comment strip; quote-escape regex mutants differ only on backslash-escaped quotes
  //   no rule fixture carries.
  // - cloneData/cloneCommand: the token env differs only with an empty GH_TOKEN or both
  //   vars set, and the token never reaches argv or stderr; the mkdtemp prefix and
  //   rmSync `force` flags are unobserved (cleanup is keyed on the mkdtemp handle, and
  //   the target was just created); empty stdio entries coerce to 'pipe'; every reachable
  //   git failure prints a non-whitespace fatal, so the empty-stderr shapes are dead.
  // - CONFIG origin gate: the flipped guards at 250:19/250:27 diverge only on env-ref
  //   values with indented continuations, which the fail-closed yamlProblems gate refuses
  //   before the scan runs; every captured rel starts with '.', so 258:30's anchor is
  //   absorbed; the unprefixed branch at 261:19 is reachable only from data.mjs's
  //   outside-root error, whose path never contains '~/'.
  // resolveDataDir/parseDataSpec survivors (lines 270-291) are outside the named gates.
  thresholds: { high: 80, low: 60, break: 76 },
};
