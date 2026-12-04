import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigEditor } from '../src/config/edit.ts';
import { loadConfig, pricingConfig, selectProduct } from '../src/config/load.ts';

const TEXT = `# Pricing for Example App. Edited by hand and by the desktop app.
app: example
products:
  - id: premium
    base: { territory: USA, currency: USD, price: 4.99 }   # the US price
    apple: { bundleId: com.example.app, productId: premium_lifetime }
    google: { packageName: com.example.app.with.a.long.package.name, productId: premium_lifetime_unlock_v2 }
    overrides:
      CHN: default   # keep China at the store default
tolerance: 0.1 # in sync within 10%
`;

const dir = mkdtempSync(join(tmpdir(), 'worldwide-edit-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fresh = () => ConfigEditor.fromText(join(dir, 'pricing.yaml'), TEXT);

describe('ConfigEditor', () => {
  test('an untouched config is not dirty, and prints back with only comment spacing normalized', () => {
    const e = fresh();
    expect(e.dirty).toBe(false);
    expect(e.text()).toBe(TEXT.replaceAll(/ +#/g, ' #'));
  });

  test('overrides are added and removed, and comments survive', () => {
    const e = fresh();
    e.setOverride('IND', '0.99');
    e.setOverride('BRA', 'default');
    expect(e.product().overrides).toEqual({ CHN: 'default', IND: '0.99', BRA: 'default' });
    expect(e.text()).toContain('# keep China at the store default');
    expect(e.text()).toContain('# the US price');
    expect(e.text()).toContain('# in sync within 10%');
    expect(e.text()).toContain('    google: { packageName: com.example.app.with.a.long.package.name, productId: premium_lifetime_unlock_v2 }\n');
    e.setOverride('CHN', null);
    e.setOverride('IND', null);
    e.setOverride('BRA', null);
    expect(e.product().overrides).toEqual({});
    expect(e.text()).not.toContain('overrides');
    expect(e.dirty).toBe(true);
  });

  test('an override is created where the product had none', () => {
    const e = ConfigEditor.fromText('x.yaml', TEXT.replace(/ {4}overrides:\n.*\n/, ''));
    e.setOverride('IND', '1.49');
    expect(e.product().overrides).toEqual({ IND: '1.49' });
  });

  test('an invalid edit is refused and leaves the document as it was', () => {
    const e = fresh();
    expect(() => e.setOverride('india', '0.99')).toThrow(/alpha-3/);
    expect(() => e.setBasePrice('0')).toThrow(/above zero/);
    expect(() => e.setTolerance(2)).toThrow();
    expect(e.dirty).toBe(false);
  });

  test('bands are written sorted, one per line, and read back by the loader', () => {
    const e = fresh();
    expect(e.bands()).toHaveLength(4); // the defaults
    e.setBands([
      { below: 0.45, multiplier: 0.4 },
      { below: 0.25, multiplier: 0.25 },
      { below: 0.6, price: '2.49' },
    ]);
    expect(e.text()).toContain('    - { below: 0.25, multiplier: 0.25 }\n');
    expect(e.bands()).toEqual([
      { below: 0.25, multiplier: 0.25 },
      { below: 0.45, multiplier: 0.4 },
      { below: 0.6, price: '2.49' },
    ]);
    expect(() => e.setBands([{ below: 0.3, multiplier: 0.3 }, { below: 0.3, multiplier: 0.4 }])).toThrow(/same price level/);
    expect(() => e.setBands([])).toThrow(/at least one/);
  });

  test('saving writes the edits, and the loader sees them', () => {
    const path = join(dir, 'saved.yaml');
    writeFileSync(path, TEXT);
    const e = ConfigEditor.open(path);
    e.setBasePrice('5.99');
    e.setTolerance(0.05);
    e.setExcludedIncome(['High income', 'Upper middle income']);
    e.setFloor('0.99');
    e.save();
    expect(e.dirty).toBe(false);
    const c = loadConfig(path);
    const p = selectProduct(c, undefined);
    const pricing = pricingConfig(c.file, p);
    expect(pricing.base.price).toBe('5.99');
    expect(pricing.method.tolerance).toBe(0.05);
    expect(pricing.method.excludedIncome).toEqual(['High income', 'Upper middle income']);
    expect(pricing.floor).toBe('0.99');
    expect(readFileSync(path, 'utf8')).toStartWith('# Pricing for Example App.');
  });

  test('undo steps back one edit at a time', () => {
    const e = fresh();
    e.setOverride('IND', '0.99');
    e.setOverride('IND', '1.49');
    expect(e.undo()).toBe(true);
    expect(e.product().overrides.IND).toBe('0.99');
    expect(e.undo()).toBe(true);
    expect(e.dirty).toBe(false);
    expect(e.undo()).toBe(false);
  });

  test('revert drops unsaved edits', () => {
    const e = fresh();
    e.setOverride('IND', '0.99');
    e.revert();
    expect(e.dirty).toBe(false);
  });
});

describe('the display name', () => {
  test('goes right after app, changes in place, and is removed with null', () => {
    const e = fresh();
    e.setName('Example App');
    expect(e.text()).toMatch(/^app: [^\n]+\nname: Example App\n/m);
    expect(e.config().name).toBe('Example App');
    e.setName('Example');
    expect(e.text().match(/^name: /gm)?.length).toBe(1);
    expect(e.config().name).toBe('Example');
    e.setName(null);
    expect(e.text()).not.toContain('name:');
    expect(e.config().app).toBe(fresh().config().app);
  });
});

describe('restore defaults', () => {
  test('lists what differs, then puts it back in one edit, keeping per-country prices unless asked', async () => {
    const { differencesFromDefaults } = await import('../src/config/defaults.ts');
    const e = fresh();
    expect(differencesFromDefaults(e).differences).toEqual([]);
    const overrides = differencesFromDefaults(e).overrides;
    e.setBands([
      { below: 0.2, multiplier: 0.2 },
      { below: 0.3, multiplier: 0.3 },
      { below: 0.45, multiplier: 0.4 },
      { below: 0.65, multiplier: 0.55 },
    ]);
    e.setTolerance(0.12);
    e.setFloor('1.49');
    e.setExcludedIncome(['High income', 'Upper middle income']);
    expect(differencesFromDefaults(e, { bandPrices: ['0.99', '1.49', '1.99', '2.79'] }).differences).toEqual([
      { setting: 'The USD 2.79 band: up to', now: 'level 0.65', default: 'level 0.60' },
      { setting: 'The USD 2.79 band: price', now: '0.55 of the base price', default: '0.5 of the base price' },
      { setting: 'Kept at full price', now: 'High income, Upper middle income', default: 'High income' },
      { setting: 'Tolerance', now: '±12%', default: '±10%' },
      { setting: 'Lowest price', now: 'USD 1.49', default: 'none' },
    ]);
    e.restoreDefaults({ overrides: false });
    expect(differencesFromDefaults(e)).toEqual({ differences: [], overrides });
    expect(e.text()).not.toContain('method:');
    // One edit: a single Undo brings every setting back.
    e.undo();
    expect(differencesFromDefaults(e).differences.length).toBe(5);
    e.restoreDefaults({ overrides: true });
    expect(differencesFromDefaults(e).overrides).toBe(0);
  });
});
