// The tool's local data: pinned World Bank datasets, run recordings and the history database.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appleIntent, googleIntent } from '../apply.ts';
import { type LoadedConfig, loadConfig, pricingConfig } from '../config/load.ts';
import { datasetByName, loadDataset, refreshDataset } from '../data/dataset.ts';
import { historyRows } from '../history-rows.ts';
import { countAppRuns, deleteAppRuns, historyPath, openHistory, recordRun } from '../history.ts';
import { buildPlan } from '../pipeline.ts';
import { replayFetch } from '../recording.ts';
import { type DerivedRun, runRecord } from '../run.ts';
import { dataDir, listRecordings, readRecording } from '../storage.ts';

export interface DataRefreshResult {
  /** The new pinned dataset file. */
  path: string;
  /** The dataset it replaces as the newest. */
  previous: string;
  /** Countries whose World Bank income group changed, one line each: `IND India: Low income -> Lower middle income`. */
  incomeChanges: string[];
}

/** Fetch the current World Bank data and pin it; later plans use it. Reads only the World Bank API. */
export async function refreshData(): Promise<DataRefreshResult> {
  const before = loadDataset();
  const path = await refreshDataset((input, init) => globalThis.fetch(input, init));
  const after = loadDataset(path);
  const income = new Map(before.raw.countries.map((c) => [c.id, c.incomeLevel.value]));
  const incomeChanges = after.raw.countries
    .filter((c) => c.incomeLevel.id !== 'NA' && income.has(c.id) && income.get(c.id) !== c.incomeLevel.value)
    .map((c) => `${c.id} ${c.name}: ${income.get(c.id)} -> ${c.incomeLevel.value}`);
  return { path, previous: before.name, incomeChanges };
}

export interface ReindexResult {
  /** The history database rebuilt. */
  database: string;
  indexed: string[];
  /** Recordings left out, each with the reason. */
  skipped: string[];
}

/**
 * Rebuild the history database from the recordings. Additive: runs whose recordings were purged
 * stay. A recording made before runs stored their results is recomputed by replaying it, but only
 * when `config` is the config it was made with (same hash).
 */
export async function reindexHistory(config?: string): Promise<ReindexResult> {
  let loaded: LoadedConfig | undefined;
  let configText = '';
  if (config) {
    try {
      loaded = loadConfig(config);
      configText = readFileSync(loaded.path, 'utf8');
    } catch {
      loaded = undefined;
    }
  }
  const hash = configText ? createHash('sha256').update(configText).digest('hex').slice(0, 12) : '';
  const db = openHistory();
  const indexed: string[] = [];
  const skipped: string[] = [];
  try {
    for (const path of listRecordings()) {
      const rec = readRecording(path);
      const meta = rec.meta as Parameters<typeof runRecord>[2] | undefined;
      if (!meta?.app || !meta.product) {
        skipped.push(`${path}: not a worldwide run`);
        continue;
      }
      if (rec.derived) {
        recordRun(db, runRecord(path, rec.recordedAt, meta, rec.derived as DerivedRun));
        indexed.push(path);
        continue;
      }
      const product = loaded?.file.app === meta.app ? loaded.file.products.find((p) => p.id === meta.product) : undefined;
      if (!loaded || !product || meta.configHash !== hash) {
        skipped.push(`${path}: made before runs stored their results, with a config other than ${loaded?.path ?? config ?? 'the one given'}`);
        continue;
      }
      const pricing = pricingConfig(loaded.file, product);
      const fetch = replayFetch(rec);
      const plan = await buildPlan(
        pricing,
        datasetByName(meta.dataset).raw,
        {
          type: product.type,
          ...(product.apple && rec.entries.some((e) => e.url.includes('appstoreconnect')) ? { apple: { ...product.apple, token: () => 'replay' } } : {}),
          ...(product.google && rec.entries.some((e) => e.url.includes('androidpublisher')) ? { google: { ...product.google, token: async () => 'replay' } } : {}),
        },
        fetch,
      );
      const wroteApple = rec.entries.some(
        (e) => (e.method === 'POST' && /\/v1\/(inAppPurchasePriceSchedules|appPriceSchedules)$/.test(e.url)) || (e.method === 'PATCH' && /\/v1\/subscriptions\/[^/]+$/.test(e.url)),
      );
      const wroteGoogle = rec.entries.some((e) => e.method === 'PATCH' && e.url.includes('androidpublisher'));
      const after = {
        ...(wroteApple ? { apple: appleIntent(plan.rows) } : {}),
        ...(wroteGoogle && plan.google ? { google: googleIntent(plan.rows, plan.google.product) } : {}),
      };
      const derived: DerivedRun = {
        configText,
        applied: wroteApple || wroteGoogle,
        verified: null,
        didNotTake: [],
        rows: historyRows(plan.rows, pricing.base, after),
      };
      recordRun(db, runRecord(path, rec.recordedAt, meta, derived));
      indexed.push(`${path} (recomputed)`);
    }
  } finally {
    db.close();
  }
  return { database: historyPath(), indexed, skipped };
}

// ---- one app's history ----

export interface AppHistory {
  /** Runs in the history database, over all the app's products. */
  runs: number;
  /** The app's folders of recordings, snapshots and state that exist. */
  folders: string[];
}

/** What Worldwide keeps about an app besides its config: its run history, recordings, snapshots and state. */
export function appHistory(app: string): AppHistory {
  const folders = ['runs', 'snapshots', 'state'].map((d) => join(dataDir(), d, app)).filter((p) => existsSync(p));
  const db = openHistory();
  try {
    return { runs: countAppRuns(db, app), folders };
  } finally {
    db.close();
  }
}

/**
 * Forget an app's runs in the history database. Remove its folders (from {@link appHistory}) first:
 * `data reindex` rebuilds the database from the recordings, so it would bring the runs back.
 */
export function forgetAppHistory(app: string): number {
  const db = openHistory();
  try {
    return deleteAppRuns(db, app);
  } finally {
    db.close();
  }
}
