# Working in this repository

This repository is public. Write everything in English, for readers outside the company.

## Where documentation goes

- `README.md` is for users: what the plugin does, installing, signing in, checking, limiting, fixing. Keep it under about 150 lines, with no release notes and no internals.
- `CHANGELOG.md` holds version notes: a few short, user-facing bullets per version, newest first.
- `docs/` holds internals, protocols, limits and test records.
- `plugins/loom-memory/README.md` stays short and points to the main README.
- Update the existing text instead of appending to it.
- Don't link to private repositories, or mention internal people, bots, hosts or incidents. State the fact a reader needs.

## Code

- Run `npm run check` before you commit. After changing `plugins/loom-memory/src/`, commit the rebuilt `dist/` too.
