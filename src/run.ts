// What every store-calling command needs: the config and product, the pinned dataset, credentials,
// and a fetch that records the run (or replays an old one).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type LoadedConfig, loadConfig, pricingConfig, selectProduct } from './config/load.ts';
import type { ProductConfig } from './config/schema.ts';
import type { PricingConfig } from './core/config.ts';
import { appleKey, googleServiceAccount } from './credentials.ts';
import { type Dataset, loadDataset } from './data/dataset.ts';
import { buildPlan, type BuiltPlan } from './pipeline.ts';
import { type Fetch, type RecordedExchange, recordingFetch, replayFetch } from './recording.ts';
import { type AfterWrite, historyRows } from './history-rows.ts';
import type { PlanRow } from './core/plan.ts';
import { openHistory, recordRun, type RunRecord } from './history.ts';
import { purgeRecordings, readRecording, readState, saveRecording } from './storage.ts';
import { basename } from 'node:path';
import { ascToken } from './stores/apple/client.ts';
import { playAccessToken } from './stores/google/client.ts';
import pkg from '../package.json' with { type: 'json' };

export const VERSION: string = pkg.version;

export interface GlobalOptions {
  config: string;
  product?: string;
  store: 'apple' | 'google' | 'both';
  data?: string;
  replay?: string;
}

export interface RunContext {
  config: LoadedConfig;
  configHash: string;
  product: ProductConfig;
  pricing: PricingConfig;
  dataset: Dataset;
  useApple: boolean;
  useGoogle: boolean;
  /** Store names for display. */
  stores: string[];
  /** A paid app with Play configured: Play has no API for its price, so its prices are listed to set by hand. */
  playByHand: boolean;
  fetch: Fetch;
  replaying: boolean;
  buildPlan(): Promise<BuiltPlan>;
  /**
   * Save this run's recording, with its derived rows, and add the run to the history database.
   * A no-op when replaying. Returns the recording's path and any problem writing history.
   */
  finishRun(run: FinishedRun): { recording?: string; historyError?: string };
}

export interface FinishedRun {
  command: string;
  rows?: readonly PlanRow[];
  after?: AfterWrite;
  applied?: boolean;
  verified?: boolean | null;
  didNotTake?: string[];
}

/** What a recording carries besides the HTTP exchanges, so history can be rebuilt from it. */
export interface DerivedRun {
  configText: string;
  applied: boolean;
  verified: boolean | null;
  didNotTake: string[];
  rows: RunRecord['rows'];
}

export function createContext(opts: GlobalOptions, mode: { readOnly: boolean }): RunContext {
  const config = loadConfig(opts.config);
  const configText = readFileSync(config.path, 'utf8');
  const configHash = createHash('sha256').update(configText).digest('hex').slice(0, 12);
  const product = selectProduct(config, opts.product);
  const pricing = pricingConfig(config.file, product);
  const dataset = loadDataset(opts.data);
  if (config.file.retention) purgeRecordings(config.file.retention, { includeApplies: false });

  const useApple = Boolean(product.apple) && opts.store !== 'google';
  const useGoogle = Boolean(product.google) && opts.store !== 'apple';
  if (!useApple && !useGoogle) throw new Error(`product ${product.id} has no ${opts.store === 'apple' ? 'apple' : 'google'} section in ${config.path}`);

  const entries: RecordedExchange[] = [];
  const replaying = opts.replay !== undefined;
  const fetch: Fetch = replaying
    ? replayFetch(readRecording(opts.replay as string))
    : recordingFetch((input, init) => globalThis.fetch(input, init), entries, mode);

  // Credentials are read only when a store is actually called, and never in a replay.
  let appleToken: { value: string; at: number } | undefined;
  const tokenApple = () => {
    if (replaying) return 'replay';
    if (!appleToken || Date.now() - appleToken.at > 8 * 60_000) appleToken = { value: ascToken(appleKey(config.file, config.dir)), at: Date.now() };
    return appleToken.value;
  };
  const tokenGoogle = async () => (replaying ? 'replay' : playAccessToken(fetch, googleServiceAccount(config.file, config.dir)));

  const state = readState(config.file.app, product.id);
  return {
    config,
    configHash,
    product,
    pricing,
    dataset,
    useApple,
    useGoogle,
    stores: [useApple ? 'App Store' : '', useGoogle ? (product.type === 'paid-app' ? 'Google Play (prices set by hand)' : 'Google Play') : ''].filter(Boolean),
    playByHand: useGoogle && product.type === 'paid-app',
    fetch,
    replaying,
    buildPlan: () =>
      buildPlan(
        pricing,
        dataset.raw,
        {
          type: product.type,
          // Both configured stores are read; --store limits what is planned and written (see StoreTargets.only).
          ...(product.apple ? { apple: { ...product.apple, token: tokenApple } } : {}),
          ...(product.google ? { google: { ...product.google, token: tokenGoogle } } : {}),
          ...(opts.store === 'apple' || opts.store === 'google' ? { only: opts.store } : {}),
          ...(state ? { previouslyBanded: new Set(state.playBandedRegions) } : {}),
          ...(state?.appleBandedTerritories ? { appleBanded: new Set(state.appleBandedTerritories) } : {}),
        },
        fetch,
      ),
    finishRun(run) {
      if (replaying || !entries.length) return {};
      const meta = { command: run.command, app: config.file.app, product: product.id, toolVersion: VERSION, configHash, dataset: dataset.name };
      const derived: DerivedRun = {
        configText,
        applied: run.applied ?? false,
        verified: run.verified ?? null,
        didNotTake: run.didNotTake ?? [],
        rows: run.rows ? historyRows(run.rows, pricing.base, run.after) : [],
      };
      const at = new Date().toISOString();
      const recording = saveRecording(meta, { recordedAt: at, entries }, derived);
      try {
        const db = openHistory();
        try {
          recordRun(db, runRecord(recording, at, meta, derived));
        } finally {
          db.close();
        }
        return { recording };
      } catch (e) {
        return { recording, historyError: (e as Error).message };
      }
    },
  };
}

export function runRecord(
  recording: string,
  at: string,
  meta: { command: string; app: string; product: string; toolVersion: string; configHash: string; dataset: string },
  d: DerivedRun,
): RunRecord {
  return {
    id: basename(recording, '.json.gz'),
    at,
    ...meta,
    configText: d.configText,
    recording,
    applied: d.applied,
    verified: d.verified,
    didNotTake: d.didNotTake,
    rows: d.rows,
  };
}
