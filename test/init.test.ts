import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTolerance, toleranceExplanation, toleranceRange } from '../src/cli/init.ts';
import { main } from '../src/cli/main.ts';
import { loadConfig, pricingConfig, selectProduct } from '../src/config/load.ts';

const dir = mkdtempSync(join(tmpdir(), 'worldwide-init-'));
let realWrite: typeof process.stdout.write;
let realErr: typeof process.stderr.write;
let errors = '';
beforeAll(() => {
  realWrite = process.stdout.write.bind(process.stdout);
  realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = ((c: string) => ((errors += c), true)) as typeof process.stderr.write;
});
afterAll(() => {
  process.stdout.write = realWrite;
  process.stderr.write = realErr;
  rmSync(dir, { recursive: true, force: true });
});

describe('init without a terminal', () => {
  const path = join(dir, 'pricing.yaml');

  test('writes a config that loads, from flags alone', async () => {
    const code = await main([
      'init', '-c', path, '--price', '4.99', '--bundle-id', 'com.example.app', '--apple-product', 'premium_lifetime',
      '--package', 'com.example.app', '--tolerance', '5%',
    ]);
    expect(code).toBe(0);
    const c = loadConfig(path);
    const p = selectProduct(c, undefined);
    expect(p.apple).toEqual({ bundleId: 'com.example.app', productId: 'premium_lifetime' });
    expect(p.google).toEqual({ packageName: 'com.example.app', productId: 'premium_lifetime' });
    expect(pricingConfig(c.file, p).method.tolerance).toBe(0.05);
    expect(c.file.credentials).toEqual({ apple: { keyFile: 'secrets/asc-api-key.json' }, google: { serviceAccountFile: 'secrets/play-service-account.json' } });
    expect(readFileSync(path, 'utf8')).toContain('# A live price within 5% of its target counts as in sync');
  });

  test('never replaces an existing config without --force', async () => {
    errors = '';
    expect(await main(['init', '-c', path, '--price', '1.99', '--package', 'x'])).toBe(1);
    expect(errors).toContain('already exists');
    expect(await main(['init', '-c', path, '--price', '1.99', '--package', 'x', '--force'])).toBe(0);
    expect(selectProduct(loadConfig(path), undefined).base.price).toBe('1.99');
  });

  test('a paid app: no product IDs, and the type is written', async () => {
    const paid = join(dir, 'paid.yaml');
    expect(await main(['init', '-c', paid, '--type', 'paid-app', '--price', '2.99', '--bundle-id', 'com.example.app', '--package', 'com.example.app'])).toBe(0);
    const p = selectProduct(loadConfig(paid), undefined);
    expect([p.id, p.type]).toEqual(['app', 'paid-app']);
    expect(p.apple).toEqual({ bundleId: 'com.example.app' });
    expect(p.google).toEqual({ packageName: 'com.example.app' });
    errors = '';
    expect(await main(['init', '-c', join(dir, 'paid2.yaml'), '--type', 'paid-app', '--price', '2.99', '--bundle-id', 'a', '--apple-product', 'x'])).toBe(1);
    expect(errors).toContain('a paid app has no product IDs');
  });

  test('says which flags are missing', async () => {
    errors = '';
    expect(await main(['init', '-c', join(dir, 'other.yaml')])).toBe(1);
    expect(errors).toContain('--price');
  });
});

describe('tolerance', () => {
  test('accepts 10, 10% and 0.1', () => {
    expect(parseTolerance('10')).toBe(0.1);
    expect(parseTolerance('10%')).toBe(0.1);
    expect(parseTolerance('0.1')).toBe(0.1);
    expect(() => parseTolerance('80%')).toThrow();
  });

  test('the examples are computed, not typed in', () => {
    expect(toleranceRange(170, 0.1)).toEqual([153, 187]);
    expect(toleranceRange(170, 0.05)).toEqual([162, 178]);
    expect(toleranceExplanation()).toContain('INR 153-187 is in sync');
  });
});

describe('before there is a config', () => {
  test('plan says to run init', async () => {
    errors = '';
    expect(await main(['plan', '-c', join(dir, 'missing.yaml')])).toBe(1);
    expect(errors).toBe(`Error: no config at ${join(dir, 'missing.yaml')} (create one with \`worldwide init\`, or pass --config)\n`);
  });
});

test('a new config finds key files named with ~/, as the credentials loader does', () => {
  // The home folder is read once per process, so this runs in its own, with HOME set to a temp folder.
  const home = mkdtempSync(join(tmpdir(), 'worldwide-home-'));
  mkdirSync(join(home, 'keys'));
  writeFileSync(join(home, 'keys', 'play.json'), '{}');
  const script = `
    import { createConfig } from ${JSON.stringify(join(import.meta.dir, '../src/api/setup.ts'))};
    const r = createConfig(${JSON.stringify(join(home, 'app', 'pricing.yaml'))}, {
      app: 'test-app', product: 'premium', type: 'iap', price: '4.99', tolerance: 0.1,
      google: { packageName: 'com.example.app', productId: 'premium_unlock', serviceAccountFile: '~/keys/play.json' },
      apple: { bundleId: 'com.example.app', productId: 'premium_unlock', p8File: '~/keys/AuthKey_X.p8', keyId: 'X', issuerId: 'Y' },
    });
    console.log(JSON.stringify(r.missingCredentialFiles));`;
  mkdirSync(join(home, 'app'));
  const run = Bun.spawnSync(['bun', '-e', script], { env: { ...process.env, HOME: home } });
  expect(run.stderr.toString()).toBe('');
  expect(JSON.parse(run.stdout.toString())).toEqual(['~/keys/AuthKey_X.p8']);
  rmSync(home, { recursive: true, force: true });
});
