import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, pricingConfig, selectProduct } from '../src/config/load.ts';
import { keyPath } from '../src/credentials.ts';
import { DEFAULT_METHOD } from '../src/core/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'worldwide-config-'));
const write = (name: string, text: string) => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};

const MINIMAL = `
app: example
products:
  - id: premium
    base: { price: 4.99 }
    apple: { bundleId: com.example.app, productId: premium }
`;

describe('config', () => {
  test('a minimal config gets the default method, ±10% and USA/USD', () => {
    const c = loadConfig(write('minimal.yaml', MINIMAL));
    const p = selectProduct(c, undefined);
    expect(p.base).toEqual({ territory: 'USA', currency: 'USD', price: '4.99' });
    expect(pricingConfig(c.file, p)).toEqual({ base: p.base, method: DEFAULT_METHOD, overrides: {} });
  });

  test('prices are canonical whether written as numbers or strings', () => {
    const c = loadConfig(
      write(
        'prices.yaml',
        `${MINIMAL}    overrides: { IND: 1.5, TUR: "2.49", NOR: default }\n    floor: "0.9"\n`,
      ),
    );
    const p = selectProduct(c, 'premium');
    expect(p.overrides).toEqual({ IND: '1.50', TUR: '2.49', NOR: 'default' });
    expect(p.floor).toBe('0.90');
  });

  test('YAML 1.2: an unquoted NO is the string "NO", not false', () => {
    // A country-code key that YAML 1.1 parsers would turn into a boolean.
    expect(() => loadConfig(write('norway.yaml', `${MINIMAL}    overrides: { NO: 1.99 }\n`))).toThrow(/alpha-3[\s\S]*overrides\.NO/);
  });

  test('method settings override the defaults one by one', () => {
    const c = loadConfig(write('method.yaml', `${MINIMAL}tolerance: 0.05\nmethod:\n  guards: { minDataYear: 2022 }\n  excludedIncome: []\n`));
    const m = pricingConfig(c.file, selectProduct(c, undefined)).method;
    expect(m.tolerance).toBe(0.05);
    expect(m.guards).toEqual({ ...DEFAULT_METHOD.guards, minDataYear: 2022 });
    expect(m.excludedIncome).toEqual([]);
    expect(m.bands).toEqual(DEFAULT_METHOD.bands);
  });

  test('a mistyped key is an error, not a silent default', () => {
    expect(() => loadConfig(write('typo.yaml', `${MINIMAL}tolerence: 0.2\n`))).toThrow(/tolerence/);
  });

  test('a band multiplier above 1 is rejected', () => {
    expect(() => loadConfig(write('band.yaml', `${MINIMAL}method:\n  bands: [{ below: 0.3, multiplier: 1.5 }]\n`))).toThrow();
  });

  test('several products need --product', () => {
    const c = loadConfig(write('two.yaml', `${MINIMAL}  - id: tips\n    base: { price: 0.99 }\n    google: { packageName: com.example.app, productId: tips }\n`));
    expect(() => selectProduct(c, undefined)).toThrow(/--product/);
    expect(selectProduct(c, 'tips').base.price).toBe('0.99');
  });

  test('a product with no store is an error', () => {
    expect(() => loadConfig(write('nostore.yaml', 'app: x\nproducts:\n  - id: a\n    base: { price: 1 }\n'))).toThrow(/neither/);
  });
});

describe('a subscription', () => {
  const sub = (lines: string) => `app: example\nproducts:\n  - id: monthly\n    type: subscription\n    base: { price: 4.99 }\n${lines}`;
  const apple = '    apple: { bundleId: com.example.app, productId: monthly }\n';
  const google = (plan = ', basePlanId: monthly') => `    google: { packageName: com.example.app, productId: monthly${plan} }\n`;

  test('names its Play base plan and what happens to existing subscribers', () => {
    const c = loadConfig(write('sub.yaml', sub(`    existingSubscribers: keep\n${apple}${google()}`)));
    expect(selectProduct(c, undefined)).toMatchObject({ type: 'subscription', existingSubscribers: 'keep', google: { basePlanId: 'monthly' } });
  });

  test('existingSubscribers is required, keep or lower, and only for a subscription', () => {
    expect(() => loadConfig(write('sub-1.yaml', sub(apple)))).toThrow(/needs existingSubscribers: keep .* or lower/);
    expect(() => loadConfig(write('sub-2.yaml', sub(`    existingSubscribers: all\n${apple}`)))).toThrow(/existingSubscribers/);
    expect(() => loadConfig(write('sub-3.yaml', `${MINIMAL}    existingSubscribers: keep\n`))).toThrow(/only a subscription has existing subscribers/);
  });

  test('on Play it needs a base plan, which nothing else has', () => {
    expect(() => loadConfig(write('sub-4.yaml', sub(`    existingSubscribers: lower\n${google('')}`)))).toThrow(/needs the Play base plan/);
    expect(() =>
      loadConfig(write('sub-5.yaml', `app: example\nproducts:\n  - id: p\n    base: { price: 4.99 }\n    google: { packageName: a.b, productId: p, basePlanId: m }\n`)),
    ).toThrow(/only a subscription has a base plan/);
  });
});

test('key paths: ~/ is the home folder, relative ones are beside the config', () => {
  expect(keyPath('/repo/app', '~/.local/share/worldwide/apps/a/secrets/k.json')).toBe(join(homedir(), '.local/share/worldwide/apps/a/secrets/k.json'));
  expect(keyPath('/repo/app', 'secrets/k.json')).toBe('/repo/app/secrets/k.json');
  expect(keyPath('/repo/app', '/keys/k.json')).toBe('/keys/k.json');
  expect(keyPath('/repo/app', '~user/k.json')).toBe('/repo/app/~user/k.json');
});
