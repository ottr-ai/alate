# Agent layer switch: install into a new layer, switch atomically

Alate-side contract for card ALAT-63. The ottr card OTTR-451 owns the runner-side spec
(`docs/specs/agent-layer-switch.md` in the ottr repo); this file records the shared read
paths and the alate decisions. If the two specs disagree, the ottr spec wins and this file
gets the change.

## Why

`install-user.mjs` writes the agent layer in place into the shared home volume (`/root`,
shared by the ottr server and both workers). A provision must wait for an idle board, and a
busy board waits for hours. With layers, a provision never waits and never touches a file a
running turn reads: it installs into a new folder, then one atomic rename makes it live.

## Layout in the shared home

- Base: `<home>/.alate`
- Layer mode resolves the home once to its real path (through the longest existing
  prefix, so a fresh home still resolves): a `--home` given relative or through a symlink
  behaves exactly like the path it resolves to — the switch link and the shared-state
  links carry absolute targets under the resolved home, and clean-up keys its keep set by
  layer id. Non-layer mode keeps the home as given.
- Layers: `<home>/.alate/layers/<id>`
- Layer id: `<commit>-<n>`. `<commit>` is the first 12 hex characters of the installed
  commit: `install-user.mjs` uses `--commit <sha>` when given — the server passes the
  imported commit of a repo source, and a value that is not 40 or 64 hex characters
  refuses the run before any write — else `git -C <data-dir> rev-parse HEAD`. A data dir
  without git, a path-source provision, and a CLI run without `--commit` use `nogit`. `<n>`
  continues the highest counter already on disk for that commit, starting at 1. The counter
  is exact for each length of digits (BigInt), so a planted large counter cannot round the
  next name back onto the planted name.
- Switch link: `<home>/.alate/current`, a symlink with an absolute target. It exists only as
  absent or as a symlink; anything else refuses the run before any write.
- In-use record: `<home>/.alate/in-use.json`, shape `{"layers": [{"id": "<id>", "since": 1795000000000}]}`.
  The runner maintains these lease entries (see "Turn pinning"). Alate uses each entry's `id` for retention.
  The `since` timestamp is runner metadata. Alate does not expire leases from this value.

## Layer contents (the allowlist)

A layer holds exactly what a provision ships today:

- the `sync-user.mjs` ITEMS snapshot (`.omp/agent` config, skills, managed-skills,
  extensions, plugins manifests, `.omp/marketplaces.json`, `.agents`, `.pi/agent/pix.json`),
- the data-root rules, installed by `sync.mjs` into `<layer>/.omp/agent/rules`,
- the per-project worker lists (`workers/<project>/{apt.txt,tools.json,env.txt,requirements.txt}` →
  `<layer>/.ottr/workers/<project>/`).

Per-layer records: `<layer>/.alate/installed.json` (user snapshot fingerprints) and
`<layer>/.omp/agent/rules/.alate-installed.json` (rule fingerprints). Each layer starts
fresh from the snapshot, so its records start empty and describe only that layer.

## Shared state: the link set

State that is not part of the layer stays in the shared home and is shared by every layer.
Each new layer gets symlinks back to the shared paths, so a turn that runs with
`HOME=<layer>` reads and writes the same state as today:

- File links: `.omp/agent/agent.db` (worker credential store), `.gitconfig`,
  `.pi/agent/optimizer.json` (pix machine-local runtime toggle).
- Directory links: `.omp/oauth`, `.omp/sessions`, `.omp/agent/sessions`,
  `.omp/agent/memories`, `.omp/memories`, `.config` (gh config), `.cache`, `.bun`.

Rules for the links:

- Targets are absolute paths under `<home>`. Missing parents of a target are created.
- A missing target stays a dangling link; the first write through it creates the target, the
  same as a fresh home today.
- A layer path the snapshot itself ships is left as snapshot content (no link) and reported
  in the run output, so a future allowlist change cannot silently drop shared state.
- The sessions and memories lists carry both known spellings on purpose; trim the list when
  the ottr side pins the real omp layout.

## Install order (layer mode)

