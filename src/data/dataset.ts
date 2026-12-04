// Pinned World Bank datasets. `plan` never fetches World Bank data live: it uses the newest pinned
// dataset (one shipped with the tool, or one written by `data refresh`) and names it.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { WbCountry, WbIndicatorRow, WorldBankRaw } from '../core/countries.ts';
import type { Fetch } from '../recording.ts';
import { dataDir, writeFileAtomic } from '../storage.ts';
import { fetchWorldBank, WORLD_BANK_API, WORLD_BANK_PATHS } from '../stores/worldbank.ts';
import shipped from './worldbank-2026-11-11.json' with { type: 'json' };

export interface DatasetFile {
  format: 1;
  source: string;
  /** When the data was fetched (ISO timestamp). */
  retrievedAt: string;
  /** The World Bank's own last-updated date for the indicators. */
  lastUpdated?: string;
  urls: string[];
  countries: WbCountry[];
  ppp: WbIndicatorRow[];
  fx: WbIndicatorRow[];
}

export interface Dataset {
  /** e.g. "worldbank-2026-11-11" */
  name: string;
  /** Where it came from: "shipped with the tool" or a file path. */
  origin: string;
  retrievedAt: string;
  raw: WorldBankRaw;
}

const SHIPPED_NAME = 'worldbank-2026-11-11';

const toDataset = (name: string, origin: string, f: DatasetFile): Dataset => ({
  name,
  origin,
  retrievedAt: f.retrievedAt,
  raw: { countries: f.countries, ppp: f.ppp, fx: f.fx },
});

export function readDatasetFile(path: string): Dataset {
  const f = JSON.parse(readFileSync(path, 'utf8')) as DatasetFile;
  if (f.format !== 1 || !Array.isArray(f.countries)) throw new Error(`${path} is not a pinned World Bank dataset`);
  return toDataset(basename(path, '.json'), path, f);
}

/** The newest pinned dataset: the user's latest `data refresh`, or the shipped one if that is newer or there is none. */
export function loadDataset(file?: string): Dataset {
  if (file) return readDatasetFile(file);
  const dir = join(dataDir(), 'worldbank');
  const latest = existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => /^worldbank-\d{4}-\d{2}-\d{2}\.json$/.test(n))
        .sort()
        .at(-1)
    : undefined;
  if (latest && basename(latest, '.json') >= SHIPPED_NAME) return readDatasetFile(join(dir, latest));
  return toDataset(SHIPPED_NAME, 'shipped with the tool', shipped as DatasetFile);
}

/** A pinned dataset by name: the shipped one, or worldbank-<date>.json in the data directory. */
export function datasetByName(name: string): Dataset {
  if (name === SHIPPED_NAME) return toDataset(SHIPPED_NAME, 'shipped with the tool', shipped as DatasetFile);
  return readDatasetFile(join(dataDir(), 'worldbank', `${name}.json`));
}

/** Days since the dataset was retrieved. */
export const datasetAgeDays = (d: Dataset, now = new Date()): number =>
  Math.floor((now.getTime() - new Date(d.retrievedAt).getTime()) / 86_400_000);

/** Fetch the current World Bank data and pin it as worldbank-<today>.json. Returns the file path. */
export async function refreshDataset(fetch: Fetch, now = new Date()): Promise<string> {
  const raw = await fetchWorldBank(fetch);
  const date = now.toISOString().slice(0, 10);
  const file: DatasetFile = {
    format: 1,
    source: 'World Bank API v2',
    retrievedAt: now.toISOString(),
    urls: Object.values(WORLD_BANK_PATHS).map((p) => `${WORLD_BANK_API}${p}`),
    countries: raw.countries.map((c) => ({ id: c.id, iso2Code: c.iso2Code, name: c.name, incomeLevel: { id: c.incomeLevel.id, value: c.incomeLevel.value } })),
    ppp: raw.ppp.map((r) => ({ countryiso3code: r.countryiso3code, date: r.date, value: r.value })),
    fx: raw.fx.map((r) => ({ countryiso3code: r.countryiso3code, date: r.date, value: r.value })),
  };
  const path = join(dataDir(), 'worldbank', `worldbank-${date}.json`);
  writeFileAtomic(path, `${JSON.stringify(file)}\n`);
  return path;
}
