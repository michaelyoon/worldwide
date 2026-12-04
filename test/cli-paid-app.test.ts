// End to end for a paid app, on a fake network that answers reads from a recording of a read-only
// paid-app plan (an app sold at $9.99 on the App Store and banded from it, priced here as if at
// $4.99 on both stores; IDs replaced by tools/scrub-recording.ts) and captures writes.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli/main.ts';
import { replayFetch } from '../src/recording.ts';
import { readRecording } from '../src/storage.ts';

const REC = `${import.meta.dir}/../fixtures/example-app/paid-app-plan.json.gz`;

describe('paid app, end to end on a fake network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-paid-'));
  const writes: { method: string; url: string; body: unknown }[] = [];
  let realFetch: typeof fetch;
  let output = '';
  let realWrite: typeof process.stdout.write;
  const prevDataDir = process.env.WORLDWIDE_DATA_DIR;
  const config = join(dir, 'pricing.yaml');
  /** When set, the schedule read answers with this base territory. */
  let liveBase: string | undefined;

  beforeAll(() => {
    const recording = readRecording(REC);
    const urls = recording.entries.map((e) => decodeURIComponent(e.url));
    const grab = (re: RegExp) => urls.map((u) => u.match(re)?.[1]).find(Boolean) as string;
    const bundleId = grab(/filter\[bundleId\]=([^&]+)/);
    const packageName = grab(/\/applications\/([^/]+)\//);

    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(join(dir, 'asc.json'), JSON.stringify({ key: ec, key_id: 'TESTKEY', issuer_id: 'test-issuer' }));
    writeFileSync(join(dir, 'play.json'), JSON.stringify({ client_email: 'test@example.iam.gserviceaccount.com', private_key: rsa }));
    writeFileSync(
      config,
      `app: paid-test
products:
  - id: app
    type: paid-app
    base: { price: 4.99 }
    apple: { bundleId: ${bundleId} }
    google: { packageName: ${packageName} }
credentials:
  apple: { keyFile: asc.json }
  google: { serviceAccountFile: play.json }
`,
    );
    process.env.WORLDWIDE_DATA_DIR = join(dir, 'data');

    const replay = replayFetch(recording);
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PATCH' || (method === 'POST' && /\/v1\/(appPriceSchedules|inAppPurchasePriceSchedules)$/.test(url))) {
        writes.push({ method, url, body: JSON.parse(String(init?.body)) });
        return Response.json({ data: { type: 'appPriceSchedules', id: 'x' } }, { status: 201 });
      }
      if (liveBase && /\/appPriceSchedule\?/.test(url)) {
        const res = (await (await replay(url, init)).json()) as { data: { relationships: Record<string, unknown> } };
        res.data.relationships.baseTerritory = { data: { type: 'territories', id: liveBase } };
        return Response.json(res);
      }
      return replay(url, init);
    }) as typeof fetch;
    realWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => ((output += chunk), true)) as typeof process.stdout.write;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    process.stdout.write = realWrite;
    if (prevDataDir === undefined) delete process.env.WORLDWIDE_DATA_DIR;
    else process.env.WORLDWIDE_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  test('plan lists Play prices to set by hand, and says Play gets no write', async () => {
    output = '';
    expect(await main(['plan', '-c', config])).toBe(0);
    expect(output).toContain('Google Play prices to set by hand in Play Console (89)');
    expect(output).toMatch(/\n {2}IN {2}India +INR 160 +band <0\.30 -> \$1\.49\n/);
    expect(output).toContain("Google Play  no write: Play's API can't set a paid app's price. Set the 89 regions listed above in Play Console.");
    expect(output).toContain('98 countries banded. 173 changes on the App Store, 89 regions to set by hand on Google Play.');
  });

  test('plan --json carries each hand-set Play price', async () => {
    output = '';
    expect(await main(['plan', '-c', config, '--json'])).toBe(0);
    const doc = JSON.parse(output) as { summary: { playByHand: number }; writes: { playByHand: { regions: number } }; rows: { key: string; google: unknown; playByHand: { region: string; target: { currency: string; amount: number } } | null }[] };
    expect(doc.summary.playByHand).toBe(89);
    expect(doc.writes.playByHand).toEqual({ regions: 89 });
    const india = doc.rows.find((r) => r.key === 'IND');
    expect(india?.google).toBeNull();
    expect(india?.playByHand).toEqual({ region: 'IN', target: { currency: 'INR', amount: 160 } });
  });

  test('plan --html writes the plan as one page, with its data inside and Play prices to set by hand', async () => {
    output = '';
    const page = join(dir, 'plan.html');
    expect(await main(['plan', '-c', config, '--html', page])).toBe(0);
    expect(output).toContain(`Plan page written to ${page}.`);
    const html = readFileSync(page, 'utf8');
    expect(html).toContain('<title>app prices</title>');
    const data = JSON.parse(html.match(/<script type="application\/json" id="plan-data">(.*?)<\/script>/s)?.[1] ?? '{}');
    expect(data).toMatchObject({ productType: 'Paid app', canApply: false, apple: true, google: true });
    expect(data.countries.find((c: { key: string }) => c.key === 'IND').playByHand).toEqual({ target: 'INR 160' });
    // Nothing to fetch: everything is in the page.
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import/);
  });

  test('apply posts one app price schedule and nothing to Play', async () => {
    output = '';
    const code = await main(['apply', '-c', config, '--yes', '--json']);
    const doc = JSON.parse(output) as { applied: boolean; didNotTake: string[] };
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url).toEndWith('/v1/appPriceSchedules');
    const body = writes[0]?.body as { data: { type: string; relationships: { app: { data: { id: string } }; manualPrices: { data: unknown[] } } }; included: { type: string }[] };
    expect(body.data.type).toBe('appPriceSchedules');
    expect(body.data.relationships.manualPrices.data).toHaveLength(95); // USA, and every App Store territory banded or held by a data guard
    expect(new Set(body.included.map((i) => i.type))).toEqual(new Set(['appPrices']));
    // The fake store didn't change, so the re-read still shows the old schedule: every change is reported.
    expect(doc.applied).toBe(true);
    expect(doc.didNotTake.length).toBe(173);
    expect(code).toBe(1);
  });

  test("plan refuses when App Store Connect's base territory isn't the config's", async () => {
    let errors = '';
    const realErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: string) => ((errors += c), true)) as typeof process.stderr.write;
    liveBase = 'GBR';
    try {
      expect(await main(['plan', '-c', config])).toBe(1);
    } finally {
      liveBase = undefined;
      process.stderr.write = realErr;
    }
    expect(errors).toContain('the App Store base territory is GBR in App Store Connect, but USA in the config');
    liveBase = 'USA';
    try {
      expect(await main(['plan', '-c', config])).toBe(0);
    } finally {
      liveBase = undefined;
    }
  });

  test('check says Play prices are not checked', async () => {
    output = '';
    await main(['check', '-c', config, '--json']);
    const doc = JSON.parse(output) as { notes: string[] };
    expect(doc.notes[0]).toStartWith("Google Play: a paid app's prices can't be read through Play's API");
  });
});

