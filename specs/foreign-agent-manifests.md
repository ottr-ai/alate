# Foreign agent-layer manifests

A hand-written or imported data-repo snapshot can carry an agent-controlling
manifest for a foreign agent harness. The Codex plugin convention
(openai/plugins) puts such manifests under `~/.agents`:

- the marketplace catalogs `~/.agents/plugins/marketplace.json` and
  `~/.agents/plugins/api_marketplace.json`,
- a plugin manifest `.codex-plugin/plugin.json` inside a plugin directory,
- plugin-level `hooks.json` and `.mcp.json` files.

The origin gate sees none of these files: its universe is data-root rules,
skill dirs, and MCP servers in `user/omp/agent/mcp.json`. The install walk
plans any other snapshot file as a plain file, so such a manifest installs
with no verdict at all. This spec adds a per-item structure gate for these
kinds on the install path.

The gated kind set keeps `api_marketplace.json`: the scope decision
(the "Draft's four kinds" option) names it beside `marketplace.json`, and the
pinned upstream README names it as the API-key-login variant of the same
catalog. Leaving it out would leave that catalog ungated.

Reference, pinned: https://github.com/openai/plugins at commit
`e9ae26d8afef9899c8e7cf6b3d50b1755d337cf3` (2026-12-23, signed). The repo
holds no LICENSE file: reference only, never vendor files from it. Shapes at
that commit:

- marketplace entry: `{ name, interface: { displayName }, plugins: [{ name,
  source: { source: "local", path: "./plugins/linear" }, policy, category }] }`.
  Source paths are relative to the marketplace file's directory.
- plugin manifest: `{ name, version, ..., skills: "./skills/", apps:
  "./.app.json", mcpServers: "./.mcp.json", interface: { displayName,
  composerIcon, logo, logoDark, screenshots }, ... }`. Path-valued surface
  keys and interface asset paths are relative to the plugin directory (the
  parent of `.codex-plugin/`).
- hooks manifest: `{ hooks: { <Event>: [ { matcher?, hooks: [ { type:
  "command", command: "./scripts/x.sh" } ] } ] } }`. A `command` value is a
  shell command line; path-form tokens in it reference files relative to the
  hooks file's directory.
- `.mcp.json`: `{ mcpServers: { <name>: { command, args, env } } }`, the MCP
  server config shape. A `command` value is an executable reference; a
  path-form value references a file relative to the `.mcp.json` file's
  directory.

## Scope

The gate applies on the install path (install-user.mjs) to a snapshot rel
that meets all of:

- the first path segment is `agents`, compared without case (the snapshot
  spelling of `~/.agents`);
- the file name — compared without case, at any depth under the agents root —
  is one of: `marketplace.json`, `api_marketplace.json`, `plugin.json` under
  a `.codex-plugin/` directory (both compared without case), `hooks.json`,
  `.mcp.json`. Case variants must match: a case-insensitive target resolves
  `Marketplace.JSON` as the catalog, so an exact-name match would leave it
  ungated on Windows and macOS;
- the rel does not point inside a skill directory: when a `skills` or
  `managed-skills` segment is followed by two or more segments (the skill
  dir plus the file), the file belongs to its skill item and its gates. A
  file directly inside a skill root (`agents/skills/hooks.json`) belongs to
  no skill directory and is gated here. A folder that aliases a skill root
  is the alias gate's item; the manifest gate never reports for it.

The capture side stays unchanged: `sync-user.mjs` ITEMS remains the
allowlist it is (`.agents/.skill-lock.json`, `.agents/skills`), so a foreign
manifest is never captured today. A future ITEMS line inherits this gate
automatically, because the gate reads snapshot bytes, however they arrived.

## Per-item behavior

Follows specs/provision-item-by-item.md:

- Each manifest file is its own item, key `user/<rel>`.
- Each hooks command entry is its own item too, key
  `user/<rel> "<Event>[<outer>]/<inner>"`, the same quoted-suffix form the
  MCP server items use.
