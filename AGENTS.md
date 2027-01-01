# alate

Generic provisioning tool for omp agent setups: it reads all content from an
external data repo and installs it. **No personal data lives in this repo** —
rules, user-layer snapshots, and project snapshots come from the data repo.
The data repo lives beside this checkout (`../agent-data`) by default; override
with `--data`. `examples/data` is a neutral fixture used by tests and CI.

## Layout

- `lib/data.mjs`: shared data-repo plumbing (`resolveDataDir`, `cleanupData`, arg parsing).
- `sync.mjs`: install the data repo's rules into omp's rules dir.
- `install-user.mjs`: restore the data repo's `user/` snapshot onto this machine. Before any write it scans every skill snapshot (`skills/`, `managed-skills/`) with the pinned SkillSpector build (`--no-llm --fail-on-findings --use-shipped-baseline --show-suppressed --format json`, static only; the snapshot's shipped `.skillspector-baseline.yaml` may accept LOW and MEDIUM findings, and each accepted finding of another severity needs an entry in a review file outside the skill folders — `<data repo>/skillspector-reviews.json`, or `shipped/skillspector-reviews.json` for the vendored skills — else the skill is rejected with rule `unreviewed baseline acceptance`; an invalid review file refuses the run; contract in `specs/skillspector-reviewed-acceptances.md`); findings and scan errors reject that one skill, and a scanner that cannot run at all aborts the run with a non-zero exit and leaves the home untouched. The scans run in parallel (at most `min(8, availableParallelism())` child processes, reports buffered per scan) and re-scan only what changed: each skill folder's content hash, the scanner pin and probed version, the scan arguments, and the skill's review entry keys key a passed verdict in `<home>/.alate/skillspector-pass.json` (written atomically; a rejection is never cached). A snapshot entry `user/alate` (any case) refuses the run before any scan or write: it would land in `~/.alate`, which holds that cache and the install record. The scanner needs Python 3.12+ where it runs: the server image carries the pinned build (`Dockerfile`, `SKILLSPECTOR_REF` — the test suite checks that it matches the script's pin), and a host that runs the script outside the image installs it by hand (pin and bootstrap command live in the script).
- `sync-user.mjs`: capture this machine's omp user layer into the data repo.
- `sync-projects.mjs`: refresh project agent-context snapshots into the data repo.
- `install-projects.mjs` (+ `install-projects.test.mjs`): install the per-project snapshot files that `projects/projects.json` lists into the workspace project checkouts (`--root <workspaceDir>`; the server passes it from the `projectsRoot` config value, else a path source's parent folder). The snapshot wins over a changed machine copy; every write is logged; shares the capture baseline record (`<workspace-root>/.alate/captured-projects.json`) and its key format with `sync-projects.mjs`; contract in `specs/install-projects.md`.
- `scripts/mutant-run.mjs` (+ `mutant-run.test.mjs`): per-file test selection for both Stryker configs' command runner: stage 1 runs the chain files that reach the mutated file, stage 2 runs the rest, so each mutant still faces the whole chain. A map miss runs the whole chain: slower, never wrong. The self-check's reach probe fails the chain when a chain test reaches a mutated file from outside every runner chain.
- `scripts/mutation-delta.mjs` (+ `mutation-delta.test.mjs`): builds Stryker `--mutate` line-range specs from `git diff -U0 <ref>` (worktree diff) and runs both Stryker configs on only those lines; `npm run test:mutation:delta -- <ref>` is the release-review mutation gate.
- `scripts/gate-pin-audit.mjs` (+ `gate-pin-audit.test.mjs`): the gate-pin audit — derives every `gateControl` site in `web/app.js`, strips each one alone into a temp copy, and runs the trimmed section-81 DOM-shim harness against every copy; each stripped run must fail and each restored run must pass, so every write-gate pin is proven by a command's `audit-evidence` lines instead of a report claim. A site the harness does not observe, a moved section marker, and a copy that does not parse all fail loudly.
- `license-gate.mjs` (+ `license-gate.test.mjs`): license gate over the npm tree; every
  `package-lock.json` entry's `license` field must be an allowlisted SPDX expression.
- `*.test.mjs`: plain-node self-checks, one per script; `zero-deps.test.mjs` is the dependency gate, not tied to a script.
- `home-guard.test.mjs`: brackets the chain. `record` snapshots the real HOME's
  `.alate`, `.agents` and `.omp` before the tests run; the final `check` fails the
  chain when a path or an mtime there changed. A run with no argument is the guard's
  own self-check against fake homes. Chain runs that share one machine set
  `ALATE_HOME_GUARD_SNAPSHOT` to separate snapshot paths. The guard ignores the
  platform's own runtime files (the omp databases, logs, cache, run, debug, the session
  stores under `.omp` — context-mode, `agent/custom-session-files`,
  `snapcompact-savings.jsonl` — the debug tree `.omp/debug` (the `<pid>.ready`
  handshake markers that sibling sessions on a shared home write and remove mid-chain,
  ALAT-442), the cache
  and session stores of the browser profiles under `.omp/browser-profiles` (the
  `Cache`, `Code Cache` and the GPU shader cache trees (`GPUCache`, `GPUPersistentCache`,
  `GrShaderCache`, `ShaderCache`, `GraphiteDawnCache`, `DawnGraphiteCache`,
  `DawnWebGPUCache`) plus the
  `Cookies` and `History` stores with their `-wal` and `-journal` files; the rest of
  each profile stays watched), the agent
  blob cache `agent/blobs`, the plugin download cache `plugins/cache`, and plugin
  dependencies under `plugins/node_modules` (other paths under `plugins/` stay watched),
  the live worker's `memories` store and its memory backend store `agent/memories`, and its
  hindsight outbox `agent/hindsight-outbox` (under `.omp` and, through the layer ignore
  set, under each layer's `.omp`), `oauth`,
  `install-id`, `marketplaces.json` and `natives` files, the live worker's
  `.omp/autoqa.db` runtime database with its `-wal` and `-journal` files, the alate rules
  install record `.omp/agent/rules/.alate-installed.json` (a sibling session's `sync.mjs`
  run rewrites it mid-chain; the rule files beside it stay watched), the live worker's layer
  runtime under `.alate/layers/<id>/.omp` (the same ignore set as `.omp`, plus the
  layer's `puppeteer` browser-tooling install; the layer's other files stay watched),
  and the two bookkeeping files under `.alate`): a live worker writes them during any chain.
  A directory mtime diff is dropped when no checked direct child has a diff of its own:
  the memory backend can create `agent/memories` mid-chain, which moves the `agent`
  mtime alone. A checked child diff keeps the parent mtime diff.
  ALAT-195's merge turn lost a 191.03s chain run to platform seed mtime changes under `plugins/node_modules/.bin`.
  The `/etc/ottr/seed-failed` and `/etc/ottr/restart-wait` records identified the seed as the writer.
  Ignore names pinned against the predicate (.omp): logs cache run debug context-mode agent/custom-session-files snapcompact-savings.jsonl agent/blobs agent/memories agent/hindsight-outbox browser-profiles plugins/cache plugins/node_modules memories oauth install-id marketplaces.json natives autoqa.db agent/rules/.alate-installed.json agent/<name>.db
  Ignore names pinned against the predicate (layer extras): puppeteer
- `web/index.html`/`style.css`/`app.js`/`diff.mjs`: the dashboard's static assets (Galley Proof world, see `DESIGN.md`; `diff.mjs` is the editor's line diff for proof marks; `manifest.webmanifest`, `sw.js`, and `icons/` make the dashboard installable as a PWA — `sw.js` is a network-first offline shell, and its precache list mirrors the static table in `server.ts`), and `web/dashboard.mjs` its inventory and file-edit logic, served by `server.ts` on the same loopback port as the provisioning API; the dashboard's self-check lives in `server.test.mjs`.
- `server.ts` (+ `server.test.mjs`): long-running loopback provisioning server (key-authenticated provision API, server-side config, periodic data-repo update checks), built on Fastify and run via `node server.ts` type stripping — no build step; it also serves the dashboard UI, its inventory API (`GET /api/state`, `POST /api/import`) and its file editor API (`GET /api/files`, `GET`/`PUT`/`DELETE /api/file`: snapshot reads plus edits that verify a base hash, commit and push) with `--db <file>` (SQLite snapshot of source files and inventory, default `alate.db` beside the config file) and `--data <dir>` (import at startup) flags; `server.test.mjs` is its self-check.
- `package.json` + `package-lock.json` + `tsconfig.json`: the only manifest, lockfile, and TS config; `dependencies` holds the server's runtime deps (`fastify`) and the two self-hosted dashboard fonts (`@fontsource-variable/source-serif-4`, `@fontsource-variable/jetbrains-mono`, served as woff2 from `/fonts/`), `devDependencies` the tooling (`typescript`, `@types/node`, `@stryker-mutator/core`). Everything else stays plain node with no third-party imports.
- `stryker.config.mjs`: mutation testing config for the server half (`server.ts`, `web/dashboard.mjs`, `lib/updates.mjs`, `lib/server-worker.mjs`, `web/diff.mjs`), run via `npm run test:mutation`.
- `stryker.cli.config.mjs`: second mutation config chained by `npm run test:mutation`; mutates `lib/data.mjs`, the five CLI scripts, and the `lib/bundles.mjs`, `lib/worker-lists.mjs`, `lib/env-proxy.mjs` libs with the CLI test files and `server.test.mjs` as the runner.
- `examples/data/`: starter data repo and CI fixture.
- `compose.yaml`: Docker Compose for the prepared run path (service `alate`, `ghcr.io/ottr-ai/alate:latest`, `state` and `home` volumes).
- `.github/workflows/install.yml`: installs from `examples/data` on a fresh runner; `.github/workflows/sync.yml` runs the self-checks; `.github/workflows/release.yml` pushes the Docker image to ghcr.io on each GitHub release.

## Commands

Every script needs a data repo, passed with `--data <dir>` (`examples/data`
works for a dry run).
- "Verified" means this exact chain passes from the repo root (the same chain
  `.github/workflows/sync.yml` runs):
  `npm ci && npm audit --omit=dev --audit-level=low && node license-gate.mjs && node zero-deps.test.mjs && node license-gate.test.mjs && node crlf.test.mjs && node home-guard.test.mjs && node home-guard.test.mjs record && node sync.mjs "$(mktemp -d)" --data examples/data && node sync.test.mjs && node install-user.test.mjs && node install-user-gates.test.mjs && node install-user-scan.test.mjs && node install-user-flows.test.mjs && node install-user-layers.test.mjs && node sync-user.test.mjs && node sync-projects.test.mjs && node install-projects.test.mjs && node lib/bundles.test.mjs && node lib/canonical.test.mjs && node install-bundles.test.mjs && node canonical-form.test.mjs && node architecture.test.mjs && node clone.test.mjs && node skills/create-data-repo/scan-secrets.test.mjs && node scripts/mutant-run.test.mjs && node scripts/mutation-delta.test.mjs && node scripts/gate-pin-audit.test.mjs && node scripts/gate-pin-audit.mjs && npx tsc --noEmit && node lib/env-proxy.test.mjs && node server.test.mjs && node home-guard.test.mjs check`
  The smoke sync passes a throwaway target dir, so the chain never writes the example rule
  into the rules dir of the home that runs it. Each install or sync child in the
  self-checks gets HOME and USERPROFILE of a scratch dir beside the fixtures, and the
  suite drops PI_CODING_AGENT_DIR from the child env. A dropped `--home` or target — the
  mutant class of the 2026-11-06 incident — writes into the sandbox and fails a test, not
  the machine home.
  `npm run test:mutation` is the StrykerJS mutation gate for server and CLI
  logic changes (it runs both mutation configs). It is slow, so it is not
  part of the fast chain.
  Work turns skip `npm run test:mutation` and say so in their report.
  A work turn also skips `npm run test:mutation:delta`. These two exemptions
  name the mutation gates only. A diff that changes only `.md` files runs the
  standalone tests that read a changed file, and no others. To find them,
  search the `*.test.mjs` files for the file name and for the name of each
  directory above it. A name match runs. For a directory match, read how the
  test uses that directory before the match runs: run the match when that use
  reaches the changed file, and run it when the use is unclear — a recursive
  walk reaches every file, while sync.mjs reads rule Markdown at the data root
  only. It takes no gate slot. The report names the command that proved the
  docs-only diff, and the tests.
  A diff whose non-`.md` changes are only the pin tests that read the changed rule text runs the standalone tests that read the changed files, plus the tree-wide sanity gates `node zero-deps.test.mjs`, `node crlf.test.mjs`, and `node sync.mjs "$(mktemp -d)" --data examples/data`. It takes no gate slot, and CI still runs the full chain after the push. The report names the commands that proved the rule-text diff, and the tests.
  Each other diff runs the full chain as today: Merging changes step 4 runs it
  on the rebased branch before a merge, also when the card acceptance names
  that command, and the report then names the replaced acceptance line. CI
  still runs the full chain for each push. When a card names surviving
  mutants, prove
  each kill with a targeted run: apply each named mutant to a scratch copy,
  or mutate only the named lines. The new test must fail on the mutant and
  pass on the original code. When a review files a card for surviving
  mutants, the review writes this targeted proof as the acceptance, and the
  card does not require a run of `test:mutation` or `test:mutation:delta`.
  Reviews, architecture work, and gate-restoration cards still run the
  mutation gates.
  Only reviews (the Review button and every release) and explicit architecture
  work run it. Architecture work asks to review the architecture or test
  quality, or uses the codebase-design or ponytail-audit skill.
  `npm run test:mutation:delta -- <ref>` is the release-review mutation gate: it runs both Stryker
  configs with `--mutate` set to the line ranges that `git diff -U0 <ref>` shows as changed (worktree
  diff; ranges are 1-based and inclusive). The release-review prompt passes two refs,
  `npm run test:mutation:delta -- <base> <head>`: the script refuses (exit 2) a second ref that does
  not resolve to HEAD, and with `<head> = HEAD` it diffs `<base>` against the worktree as in the
  one-ref form. The diff forces the `a/` and `b/` prefixes and overrides `diff.noprefix` and
  `diff.mnemonicPrefix`, so a reviewer's git config cannot change the parsed keys. The server
  config runs first, then the CLI config; the gate
  runs the second config even when the first failed, so one run collects the findings of both halves. A
  config whose mutate set holds no changed line since the ref is skipped with a printed notice. A run
  fails when the changed lines' mutation score sits below that config's break threshold: that failure is
  the finding. A delta run passes a fresh `--incrementalFile` in a temporary
  directory and deletes that directory after the run. A prior full run's incremental
  file then cannot add mutants outside the changed lines into the result, so the
  score stays the changed lines' score.
  Measured wall time, proof range `ae2a7ac` (server.ts +41/-14, 70 mutants; the CLI config had no
  changed lines in its mutate set and skips in that case): the 2026-12-24 proof run spent 4m14s on the
  dry run and tested 46 of 70 mutants in the next 13.8 minutes (11 survived at that cut), then hit the
  release turn's 20-minute slot cap. From that pace the full proof range projects to about 26 minutes;
  the projection is unmeasured. A delta over the full v0.4.0 release range (+6650/-733 lines in the
  mutate sets) is unmeasured and exceeds a release turn: budget near the full-gate times above.
  A gate-restoration card states the measured score, the target, and the kill gap. The turn confirms the target with the user before the first full batch run.
  Run one full foreground `npx stryker run` for each batch of survivor clusters (a full server run takes about 4 h). The final acceptance run covers the whole tree.
  - A Stryker gate run never runs as a background job. Start it as one
    foreground bash call, redirect its output to a log file, and block until
    the run exits. When the turn cannot hold the run, report needs_you with
    the log path instead of ending the turn. The server config takes about
    4 h for a full run. For CLI runs, the review run measured 92,126 s
    (25.6 h) wall on a shared 24-core host, and the green run took about
    20 h.
  `thresholds.break` never goes above 90. A measured score above 90 may be set to 90.
  Reviews additionally run the property deep tier once, as a source of findings, never
  as a gate (the gate tier runs inside the chain above at the fixed seed 42, 200 runs):
  `PROP_RUNS=20000 node server.test.mjs && PROP_RUNS=20000 node sync-projects.test.mjs && PROP_RUNS=20000 node sync-user.test.mjs && PROP_RUNS=20000 node clone.test.mjs && PROP_RUNS=20000 node zero-deps.test.mjs && PROP_RUNS=20000 node license-gate.test.mjs && PROP_RUNS=20000 node scripts/mutation-delta.test.mjs`.
  A failure there becomes a finding with the seed and the failing input; triage decides whether the code or the property is wrong.
- A new test file joins `npm test`, the verified chain above, and `.github/workflows/sync.yml` in the commit that adds it. A test file that no chain entry runs is not verification.
- Every mutant declared equivalent in a stryker config comment must cite its proof: a command with its output, or a pinned example input. Prose alone is not a proof.
- When a change gates a credential by host, enumerate every route that sends it (clone auth header, API bearer, periodic checks, subagent jobs) and every host state it can meet (unset, configured GitHub host, foreign host, per-repo spec host, failed or refused import), and ship a fail-before test for each route and state in the first commit.
- If a gate fails only sometimes on the same tree, suspect residue from sibling omp sessions on this machine (for example a `home-guard.test.mjs check` mtime line or a `/tmp` dir that the `server.test.mjs` leak watcher flags). Read the tracker grievance rows for the failure time. Check the owner of the flagged `/tmp` path. Run `file` on the flagged path. After you identify the writer, flag the finding as out of scope. Do not classify with repeated HEAD baseline runs.
- A containment fix ships its attack-move tests in the first commit. List the moves that keep the pinned property: a move keeps the inode, a symlink swap keeps the path, a planted name keeps the path. Give each move a test that fails before the fix.

## Releases and versions

This repo has none: no tags, no changelog, no release script (the single
`package.json` is private and unversioned — it exists only to pin the
provisioning server's dependencies). Release notes come from commit messages
when a person cuts a release. The pinned omp version in
`.github/workflows/install.yml` changes through an ordinary commit.

## Commits

One-line conventional `type: summary`, matching the existing log: `sync:`,
`test:`, `ci:`, `docs:`, `fix:`, `chore:`. No changelog entries and no
version bumps; release notes come from commit messages when a person cuts a
release.

## Acceptance decisions

- Before implementation, enumerate every acceptance decision that only the user can settle (a proof route, a pin source, a policy exception), probe each against the reachable environment, and ask the unsettled ones in one ask round. Ask for an approval only after the evidence it names exists (ALAT-175: five needs_you rounds, $11.01). A finding whose text defers a refusal or gate-widening decision to the implementer, and a card whose clauses conflict about whether a change is allowed, are also acceptance decisions only the user can settle: ask both before the first implementation commit (ALAT-430: about 2.6 h of turn compute built the deferred alias refusal with zero ask calls before the operator removed it).
- The ask round that settles whether to build carries every fact that can flip the answer, and the mechanism alternatives that the facts imply. The facts are the exposure paths, the live instances, and the probe's recommendation. When the probed surface holds no live instance of the target artifact, the round recommends the minimal fail-closed mechanism over a content-inspecting gate. The minimal mechanism refuses the artifact by name and location alone, and never reads its content. Evidence: ALAT-303 turns 1-3 and send-back rounds 1-3.
- A task that bumps a provisioned pin (a plugin, package, or tool version) takes the current pin from the agent-data snapshot pin files — for plugins `user/omp/plugins/package.json`, `user/omp/plugins/bun.lock`, and `user/omp/plugins/omp-plugins.lock.json` — never from a home copy. When the snapshot already holds the target version, the work turn reports the goal already met with that evidence and lists any stale home copy (for example /root/.omp/plugins) as a note, because the snapshot wins at the next provision.

## Ready reports

- Before a ready report, check the diff against every clause of the card and every clause of any steer reply, one clause at a time. The card clauses are the clauses of the Acceptance section and every requirement clause in the Change steps. A Change step can hold a requirement that no acceptance clause repeats: ALAT-272's step said "Keep the file mode", and turn 1 dropped the existing `chmodSync`. Also check the diff against every set that the card's steps name, one element at a time. A step can name a set that no acceptance clause enumerates. List each clause with its evidence in the report.
- When a first commit changes how a match prefix or any string-prefix matcher is built, it pins both boundary directions in that commit with fail-before tests: a row at or below the path matches, and a sibling name that only starts with the path's text does not match (ALAT-409: the first commit dropped the trailing '/' from the boot-purge guard-dir prefix and purged sibling rows while the chain stayed green).
- A ready report states every deviation from the card or steer text, with the reason. The implementation ships the mechanism the card or steer names unless the ready report gives that reason. When a card's Fix text grades two mechanisms (minimal and preferred, for example a 'Better:' clause), ship the preferred one in the first commit. An acceptance section that names fewer cases does not permit the minimal mechanism.
- A first commit adds no guard, helper, or mechanism that no clause of the card or steer names. Leave it out, or ask the user before the first commit, and state the choice in the ready report.
- Mirror-the-pattern clause: when a Change text names an existing pin pattern to mirror, the first commit ships that pattern as plain fixtures — the section-scoped lookup, the content-proven anchor with raw-byte compare, the moved-position and byte-drift regressions, and the byte-equal acceptance grep that the precedent cases hold — and adds no helper, scan, or guard that no clause names; the anchor compares the complete bullet line byte-for-byte, and a prefix match such as startsWith is not content-proven because an earlier bullet sharing the prefix can carry the pin; the refusal regression runs the same section-scoped selection as the pin it guards — a refusal wired to its own lookup copy passes beside a weak pin; harden a fragile pin with more fixtures, never with new machinery.
- When a change touches a failure path, test each point where the failure can fire in the first commit. One fixture covers one point. A fetch timeout fires at connect, at the response headers, and at the body read (ALAT-103, ALAT-113, ALAT-131). When a change keeps, restores, or resurrects state that a deletion or cleanup loop would otherwise remove, derive the kept set from the durable record, not from a walk of the new source tree (ALAT-178). Test each disagreement class between the record and each source tree (changed, dropped, added) in the first commit.
- When a change couples process lifetimes — an owner or watcher and the process it keeps alive — enumerate every interleaving where the kill can land: before the child spawns, after the spawn and before the owner arms, after the arm, and at teardown. Give each interleaving a red-before test that injects a pause at that point and sends the kill there. Never fix one interleaving per returned round (ALAT-219: five pre-merge send-backs, about 115 minutes).
- When a change guards an async path — a poll tick, a deferred render — against user input or state that an await can change, enumerate every checkpoint of that path before and after each await, guard every checkpoint through one shared fail-safe predicate, and give each checkpoint and each guarded state (a chosen value, an open confirm, an unsubmitted draft field, keyboard focus) a fail-before test in the first commit.
- Prove refusal, gating, and portability paths by injection, not by the turn environment. A new test must not gate on root, on one test runner, on one OS, on the checkout's clone depth, or on the turn's host state. Verify a test that pins git-ref resolution in a depth-1 clone too (ALAT-338 fix 474498c ran full and depth-1 clones). Inject the probe (the access function, the fetch, the git shim) so the proof runs in the CI chain. ALAT-212 needed three send-backs for a root-only test, a runner-bound refusal proof, and a Windows-bound shim. ALAT-105 lesson 1 lists the root variant of the same class. A fixture URL that no rewrite covers must not leave a test step resolving a real name or opening a real connection: rewrite every fixture host to a dead local target (a `127.0.0.1` port with no listener, or a nonexistent `file://` path) — ALAT-227's send-back caught the network variant when its foreign-host import fixture reached the real `acme.ghe.com`.
- When a fix manages processes or other resources on a platform that the turn environment cannot run (Windows from the Linux worker), enumerate the unprovable classes before the first implementation: orphaned descendants after an ancestor exits, reused PIDs, and inherited streams. Signal only the processes that the platform API proves. Detach from the rest. Ship one shim test for each class in the first commit. ALAT-225 needed three send-backs for one blocker class: SIGTERM through `child.kill()` that no Windows run proved, then a CIM `ParentProcessId` walk that cannot reach B in P→A→B after P and A exit. The final fix (3d4089b) detached from the provision streams instead of signalling unprovable PIDs. Fix turns 3, 6, and 10 cost about 1.2 h.
- When a change replaces a bounded synchronous child-process call with an async spawn, list what the old primitive guaranteed (the deadline bounds the whole call until the answer, the pipes close at the bound, every caller's cap and platform path keeps its behavior) and give each guarantee a fail-before test in the first commit (ALAT-346: the process-group kill landed while a hook that held git's stderr kept the call open past the deadline, 444 ms base vs 12052 ms branch).
- When an acceptance clause covers a merge order, a mode difference, or a key that another module also normalizes, test the clause's edge forms (a missing list file, a duplicate name with different case, the precedence direction) and name the pinning test as the clause's evidence in the ready report.
- If the card lists a closed set, implement and test every element in the first commit. A closed set is a listed group of item kinds, entry paths, or states. Each element's test drives the payload shape that its real caller sends. A test that hand-builds the payload proves only one half. A refuse check keys on the whole entity (for a bundle folder, any list file), never on one representative file. Name the per-element evidence in the ready report.
  Before the ready report, delete each listed element from the code list in turn. Run the focused test that pins the element. Confirm that the test fails. Revert the edit. A suite that stays green with an element deleted proves that element is unpinned.
- When a card's approved exception relaxes a fail-closed gate, ship the exception as one conjunction of every scope dimension the approval names (phase, analyzer or shape, path or file class, record contents), reject the entry when any one dimension alone is violated, and give each dimension-varied-alone shape a fail-before fixture in the first commit.
- A clause that reports offenders in the plural ("name each offender") ships a red fixture with at least two offenders, because a single-offender fixture cannot tell a validator that stops at the first offender from one that aggregates all of them.
- A chain-green claim in a ready report binds every gate chain the report cites. The chains include the verified-chain command copied verbatim from Commands, a Stryker runner chain via `scripts/mutant-run.mjs`, and any other multi-command gate chain. One claimed green run cites one observed run that shows the exact command verbatim and its completion marker or exit status. A claim about any other tool run in a ready report uses the same citation form: the exact command verbatim and its completion marker or exit status, quoted in the report. A log path outside the report is not a citation. A ready report that skips a gate because a rule allows it quotes that rule's sentence in the report. A reassembled command that drops any chain entry makes the claim false. A chain run piped through `tail`, `grep`, or any other filter does not carry the chain's exit status. A pipeline's exit status is its last stage's, so a ready report that needs a command's exit status runs the command unpiped or redirects its full output to a log file and cites the log's completion line, and quoting a piped command without its pipe makes the claim false. Append `&& echo VERBATIM-CHAIN-GREEN` to the exact chain command and cite the marker line as the claim's evidence. A run that fails mid-chain is never counted as a green run, even when a later run of the same chain passes.
- When a change adds or moves a check that more than one code path performs, put the card's rule before any mode branch. Give each entry path a fail-before test in the first commit.
- When a fix lands a result note or another message on 'the view the visitor is on', enumerate every surface the action can fire from (section status slot, press bar, sheet head) and every view class the visitor can reach while the action runs, and give each surface a fail-before test in the first commit; the Overview's data-note-slot is not a universal carrier (ALAT-369: the Overview-only fix regressed the file-view press bar and left the stale-note path on Updates and Settings).
- When a change adds, moves, or legalizes a rule or source shape for a tree, enumerate every reader of that tree (for bundles mode: `readBundleFolder` in `lib/bundles.mjs`, the install validation walk in `install-user.mjs`, and the effective-lists merge in `web/dashboard.mjs`) and give each reader a fail-before test in the first commit.
- A ready report states the exact observed result of each red-before check: the command, and each new test's fail or pass. It names any new test that passes before the fix, with the reason the test still pins the behavior.
- A red-before proof for a server.test.mjs change runs only the touched tests (`node --test --test-name-pattern '<pattern>' server.test.mjs`), never the whole file. The pattern scopes only tests that node:test registers, and server.test.mjs registers none today and has no filter env, so prove red on it with a scratch copy of the file trimmed to the touched sub-case until its sections become named tests. The file's other sub-cases (wall-clock probes, network lookups) flake under sibling load, and a full run costs 13 to 24 minutes (ALAT-223). Cap any load-wait loop at about 5 minutes, then run anyway. This extends ALAT-105 lesson 2 (run the touched test file standalone before the chain) from file level to test level.
- When a change classifies scanner, model, or ledger reports for a gate, list in the ready report every report shape that must still reject — a flag without its diagnostic line, an unknown phase or reason code, a report that carries both verdict classes, a degraded re-scan — and name each shape's fail-before test.
- When the card names a set of inputs by a rule about what a consumer reads or walks (dependency specs, workspace globs, remapped paths), enumerate that consumer's full resolution semantics and give each derived input class a fail-before test in the first commit; a rule-named set is not a closed set. A counter or diff that the card defines over a previous record (lost or kept skills, changed files, removed entries) is a rule-named set. Derive its identities from every source that the previous record can hold, never by extending a prefix list. Give each timing point where the count can be taken, including every failure exit, a fail-before test in the first commit.
- A gate that prints diagnostics about content it scans validates that content first, and its regression test asserts value secrecy: quote only the key and the offending lines, never the value.
- A gate that hunts a pattern in raw bytes runs before every normalizing transform (for example toStoredForm) in every caller path, with a fail-before test per path.
- A ready report that cites timing or window values from a flake-prone test (min and max, durations, delays) cites values that the test itself prints at the assertion point (its ok-line or a harness EVIDENCE line), and a value that the turn computes after the run is not evidence (ALAT-286's post-hoc control-window timing claims drew a send-back, fix turn 1174.72 s).
- A change that adds a tolerance, outlier allowance, or retry window to a flaky timing check states in its first commit every failure shape that the tolerance must still reject, and the quantity that separates each shape from the tolerated noise. When no single threshold separates the shapes from the noise, the check keys on the separating quantity (an absolute stall floor, a control-derived jitter bound), never on one flat cutoff, and pins each shape with a red-before test. ALAT-289 tuned one outlier threshold through three pre-merge send-backs (about 65 minutes of fix turns) before the two-piece stall ceiling max(controlWorst + bound, 500 ms) replaced it.
- When a change adds a deadline-bounded poll or retry loop to a test, the first commit pins the poll's whole contract, not only its success path: the budget arms where the fetch is authorized, the deadline-met path passes under an injected delay, the deadline-exceeded path fails, and the boundary is pinned at equality with the stall injected per request; a chain-green run alone proves none of these.
- When a card clause asks the ready report to quote a command's output, that quote is one-time acceptance evidence: the report carries the output, the first commit adds no assertion over that output, and permanent enforcement exists only where the card names a test (ALAT-450).
- When the production path behind a flaky timing check exports timing constants (kill graces, hook holds, retry budgets), compose the check's operative bound from those exported constants with the scale and clamp stated, keep a measured control only as printed evidence at the assertion point, and give each window edge a fail-before test; a bound scaled from a measured control is an estimate, not a pinned quantity.
- When a card's Change text quotes content to add verbatim (a rule bullet, a message, a literal string), the first commit copies that content byte-for-byte and pins the full quoted text and the named position with chain-wired tests, and adds no mechanism that no card clause names.
- When a change makes a strict gate tolerant (a retry, a re-measure, an outlier allowance), the unlock mechanism must fail safe for the whole rejection class by construction: derive it from measured evidence integrated over whole observation windows, refuse to unlock when the evidence is missing or unknown, re-verify with the untouched strict verdict, and never unlock on premise flags, point-in-time reads, or the failing samples themselves. Pin every shape the strict verdict must still reject with a refusal test that asserts the refusal outcome (ALAT-284: five send-backs, blocker counts 1 to 7, fix turns about 2.3 h).
- Before the first full verified-chain run on a branch, run standalone every chain gate that the branch diff feeds: the touched test file, and `zero-deps.test.mjs` and `server.test.mjs` when `server.ts` or lib code changed (`zero-deps.test.mjs` scans the tree's imports, and `server.test.mjs` boots `server.ts`). A change to a Stryker config's mutate list or runner command also feeds `scripts/mutant-run.test.mjs` (its reach probe validates the config's runner chain against the mutate list), so run `node scripts/mutant-run.test.mjs` standalone before the first full verified chain on that branch, together with the bullet's existing gates. Cite each standalone run's result in the ready report before any chain-green claim. ALAT-305 lost two failed full chain runs (453.27 s and 427.53 s): `zero-deps.test.mjs` read the `'/api/import'` string as an import statement, and the `server.test.mjs` boot threw on `resolve(undefined)`.
- When a change adds or moves a guard or re-check into a section that has acquired a limit (a queue counter, a busy flag, a chain slot), the refusal path releases the limit before it answers, and a fail-before test drives the refusal and then proves a later request succeeds (ALAT-322).
- When a change adds a case to a refusal, gate, or allowlist that a doc list already enumerates for a sibling case (for example the whole-run refusal list in README.md naming user/alate), update every such list in the same commit and give the check that pins the list to the code's set a fail-before proof in the first commit.
- A check that pins a document list to a code set asserts set equality in both directions and derives every pinned name from the code's own rules, never from fixed strings in the test (ALAT-442 blockers 3-4: a one-direction substring pin with two fixed names passed the chain and failed the pre-merge check).
- When a card hands a file payload to a card in another board project, the filing turn ships bytes the receiving card can verify, never handoff prose: embed the payload as one archive in the card prompt with its sha256 and the exact unpack command when the archive fits the prompt, or pin the upstream source with a rebuild recipe that reproduces the payload and its sha256 when the archive exceeds the prompt cap. The card's acceptance starts with the unpack or rebuild and the sha256 verify before any gate: a payload held only as handoff prose leaves the receiving branch at its base and fails the pre-merge check, and a local:// path does not reach the receiving session (ALAT-288 send-back 1 blocker 1; AGEN-328 and AGEN-329 pinned the payload as local://archify-agentdata-payload.tar.gz, the destination worker could not read it, and send-back 3 reopened the blocker).

## Merging changes

Integration keeps linear history; never a merge commit.

1. In the card worktree, run `git fetch origin`, then rebase the branch onto
   `origin/main`.
   A worktree rebase over the shared main `.git` can print `packed-refs.lock` Permission denied lines and still succeed: judge the rebase by the resulting branch ref and the ahead/behind counts, and leave the main checkout untouched.
2. Resolve conflicts keeping both intents. If the two intents genuinely cannot
   coexist, stop and ask which wins.
3. Finish all local work before joining the gate-slot queue: fetch origin, rebase onto
   `origin/main`, resolve conflicts, commit, and run the standalone gates that need no slot
   (the standalone-gates bullet under "Acceptance decisions", the ALAT-305 lesson). Call
   `gate_slot` acquire with class `suite` only as the step immediately before the full
   verified-chain run. While holding the queue head, run nothing but the chain. When acquire
   returns the GATE_SLOT_WAIT marker, report needs_you and end the turn without starting
   other work.
   After a provider error ends a turn, treat any gate-slot reservation as lost: the restart calls gate_slot acquire again and reports the GATE_SLOT_WAIT marker only from a reservation that this turn's own acquire holds.
   Evidence: ALAT-331 — turns 2 and 6 joined the queue before the commit and
   parked in GATE_SLOT_WAIT (570.00 s and 497.73 s), and turn 3, the restart, held the head
   about 28 minutes while it did fix work, until the operator stopped it (1652.98 s).
4. Re-run the full verified chain from Commands on the rebased branch; it must pass.
   A diff that changes only `.md` files runs the standalone tests that read a
   changed file, and no others. To find them, search the `*.test.mjs` files for
   the file name and for the name of each directory above it. A name match
   runs. For a directory match, read how the test uses that directory before
   the match runs: run the match when that use reaches the changed file, and
   run it when the use is unclear — a recursive walk reaches every file, while
   sync.mjs reads rule Markdown at the data root only. It takes no gate slot.
   The report names the command that proved the docs-only diff, and the tests.
   A diff whose non-`.md` changes are only the pin tests that read the changed rule text runs the standalone tests that read the changed files, plus the tree-wide sanity gates `node zero-deps.test.mjs`, `node crlf.test.mjs`, and `node sync.mjs "$(mktemp -d)" --data examples/data`. It takes no gate slot, and CI still runs the full chain after the push. The report names the commands that proved the rule-text diff, and the tests.
   Each other diff runs the full chain as today, and CI still runs the full
   chain for each push.
5. Report integrated. Do not run git in the main checkout: after you report
   integrated, the board server fast-forwards `main` to the card branch with its
   own git and pushes it. If the fast-forward fails because `main` moved
   meanwhile, redo step 1 and retry.
6. Never force-push. If a push keeps failing after one rebase-and-retry, stop
   and ask the user.
