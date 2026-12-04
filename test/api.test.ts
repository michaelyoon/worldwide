import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { checkAppStoreAccess, checkPlayAccess, listPlayProducts, loadPlan } from '../src/index.ts';
import { main } from '../src/cli/main.ts';
import type { Fetch } from '../src/recording.ts';

const dir = mkdtempSync(join(tmpdir(), 'worldwide-api-'));

// ---- layering: the boundaries the open-core split depends on ----

function sources(root: string): string[] {
  return readdirSync(root).flatMap((n) => {
    const p = join(root, n);
    return statSync(p).isDirectory() ? sources(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}
const importsOf = (file: string) => [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map((m) => m[1] as string);

test('the core never imports the app, the docs, the CLI or the MCP server', () => {
  const bad: string[] = [];
  for (const f of sources('src')) {
    const rel = relative('src', f);
    for (const i of importsOf(f)) {
      if (/(^|\/)(app|docs)\//.test(i) || i.includes('worldwide-app')) bad.push(`${rel}: ${i}`);
      const layer = rel.split('/')[0];
      // The library (index, api, and everything below the front ends) must not depend on one.
      const frontEnds = ['cli', 'mcp'];
      if (!frontEnds.includes(layer ?? '') && /(^|\/)(cli|mcp)\//.test(i)) bad.push(`${rel}: ${i}`);
      // The engine is pure.
      if (layer === 'core' && !i.startsWith('./')) bad.push(`${rel}: ${i}`);
    }
  }
  expect(bad).toEqual([]);
});

// ---- App Store Connect access ----

const ecKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
writeFileSync(join(dir, 'asc.json'), JSON.stringify({ key: ecKey, key_id: 'KEY123', issuer_id: 'issuer' }));

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fake network: the first route whose pattern matches the URL answers. */
function fakeFetch(routes: [RegExp, (url: string, init?: RequestInit) => Response][]): Fetch {
  return async (input, init) => {
    const url = String(input);
    const r = routes.find(([re]) => re.test(url));
    if (!r) throw new Error(`unexpected request ${url}`);
    return r[1](url, init);
  };
}

const appleOk: [RegExp, () => Response][] = [
  [/\/v1\/apps\?filter\[bundleId\]/, () => json(200, { data: [{ type: 'apps', id: 'A1', attributes: { name: 'Example App' } }] })],
  [/inAppPurchasesV2/, () => json(200, { data: [{ type: 'inAppPurchases', id: 'I1', attributes: { name: 'Lifetime' } }] })],
  [/iapPriceSchedule/, () => json(200, { data: { type: 'inAppPurchasePriceSchedules', id: 'S1' }, included: [{ type: 'territories', id: 'USA' }] })],
  [/manualPrices|automaticPrices/, () => json(200, { data: [], included: [] })],
];

test('checkAppStoreAccess walks every step when the key works', async () => {
  const r = await checkAppStoreAccess({ credentials: { keyFile: 'asc.json' }, dir, bundleId: 'com.example.app', productId: 'lifetime' }, { fetch: fakeFetch(appleOk) });
  expect(r.steps.map((s) => [s.name, s.ok])).toEqual([
    ['Read the key', true],
    ['Find the app', true],
    ['Find the in-app purchase', true],
    ['Read the prices', true],
  ]);
  expect(r.ok).toBe(true);
  expect(r.steps[1]?.detail).toBe('Example App (com.example.app)');
  // The key's value never appears in what is shown.
  expect(JSON.stringify(r)).not.toContain('PRIVATE KEY');
});

test('checkAppStoreAccess stops at the step that fails, and says what to do', async () => {
  const missing = await checkAppStoreAccess({ credentials: { keyFile: 'nope.json' }, dir, bundleId: 'x' }, { fetch: fakeFetch([]) });
  expect(missing.steps).toHaveLength(1);
  expect(missing.steps[0]?.detail).toContain('cannot read the App Store Connect key file');

  const rejected = await checkAppStoreAccess({ credentials: { keyFile: 'asc.json' }, dir, bundleId: 'x' }, { fetch: fakeFetch([[/./, () => json(401, { errors: [{ status: '401' }] })]]) });
  expect(rejected.ok).toBe(false);
  expect(rejected.steps.at(-1)?.detail).toContain('did not accept the key');

  const agreement = await checkAppStoreAccess(
    { credentials: { keyFile: 'asc.json' }, dir, bundleId: 'x' },
    { fetch: fakeFetch([[/./, () => json(403, { errors: [{ code: 'FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED' }] })]]) },
  );
  expect(agreement.steps.at(-1)?.detail).toContain('an agreement is missing or has expired');

  const noIap = await checkAppStoreAccess(
    { credentials: { keyFile: 'asc.json' }, dir, bundleId: 'com.example.app', productId: 'other' },
    { fetch: fakeFetch([[/inAppPurchasesV2/, () => json(200, { data: [] })], ...appleOk]) },
  );
  expect(noIap.steps.map((s) => s.ok)).toEqual([true, true, false]);
  expect(noIap.steps.at(-1)?.detail).toContain('No in-app purchase with product ID other');
});

test('checkAppStoreAccess says when a product has no price yet', async () => {
  const r = await checkAppStoreAccess(
    { credentials: { keyFile: 'asc.json' }, dir, bundleId: 'com.example.app', type: 'paid-app' },
    {
      fetch: fakeFetch([
        [/\/v1\/apps\?filter/, () => json(200, { data: [{ type: 'apps', id: 'A1', attributes: { name: 'Test' } }] })],
        [/appPriceSchedule\?/, () => json(200, { data: { type: 'appPriceSchedules', id: 'A1' } })],
        [/manualPrices/, () => json(404, { errors: [{ status: '404', code: 'NOT_FOUND' }] })],
      ]),
    },
  );
  expect(r.steps.at(-1)).toMatchObject({ name: 'Read the prices', ok: false });
  expect(r.steps.at(-1)?.detail).toContain('The app has no price yet in App Store Connect');
});

// ---- Google Play access ----

const rsaKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
writeFileSync(join(dir, 'sa.json'), JSON.stringify({ client_email: 'pricing@example.iam.gserviceaccount.com', private_key: rsaKey }));
const token: [RegExp, () => Response] = [/oauth2\.googleapis\.com\/token/, () => json(200, { access_token: 'secret-token' })];

test('checkPlayAccess reads the product when access works', async () => {
  const r = await checkPlayAccess(
    { credentials: { serviceAccountFile: 'sa.json' }, dir, packageName: 'com.example.app', productId: 'lifetime' },
    { fetch: fakeFetch([token, [/oneTimeProducts\/lifetime/, () => json(200, { purchaseOptions: [{ regionalPricingAndAvailabilityConfigs: [{}, {}, {}] }] })], [/convertRegionPrices/, () => json(200, {})]]) },
  );
  expect(r.ok).toBe(true);
  expect(r.steps.map((s) => s.detail)).toEqual(['pricing@example.iam.gserviceaccount.com', 'Signed in', 'lifetime: 3 regions priced', 'Play converts prices for this app.']);
  expect(JSON.stringify(r)).not.toContain('secret-token');
});

test('checkPlayAccess fails when Play reads the product but refuses to convert a price, as every plan needs', async () => {
  // Seen live on a new app: the products listed, then every plan stopped at a 403 from convertRegionPrices.
  const r = await checkPlayAccess(
    { credentials: { serviceAccountFile: 'sa.json' }, dir, packageName: 'com.example.app', productId: 'lifetime' },
    { fetch: fakeFetch([token, [/oneTimeProducts\/lifetime/, () => json(200, { purchaseOptions: [] })], [/convertRegionPrices/, () => json(403, { error: { status: 'PERMISSION_DENIED' } })]]) },
  );
  expect(r.ok).toBe(false);
  expect(r.steps.at(-1)).toMatchObject({ name: 'Convert a price', ok: false });
  expect(r.steps.at(-1)?.detail).toContain('Play let the service account pricing@example.iam.gserviceaccount.com read com.example.app but refused to convert a price for it (error 403)');
  expect(r.steps.at(-1)?.detail).toContain('Play may refuse until it has been sent for review once');
});

test('an app with nothing to list answers with an empty body, which counts as none', async () => {
  // Seen live on a new app: Play's list of one-time products came back 200 with no body at all.
  const fetch = fakeFetch([token, [/oneTimeProducts\?/, () => new Response('', { status: 200 })], [/subscriptions\?/, () => json(200, { subscriptions: [{ productId: 'monthly', basePlans: [] }] })], [/convertRegionPrices/, () => json(200, {})]]);
  const input = { credentials: { serviceAccountFile: 'sa.json' }, dir, packageName: 'com.example.app' };
  const r = await checkPlayAccess(input, { fetch });
  expect(r.ok).toBe(true);
  expect(r.steps.at(-2)?.detail).toBe('0 one-time products, 1 subscription');
  expect((await listPlayProducts(input, { fetch })).map((p) => p.productId)).toEqual(['monthly']);
});

test('checkPlayAccess explains the usual Play Console problems', async () => {
  const check = (status: number, body: string, productId?: string) =>
    checkPlayAccess(
      { credentials: { serviceAccountFile: 'sa.json' }, dir, packageName: 'com.example.app', ...(productId ? { productId } : {}) },
      { fetch: fakeFetch([token, [/androidpublisher/, () => new Response(body, { status })]]) },
    ).then((r) => r.steps.at(-1)?.detail ?? '');
  expect(await check(403, '{"error":{"status":"PERMISSION_DENIED"}}', 'lifetime')).toContain('The service account pricing@example.iam.gserviceaccount.com has no access to com.example.app. In Play Console, open the account menu');
  expect(await check(403, '{"error":{"details":[{"reason":"SERVICE_DISABLED"}]}}', 'lifetime')).toContain('API is not enabled');
  expect(await check(404, '{"error":{"message":"Product not found."}}', 'lifetime')).toContain('No one-time product lifetime');
  // A paid app has no product: Play's read-only price conversion checks access instead.
  expect(await check(401, '{}')).toContain('has no access to com.example.app');

  const badKey = await checkPlayAccess({ credentials: { serviceAccountFile: 'sa.json' }, dir, packageName: 'x' }, { fetch: fakeFetch([[/token/, () => json(400, { error: 'invalid_grant' })]]) });
  expect(badKey.steps.at(-1)?.detail).toContain('Google did not accept the service account');
});

// ---- saved plans and the command line ----

test('loadPlan reads plans saved before the rename', () => {
  const path = join(dir, 'old-plan.json');
  writeFileSync(path, JSON.stringify({ format: 1, kind: 'pricing-cli plan', createdAt: '', app: 'a', product: 'p', configHash: 'h', dataset: 'd', rows: [] }));
  expect(loadPlan(path).kind).toBe('worldwide plan');
  writeFileSync(path, JSON.stringify({ format: 1, kind: 'something else' }));
  expect(() => loadPlan(path)).toThrow('is not a saved worldwide plan');
});

test('`worldwide pricing <command>` is `worldwide <command>`', async () => {
  const realErr = process.stderr.write.bind(process.stderr);
  let err = '';
  process.stderr.write = ((c: string) => ((err += c), true)) as typeof process.stderr.write;
  try {
    expect(await main(['pricing', 'frobnicate'])).toBe(2);
  } finally {
    process.stderr.write = realErr;
  }
  expect(err).toContain('unknown command frobnicate');
});