- The gate judges the bytes that install, at the write boundary, before any
  write. Every `installed` plan entry for a manifest-kind rel is gated
  exactly once, on its exact final bytes — the post-remap, post-render
  snapshot bytes, or the post-remap kept machine bytes (`machine change
  kept`) — against the root the file lands in: the new layer directory in
  layer mode, the home in-place. The walk itself decides only origin
  coverage, so a machine-edited manifest never rides a layer ungated, the
  entry verdicts always describe the installed file, and a symlink that
  exists only beside the installed tree (in the live layer or the shared
  home) cannot change the verdict of the fresh tree. A rejected or
  no-origin manifest leaves no plan entry, no manifest record, and no
  conflict: the standard deletion path removes a previously installed,
  record-matching copy.
- Order per file: no-origin first (at the walk), then structure (at the
  write boundary). A manifest that is both uncovered and broken reports
  `no origin`.
- Verdict completeness: when a hooks file is rejected — for a file-level
  problem or for one entry's problem — every enumerated entry of that file
  still gets a verdict. An entry with its own problems carries them; a clean
  entry of a rejected file is rejected with the file's first problem and a
  `not installed: the file is rejected` note, because the rejected file
  prevents its installation.

### No origin

`originGate` in lib/data.mjs returns a fourth field, `covers`, the coverage
predicate it already applies internally: `covers(rel) -> boolean`. When the
data dir holds no `upstreams.json`, no origin requirement exists and
`covers` returns true for every rel. The existing `fatal`, `uncovered`,
`hints` fields keep their shape; sync.mjs is unchanged.

For a manifest-kind rel, when the data dir holds an `upstreams.json` and
`covers('user/<rel>')` is false, the item is `no origin` (`rule: null`,
`at: null`, report from `gate.hints` when one exists) and the file never
lands. Hooks entry items are not origin-checked; the file item carries the
verdict. Coverage is judged per rel through the same glob lists as every
other item: an `upstreams.json` whose `paths` glob names a manifest rel
covers it.

### Structure rules

The gate runs on the bytes that install (see Per-item behavior). Every
problem is one named rule with a position. `at` holds the JSON location
inside the file (for example `plugins[2].source.path`), never a line
number. Problem text follows the existing gate shape: the caller fronts
every problem with its item's own label, and the why text never quotes the
offending value — only the key, the position, and the reason — because a
value can carry credentials or source bytes, and the provision report is
exposed through the server.

Path form and containment, every kind:

- Backslashes normalize to slashes before every form check and containment
  resolution, so one check covers POSIX and Windows targets: a Windows-rooted
  spelling (`\usr\share\evil`, `\..\evil`) can never pass as a plain name,
  and `..\x` climbs the same way on both platforms.
- Absolute form: a leading `/` (POSIX, Windows current-drive root, UNC
  collapsed by the normalization), a drive letter with or without a root
  separator (`C:evil` resolves against the drive's current directory, so it
  is never a plain relative name), or a UNC prefix.
- Path reference: the slash-normalized value carries a separator anywhere
  (a directory prefix without a leading dot is still a path into the tree)
  or takes the drive form.
- Containment resolves the value from its kind's base directory inside the
  root and follows the symlinks that exist: the gate real-paths the target,
  or the deepest existing ancestor when the leaf does not exist, and
  compares against the real root. A reference through an in-root symlink
  that resolves outside the root escapes. An existing component that cannot
  be resolved at all — a dangling or looping symlink — fails closed and
  escapes, because a write through it could land anywhere while the text
  stays inside; a component that does not exist resolves by text. The value
  is judged on both readings of its bytes: the platform reading (Node
  resolves a backslash literally on POSIX) and the slash-normalized reading
  (the same bytes install on a Windows target, where the backslashes are
  separators), and the value escapes when either reading escapes. The
  boundary is segment-wise: a home child named `..assets` is relative text
  that starts with two dots but is not a parent segment, so it passes.

Common, every kind:

- `manifest JSON unparsable` — the bytes do not parse as JSON; the why text
  is exactly `the bytes do not parse as JSON` (the parser message can quote
  source bytes).
- `manifest is not a JSON object` — the parsed value is not an object.

