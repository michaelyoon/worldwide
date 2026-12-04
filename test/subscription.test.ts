// A subscription priced end to end, replayed from a recording of a read-only plan of a test
// subscription (fixtures/example-app/monthly.yaml), at Apple's and Play's conversion of $4.99
// everywhere.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProject } from '../src/api/project.ts';
import type { PlanRow } from '../src/core/plan.ts';
import { replayFetch } from '../src/recording.ts';
import { readRecording, readState } from '../src/storage.ts';
import type { JsonApiResource } from '../src/stores/apple/client.ts';

const DIR = `${import.meta.dir}/../fixtures/example-app`;
const CONFIG = `${DIR}/monthly.yaml`;
const REC = `${DIR}/monthly-plan.json.gz`;

describe('a subscription, replayed from a live read-only plan', () => {
  const prevDataDir = process.env.WORLDWIDE_DATA_DIR;
  let rows: PlanRow[] = [];
  let writes: Awaited<ReturnType<ReturnType<typeof openProject>['plan']>>['writes'] = {};
  const byKey = (k: string) => rows.find((r) => r.key === k);

  beforeAll(async () => {
    // No state from earlier applies: a fresh data folder.
    process.env.WORLDWIDE_DATA_DIR = mkdtempSync(join(tmpdir(), 'worldwide-subscription-'));
    const plan = await openProject({ config: CONFIG, replay: REC }).plan();
    rows = plan.rows;
    writes = plan.writes;
  });
  afterAll(() => {
    if (prevDataDir === undefined) delete process.env.WORLDWIDE_DATA_DIR;
    else process.env.WORLDWIDE_DATA_DIR = prevDataDir;
  });

  test('countries are banded as for an in-app purchase, and each store converts the band price', () => {
    expect(rows.filter((r) => r.decision.status === 'banded').length).toBe(98);
    expect(byKey('IND')?.apple).toMatchObject({ current: { currency: 'INR', amount: 499 }, target: { currency: 'INR', amount: 149 }, inSync: false });
    expect(byKey('IND')?.google?.target).toEqual({ currencyCode: 'INR', units: '160' });
  });

  test('every App Store price is fixed: an unbanded territory keeps its own, and nothing reverts to automatic', () => {
    const apple = rows.flatMap((r) => (r.apple ? [r] : []));
    expect(apple.length).toBe(175);
    expect(apple.every((r) => r.apple?.currentManual && r.apple.manualPointId)).toBe(true);
    const unbanded = apple.filter((r) => r.decision.status !== 'banded' && r.decision.status !== 'override');
    expect(unbanded.every((r) => r.apple?.inSync && r.apple.manualPointId === r.apple.currentPointId)).toBe(true);
    expect(byKey('USA')?.apple).toMatchObject({ target: { currency: 'USD', amount: 4.99 }, inSync: true });
  });

  test('a fresh subscription has nothing to reset or flag', () => {
    expect(rows.flatMap((r) => r.warnings)).toEqual([]);
  });

  test('apply would send a new price only where it changes, and keep existing subscribers on theirs', () => {
    expect(writes.subscription).toEqual({
      existingSubscribers: 'keep',
      apple: { write: true, changed: 92, territories: 175, moved: 0 },
      google: { write: true, regions: 174, changed: 89, moved: 0 },
    });
  });
});

// ---- writes, on a scripted network built from the same recording ----
// Reads are replayed; the writes are captured, and change what the stores answer afterwards as
// the real ones would: Apple gains a price starting today per territory, Play holds the PATCHed
// subscription. So the re-read after a write, a later plan and a restore all see the new prices.

