# How alate works

alate provisions an [omp](https://github.com/can1357/oh-my-pi) agent on any machine: global agent rules, the omp user layer, and per-project agent-context snapshots. alate ships no rules or user-layer content of its own, but it does ship the skills vendored from Ottr's `.agents/skills` at the pinned commit (below). All content lives in a private data repo of yours; `examples/data/` is the starter template. Two parts do the work:

- **CLI scripts** run on a machine: `sync.mjs`, `install-user.mjs` and `install-projects.mjs` install from the data repo; `sync-user.mjs` and `sync-projects.mjs` capture machine state into it.
- **A provisioning server** (`server.ts`, Fastify) stores a snapshot of the data repo in SQLite, runs the install scripts against it, and serves a web dashboard (`web/`) for import, edits, and update checks.

Run the server with `docker compose up -d` (image `ghcr.io/ottr-ai/alate`) or `node server.ts` (Node type stripping, no build step). The default bind is `127.0.0.1:4570`.

## Architecture

```mermaid
flowchart LR
  dataRepo["Your data repo (examples/data is the template)"]
  lib["Shared plumbing (lib/data.mjs)"]
  sync["sync.mjs - rules install"]
  installU["install-user.mjs - user layer and workers"]
  installP["install-projects.mjs - project files into the checkouts"]
  captureU["sync-user.mjs - capture user/"]
  captureP["sync-projects.mjs - capture projects/"]
  server["Provisioning server (server.ts, Fastify)"]
  db["Snapshot store (SQLite alate.db)"]
  dash["Dashboard UI (web/)"]
  updates["Update checker (lib/updates.mjs)"]
  upstreams["Upstreams (GitHub, npm, OSV, CISA, CERT-EU)"]
  home["Provisioned home (.omp and .ottr in the home volume)"]
  layers["Layer (.alate/layers/<commit>-<n>)"]
  current["Current link (.alate/current)"]

  captureU -->|"writes the user/ snapshot"| dataRepo
  captureP -->|"writes projects/ snapshots"| dataRepo
  lib -->|"path guards, fingerprints, git auth"| sync
  lib --> installU
  lib --> captureU
  lib --> captureP
  dataRepo -->|"rules and user/ and workers/"| sync
  dataRepo -->|"user/ and plugin lockfiles and workers/"| installU
  server -->|"runs sync.mjs on the stored snapshot"| sync
  server -->|"runs install-user.mjs on the stored snapshot"| installU
  server -->|"runs install-projects.mjs on the stored snapshot"| installP
  server -->|"state and files rows"| db
  dash -->|"calls /api/import, /api/file, /api/state"| server
  server -->|"daily checkUpdates()"| updates
  updates -->|"release and advisory requests"| upstreams
  installU -->|"writes a new layer"| layers
  layers -->|"atomic symlink rename"| current
  current -->|"turns read the active layer"| home
```

- **Data repo** — `examples/data/` (starter template; layout documented in README "Data repo layout"): root `*.md` rules, `user/` home snapshot, `projects/projects.json` + `projects/<name>/`, `workers/<project>/` + `workers/_all/`, `upstreams.json`.
- **Shared plumbing** — `lib/data.mjs`: `resolveDataDir` (`--data <dir>` | `--repo <owner/name[@ref]>` | `$ALATE_DATA` | `../agent-data`; the repo form also accepts `<host>/owner/name[@ref]` for a GitHub Enterprise Cloud tenant or Enterprise Server host, or a full `https://` URL), arg parsing, content fingerprints, Windows-to-Linux config adaptation (`forTarget`), path guards (`checkDestination`, `assertSourceInside`, `safeRel`), git auth (`gitAuthEnv`, `cloneCommand`), GitHub host helpers (parsing `github.com` by default, `ALATE_GITHUB_HOST` as the ambient default, and the API base mapping: `github.com` → `api.github.com`, `*.ghe.com` → `api.<host>`, other hosts → `<host>/api/v3`), secret redaction, the fail-closed `yamlProblems` scanner.
- **sync.mjs** — installs data-repo root rules into the omp rules dir (`$PI_CODING_AGENT_DIR/rules`, else `~/.omp/agent/rules`); hidden-character scan, `upstreams.json` origin gate, install manifest `target/.alate-installed.json`, deletes dropped rules that nobody edited.
- **install-user.mjs** — restores `user/` onto the home (`~/.alate/installed.json` manifest; refuses changed files without `--force`); applies sync.mjs's hidden-character gate to every `*.md`/`*.mdc` in the snapshot, in any letter case (agent context such as `AGENTS.md` loads as always-on instructions too, and a case-insensitive filesystem opens `RULES.MD` where omp reads `RULES.md`) and the frontmatter-description rule gate to `omp/agent/rules/`; scans every skill snapshot with a pinned SkillSpector build (`SKILLSPECTOR_REF`, fail-closed; a skill's own baseline accepts a finding above MEDIUM only with an entry in `skillspector-reviews.json`, see `specs/skillspector-reviewed-acceptances.md`); installs every skill folder vendored from the pinned `.agents/skills` tree in `lib/shipped.mjs` (`shipped/ottr/`; an accepted data repo skill of the same name wins, and the scan gate applies to them like snapshot skills); installs plugins with `bun install --frozen-lockfile`; provisions `workers/` additions to `~/.ottr/workers/<project>/`. With `ALATE_LAYER=1` or `--layer`, it installs into a fresh `.alate/layers/<commit>-<n>` folder and switches the `.alate/current` symlink by one atomic rename; a failure before the switch deletes the fresh layer and leaves current unchanged, and the first layer over an in-place home takes the machine part of `config.yml` from the home.
- **sync-user.mjs** — captures an allowlist of home items into `user/`; a missing item is `not present`, never an error, and a home with nothing present captures nothing; refuses credential-shaped values and secret-named keys that hold literals; drops deployment blocks (`hindsight:`/`alate:`) from `config.yml`; stores every absolute path in a captured JSON file in one POSIX form under the snapshot home `/root` (see `specs/stored-json-path-form.md`), so a sync from Windows and a sync from Linux write equal bytes; leaves a child of every captured skill root (`.agents/skills`, `.omp/agent/skills`, `.omp/agent/managed-skills`, the bridge link `.omp/agent/skills -> .agents/skills` included) out of the capture only when its bytes equal the vendored shipped copy (an edited skill captures), and refuses the capture when the vendored tree is unreadable; its baseline at `<home>/.alate/captured-user.json` keeps the snapshot when only the snapshot changed elsewhere, and refuses the run when a file changed on both sides.
- **sync-projects.mjs** — copies each project's context files (per `projects/projects.json`) into `projects/<name>/`; its baseline at `<workspace-root>/.alate/captured-projects.json` refreshes the machine copy when only the snapshot changed elsewhere, and refuses the run when a file changed on both sides.
- **install-projects.mjs** — installs the files that `projects/projects.json` lists from `projects/<name>/` into the workspace checkouts (`--root`; the server derives it from a path source's parent folder, and the `projectsRoot` config value wins). The snapshot wins over a changed machine copy, and every write is logged; snapshot `.md`/`.mdc` items pass the hidden-character gate the sibling scripts apply to agent context, and a laced file stays out per item; see `specs/install-projects.md`.
- **License gate** — `license-gate.mjs`: fails when a `package-lock.json` entry has a missing or non-allowlisted `license` field (SPDX expressions split on AND/OR/WITH).
- **Provisioning server** — `server.ts`: key-authenticated API, snapshot store, dashboard host. Tables `state` and `files` (created in `server.ts`); update tables from `lib/updates.mjs` (`initUpdates`). Config in `server-config.json`; first start prints the API key.
- **Snapshot store** — `alate.db` (SQLite via `node:sqlite`): `files` holds every data-repo file; `state` holds dashboard state; `updates`, `update_seen`, `osv_cache` hold update-check state.
- **Dashboard core** — `web/dashboard.mjs` (transport-free): `importSource` (clone or local import into SQLite), `snapshotData` (materialize the snapshot to a temp dir), `applyFileEdit` (base-hash-checked writes that commit and push), inventory scan.
- **Browser UI** — `web/index.html` shell, `web/app.js` client (overview, file index, editor with proof marks, updates, settings), `web/style.css` (Galley Proof theme), `web/diff.mjs` (line diff), `web/sw.js` (network-first offline shell), `web/manifest.webmanifest` + `web/icons/` (installable PWA), self-hosted fonts served from `node_modules` at `/fonts/`.
- **Update checker** — `lib/updates.mjs`: one record per `upstreams.json` item; tiered age gates (7 days, or 2 days for a CVE-claiming release, or 0 days when OSV/CISA/CERT-EU corroborate); sources: GitHub releases, npm registry, nodejs.org, chrome-for-testing, OSV, CISA RSS, CERT-EU. A path or branch row counts its 7 days from the checker's first sight of the head commit, so every new commit restarts the wait. Every vendored skill folder in Ottr's pinned `.agents/skills` tree (`lib/shipped.mjs`, repo `ottr-ai/ottr`) also gets a row with the same 7-day gate; the row is suppressed when the snapshot holds a skill of the same name.
- **Provisioned home** — the compose `home` volume (`compose.yaml`, `Dockerfile`); the image carries the pinned SkillSpector build.
- **CI** — `.github/workflows/install.yml` (fresh install from `examples/data`), `.github/workflows/sync.yml` (self-check chain), `.github/workflows/release.yml` (image to ghcr.io on a release).

## Main use case: provision a fresh machine

The prepared flow: capture with `sync-user.mjs` once on the machine that already runs omp, then import and provision from the dashboard.

```mermaid
sequenceDiagram
  participant admin as Admin browser (web/app.js)
  participant server as Server (server.ts)
  participant store as Snapshot store (web/dashboard.mjs, alate.db)
  participant sync as sync.mjs
  participant install as install-user.mjs
  participant installP as install-projects.mjs
  participant workspace as Project checkouts (/workspace/<project>)
  participant home as Container home (compose home volume)

  admin->>server: POST /api/login with the app key
  server-->>admin: session cookie
  admin->>server: POST /api/import with repo owner/name
  server->>store: importSource clones the repo and scans the inventory
  store-->>server: files and state rows, importedSha set
  admin->>server: POST /provision
  server->>store: snapshotData materializes the snapshot to a temp data dir
  server->>sync: node sync.mjs --data with the temp dir
  sync->>home: rules into the omp rules dir plus .alate-installed.json
  server->>install: node install-user.mjs --data with the temp dir
  install->>install: SkillSpector scans every skill snapshot, fail-closed
  install->>home: user/ and workers/ into a new .alate/layers/<commit>-<n>
  install->>home: atomically renames the .alate/current symlink to the new layer
  install-->>server: exit code and output with secrets redacted
  server->>installP: node install-projects.mjs --data with the temp dir, --root from projectsRoot or the path source
  installP->>workspace: the listed files that changed since the last provision
  installP-->>server: exit code and output
  server-->>admin: ProvisionResult list, provisionedSha set to importedSha
```

- **Admin browser** — `web/app.js` (`api()` helper, login view, source form); `POST /api/login` exchanges the key for a session cookie because phones cannot set headers.
- **Server** — `server.ts`: `provision()` materializes the snapshot, spawns each script in `SCRIPTS` and stops at the first nonzero or null exit code, so the result list holds only the scripts that ran; caps and redacts output; auth: Bearer key always, dashboard routes key-free on a loopback bind only, and a loopback write also needs a same-origin `Origin` header or a same-host `Referer` (`dashGuard`). A loopback bind also refuses non-loopback `Host` headers (DNS rebinding).
- **Snapshot store** — `web/dashboard.mjs`: `importSource`, `snapshotData`, `applyFileEdit`; SQLite tables in `server.ts` and `lib/updates.mjs`.
- **sync.mjs / install-user.mjs / install-projects.mjs** — the same CLI scripts a host runs by hand; the server passes `--data <temp snapshot dir>`, and to `install-projects.mjs` also `--root <workspace>` when it knows one.
- **Container home** — `compose.yaml` volume `home` mounted at `/root`; `state` volume holds `server-config.json` and `alate.db`. A turn resolves `.alate/current` once at its start and keeps that layer for its whole life.

## Life cycle of the stored snapshot

The server tracks two commits: `importedSha` (what the snapshot holds) and `provisionedSha` (what the home was built from), plus the `remoteSha` the update check sees. Names come from `server.ts` (`Config.update`, `dashState.source`).

```mermaid
stateDiagram-v2
  [*] --> unconfigured
  unconfigured --> imported: POST /api/import stores the snapshot
  imported --> provisioned: POST /provision sets provisionedSha
  provisioned --> pendingReimport: a re-import or a file edit changes importedSha
  pendingReimport --> provisioned: POST /provision again
  provisioned --> behind: update check sees a newer remoteSha
  behind --> pendingReimport: re-import refreshes the snapshot
```

- **unconfigured** — fresh server, `dashState.source` null (`server.ts` startup); `/health` reports it.
- **imported** — `POST /api/import` (`importSource`, `web/dashboard.mjs`) stored the snapshot; `importedSha` set.
- **provisioned** — `POST /provision` succeeded; `server.ts` sets `config.update.provisionedSha = importedSha`.
- **pendingReimport** — `importedSha` differs from `provisionedSha` (`pending` in the `/health` payload); an edit through `PUT /api/file` or a re-import lands here.
- **behind** — `dashCheck`/`updateCheck` saw a newer `remoteSha` (`available` flag in `/api/updates`); with `autoUpdate` enabled, `dashCheck` re-imports on its own, which makes the snapshot `pendingReimport`.

## SkillSpector pin bump

A v2 baseline fingerprint binds the `scanner_version` that wrote it. When the scanner version changes, no fingerprint applies, and every accepted finding comes back as a new finding (2026-11-28: 54 skills left the layers for about 11 hours). Thus the pin moves in lockstep (`specs/baseline-version-lockstep.md`):

1. Change `SKILLSPECTOR_REF` in `install-user.mjs`, `Dockerfile`, and `.github/workflows/install.yml` to the new tag.
2. Change the gate REF in the data repo (`.githooks/skillspector-scan.sh`) to the same tag.
3. Regenerate every shipped baseline with the new scanner: the data repo skills and `shipped/ottr/` in this repo. Each `.skillspector-baseline.yaml` must name the new `scanner_version`.
4. Merge the data repo change and the alate change together.

Two checks hold the rule:

- `install-user.test.mjs` fails when a baseline under `shipped/` or `examples/data/` names another version than the pin.
- `install-user.mjs` refuses the whole run before any scan when a data repo baseline names another version than the pin. The live layer stays.

If a scanned skill still meets a baseline of another version, the scan result is `inconclusive` with rule `baseline version mismatch`. The skill keeps its previous copy. The provision record counts the skills that a run lost against the previous layer (`lostSkills`), and the dashboard shows that number.

## Limits

Read at the level of structure and control flow: the script bodies, `server.ts`, `lib/data.mjs`, `lib/updates.mjs`, `web/dashboard.mjs`, `web/sw.js`, `web/diff.mjs`, and the section layout of `web/app.js`. Not read: the test files (`*.test.mjs`), the full text of `web/style.css`, the icon assets, `tsconfig.json`, and the full body text of the CI workflow files beyond their headers.