Marketplace (`marketplace.json`, `api_marketplace.json`):

- `marketplace plugins is missing` — no `plugins` key.
- `marketplace plugins is not an array` — `plugins` present, not an array.
- `marketplace entry is not an object` — an element of `plugins` that is not
  an object.
- For each entry whose `source.source` is `"local"` (the marketplace source
  path keeps the relative-only rule the task names for marketplace
  sources):
  - `marketplace source path is not a string` — `source.path` is not a
    string.
  - `marketplace source path is not relative` — the value is in absolute
    form.
  - `marketplace source path escapes the home` — the value is relative but
    resolves outside the home from the marketplace directory.
  - Entries with another or missing `source.source` pass: there is no local
    path to check.

Plugin manifest (`.codex-plugin/plugin.json`):

- The path-valued surface keys are `skills`, `apps`, `hooks`, `commands`,
  `agents`, `mcpServers`. The interface asset keys are `composerIcon`,
  `logo`, `logoDark`, `screenshots`. Each holds a string or an array of
  strings; every one of them is a local path reference and gets the same
  rules, resolved from the plugin directory.
- Per key and value: `plugin <key> path is not a string`, `plugin <key> path
  is not relative`, `plugin <key> path escapes the home`; the interface keys
  carry the same three rules with an `interface ` prefix (`plugin interface
  logo path is not relative`). The `hooks` check is the acceptance case: a
  plugin.json whose hooks path escapes the home is rejected with a named
  rule.

Hooks manifest (`hooks.json`):

- `hooks table is missing` — no `hooks` key.
- `hooks table is not an object` — `hooks` present, not an object.
- `hooks event list is not an array` — a value under `hooks` that is not an
  array.
- `hooks entry is not an object` — an element of an event list, or of an
  entry's inner `hooks` array, that is not an object.
- `hooks entry hooks is missing` — an event entry that lists no inner
  `hooks` array; the gate enumerates no command entries under it.
- `hooks entry hooks is not an array` — an event entry whose inner `hooks`
  is present but not an array.
- `hooks command is not a string` — an inner entry whose `command` is
  present and not a string.
- `hooks command is missing` — an inner entry with `type: "command"` that
  names no `command`.
- For each path reference in the command line — quoted segments are
  extracted whole first (single or double quotes, backslash escapes
  honored), so a quoted path with a space is judged as one value and never
  as fragments, then bare whitespace runs — the executable reference is
  containment-only: `hooks command path escapes the home` when it resolves
  outside the root. An absolute command inside the root passes.
- Entries: every inner entry is enumerated as an item, whatever its verdict
  (see Verdict completeness). A failing entry rejects its own item and the
  file item; the file never installs.

MCP config (`.mcp.json` under `agents/`):

- `mcp servers is not an object` — `mcpServers` present, not an object.
- `mcp server is not an object` — a server definition that is a string,
  array, or null.
- `mcp command is not a string` — a server entry whose `command` is present
  and not a string.
- `mcp command path escapes the home` — a `command` value that is a path
  reference (a separator anywhere or the drive form) and resolves outside
  the root from the `.mcp.json` file's directory. Like a hook command, an
  executable reference is containment-only: an absolute command inside the
  root passes; a bare word (`npx figma-mcp`) is a program name, not a path,
  and passes.
- `mcp arg path escapes the home` — a string `args` entry that is a path
  reference and resolves outside the root, at `mcpServers.<name>.args[<i>]`.
  A non-string arg is not a path reference and passes.
- `env` values stay ungated: they are arbitrary strings (flags, URLs,
  search paths), not path references by convention; a path-looking value is
  accepted risk, recorded here.

## Readers (fail-before tests per entry path)

The change legalizes a new source shape under the `agents/` tree. The
readers:

1. The write boundary (planSnapshotRel in install-user.mjs): every
   `installed` entry for a manifest-kind rel is gated once, on its final
   bytes (the post-remap post-render snapshot bytes, or the post-remap kept
   machine bytes), against the root the file lands in. The walk's coverage
   check is the other half. Fail-before tests below.
