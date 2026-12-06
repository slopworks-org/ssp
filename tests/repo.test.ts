import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = path.resolve(import.meta.dir, "..");
const MAX_GITHUB_FILE_BYTES = 100 * 1024 * 1024;

const IGNORED_DIRS = new Set([".git", "node_modules", "dist-repo"]);

function walkFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function readZipEntry(zipPath: string, entryName: string): Buffer {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  expect(eocd).toBeGreaterThanOrEqual(0);

  const cdCount = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < cdCount; i++) {
    expect(buf.readUInt32LE(pos)).toBe(0x02014b50);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.toString("utf8", pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;
    if (name !== entryName) continue;

    const lhNameLen = buf.readUInt16LE(localOff + 26);
    const lhExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lhNameLen + lhExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) return slice;
    if (method === 8) return zlib.inflateRawSync(slice);
    throw new Error(`Unsupported ZIP compression method ${method}`);
  }

  throw new Error(`Entry ${entryName} not found in ${zipPath}`);
}

describe("repository compliance", () => {
  test("AGENTS.md is a regular file and CLAUDE.md does not exist", () => {
    const agentsPath = path.join(ROOT, "AGENTS.md");
    const stat = fs.lstatSync(agentsPath);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.isFile()).toBe(true);
    expect(fs.existsSync(path.join(ROOT, "CLAUDE.md"))).toBe(false);
  });

  test("LICENSE is AGPLv3 and package.json declares AGPL-3.0-or-later", () => {
    const license = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8");
    expect(license).toContain("GNU AFFERO GENERAL PUBLIC LICENSE");
    expect(license).toContain("Version 3, 19 November 2007");

    const pkg = JSON.parse(
      fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(pkg.license).toBe("AGPL-3.0-or-later");
  });

  test("every repository file is under GitHub's 100 MB limit", () => {
    const files = walkFiles(ROOT);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(fs.statSync(file).size).toBeLessThan(MAX_GITHUB_FILE_BYTES);
    }
  });

  test("repo.config.json has valid catalog metadata", () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(ROOT, "repo.config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(typeof raw.title).toBe("string");
    expect((raw.title as string).length).toBeGreaterThan(0);
    expect(typeof raw.description).toBe("string");
    expect((raw.description as string).length).toBeGreaterThan(0);
  });
});

describe("mods and maps", () => {
  test("every mod directory has a valid manifest and entry export", async () => {
    const modsDir = path.join(ROOT, "mods");
    const entries = fs
      .readdirSync(modsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory());
    expect(entries.length).toBeGreaterThan(0);

    for (const dir of entries) {
      const modDir = path.join(modsDir, dir.name);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(modDir, "manifest.json"), "utf8"),
      ) as Record<string, unknown>;

      expect(manifest.format).toBe("flymod");
      expect(manifest.version).toBe(1);
      expect(manifest.id).toBe(dir.name);
      for (const field of [
        "title",
        "description",
        "author",
        "modVersion",
        "entry",
      ] as const) {
        expect(typeof manifest[field]).toBe("string");
        expect((manifest[field] as string).length).toBeGreaterThan(0);
      }

      const entryPath = path.join(modDir, manifest.entry as string);
      expect(fs.existsSync(entryPath)).toBe(true);
      const entrySource = fs.readFileSync(entryPath, "utf8");
      expect(entrySource).not.toMatch(/\bfrom\s+["'](?:node:|bun\b)/);
      expect(entrySource).not.toMatch(/\bimport\s*\(\s*["'](?:node:|bun\b)/);
      const modModule = (await import(entryPath)) as Record<string, unknown>;
      expect(typeof modModule.activate).toBe("function");
    }
  });

  test("every .flymap package is under 100 MB with a valid manifest", () => {
    const mapsDir = path.join(ROOT, "maps");
    const archives = fs
      .readdirSync(mapsDir)
      .filter((f) => f.endsWith(".flymap"));
    expect(archives.length).toBeGreaterThan(0);

    for (const file of archives) {
      const fullPath = path.join(mapsDir, file);
      expect(fs.statSync(fullPath).size).toBeLessThan(MAX_GITHUB_FILE_BYTES);

      const manifest = JSON.parse(
        readZipEntry(fullPath, "manifest.json").toString("utf8"),
      ) as Record<string, unknown>;
      expect(manifest.format).toBe("flymap");
      expect(manifest.id).toBe(file.replace(/\.flymap$/, ""));
      expect(typeof manifest.title).toBe("string");
      expect(typeof manifest.created).toBe("string");
      expect(manifest.world).toBeDefined();
      expect(manifest.terrain).toBeDefined();
    }
  });
});

describe("update-ekb script", () => {
  test("--help prints English usage and exits cleanly", () => {
    const proc = Bun.spawnSync(["bun", "scripts/update-ekb.ts", "--help"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString("utf8");
    expect(out).toContain("bun scripts/update-ekb.ts");
    expect(out).toContain("--dry-run");
  });
});
