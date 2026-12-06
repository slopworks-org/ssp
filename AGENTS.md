# ssp

Gate: `bun run check`

### Invariants

- **Player-facing text stays Russian:** this repo targets a Russian-speaking Skystreet audience, so keep `README.md` and in-game titles, descriptions, and banners (`repo.config.json`, `mods/*/manifest.json`, UI strings in `mods/*/mod.js`, and `MAP_CONFIG` in `scripts/update-ekb.ts`) in Russian. Do not translate them to English.
- **Browser mod runtime:** `mods/*/mod.js` runs directly inside Skystreet's browser runtime via `activate(api)` with no Node/Bun APIs or external package imports.

### Definition of done

- **English only** across code, comments, docs, commits, issues, and PRs (except localization).
- **Branching & PRs:** never commit to `main` or merge locally; branch off `origin/main` as `<type>/<short-task>` (`fix/`, `feat/`, `refactor/`, `chore/`), one cohesive change per PR, squash-merge on GitHub.
- **PR title & commits:** conventional commit with a required scope (enforced by `.github/workflows/pr-title.yml`; add new scopes there) and zero AI attribution in commits, PR title, or PR body.
- **Before opening:** `bun run check` green, then open the PR and report its URL.