1. Preflight: `current` must be absent or a symlink; otherwise refuse before any write.
2. Plan from the snapshot. The content gates (Markdown rule gate, worker list validation)
   run before any write, exactly as today.
3. Create `<home>/.alate/layers/<id>`. The run creates each path component below the home
   one at a time and never through a symlink. The layer dir itself must not exist yet, not
   even as a dangling link. A planted entry at the layer path, or a symlink at `.alate` or
   `.alate/layers`, refuses the run, and the run does not delete the planted entry. The run
   creates `<layer>/.omp/agent/rules` the same way before step 4. The run records the
   device and inode of the layer dir. Each later write, the scan clean-up, the plugins
   install, the link set, and the switch first check that the layer path still names the
   recorded layer dir. A layer that a turn replaced (by a symlink or by a fresh dir) refuses
   the run, and the failure path leaves the replacement in place.

   Containment rule: a write lands in the layer only when the layer root has its recorded
   identity and the path from the home to the file has no symlink. The identity of the
   target dir alone proves nothing, because a turn can move that dir into a replacement
   layer, and the dir keeps its inode.
4. Rules: spawn `node sync.mjs <layer>/.omp/agent/rules --data <dir> --within <home> --layer
   <layer> --pin <dev:ino>`. The three options go together. With them, each sync write
   refuses a symlink on its whole path below the home, and refuses when the layer dir has a
   different identity. Its gates stay fail-closed; a failure surfaces its error text,
   deletes the layer folder, and exits non-zero with `current` unchanged.
5. Write the user snapshot and the worker lists into the layer (conflict rule below).
6. SkillSpector scan of the skills inside the installed layer, same pin, same flags
   (`--no-llm --fail-on-findings --use-shipped-baseline`). A failed scan deletes the layer
   folder and leaves `current` unchanged.
7. Plugins: `bun install --frozen-lockfile --backend copyfile --linker hoisted` with cwd `<layer>/.omp/plugins`,
   so `node_modules` of a running turn never change (unless `--skip-plugins`). While bun
   runs, `<layer>/.omp/package.json` holds a barrier with empty `workspaces`: bun ends its
   workspace-root search there, so a `package.json` that a turn plants higher in the home is
   never adopted as the root, and its scripts never run. An entry that already sits at the
   barrier path moves aside and comes back after the install. Every barrier step resolves
   `.omp` by path, so the provisioner pins `.omp`'s directory identity before the barrier
   write and refuses the run before the next barrier step when a turn swaps `.omp` for
   another directory or a symlink while bun runs; the clean-up's unlink and the aside
   restore never touch a path through a swapped `.omp`. The install
   runs with `--ignore-scripts` unless the data repo ships a `plugins-allow-scripts` marker
   at its root, and the spawn environment is an explicit allowlist, so server secrets never
   reach bun or a lifecycle script. Bun gets an empty private `HOME` and `XDG_CONFIG_HOME`,
   an empty user `.npmrc`, and `--config` with the snapshot's `omp/plugins/bunfig.toml` or
   an empty private file. Thus a bunfig that a turn writes into the home or the plugins dir
   never loads: its `[install.security]` scanner module runs even with `--ignore-scripts`
   (Bun 1.4.2). The copyfile backend and the hoisted linker keep every
   snapshot file single-linked (bun's isolated linker, the default for a manifest with
   workspaces, hardlinks `file:` deps whatever the backend), so the alias guards on machine reads never refuse a link the provisioner
   created itself. A failure deletes the layer folder and leaves `current` unchanged.
8. Create the link set in the layer.
9. Switch: create a temporary symlink in the base dir, then `rename()` it over `current`.
   POSIX rename is atomic; a reader sees either the old or the new target, never a gap.
10. Clean-up (below).

Any failure before step 9: the new layer folder is deleted, `current` is unchanged, exit is
non-zero. A failure after the switch changes nothing about the switch itself.

## Machine part of config.yml, and machine changes