test('a paid app has no productId, and an in-app purchase needs one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-paid-config-'));
  const { loadConfig } = await import('../src/config/load.ts');
  const write = (body: string) => {
    const p = join(dir, `${Math.random()}.yaml`);
    writeFileSync(p, `app: x\nproducts:\n  - id: p\n${body}`);
    return p;
  };
  expect(() => loadConfig(write('    type: paid-app\n    base: { price: 4.99 }\n    apple: { bundleId: a.b, productId: c }\n'))).toThrow(/a paid app has no productId/);
  expect(() => loadConfig(write('    base: { price: 4.99 }\n    google: { packageName: a.b }\n'))).toThrow(/an in-app purchase needs its productId/);
  expect(() => loadConfig(write('    type: paid-app\n    base: { price: 0 }\n    apple: { bundleId: a.b }\n'))).toThrow(/above zero/);
  expect(loadConfig(write('    type: paid-app\n    base: { price: 4.99 }\n    apple: { bundleId: a.b }\n')).file.products[0]?.type).toBe('paid-app');
  // Only a US dollar base for now: another one would be priced wrongly, so it is refused.
  expect(() => loadConfig(write('    type: paid-app\n    base: { territory: DEU, currency: EUR, price: 4.99 }\n    apple: { bundleId: a.b }\n'))).toThrow(/only a US dollar base/);
});
