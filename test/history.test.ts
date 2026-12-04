import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastReclassification } from '../src/cli/commands.ts';
import { countryHistory, type HistoryRow, lastApply, listRuns, openHistory, recordRun, type RunRecord } from '../src/history.ts';

const row = (current: number, after: number | null): HistoryRow => ({
  key: 'IND',
  name: 'India',
  income: 'Lower middle income',
  level: 0.23,
  year: 2025,
  status: 'banded',
  bandPrice: '1.49',
  reason: 'band <0.30 -> $1.49',
  apple: null,
  google: { region: 'IN', currentCurrency: 'INR', current, targetCurrency: 'INR', target: 170, inSync: current === 170, after },
});

const run = (id: string, at: string, command: string, applied: boolean, rows: HistoryRow[]): RunRecord => ({
  id,
  at,
  command,
  app: 'example',
  product: 'premium',
  toolVersion: '0',
  configHash: 'h',
  configText: 'app: example',
  dataset: 'worldbank-2026-11-11',
  recording: null,
  applied,
  verified: applied ? true : null,
  didNotTake: [],
  rows,
});

describe('history database', () => {
  const db = openHistory(join(mkdtempSync(join(tmpdir(), 'worldwide-history-')), 'history.sqlite'));
  recordRun(db, run('a', '2026-11-01T00:00:00Z', 'plan', false, [row(550, null)]));
  recordRun(db, run('b', '2026-11-02T00:00:00Z', 'apply', true, [row(550, 170)]));
  recordRun(db, run('c', '2026-11-03T00:00:00Z', 'check', false, [row(170, null)]));

  test('the last apply is the latest run that wrote, not the latest run', () => {
    expect(lastApply(db, 'example', 'premium')?.id).toBe('b');
  });

  test('runs list newest first, with their planned change counts', () => {
    expect(listRuns(db, 'example', 'premium').map((r) => [r.id, r.changes])).toEqual([
      ['c', 0],
      ['b', 1],
      ['a', 1],
    ]);
  });

  test('a country can be found by ISO3, ISO2 or name, and re-recording a run replaces it', () => {
    expect(countryHistory(db, 'example', 'premium', 'in').map((r) => r.google_current)).toEqual([170, 550, 550]);
    expect(countryHistory(db, 'example', 'premium', 'India')).toHaveLength(3);
    recordRun(db, run('c', '2026-11-03T00:00:00Z', 'check', false, [row(175, null)]));
    expect(countryHistory(db, 'example', 'premium', 'IND')[0]?.google_current).toBe(175);
  });
});

test('the World Bank reclassifies income groups each July 1', () => {
  expect(lastReclassification(new Date('2026-11-12')).toISOString().slice(0, 10)).toBe('2026-07-01');
  expect(lastReclassification(new Date('2027-03-01')).toISOString().slice(0, 10)).toBe('2026-07-01');
  expect(lastReclassification(new Date('2027-07-02')).toISOString().slice(0, 10)).toBe('2027-07-01');
});
