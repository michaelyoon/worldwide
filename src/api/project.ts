// One app's pricing, as a library: plan, apply, restore, check and history for one product in one
// config file. The CLI is a thin layer over this; the desktop app and an MCP server use it too.
import { readFileSync } from 'node:fs';
import {
  appleBandedTerritories,
  appleIntent,
  googleIntent,
  playBandedRegions,
  readSnapshot,
  restoreIntents,
  restoreSubscriptionIntents,
  snapshotOf,
  subscriptionAppleIntent,
  subscriptionGoogleIntent,
  subscriptionWriteSummary,
  writeApple,
  writeGoogle,
  writeSnapshot,
  writeSubscriptionApple,
  writeSubscriptionGoogle,
  writeSummary,
  type WriteSummary,
} from '../apply.ts';
import { loadConfig, selectProduct } from '../config/load.ts';
import type { Band } from '../core/bands.ts';
import type { PricingConfig } from '../core/config.ts';
import { isChange, type PlanSummary, summarize, warningText } from '../core/describe.ts';
import { fromPlay, label, type Money } from '../core/money.ts';
import type { PlanRow } from '../core/plan.ts';
import { type Dataset, datasetAgeDays } from '../data/dataset.ts';
import { historyRows } from '../history-rows.ts';
import { countryHistory, lastApply, listRuns, type ObservationDbRow, observations, openHistory, type RunSummary } from '../history.ts';
import type { BuiltPlan } from '../pipeline.ts';
import { createContext, type FinishedRun, type RunContext } from '../run.ts';
import { listSnapshots, readState, snapshotPath, writeFileAtomic, writeState } from '../storage.ts';
import type { ProductType } from '../stores/apple/schedule.ts';

/** Which stores a run plans and writes. Both configured stores are always read (see {@link OpenOptions.store}). */
export type StoreChoice = 'apple' | 'google' | 'both';

export interface OpenOptions {
  /** Path to the config file, e.g. `pricing.yaml` in the app's repo. */
  config: string;
  /** The product to price, by its `id` in the config. Required when the config has more than one. */
  product?: string;
  /**
   * Plan and write only this store. The other, when configured, is still read for its conversion
   * of the base price, so every country is decided exactly as in a full plan. Default `both`.
   */
  store?: StoreChoice;
  /** A pinned World Bank dataset file to use instead of the newest one. */
  data?: string;
  /** Answer store requests from a recording instead of the network. Read-only runs only. */
  replay?: string;
}

/** The pinned World Bank dataset a run used. */
export interface DatasetInfo {
  /** e.g. `worldbank-2026-11-11` */
  name: string;
  /** `shipped with the tool`, or the file's path. */
  origin: string;
  /** When it was fetched from the World Bank (ISO timestamp). */
  retrievedAt: string;
  ageDays: number;
  /** Older than {@link STALE_DATASET_DAYS}: `refreshData()` pins a current one. */
  stale: boolean;
}

/** Where a run's recording went. Every run that reads a store saves one, and adds the run to the history database. */
export interface RunInfo {
  /** Path of the saved recording. Absent for a replay, or a run that never reached a store. */
  recording?: string;
  /** Set when the recording was saved but adding the run to the history database failed. */
  historyError?: string;
}

/** A plan: what each country's price is now, and what it should be. Computing one never changes anything. */
export interface Plan {
  app: string;
  /** The app's display name from the config (`name`), when it has one. */
  appName?: string;
  product: string;
  /** What is priced: a non-consumable in-app purchase (`iap`), the app itself, or a subscription. */
  productType: ProductType;
  configPath: string;
  /** Short hash of the config file's text, so a saved plan can tell when the config changed. */
  configHash: string;
  createdAt: string;
  /** The pricing method as the engine applied it: the config's settings over the defaults. */
  config: PricingConfig;
  /** The bands, with each band's price snapped to a valid price point. */
  bands: Band[];
  /** One row per country or territory, including the ones left at the store default and why. */
  rows: PlanRow[];
  summary: PlanSummary;
  /** What `apply` would send to each store. */
  writes: WriteSummary;
  dataset: DatasetInfo;
  /** Store names for display: `App Store`, `Google Play`. */
  stores: string[];
  /** A paid app with Play configured: Play has no API for its price, so Play prices are listed to set by hand. */
  playByHand: boolean;
  run: RunInfo;
}

