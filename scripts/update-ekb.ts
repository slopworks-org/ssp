#!/usr/bin/env bun
// Fast incremental updater for the Yekaterinburg map (maps/ekb.flymap) using recent OpenStreetMap edits.
//
// By default, patches the local OSM cache directly via OSM API 0.6 (changeset/<id>/download),
// without waiting for Overpass mirrors and with zero delay after edits (e.g. from StreetComplete).
//
// How it works:
//   1. Reads the previous build timestamp from manifest.json inside maps/ekb.flymap.
//   2. Queries OSM API 0.6 for changesets inside the map bounds since that timestamp.
//   3. Downloads OSMChange XML for those changesets, fetches missing nodes/ways if needed,
//      and applies create/modify/delete directly to affected ekb-overpass-*.json files in ../skystreet/data/raw/.
//   4. Runs skystreet/scripts/build-osm-map.ts from the local cache (~5-10 seconds).
//   5. Prints a detailed building/levels diff and copies the fresh ekb.flymap to maps/ekb.flymap.
//
// Examples:
//   bun scripts/update-ekb.ts                        # pull all recent Yekaterinburg edits via OSM API
//   bun scripts/update-ekb.ts --dry-run              # only show changesets and affected cache chunks
//   bun scripts/update-ekb.ts --user "Eugene Fisher" # only apply edits by the specified author
//   bun scripts/update-ekb.ts --since 24h            # edits from the last 24h (also 7d or ISO timestamp)
//   bun scripts/update-ekb.ts --max-km 0             # do not skip large regional changesets
//   bun scripts/update-ekb.ts --via-overpass         # re-download affected chunks via Overpass instead of patching
//   bun scripts/update-ekb.ts --bbox 56.88,60.60,56.90,60.62  # re-download a bbox via Overpass
//   bun scripts/update-ekb.ts --full                 # re-download the entire city (--refresh)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

// Display title and spawn name stay in Russian to match Skystreet's Russian UI.
const MAP_CONFIG = {
  name: "ekb",
  title: "Екатеринбург",
  lat: 56.836,
  lon: 60.605,
  tiles: 128,
  spawnName: "Высоцкий",
} as const;

const UA = "ssp-map-updater/0.2 (slopworks-org/ssp)";
const BBOX_PAD_DEG = 0.0002; // ~20 m to include buildings straddling chunk boundaries

interface CliArgs {
  user?: string | undefined;
  since?: string | undefined;
  bbox?: [number, number, number, number] | undefined;
  maxKm: number;
  skystreet?: string | undefined;
  viaOverpass: boolean;
  dryRun: boolean;
  full: boolean;
  noCopy: boolean;
  help: boolean;
}

interface BBox {
  s: number;
  w: number;
  n: number;
  e: number;
}

interface OsmChangeset {
  id: number;
  created_at: string;
  closed_at?: string;
  open: boolean;
  user?: string;
  changes_count?: number;
  min_lat?: number;
  min_lon?: number;
  max_lat?: number;
  max_lon?: number;
  tags?: Record<string, string>;
}

type Tags = Record<string, string>;
interface OsmNode {
  type: "node";
  id: number;
  lat: number;
  lon: number;
  tags?: Tags;
}
interface OsmWay {
  type: "way";
  id: number;
  nodes: number[];
  tags?: Tags;
}
interface OsmRelation {
  type: "relation";
  id: number;
  members: { type: string; ref: number; role: string }[];
  tags?: Tags;
}
type OsmElement = OsmNode | OsmWay | OsmRelation;

interface ChangeOp {
  action: "upsert" | "delete";
  version: number;
  type: "node" | "way" | "relation";
  id: number;
  element?: OsmElement;
}

interface CacheChunk {
  file: string;
  name: string;
  bbox: BBox;
  timestampMs: number;
  timestampSource: "overpass" | "mtime";
}

interface BuildingSnap {
  key: string;
  levels?: string | undefined;
  roofLevels?: string | undefined;
  height?: string | undefined;
  building?: string | undefined;
  label: string;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    maxKm: 8,
    viaOverpass: false,
    dryRun: false,
    full: false,
    noCopy: false,
    help: false,
  };

  const take = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (!v || v.startsWith("--")) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--full") out.full = true;
    else if (a === "--no-copy") out.noCopy = true;
    else if (a === "--via-overpass") out.viaOverpass = true;
    else if (a === "--user") out.user = take(i++, a);
    else if (a.startsWith("--user=")) out.user = a.slice(7);
    else if (a === "--since") out.since = take(i++, a);
    else if (a.startsWith("--since=")) out.since = a.slice(8);
    else if (a === "--skystreet") out.skystreet = take(i++, a);
    else if (a.startsWith("--skystreet=")) out.skystreet = a.slice(12);
    else if (a === "--max-km") out.maxKm = Number(take(i++, a));
    else if (a.startsWith("--max-km=")) out.maxKm = Number(a.slice(9));
    else if (a === "--bbox" || a.startsWith("--bbox=")) {
      const raw = a === "--bbox" ? take(i++, a) : a.slice(7);
      const parts = raw.split(",").map((part) => parseFloat(part.trim()));
      const [s, w, n, e] = parts;
      if (
        parts.length !== 4 ||
        s === undefined ||
        w === undefined ||
        n === undefined ||
        e === undefined ||
        !Number.isFinite(s) ||
        !Number.isFinite(w) ||
        !Number.isFinite(n) ||
        !Number.isFinite(e) ||
        s >= n ||
        w >= e
      ) {
        throw new Error(`--bbox: expected south,west,north,east, got "${raw}"`);
      }
      out.bbox = [s, w, n, e];
      out.viaOverpass = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (!Number.isFinite(out.maxKm) || out.maxKm < 0) {
    throw new Error("--max-km must be a number >= 0");
  }
  return out;
}

