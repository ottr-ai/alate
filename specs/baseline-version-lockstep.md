# Baseline version lockstep: a pin bump never removes a working skill

## Incident

On 2026-11-28 at 20:35 UTC, b5f8412 pinned SkillSpector v2.13.6 (ALAT-257). The
agent-data baselines held v2.13.0 fingerprints. A v2 baseline fingerprint binds the
`scanner_version` that wrote it, so the scanner printed `Baseline scanner version
'2.13.0' does not match current version '2.13.6'; exact fingerprints will not suppress
findings` and every accepted finding came back as a new finding. Each provision
rejected 54 skills and switched to a layer without them, on the server and on the
workers, for about 11 hours. The run result was `ok: false` with exit 1, the same as
for the one known rejected skill, so nothing marked the difference. The operator
reverted the pin (b288925) on 2026-11-29.

## Contract

### 1. Lockstep refusal before any scan (install-user.mjs)

- Before any scan and before any write, in both modes, install-user reads the
  `scanner_version` of each `.skillspector-baseline.yaml` at the root of every data repo
  snapshot skill folder (`skillDirs`). This includes skills that an earlier gate rejects
  (no origin, structure, hidden characters) and skill folders under an aliased skill
  root. A stale baseline anywhere means that the pin and the data repo are not in
  lockstep.
- The value is the first top-level `scanner_version:` line, with optional quotes. A
  baseline without that line has no version to compare and is not checked.
- The read stays inside the skill folder. It goes through the machine-read guard
  (`readMachineFile`): a baseline that is a symlink, a hard link, or a special file is
  never opened, so no text of a file outside the data repo can reach a message. Such a
  baseline is not compared, like an unreadable one.
- When one or more values differ from the pin (`SKILLSPECTOR_REF` without its `v`),
  the run refuses as a whole (`fatal: true`, exit 1, nothing written, no scan, no
  scanner probe). The message names the pin, each differing baseline version, up to
  five baseline paths, and the lockstep rule (below).
- The vendored shipped skills (`shipped/ottr/`) are not part of this refusal. Their
  baselines live in this repo, and a chain test pins them to the pin (section 4).

Lockstep rule: `SKILLSPECTOR_REF` in alate (`install-user.mjs`, `Dockerfile`,
`.github/workflows/install.yml`), the data repo gate REF
(`.githooks/skillspector-scan.sh`), and every shipped baseline (data repo and
`shipped/ottr/`) change together, regenerated with the new scanner.

### 2. Baseline version mismatch keeps the previous copy (scan gate)

- The scan gate knows the probed scanner version. For each scanned skill folder it
  reads the baseline `scanner_version` (same parse as section 1) of the skill's
  trusted source, never of the scanned folder: the data repo snapshot folder or the
  vendored folder with the same item key. In layer mode the scanned folder is in the
  fresh layer, and it can hold a turn-edited baseline that the plan kept as a machine
  change. A layer folder that holds any kept machine change has no trusted baseline,
  so its rejecting verdict stays a rejection.
- A scan verdict that would reject the skill for findings or for unreviewed baseline
  acceptances, while the skill's baseline names another scanner version, is a
  baseline version mismatch. With a mismatched baseline the gate cannot tell an
  accepted finding from a new one, so the verdict is unprovable, like a
  runtime-limit verdict (`specs/scan-budget-and-ae1-determinism.md`).
- The skill then gets the inconclusive treatment of
  `specs/provision-item-by-item.md`: never cached, never installed from the new
  bytes. In-place mode keeps the record-matching installed copy with the note `scan
  inconclusive <item key>, kept the previously installed version`. Layer mode copies
  the live layer's bytes for the skill into the fresh layer (`copyLive`). A skill
  with no previous install is left out.
