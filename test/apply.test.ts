import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appleIntent, googleIntent, playBandedRegions, readSnapshot, restoreIntents, type Snapshot, verifyApple, verifyGoogle, writeApple, writeSummary } from '../src/apply.ts';
import type { PlanRow } from '../src/core/plan.ts';
import { appleClient } from '../src/stores/apple/client.ts';
import type { OneTimeProduct } from '../src/stores/google/onetime.ts';

const m = (currency: string, amount: number) => ({ currency, amount });
const pm = (currencyCode: string, units: string, nanos = 0) => ({ currencyCode, units, nanos });

const rows: PlanRow[] = [
  {
    key: 'USA',
    name: 'United States',
    decision: { status: 'unbanded' },
    warnings: [],
    apple: { territory: 'USA', current: m('USD', 4.99), currentPointId: 'usa-499', currentManual: true, target: m('USD', 4.99), manualPointId: 'usa-499', inSync: true },
    google: { region: 'US', current: pm('USD', '4', 990000000), target: pm('USD', '4', 990000000), inSync: true },
  },
  {
    key: 'IND',
    name: 'India',
    decision: { status: 'banded', band: { below: 0.3, price: '1.49' } },
    warnings: [],
    // In sync within tolerance: keeps its current point even though the target point differs.
    apple: { territory: 'IND', current: m('INR', 149), currentPointId: 'ind-149', currentManual: true, target: m('INR', 159), manualPointId: 'ind-159', inSync: true },
    google: { region: 'IN', current: pm('INR', '550'), target: pm('INR', '170'), inSync: false },
  },
  {
    key: 'XKX',
    name: 'Kosovo',
    decision: { status: 'banded', band: { below: 0.45, price: '1.99' } },
    warnings: [],
    apple: { territory: 'XKS', current: m('EUR', 5.99), currentPointId: 'xks-599', currentManual: false, target: m('EUR', 1.99), manualPointId: 'xks-199', inSync: false },
  },
  {
    key: 'POL',
    name: 'Poland',
    decision: { status: 'excluded', income: 'High income' },
    warnings: [],
    // Was manual (banded by hand), now goes back to automatic.
    apple: { territory: 'POL', current: m('PLN', 9.99), currentPointId: 'pol-999', currentManual: true, target: m('PLN', 22.99), inSync: false },
    google: { region: 'PL', current: pm('PLN', '22', 990000000), target: pm('PLN', '22', 990000000), inSync: true },
  },
];

const liveProduct: OneTimeProduct = {
  productId: 'premium',
  regionsVersion: { version: '2026/01' },
  purchaseOptions: [
    {
      purchaseOptionId: 'lifetime',
      regionalPricingAndAvailabilityConfigs: [
        { regionCode: 'US', price: pm('USD', '4', 990000000) },
        { regionCode: 'IN', price: pm('INR', '550') },
        { regionCode: 'PL', price: pm('PLN', '22', 990000000) },
      ],
    },
  ],
};

describe('apply: Apple', () => {
  const intent = appleIntent(rows);

  test('manual points: in-sync ones keep their current point, out-of-sync ones get the target, automatic ones are left out', () => {
    expect(intent.manualPointIds).toEqual(['usa-499', 'ind-149', 'xks-199']);
    expect(intent.needed).toBe(true);
    expect(intent.territories.get('POL')).toEqual({ price: m('PLN', 22.99), manual: false });
  });

  test('verification: manual prices must match exactly, automatic ones within tolerance', () => {
    const after = new Map([
      ['USA', { pointId: 'usa-499', price: m('USD', 4.99), manual: true }],
      ['IND', { pointId: 'ind-149', price: m('INR', 149), manual: true }],
      ['XKS', { pointId: 'xks-599', price: m('EUR', 5.99), manual: false }],
      ['POL', { pointId: 'pol-auto', price: m('PLN', 23.99), manual: false }],
    ]);
    expect(verifyApple(intent, after, 0.1)).toEqual(['XKS App Store: wanted EUR 1.99 (manual), got EUR 5.99 (automatic)']);
  });

  test('nothing to write when every territory is in sync', () => {
    expect(appleIntent(rows.map((r) => (r.apple ? { ...r, apple: { ...r.apple, inSync: true } } : r))).needed).toBe(false);
  });

  test('the POST replaces the schedule with the base territory and the manual points, then re-reads', async () => {
    const posted: unknown[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return Response.json({ data: { type: 'inAppPurchasePriceSchedules', id: 'iap1' } }, { status: 201 });
      }
      if (url.includes('/iapPriceSchedule?')) return Response.json({ data: { type: 'inAppPurchasePriceSchedules', id: 'iap1' } });
      // The re-read shows the old prices: nothing took.
      return Response.json({ data: [], included: [] });
    };
    const result = await writeApple(appleClient(fetch, () => 'token'), { type: 'iap', appId: 'app1', id: 'iap1' }, 'USA', intent, 0.1);
    const body = posted[0] as { data: { relationships: { baseTerritory: unknown; manualPrices: { data: unknown[] } } }; included: { id: string; relationships: { inAppPurchasePricePoint: { data: { id: string } } } }[] };
    expect(body.data.relationships.baseTerritory).toEqual({ data: { type: 'territories', id: 'USA' } });
    expect(body.included.map((i) => [i.id, i.relationships.inAppPurchasePricePoint.data.id])).toEqual([
      ['${price0}', 'usa-499'],
      ['${price1}', 'ind-149'],
      ['${price2}', 'xks-199'],
    ]);
    expect(result.written).toBe(true);
    expect(result.missed).toHaveLength(4); // the re-read returned nothing, and that is reported, not hidden
  });

  test('a paid app posts the same schedule under the app price resources', async () => {
    const intent = appleIntent(rows);
    const posted: { url: string; body: unknown }[] = [];
    const reads: string[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ data: { type: 'appPriceSchedules', id: 'app1' } }, { status: 201 });
      }
      reads.push(url);
      if (url.includes('/appPriceSchedule?')) return Response.json({ data: { type: 'appPriceSchedules', id: 'app1' } });
      return Response.json({ data: [], included: [] });
    };
    await writeApple(appleClient(fetch, () => 'token'), { type: 'paid-app', appId: 'app1', id: 'app1' }, 'USA', intent, 0.1);
    expect(posted[0]?.url).toEndWith('/v1/appPriceSchedules');
    const body = posted[0]?.body as { data: { type: string; relationships: Record<string, unknown> }; included: { type: string; relationships: Record<string, { data: { type: string; id: string } }> }[] };
    expect(body.data.type).toBe('appPriceSchedules');
    expect(body.data.relationships.app).toEqual({ data: { type: 'apps', id: 'app1' } });
    expect(Object.keys(body.data.relationships).sort()).toEqual(['app', 'baseTerritory', 'manualPrices']);
    expect(body.included[0]?.type).toBe('appPrices');
    expect(body.included[0]?.relationships).toEqual({ appPricePoint: { data: { type: 'appPricePoints', id: 'usa-499' } } });
    expect(reads[0]).toEndWith('/v1/apps/app1/appPriceSchedule?include=baseTerritory');
    expect(reads[1]).toContain('/v1/appPriceSchedules/app1/manualPrices?include=appPricePoint,territory');
  });
});

