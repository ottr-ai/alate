# SkillSpector: a skill baseline cannot accept its own HIGH or CRITICAL findings

## Threat

`install-user.mjs` scans each skill folder with `--use-shipped-baseline`. The scanner then
applies the `.skillspector-baseline.yaml` inside the scanned folder. That file comes from the
same source as the skill: a third-party author ships it, and `sync-user` captures it from the
machine with the rest of the folder. SkillSpector v2.13.0 puts no severity cap on a baseline.
A glob rule `rules: [{id: "*", reason: x}]` suppresses every finding.

Proof (2026-11-15, pinned build v2.13.0): a test skill with three HIGH findings (SC2 `curl | sh`,
PE3 `~/.ssh/id_rsa` read, TM2) exits 1 without a baseline. With the glob baseline above, the same
`scan --no-llm --fail-on-findings --use-shipped-baseline` exits 0 and reports no issues.
`--show-suppressed --format json` lists the five hidden findings.

## Decision

User decision 2026-11-15 on ALAT-142: a cap plus a reviewed allowlist, and the data repo triage
lands before the cap.

- A shipped baseline can still accept LOW and MEDIUM findings.
- A suppressed finding of any other severity (HIGH, CRITICAL, or a severity the gate does not
  know) passes only when a review entry outside the skill folders covers it.

## Review files

Two files hold review entries. Both are optional. A missing file holds no entries.

- `<data repo>/skillspector-reviews.json`: entries for data repo skills. The file is at the data
  repo root, outside `user/`, so `sync-user` never captures it and `install-user` never installs
  it into a home. A skill author cannot ship it.
- `<alate checkout>/shipped/skillspector-reviews.json`: entries for the skills that alate vendors
  under `shipped/ottr/`. Their baselines are alate's own scan records (`lib/shipped.mjs`), and the
  entries change only through an alate commit.

The gate uses the union of both files. Each entry applies to the skill item key that it names, in
any mode and from either file.

Format (version 1):

```json
{
  "version": 1,
  "accepted": [
    {
      "skill": "user/agents/skills/impeccable",
      "rule": "AS1",
      "file": "reference/hooks.md",
      "key": "sha256:<64 lowercase hex>",
      "reason": "Hook documentation names agent config directories; the skill writes none."
    }
  ]
}
```

- `skill`: the skill item key, the same key that the provision results use
  (`user/agents/skills/<name>`, `user/omp/agent/skills/<name>`,
  `user/omp/agent/managed-skills/<name>`).
- `rule`: the finding's rule id (`id` in the scanner JSON).
- `file`: the finding's file, relative to the skill folder (`location.file`).
- `key`: the finding key (next section).
- `reason`: a non-empty review note.

Validation. A file that breaks one of these rules refuses the whole run before any write. The
error names the file path and the first broken rule.

- The file is UTF-8 JSON. The top level is an object with `version` equal to `1` and an
  `accepted` array. No other top-level keys.
- Each entry is an object with exactly the five keys above. Each value is a string.
- `skill` starts with `user/`. It has no empty segment, no `.` or `..` segment, and no backslash.
- `rule` and `file` are not empty. `reason` is not empty after trim.
- `key` matches `^sha256:[0-9a-f]{64}$`.
- One file holds a given (`skill`, `key`) pair only once.

## Finding key

The key binds the rule, the severity, the file, the matched text, and the sha256 of the whole
bytes of the flagged file in the scanned skill folder. A change to any byte of that file makes a
new key, and the finding needs a new review.

The file hash is necessary. The scanner computes `match_fingerprint` from the matched phrase
only, and some rules give a fixed `explanation`. Without the file hash, an author can rewrite a
quoted example (for example the break-ui phrase "ignore previous instructions", reviewed as test
data) as a direct instruction, regenerate the baseline, and keep the old review. Line numbers are
not in the key, because the file hash already covers them.

When the flagged file is not a readable file inside the scanned skill folder (no `file`, a path
that leaves the folder, a missing file), the finding has no key. No entry can cover it, so the
skill is rejected.

