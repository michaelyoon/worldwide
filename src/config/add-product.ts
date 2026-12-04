// Adding a product to an existing config: a paid app that also sells in-app purchases, or a second
// in-app purchase. Edits the YAML document, as ConfigEditor does, so the file's comments,
// ordering and other products are kept. The new product shares the file's method (its bands are
// shares of its own base price) and credentials; its base price, floor and overrides are its own.
import { readFileSync } from 'node:fs';
import { isMap, isSeq, parseDocument } from 'yaml';
import { z } from 'zod';
import { canonicalPrice } from '../core/money.ts';
import { writeFileAtomic } from '../storage.ts';
import { configSchema } from './schema.ts';

export interface NewProduct {
  /** Local name, used for files and `--product`. Defaults to the product ID, or `app` for a paid app. */
  id?: string;
  type: 'iap' | 'paid-app' | 'subscription';
  /** Base price in US dollars, e.g. "4.99". */
  price: string;
  /** A subscription's: whether a lower price also moves people already subscribed. */
  existingSubscribers?: 'keep' | 'lower';
  /** productId is the in-app purchase's or subscription's; a paid app has none. basePlanId: a subscription's on Play. */
  apple?: { bundleId: string; productId?: string };
  google?: { packageName: string; productId?: string; basePlanId?: string };
}

/** The ID a new product is filed under: the one given, else the store product ID, else `app` for a paid app. */
export function newProductId(p: NewProduct): string {
  const id = p.id?.trim() || (p.type === 'paid-app' ? 'app' : p.apple?.productId?.trim() || p.google?.productId?.trim());
  if (!id) throw new Error(`${p.type === 'subscription' ? 'A subscription' : 'An in-app purchase'} needs its product ID.`);
  return id;
}

/**
 * Add a product to the config at `path` and save it. Refuses a product ID the file already has, a
 * second paid app, and anything that would make the file invalid; the file is unchanged then.
 * Returns the new product's ID.
 */
export function addProduct(path: string, p: NewProduct): string {
  const doc = parseDocument(readFileSync(path, 'utf8'));
  if (doc.errors.length) throw new Error(`${path}: ${doc.errors[0]?.message}`);
  const before = configSchema.safeParse(doc.toJS());
  if (!before.success) throw new Error(`${path} is not a valid config:\n${z.prettifyError(before.error)}`);
  if (!p.apple && !p.google) throw new Error('Choose at least one store.');

  const id = newProductId(p);
  const products = before.data.products;
  if (products.some((x) => x.id === id)) throw new Error(`This app already has a product called ${id}.`);
  if (p.type === 'paid-app' && products.some((x) => x.type === 'paid-app')) throw new Error('This app already has its paid-app price.');

  // Written as setup writes a product: flow maps, one per line.
  const hasId = p.type !== 'paid-app';
  const node = doc.createNode({
    id,
    ...(p.type !== 'iap' ? { type: p.type } : {}),
    ...(p.type === 'subscription' ? { existingSubscribers: p.existingSubscribers ?? 'keep' } : {}),
    base: { territory: 'USA', currency: 'USD', price: Number(canonicalPrice(p.price)) },
    ...(p.apple ? { apple: { bundleId: p.apple.bundleId, ...(hasId && p.apple.productId ? { productId: p.apple.productId.trim() } : {}) } } : {}),
    ...(p.google
      ? {
          google: {
            packageName: p.google.packageName,
            ...(hasId && p.google.productId ? { productId: p.google.productId.trim() } : {}),
            ...(p.type === 'subscription' && p.google.basePlanId ? { basePlanId: p.google.basePlanId.trim() } : {}),
          },
        }
      : {}),
  });
  if (isMap(node)) for (const pair of node.items) if (isMap(pair.value)) pair.value.flow = true;
  const seq = doc.get('products');
  if (!isSeq(seq)) throw new Error(`${path}: products is not a list`);
  seq.items.push(node);

  const after = configSchema.safeParse(doc.toJS());
  if (!after.success) throw new Error(z.prettifyError(after.error));
  writeFileAtomic(path, doc.toString({ lineWidth: 0 }));
  return id;
}
