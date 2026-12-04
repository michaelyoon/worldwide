// The MCP server, through the SDK's own client over an in-memory transport. Store reads come from
// a recording of a read-only plan of a test subscription, banded and in sync but for one Play
// region (fixtures/example-app/monthly-synced-plan.json.gz); writes are captured. The re-read after
// a write still shows the recorded prices, so an apply reports what did not take.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/mcp/server.ts';
import { replayFetch } from '../src/recording.ts';
import { readRecording } from '../src/storage.ts';

const REC = `${import.meta.dir}/../fixtures/example-app/monthly-synced-plan.json.gz`;

type Answer = 'accept' | 'decline' | 'cancel';

/**
 * A client connected to a fresh server. With `elicit`, it can ask the person, who answers this.
 * With `views`, it shows MCP Apps (and so keeps app-only tools from the model), as the Claude desktop app does.
 */
async function connect(cwd: string, elicit?: { answer: Answer; asked: string[] }, views = false) {
  const server = createServer({ cwd });
  const capabilities = {
    ...(elicit ? { elicitation: { form: {} } } : {}),
    ...(views ? { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } : {}),
  };
  const client = new Client({ name: 'test', version: '1' }, { capabilities });
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicit.asked.push(String(req.params.message));
      return { action: elicit.answer, ...(elicit.answer === 'accept' ? { content: {} } : {}) };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

/** Call a tool; its JSON result, or its error text as `{ error }`. */
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content[0]?.text ?? '';
  return r.isError ? { error: text } : JSON.parse(text);
}

test('every tool says whether it writes, and only the store writes are destructive or ask', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-mcp-'));
  const client = await connect(dir);
  const { tools } = await client.listTools();
  const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
  expect(Object.keys(hints).sort()).toEqual(
    ['add_product', 'apply', 'check', 'check_access', 'create_config', 'create_store_product', 'edit_config', 'explain_country', 'history', 'list_store_products', 'plan', 'plan_countries', 'plan_page', 'restore', 'setup_guide'].sort(),
  );
  for (const t of ['plan', 'plan_countries', 'explain_country', 'check', 'history', 'check_access', 'list_store_products', 'setup_guide']) expect(hints[t]?.readOnlyHint).toBe(true);
  for (const t of ['apply', 'restore']) expect(hints[t]?.destructiveHint).toBe(true);
  for (const t of ['create_config', 'add_product', 'edit_config', 'create_store_product', 'plan_page']) expect(hints[t]?.readOnlyHint).toBe(false);
  expect(hints.plan_page?.destructiveHint).toBe(false);
  // Claude Code asks the person before each store write, whatever its permission mode.
  const asks = tools.filter((t) => t._meta?.['anthropic/requiresUserInteraction'] === true).map((t) => t.name);
  expect(asks.sort()).toEqual(['apply', 'create_store_product', 'restore']);
  rmSync(dir, { recursive: true, force: true });
});

test('setup_guide returns the whole guide, and the instructions point to it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-mcp-'));
  const client = await connect(dir);
  const r = (await client.callTool({ name: 'setup_guide', arguments: {} })) as { content: { type: string; text: string }[] };
  const text = r.content[0]?.text ?? '';
  expect(text).toStartWith('# Setting up Worldwide for an app');
  expect(text).toContain('Never read a key file');
  expect(text).toContain('## When something fails');
  expect(client.getInstructions()).toContain('setup_guide');
  rmSync(dir, { recursive: true, force: true });
});

test('plan carries the plan view (an MCP App), which only the view fills in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-mcp-'));
  const client = await connect(dir);
  const { tools } = await client.listTools();
  const plan = tools.find((t) => t.name === 'plan');
  expect(plan?._meta?.ui).toEqual({ resourceUri: 'ui://worldwide/plan.html' });
  expect(plan?._meta?.['ui/resourceUri']).toBe('ui://worldwide/plan.html');
  // The rows tool is for the view, not the model.
  expect(tools.find((t) => t.name === 'plan_countries')?._meta?.ui).toEqual({ resourceUri: 'ui://worldwide/plan.html', visibility: ['app'] });

  const { resources } = await client.listResources();
  expect(resources).toEqual([expect.objectContaining({ uri: 'ui://worldwide/plan.html', mimeType: 'text/html;profile=mcp-app' })]);
  const read = await client.readResource({ uri: 'ui://worldwide/plan.html' });
  const view = read.contents[0] as { mimeType: string; text: string; _meta: Record<string, unknown> };
  expect(view.mimeType).toBe('text/html;profile=mcp-app');
  expect(view.text).toStartWith('<!doctype html>');
  expect(view.text).toContain("'ui/initialize'");
  expect(view.text).toContain("name: 'plan_countries'");
  // Self-contained: nothing loaded from elsewhere, and no network access asked for.
  expect(view.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import/);
  expect(view._meta).toEqual({ ui: { csp: {}, prefersBorder: true } });

  expect((await call(client, 'plan_countries', { planId: 'plan-00000000' })).error).toContain('No plan plan-00000000');
  rmSync(dir, { recursive: true, force: true });
});

