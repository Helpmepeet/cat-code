---
name: upgrading-models
description: Adds, upgrades, replaces, or retires models in the Cat Code codebase. Use for requests like “add the new Astra,” “replace the old model,” or “change the default model.” Not for switching a chat’s model, comparing models without a code change, account setup, or installing Cat Code.
---

# Upgrade Cat Code models

**A routine replacement in an existing family is one catalog edit, with no test or migration edits.** Start with `src/utils/model/configs.ts`. Read `docs/guides/model-updates.md` if present for the catalog fields and validation details.

1. **Verify the release.** Confirm the provider’s exact wire ID, reasoning levels, context and output limits, and request capabilities from official sources. Distinguish provider limits from Cat Code’s configured budget. Keep unrelated defaults and provider routes unchanged.
2. **Change the catalog.** For Codex, add the successor first in its family. For Claude, add the release and update the appropriate family pointer and retirement target. Keep the predecessor record for historical identity. Existing pickers, routing, and startup migration follow the catalog; don’t bump the migration version for a routine replacement.
3. **Run the proof and required checks.** Run `bun run verify:model-replacement` and `bun run build:dev:full`, plus applicable checks from `CLAUDE.md`. The replacement proof swaps in synthetic releases and checks the picker, Agent, migration, and exact provider request against independent expectations. Regular behavior tests follow the current family; historical fixtures and exact evaluation pins stay pinned. If a stale test names the current release, fix the dependency rather than bumping the literal.

Go beyond the catalog only when the release needs behavior the catalog can’t express, such as a new wire protocol or prompt family. Name that gap before expanding scope. Don’t add billing machinery, change other defaults, or run live requests as part of a routine replacement.

Report the model that now ships in source, what happens to saved selections, and what passed or failed. Offline validation does not establish live account availability or update the installed app.
