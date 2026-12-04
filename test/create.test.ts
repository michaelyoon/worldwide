import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStoreProducts } from '../src/api/create.ts';
import { checkProductAccess } from '../src/api/setup.ts';
import type { NewProduct } from '../src/config/add-product.ts';
import { TOKEN_URL } from '../src/recording.ts';

// A scripted App Store and Google Play: just enough of each to create one in-app purchase.
function stores(opts: { appleHas?: boolean; playActive?: boolean } = {}) {
  const sent: { method: string; path: string; body?: unknown }[] = [];
  let playProduct: Record<string, unknown> | null = null;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : undefined;
    const path = decodeURIComponent(url.pathname + url.search);
    if (String(input) === TOKEN_URL) return Response.json({ access_token: 'token' });
    if (method !== 'GET') sent.push({ method, path, body });
    const json = (b: unknown, status = 200) => Response.json(b, { status });
    // App Store Connect
    if (path === '/v1/apps?filter[bundleId]=com.example.app') return json({ data: [{ type: 'apps', id: 'A1', attributes: { name: 'Example' } }] });
    if (path === '/v1/apps/A1/inAppPurchasesV2?filter[productId]=pro') return json({ data: opts.appleHas ? [{ id: 'I0' }] : [] });
    if (path === '/v2/inAppPurchases' && method === 'POST') return json({ data: { type: 'inAppPurchases', id: 'I1', attributes: { state: 'MISSING_METADATA' } } }, 201);
    if (path === '/v2/inAppPurchases/I1/pricePoints?filter[territory]=USA&limit=200')
      return json({ data: ['4.99', '5.00'].map((p) => ({ type: 'inAppPurchasePricePoints', id: `P${p}`, attributes: { customerPrice: p } })) });
    if (path === '/v1/inAppPurchasePriceSchedules' && method === 'POST') return json({ data: { type: 'inAppPurchasePriceSchedules', id: 'S1' } }, 201);
    if (path === '/v2/inAppPurchases/I1/iapPriceSchedule?include=baseTerritory') return json({ data: { type: 'inAppPurchasePriceSchedules', id: 'S1', relationships: { baseTerritory: { data: { type: 'territories', id: 'USA' } } } } });
    if (path.startsWith('/v1/inAppPurchasePriceSchedules/S1/manualPrices'))
      return json({
        data: [{ type: 'inAppPurchasePrices', id: 'm', relationships: { inAppPurchasePricePoint: { data: { id: 'P4.99' } }, territory: { data: { id: 'USA' } } } }],
        included: [
          { type: 'inAppPurchasePricePoints', id: 'P4.99', attributes: { customerPrice: '4.99' } },
          { type: 'territories', id: 'USA', attributes: { currency: 'USD' } },
        ],
      });
    if (path.startsWith('/v1/inAppPurchasePriceSchedules/S1/automaticPrices')) return json({ data: [], included: [] });
    // Google Play
    const play = '/androidpublisher/v3/applications/com.example.app';
    if (path === `${play}/pricing:convertRegionPrices`)
      return json({
        convertedRegionPrices: { IN: { regionCode: 'IN', price: { currencyCode: 'INR', units: '449' } }, US: { regionCode: 'US', price: { currencyCode: 'USD', units: '4', nanos: 990000000 } } },
        convertedOtherRegionsPrice: { usdPrice: { currencyCode: 'USD', units: '4', nanos: 990000000 }, eurPrice: { currencyCode: 'EUR', units: '4', nanos: 590000000 } },
        regionVersion: { version: '2026/01' },
      });
    // Play's own 404 wording (read live 2026-11-27): a missing product names the package too.
    if (path === `${play}/oneTimeProducts/pro`)
      return playProduct ? json(playProduct) : json({ error: { code: 404, message: "One-time product not found for package name 'com.example.app' and product ID 'pro'", status: 'NOT_FOUND' } }, 404);
    if (path.startsWith('/androidpublisher/v3/applications/com.example.other/')) return json({ error: { code: 404, message: 'Package not found: com.example.other.', status: 'NOT_FOUND' } }, 404);
    if (path.startsWith(`${play}/onetimeproducts/pro?`) && method === 'PATCH') {
      const options = (body.purchaseOptions as Record<string, unknown>[]).map((o) => ({ ...o, state: opts.playActive ? 'ACTIVE' : 'DRAFT' }));
      playProduct = { ...body, purchaseOptions: options };
      return json(playProduct);
    }
    return json({ error: `not scripted: ${method} ${path}` }, 500);
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-create-'));
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(join(dir, 'asc.json'), JSON.stringify({ key: ec, key_id: 'TESTKEY', issuer_id: 'issuer' }));
  writeFileSync(join(dir, 'play.json'), JSON.stringify({ client_email: 'test@example.iam.gserviceaccount.com', private_key: rsa }));
  const config = join(dir, 'pricing.yaml');
  writeFileSync(
    config,
    `app: example
products:
  - id: app
    type: paid-app
    base: { price: 9.99 }
    apple: { bundleId: com.example.app }
credentials:
  apple: { keyFile: asc.json }
  google: { serviceAccountFile: play.json }
`,
  );
  return config;
}

const pro: NewProduct = { type: 'iap', price: '4.99', apple: { bundleId: 'com.example.app', productId: 'pro' }, google: { packageName: 'com.example.app', productId: 'pro' } };

