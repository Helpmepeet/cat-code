# CLAUDE.md

Single-user Claude Code fork: terminal engine in `src/`, Electron app in `app/`.
Many agent sessions share this tree at once.

Start repository work with `docs/maps/WORKSPACE_MAP.md` when present; `docs/` is
local-only. For prompt work, also read `docs/prompts/2026-04-30-prompt-surfaces.md`.

When adopting a Claude Code feature, use verified upstream behavior as the
specification, including what agents are taught and how they recover. Test real
workflows. Document concrete reasons for deviations. For Code Mode, start with
`docs/reference/code-mode.md` when present for product decisions and prior evidence.

## Commands (§3)

Run what covers the change. On a shared change, have workers test their own
paths and assign one owner to run each broad check on the integrated result.
Share the result and rerun when inputs change or an independent check is
needed. In Bash or zsh, use `set -o pipefail` before piping checks to `tail`
so a failed check reaches the caller.

If agent slots fill up, reuse a worker or queue the next batch.
When Mac runners are backed up, stagger CI updates across PRs. After a
runner outage, retry only the affected jobs once capacity returns.

```bash
bun run build:dev:full                 # engine build and lint gates
bun test ./path/to/file.test.ts
bun run test:bounded -- bun test ./path/to/file.test.ts  # macOS, suspected runaway
bun run --cwd app test
bun run --cwd app typecheck
bun run --cwd app typecheck:sidecar
bun run --cwd app renderer:build       # renderer build inputs changed
bun run --cwd app test:slow <group>    # groups in app/scripts/desktopTests.ts
bun run --cwd app test:all             # before packaging
git diff --check && bun run maps:lint  # docs-only changes
```

- Never run bare `bun test` (account suites need file isolation) or `bun test app/`.
  Prefix each test file with `./` or `/`. Bun treats other paths as filters
  that can match stale copies under `tmp/`.
- Root typecheck is already red: add no new diagnostics. Root lint reads only the
  branch diff and skips `app/`.
- `bun run build` and `./cli` need an explicit request. `cat-code exec` covers the
  Claude harness only.
- Sidecars load current code at spawn: while editing `src/` or `app/sidecar/`, do
  not spawn or wake sessions in an open dev app. Main and preload changes need a
  full dev restart.

## Architecture (§5)

Renderer → preload → main → supervisor → Unix socket → Bun sidecar running the real
engine. Unless a redesign is requested, preserve the socket transport, one engine
process per session, raw `AppSessionEvent` fidelity, and separate `appSessionId` /
`engineSessionId`.

- Security lives at the receiving boundary: closed inbound schemas, engine-owned
  permission requests, bounded frames. The renderer never gets raw credentials or
  authors permission rules.
- `app/shared/protocol.ts`: breaking wire shapes bump the version.
- Test engine integration through `src/app-runtime/`, not stubbed tools,
  permissions, or resume paths.
- Features need both the set in `scripts/build.ts` and `feature(...)` consumers.
- Regenerate, never hand-edit: `app/shared/*.snapshot.d.ts`,
  `src/entrypoints/sdk/coreTypes.generated.ts`.
- Raw logs, transcripts, settings, and debug output never enter product model prompts.

## Shared tree

- Unfamiliar edits and untracked files belong to another session. Re-read shared
  files before writing, and check ownership before calling a failure unrelated.
- Stage explicit paths and only your hunks. No stash, sweep-clean, `git add -A`,
  `git add -u`, or `git commit -a`.
- Commit verified work to the current branch without asking, as
  `type(scope): subject`. No branches, worktrees, or PRs unless requested.
- Push only when asked. No history rewrites.

## Live state

`~/.cat-code/`, the account vault, and the running app hold real work; tests use
isolated state. Get authorization for live logins, token refreshes, quota-consuming
probes, launching the dev app, and `test:hardening`. Background GUI driving that does
not take the cursor, focus, or frontmost window is pre-approved. GUI work uses
**Cat Code Dev**.

## Code

- Desktop state uses reducers and read-time selectors; never mutate transcript rows.
- Renderer styling belongs in stylesheets and classes, not inline `style={{}}`.
- A comment should need almost no maintenance. Keep rationale and incident context.

## Performance

Earlier optimizations don't automatically cover new code. When a change adds
or alters rendering, timers, subscriptions, or streaming updates:

- Check the total work it causes (idle and while streaming), not just the
  path you touched. If you can't measure it, say so.
- Preserve object identity for unchanged data so downstream memoization and
  caching remain effective; real changes must still invalidate them.
- Frequent updates (clocks, spinners, streaming text) should not cause
  unnecessary rerendering or repainting of unrelated UI. If a fix only
  makes the work less frequent, say what remains.

## User-visible text (§7)

No em dashes or engineering notes. Status and helper text must change what the user
does or how they read the data. `§7-ok` marks a justified exception to
`app/renderer/src/userVisibleText.test.ts`.

Warnings and notices use the kinds in `docs/migration/decisions/WARNINGS.md`.
`app/renderer/src/warningSurfaces.test.ts` fails on new hand-built ones;
`warning-ok: <reason>` marks a line that is not a warning.