describe('apply: Play', () => {
  test('only out-of-sync regions change, and the live product is not mutated', () => {
    const intent = googleIntent(rows, liveProduct);
    expect(intent.needed).toBe(true);
    expect(intent.regions.get('IN')).toEqual(pm('INR', '170'));
    expect(intent.regions.get('PL')).toEqual(pm('PLN', '22', 990000000));
    expect(liveProduct.purchaseOptions[0]?.regionalPricingAndAvailabilityConfigs[1]?.price).toEqual(pm('INR', '550'));
  });

  test('verification compares every region', () => {
    const intent = googleIntent(rows, liveProduct);
    const after = new Map([
      ['US', pm('USD', '4', 990000000)],
      ['IN', pm('INR', '550')],
      ['PL', pm('PLN', '22', 990000000)],
    ]);
    expect(verifyGoogle(intent.regions, after)).toEqual(['IN Play: wanted INR 170, got INR 550']);
  });

  test('banded regions are remembered for the next apply', () => {
    expect(playBandedRegions(rows)).toEqual(['IN']);
  });
});

describe('write summary', () => {
  test('counts what each whole-object write resends and what it changes', () => {
    expect(writeSummary(rows, liveProduct, true)).toEqual({
      apple: { write: true, manual: 3, changed: 1, unchanged: 2, toAutomatic: 1, automatic: 1 },
      google: { write: true, regions: 3, changed: 1 },
    });
  });
});

describe('restore', () => {
  test('a snapshot puts back its manual points and its Play prices', () => {
    const snap: Snapshot = {
      format: 1,
      takenAt: '2026-11-12T00:00:00Z',
      app: 'example',
      product: 'premium',
      apple: {
        type: 'iap',
        id: 'iap1',
        baseTerritory: 'USA',
        prices: [
          { territory: 'USA', pointId: 'usa-499', price: m('USD', 4.99), manual: true },
          { territory: 'IND', pointId: 'ind-auto', price: m('INR', 499), manual: false },
        ],
      },
      google: {
        productId: 'premium',
        product: { ...liveProduct, purchaseOptions: [{ purchaseOptionId: 'lifetime', regionalPricingAndAvailabilityConfigs: [{ regionCode: 'IN', price: pm('INR', '550') }] }] },
      },
    };
    const live = structuredClone(liveProduct);
    live.purchaseOptions[0]!.regionalPricingAndAvailabilityConfigs[1]!.price = pm('INR', '170');
    const { apple, google } = restoreIntents(snap, live);
    expect(apple?.manualPointIds).toEqual(['usa-499']);
    expect(google?.regions.get('IN')).toEqual(pm('INR', '550'));
    expect(google?.regions.get('US')).toEqual(pm('USD', '4', 990000000)); // regions not in the snapshot keep their live price
  });
});

test('a snapshot from before paid apps (with iapId) reads as an in-app purchase', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'worldwide-snap-')), 'old.json');
  writeFileSync(path, JSON.stringify({ format: 1, takenAt: '2026-11-12T16:47:28Z', app: 'example', product: 'premium', apple: { iapId: 'iap1', baseTerritory: 'USA', prices: [] } }));
  expect(readSnapshot(path).apple).toEqual({ type: 'iap', id: 'iap1', baseTerritory: 'USA', prices: [] });
});

test('a file that is not a snapshot, such as a gzipped run recording, says so instead of how parsing failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-snap-'));
  const recording = join(dir, '2026-11-27T01-08-29Z-apply.json.gz');
  writeFileSync(recording, Bun.gzipSync(JSON.stringify({ meta: {}, entries: [] })));
  expect(() => readSnapshot(recording)).toThrow(`${recording} is not a worldwide snapshot`);
  const other = join(dir, 'other.json');
  writeFileSync(other, '[1, 2]');
  expect(() => readSnapshot(other)).toThrow(`${other} is not a worldwide snapshot`);
});