function printHelp() {
  const lines = fs
    .readFileSync(new URL(import.meta.url), "utf8")
    .split("\n")
    .slice(1);
  const end = lines.findIndex((l) => !l.startsWith("//"));
  console.log(
    lines
      .slice(0, end)
      .map((l) => l.replace(/^\/\/ ?/, ""))
      .join("\n"),
  );
}

// Exact map bbox using the projection formula from skystreet/src/mapgen/build.ts
function mapBBox(lat0: number, lon0: number, tiles: number): BBox {
  const z = 17;
  const d2r = Math.PI / 180;
  const tileXf = (lon: number) => ((lon + 180) / 360) * 2 ** z;
  const tileYf = (lat: number) =>
    ((1 - Math.asinh(Math.tan(lat * d2r)) / Math.PI) / 2) * 2 ** z;
  const tile2lon = (x: number) => (x / 2 ** z) * 360 - 180;
  const tile2lat = (y: number) =>
    Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) / d2r;
  const tx = Math.floor(tileXf(lon0));
  const ty = Math.floor(tileYf(lat0));
  const x0 = tx - tiles / 2;
  const y0 = ty - tiles / 2;
  return {
    s: tile2lat(y0 + tiles),
    w: tile2lon(x0),
    n: tile2lat(y0),
    e: tile2lon(x0 + tiles),
  };
}

// Minimal reader for manifest.json inside a ZIP archive (.flymap) with no external tools
function readFlymapManifest(
  file: string,
): { created?: string; title?: string; id?: string } | null {
  if (!fs.existsSync(file)) return null;
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }

  if (eocd < 0) throw new Error(`${file}: EOCD record not found in ZIP`);
  const cdCount = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.toString("utf8", pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;
    if (name !== "manifest.json") continue;
    const lhNameLen = buf.readUInt16LE(localOff + 26);
    const lhExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lhNameLen + lhExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    const raw =
      method === 0 ? slice : method === 8 ? zlib.inflateRawSync(slice) : null;
    if (!raw) {
      throw new Error(`${file}: unsupported compression method ${method}`);
    }
    return JSON.parse(raw.toString("utf8"));
  }

  return null;
}

function parseSince(raw: string): Date {
  const rel = /^(\d+(?:\.\d+)?)([mhdw])$/i.exec(raw.trim());
  if (rel && rel[1] !== undefined && rel[2] !== undefined) {
    const n = parseFloat(rel[1]);
    const mult: Record<string, number> = {
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
      w: 604_800_000,
    };
    const unitMs = mult[rel[2].toLowerCase()];
    if (unitMs !== undefined) return new Date(Date.now() - n * unitMs);
  }

  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new Error(
      `--since: failed to parse date "${raw}" (examples: 24h, 7d, 2026-12-03T23:00:00Z)`,
    );
  }
  return d;
}

function readChunkTimestamp(file: string): {
  timestampMs: number;
  timestampSource: "overpass" | "mtime";
} {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    const head = buf.toString("utf8", 0, n);
    const m = /"timestamp_osm_base"\s*:\s*"([^"]+)"/.exec(head);
    if (m && m[1] !== undefined) {
      const ms = Date.parse(m[1]);
      if (Number.isFinite(ms)) {
        return { timestampMs: ms, timestampSource: "overpass" };
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  return { timestampMs: fs.statSync(file).mtimeMs, timestampSource: "mtime" };
}

function scanCacheChunks(rawDir: string, name: string): CacheChunk[] {
  if (!fs.existsSync(rawDir)) return [];
  const re = new RegExp(
    `^${name}-overpass-(-?\\d+\\.\\d+)_(-?\\d+\\.\\d+)_(-?\\d+\\.\\d+)_(-?\\d+\\.\\d+)\\.json$`,
  );
  const out: CacheChunk[] = [];
  for (const f of fs.readdirSync(rawDir)) {
    const m = re.exec(f);
    if (
      !m ||
      m[1] === undefined ||
      m[2] === undefined ||
      m[3] === undefined ||
      m[4] === undefined
    ) {
      continue;
    }
    const file = path.join(rawDir, f);
    const ts = readChunkTimestamp(file);
    out.push({
      file,
      name: f,
      bbox: {
        s: parseFloat(m[1]),
        w: parseFloat(m[2]),
        n: parseFloat(m[3]),
        e: parseFloat(m[4]),
      },
      ...ts,
    });
  }

  return out;
}

function boxesIntersect(a: BBox, b: BBox, pad = 0): boolean {
  return !(
    a.n + pad < b.s ||
    a.s - pad > b.n ||
    a.e + pad < b.w ||
    a.w - pad > b.e
  );
}

function pointInBox(lat: number, lon: number, b: BBox, pad = 0): boolean {
  return (
    lat >= b.s - pad && lat <= b.n + pad && lon >= b.w - pad && lon <= b.e + pad
  );
}

function bboxSizeKm(b: BBox): {
  widthKm: number;
  heightKm: number;
  maxKm: number;
} {
  const midLat = ((b.s + b.n) / 2) * (Math.PI / 180);
  const heightKm = Math.abs(b.n - b.s) * 111.32;
  const widthKm = Math.abs(b.e - b.w) * 111.32 * Math.cos(midLat);
  return { widthKm, heightKm, maxKm: Math.max(widthKm, heightKm) };
}

async function fetchOsm(
  url: string,
  accept = "application/json",
): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: accept },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return res;
      last = new Error(`OSM API ${res.status} ${res.statusText} — ${url}`);
      if (res.status === 404 || res.status === 410) throw last;
    } catch (err) {
      last = err;
      if (err instanceof Error && /404|410/.test(err.message)) throw err;
    }

    if (i < 2) await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }

  throw last;
}