### Referenced target

A reference-coverage finding (AE1, "Referenced artifact was not completely inspected") has
`location.file` at the referencing file, for example `SKILL.md`. Its review vouches for the
target in `evidence.target_path`, for example `scripts/board-report.ts`. The pinned build emits
the same `id`, `severity`, `location.file`, `match_fingerprint`, and `explanation` after a change
to the target. Proof (2026-12-21, v2.13.6, ALAT-307): one appended line in
`scripts/board-report.ts` of `check-ottr-board` gives the same fields, and the shipped baseline
still suppresses both AE1 findings.

So when a finding has an `evidence.target_path` key, or its `id` is `AE1`, the key also binds
the target path and the sha256 of the whole bytes of the target. A change to any byte of the
target makes a new key. When the target is not a readable file inside the scanned skill folder
(no `target_path` on an AE1, a path that leaves the folder, a missing file), the finding has no
key. A finding without `evidence.target_path` and with another `id` keeps the six-element key.

JavaScript (the gate; `dir` is the scanned skill folder):

```js
const hash = rel => createHash('sha256').update(readFileSync(resolve(dir, rel))).digest('hex');
const fields = [f.id ?? null, f.severity ?? null, f.location.file, f.match_fingerprint ?? null, f.explanation ?? null, hash(f.location.file)];
const target = f.evidence?.target_path;
if (target !== undefined || f.id === 'AE1') fields.push(target, hash(target));
const key = `sha256:${createHash('sha256').update(JSON.stringify(fields)).digest('hex')}`;
```

Python (for tools that write review files; the same bytes as the gate):

```python
def file_hash(rel):
    return hashlib.sha256(open(os.path.join(skill_dir, rel), 'rb').read()).hexdigest()
fields = [f.get('id'), f.get('severity'), f['location']['file'], f.get('match_fingerprint'), f.get('explanation'), file_hash(f['location']['file'])]
evidence = f.get('evidence') or {}
if 'target_path' in evidence or f.get('id') == 'AE1':
    fields += [evidence['target_path'], file_hash(evidence['target_path'])]
key = 'sha256:' + hashlib.sha256(json.dumps(
    fields, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()
```

`explanation` is part of the key because some findings carry no `match_fingerprint` (LP1 emits
one finding per undeclared capability, and only `explanation` tells them apart).

Every entry written with the version of the key before the file hash (no `content` element)
stops matching, so each review file needs its keys computed again. The bytes did not change, so
the reviews stay valid: compute the new key of each reviewed finding on the same bytes.

Every AE1 entry written before the target binding (ALAT-307) stops matching too. Before you
compute the new key, review the current bytes of the target again: the old key did not bind them.
The verdict cache format moves to `skill-pass-fmt-5`, so a pass recorded under the old key
misses once and rescans.

## Scan contract

- Every scan runs `skillspector scan <dir> --no-llm --fail-on-findings --use-shipped-baseline
  --show-suppressed --format json`. The JSON report goes to stdout. Diagnostics go to stderr.
- Exit 0 or 1 with stdout that parses as a JSON object, with `issues` and `suppressed` arrays
  whose elements are objects, and a `suppressed_count` equal to the `suppressed` length: the
  gate judges the report. Any other result (another exit code, a signal, stdout that is not such
  an object) is a `scan error` rejection of that skill, as before.
- A judged report whose `analysis_completeness.ledger_exceptions` holds an `output_limit`
  entry with `phase: "finding_output"` is a `scan error` rejection, and the gate never
  caches it. The pinned build stops the findings output at `MAX_FINDING_OUTPUT_RECORDS`
  (10,000 records) and drops later findings from both lists. Proof (2026-11-15, v2.13.0):
  a skill with 12,000 bare package names in `a/requirements.txt` (SC1, LOW) and
  `curl … | sh` in `scripts/setup.sh` gets a report with 9,998 SC1 findings and no SC2
  finding (HIGH); the ledger entry for `a/requirements.txt` carries
  `phase: "finding_output"`. A baseline that accepts the LOW flood needs no review, so
  without this rule the HIGH finding passes unseen.
