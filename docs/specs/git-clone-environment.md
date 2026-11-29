# Git clone environment

## Decision and assumptions

The CLI inherits its caller's environment. Runtime Git entries can carry headers or helpers that bypass the token host check.
Alate owns the runtime entries for each Git child that uses `gitAuthEnv`.
Discard these inherited entries rather than append authentication after them.
The server already supplies an allowlisted base environment.

## Behavior

- Copy the supplied base environment. Do not change the base object.
- Remove `GIT_CONFIG_COUNT` and every indexed `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` before any auth branch.
- Preserve other variables, including `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, and `GIT_CONFIG_NOSYSTEM`.
- Disable terminal prompts.
- For an eligible HTTPS URL with a token, add exactly one host-scoped auth entry at index zero.
- Otherwise, add no runtime entries. This includes local paths, file URLs, HTTP URLs, foreign hosts, and invalid host settings.
- Discard malformed counts and stale indexed entries with the same rule. Do not parse inherited counts.
- Keep credentials out of argv and repository config.

## Acceptance checks

- Inject a two-entry base with `gc.auto=0` and `maintenance.auto=false` into clone tests.
- Check eligible auth and every no-auth branch. Check that the base stays unchanged and unrelated variables survive.
- Use real Git to check the resulting config without a network request.
- Add a fixed-seed property for inherited runtime entries.
- Run `GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false node clone.test.mjs`.
- Run the exact verified chain from `AGENTS.md`.

## Non-goals

Do not change host policy, token sources, clone arguments, global config policy, or server environment allowlists.
