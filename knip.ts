import type { KnipConfig } from "knip";

const config: KnipConfig = {
  entry: [
    // Standalone CLI script run directly via `bun scripts/update-ekb.ts`.
    "scripts/update-ekb.ts",
    // Game mod entry points loaded dynamically by Skystreet via manifest.json.
    "mods/*/mod.js",
    // Test files run by `bun test`.
    "tests/**/*.test.ts",
  ],
  project: ["scripts/**/*.ts", "mods/**/*.js", "tests/**/*.ts", "*.ts"],
};

export default config;