async function fetchChangesets(
  bbox: BBox,
  since: Date,
  user?: string,
): Promise<OsmChangeset[]> {
  const all = new Map<number, OsmChangeset>();
  let until: Date | null = null;
  const sinceIso = since.toISOString().replace(/\.\d{3}Z$/, "Z");

  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams();
    params.set(
      "bbox",
      `${bbox.w.toFixed(5)},${bbox.s.toFixed(5)},${bbox.e.toFixed(5)},${bbox.n.toFixed(5)}`,
    );
    params.set(
      "time",
      until
        ? `${sinceIso},${until.toISOString().replace(/\.\d{3}Z$/, "Z")}`
        : sinceIso,
    );
    if (user) params.set("display_name", user);

    const url = `https://api.openstreetmap.org/api/0.6/changesets.json?${params}`;
    const res = await fetchOsm(url);
    const data = (await res.json()) as { changesets?: OsmChangeset[] };
    const batch = data.changesets ?? [];
    for (const cs of batch) all.set(cs.id, cs);
    if (batch.length < 100) break;

    const oldestMs = Math.min(
      ...batch.map((c) => Date.parse(c.created_at)).filter(Number.isFinite),
    );
    if (!Number.isFinite(oldestMs) || oldestMs <= since.getTime()) break;
    const nextUntil = new Date(oldestMs - 1000);
    if (until && nextUntil.getTime() >= until.getTime()) break;
    until = nextUntil;
  }

  return [...all.values()].toSorted(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  );
}

// ---------- OSMChange XML parser ----------

function unescapeXml(s: string): string {
  return s.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (_, ent: string) => {
      if (ent === "amp") return "&";
      if (ent === "lt") return "<";
      if (ent === "gt") return ">";
      if (ent === "quot") return '"';
      if (ent === "apos") return "'";
      if (ent.startsWith("#x")) {
        return String.fromCodePoint(parseInt(ent.slice(2), 16));
      }
      return String.fromCodePoint(parseInt(ent.slice(1), 10));
    },
  );
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    if (m[1] !== undefined && m[2] !== undefined) {
      attrs[m[1]] = unescapeXml(m[2]);
    }
  }
  return attrs;
}

function parseOsmChangeXml(xml: string, ops: Map<string, ChangeOp>) {
  const blockRe = /<(create|modify|delete)\b[^>]*>([\s\S]*?)<\/\1>/g;
  let bm: RegExpExecArray | null;
  while ((bm = blockRe.exec(xml)) !== null) {
    const actionKind = bm[1];
    const body = bm[2];
    if (actionKind === undefined || body === undefined) continue;
    const action: "upsert" | "delete" =
      actionKind === "delete" ? "delete" : "upsert";
    const elRe = /<(node|way|relation)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
    let em: RegExpExecArray | null;
    while ((em = elRe.exec(body)) !== null) {
      const typeRaw = em[1];
      const attrRaw = em[2];
      if (typeRaw === undefined || attrRaw === undefined) continue;
      const type = typeRaw as "node" | "way" | "relation";
      const attrs = parseXmlAttrs(attrRaw);
      const inner = em[3] ?? "";
      const id = Number(attrs.id);
      const version = Number(attrs.version || "0");
      if (!Number.isFinite(id)) continue;

      const key = `${type}/${id}`;
      const prev = ops.get(key);
      if (prev && prev.version > version) continue;

      if (action === "delete") {
        ops.set(key, { action: "delete", version, type, id });
        continue;
      }

      const tags: Tags = {};
      let hasTags = false;
      const tagRe = /<tag\b([^>]*?)\/>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tagRe.exec(inner)) !== null) {
        if (tm[1] === undefined) continue;
        const ta = parseXmlAttrs(tm[1]);
        if (ta.k !== undefined && ta.v !== undefined) {
          tags[ta.k] = ta.v;
          hasTags = true;
        }
      }

      let element: OsmElement;
      if (type === "node") {
        const lat = Number(attrs.lat);
        const lon = Number(attrs.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        element = hasTags
          ? { type: "node", id, lat, lon, tags }
          : { type: "node", id, lat, lon };
      } else if (type === "way") {
        const nodes: number[] = [];
        const ndRe = /<nd\b([^>]*?)\/>/g;
        let nm: RegExpExecArray | null;
        while ((nm = ndRe.exec(inner)) !== null) {
          if (nm[1] === undefined) continue;
          const ref = Number(parseXmlAttrs(nm[1]).ref);
          if (Number.isFinite(ref)) nodes.push(ref);
        }

        element = hasTags
          ? { type: "way", id, nodes, tags }
          : { type: "way", id, nodes };
      } else {
        const members: { type: string; ref: number; role: string }[] = [];
        const memRe = /<member\b([^>]*?)\/>/g;
        let mm: RegExpExecArray | null;
        while ((mm = memRe.exec(inner)) !== null) {
          if (mm[1] === undefined) continue;
          const ma = parseXmlAttrs(mm[1]);
          const ref = Number(ma.ref);
          if (ma.type && Number.isFinite(ref)) {
            members.push({ type: ma.type, ref, role: ma.role ?? "" });
          }
        }

        element = hasTags
          ? { type: "relation", id, members, tags }
          : { type: "relation", id, members };
      }

      ops.set(key, { action: "upsert", version, type, id, element });
    }
  }
}

