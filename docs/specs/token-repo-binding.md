# The stored token serves the configured repo

The server can store a GitHub token. The token serves only one data repo: the repo that
the operator configured (ALAT-331).

## Behavior

- The server config holds `tokenRepo`: the configured repo as `host/name`, or `null`.
- Only the operator's own imports set `tokenRepo`:
  - `POST /config`.
  - A `POST /api/import` with the key or a login session.
  - The boot import.
- A key-free import does not change `tokenRepo`. The auto-update re-import does not
  change it.
- A path source or a local clone sets `tokenRepo` to `null`.
- During one of the operator's own imports, the token can go to the target of that import.
- All other uses send the token only when the target `host/name` equals `tokenRepo`:
  - the clone and the commit count,
  - the periodic `ls-remote` and the compare lookup,
  - the editor push,
  - the upstream update check. It gets the token only when the stored source is a path
    source or the `tokenRepo` repo.
- The host rules still apply first (`ALATE_GITHUB_HOST`, `tokenHost`).

## Boundaries and error cases

- A config from before ALAT-331 has no `tokenRepo`. At boot, the server sets it one time
  from the stored repo source.
- An import without the token can fail for a private repo. On a native loopback install,
  a new private repo needs an import with the key or a login session.
- The comparison of `host/name` is exact. A difference in case withholds the token.

## Acceptance checks

- `server.test.mjs` 7c: key-free imports, edits, periodic checks and update checks of
  another repo send no token. The configured repo keeps the token, also after a restart.

## Non-goals

- No new UI. A login prompt for a failed key-free import on a loopback bind is separate
  work.

## Risks

- A boot import that has no database approves the stored `repo`. A key-free import
  writes that value only after a clone without the token was successful.