- An `output_limit` entry in any other phase is reviewable only in the one shape ALAT-427
  approved: `phase: "static"`, the entry's `analyzers` names
  `static_patterns_supply_chain_dependencies_output_limit`, and the entry's `path` names
  a dependency manifest (the bounded OSV dependency lookups; proof 2026-11-21, agent-data
  `shorts`). Such an entry is a coverage gap with
  reason code `output_limit`. Until a review entry covers it, the skill rejects with rule
  `incomplete dependency coverage` at that entry's `path`, never cached: the finding lists
  are complete, but advisory coverage for the named files is missing. A covered gap drops
  out, the skill installs like a clean one, the pass caches under a suffix key a build
  without this rule never reuses, and the deploy log names the accepted files — on the
  fresh scan and on every later cache hit. The key binds the starved file's bytes, so any
  edit to that file needs a new entry, and a starved path inside a skipped directory
  (`.git`, `node_modules`, `__pycache__`) still rejects: the gap never vanishes behind the
  skipped-path bypass. Every other `output_limit` shape stays strict: a static entry
  without that analyzer, an unknown or missing phase, and a `scope_exclusions` entry with
  this reason code reject as `scan error` or `incomplete scan coverage` whatever entries
  exist. It applies only when no finding and no unreviewed acceptance already rejects.
  Decision and risks: `specs/scan-budget-and-ae1-determinism.md`.
- A judged report with `runtime_limit` ledger entries is a degraded scan (a wall-clock
  budget busted under concurrent load; the AE1 finding set varies with it). The gate
  re-scans such skills one at a time after the concurrent pass and adopts the re-run
  verdict. A re-run that is still runtime-limit-limited runs one pass 3 on a fresh
  staged copy with raised budgets (`SKILLSPECTOR_OSV_TIMEOUT=120`,
  `SKILLSPECTOR_MAX_STATIC_ANALYSIS_SECONDS_PER_ARTIFACT=1200`,
  `SKILLSPECTOR_MAX_WORKFLOW_SECONDS=2400`; 4x the pinned v2.13.0 defaults, bounded so a
  hung scan cannot stall the provision; at most 3 scans per skill per install). A
  pass-3 verdict adopts through the same `applyVerdict` path, and a clean pass caches as
  today. A pass-3 report that still carries `runtime_limit` entries makes the skill
  `inconclusive`: no verdict is provable under this load, so the skill keeps its
  previous install status, never installs, never caches, and rescans on the next run. A
  pass-3 `scan error` still rejects through `applyVerdict`. Only the post-re-run
  verdict can record a pass. Decision and risks:
  `specs/scan-budget-and-ae1-determinism.md` (Finding 2, decision 2026-11-22, card
  ALAT-203 P2).
- Other partial-coverage reasons (`static_parse_limit`, `reference_missing`) occur in 64
  of the 85 skills of agent-data and drop no finding, so they do not reject. On
  2026-11-15 no skill of agent-data or of `shipped/` had an `output_limit` exception.
  Since agent-data pinned `shorts` (AGEN-294), `user/agents/skills/shorts` carries one:
  its `remotion/package-lock.json` (~227 npm packages) consumes the shared 256-package
  query budget before `requirements.txt` (5 pins) gets its lookups, so every install
  rejects it until a review entry covers the gap (ALAT-427).
- Any other ledger reason code (for example `excluded_executable_content`,
  `referenced_uninspected`, `size_limit`, or a code that this gate does not know) rejects
  the skill with rule `incomplete scan coverage` at the entry's `path`, never cached.