async function fetchMissingBatch(
  type: "node" | "way",
  ids: number[],
): Promise<OsmElement[]> {
  const out: OsmElement[] = [];
  const plural = type === "node" ? "nodes" : "ways";
  for (let i = 0; i < ids.length; i += 400) {
    const slice = ids.slice(i, i + 400);
    const url = `https://api.openstreetmap.org/api/0.6/${plural}.json?${plural}=${slice.join(",")}`;
    try {
      const res = await fetchOsm(url);
      const json = (await res.json()) as { elements?: OsmElement[] };
      for (const el of json.elements ?? []) out.push(el);
    } catch (err) {
      // If a batch contains a deleted element (404/410), retry individually only for small batches
      if (slice.length <= 20) {
        for (const id of slice) {
          try {
            const res = await fetchOsm(
              `https://api.openstreetmap.org/api/0.6/${type}/${id}.json`,
            );
            const json = (await res.json()) as { elements?: OsmElement[] };
            for (const el of json.elements ?? []) out.push(el);
          } catch {
            /* deleted or unavailable */
          }
        }
      } else {
        console.warn(
          `! Failed to fetch batch of ${plural} (${slice.length}): ${(err as Error).message}`,
        );
      }
    }
  }

  return out;
}

function isMapRelevant(el: OsmElement): boolean {
  const t = el.tags;
  if (!t) return false;
  return Boolean(
    t.building ||
    t["building:part"] ||
    t.highway ||
    t.railway === "tram" ||
    t.barrier ||
    t.landuse ||
    t.leisure ||
    t.natural ||
    t.amenity === "parking" ||
    t.surface === "grass",
  );
}

function buildingSnap(el: OsmElement): BuildingSnap | null {
  if (el.type !== "way" && el.type !== "relation") return null;
  const t = el.tags;
  if (!t) return null;
  const isBuilding =
    (t.building && t.building !== "no") ||
    (t["building:part"] && t["building:part"] !== "no");
  if (!isBuilding) return null;
  const key = `${el.type}/${el.id}`;
  const addr = [t["addr:street"], t["addr:housenumber"]]
    .filter(Boolean)
    .join(" ");
  const label = [t.name, addr].filter(Boolean).join(", ") || key;
  return {
    key,
    levels: t["building:levels"],
    roofLevels: t["roof:levels"],
    height: t.height,
    building: t.building || t["building:part"],
    label,
  };
}

function collectBuildings(files: string[]): Map<string, BuildingSnap> {
  const map = new Map<string, BuildingSnap>();
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8")) as {
      elements?: OsmElement[];
    };
    for (const el of json.elements ?? []) {
      const snap = buildingSnap(el);
      if (snap) map.set(snap.key, snap);
    }
  }

  return map;
}