describe('writing a subscription, on a scripted network', () => {
  const prevDataDir = process.env.WORLDWIDE_DATA_DIR;
  let realFetch: typeof fetch;
  let writes: { method: string; url: string; body: Record<string, unknown> }[] = [];
  let fake: ReturnType<typeof scripted>;
  /** Play refuses to move existing subscribers. */
  let refuseMove = false;

  function scripted() {
    const rec = readRecording(REC);
    const replay = replayFetch(rec);
    const body = (re: RegExp) => JSON.parse(rec.entries.find((e) => re.test(decodeURIComponent(e.url)))?.response ?? '{}');
    // Every subscription price point the recording names, for prices added by a write.
    const points = new Map<string, JsonApiResource>();
    for (const e of rec.entries) {
      if (!e.url.includes('appstoreconnect') || !e.response?.startsWith('{')) continue;
      const b = JSON.parse(e.response) as { data?: unknown; included?: JsonApiResource[] };
      for (const x of [...(Array.isArray(b.data) ? (b.data as JsonApiResource[]) : []), ...(b.included ?? [])]) if (x.type === 'subscriptionPricePoints') points.set(x.id, x);
    }
    const prices = body(/\/v1\/subscriptions\/\d+\/prices\?/) as { data: JsonApiResource[]; included: JsonApiResource[] };
    let subscription = body(/\/subscriptions\/example_monthly$/) as Record<string, unknown>;
    let n = 0;
    const today = new Date().toISOString().slice(0, 10);
    return {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const path = decodeURIComponent(new URL(url).pathname);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method !== 'GET' && !url.endsWith('convertRegionPrices') && !url.includes('oauth2')) {
          const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
          writes.push({ method, url: decodeURIComponent(url), body: b });
          if (method === 'PATCH' && /\/v1\/subscriptions\/\d+$/.test(path)) {
            for (const p of (b as { included: JsonApiResource[] }).included) {
              const territory = p.relationships?.territory?.data?.id as string;
              const point = p.relationships?.subscriptionPricePoint?.data?.id as string;
              prices.data.push({ type: 'subscriptionPrices', id: `new-${n++}`, attributes: { startDate: today, preserved: false, planType: 'UPFRONT' }, relationships: { territory: { data: { type: 'territories', id: territory } }, subscriptionPricePoint: { data: { type: 'subscriptionPricePoints', id: point } } } });
              const resource = points.get(point);
              if (resource) prices.included.push(resource);
            }
            return Response.json({ data: { type: 'subscriptions', id: path.split('/').at(-1) } });
          }
          if (method === 'PATCH' && path.endsWith('/subscriptions/example_monthly')) {
            subscription = b;
            return Response.json(subscription);
          }
          // As Play answers it live: 204 with no body (2026-11-30).
          if (path.endsWith(':migratePrices')) return refuseMove ? Response.json({ error: { code: 400, message: 'Base plan is not active' } }, { status: 400 }) : new Response(null, { status: 204 });
          return Response.json({ error: `not scripted: ${method} ${path}` }, { status: 500 });
        }
        if (/\/v1\/subscriptions\/\d+\/prices$/.test(path)) return Response.json(prices);
        if (path.endsWith('/subscriptions/example_monthly')) return Response.json(subscription);
        return replay(input as string, init);
      }) as typeof fetch,
    };
  }

  /** The recorded IDs with keys made here: nothing reaches a real store. */
  function project(existing: 'keep' | 'lower'): string {
    const dir = mkdtempSync(join(tmpdir(), 'worldwide-subscription-write-'));
    process.env.WORLDWIDE_DATA_DIR = join(dir, 'data');
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(join(dir, 'asc.json'), JSON.stringify({ key: ec, key_id: 'TESTKEY', issuer_id: 'test-issuer' }));
    writeFileSync(join(dir, 'play.json'), JSON.stringify({ type: 'service_account', client_email: 'test@example.iam.gserviceaccount.com', private_key: rsa }));
    const text = readFileSync(CONFIG, 'utf8')
      .replace(/existingSubscribers: \w+/, `existingSubscribers: ${existing}`)
      .replace(/credentials:[\s\S]*$/, 'credentials:\n  apple: { keyFile: asc.json }\n  google: { serviceAccountFile: play.json }\n');
    writeFileSync(join(dir, 'pricing.yaml'), text);
    return join(dir, 'pricing.yaml');
  }

  beforeAll(() => {
    realFetch = globalThis.fetch;
  });
  beforeEach(() => {
    writes = [];
    refuseMove = false;
    fake = scripted();
    globalThis.fetch = fake.fetch;
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    if (prevDataDir === undefined) delete process.env.WORLDWIDE_DATA_DIR;
    else process.env.WORLDWIDE_DATA_DIR = prevDataDir;
  });

  const summary = (w: (typeof writes)[number]) => `${w.method} ${new URL(w.url).pathname.split('/').slice(-2).join('/')}`;
  const included = (w: (typeof writes)[number] | undefined) => (w?.body as { included: { attributes: { startDate: null; preserveCurrentPrice: boolean }; relationships: { territory: { data: { id: string } } } }[] }).included;

  test('keep: one App Store PATCH with a new price where it changes, one Play PATCH, nobody moved, then verified', async () => {
    const config = project('keep');
    const r = await openProject({ config }).apply({ confirm: () => true });
    expect(r).toMatchObject({ outcome: 'applied', verified: true, didNotTake: [] });
    expect(writes.map(summary)).toEqual(['PATCH subscriptions/9000000003', 'PATCH subscriptions/example_monthly']);
    const apple = included(writes[0]);
    expect(apple.length).toBe(92);
    expect(apple.every((p) => p.attributes.preserveCurrentPrice && p.attributes.startDate === null)).toBe(true);
    expect(writes[1]?.url).toContain('updateMask=basePlans&regionsVersion.version=');
    const india = (writes[1]?.body as { basePlans: { regionalConfigs: { regionCode: string; price: unknown }[] }[] }).basePlans[0]?.regionalConfigs.find((c) => c.regionCode === 'IN');
    expect(india?.price).toEqual({ currencyCode: 'INR', units: '160' });

    // The stores now match: a fresh plan has nothing to change, and the state knows what was banded.
    const after = await openProject({ config }).plan();
    expect(after.summary.changes).toEqual({ apple: 0, google: 0 });
    const state = readState('example-app', 'monthly');
    expect(state?.appleBandedTerritories?.length).toBeGreaterThan(90);
    expect(state?.appleBandedTerritories).toContain('IND');
    expect(state?.playBandedRegions).toContain('IN');
  });

  test('lower: existing subscribers move where the price went down, on both stores', async () => {
    const r = await openProject({ config: project('lower') }).apply({ confirm: () => true });
    expect(r).toMatchObject({ outcome: 'applied', verified: true });
    expect(r.didNotTake).toEqual([]);
    expect(writes.map(summary)).toEqual(['PATCH subscriptions/9000000003', 'PATCH subscriptions/example_monthly', 'POST basePlans/example-monthly-base-plan:migratePrices']);
    expect(included(writes[0]).every((p) => !p.attributes.preserveCurrentPrice)).toBe(true);
    const migration = writes[2]?.body as { regionalPriceMigrations: { regionCode: string; oldestAllowedPriceVersionTime: string }[]; regionsVersion: { version: string } };
    expect(migration.regionalPriceMigrations.length).toBe(89);
    expect(migration.regionalPriceMigrations.map((m) => m.regionCode)).toContain('IN');
    expect(migration.regionsVersion.version).toBeTruthy();
  });

  test("a refused move is reported on its own: the prices took, so nothing 'did not take'", async () => {
    refuseMove = true;
    const r = await openProject({ config: project('lower') }).apply({ confirm: () => true });
    expect(r).toMatchObject({ outcome: 'applied', verified: true, didNotTake: [] });
    expect(r.notMoved).toStartWith("Google Play didn't move people already subscribed in 89 regions to the lower price (Play POST ");
    expect(r.notMoved).toContain('Base plan is not active');
    expect(r.notMoved).toContain("Applying again won't retry the move");
  });

  test('restore puts both back for new subscribers, moving nobody', async () => {
    const config = project('lower');
    const project_ = openProject({ config });
    await project_.apply({ confirm: () => true });
    writes = [];
    const r = await project_.restore('latest', { confirm: () => true });
    expect(r).toMatchObject({ outcome: 'restored', verified: true });
    expect(r.changes.filter((c) => c.store === 'apple').length).toBe(92);
    expect(writes.map(summary)).toEqual(['PATCH subscriptions/9000000003', 'PATCH subscriptions/example_monthly']);
    expect(included(writes[0]).every((p) => p.attributes.preserveCurrentPrice)).toBe(true);
    expect((await openProject({ config }).plan()).summary.changes).toEqual({ apple: 92, google: 89 });
  });
});
