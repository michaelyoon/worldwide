import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type RecordedExchange, recordingFetch, replayFetch, requestKey, TOKEN_URL } from '../src/recording.ts';
import { listRecordings, listSnapshots, purgeRecordings, readRecording, saveRecording, snapshotPath } from '../src/storage.ts';

const fakeNetwork = async (url: string) =>
  url === TOKEN_URL ? Response.json({ access_token: 'ya29.SECRET', expires_in: 3600 }) : Response.json({ ok: true, url });

describe('recording', () => {
  test('never keeps credentials: no headers, and the token exchange is redacted both ways', async () => {
    const entries: RecordedExchange[] = [];
    const f = recordingFetch(fakeNetwork, entries, { readOnly: true });
    await f(TOKEN_URL, { method: 'POST', body: 'grant_type=x&assertion=SIGNED.JWT' });
    await f('https://api.appstoreconnect.apple.com/v1/apps', { headers: { authorization: 'Bearer SECRET' } });
    const text = JSON.stringify(entries);
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('SIGNED');
    expect(text).not.toMatch(/authorization/i);
  });

  test('a read-only run refuses writes before they are sent', async () => {
    let sent = 0;
    const f = recordingFetch(async () => (sent++, new Response('{}')), [], { readOnly: true });
    await expect(f('https://api.appstoreconnect.apple.com/v1/inAppPurchasePriceSchedules', { method: 'POST', body: '{}' })).rejects.toThrow(/read-only/);
    await expect(f('https://androidpublisher.googleapis.com/x/onetimeproducts/y', { method: 'PATCH' })).rejects.toThrow(/read-only/);
    expect(sent).toBe(0);
    await f('https://androidpublisher.googleapis.com/x/pricing:convertRegionPrices', { method: 'POST', body: '{}' });
    expect(sent).toBe(1);
  });

  test('replay matches requests regardless of query order, encoding and JSON key order', async () => {
    const entries: RecordedExchange[] = [];
    const f = recordingFetch(fakeNetwork, entries, { readOnly: false });
    await f('https://example.com/a?filter[x]=1&limit=200');
    await f('https://example.com/p:convert', { method: 'POST', body: '{"price":{"units":"1","nanos":5}}' });
    const replay = replayFetch({ recordedAt: '', entries });
    expect(await (await replay('https://example.com/a?limit=200&filter%5Bx%5D=1')).json()).toMatchObject({ ok: true });
    expect((await replay('https://example.com/p:convert', { method: 'POST', body: '{"price":{"nanos":5,"units":"1"}}' })).ok).toBe(true);
    await expect(replay('https://example.com/other')).rejects.toThrow(/not in the recording/);
    expect(requestKey('get', 'https://e.com/a?b=2&a=1', null)).toBe(requestKey('GET', 'https://e.com/a?a=1&b=2', undefined));
  });

  test("a schedule read with its base territory replays from a recording made before the tool asked for it", async () => {
    const entries: RecordedExchange[] = [];
    await recordingFetch(fakeNetwork, entries, { readOnly: false })('https://example.com/v2/inAppPurchases/1/iapPriceSchedule');
    const replay = replayFetch({ recordedAt: '', entries });
    expect((await replay('https://example.com/v2/inAppPurchases/1/iapPriceSchedule?include=baseTerritory')).ok).toBe(true);
    await expect(replay('https://example.com/v2/inAppPurchases/1/iapPriceSchedule?include=other')).rejects.toThrow(/not in the recording/);
  });
});

describe('storage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-data-'));
  const prev = process.env.WORLDWIDE_DATA_DIR;
  process.env.WORLDWIDE_DATA_DIR = dir;
  afterAll(() => {
    if (prev === undefined) delete process.env.WORLDWIDE_DATA_DIR;
    else process.env.WORLDWIDE_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  const meta = (command: string) => ({ command, app: 'example', product: 'premium', toolVersion: '0', configHash: 'h', dataset: 'd' });

  test('recordings are gzipped and read back', () => {
    const p = saveRecording(meta('plan'), { recordedAt: '2026-11-01T00:00:00.000Z', entries: [] });
    expect(p.endsWith('2026-11-01T00-00-00Z-plan.json.gz')).toBe(true);
    expect(readRecording(p).recordedAt).toBe('2026-11-01T00:00:00.000Z');
  });

  test('purge removes old plan runs but keeps apply runs unless asked', () => {
    const plan = saveRecording(meta('plan'), { recordedAt: '2026-01-01T00:00:00.000Z', entries: [] });
    const apply = saveRecording(meta('apply'), { recordedAt: '2026-01-02T00:00:00.000Z', entries: [] });
    const old = new Date('2026-01-03');
    utimesSync(plan, old, old);
    utimesSync(apply, old, old);
    const now = new Date('2026-11-12');
    expect(purgeRecordings('90d', { includeApplies: false, now })).toContain(plan);
    expect(existsSync(apply)).toBe(true);
    expect(purgeRecordings('90d', { includeApplies: true, now })).toEqual([apply]);
  });

  test('runs and snapshots in the same second keep separate files, in order', () => {
    const at = '2026-03-01T00:00:00.000Z';
    const first = saveRecording(meta('apply'), { recordedAt: at, entries: [] });
    const second = saveRecording(meta('apply'), { recordedAt: at, entries: [] });
    expect(second).not.toBe(first);
    expect(second.endsWith('2026-03-01T00-00-00Z_2-apply.json.gz')).toBe(true);
    expect(listRecordings().filter((p) => p.includes('2026-03-01'))).toEqual([first, second]);
    // Still an apply run, which purge keeps unless asked.
    const old = new Date('2026-03-02');
    utimesSync(second, old, old);
    expect(purgeRecordings('90d', { includeApplies: false, now: new Date('2026-11-12') })).not.toContain(second);

    const d = new Date(at);
    const a = snapshotPath('example', 'premium', d);
    mkdirSync(join(a, '..'), { recursive: true });
    writeFileSync(a, '{}');
    const b = snapshotPath('example', 'premium', d);
    writeFileSync(b, '{}');
    expect(b).not.toBe(a);
    expect(listSnapshots('example', 'premium').slice(-2)).toEqual([a, b]);
  });
});