/** A plan written to a file by {@link savePlan}, for a later {@link Project.apply}. */
export interface SavedPlan {
  format: 1;
  kind: 'worldwide plan';
  createdAt: string;
  app: string;
  product: string;
  configHash: string;
  dataset: string;
  rows: PlanRow[];
}

/** What {@link Project.apply} asks to confirm before writing. */
export interface PendingApply {
  plan: Plan;
  /** Prices that would change in each store. */
  changes: { apple: number; google: number };
}

export type ApplyProgress =
  /** The plan apply will write, ready before anything is confirmed or written. */
  | { kind: 'planned'; plan: Plan }
  /** The store prices before the write were saved here. `restore` puts them back. */
  | { kind: 'snapshot'; path: string }
  /** One store was written and re-read (or had nothing to write). */
  | { kind: 'written'; store: 'apple' | 'google'; written: boolean };

export interface ApplyOptions {
  /**
   * Apply exactly this plan (from {@link Project.plan} or {@link loadPlan}) instead of a fresh one.
   * Refused, with outcome `stale`, if the config or any live price changed since it was made.
   */
  plan?: Pick<SavedPlan, 'app' | 'product' | 'configHash' | 'rows'>;
  /** Do everything up to the write, then stop. Never writes. */
  dryRun?: boolean;
  /**
   * Asked once, after the plan is shown and before anything is written. Return true to write.
   * Required unless `dryRun`: nothing is ever written without it. Pass `() => true` to skip asking.
   */
  confirm?: (pending: PendingApply) => boolean | Promise<boolean>;
  onProgress?: (event: ApplyProgress) => void;
}

export interface ApplyResult {
  outcome: 'applied' | 'nothing-to-apply' | 'dry-run' | 'declined' | 'stale';
  /** The plan that was (or would have been) written. Absent when `stale`. */
  plan?: Plan;
  /** For `stale`: each live price that differs from the one the given plan was made from. */
  stale?: string[];
  /** The snapshot of the prices before the write. `restore` with it undoes the apply. */
  snapshot?: string;
  /** Prices the re-read showed did not take, one line each. Empty when everything verified. */
  didNotTake: string[];
  /**
   * A subscription with `existingSubscribers: lower` whose prices were written, but Play refused to
   * move the people already subscribed: what happened and what to do. Not a price, so not in
   * `didNotTake`, and `verified` still says whether the prices took.
   */
  notMoved?: string;
  /** True when every written store matched the plan on re-read; null when nothing was written. */
  verified: boolean | null;
  run: RunInfo;
}

/** One price a restore would change. */
export interface RestoreChange {
  /** Apple territory (ISO3) or Play region (ISO2). */
  code: string;
  store: 'apple' | 'google';
  /** The live price, or null when the store has none for it now. */
  from: Money | null;
  to: Money;
  /** App Store only: the territory goes back to automatic pricing (Apple's own conversion of the base). */
  automatic?: boolean;
}

export type RestoreProgress =
  | { kind: 'planned'; snapshot: string; takenAt: string; changes: RestoreChange[] }
  | { kind: 'snapshot'; path: string };

export interface RestoreOptions {
  /** As for {@link ApplyOptions.confirm}. Required: nothing is written without it. */
  confirm: (pending: { snapshot: string; takenAt: string; changes: RestoreChange[] }) => boolean | Promise<boolean>;
  onProgress?: (event: RestoreProgress) => void;
}

export interface RestoreResult {
  outcome: 'restored' | 'nothing-to-restore' | 'declined';
  snapshot: string;
  takenAt: string;
  changes: RestoreChange[];
  /** The snapshot of the prices before the restore, so it can be undone too. */
  before?: string;
  didNotTake: string[];
  verified: boolean | null;
  run: RunInfo;
}

/** Something {@link Project.check} found that needs a look. */
export interface Finding {
  /**
   * `drift`: a live price outside the tolerance. `moved`: a country's band, status or income group
   * changed since the last apply. `dataset`: the data is old. `warning`: a plan warning.
   * `did-not-take`: the last apply reported prices that did not take.
   */
  kind: 'drift' | 'moved' | 'dataset' | 'warning' | 'did-not-take';
  /** The country, when the finding is about one. */
  key?: string;
  message: string;
}

