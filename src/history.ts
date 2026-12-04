// A compact, queryable history of every run: what each country's live price, target, band and
// level were, and what each apply wrote and whether it took. It lives in <data dir>/history.sqlite.
//
// The recordings are the source of truth: every run also stores its derived rows in its
// recording, so `data reindex` can rebuild this database (additively: rows outlive purged
// recordings). That is also why there are no migrations: a new schema means a rebuild.
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './storage.ts';

export const SCHEMA_VERSION = 1;

export interface HistoryRow {
  key: string;
  name: string;
  income: string | null;
  level: number | null;
  year: number | null;
  status: string;
  bandPrice: string | null;
  reason: string;
  apple: null | {
    territory: string;
    currentCurrency: string;
    current: number;
    currentManual: boolean;
    targetCurrency: string;
    target: number;
    targetManual: boolean;
    inSync: boolean;
    /** What an apply left it at (null for runs that didn't write). */
    after: number | null;
    afterManual: boolean | null;
  };
  google: null | {
    region: string;
    currentCurrency: string;
    current: number;
    targetCurrency: string;
    target: number;
    inSync: boolean;
    after: number | null;
  };
}

export interface RunRecord {
  /** The recording's file stem, e.g. 2026-11-12T16-47-31Z-apply. */
  id: string;
  at: string;
  command: string;
  app: string;
  product: string;
  toolVersion: string;
  configHash: string;
  configText: string | null;
  dataset: string;
  recording: string | null;
  /** True when an apply or restore wrote to a store. */
  applied: boolean;
  /** For applies: true when the re-read matched; null otherwise. */
  verified: boolean | null;
  didNotTake: string[];
  rows: HistoryRow[];
}

export function historyPath(): string {
  return join(dataDir(), 'history.sqlite');
}

export function openHistory(path = historyPath()): Database {
  mkdirSync(join(path, '..'), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run('PRAGMA journal_mode = WAL');
  const version = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version !== 0 && version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`${path} has schema ${version}; this version uses ${SCHEMA_VERSION}. Delete it and run \`worldwide data reindex\` to rebuild it from the recordings.`);
  }
  db.run(`CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, at TEXT NOT NULL, command TEXT NOT NULL, app TEXT NOT NULL, product TEXT NOT NULL,
    tool_version TEXT, config_hash TEXT, config_text TEXT, dataset TEXT, recording TEXT,
    applied INTEGER NOT NULL, verified INTEGER, did_not_take TEXT NOT NULL DEFAULT '[]')`);
  db.run(`CREATE TABLE IF NOT EXISTS observations (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, key TEXT NOT NULL, name TEXT NOT NULL,
    income TEXT, level REAL, year INTEGER, status TEXT NOT NULL, band_price TEXT, reason TEXT,
    apple_territory TEXT, apple_current_currency TEXT, apple_current REAL, apple_current_manual INTEGER,
    apple_target_currency TEXT, apple_target REAL, apple_target_manual INTEGER, apple_in_sync INTEGER,
    apple_after REAL, apple_after_manual INTEGER,
    google_region TEXT, google_current_currency TEXT, google_current REAL, google_target_currency TEXT,
    google_target REAL, google_in_sync INTEGER, google_after REAL,
    PRIMARY KEY (run_id, key))`);
  db.run('CREATE INDEX IF NOT EXISTS runs_by_product ON runs (app, product, at)');
  db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}

const b = (v: boolean | null | undefined) => (v === null || v === undefined ? null : v ? 1 : 0);

/** How many runs an app has in the history, over all its products. */
export function countAppRuns(db: Database, app: string): number {
  return (db.query('SELECT count(*) AS n FROM runs WHERE app = ?').get(app) as { n: number }).n;
}

/** Delete an app's runs and their rows. Their recordings are the caller's to remove first, or reindex brings them back. */
export function deleteAppRuns(db: Database, app: string): number {
  db.run('DELETE FROM observations WHERE run_id IN (SELECT id FROM runs WHERE app = ?)', [app]);
  return db.run('DELETE FROM runs WHERE app = ?', [app]).changes;
}