- A `scope_exclusions` entry rejects the same way, except `binary_content`,
  `baseline_file`, and a path inside a directory that the install skips (`.git`,
  `node_modules`, `__pycache__`). Proof (2026-12-21, v2.13.6, ALAT-306): a skill with an
  unreferenced `venv/notes.md` that holds an instruction override gets exit 0, no issues,
  `is_complete: true`, and only the scope exclusion `excluded_directory` `venv/`. The same
  file at the skill root gets four findings (three HIGH). The pinned build also excludes
  `.venv/`, `.tox/`, and `.pytest_cache/`. The install writes these folders, so without
  this rule the content installs unscanned. `is_complete` is not a usable signal:
  `static_parse_limit` makes it false for benign shipped skills, so `--fail-on-incomplete`
  stays off.
- Four of these reason codes take a review entry (next section): one entry per file for
  `obfuscated_instruction_text`, `binary_text_projection`, and `json_quote_ownership_limit`;
  one entry per unresolved reference for `reference_unresolved`. A gap with such a code and
  a matching entry does not reject. `output_limit` is not in this set: it is reviewable
  only through the dedicated static-OSV route above. Every other code stays unreviewable.
- Verdict for one skill:
  - One or more `issues`: rejected. The status line carries the first issue's rule and
    `file:line`.
  - No issues, but one or more suppressed findings that need review and have no matching entry:
    rejected with rule `unreviewed baseline acceptance` and the first such finding's
    `file:line`.
  - Otherwise: pass.
- A suppressed finding needs review when its `severity` is not `LOW` or `MEDIUM`.
- An entry matches a finding when its `skill` equals the skill's item key, and `rule`, `file`,
  and `key` equal the finding's values.
- The log block `--- SkillSpector report: <dir>` and the rejection report hold a text rendering
  of the JSON, never the raw JSON. Each issue and each unreviewed acceptance is two lines in the
  scanner's terminal shape (`  HIGH: SC2 - <pattern>` and `    Location: <file>:<line>`), so
  `describeScanReport` keeps working. An unreviewed acceptance starts with
  `  Unreviewed baseline acceptance:` and adds a third line with the review entry to add, with the
  reason left for the reviewer to write:
  `    Review entry: {"skill":"…","rule":"…","file":"…","key":"sha256:…","reason":"<review note>"}`.
  Scanner stderr follows the rendering.

## Coverage gap key

Decision (2026-12-22, ALAT-310). Two coverage gaps of the pinned v2.13.6 occur in benign
skills of agent-data:

- `obfuscated_instruction_text` (ledger, phase `static`): the deterministic layer could not
  rebuild a quoted marker view of a text file. The scanner gives no span. A hooked run of
  `build_declared_marker_views` showed the first limited line for each flagged file: quoted
  words in prose and examples, for example `<button value="delete">Delete</button>` in
  `modern-web-guidance/guides/ui-components/dialog.md:25`, `13"` in
  `promo-page/references/techniques/layout-and-ui.md:91`, and the quoted warning
  `("ignore previous instructions…")` in `break-ui/SKILL.md:36`.
- `binary_text_projection` (scope exclusion, phase `cache`): the scanner inspected only the
  printable text of a binary file, for example `pxl-pixel-art/docs/gallery/*.gif`. A
  referenced binary whose projection was cut also gets a `size_limit` or `opaque_content`
  ledger entry. That entry stays unreviewable.

Extension (2026-12-22, card ALAT-311). Two more coverage gaps of the pinned v2.13.6 take a
review entry:

- `reference_unresolved` (ledger, phase `reference_resolution`): the scanner cannot resolve a
  reference in a file, and it emits one event per unresolved reference, with the referencing
  file and the reference's line span. No single resolved target exists, so the ambiguity is
  the gap itself. A wording edit resolves some references: the agent-data skills
  design-taste-frontend and ffmpeg-skill lost their reference gaps after wording edits. But a
  reference that names a genuinely ambiguous bundle, or a file that the runtime creates, has
  no wording fix, so it needs a review entry.
- `json_quote_ownership_limit` (ledger, phase `static`): the static phase cannot trace the
  JSON quote-ownership flows of one starved file. The scanner emits one event per starved
  file, and it records the span facts in the event diagnostics and the message. Example: the
  agent-data skill last30days, whose `scripts/lib/pipeline.py` has 7,903 lines. One entry
  covers the file.

