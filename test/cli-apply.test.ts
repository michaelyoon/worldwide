// End to end: `apply` against a fake network that answers reads from a recording of a read-only plan
// (an in-app purchase at $0.99, never banded, its IDs replaced by tools/scrub-recording.ts) and
// captures writes. The re-read after the write still shows the old prices, so no change "takes",
// and apply must say so.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli/main.ts';
import { replayFetch } from '../src/recording.ts';
import { readRecording } from '../src/storage.ts';

const REC = `${import.meta.dir}/../fixtures/example-app/unlock-plan.json.gz`;

describe('apply, end to end on a fake network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-apply-'));
  const writes: { method: string; url: string; body: unknown }[] = [];
  let realFetch: typeof fetch;
  let output = '';
  let realWrite: typeof process.stdout.write;
  const prevDataDir = process.env.WORLDWIDE_DATA_DIR;

  beforeAll(() => {
    const recording = readRecording(REC);
    const urls = recording.entries.map((e) => decodeURIComponent(e.url));
    const grab = (re: RegExp) => urls.map((u) => u.match(re)?.[1]).find(Boolean) as string;
    const bundleId = grab(/filter\[bundleId\]=([^&]+)/);
    const packageName = grab(/\/applications\/([^/]+)\//);
    const productId = grab(/\/oneTimeProducts\/([^/?]+)/);

    // Throwaway keys, so the real credential code paths run without real credentials.
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(join(dir, 'asc.json'), JSON.stringify({ key: ec, key_id: 'TESTKEY', issuer_id: 'test-issuer' }));
    writeFileSync(join(dir, 'play.json'), JSON.stringify({ client_email: 'test@example.iam.gserviceaccount.com', private_key: rsa }));
    writeFileSync(
      join(dir, 'pricing.yaml'),
      `app: example-app
products:
  - id: unlock
    base: { price: 0.99 }
    apple: { bundleId: ${bundleId}, productId: ${productId} }
    google: { packageName: ${packageName}, productId: ${productId} }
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
      if (method === 'PATCH' || (method === 'POST' && url.endsWith('/v1/inAppPurchasePriceSchedules'))) {
        writes.push({ method, url, body: JSON.parse(String(init?.body)) });
        return Response.json({ data: { type: 'x', id: 'y' } }, { status: 201 });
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

  test('without a terminal or --yes, apply refuses before writing anything', async () => {
    output = '';
    expect(await main(['apply', '-c', join(dir, 'pricing.yaml')])).toBe(1);
    expect(writes).toHaveLength(0);
  });

  test('with --yes: snapshot, one App Store POST and one Play PATCH, re-read, and the misses reported', async () => {
    output = '';
    const code = await main(['apply', '-c', join(dir, 'pricing.yaml'), '--yes', '--json']);
    const doc = JSON.parse(output) as { applied: boolean; snapshot: string; didNotTake: string[]; summary: { changes: { apple: number; google: number } }; recording: string };
    expect(doc.summary.changes).toEqual({ apple: 92, google: 89 });
    expect(writes.map((w) => w.method)).toEqual(['POST', 'PATCH']);
    expect(writes[1]?.url).toContain('/onetimeproducts/example_unlock?updateMask=purchaseOptions');
    const body = writes[0]?.body as { data: { relationships: { baseTerritory: { data: { id: string } }; manualPrices: { data: unknown[] } } } };
    expect(body.data.relationships.baseTerritory.data.id).toBe('USA');
    expect(body.data.relationships.manualPrices.data).toHaveLength(93); // every banded territory, one already at its price
    expect(existsSync(doc.snapshot)).toBe(true);
    // The fake network never changes, so nothing takes.
    expect(doc.didNotTake).toHaveLength(181);
    expect(doc.didNotTake).toContain('IND App Store: wanted INR 29 (manual), got INR 99 (automatic)');
    expect(doc.didNotTake).toContain('IN Play: wanted INR 30, got INR 110');
    expect(code).toBe(1);
    expect(existsSync(doc.recording)).toBe(true);
    const state = JSON.parse(readFileSync(join(dir, 'data', 'state', 'example-app', 'unlock.json'), 'utf8')) as { playBandedRegions: string[] };
    expect(state.playBandedRegions).toHaveLength(89);
  });

  test('restore given the run recording instead of a snapshot says where snapshots are listed, and writes nothing', async () => {
    const recording = (JSON.parse(output) as { recording: string }).recording;
    let errors = '';
    const realErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => ((errors += chunk), true)) as typeof process.stderr.write;
    try {
      expect(await main(['restore', recording, '-c', join(dir, 'pricing.yaml')])).toBe(1);
    } finally {
      process.stderr.write = realErr;
    }
    expect(errors).toContain(`${recording} is not a worldwide snapshot. Snapshots are listed by \`worldwide restore\` with no snapshot`);
    expect(writes).toHaveLength(2);
  });

  test('check after that apply: India is still at its old prices, which it says differ from what the apply left, and exits 3', async () => {
    output = '';
    const code = await main(['check', '-c', join(dir, 'pricing.yaml'), '--json']);
    const doc = JSON.parse(output) as { findings: { kind: string; key?: string; message: string }[]; lastApply: { verified: boolean } };
    expect(code).toBe(3);
    expect(doc.lastApply.verified).toBe(false);
    const kinds = doc.findings.map((f) => f.kind);
    expect(kinds.filter((k) => k === 'drift')).toHaveLength(181);
    expect(kinds.filter((k) => k === 'did-not-take')).toHaveLength(1);
    expect(doc.findings.filter((f) => f.message.startsWith('IND India')).map((f) => f.message)).toEqual([
      'IND India: App Store INR 99, target INR 29: changed since the last apply, which left it at INR 29 (a console edit, or a store-side change)',
      'IND India: Play INR 110, target INR 30: changed since the last apply, which left it at INR 30 (a console edit)',
    ]);
  });

  test('history lists every run, the refused apply too, and India over time', async () => {
    output = '';
    expect(await main(['history', '-c', join(dir, 'pricing.yaml'), '--json'])).toBe(0);
    const runs = (JSON.parse(output) as { runs: { command: string; applied: boolean }[] }).runs;
    expect(runs.map((r) => [r.command, r.applied])).toEqual([
      ['check', false],
      ['apply', true],
      ['apply', false],
    ]);
    output = '';
    expect(await main(['history', 'IND', '-c', join(dir, 'pricing.yaml'), '--json'])).toBe(0);
    const rows = (JSON.parse(output) as { rows: { command: string; apple_current: number; apple_after: number | null }[] }).rows;
    expect(rows.map((r) => [r.command, r.apple_current, r.apple_after])).toEqual([
      ['check', 99, null],
      ['apply', 99, 29],
      ['apply', 99, null],
    ]);
  });
});