2. The origin gate coverage predicate (lib/data.mjs `originGate`): the new
   `covers` field. Tests pin: an upstreams.json path glob covers a manifest
   rel and it installs beside an uncovered sibling, a non-matching glob does
   not, a missing upstreams.json covers everything, and sync.mjs's use of
   the other three fields is unchanged (sync.test.mjs stays green
   untouched).
3. The capture allowlist (sync-user.mjs ITEMS): unchanged, closed by design;
   no code change, spec note only. The gate covers the install path, which is
   the reachable entry today.
4. The dashboard inventory (web/dashboard.mjs through the server's provision
   state): manifest items flow through the generic per-item results path and
   surface under the existing "Items not shown above" fallback. No code
   change; existing server tests pin the fallback.
5. The JSON path adaptation (`forTarget`/`toStoredForm`): `.agents` is a
   capture root, so absolute paths inside manifest files re-root in both
   directions exactly as today. No change; the existing property tests pin
   the round trip.

## Detailed Implementation Plan

- lib/data.mjs: export `manifestKind(rel)` (returns `'marketplace'`,
  `'plugin'`, `'hooks'`, `'mcp'`, or null, with the scope rules above,
  matched without case) and `manifestProblems(kind, label, rel, bytes, root)`
  returning `{ problems: [{ rule, at, why }], entries: [{ id, problems:
  [{ rule, at, why }] }] }`; `root` is the containment root the file lands
  in. The why text stays raw of the item label and value-free; the caller
  fronts every problem text with its item's own label (the file label, or
  the file label plus the quoted entry id), matching the existing gates'
  problem shape. Plain node only (node:path, node:fs, JSON) — the
  zero-deps gate holds. `originGate` gains the `covers` field.
- install-user.mjs: one `gateManifest(itemLabel, planRel, kind, bytes,
  root)` helper on the walk's scope does the no-origin check, the structure
  check, the per-entry verdicts, and the clean-entry registration. The
  walk calls it through one `planInstalled` helper at the write boundary:
  every `installed` plan entry for a manifest-kind rel is gated there, once,
  on its exact final bytes, against the root the entry installs into. The
  walk keeps only the coverage check. The item key and the quoted entry
  suffix follow the MCP server item form.
- install-user.test.mjs: a platform-independent unit block over
  `manifestKind`/`manifestProblems` (no spawn, runs on every platform), plus
  provision-level sections. The provision-level block stays guarded by the
  scanner stub guard: the scan gate refuses without a trusted scanner even
  for zero-skill snapshots, because the shipped skills are scanned on every
  run, and the POSIX stub cannot run on Windows. The unit block carries the
  platform-independent behavior (kind matching, form detection,
  normalization, shape rules, value secrecy) on every platform.

## Alternatives considered

- Extend `originGate`'s uncovered universe instead of returning `covers`:
  rejected. The gate would need skill-root and alias context it does not
  hold, and an alias-shadowed manifest would report twice (alias rejection
  plus no origin). The `covers` form keeps the universe where the walk lives.
- Generic path-safety gate over every `.json` under `agents/`: rejected by
  the user in the scope decision; blunter rules, no named per-kind checks.
- Capture-side only: rejected by the user; leaves the reachable install hole
  open.
- Leave `api_marketplace.json` out of the kind set: rejected. The scope
  decision names it, and the pinned upstream README describes it as the
  API-key-login variant of the marketplace catalog; leaving it out would
  leave that catalog ungated.
- Exempt interface asset paths and absolute MCP commands as display or
  executable metadata: rejected. The card's rule covers every local path
  reference; a path-form value is a local reference whatever it points at.

## Risks

- Format drift: a future Codex shape rename (for example `plugins` moving)
  trips the missing/not-an-object rules. Accepted: the repo's gates fail
  closed, and the reference commit is pinned in this spec. A drift fails one
  item with a named rule, never the run.
- A legitimate manifest that references content outside `~/.agents` but
  inside the home (for example `../skills/` from a marketplace) passes: the
  containment boundary is the home, not the agents root. That is the
  confirmed rule's boundary.