The `reference_unresolved` key binds the file bytes and the unresolved reference's line span
(the scanner gives no reference text). So one entry covers one reference at one line span,
unlike the per-file entries of the other three codes:

```js
const key = `sha256:${createHash('sha256').update(JSON.stringify([code, path, hash(path), startLine, endLine])).digest('hex')}`;
```

`startLine` and `endLine` are `null` when the event carries no `start_line` or `end_line`.
The code `json_quote_ownership_limit` uses the existing three-field formula; the event's span
diagnostics (`source_start_offset`, `source_end_offset`, `observed_characters`,
`limit_characters`, the extended `message`) stay out of the key. Python mirror (for tools
that write review files; the same bytes as the gate):

```python
fields = [code, path, file_hash(path), start_line, end_line]   # reference_unresolved: start_line/end_line ints, None when absent
key = 'sha256:' + hashlib.sha256(json.dumps(fields, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()
```

The per-file codes use the same call with the three-field list. JS `JSON.stringify` and this
`json.dumps` call produce the same bytes, and `None` serializes as `null`.

The report prints the line for a `reference_unresolved` gap:
`Unreviewed coverage gap: SKILL.md:176 (reference_unresolved)`. The entry to add, the header
line `Coverage gaps (N): R reviewed, U not covered`, the rejection summary line, and the `at`
field stay path-only.

The install writes these files, so they are installable content. A person reviews each file
and records an entry with `rule` equal to the reason code and `file` equal to the path from
the report. The key binds the reason code, the path, and the bytes of the file:

```js
const key = `sha256:${createHash('sha256').update(JSON.stringify([code, path, hash(path)])).digest('hex')}`;
```

A change to any byte of the file makes a new key. When the path is not a readable file inside
the scanned folder, the gap has no key, and the report prints `Review entry: none possible`.
The report lists each gap that no entry covers as `Unreviewed coverage gap: <path> (<code>)`,
with `:<line>` after `<path>` when the gap carries a start line (a `reference_unresolved`
gap), with the entry to add, after the line `Coverage gaps (N): R reviewed, U not covered`.

## Verdict cache

A pass now depends on the review entries too. The cache key gets the format token
`skill-pass-fmt-6` (entries that an older alate wrote miss once and rescan) and binds the full
scan argument list plus the sorted (`rule`, `file`, `key`) triples of the entries for that skill
item. A new, removed, or changed entry for one skill rescans only that skill. A changed `reason`
does not rescan.

## Rollout

The data repo triage lands first: a report sorts each HIGH finding that a baseline accepts into
review entry, fix, or drop, and the user approves it. On 2026-11-15 (agent-data `d293423`) 26
of 72 baselined skills accepted 118 HIGH findings and no CRITICAL finding. The alate change merges
only after the data repo carries its `skillspector-reviews.json`. Otherwise those 26 skills drop
out of the next install.

The file hash joined the key after the first triage (ALAT-142 review, 2026-11-15). The data repo
file from that triage (agent-data `e8987c6`, 88 entries) needs its keys computed again on the
same bytes before the alate change merges.

## Acceptance checks

- A skill whose baseline suppresses a HIGH finding with no entry is rejected with rule
  `unreviewed baseline acceptance`. The output names the skill folder and prints the review entry
  to add. The other skills install.
- The same skill passes with a matching entry in `skillspector-reviews.json`.
- An entry for another skill, or with another key, rule, or file, does not cover the finding.
- A baseline that suppresses only LOW or MEDIUM findings passes with no entry.
- An invalid review file refuses the run before any write, and names the file.
- A cached pass rescans after its skill's entries change.
- The real pinned scanner rejects the glob-baseline test skill, and passes it with entries.
- The real pinned scanner rejects break-ui after its quoted example becomes a direct instruction
  and its baseline is regenerated, although the old entry's rule, severity, file, match
  fingerprint, and explanation stay equal. Only a new review entry lets it install.