export interface CheckResult {
  /** Empty when everything is in sync. */
  findings: Finding[];
  lastApply: RunSummary | null;
  dataset: DatasetInfo;
  /** Things worth saying that aren't findings, e.g. that a paid app's Play prices can't be checked. */
  notes: string[];
  /** Set when the history database couldn't be read, so nothing was compared with the last apply. */
  historyReadError?: string;
  plan: Plan;
  run: RunInfo;
}

/** A dataset older than this many days is flagged. */
export const STALE_DATASET_DAYS = 400;

/** An error from a run that reached a store carries where its recording went. */
export function runOf(error: unknown): RunInfo | undefined {
  return (error as { run?: RunInfo } | null)?.run;
}

/** One product in one config: everything the tool does with it. */
export interface Project {
  readonly configPath: string;
  readonly app: string;
  readonly product: string;
  /** Compare the config with live store prices. Changes nothing; records the run. */
  plan(): Promise<Plan>;
  /** Plan, confirm, snapshot, write, then re-read every written store and report what did not take. */
  apply(options: ApplyOptions): Promise<ApplyResult>;
  /** Put the prices back to a snapshot (a path from {@link snapshots}, or `latest`), with the same verification. */
  restore(snapshot: string, options: RestoreOptions): Promise<RestoreResult>;
  /** Snapshot paths for this product, oldest first. */
  snapshots(): string[];
  /** Drift and change detection against the last apply. Records the run. */
  check(): Promise<CheckResult>;
  /** Past runs, newest first. */
  runs(limit?: number): RunSummary[];
  /** The most recent apply that wrote to a store, or null when this product has never had one. */
  lastApply(): RunSummary | null;
  /** One country's prices over time, newest first. `country` is ISO3, ISO2 or a name. */
  countryHistory(country: string, limit?: number): ObservationDbRow[];
}

