// Everything the tool keeps on the user's machine, under one data directory:
//
//   worldbank/<date>.json                          pinned World Bank datasets (data refresh)
//   runs/<app>/<product>/<timestamp>-<cmd>.json.gz  recordings of every store-calling run
//   snapshots/<app>/<product>/<timestamp>.json     store prices before each apply (restore reads these)
//   state/<app>/<product>.json                     what the last apply did (Play regions it banded)
//
// The directory is $WORLDWIDE_DATA_DIR, else $XDG_DATA_HOME/worldwide, else ~/.local/share/worldwide.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Recording } from './recording.ts';

export function dataDir(): string {
  if (process.env.WORLDWIDE_DATA_DIR) return process.env.WORLDWIDE_DATA_DIR;
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'worldwide');
}

/** A filesystem-safe UTC timestamp, sortable as text: 2026-11-12T04-25-42Z. */
export const stamp = (d = new Date()): string => d.toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', '-');

/** Write atomically (temp file + rename), creating directories as needed. */
export function writeFileAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

// ---- recordings ----

export interface RunMeta {
  command: string;
  app: string;
  product: string;
  toolVersion: string;
  configHash: string;
  dataset: string;
}

/**
 * `<stem><rest>` in `dir`, or `<stem>_2<rest>`, `_3`... when that file exists: two runs in the same
 * second never overwrite each other, and the later one still sorts after the earlier.
 */
function freePath(dir: string, stem: string, rest: string): string {
  let path = join(dir, `${stem}${rest}`);
  for (let n = 2; existsSync(path); n++) path = join(dir, `${stem}_${n}${rest}`);
  return path;
}

export function saveRecording(meta: RunMeta, recording: Recording, derived?: unknown): string {
  const path = freePath(join(dataDir(), 'runs', meta.app, meta.product), stamp(new Date(recording.recordedAt)), `-${meta.command}.json.gz`);
  writeFileAtomic(path, gzipSync(JSON.stringify({ ...recording, meta, ...(derived === undefined ? {} : { derived }) })));
  return path;
}

/** Every recording file under the data directory, oldest first. */
export function listRecordings(): string[] {
  const root = join(dataDir(), 'runs');
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.json.gz')) out.push(p);
    }
  };
  walk(root);
  return out.sort((a, b) => (basename(a) < basename(b) ? -1 : 1));
}

export function readRecording(path: string): Recording {
  const bytes = readFileSync(path);
  const text = path.endsWith('.gz') ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8');
  return JSON.parse(text) as Recording;
}

/** "90d" / "12w" / "6m" -> milliseconds. */
export function parseAge(age: string): number {
  const m = age.match(/^(\d+)([dwm])$/);
  if (!m) throw new Error(`not an age: ${age} (use e.g. 90d, 12w or 6m)`);
  const days = Number(m[1]) * (m[2] === 'd' ? 1 : m[2] === 'w' ? 7 : 30);
  return days * 86_400_000;
}

/**
 * Delete recordings older than `age`. Apply and restore runs are kept unless
 * `includeApplies`, since they are the audit trail. Snapshots are never purged here.
 */
export function purgeRecordings(age: string, opts: { includeApplies: boolean; now?: Date }): string[] {
  const root = join(dataDir(), 'runs');
  if (!existsSync(root)) return [];
  const cutoff = (opts.now ?? new Date()).getTime() - parseAge(age);
  const removed: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        walk(p);
        continue;
      }
      if (!name.endsWith('.json.gz')) continue;
      if (!opts.includeApplies && /-(apply|restore)\.json\.gz$/.test(name)) continue;
      if (statSync(p).mtimeMs < cutoff) {
        rmSync(p);
        removed.push(p);
      }
    }
  };
  walk(root);
  return removed;
}

// ---- snapshots and state ----

export function snapshotPath(app: string, product: string, d = new Date()): string {
  return freePath(join(dataDir(), 'snapshots', app, product), stamp(d), '.json');
}

export function listSnapshots(app: string, product: string): string[] {
  const dir = join(dataDir(), 'snapshots', app, product);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()
    .map((n) => join(dir, n));
}

export interface ProductState {
  updatedAt: string;
  /** Play regions the last apply set to a band price; a region that leaves every band is reset to base. */
  playBandedRegions: string[];
  /** A subscription's App Store territories the last apply set to a band price; absent before then. */
  appleBandedTerritories?: string[];
}

const statePath = (app: string, product: string) => join(dataDir(), 'state', app, `${product}.json`);

export function readState(app: string, product: string): ProductState | undefined {
  const p = statePath(app, product);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as ProductState) : undefined;
}

export function writeState(app: string, product: string, state: ProductState): void {
  writeFileAtomic(statePath(app, product), `${JSON.stringify(state, null, 2)}\n`);
}