test('create_config and add_product write a valid config, and refuse what would break it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-mcp-'));
  const client = await connect(dir);
  const created = await call(client, 'create_config', {
    app: 'test-app',
    name: 'Test App',
    product: 'premium',
    type: 'iap',
    price: '4.99',
    apple: { bundleId: 'com.example.app', productId: 'premium_unlock', keyFile: 'asc.json' },
    google: { packageName: 'com.example.app', productId: 'premium_unlock', serviceAccountFile: 'play.json' },
  });
  expect(created.error).toBeUndefined();
  const text = readFileSync(join(dir, 'pricing.yaml'), 'utf8');
  expect(text).toContain('app: "test-app"');
  expect(text).toContain('keyFile: "asc.json"');
  expect((await call(client, 'create_config', { app: 'test-app', product: 'premium', type: 'iap', price: '4.99', google: { packageName: 'x', productId: 'y', serviceAccountFile: 'p.json' } })).error).toContain('exists');

  const added = await call(client, 'add_product', { type: 'subscription', price: '2.99', existingSubscribers: 'keep', apple: { bundleId: 'com.example.app', productId: 'pro_monthly' } });
  expect(added.added).toBe('pro_monthly');
  expect((await call(client, 'add_product', { type: 'iap', price: '1.99', apple: { bundleId: 'com.example.app', productId: 'pro_monthly' } })).error).toContain('already has a product called pro_monthly');

  // edit_config: all or nothing, and a preview without saving.
  const before = readFileSync(join(dir, 'pricing.yaml'), 'utf8');
  const bad = await call(client, 'edit_config', { product: 'premium', edits: [{ op: 'tolerance', percent: 5 }, { op: 'bands', bands: [{ below: 0.3, multiplier: 0.3 }, { below: 0.3, multiplier: 0.4 }] }] });
  expect(bad.error).toContain('Nothing saved');
  expect(readFileSync(join(dir, 'pricing.yaml'), 'utf8')).toBe(before);
  const preview = await call(client, 'edit_config', { product: 'premium', save: false, edits: [{ op: 'basePrice', price: '5.99' }, { op: 'override', country: 'IND', price: '0.99' }] });
  expect(preview.saved).toBe(false);
  expect(preview.text).toContain('IND: 0.99');
  expect(readFileSync(join(dir, 'pricing.yaml'), 'utf8')).toBe(before);
  const subs = await call(client, 'edit_config', { product: 'pro_monthly', edits: [{ op: 'existingSubscribers', value: 'lower' }] });
  expect(subs.saved).toBe(true);
  expect(readFileSync(join(dir, 'pricing.yaml'), 'utf8')).toContain('existingSubscribers: lower');
  expect((await call(client, 'edit_config', { product: 'premium', edits: [{ op: 'existingSubscribers', value: 'lower' }] })).error).toContain('only a subscription');
  // A name or two-letter code needs a plan to match against.
  expect((await call(client, 'edit_config', { product: 'premium', edits: [{ op: 'override', country: 'India', price: '0.99' }] })).error).toContain('ISO 3166 alpha-3');
  rmSync(dir, { recursive: true, force: true });
});