/** Open one product of a config. Throws when the config is missing or invalid, or names no such product. */
export function openProject(options: OpenOptions): Project {
  const store = options.store ?? 'both';
  const config = loadConfig(options.config);
  const product = selectProduct(config, options.product);
  const app = config.file.app;
  const ctx = (readOnly: boolean): RunContext =>
    createContext(
      { config: options.config, store, ...(options.product !== undefined ? { product: options.product } : {}), ...(options.data !== undefined ? { data: options.data } : {}), ...(options.replay !== undefined ? { replay: options.replay } : {}) },
      { readOnly },
    );

  return {
    configPath: config.path,
    app,
    product: product.id,

    async plan() {
      const c = ctx(true);
      const run: FinishedRun = { command: 'plan' };
      return withRun(c, run, async () => {
        const plan = await planOf(c);
        run.rows = plan.rows;
        return plan;
      });
    },

    async apply(opts) {
      if (options.replay && !opts.dryRun) throw new Error('apply cannot run on a replay: it writes to the stores (use a dry run to see what it would do)');
      // A dry run never writes: the recorder refuses any write, as it does for plan.
      const c = ctx(Boolean(opts.dryRun));
      const run: FinishedRun = { command: opts.dryRun ? 'apply-dry-run' : 'apply' };
      return withRun(c, run, async (): Promise<ApplyResult> => {
        const built = await c.buildPlan();
        run.rows = built.rows;
        let plan = describePlan(c, built.rows, built);
        if (opts.plan) {
          const given = opts.plan;
          if (given.app !== app || given.product !== product.id) throw new Error(`the plan is for ${given.app} / ${given.product}, not ${app} / ${product.id}`);
          if (given.configHash !== c.configHash) throw new Error(`${config.path} has changed since the plan was made; plan again`);
          const stale = staleRows(given.rows, built.rows);
          if (stale.length) return { outcome: 'stale', stale, didNotTake: [], verified: null, run: {} };
          run.rows = given.rows;
          plan = describePlan(c, given.rows, built);
        }
        opts.onProgress?.({ kind: 'planned', plan });
        const rows = plan.rows;
        const done = (outcome: ApplyResult['outcome']): ApplyResult => ({ outcome, plan, didNotTake: [], verified: null, run: {} });
        if (!rows.some(isChange)) return done('nothing-to-apply');
        if (opts.dryRun) return done('dry-run');
        if (!opts.confirm) throw new Error('apply writes to the stores and needs a confirm function (pass () => true to skip asking)');
        if (!(await opts.confirm({ plan, changes: plan.summary.changes }))) return done('declined');

        const snapPath = snapshotPath(app, product.id);
        writeSnapshot(snapPath, snapshotOf(built, app, product.id));
        opts.onProgress?.({ kind: 'snapshot', path: snapPath });

        const missed: string[] = [];
        const tolerance = c.pricing.method.tolerance;
        run.after = {};
        run.verified = false;
        run.didNotTake = missed;
        if (built.subscription) {
          // A subscription: new prices where they change, existing subscribers kept or moved as the config says.
          const existing = product.existingSubscribers ?? 'keep';
          const { apple: sa, google: sg } = built.subscription;
          let notMoved: string | undefined;
          if (sa) {
            const intent = subscriptionAppleIntent(rows, existing);
            const r = await writeSubscriptionApple(sa.client, sa.priced, intent);
            if (r.written) {
              run.applied = true;
              run.after.apple = intent;
            }
            missed.push(...r.missed);
            opts.onProgress?.({ kind: 'written', store: 'apple', written: r.written });
          }
          if (sg) {
            const intent = subscriptionGoogleIntent(rows, sg.subscription, sg.basePlan.basePlanId, existing);
            const r = await writeSubscriptionGoogle(sg.client, intent, sg.regionsVersion);
            if (r.written) {
              run.applied = true;
              run.after.google = intent;
            }
            missed.push(...r.missed);
            notMoved = r.notMoved;
            opts.onProgress?.({ kind: 'written', store: 'google', written: r.written });
          }
          // Which countries this apply banded, per store, so one that later leaves every band is reset.
          const prev = readState(app, product.id);
          writeState(app, product.id, {
            updatedAt: new Date().toISOString(),
            playBandedRegions: sg ? playBandedRegions(rows) : (prev?.playBandedRegions ?? []),
            ...(sa ? { appleBandedTerritories: appleBandedTerritories(rows) } : prev?.appleBandedTerritories ? { appleBandedTerritories: prev.appleBandedTerritories } : {}),
          });
          run.verified = missed.length === 0;
          return { outcome: 'applied', plan, snapshot: snapPath, didNotTake: missed, ...(notMoved ? { notMoved } : {}), verified: run.verified, run: {} };
        }
        if (built.apple) {
          const intent = appleIntent(rows);
          const r = await writeApple(built.apple.client, built.apple.priced, c.pricing.base.territory, intent, tolerance);
          if (r.written) {
            run.applied = true;
            run.after.apple = intent;
          }
          missed.push(...r.missed);
          opts.onProgress?.({ kind: 'written', store: 'apple', written: r.written });
        }
        if (built.google) {
          const intent = googleIntent(rows, built.google.product);
          const r = await writeGoogle(built.google.client, intent);
          if (r.written) {
            run.applied = true;
            run.after.google = intent;
          }
          missed.push(...r.missed);
          opts.onProgress?.({ kind: 'written', store: 'google', written: r.written });
          writeState(app, product.id, { updatedAt: new Date().toISOString(), playBandedRegions: playBandedRegions(rows) });
        }
        run.verified = missed.length === 0;
        return { outcome: 'applied', plan, snapshot: snapPath, didNotTake: missed, verified: run.verified, run: {} };
      }, true);
    },

    async restore(target, opts) {
      if (options.replay) throw new Error('restore cannot run on a replay: it writes to the stores');
      const snapshots = listSnapshots(app, product.id);
      const path = target === 'latest' ? snapshots.at(-1) : target;
      if (!path) throw new Error(`no snapshots for ${app} / ${product.id}`);
      const snap = readSnapshot(path);
      if (snap.app !== app || snap.product !== product.id) throw new Error(`${path} is a snapshot of ${snap.app} / ${snap.product}, not ${app} / ${product.id}`);
      const c = ctx(false);
      const run: FinishedRun = { command: 'restore' };
      return withRun(c, run, async (): Promise<RestoreResult> => {
        const built = await c.buildPlan();
        run.rows = built.rows;
        if (snap.apple && built.apple && (snap.apple.type !== built.apple.priced.type || snap.apple.id !== built.apple.priced.id)) {
          throw new Error(`${path} holds the App Store prices of a different ${snap.apple.type === 'paid-app' ? 'app' : 'in-app purchase'} (${snap.apple.id}) than this product (${built.apple.priced.id})`);
        }
        const sub = built.subscription;
        if (sub?.apple && snap.subscription?.apple && snap.subscription.apple.id !== sub.apple.priced.id) {
          throw new Error(`${path} holds the App Store prices of a different subscription (${snap.subscription.apple.id}) than this product (${sub.apple.priced.id})`);
        }
        // A subscription is put back with new prices for new subscribers only (restoreSubscriptionIntents).
        const subIntents = sub ? restoreSubscriptionIntents(snap, built.rows, sub.google?.subscription) : undefined;
        const intents = sub ? undefined : restoreIntents(snap, built.google?.product);
        const appleWant = (sub ? sub.apple && subIntents?.apple : built.apple && intents?.apple)?.territories;
        const googleWant = (sub ? sub.google && subIntents?.google : built.google && intents?.google)?.regions;
        const changes: RestoreChange[] = [];
        const liveApple = new Map(built.rows.flatMap((r) => (r.apple ? [[r.apple.territory, r.apple] as const] : [])));
        for (const [t, want] of appleWant ?? []) {
          const now = liveApple.get(t);
          if (!now || label(now.current) !== label(want.price) || now.currentManual !== want.manual) {
            changes.push({ code: t, store: 'apple', from: now ? now.current : null, to: want.price, ...(want.manual ? {} : { automatic: true }) });
          }
        }
        const liveGoogle = new Map(built.rows.flatMap((r) => (r.google ? [[r.google.region, r.google] as const] : [])));
        for (const [region, want] of googleWant ?? []) {
          const now = liveGoogle.get(region);
          if (!now || label(fromPlay(now.current)) !== label(fromPlay(want))) {
            changes.push({ code: region, store: 'google', from: now ? fromPlay(now.current) : null, to: fromPlay(want) });
          }
        }
        const base = { snapshot: path, takenAt: snap.takenAt, changes, didNotTake: [], verified: null, run: {} };
        opts.onProgress?.({ kind: 'planned', snapshot: path, takenAt: snap.takenAt, changes });
        if (!changes.length) return { outcome: 'nothing-to-restore', ...base };
        if (!(await opts.confirm({ snapshot: path, takenAt: snap.takenAt, changes }))) return { outcome: 'declined', ...base };

        const before = snapshotPath(app, product.id);
        writeSnapshot(before, snapshotOf(built, app, product.id));
        opts.onProgress?.({ kind: 'snapshot', path: before });
        const missed: string[] = [];
        const tolerance = c.pricing.method.tolerance;
        run.after = {};
        run.didNotTake = missed;
        if (sub?.apple && subIntents?.apple?.needed) {
          missed.push(...(await writeSubscriptionApple(sub.apple.client, sub.apple.priced, subIntents.apple)).missed);
          run.applied = true;
          run.after.apple = subIntents.apple;
        }
        if (sub?.google && subIntents?.google?.needed) {
          missed.push(...(await writeSubscriptionGoogle(sub.google.client, subIntents.google, sub.google.regionsVersion)).missed);
          run.applied = true;
          run.after.google = subIntents.google;
        }
        if (built.apple && intents?.apple && snap.apple) {
          missed.push(...(await writeApple(built.apple.client, built.apple.priced, snap.apple.baseTerritory, intents.apple, tolerance)).missed);
          run.applied = true;
          run.after.apple = intents.apple;
        }
        if (built.google && intents?.google) {
          missed.push(...(await writeGoogle(built.google.client, intents.google)).missed);
          run.applied = true;
          run.after.google = intents.google;
        }
        run.verified = missed.length === 0;
        return { ...base, outcome: 'restored', before, didNotTake: missed, verified: run.verified };
      }, true);
    },

    snapshots: () => listSnapshots(app, product.id),

    async check() {
      const c = ctx(true);
      const run: FinishedRun = { command: 'check' };
      return withRun(c, run, async (): Promise<CheckResult> => {
        const plan = await planOf(c);
        run.rows = plan.rows;
        return { ...findDrift(c, plan), plan, run: {} };
      });
    },

    runs(limit) {
      const db = openHistory();
      try {
        return listRuns(db, app, product.id, limit);
      } finally {
        db.close();
      }
    },

    lastApply() {
      const db = openHistory();
      try {
        return lastApply(db, app, product.id) ?? null;
      } finally {
        db.close();
      }
    },

    countryHistory(country, limit) {
      const db = openHistory();
      try {
        return countryHistory(db, app, product.id, country, limit);
      } finally {
        db.close();
      }
    },
  };
}