function printBuildingDiff(
  before: Map<string, BuildingSnap>,
  after: Map<string, BuildingSnap>,
) {
  const added: BuildingSnap[] = [];
  const levelsAdded: { b: BuildingSnap; next: string }[] = [];
  const levelsChanged: { b: BuildingSnap; prev: string; next: string }[] = [];
  const heightChanged: {
    b: BuildingSnap;
    prev?: string | undefined;
    next: string;
  }[] = [];
  const typeChanged: {
    b: BuildingSnap;
    prev?: string | undefined;
    next?: string | undefined;
  }[] = [];

  for (const [key, cur] of after) {
    const prev = before.get(key);
    if (!prev) {
      added.push(cur);
      continue;
    }

    if (cur.levels && !prev.levels) {
      levelsAdded.push({ b: cur, next: cur.levels });
    } else if (cur.levels && prev.levels && cur.levels !== prev.levels) {
      levelsChanged.push({ b: cur, prev: prev.levels, next: cur.levels });
    }
    if (cur.height && cur.height !== prev.height) {
      heightChanged.push({ b: cur, prev: prev.height, next: cur.height });
    }
    if (cur.building && prev.building && cur.building !== prev.building) {
      typeChanged.push({ b: cur, prev: prev.building, next: cur.building });
    }
  }

  console.log("Building changes in updated chunks:");
  console.log(`  - Added buildings: +${added.length}`);
  console.log(`  - Added levels (building:levels): +${levelsAdded.length}`);
  console.log(`  - Changed levels: ${levelsChanged.length}`);
  if (heightChanged.length) {
    console.log(`  - Changed height (height): ${heightChanged.length}`);
  }
  if (typeChanged.length) {
    console.log(`  - Refined building type: ${typeChanged.length}`);
  }

  const samples = [
    ...levelsAdded.map((x) => `    + ${x.b.label}: levels - -> ${x.next}`),
    ...levelsChanged.map(
      (x) => `    ~ ${x.b.label}: levels ${x.prev} -> ${x.next}`,
    ),
    ...heightChanged.map(
      (x) => `    ~ ${x.b.label}: height ${x.prev ?? "-"} -> ${x.next}`,
    ),
    ...typeChanged
      .slice(0, 5)
      .map((x) => `    ~ ${x.b.label}: type ${x.prev} -> ${x.next}`),
    ...added
      .slice(0, 5)
      .map(
        (x) =>
          `    + new building: ${x.label}${x.levels ? ` (${x.levels} fl.)` : ""}`,
      ),
  ];
  for (const line of samples.slice(0, 20)) console.log(line);
  if (samples.length > 20) {
    console.log(`    ... and ${samples.length - 20} more`);
  }
}

function fmtSize(bytes: number) {
  return bytes > 1048576
    ? `${(bytes / 1048576).toFixed(2)} MB`
    : `${Math.round(bytes / 1024)} KB`;
}

function fmtIsoShort(ms: number) {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
}

