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

Reference, pinned: https://github.com/openai/plugins at commit
`e9ae26d8afef9899c8e7cf6b3d50b1755d337cf3` (2026-12-23, signed). The repo
holds no LICENSE file: reference only, never vendor files from it. Shapes at
that commit:

- marketplace entry: `{ name, interface: { displayName }, plugins: [{ name,
  source: { source: "local", path: "./plugins/linear" }, policy, category }] }`.
  Source paths are relative to the marketplace file's directory.
- plugin manifest: `{ name, version, ..., skills: "./skills/", apps:
  "./.app.json", mcpServers: "./.mcp.json", interface: {...} }`. Path-valued
  surface keys are relative to the plugin directory (the parent of
  `.codex-plugin/`).
- hooks manifest: `{ hooks: { <Event>: [ { matcher?, hooks: [ { type:
  "command", command: "./scripts/x.sh" } ] } ] } }`. Command values in path
  form are relative to the plugin directory.
- `.mcp.json`: `{ mcpServers: { <name>: { command, args, env } } }`, the MCP
  server config shape.

## Scope

The gate applies on the install path (install-user.mjs) to a snapshot rel
that meets all of:

- the rel starts with `agents/` (the captured `~/.agents`);
- the file name is one of: `marketplace.json`, `api_marketplace.json`,
  `plugin.json` at path `.../.codex-plugin/plugin.json`, `hooks.json`,
  `.mcp.json`;
- the rel holds no segment `skills` or `managed-skills` (files inside skill
  roots stay with their skill item and its gates). Exact names only: a folder
  that aliases a skill root is the alias gate's item, and the manifest gate
  never reports for it.

Kind match is by file name at any depth under `agents/` (a relocated
personal marketplace still matches), except `plugin.json`, which matches only
as `.codex-plugin/plugin.json`.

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
- The gate runs per file in the plan step (planSnapshotRel, after `forTarget`
  re-rooting), before any write. A rejected or no-origin manifest leaves no
  plan entry, no manifest record, and no conflict: the standard deletion path
  removes a previously installed, record-matching copy.
- Order per file: no-origin first, then structure. A manifest that is both
  uncovered and broken reports `no origin`.

### No origin

`originGate` in lib/data.mjs gains a fourth return field, `covers`, the
coverage predicate it already applies internally:
`covers(rel) -> boolean`. When the data dir holds no `upstreams.json`, no
origin requirement exists and `covers` returns true for every rel. The
existing `fatal`, `uncovered`, `hints` fields keep their shape; sync.mjs is
unchanged.

For a manifest-kind rel, when the data dir holds an `upstreams.json` and
`covers('user/<rel>')` is false, the item is `no origin` (`rule: null`,
`at: null`, report from `gate.hints` when one exists) and the file never
lands. Hooks entry items are not origin-checked; the file item carries the
verdict.

### Structure rules

The gate runs on the `forTarget` bytes. Every problem is one named rule with
a position. `at` holds the JSON location inside the file (for example
`plugins[2].source.path`), never a line number. Problem text follows the
existing gate shape: `<label>: <detail>`.

Common, every kind:

- `manifest JSON unparsable` — the bytes do not parse as JSON.
- `manifest is not a JSON object` — the parsed value is not an object.

Marketplace (`marketplace.json`, `api_marketplace.json`):

- `marketplace plugins is missing` — no `plugins` key.
- `marketplace plugins is not an array` — `plugins` present, not an array.
- `marketplace entry is not an object` — an element of `plugins` that is not
  an object.
- For each entry whose `source.source` is `"local"`:
  - `marketplace source path is not a string` — `source.path` is not a
    string.
  - `marketplace source path is not relative` — the value is absolute in
    either platform form (leading `/`, drive letter, UNC). A stored
    `/root/.agents/...` form re-roots to an absolute `<home>/.agents/...`
    path at this point and rejects here: the confirmed rule requires relative
    marketplace source paths.
  - `marketplace source path escapes the home` — the value is relative but
    resolves, from the manifest's home directory
    (`<home>/.agents/plugins/`), to a path outside `<home>`.
  - Entries with another or missing `source.source` pass: there is no local
    path to check.

Plugin manifest (`.codex-plugin/plugin.json`):

- The path-valued surface keys are `skills`, `apps`, `hooks`, `commands`,
  `agents`, `mcpServers`. Each holds a string or an array of strings.
- Per key and value: `plugin <key> path is not a string`, `plugin <key> path
  is not relative`, `plugin <key> path escapes the home` — same three checks
  as the marketplace source path, resolved from the plugin directory
  (`<home>/.agents/<plugin dir>`). The `hooks` check is the acceptance case:
  a plugin.json whose hooks path escapes the home is rejected with a named
  rule.
- The `interface.*` asset paths (`composerIcon`, `logo`, `logoDark`) stay
  ungated: display metadata, no execution surface.

Hooks manifest (`hooks.json`):

- `hooks table is missing` — no `hooks` key.
- `hooks table is not an object` — `hooks` present, not an object.
- `hooks event list is not an array` — a value under `hooks` that is not an
  array.
- `hooks entry is not an object` — an element of an event list, or of an
  entry's inner `hooks` array, that is not an object.
- `hooks command is not a string` — an inner entry whose `command` is present
  and not a string.
- For each inner entry whose `command` is a string in path form (starts with
  `./`, `../`, `/`, a drive letter, or UNC): `hooks command path is not
  relative`, `hooks command path escapes the home` — same checks, resolved
  from the directory that contains the hooks.json file (at the pinned shape
  that directory is the plugin directory, `<home>/.agents/<plugin dir>`). A
  command not in path form (a bare word such as `npm run x`) passes: it is a
  command, not a path reference.