/**
 * Run `f`, then save the run's recording and add it to history. A run that writes is recorded even
 * when it fails, as the audit trail, and the thrown error carries `run` (see {@link runOf}); a
 * read-only run that fails is not, so history never shows a failed plan as one with no changes.
 */
async function withRun<T extends { run: RunInfo }>(c: RunContext, run: FinishedRun, f: () => Promise<T>, writes = false): Promise<T> {
  let result: T;
  try {
    result = await f();
  } catch (e) {
    if (writes && e && typeof e === 'object') Object.assign(e, { run: c.finishRun(run) });
    throw e;
  }
  Object.assign(result.run, c.finishRun(run));
  return result;
}

function datasetInfo(d: Dataset): DatasetInfo {
  const ageDays = datasetAgeDays(d);
  return { name: d.name, origin: d.origin, retrievedAt: d.retrievedAt, ageDays, stale: ageDays > STALE_DATASET_DAYS };
}

function describePlan(c: RunContext, rows: PlanRow[], built: BuiltPlan): Plan {
  const bands = built.bands;
  return {
    app: c.config.file.app,
    ...(c.config.file.name !== undefined ? { appName: c.config.file.name } : {}),
    product: c.product.id,
    productType: c.product.type,
    configPath: c.config.path,
    configHash: c.configHash,
    createdAt: new Date().toISOString(),
    config: c.pricing,
    bands,
    rows,
    summary: summarize(rows),
    writes: built.subscription
      ? subscriptionWriteSummary(rows, built.subscription, c.product.existingSubscribers ?? 'keep')
      : writeSummary(rows, built.google?.product, Boolean(built.apple), c.playByHand),
    dataset: datasetInfo(c.dataset),
    stores: c.stores,
    playByHand: c.playByHand,
    run: {},
  };
}