describe('plan and apply on a fake network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldwide-mcp-'));
  const writes: { method: string; url: string }[] = [];
  let realFetch: typeof fetch;
  const prevDataDir = process.env.WORLDWIDE_DATA_DIR;

  beforeAll(() => {
    const recording = readRecording(REC);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(join(dir, 'asc.json'), JSON.stringify({ key: ec, key_id: 'TESTKEY', issuer_id: 'test-issuer' }));
    writeFileSync(join(dir, 'play.json'), JSON.stringify({ client_email: 'test@example.iam.gserviceaccount.com', private_key: rsa }));
    writeFileSync(
      join(dir, 'pricing.yaml'),
      `app: example-app
products:
  - id: monthly
    type: subscription
    existingSubscribers: keep
    base: { price: 4.99 }
    apple: { bundleId: com.example.app, productId: example_monthly }
    google: { packageName: com.example.app, productId: example_monthly, basePlanId: example-monthly-base-plan }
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
        writes.push({ method, url });
        return Response.json({ data: { type: 'x', id: 'y' } }, { status: 201 });
      }
      return replay(url, init);
    }) as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    if (prevDataDir === undefined) delete process.env.WORLDWIDE_DATA_DIR;
    else process.env.WORLDWIDE_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  test('plan lists the one change and every country left at full price, and explain_country says why', async () => {
    const client = await connect(dir);
    const plan = await call(client, 'plan');
    expect(plan.planId).toMatch(/^plan-[0-9a-f]{8}$/);
    expect(plan.summary.changes).toEqual({ apple: 0, google: 1 });
    expect(plan.changes).toEqual([{ country: 'SRB Serbia', reason: 'band <0.60 -> $2.49', googlePlay: 'RSD 299 -> RSD 349' }]);
    expect(plan.leftAtFullPrice.excludedByIncome.length).toBeGreaterThan(20);
    expect(plan.leftAtFullPrice.dataGuard.length).toBeGreaterThan(5);
    expect(plan.countries).toBeUndefined();
    const all = await call(client, 'plan', { detail: 'all' });
    expect(all.countries.length).toBeGreaterThan(190);
    // What the plan view shows: every country, with the US price it ends up at.
    const view = await call(client, 'plan_countries', { planId: plan.planId });
    expect(view.countries.length).toBe(all.countries.length);
    expect(view).toMatchObject({
      productType: 'Subscription',
      base: '$4.99',
      bands: '$0.99 under 20% of US prices, $1.49 under 30%, $1.99 under 45%, $2.49 under 60%',
      tolerance: '±10%',
      apple: true,
      google: true,
    });
    const country = (key: string) => view.countries.find((c: { key: string }) => c.key === key);
    expect(['IND', 'SRB', 'USA', 'DEU'].map((k) => country(k)?.usd)).toEqual(['1.49', '2.49', '4.99', '4.99']);
    // Each row says why, then what happens on each store, in plain words.
    expect(country('IND').story).toEqual([
      'Prices in India are about 23% of US prices (World Bank, 2025), which puts it in the under-30% band: countries there pay $1.49, which each store turns into its own local price.',
      'App Store: already INR 149, no change.',
      'Google Play: already INR 160, no change.',
    ]);
    expect(country('SRB').story.slice(1)).toEqual(['App Store: already EUR 2.99, no change.', 'Google Play: goes up from RSD 299 to RSD 349.']);
    expect(country('PHL').story[2]).toBe("Google Play: stays at PHP 140, within 10% of today's PHP 145.");
    expect(country('BGD').story[1]).toBe('App Store: not available there.');
    expect(country('SRB').iso2).toBe('RS');

    // The same, as a page of its own for a client without the view (Claude Code).
    expect(plan.next).toContain('call plan_page');
    const saved = await call(client, 'plan_page', { planId: plan.planId });
    const html = readFileSync(saved.path, 'utf8');
    expect(html).toContain('<title>monthly prices</title>');
    const embedded = JSON.parse(html.match(/<script type="application\/json" id="plan-data">(.*?)<\/script>/s)?.[1] ?? '{}');
    expect(embedded.countries.length).toBe(view.countries.length);
    expect(embedded.canApply).toBe(false);
    expect(saved.next).toContain('only when they ask');
    expect(country('USA').story[0]).toStartWith('United States is the base country');
    expect(country('RUS').story[0]).toBe('Russian Federation is high income (World Bank), and high-income countries are never discounted, so it pays the full price (each store\'s own conversion of $4.99).');
    expect(country('VEN').story[0]).toContain('its World Bank data is from 2011, too old to trust');
    // A level that rounds onto a band's limit keeps a decimal, so it never reads as inside that band.
    expect(country('JAM').story[0]).toStartWith('Prices in Jamaica are about 60.2% of US prices');
    expect(all.countries.filter((c: { change: boolean }) => c.change).map((c: { key: string }) => c.key)).toEqual(['SRB']);

    const india = await call(client, 'explain_country', { country: 'India' });
    expect(india.key).toBe('IND');
    expect(india.explanation).toContain('band price');
    expect(india.apple.target).toEqual({ currency: 'INR', amount: 149 });
    expect((await call(client, 'explain_country', { country: 'Atlantis' })).error).toContain('No country Atlantis');

    // With a plan to match against, an override can name the country.
    const edit = await call(client, 'edit_config', { save: false, edits: [{ op: 'override', country: 'in', price: 'default' }] });
    expect(edit.edits).toEqual(['IND at the full price']);
  });

  test('apply needs a planId from this session', async () => {
    const client = await connect(dir, { answer: 'accept', asked: [] });
    expect((await call(client, 'apply', { planId: 'plan-00000000' })).error).toContain('No plan plan-00000000');
    expect(writes).toHaveLength(0);
  });

  test('a client that cannot ask the person is refused before anything runs, and told how to apply it', async () => {
    const client = await connect(dir);
    const { planId } = await call(client, 'plan');
    const r = await call(client, 'apply', { planId });
    expect(r.error).toContain("this client can't ask you to confirm directly");
    expect(r.error).toContain('worldwide apply ');
    expect(existsSync(join(dir, 'data', 'plans', `${planId}.json`))).toBe(true);
    expect(writes).toHaveLength(0);
    expect((await call(client, 'restore', { snapshot: 'latest' })).error).toContain("can't ask you");
  });

  test('declined in the dialog, nothing is written', async () => {
    const elicit = { answer: 'decline' as Answer, asked: [] as string[] };
    const client = await connect(dir, elicit);
    const { planId } = await call(client, 'plan');
    const r = await call(client, 'apply', { planId });
    expect(r).toEqual({ applied: false, reason: 'The user declined. Nothing was written.' });
    expect(elicit.asked).toHaveLength(1);
    expect(elicit.asked[0]).toBe('Write 1 price (1 on Google Play) for example-app / monthly?\n- Serbia RSD 299 -> RSD 349\nA snapshot is taken first; restore puts the prices back.');
    expect(writes).toHaveLength(0);
  });

  test('accepted: snapshot, one write, re-read, and the price that did not take', async () => {
    const elicit = { answer: 'accept' as Answer, asked: [] as string[] };
    const client = await connect(dir, elicit);
    const { planId } = await call(client, 'plan');
    const r = await call(client, 'apply', { planId });
    expect(r.applied).toBe(true);
    expect(writes).toHaveLength(1);
    expect(r.verified).toBe(false);
    expect(r.didNotTake).toEqual(['RS Play: wanted RSD 349, got RSD 299']);
    expect(existsSync(r.snapshot)).toBe(true);
    // Applied once: the plan is spent.
    expect((await call(client, 'apply', { planId })).error).toContain(`No plan ${planId}`);
    const history = await call(client, 'history');
    expect(history.snapshots).toContain(r.snapshot);
  });

  test('a client that shows MCP Apps and cannot ask gets Apply in the plan view, which only the view can call', async () => {
    // Without MCP Apps there is no such tool, and the view offers no Apply.
    const plain = await connect(dir);
    expect((await plain.listTools()).tools.map((t) => t.name)).not.toContain('apply_from_view');
    const plainPlan = await call(plain, 'plan');
    expect((await call(plain, 'plan_countries', { planId: plainPlan.planId })).canApply).toBe(false);
    expect(plainPlan.next).toContain('call apply with this planId');

    const client = await connect(dir, undefined, true);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'apply_from_view');
    expect(tool?._meta?.ui).toEqual({ resourceUri: 'ui://worldwide/plan.html', visibility: ['app'] });
    expect(tool?.annotations?.destructiveHint).toBe(true);
    const { planId, next } = await call(client, 'plan');
    expect((await call(client, 'plan_countries', { planId })).canApply).toBe(true);
    // One way to apply: the agent points to the view's button rather than offering its own.
    expect(next).toContain('apply in the view');
    expect(next).toContain("Don't offer to apply yourself");
    // The agent's apply is still refused, and points at the view.
    const refused = await call(client, 'apply', { planId });
    expect(refused.error).toContain('click Apply in the plan view');
    const before = writes.length;
    const r = await call(client, 'apply_from_view', { planId });
    expect(r.applied).toBe(true);
    expect(writes.length - before).toBe(1);
    expect(existsSync(r.snapshot)).toBe(true);
    // Applied once: a second click is refused.
    expect((await call(client, 'apply_from_view', { planId })).error).toContain(`No plan ${planId}`);

    // Restore previous prices: only the snapshot the view's Apply took, once.
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === 'restore_from_view')?._meta?.ui).toEqual({ resourceUri: 'ui://worldwide/plan.html', visibility: ['app'] });
    expect((await call(client, 'restore_from_view', { snapshot: '/etc/passwd' })).error).toContain('only the snapshot its own Apply took');
    expect((await call(client, 'restore', { snapshot: 'latest' })).error).toContain('Restore previous prices button');
    // The fake network's stores never change, so they still match the snapshot: nothing to write.
    expect(await call(client, 'restore_from_view', { snapshot: r.snapshot })).toEqual({ restored: false, reason: 'Nothing to restore: the stores already match the snapshot.' });
    expect(writes.length - before).toBe(1);
    expect((await call(client, 'restore_from_view', { snapshot: r.snapshot })).error).toContain('only the snapshot its own Apply took');
    expect((await plain.listTools()).tools.map((t) => t.name)).not.toContain('restore_from_view');
  });
});
