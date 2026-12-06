# Slopworks Skystreet Packs

Catalog of mods and maps for [Skystreet](https://github.com/Webring/skystreet).

## Connecting in the game

1. Open the Skystreet start page and scroll to **Репозитории** (Repositories).
2. Enter `slopworks-org/ssp` and click **Добавить** (Add).

Or open directly:
`https://webring.github.io/skystreet/?repo=slopworks-org/ssp`

## Contents

### Maps (`maps/`)

- **Yekaterinburg** (`ekb`) — full 21.4 × 21.4 km city (OpenStreetMap + `1025×1025` terrain, spawn near Vysotsky, remote satellite imagery).

### Mods (`mods/`)

- **Nuclear Strike** (`nuke`) — press `N` (or trigger from the `Y` action wheel / VR mods menu) to call a strategic bomber that drops a whistling nuclear bomb: double flash, shockwave, giant mushroom cloud, widespread block demolition, scorched ash crater, lingering haze, and falling ash.

## Updating the Yekaterinburg map

When new edits appear in OpenStreetMap (such as building floor counts), the map can be rebuilt incrementally without re-downloading the entire city (requires a sibling `../skystreet` checkout with cached data in `data/raw/`):

```bash
bun scripts/update-ekb.ts                        # fetch recent edits in Yekaterinburg via OSM API 0.6
bun scripts/update-ekb.ts --dry-run              # preview matching changesets and cache chunks without modifying files
bun scripts/update-ekb.ts --user "Eugene Fisher" # apply edits from a specific OSM user only
bun scripts/update-ekb.ts --since 24h            # look back over a given period (24h, 7d, or ISO timestamp)
bun scripts/update-ekb.ts --via-overpass         # re-fetch affected chunks via Overpass instead of patching
bun scripts/update-ekb.ts --full                 # re-download the entire city (--refresh)
```

The script patches the local cache in `../skystreet/data/raw/`, rebuilds `ekb.flymap`, prints a building diff, and copies the updated archive to `maps/ekb.flymap`. Pushing to `main` triggers GitHub Actions to republish the catalog.