/** Insert or replace one run and its rows. */
export function recordRun(db: Database, run: RunRecord): void {
  const insertRun = db.prepare(`INSERT OR REPLACE INTO runs
    (id, at, command, app, product, tool_version, config_hash, config_text, dataset, recording, applied, verified, did_not_take)
    VALUES ($id, $at, $command, $app, $product, $toolVersion, $configHash, $configText, $dataset, $recording, $applied, $verified, $didNotTake)`);
  const insertRow = db.prepare(`INSERT OR REPLACE INTO observations VALUES (
    $runId, $key, $name, $income, $level, $year, $status, $bandPrice, $reason,
    $appleTerritory, $appleCurrentCurrency, $appleCurrent, $appleCurrentManual, $appleTargetCurrency, $appleTarget, $appleTargetManual,
    $appleInSync, $appleAfter, $appleAfterManual,
    $googleRegion, $googleCurrentCurrency, $googleCurrent, $googleTargetCurrency, $googleTarget, $googleInSync, $googleAfter)`);
  db.transaction(() => {
    db.prepare('DELETE FROM observations WHERE run_id = ?').run(run.id);
    insertRun.run({
      id: run.id,
      at: run.at,
      command: run.command,
      app: run.app,
      product: run.product,
      toolVersion: run.toolVersion,
      configHash: run.configHash,
      configText: run.configText,
      dataset: run.dataset,
      recording: run.recording,
      applied: b(run.applied),
      verified: b(run.verified),
      didNotTake: JSON.stringify(run.didNotTake),
    });
    for (const r of run.rows) {
      insertRow.run({
        runId: run.id,
        key: r.key,
        name: r.name,
        income: r.income,
        level: r.level,
        year: r.year,
        status: r.status,
        bandPrice: r.bandPrice,
        reason: r.reason,
        appleTerritory: r.apple?.territory ?? null,
        appleCurrentCurrency: r.apple?.currentCurrency ?? null,
        appleCurrent: r.apple?.current ?? null,
        appleCurrentManual: b(r.apple?.currentManual),
        appleTargetCurrency: r.apple?.targetCurrency ?? null,
        appleTarget: r.apple?.target ?? null,
        appleTargetManual: b(r.apple?.targetManual),
        appleInSync: b(r.apple?.inSync),
        appleAfter: r.apple?.after ?? null,
        appleAfterManual: b(r.apple?.afterManual),
        googleRegion: r.google?.region ?? null,
        googleCurrentCurrency: r.google?.currentCurrency ?? null,
        googleCurrent: r.google?.current ?? null,
        googleTargetCurrency: r.google?.targetCurrency ?? null,
        googleTarget: r.google?.target ?? null,
        googleInSync: b(r.google?.inSync),
        googleAfter: r.google?.after ?? null,
      });
    }
  })();
}

export interface RunSummary {
  id: string;
  at: string;
  command: string;
  dataset: string;
  configHash: string;
  applied: boolean;
  verified: boolean | null;
  didNotTake: string[];
  changes: number;
}

type RunDbRow = { id: string; at: string; command: string; dataset: string; config_hash: string; applied: number; verified: number | null; did_not_take: string; changes: number };
const toSummary = (r: RunDbRow): RunSummary => ({
  id: r.id,
  at: r.at,
  command: r.command,
  dataset: r.dataset,
  configHash: r.config_hash,
  applied: r.applied === 1,
  verified: r.verified === null ? null : r.verified === 1,
  didNotTake: JSON.parse(r.did_not_take) as string[],
  changes: r.changes,
});

const RUN_SELECT = `SELECT r.id, r.at, r.command, r.dataset, r.config_hash, r.applied, r.verified, r.did_not_take,
  (SELECT COUNT(*) FROM observations o WHERE o.run_id = r.id AND (o.apple_in_sync = 0 OR o.google_in_sync = 0)) AS changes
  FROM runs r`;

export function listRuns(db: Database, app: string, product: string, limit = 50): RunSummary[] {
  return (db.query(`${RUN_SELECT} WHERE r.app = ? AND r.product = ? ORDER BY r.at DESC LIMIT ?`).all(app, product, limit) as RunDbRow[]).map(toSummary);
}

/** The most recent apply that wrote to a store. */
export function lastApply(db: Database, app: string, product: string): RunSummary | undefined {
  const r = db.query(`${RUN_SELECT} WHERE r.app = ? AND r.product = ? AND r.applied = 1 ORDER BY r.at DESC LIMIT 1`).get(app, product) as RunDbRow | null;
  return r ? toSummary(r) : undefined;
}

export interface ObservationDbRow {
  run_id: string;
  at: string;
  command: string;
  key: string;
  name: string;
  income: string | null;
  level: number | null;
  status: string;
  band_price: string | null;
  apple_current_currency: string | null;
  apple_current: number | null;
  apple_current_manual: number | null;
  apple_target: number | null;
  apple_after: number | null;
  apple_after_manual: number | null;
  google_current_currency: string | null;
  google_current: number | null;
  google_target: number | null;
  google_after: number | null;
}

export function observations(db: Database, runId: string): Map<string, ObservationDbRow> {
  const rows = db.query('SELECT o.*, r.at, r.command FROM observations o JOIN runs r ON r.id = o.run_id WHERE o.run_id = ?').all(runId) as ObservationDbRow[];
  return new Map(rows.map((r) => [r.key, r]));
}

/** One country's rows over time, newest first. `key` is an ISO3 code, an ISO2 code or a name. */
export function countryHistory(db: Database, app: string, product: string, key: string, limit = 50): ObservationDbRow[] {
  return db
    .query(
      `SELECT o.*, r.at, r.command FROM observations o JOIN runs r ON r.id = o.run_id
       WHERE r.app = ? AND r.product = ? AND (o.key = upper(?) OR o.google_region = upper(?) OR o.apple_territory = upper(?) OR lower(o.name) = lower(?))
       ORDER BY r.at DESC LIMIT ?`,
    )
    .all(app, product, key, key, key, key, limit) as ObservationDbRow[];
}
