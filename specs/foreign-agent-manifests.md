# Foreign agent-layer manifests: refusal by name

The Codex plugin convention (pinned reference: openai/plugins @ `e9ae26d`,
2026-12-23) carries agent-controlling manifests in the agent home:
`marketplace.json` and `api_marketplace.json` (plugin catalogs),
`.codex-plugin/plugin.json` (a plugin manifest), `hooks.json` (lifecycle
hook commands), and `.mcp.json` (MCP server definitions). Alate's snapshot
walk installs every file under the snapshot's `agents/` tree that is not a
skill file, so a hand-written data-repo snapshot can ship such a manifest
into a machine's agent layer. This spec defines alate's behavior for those
files.

## Behavior

Alate refuses every foreign agent-layer manifest below the snapshot's
`agents/` root. The refusal:

- keys on the file name and its location, compared under the
  name-equivalence classes a case-insensitive filesystem applies when it
  resolves a path: case (`MARKETPLACE.JSON`, `Plugin.json`, an `AGENTS`
  root spelled in any case), the NTFS upcase equations of the long s and
  the dotless i, the ignorable format characters, and the trailing dots
  and spaces Win32 strips from every component;
- applies to the four manifest kinds:
  - `marketplace.json` and `api_marketplace.json`, at any depth below
    `agents/`;
  - `plugin.json` directly inside a `.codex-plugin` folder, at any depth
    below `agents/`;
  - `hooks.json`, at any depth below `agents/`;
  - `.mcp.json`, at any depth below `agents/`;
- does not read the file's content: the decision is the name and the
  location alone, so a manifest with valid, clean content is refused exactly
  like a hostile one;
- rejects the file as its own item: the provision reports the item with
  status `rejected`, rule `foreign agent-layer manifest`, and a report line
  that names the file and says that Alate does not install foreign agent
  manifests;
- leaves the other items untouched: the refused rel takes no plan entry, no
  manifest record, and no conflict, so the rest of the snapshot installs
  normally. Like every per-item rejection, the failed item sets the run's
  exit status to 1 with the item under `Failed items`, while the results
  file keeps `fatal` at `false`: nothing refused the run itself;
- does not apply to a manifest inside a skill folder: a file under a skill
  directory (`agents/skills/<name>/` or `agents/managed-skills/<name>/`)
  is part of that skill and is judged by the whole-skill gates, never by
  this refusal;
- refuses before the installer touches the source or the destination: no
  source link check, no destination check, no read happens for a refused
  manifest, so a manifest whose source link dangles, or whose destination
  is occupied by a directory, still refuses as its own item while the run
  installs the other items;
- hands previously installed copies to the normal dropped-path handling:
  when the snapshot drops a rel the previous record holds, alate deletes
  an unchanged copy and keeps a copy that changed here with a note,
  exactly as for any other dropped file. Manifests take no special case in
  the drop loop, so a removed skill leaves no file of itself behind.

The refusal reports like the per-file gates beside it: same per-item
report shape, same leave-the-plan semantics; it fires earlier than they
do, before any filesystem operation on the rel.

## Out of scope

- Structure rules for manifest content (JSON shape, path containment,
  symlink resolution, shell word parsing, per-hook items): removed with the
  previous design. If a manifest must be honored rather than refused, that
  is a new card.
- The origin gate (`upstreams.json` coverage) never sees these files: a
  refused manifest needs no origin verdict, because it installs nothing.
- A manifest that alate never installed (no record entry) stays the
  machine's own file: alate does not read, gate, or remove it. A copy the
  previous record holds follows the normal dropped-path handling: when the
  snapshot drops it, an unchanged copy is deleted like every other dropped
  file, and a copy that changed here is kept with a note.
- The home guard's `.omp/debug` handling is not part of this card
  (reverted to origin/main).
- Windows 8.3 short-name aliases and the HFS+ ignorable characters beyond
  the fold table this spec pins are out of scope (operator decision,
  2026-12-31). The snapshot comes from the own repository, and Git keeps
  the long names, so the gate compares the plain file name under the
  documented fold alone: a name-mangled alias class would over-refuse
  ordinary files, and a refused rel takes no plan entry, so the drop loop
  would delete the unchanged installed copy of every over-refused name.

## Test coverage on Windows

The guard-free unit block near the top of `install-user.test.mjs` runs on
every platform and carries the whole decision surface: the manifest names,
the case spellings, the fold, the prefix boundary, and the in-skill
exemption. The provision-level fixtures ride the scanned guard, because
the POSIX scanner stub cannot run on Windows, so the suite skips them
there by design. No Windows-safe stub is feasible: the scanner candidates
on Windows are PE executables, CreateProcess launches no script format,
Node refuses a `.cmd`/`.bat` child, and the chain ships no compiler. The
dangling-link and newline fixtures skip on Windows by the platform check
alone; on POSIX their setup failures throw, so a broken setup can never
hide behind a skip.

## Acceptance checks

1. Each refused name: a snapshot with a clean, valid manifest file of each
   kind below `agents/` (outside skill folders) provisions with the item
   reported `rejected` / `foreign agent-layer manifest`, the file absent
   from the home, the other items installed, `fatal` at `false`, and exit
   status 1 for the failed item.
2. A name in mixed case (`MARKETPLACE.JSON`) refuses the same way.
3. A manifest inside a skill folder (`.mcp.json` under
   `agents/skills/<name>/`) installs with the skill.
4. A snapshot that holds one refused manifest and one normal file
   provisions with the normal file installed and the manifest refused.
5. Each new test fails against the origin/main code, where no refusal
   exists and the clean manifest installs.