async function planOf(c: RunContext): Promise<Plan> {
  const built = await c.buildPlan();
  return describePlan(c, built.rows, built);
}

/** Write a plan to a file for a later apply. */
export function savePlan(plan: Plan, path: string): void {
  const saved: SavedPlan = {
    format: 1,
    kind: 'worldwide plan',
    createdAt: plan.createdAt,
    app: plan.app,
    product: plan.product,
    configHash: plan.configHash,
    dataset: plan.dataset.name,
    rows: plan.rows,
  };
  writeFileAtomic(path, `${JSON.stringify(saved)}\n`);
}

/** Read a plan saved by {@link savePlan} (or by `plan --out`, including before the tool was renamed). */
export function loadPlan(path: string): SavedPlan {
  const saved = JSON.parse(readFileSync(path, 'utf8')) as Omit<SavedPlan, 'kind'> & { kind: string };
  if ((saved.kind !== 'worldwide plan' && saved.kind !== 'pricing-cli plan') || saved.format !== 1) throw new Error(`${path} is not a saved worldwide plan`);
  return { ...saved, kind: 'worldwide plan' };
}

/** Live current prices that differ from those a saved plan was computed from. */
function staleRows(saved: readonly PlanRow[], live: readonly PlanRow[]): string[] {
  const now = new Map(live.map((r) => [r.key, r]));
  const out: string[] = [];
  for (const s of saved) {
    const l = now.get(s.key);
    if (s.apple && (l?.apple?.currentPointId !== s.apple.currentPointId || l.apple.currentManual !== s.apple.currentManual)) {
      out.push(`${s.key} App Store: planned from ${label(s.apple.current)}, now ${l?.apple ? label(l.apple.current) : 'absent'}`);
    }
    if (s.google && label(fromPlay(s.google.current)) !== (l?.google ? label(fromPlay(l.google.current)) : '')) {
      out.push(`${s.key} Play: planned from ${label(fromPlay(s.google.current))}, now ${l?.google ? label(fromPlay(l.google.current)) : 'absent'}`);
    }
  }
  return out;
}

// ---- check ----

const describeDecision = (h: { status: string; bandPrice: string | null; reason: string | null }) =>
  h.status === 'banded' ? `band $${h.bandPrice}` : h.status === 'override' ? `override $${h.bandPrice}` : (h.reason ?? h.status);

const amt = (currency: string | null, amount: number | null) => (currency && amount !== null ? `${currency} ${Number(amount.toFixed(2))}` : '-');