async function patchChunksFromChangesets(
  changesets: OsmChangeset[],
  chunks: CacheChunk[],
  updateTimestamp: boolean,
): Promise<{ patchedFiles: number; upserted: number; deleted: number }> {
  const ops = new Map<string, ChangeOp>();
  const syncIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  // Download OSMChange XML in parallel batches of 4
  console.log(
    `\nDownloading OSMChange for ${changesets.length} changesets from OSM API 0.6...`,
  );
  for (let i = 0; i < changesets.length; i += 4) {
    const batch = changesets.slice(i, i + 4);
    const xmls = await Promise.all(
      batch.map(async (cs) => {
        const res = await fetchOsm(
          `https://api.openstreetmap.org/api/0.6/changeset/${cs.id}/download`,
          "application/xml",
        );
        return res.text();
      }),
    );
    for (const xml of xmls) parseOsmChangeXml(xml, ops);
  }

  const upserts = [...ops.values()].filter(
    (o) => o.action === "upsert" && o.element,
  );
  const deletes = new Set(
    [...ops.values()]
      .filter((o) => o.action === "delete")
      .map((o) => `${o.type}/${o.id}`),
  );
  console.log(
    `Fetched operations: upsert ${upserts.length}, delete ${deletes.size}`,
  );

  // Load affected cache files into memory
  interface LoadedChunk {
    chunk: CacheChunk;
    json: {
      version?: number;
      generator?: string;
      osm3s?: { timestamp_osm_base?: string; copyright?: string };
      elements: OsmElement[];
    };
    byKey: Map<string, OsmElement>;
    dirty: boolean;
  }

  const loaded: LoadedChunk[] = chunks.map((chunk) => {
    const json = JSON.parse(fs.readFileSync(chunk.file, "utf8"));
    const byKey = new Map<string, OsmElement>();
    for (const el of json.elements as OsmElement[]) {
      byKey.set(`${el.type}/${el.id}`, el);
    }
    return { chunk, json, byKey, dirty: false };
  });

  const existingNodes = new Map<number, OsmNode>();
  const existingWays = new Map<number, OsmWay>();
  for (const lc of loaded) {
    for (const el of lc.byKey.values()) {
      if (el.type === "node") existingNodes.set(el.id, el);
      else if (el.type === "way") existingWays.set(el.id, el);
    }
  }

  const upsertedNodes = new Map<number, OsmNode>();
  const upsertedWays = new Map<number, OsmWay>();
  const upsertedRels = new Map<number, OsmRelation>();
  for (const op of upserts) {
    const el = op.element!;
    if (el.type === "node") upsertedNodes.set(el.id, el);
    else if (el.type === "way") upsertedWays.set(el.id, el);
    else if (el.type === "relation") upsertedRels.set(el.id, el);
  }

  // Fetch missing ways for new/modified multipolygons
  const missingWayIds = new Set<number>();
  for (const rel of upsertedRels.values()) {
    if (
      !isMapRelevant(rel) &&
      !loaded.some((lc) => lc.byKey.has(`relation/${rel.id}`))
    ) {
      continue;
    }
    for (const m of rel.members) {
      if (
        m.type === "way" &&
        !upsertedWays.has(m.ref) &&
        !existingWays.has(m.ref) &&
        !deletes.has(`way/${m.ref}`)
      ) {
        missingWayIds.add(m.ref);
      }
    }
  }

  if (missingWayIds.size) {
    console.log(`Fetching missing ways from OSM API: ${missingWayIds.size}...`);
    for (const el of await fetchMissingBatch("way", [...missingWayIds])) {
      if (el.type === "way") upsertedWays.set(el.id, el);
    }
  }

  // Fetch missing nodes for new/modified ways
  const missingNodeIds = new Set<number>();
  for (const way of upsertedWays.values()) {
    if (
      !isMapRelevant(way) &&
      !loaded.some((lc) => lc.byKey.has(`way/${way.id}`))
    ) {
      continue;
    }
    for (const nid of way.nodes) {
      if (
        !upsertedNodes.has(nid) &&
        !existingNodes.has(nid) &&
        !deletes.has(`node/${nid}`)
      ) {
        missingNodeIds.add(nid);
      }
    }
  }

  if (missingNodeIds.size) {
    console.log(
      `Fetching missing nodes from OSM API: ${missingNodeIds.size}...`,
    );
    for (const el of await fetchMissingBatch("node", [...missingNodeIds])) {
      if (el.type === "node") upsertedNodes.set(el.id, el);
    }
  }

  const getNode = (id: number) =>
    upsertedNodes.get(id) ?? existingNodes.get(id);
  const getWay = (id: number) => upsertedWays.get(id) ?? existingWays.get(id);

  const elementCoord = (el: OsmElement): [number, number] | null => {
    if (el.type === "node") return [el.lat, el.lon];
    if (el.type === "way") {
      for (const nid of el.nodes) {
        const n = getNode(nid);
        if (n) return [n.lat, n.lon];
      }
      return null;
    }

    for (const m of el.members) {
      if (m.type === "node") {
        const n = getNode(m.ref);
        if (n) return [n.lat, n.lon];
      } else if (m.type === "way") {
        const w = getWay(m.ref);
        const c = w ? elementCoord(w) : null;
        if (c) return c;
      }
    }

    return null;
  };

  // Apply deletions
  let appliedDeletes = 0;
  for (const key of deletes) {
    for (const lc of loaded) {
      if (lc.byKey.delete(key)) {
        lc.dirty = true;
        appliedDeletes++;
      }
    }
  }

  // Helper to insert referenced nodes/ways into the same chunk
  const ensureDepsInChunk = (lc: LoadedChunk, el: OsmElement) => {
    if (el.type === "way") {
      for (const nid of el.nodes) {
        const n = getNode(nid);
        if (n) lc.byKey.set(`node/${nid}`, n);
      }
    } else if (el.type === "relation") {
      for (const m of el.members) {
        if (m.type === "way") {
          const w = getWay(m.ref);
          if (w) {
            lc.byKey.set(`way/${w.id}`, w);
            for (const nid of w.nodes) {
              const n = getNode(nid);
              if (n) lc.byKey.set(`node/${nid}`, n);
            }
          }
        } else if (m.type === "node") {
          const n = getNode(m.ref);
          if (n) lc.byKey.set(`node/${n.id}`, n);
        }
      }
    }
  };

  // Apply upserts: update wherever already present; place new relevant elements into matching chunks
  let appliedUpserts = 0;
  const allUpsertElements: OsmElement[] = [
    ...upsertedNodes.values(),
    ...upsertedWays.values(),
    ...upsertedRels.values(),
  ];
  for (const el of allUpsertElements) {
    const key = `${el.type}/${el.id}`;
    let placed = false;
    for (const lc of loaded) {
      if (lc.byKey.has(key)) {
        lc.byKey.set(key, el);
        ensureDepsInChunk(lc, el);
        lc.dirty = true;
        placed = true;
      }
    }

    if (!placed && isMapRelevant(el)) {
      const pt = elementCoord(el);
      if (pt) {
        for (const lc of loaded) {
          if (pointInBox(pt[0], pt[1], lc.chunk.bbox, BBOX_PAD_DEG)) {
            lc.byKey.set(key, el);
            ensureDepsInChunk(lc, el);
            lc.dirty = true;
            placed = true;
          }
        }
      }
    }

    if (placed) appliedUpserts++;
  }

  let patchedFiles = 0;
  for (const lc of loaded) {
    if (!lc.dirty && !updateTimestamp) continue;
    if (updateTimestamp) {
      lc.json.osm3s = { ...lc.json.osm3s, timestamp_osm_base: syncIso };
    }

    if (lc.dirty) lc.json.elements = [...lc.byKey.values()];
    const tmp = `${lc.chunk.file}.part`;
    fs.writeFileSync(tmp, JSON.stringify(lc.json));
    fs.renameSync(tmp, lc.chunk.file);
    if (lc.dirty) patchedFiles++;
  }

  console.log(
    `Cache patch complete: ${patchedFiles} files updated, ${appliedUpserts} upserted, ${appliedDeletes} deleted`,
  );
  return { patchedFiles, upserted: appliedUpserts, deleted: appliedDeletes };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return printHelp();

  const sspRoot = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "..",
  );
  const skystreetRoot = path.resolve(
    args.skystreet ||
      process.env.SKYSTREET_DIR ||
      path.join(sspRoot, "..", "skystreet"),
  );
  const buildScript = path.join(skystreetRoot, "scripts", "build-osm-map.ts");
  const rawDir = path.join(skystreetRoot, "data", "raw");
  const builtMap = path.join(
    skystreetRoot,
    "maps",
    `${MAP_CONFIG.name}.flymap`,
  );
  const targetMap = path.join(sspRoot, "maps", `${MAP_CONFIG.name}.flymap`);

  if (!fs.existsSync(buildScript)) {
    throw new Error(
      `Skystreet builder not found: ${buildScript} (pass --skystreet <path> or set SKYSTREET_DIR)`,
    );
  }

  const oldManifest = readFlymapManifest(targetMap);
  const oldSize = fs.existsSync(targetMap) ? fs.statSync(targetMap).size : 0;
  const bounds = mapBBox(MAP_CONFIG.lat, MAP_CONFIG.lon, MAP_CONFIG.tiles);
  const allChunks = scanCacheChunks(rawDir, MAP_CONFIG.name);

  console.log(
    `Map: ${MAP_CONFIG.title} (${MAP_CONFIG.name}), bbox ${bounds.s.toFixed(5)},${bounds.w.toFixed(5)} - ${bounds.n.toFixed(5)},${bounds.e.toFixed(5)}`,
  );
  console.log(`OSM cache in ${rawDir}: ${allChunks.length} files`);
  if (oldManifest?.created) {
    console.log(`Current build: ${oldManifest.created} (${fmtSize(oldSize)})`);
  }

  let affectedChunks: CacheChunk[] = [];
  let affectedChangesets: OsmChangeset[] = [];
  let targetBoxes: BBox[] = [];
  let newestEditMs = 0;

  if (args.full) {
    console.log(
      "Mode --full: all OSM chunks will be re-downloaded (--refresh).",
    );
  } else if (args.bbox) {
    const box: BBox = {
      s: args.bbox[0],
      w: args.bbox[1],
      n: args.bbox[2],
      e: args.bbox[3],
    };
    targetBoxes = [box];
    affectedChunks = allChunks.filter((c) =>
      boxesIntersect(c.bbox, box, BBOX_PAD_DEG),
    );
    console.log(
      `Selected bbox ${box.s},${box.w} - ${box.n},${box.e} -> affected cache files: ${affectedChunks.length}`,
    );
  } else {
    let since: Date;
    if (args.since) {
      since = parseSince(args.since);
    } else if (oldManifest?.created) {
      since = new Date(Date.parse(oldManifest.created) - 2 * 3_600_000);
    } else {
      since = new Date(Date.now() - 24 * 3_600_000);
    }

    console.log(
      `Querying OSM changesets since ${since.toISOString()}${args.user ? ` (author: ${args.user})` : ""}...`,
    );
    const changesets = await fetchChangesets(bounds, since, args.user);
    console.log(`Changesets found: ${changesets.length}`);

    const active: { cs: OsmChangeset; bbox: BBox; effectiveMs: number }[] = [];
    const skippedLarge: {
      cs: OsmChangeset;
      maxKm: number;
      widthKm: number;
      heightKm: number;
    }[] = [];

    for (const cs of changesets) {
      if (
        !cs.changes_count ||
        cs.min_lat === undefined ||
        cs.min_lon === undefined ||
        cs.max_lat === undefined ||
        cs.max_lon === undefined
      ) {
        continue;
      }
      const bbox: BBox = {
        s: cs.min_lat,
        w: cs.min_lon,
        n: cs.max_lat,
        e: cs.max_lon,
      };
      if (!boxesIntersect(bbox, bounds)) continue;
      const sz = bboxSizeKm(bbox);
      if (args.maxKm > 0 && sz.maxKm > args.maxKm) {
        skippedLarge.push({ cs, ...sz });
        continue;
      }

      const effectiveMs =
        cs.open || !cs.closed_at ? Date.now() : Date.parse(cs.closed_at);
      if (effectiveMs > newestEditMs) newestEditMs = effectiveMs;
      active.push({ cs, bbox, effectiveMs });
    }

    if (skippedLarge.length) {
      console.log(
        `Skipped large changesets (> ${args.maxKm} km): ${skippedLarge.length} (pass --max-km 0 to include)`,
      );
      for (const s of skippedLarge.slice(0, 5)) {
        console.log(
          `  - #${s.cs.id} ${s.cs.user || "?"} (${s.widthKm.toFixed(1)}x${s.heightKm.toFixed(1)} km) "${s.cs.tags?.comment || ""}"`,
        );
      }
    }

    const byUser = new Map<string, number>();
    for (const a of active) {
      byUser.set(a.cs.user || "?", (byUser.get(a.cs.user || "?") ?? 0) + 1);
    }
    if (active.length) {
      console.log(
        `Matching changesets: ${active.length} (${[...byUser.entries()].map(([u, n]) => `${u}: ${n}`).join(", ")})`,
      );
    }

    const hit = new Map<
      string,
      { chunk: CacheChunk; reasons: OsmChangeset[] }
    >();
    const matchedCs = new Map<number, OsmChangeset>();
    for (const { cs, bbox, effectiveMs } of active) {
      for (const chunk of allChunks) {
        if (!boxesIntersect(chunk.bbox, bbox, BBOX_PAD_DEG)) continue;
        if (!cs.open && chunk.timestampMs > effectiveMs + 60_000) continue;
        let entry = hit.get(chunk.name);
        if (!entry) hit.set(chunk.name, (entry = { chunk, reasons: [] }));
        entry.reasons.push(cs);
        matchedCs.set(cs.id, cs);
      }
    }

    affectedChunks = [...hit.values()].map((h) => h.chunk);
    affectedChangesets = [...matchedCs.values()];
    targetBoxes = affectedChunks.map((c) => c.bbox);

    if (!affectedChunks.length) {
      console.log("All cache chunks are already up to date.");
      return;
    }

    const modeLabel = args.viaOverpass
      ? "re-download via Overpass"
      : "patch cache via OSM API 0.6";
    console.log(
      `\nChunks to update (${affectedChunks.length} of ${allChunks.length}, mode: ${modeLabel}):`,
    );
    for (const { chunk, reasons } of hit.values()) {
      const users = [...new Set(reasons.map((r) => r.user || "?"))].join(", ");
      console.log(
        `  - ${chunk.name} (cache ${fmtIsoShort(chunk.timestampMs)}) <- ${reasons.length} changesets (${users})`,
      );
    }
  }

  if (args.dryRun) {
    console.log("\n--dry-run: nothing was modified or rebuilt.");
    return;
  }

  const beforeBuildings = args.full
    ? new Map<string, BuildingSnap>()
    : collectBuildings(affectedChunks.map((c) => c.file));
  let backupDir: string | null = null;

  if (!args.full && !args.viaOverpass) {
    // Fast mode: patch cache directly from OSM API 0.6 (without Overpass)
    const { patchedFiles } = await patchChunksFromChangesets(
      affectedChangesets,
      affectedChunks,
      !args.user,
    );
    if (!patchedFiles) {
      console.log(
        "\nNo changesets affected map geometry or tags; rebuild not needed.",
      );
      return;
    }
  } else if (!args.full && args.viaOverpass && affectedChunks.length) {
    // --via-overpass mode: move invalidated chunks to a temporary backup
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssp-ekb-cache-"));
    for (const c of affectedChunks) {
      fs.renameSync(c.file, path.join(backupDir, c.name));
    }
  }

  const buildArgs = [
    "bun",
    "scripts/build-osm-map.ts",
    "--name",
    MAP_CONFIG.name,
    "--title",
    MAP_CONFIG.title,
    "--lat",
    String(MAP_CONFIG.lat),
    "--lon",
    String(MAP_CONFIG.lon),
    "--tiles",
    String(MAP_CONFIG.tiles),
    "--spawn-name",
    MAP_CONFIG.spawnName,
    ...(args.full ? ["--refresh"] : []),
  ];

  console.log(
    `\nRunning build in ${skystreetRoot}:\n  ${buildArgs.join(" ")}\n`,
  );

  const proc = Bun.spawnSync(buildArgs, {
    cwd: skystreetRoot,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  if (proc.exitCode !== 0) {
    if (backupDir) {
      let restored = 0;
      for (const c of affectedChunks) {
        const bak = path.join(backupDir, c.name);
        if (!fs.existsSync(c.file) && fs.existsSync(bak)) {
          fs.renameSync(bak, c.file);
          restored++;
        }
      }

      fs.rmSync(backupDir, { recursive: true, force: true });
      if (restored) {
        console.error(`Restored ${restored} cache files after error.`);
      }
    }

    throw new Error(`Build exited with code ${proc.exitCode}`);
  }

  if (backupDir) fs.rmSync(backupDir, { recursive: true, force: true });

  if (!args.full && targetBoxes.length) {
    // In patch mode compare the same files; in --via-overpass include all files in affected boxes (accounting for 4-way splits)
    const freshChunks = args.viaOverpass
      ? scanCacheChunks(rawDir, MAP_CONFIG.name).filter((c) =>
          targetBoxes.some((b) => boxesIntersect(c.bbox, b, -0.0001)),
        )
      : affectedChunks;
    if (args.viaOverpass) {
      const minFreshTs = Math.min(...freshChunks.map((c) => c.timestampMs));
      if (Number.isFinite(minFreshTs)) {
        console.log(`\nFetched OSM data freshness: ${fmtIsoShort(minFreshTs)}`);
        if (newestEditMs && minFreshTs < newestEditMs - 60_000) {
          console.warn(
            `! Warning: Overpass mirror was behind the latest changeset (${fmtIsoShort(newestEditMs)}).`,
          );
        }
      }
    }

    const afterBuildings = collectBuildings(freshChunks.map((c) => c.file));
    console.log("");
    printBuildingDiff(beforeBuildings, afterBuildings);
  }

  if (!args.noCopy) {
    fs.mkdirSync(path.dirname(targetMap), { recursive: true });
    fs.copyFileSync(builtMap, targetMap);
    const newSize = fs.statSync(targetMap).size;
    const delta = oldSize ? newSize - oldSize : 0;
    const sign = delta > 0 ? "+" : "";
    console.log(
      `\nCopied -> ${path.relative(sspRoot, targetMap)} (${fmtSize(newSize)}${oldSize ? `, ${sign}${(delta / 1024).toFixed(1)} KB` : ""})`,
    );
    console.log(
      `Next: git add maps/${MAP_CONFIG.name}.flymap && git commit && git push`,
    );
  } else {
    console.log(`\nDone (--no-copy): ${builtMap}`);
  }
}

main().catch((err) => {
  console.error(`x ${(err as Error).message}`);
  process.exit(1);
});