- The current layer's top-level `hindsight:`/`alate:` blocks ride onto the new layer's
  `config.yml` (the same `splitDeploymentBlocks` merge the in-place mode does). A first
  layer with no current layer gets none, like a fresh home — unless the home holds an
  in-place install: the first layer over an in-place home reads the machine part of
  `config.yml` from the home itself, so the blocks and the machine edits of `config.yml`
  survive the migration to layers. Every other file starts from the snapshot in that
  case. The home's `installed.json` is the migration baseline for `config.yml`: a home
  `config.yml` that still holds what the in-place install wrote — compared modulo the
  deployment blocks and the memory backend entry — takes the snapshot, so a stale
  pre-layer config never freezes. A record that an alate older than the strip wrote
  hashes the entry as part of the snapshot it installed, so a home that holds exactly
  those bytes (deployment blocks aside) matches its record too. A machine edit still
  wins, and its kept bytes lose the backend entry like any kept `config.yml`.
- A machine change in the current layer that goes beyond the deployment blocks: machine
  state wins. The new layer keeps the machine bytes for that file, and the run reports each
  kept path. `--force` takes the snapshot instead; the deployment blocks still ride along.
  This is how a machine edit such as the entry script's top-level `memoryBackend:` key
  survives every switch, wherever in the file it sits. The memory backend itself is a
  deployment choice (OTTR-453): the board injects it at spawn time. Capture strips the
  `backend:` entry under the top-level `memory:` key, install drops the entry from the
  snapshot, a kept `config.yml` loses the entry the same way, and the layer comparison
  of the machine file ignores the entry, so it never rides along with the machine part.
  The `customDirectories:` entry under the top-level `skills:` key goes the same way from
  the snapshot and from a kept `config.yml`: the skill gates check only the `skills` and
  `managed-skills` folders, so a folder named there would load skills that no gate saw.
  If a kept `config.yml` fails the YAML syntax gate after that drop, the snapshot
  replaces it.
- Plugin install files are the exception: a machine change to anything under
  `omp/plugins/` never rides into the new layer. The provisioner itself runs `bun install`
  over the plugins tree — manifest, lockfile, patches, `file:` dependency sources, and
  lifecycle script bodies — so the snapshot always wins and a note names each file. A
  `file:` dependency in a plugins manifest or in a workspace member's manifest points bun
  at snapshot bytes outside the plugins dir; the whole target tree counts as a plugin
  install file too. The targets resolve from the snapshot manifests only — the root
  manifest, every workspace member its `workspaces` globs name (full glob semantics:
  `*`, `?`, `[...]` classes, brace groups, full `**` segments), and each target's own
  manifest, transitively. A spec resolves against the manifest dir's path in the home, so `..` may
  leave the rel namespace and re-enter it (`file:../../.omp/agent/x`); the final path maps
  back to its snapshot rel, and a walk that lands above the layer root protects nothing.
  A deliberate change goes through a data-repo commit.
- A machine-kept JSON/YAML file can hold absolute paths that were re-rooted into the live
  layer at its install. The copy re-roots them into the new layer, so clean-up can delete
  the live layer; paths into the shared home stay shared.
- The report labels compare the live copy with the new layer's bytes after re-rooting: a
  file whose only difference from the snapshot is the layer prefix in re-rooted paths
  stays `unchanged`.
- A path the snapshot dropped is simply absent from the new layer. Nothing is deleted from
  the current layer; a pinned turn keeps reading it. The summary counts the live layer's
  dropped files as `deleted`.
- Machine-side reads in layer mode never follow an alias out of the live layer. An agent
  turn runs with `HOME=<live layer>` on the shared home volume, so it can replace a
  snapshot path, or the layer's own install record, with a symlink, hard link, or special
  file whose target the layer must not read (`/state`, `/proc`). Each machine-side read
  goes through `readMachineFile` (lib/data.mjs). It runs the same `checkDestination` guard
  that the write side applies against the read path. Then it opens the file one time with
  `O_NOFOLLOW`, checks the open fd with `fstat` (regular file, one link), and reads the
  bytes from that fd. On Linux, the fd path must also be the checked path. All later
  uses take these bytes, so a link that a turn swaps in after the check fails the open
  with `ELOOP`. A violation refuses the whole run before any write, exactly like an
  alias at a destination. A first layer over an in-place home applies the same guard to
  the home's `config.yml` before the migration reads it.