/** July 1 of the most recent July, when the World Bank publishes new income groups. */
export function lastReclassification(now = new Date()): Date {
  const year = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return new Date(Date.UTC(year, 6, 1));
}

function findDrift(c: RunContext, plan: Plan): Omit<CheckResult, 'plan' | 'run'> {
  const app = c.config.file.app;
  const product = c.product.id;
  const now = historyRows(plan.rows, c.pricing.base);
  const findings: Finding[] = [];
  let last: RunSummary | undefined;
  let before = new Map<string, ObservationDbRow>();
  let historyReadError: string | undefined;
  try {
    const db = openHistory();
    try {
      last = lastApply(db, app, product);
      if (last) before = observations(db, last.id);
    } finally {
      db.close();
    }
  } catch (e) {
    historyReadError = (e as Error).message;
  }

  for (const r of now) {
    const prev = before.get(r.key);
    if (r.apple && !r.apple.inSync) {
      const live = amt(r.apple.currentCurrency, r.apple.current);
      const why =
        prev?.apple_after === null || prev?.apple_after === undefined
          ? last ? 'not written by the last apply' : 'never applied'
          : amt(prev.apple_current_currency, prev.apple_after) !== live || (prev.apple_after_manual === 1) !== r.apple.currentManual
            ? `changed since the last apply, which left it at ${amt(prev.apple_current_currency, prev.apple_after)} (a console edit, or a store-side change)`
            : 'the target moved (Apple revised its local prices, or the config or data changed)';
      findings.push({ kind: 'drift', key: r.key, message: `${r.key} ${r.name}: App Store ${live}, target ${amt(r.apple.targetCurrency, r.apple.target)}: ${why}` });
    }
    if (r.google && !r.google.inSync) {
      const live = amt(r.google.currentCurrency, r.google.current);
      const why =
        prev?.google_after === null || prev?.google_after === undefined
          ? last ? 'not written by the last apply' : 'never applied'
          : amt(prev.google_current_currency, prev.google_after) !== live
            ? `changed since the last apply, which left it at ${amt(prev.google_current_currency, prev.google_after)} (a console edit)`
            : `exchange rates moved it more than ±${Math.round(c.pricing.method.tolerance * 100)}% from its target since the last apply`;
      findings.push({ kind: 'drift', key: r.key, message: `${r.key} ${r.name}: Play ${live}, target ${amt(r.google.targetCurrency, r.google.target)}: ${why}` });
    }
    if (prev) {
      const was = describeDecision({ status: prev.status, bandPrice: prev.band_price, reason: null });
      const is = describeDecision(r);
      if (prev.status !== r.status || prev.band_price !== r.bandPrice) {
        findings.push({ kind: 'moved', key: r.key, message: `${r.key} ${r.name}: ${prev.status === 'banded' || prev.status === 'override' ? was : prev.status} at the last apply, now ${is}` });
      }
      if (prev.income !== r.income) {
        findings.push({ kind: 'moved', key: r.key, message: `${r.key} ${r.name}: World Bank income group ${prev.income ?? 'none'} -> ${r.income ?? 'none'}` });
      }
    }
  }

  const july = lastReclassification();
  if (plan.dataset.stale) {
    findings.push({ kind: 'dataset', message: `The World Bank dataset ${plan.dataset.name} is ${plan.dataset.ageDays} days old. Run \`worldwide data refresh\`.` });
  } else if (new Date(plan.dataset.retrievedAt) < july) {
    findings.push({
      kind: 'dataset',
      message: `${plan.dataset.name} predates the World Bank's income-group update of ${july.toISOString().slice(0, 10)}. Run \`worldwide data refresh\`.`,
    });
  }
  for (const r of plan.rows) for (const w of r.warnings) findings.push({ kind: 'warning', key: r.key, message: warningText(r, w) });
  if (last?.didNotTake.length) {
    findings.push({ kind: 'did-not-take', message: `The last apply (${last.at.slice(0, 10)}) reported ${last.didNotTake.length} price(s) that did not take: ${last.didNotTake.join('; ')}` });
  }
  const notes = c.playByHand
    ? ["Google Play: a paid app's prices can't be read through Play's API, so they aren't checked. A country whose band changed is listed below; update it in Play Console by hand."]
    : [];
  return { findings, lastApply: last ?? null, dataset: plan.dataset, notes, ...(historyReadError ? { historyReadError } : {}) };
}
