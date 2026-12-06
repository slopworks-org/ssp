# ssp

Slopworks Skystreet Packs: a catalog of maps (`.flymap`) and mods (`.flymod`) for [Skystreet](https://github.com/Webring/skystreet).

### Commands

```bash
bun run check                    # typecheck + lint + format:check + knip + test; the gate
bun run format                   # format TS, JS, and JSON files with Prettier
bun scripts/update-ekb.ts        # incrementally rebuild maps/ekb.flymap from OSM edits
```

`lefthook install` (run automatically by `bun install`) sets up a pre-commit hook that runs `oxlint` and `prettier --check` on staged files (`lefthook.yml`). `LEFTHOOK=0 git commit` skips it once.

### Layout

- `repo.config.json`: catalog title and description for Skystreet's repository browser.
- `maps/`: pre-built `.flymap` archives (`ekb.flymap`).
- `mods/`: mod source directories containing `manifest.json` and `mod.js` (`mods/nuke/`).
- `scripts/update-ekb.ts`: incremental OSM updater for `maps/ekb.flymap` (reads/patches `../skystreet/data/raw/` and invokes `../skystreet/scripts/build-osm-map.ts`).
- `tests/`: catalog, manifest, and archive validation tests run by `bun test`.
- `.github/workflows/skystreet-repo.yml`: publishes the built catalog to the `skystreet-repo` orphan branch via `Webring/skystreet`.

### Conventions

- **Skystreet compatibility:** keep every individual file under GitHub's 100 MB limit and verify `mods/*/manifest.json` and `repo.config.json` with `bun run check`.
- **Player-facing strings:** Skystreet's in-game UI is currently Russian, so player-facing titles, descriptions, and in-game banners (`repo.config.json`, `mods/*/manifest.json`, UI strings in `mods/*/mod.js`, and `MAP_CONFIG` in `scripts/update-ekb.ts`) stay in Russian. Everything else (code comments, CLI help/logs/errors, docs, tests, and workflows) is English.

### Definition of done

- **Everything in the repo is written in English** — code, comments, docs, commit messages, issues and PRs (title and body), whatever language the task was discussed in. The only exception is localization: translations into other languages.
- **Branching:** once the repo is on GitHub (`origin` remote exists), never commit to `main` or merge locally — start each task on a fresh branch off `origin/main` named `<type>/<short-task>` (`fix/`, `feat/`, `refactor/`, `chore/`) and squash-merge on GitHub. Before the repo is on GitHub, commit straight to `main`, one logical conventional commit at a time.
- **One cohesive change = one branch = one PR.** Ship a complete feature in one PR rather than splitting by line count, but keep unrelated refactors or separate tasks in separate PRs.
- **PR title is the squash commit subject:** conventional commit with a required scope, enforced by `.github/workflows/pr-title.yml` (`feat`, `fix`, `refactor`, `chore`, `docs`, `test`, `ci`, `perf`, `revert`; lowercase imperative subject, no trailing period). Add new module scopes to that workflow. The body follows the PR template and describes this PR alone.
- **No AI attribution.** No `Assisted-by:` / `Co-Authored-By: <LLM>` trailers, no agent author/committer identities, and no "Generated with …" lines in PRs or commits.
- **Before opening:** `bun run check` green, then open the PR and report its URL.