## Captured absolute paths

Captured JSON/YAML config can hold absolute paths into the capture home: `catalogPath` in
`.omp/marketplaces.json`, MCP args, plugin paths. Layer mode re-roots every occurrence that
starts at `<home>/` to `<layer>/` while installing `.json`, `.yml`, and `.yaml` files. The
rewrite fires only behind a boundary (a JSON string start, whitespace, or `:`), so a path
fragment inside a longer word never changes. A pinned turn then reads its own layer's file
under the path it expects; a test proves it with `marketplaces.json`. Non-layer installs
keep the bytes exactly as today. Captures must not run with `HOME` inside a layer: a
capture that reads layer files would ship layer-prefixed absolute paths into the snapshot,
and no re-root can repair a foreign layer id.

## Turn pinning (ottr side)

- At turn start the runner resolves `realpath(<home>/.alate/current)` once and passes that
  absolute path as the turn's `HOME` for the whole turn (`PI_CODING_AGENT_DIR` derives from
  it). It never re-reads `current`, so a later switch never touches the turn.
- Before it spawns the turn, the runner adds a lease entry with `id` and `since` to `in-use.json`.
  When the turn ends, the runner releases its lease. A runner without a lease must not use `current`.
- Runner lease acquisition and release remain outside this Alate change.

## Clean-up

After a successful switch, delete `<home>/.alate/layers/<name>` only when all of these hold:

- `<name>` matches the layer-id shape (`<12-hex|nogit>-<digits>`),
- it is not the new layer, not the realpath of `current`, and not the previous target,
- no lease entry in `in-use.json` names it through the entry's `id`.

`current` and the previous target always remain. Multiple entries protect all their layer ids.
Duplicate ids have the same effect as one entry. Alate does not use lease age to authorize deletion.

Alate accepts a registry object with a `layers` array. Each entry must be an object with a valid layer `id`.
An array entry, a missing id, a non-string id, or an id outside the layer-id shape makes the registry unusable.
A null root, an array root, or a missing or non-array `layers` field also makes it unusable.
The obsolete string-entry shape is not a second registry protocol.

If the registry is unreadable or unusable, delete no layers and report the reason.
An absent registry permits cleanup, as before. A valid empty `layers` array also permits cleanup.
These rules assume that the runner records every live lease. Stale leases cost disk space but do not authorize deletion.

## Activation

- `install-user.mjs`: the `--layer` flag, or `ALATE_LAYER=1` in the environment. The server
  passes its environment to the scripts it spawns, so compose turns layer mode on without a
  server change.