- The item is `status: "inconclusive"`, `rule: "baseline version mismatch"`, `at:
  null`. Its report starts with `SkillSpector scan of <dir> stayed inconclusive: its
  shipped baseline names scanner_version <b>, the scanner is <s>, so no baseline
  fingerprint applies.`, followed by the scan report. The failed-items block prints
  the reason after the item key.
- A real rejection still leaves the skill out: findings or unreviewed acceptances
  with a baseline whose version matches the scanner, or with no baseline. A scan
  error and incomplete dependency coverage stay rejections whatever the baseline
  version, because the baseline does not cause them.
- After section 1, this path fires in practice only for vendored shipped skills or
  for a scanner that reports a version other than its files say. It is the second
  line of defense, not the normal path.

### 3. Lost-skill count (results file, server, dashboard)

- install-user writes a top-level `lostSkills` number into its results file
  (`ALATE_PROVISION_RESULTS`), on every run.
- The count reads the outcome on disk, never a run-internal proxy such as the new
  record. A skill counts as lost when all of these hold:
  - its item failed in this run (`rejected`, `no-origin`, or `inconclusive`);
  - the previous record held at least one file of the skill (the live layer's record
    in layer mode, the home record in in-place mode);
  - after the run, none of those files is present in the root that turns read: the
    home in in-place mode; in layer mode the new layer when the switch happened, else
    the previous root.
- The item key is the skill's identity, whatever skill root holds it. The skill's
  files are the record files under the key's own path, plus its per-project bundle
  copies (`ottr/project-skills/<project>/<skill>/`). No list of skill roots is involved.
- The count runs in the `finally` step of the script. A failure at any step (the record
  write, the plugin install, the switch) still reports the loss that reached the disk.
  A refusal before any write reports `0`, because nothing on disk changed.
- A skill that the snapshot no longer ships is a deliberate drop, not a loss: it has
  no failed item, so it never counts.
- `server.ts` stores `lostSkills` on `dashState.provision` as the sum of the valid
  values (non-negative integers) of the scripts' results files. A results file
  without the field counts as 0. A state stored before this field has no
  `lostSkills`: readers treat it as 0, and older code ignores the extra field.
- The dashboard overview shows a danger line `N skill(s) lost against the previous
  layer` under the source meta line when `lostSkills` is above 0.

### 4. Pin bump gate (tests and docs)

- `install-user.test.mjs` reads the pin from `install-user.mjs` and asserts that every
  `.skillspector-baseline.yaml` under `shipped/` and `examples/data/` names that
  `scanner_version`. A pin bump without regenerated baselines fails this test.
- `install-user.test.mjs` runs install-user with a data repo fixture whose baseline
  names another version than the pin it read, and asserts the section 1 refusal.
- The pin bump procedure (`docs/how-it-works.md`, the `Dockerfile` comment) names the
  lockstep rule.

## Acceptance checks (tests that fail before the change)

a. Layer mode: a skill installed in the live layer whose new scan rejects it for
   findings while its baseline names another scanner version keeps its live bytes in
   the new layer. The item is `inconclusive` with rule `baseline version mismatch`.
b. In-place mode: the same skill keeps its installed copy and record, with the
   `scan inconclusive` note.
c. A real new finding with a baseline whose version matches the scanner still rejects
   the skill (`rejected`, left out of the new layer) and counts in `lostSkills`.
d. A data repo baseline whose `scanner_version` differs from the pin refuses the run
   before any scan: exit 1, `fatal: true`, the message names both versions and the
   lockstep rule, the scanner never runs, the home stays unchanged.
e. Every shipped and example baseline names the pinned version.
f. The server stores `lostSkills` from the results file, and the dashboard shows the
   danger line for a value above 0.

## Non-goals

- The bump to v2.13.6 itself (agent-data AGEN-135 and AGEN-178).
- A new item status value: the mismatch rides `inconclusive`, so the server rank,
  the results schema, and the dashboard labels stay unchanged.
- A scanner-text parse of the mismatch warning: the baseline file is the source of
  the version, so the gate does not depend on the scanner's wording.