- The real pinned scanner rejects the flood skill (12,000 LOW SC1 findings before a `curl … | sh`
  script, all accepted by a glob baseline) with `scan error`, because the report records an
  `output_limit` exception.
- A skill with a flagged Markdown file (`obfuscated_instruction_text`), a `.gif`
  (`binary_text_projection`), an unresolved reference (`reference_unresolved`), and a starved
  file (`json_quote_ownership_limit`) is rejected with rule `incomplete scan coverage` and
  prints one review entry per file and one per unresolved reference. The reference gap line
  carries the line (`Unreviewed coverage gap: SKILL.md:176 (reference_unresolved)`), and its
  key binds the line, so references at two lines need two entries. With the entries it
  installs and caches its pass. A stale key (one changed byte, or the same bytes at another
  line), another rule, or another skill does not cover a gap, and a gap whose event carries
  no line keys with the `null` line fields. An entry for an unreviewable code
  (`excluded_directory`, `size_limit`) never covers it (`install-user-scan.test.mjs`, ALAT-310
  and ALAT-311 waves).
- A skill whose report carries the static OSV `output_limit` entry (the
  `static_patterns_supply_chain_dependencies_output_limit` analyzer) on a dependency
  manifest rejects with rule `incomplete dependency coverage` at that path until a review entry
  covers the gap; with the entry it installs, caches its pass under the suffix key, and
  logs a line naming the accepted files on the fresh scan and on every cache hit. A
  changed byte in the starved file needs a new entry. A static entry without that
  analyzer, a non-manifest path, an unknown or missing phase, and a `scope_exclusions`
  entry with reason
  `output_limit` reject whatever entries exist, and a report that also carries a
  `phase: "finding_output"` entry still rejects as `scan error` even with the reviewed
  entry (`install-user.test.mjs` and `install-user-scan.test.mjs`, ALAT-427 fixtures).
  A static entry with that analyzer and no path (absent, `null`, or empty) is its own
  case outside the reviewable shape: it rejects with rule `incomplete dependency
  coverage` with no position and no entry can cover it; a non-string path value is an
  invalid shape that rejects as `scan error` (`install-user.test.mjs`, the `opaque`
  and path-shape fixtures).

## Non-goals

- No change to the scanner, its pin, or the baseline format.
- No severity cap in the data repo's pre-push gate (`.githooks/skillspector-scan.sh`). The
  install gate is the enforcement point.
- No review entries for MEDIUM or LOW findings.

## Alternatives considered

- Refuse every baseline that accepts a HIGH finding, with no allowlist: rejected, because it
  drops 26 skills until each finding is fixed.
- Refuse glob rules only: rejected. One data repo baseline uses globs, and an author can write
  exact fingerprints for their own findings.
- Key entries on the baseline's v2 fingerprint: rejected. The scanner JSON does not carry it.
- Bind a window of lines around the match (`code_snippet`) instead of the whole file: rejected.
  The window size is the scanner's choice, some findings have no snippet (LP1), and a change just
  outside the window (for example a removed "attack example:" heading) can change what the
  matched text means.
- Accept every `binary_text_projection` or every `obfuscated_instruction_text` gap with no
  entry: rejected. A crafted file can then carry text that the scanner did not judge.
- Exclude a whole asset type (for example `*.gif`) through one reviewed rule: rejected. A
  person must still look at each file, and a type rule covers later files that nobody saw.

## Risks

- A data repo commit can add an entry, the same as it can add a skill. Review of the data repo
  stays the control for that file.
- An entry covers each finding with the same rule, severity, matched text, and explanation in the
  same unchanged file. A repeated phrase in a reviewed file stays covered.
- Any edit to a file with an accepted finding above MEDIUM drops the skill until a person reviews
  the finding again and updates the entry key. This is the cost of binding the context.
- A `reference_unresolved` entry is per line span, so a wording edit that keeps the file bytes
  identical cannot happen (any edit changes the hash). But the entry covers only the exact
  reference at its line, and a second unresolved reference in the same unchanged file needs
  its own entry.