- `compose.yaml` sets `ALATE_LAYER=1` on the `alate` service.
- `GET /health` reports layer mode in its body: `layers` is `true` only when
  `ALATE_LAYER=1` is set in the server environment, `false` otherwise. The field is the
  contract with Ottr: the board provisions without its idle wait only when the health
  body carries `layers: true` (see Ottr's `docs/specs/agent-layer-switch.md`).
- The server's provision pipeline is unchanged: `sync.mjs` still installs the data-root
  rules into the real home (the fallback for runners that do not pin), and
  `install-user.mjs` additionally builds and switches the layer.
- Non-layer mode stays byte-for-byte today's behavior, including every error message.

## Acceptance checks

- Happy path: a layer-mode provision creates `layers/<commit>-1`, switches `current` to it
  by symlink, writes the per-layer records, installs rules through `sync.mjs`, and creates
  the link set.
- A failed scan (findings or missing scanner) keeps `current` on the old layer, deletes the
  failed layer folder, and exits non-zero.
- A failed rules install (bad data-root rule) behaves the same.
- A second provision switches to `<commit>-2` and keeps the previous layer; a third deletes
  the oldest one.
- Clean-up preserves the exact sentinel bytes in a leased layer older than the previous target.
  A separate assertion proves that clean-up deletes an unleased stale layer.
- Runner-shaped records cover multiple entries and duplicate ids.
- Unreadable and unusable registries preserve all layers. Absent and valid empty registries permit cleanup.
- A pinned turn: resolve `current` before the provision, snapshot the tree, provision, the
  pinned tree is byte-identical and still resolves.
- Machine part: a machine-edited `config.yml` with deployment blocks carries the blocks and
  keeps the machine bytes in the new layer; `--force` takes the snapshot and still carries
  the blocks; block content never reaches the output.
- Migration: the first layer over an in-place home keeps the home's deployment blocks and
  the machine edits of `config.yml` in the new layer.
- Plugins: a turn-edited plugins/package.json with a planted postinstall keeps the snapshot
  bytes in the new layer, and the postinstall never runs; the run notes each ignored file.
  A turn-edited script body (hook.js behind a snapshot postinstall) and a turn-edited
  `file:` dependency source outside the plugins dir — direct, transitive, through a
  workspace member's own manifest named by a partial wildcard glob (`w*`), and spelled
  via the layer root (`file:../../.omp/agent/x`) — take the snapshot bytes the same
  way, so the provisioner never reads or runs turn-edited bytes.
  The plugins install runs `--ignore-scripts` with an allowlisted environment unless the
  data repo ships `plugins-allow-scripts`; the marker opts in, the allowlist stays, and
  with it on the snapshot hook runs and the turn edit still never does.
- A machine-kept file holding a re-rooted path lands pointing into the new layer, never
  into the live one that clean-up deletes.
- Captured paths: a `catalogPath` under the home prefix lands re-rooted into the new layer.
- A symlink planted on a snapshot path, or on `<live>/.alate/installed.json`, in the live
  layer refuses the run before any write, keeps the old current, and never copies the
  target's bytes into the new layer. The same is true for a symlink that replaces the file
  after the check and before the read.
- An inconclusive restore copies the live bytes back through the same guarded writes
  (specs step 3): a restored subdirectory or file a turn swaps for a symlink mid-copy, or
  a fresh layer a turn replaces mid-copy, refuses the run, and no restored byte lands
  outside the layer.
- `current` as a real directory refuses the run before any write.
- A symlink planted at `layers/nogit-9007199254740992` does not receive the layer: the run
  switches to `layers/nogit-9007199254740993`. A symlinked `.alate/layers` refuses the run,
  and the link target receives no file.
- While the test gate holds the nested sync, a turn renames the layer away and puts one of
  these at the layer path: a symlink to the old layer, a fresh dir, or a fresh dir that holds
  the moved original rules dir. The sync refuses, no rule lands in either dir, the
  replacement stays, and `current` does not switch.
- The non-layer suite (`install-user.test.mjs`) passes unchanged.

## Non-goals

- No change to the SkillSpector gate or its pin.
- No change to the data repo layout or the capture allowlist.
- No migration of an existing real `current` directory.
- The ottr side (idle-gate removal in `alateProvisionTick`, the board seed of
  `OTTR_BOARD_OMP_HOME`, the entry script, turn pinning) is owned by OTTR-451.

## Risks

- The ottr server, both workers, and the alate container write the shared home as one user
  (`/root`). Thus file modes cannot keep a turn out of a layer that the provisioner builds.
  A symlink that alate follows resolves in the mount namespace of the alate container.
- Mitigation: each layer-mode write (`writeFileInside` in `lib/data.mjs`) checks the
  recorded identity of the layer dir, creates its missing dirs without a symlink below the
  home, repeats `checkDestination` from the home immediately before the open, and opens
  with `O_NOFOLLOW`. The layer record opens with `O_EXCL`. `sync.mjs` writes its rules and
  its record the same way, with the home as root and the layer dir identity as pin.
- Limit: Node has no `openat`. A turn that swaps a dir component between the last check
  and the open can still redirect one write. The plugins install (`bun`) and the
  SkillSpector scan check the layer identity before they start, but not during their run.
- Alternatives considered: build the layer in a `mkdtemp` dir and rename it into `layers/`.
  Rejected: the shared home has no dir that only the provisioner can write, and a dir
  outside the volume cannot be renamed into it. The exclusive create already refuses
  each planted layer path.