- Entries: every inner entry is enumerated as an item, whatever its verdict.
  A clean file's entries are listed as items with the file's own install
  status. A failing entry rejects its own item and the file item; the file
  never installs.

MCP config (`.mcp.json` under `agents/`):

- `mcp servers is not an object` — `mcpServers` present, not an object.
- `mcp command is not a string` — a server entry whose `command` is present
  and not a string.
- Command values get no path rules here: a command is an executable
  reference, and an absolute path to a system binary
  (`/usr/local/bin/tool`) is a legitimate form. The omp `mcp.json` treats
  foreign absolute commands as an origin-coverage question, not a structure
  rejection; this kind follows that reading. `args` and `env` values stay
  ungated.

## Readers (fail-before tests per entry path)

The change legalizes a new source shape under the `agents/` tree. The
readers:

1. The install walk (planSnapshotRel in install-user.mjs): the gate itself.
   Fail-before tests below.
2. The origin gate coverage predicate (lib/data.mjs `originGate`): the new
   `covers` field. Tests pin: an upstreams.json path glob covers a manifest
   rel, a non-matching glob does not, a missing upstreams.json covers
   everything, and sync.mjs's use of the other three fields is unchanged
   (sync.test.mjs stays green untouched).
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
  `'plugin'`, `'hooks'`, `'mcp'`, or null, with the scope rules above) and
  `manifestProblems(kind, label, rel, bytes, home)` returning
  `{ problems: [{ rule, at, why }], entries: [{ id, problems: [{ rule, at, why }] }] }`.
  The caller fronts every problem text with its item's own label (the file label, or
  the file label plus the quoted entry id), matching the existing gates' problem
  shape. Plain node only (node:path, JSON) — the zero-deps gate holds. `originGate`
  gains the `covers` field.
- install-user.mjs: in planSnapshotRel, after the `forTarget` call, when
  `manifestKind(planRel)` matches and the rel is outside every skill
  prefix: no-origin check (`gate.covers`), then `manifestProblems`; file
  problems failItem the file item, entry problems failItem the entry item and
  the file item; a rejection returns with no plan entry. The item key and the
  quoted entry suffix follow the MCP server item form.
- install-user.test.mjs: one new self-contained section with its own data dir
  and home (the origin-gate section pattern), guarded by `if (scanned)` with
  `writeStub(0)`, asserting stdout status lines and results-file item
  objects.

## Alternatives considered

- Extend `originGate`'s uncovered universe instead of returning `covers`:
  rejected. The gate would need skill-root and alias context it does not
  hold, and an alias-shadowed manifest would report twice (alias rejection
  plus no origin). The `covers` form keeps the universe where the walk lives.
- Generic path-safety gate over every `.json` under `agents/`: rejected by
  the user in the scope decision; blunter rules, no named per-kind checks.
- Capture-side only: rejected by the user; leaves the reachable install hole
  open.

## Risks

- Format drift: a future Codex shape rename (for example `plugins` moving)
  trips the missing/not-an-object rules. Accepted: the repo's gates fail
  closed, and the reference commit is pinned in this spec. A drift fails one
  item with a named rule, never the run.
- A legitimate manifest that references content outside `~/.agents` but
  inside the home (for example `../skills/` from a marketplace) passes: the
  containment boundary is the home, not the agents root. That is the
  confirmed rule's boundary.
- Windows targets: in-place installs run on Windows, so `path.resolve` sees
  platform-consistent forms; the absolute-form detection covers both
  spellings (leading `/`, drive letter, UNC) on every platform.

## Acceptance checks (tests that fail before the change)

All in one new install-user.test.mjs section, hermetic, offline, no scanner
dependency beyond the standard stub:

a. A plugin manifest at `agents/plugins/foo/.codex-plugin/plugin.json` with
   `hooks: "../../../outside"`: item `user/agents/plugins/foo/.codex-plugin/plugin.json`
   is `rejected` with rule `plugin hooks path escapes the home`; the file and
   nothing around it lands in the home; `fatal` stays false; exit 1.
b. Clean manifests (marketplace with a relative in-home source, plugin.json
   with `skills` and `mcpServers`, hooks.json with one command entry,
   `.mcp.json` with one server) install: files land, statuses are
   `installed`, exit 0.
c. With an `upstreams.json` that does not cover a manifest rel: the item is
   `no origin`, the file never lands; a previously installed, record-matching
   copy is deleted by the next run; with no `upstreams.json` at all the same
   manifest passes on structure alone.
d. A marketplace `source.path` of `/usr/share/evil`: rejected with rule
   `marketplace source path is not relative`.
e. A marketplace `source.path` of `../../../evil`: rejected with rule
   `marketplace source path escapes the home`; `./installed/figma` installs.
f. A hooks.json whose entry command is `../../../evil.sh`: the entry item
   `user/agents/plugins/foo/hooks.json "PostToolUse[0]/0"` and the file item
   are both `rejected`; the file never lands. A clean hooks.json lists its
   entry as an item and installs.
g. Unparsable bytes and a top-level array each reject with
   `manifest JSON unparsable` / `manifest is not a JSON object`.
h. `hooks.json` inside a snapshot skill dir (`agents/skills/demo/hooks.json`)
   is never manifest-gated: the skill item flow is unaffected.
i. `.mcp.json` with `mcpServers: []` rejects with `mcp servers is not an
   object`; `mcpServers` with a non-string `command` rejects with `mcp
   command is not a string`; an absolute `command` passes.
j. Every rule name above is asserted by exact string, so a rename fails a
   test.

Each new test fails before the fix: the ready report states the red run's
command and each test's observed fail. Work turn: `npm run test:mutation`
and `test:mutation:delta` are skipped per AGENTS.md.
