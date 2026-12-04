import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addProduct } from '../src/config/add-product.ts';
import { loadConfig } from '../src/config/load.ts';

const CONFIG = `# The test app: a paid app.
app: pricing-test
products:
  - id: app
    type: paid-app # the app's own price
    base: { territory: USA, currency: USD, price: 9.99 }
    apple: { bundleId: com.example.test }
tolerance: 0.1
method:
  # Shared by every product.
  bands:
    - { below: 0.2, multiplier: 0.2 }
credentials:
  apple: { keyFile: asc.json }
`;

const fresh = () => {
  const path = join(mkdtempSync(join(tmpdir(), 'worldwide-add-')), 'pricing.yaml');
  writeFileSync(path, CONFIG);
  return path;
};

test('an in-app purchase is added after the paid app, keeping the file as it was', () => {
  const path = fresh();
  expect(addProduct(path, { type: 'iap', price: '4.99', apple: { bundleId: 'com.example.test', productId: 'pro_unlock' } })).toBe('pro_unlock');
  const text = readFileSync(path, 'utf8');
  // Everything that was there is still there, comments included; the product is appended in setup's style.
  expect(text.startsWith(CONFIG.split('tolerance:')[0]!.trimEnd())).toBe(true);
  expect(text).toContain('# Shared by every product.');
  expect(text).toContain('  - id: pro_unlock\n    base: { territory: USA, currency: USD, price: 4.99 }\n    apple: { bundleId: com.example.test, productId: pro_unlock }\n');
  const { file } = loadConfig(path);
  expect(file.products.map((p) => [p.id, p.type, p.base.price])).toEqual([
    ['app', 'paid-app', '9.99'],
    ['pro_unlock', 'iap', '4.99'],
  ]);
});

test('a product the app already has, a second paid app, or an invalid one is refused, and the file is unchanged', () => {
  const path = fresh();
  addProduct(path, { type: 'iap', price: '4.99', apple: { bundleId: 'com.example.test', productId: 'pro' } });
  const before = readFileSync(path, 'utf8');
  expect(() => addProduct(path, { type: 'iap', price: '1.99', apple: { bundleId: 'com.example.test', productId: 'pro' } })).toThrow('already has a product called pro');
  expect(() => addProduct(path, { type: 'paid-app', price: '1.99', id: 'app2', apple: { bundleId: 'com.example.test' } })).toThrow('already has its paid-app price');
  expect(() => addProduct(path, { type: 'iap', price: '1.99', apple: { bundleId: 'com.example.test' } })).toThrow('needs its product ID');
  expect(() => addProduct(path, { type: 'iap', price: '0', apple: { bundleId: 'com.example.test', productId: 'free' } })).toThrow('above zero');
  expect(() => addProduct(path, { type: 'iap', price: '1.99' })).toThrow('at least one store');
  expect(readFileSync(path, 'utf8')).toBe(before);
});