test("a check marks a product the store doesn't have as missing, after the key and app pass", async () => {
  const { fetch } = stores();
  const check = await checkProductAccess({ config: project(), product: pro }, { fetch });
  expect(check.apple?.steps.map((s) => [s.name, s.ok, s.missing ?? false])).toEqual([
    ['Read the key', true, false],
    ['Find the app', true, false],
    ['Find the in-app purchase', false, true],
  ]);
  expect(check.google?.steps.at(-1)).toMatchObject({ name: 'Find the product', ok: false, missing: true });
});

test('an in-app purchase is created on both stores, not for sale, at its base price', async () => {
  const { fetch, sent } = stores();
  const r = await createStoreProducts({ config: project(), product: pro, name: 'Pro', stores: ['apple', 'google'] }, { fetch });
  expect(r.apple?.ok).toBe(true);
  expect(r.google?.ok).toBe(true);
  expect(r.apple?.steps.map((s) => s.name)).toEqual(['Read the key', 'Find the app', 'Create the in-app purchase', 'Set its price', 'Read it back']);
  expect(r.google?.steps.at(-1)?.detail).toBe('2 regions priced; a draft, not on sale');

  const [iap, schedule, patch] = sent.filter((s) => !s.path.endsWith('convertRegionPrices'));
  expect(iap?.body).toEqual({
    data: { type: 'inAppPurchases', attributes: { name: 'Pro', productId: 'pro', inAppPurchaseType: 'NON_CONSUMABLE' }, relationships: { app: { data: { type: 'apps', id: 'A1' } } } },
  });
  // Only the US price is set; Apple sets every other territory from it.
  expect(schedule?.path).toBe('/v1/inAppPurchasePriceSchedules');
  expect(JSON.stringify(schedule?.body)).toContain('"id":"P4.99"');
  expect(patch?.path).toBe('/androidpublisher/v3/applications/com.example.app/onetimeproducts/pro?allowMissing=true&updateMask=listings,purchaseOptions&regionsVersion.version=2026/01');
  expect(patch?.body).toMatchObject({
    productId: 'pro',
    listings: [{ languageCode: 'en-US', title: 'Pro', description: 'Pro' }],
    purchaseOptions: [{ purchaseOptionId: 'buy', buyOption: { legacyCompatible: true }, newRegionsConfig: { availability: 'AVAILABLE' } }],
  });
  expect((patch?.body as { purchaseOptions: { regionalPricingAndAvailabilityConfigs: unknown[] }[] }).purchaseOptions[0]?.regionalPricingAndAvailabilityConfigs).toEqual([
    { regionCode: 'IN', price: { currencyCode: 'INR', units: '449' }, availability: 'AVAILABLE' },
    { regionCode: 'US', price: { currencyCode: 'USD', units: '4', nanos: 990000000 }, availability: 'AVAILABLE' },
  ]);
});

test('nothing is created over an existing product, at a price Apple has no point for, or under an overlong name', async () => {
  let s = stores({ appleHas: true });
  let r = await createStoreProducts({ config: project(), product: pro, name: 'Pro', stores: ['apple'] }, { fetch: s.fetch });
  expect(r.apple?.steps.at(-1)).toMatchObject({ name: 'Create the in-app purchase', ok: false, detail: 'The app already has an in-app purchase pro.' });
  expect(s.sent).toEqual([]);

  s = stores();
  r = await createStoreProducts({ config: project(), product: { ...pro, price: '4.98' }, name: 'Pro', stores: ['apple'] }, { fetch: s.fetch });
  expect(r.apple?.steps.at(-1)).toMatchObject({ name: 'Set its price', ok: false });
  expect(r.apple?.steps.at(-1)?.detail).toContain('USD 4.98 is not an App Store price point');

  s = stores();
  r = await createStoreProducts({ config: project(), product: pro, name: 'x'.repeat(56), stores: ['apple', 'google'] }, { fetch: s.fetch });
  expect(r.apple?.steps.at(-1)?.detail).toContain('at most 55 characters');
  expect(r.google?.steps.at(-1)?.detail).toContain('at most 55 characters');
  expect(s.sent.filter((x) => !x.path.endsWith('convertRegionPrices'))).toEqual([]);
});

test("a Play package that doesn't exist is reported as such, not as a missing product", async () => {
  const { fetch } = stores();
  const other: NewProduct = { type: 'iap', price: '4.99', google: { packageName: 'com.example.other', productId: 'pro' } };
  const check = await checkProductAccess({ config: project(), product: other }, { fetch });
  expect(check.google?.steps.at(-1)).toMatchObject({ name: 'Find the product', ok: false, detail: 'Play has no app com.example.other that this service account can see. Check the package name.' });
  expect(check.google?.steps.at(-1)?.missing).toBeUndefined();
  const r = await createStoreProducts({ config: project(), product: other, name: 'Pro', stores: ['google'] }, { fetch });
  expect(r.google?.ok).toBe(false);
  expect(r.google?.steps.at(-1)?.detail).toContain('Play has no app com.example.other');
});

test('a Play product that comes back active is reported, since it would be on sale', async () => {
  const { fetch } = stores({ playActive: true });
  const r = await createStoreProducts({ config: project(), product: pro, name: 'Pro', stores: ['google'] }, { fetch });
  expect(r.google?.ok).toBe(false);
  expect(r.google?.steps.at(-1)?.detail).toContain('so it is on sale');
});

test('a paid app is never created', async () => {
  const { fetch } = stores();
  expect(createStoreProducts({ config: project(), product: { type: 'paid-app', price: '1.99', apple: { bundleId: 'com.example.app' } }, name: 'App', stores: ['apple'] }, { fetch })).rejects.toThrow('Only an in-app purchase');
});