- Windows targets: in-place installs run on Windows. The form checks and
  containment normalize backslashes to slashes before they judge a value, so
  a value spelled for either platform gets the same verdict; the
  provision-level tests run where the POSIX scanner stub runs, and the unit
  block runs everywhere.
- A POSIX file whose name contains a backslash or starts with a dot-dot
  prefix is judged by the normalized reading and can reject conservatively.
  Accepted: manifest path values that use such names are vanishingly rare,
  and the gates fail closed.

## Acceptance checks (tests that fail before the change)

All in install-user.test.mjs — the provision-level section and the
platform-independent unit block:

a. A plugin manifest whose hooks path escapes the home is rejected with rule
   `plugin hooks path escapes the home`; the file and nothing around it
   lands; `fatal` stays false; exit 1.
b. Clean manifests (marketplace with a relative in-home source, plugin.json
   with `skills` and `mcpServers`, hooks.json with one command entry,
   `.mcp.json` with one server) install: files land, statuses are
   `installed`, exit 0.
c. With an `upstreams.json` that does not cover a manifest rel: the item is
   `no origin`, the file never lands; a previously installed,
   record-matching copy is deleted by the next run; with no `upstreams.json`
   at all the same manifest passes on structure alone. With an
   `upstreams.json` whose paths glob covers the rel, the covered manifest
   installs beside an uncovered sibling that reports `no origin`.
d. A marketplace `source.path` in absolute form (`/usr/share/evil`, and the
   Windows-rooted `\usr\share\evil` spelling) rejects with `marketplace
   source path is not relative`.
e. A marketplace `source.path` of `../../../evil` rejects with `marketplace
   source path escapes the home`; `./installed/figma` installs; a home child
   named `..assets` passes.
f. A hooks command that escapes rejects its own entry item and the file
   item; token forms (`sh ../evil.sh`, a quoted path, backslash parents)
   reject the same way; a clean file lists its entries as installed items;
   a file rejected for one entry carries verdicts for all its entries.
g. Unparsable bytes and a top-level array each reject with `manifest JSON
   unparsable` / `manifest is not a JSON object`.
h. `hooks.json` inside a snapshot skill dir (`agents/skills/demo/hooks.json`)
   is never manifest-gated; a stray file directly inside the skill root
   (`agents/skills/hooks.json`) is gated.
i. `.mcp.json` with `mcpServers: []` rejects with `mcp servers is not an
   object`; a string, array, or null server definition rejects with `mcp
   server is not an object`; a non-string `command` rejects with `mcp
   command is not a string`; an escaping `command` or `args` entry rejects
   with `mcp command path escapes the home` / `mcp arg path escapes the
   home`; an absolute command inside the root installs.
j. Case variants of every kind (`Agents/`, `Marketplace.JSON`,
   `.Codex-Plugin/Plugin.JSON`, `Hooks.JSON`, `.MCP.JSON`) match the gate
   and reject like their exact spellings.
k. In layer mode, a machine-edited manifest kept from the live layer
   (`machine change kept`) passes the gate on its kept bytes: an escaping
   edit rejects the item and never lands in the new layer, with the kept
   file's own hook entries reported; a clean manifest beside a live-layer
   symlink that points outside installs, because the gate resolves against
   the new layer; a remap that breaks the JSON (a layer path holding a
   quote) rejects with `manifest JSON unparsable`; a dangling symlink on a
   referenced path rejects; a POSIX backslash name that symlinks out
   rejects on its platform reading; a quoted command path holding a space
   escapes as one value; a drive-form marketplace source rejects as not
   relative.
l. Interface asset paths (`logo`, `screenshots`) get the same three rules as
   the surface keys.
m. Value secrecy: no problem why text quotes the offending value; the parse
   failure's why is exactly `the bytes do not parse as JSON`.
n. Every rule name above is asserted by exact string, so a rename fails a
   test.

Each new test fails before the fix: the ready report states the red run's
command and each test's observed fail, and names any test that passes before
the fix with the reason it still pins the behavior. Work turn:
`npm run test:mutation` and `test:mutation:delta` are skipped per AGENTS.md.
