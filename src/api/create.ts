// Creating an in-app purchase that a store doesn't have yet, as a convenience in setup and in
// adding a product: the same product ID on each store, created so that it reaches no buyers, and
// given its base price so Worldwide can price it as usual. Everything else (localizations, review
// details, tax, activation, submission) stays in the stores' consoles.
//
// These are the only store writes besides prices. Each runs as named steps, like the access checks,
// so a screen can say which step failed.
import type { NewProduct } from '../config/add-product.ts';
import { loadConfig } from '../config/load.ts';
import { canonicalPrice, decimalToUnitsNanos, type PlayMoney } from '../core/money.ts';
import type { AppleCredentials, GoogleCredentials } from '../credentials.ts';
import type { Fetch } from '../recording.ts';
import { type ApplePriced, postPriceSchedule, readBasePricePoints, readSchedule } from '../stores/apple/schedule.ts';
import { type AccessCheck, appleBasics, playAppMissing, playBasics, steps } from './setup.ts';

/** Play's limit on a listing title; the name is used for both stores, so it applies to both. */
export const PRODUCT_NAME_MAX = 55;

export interface CreateInput {
  /** The name buyers and the consoles show, e.g. "Premium". Apple's reference name and Play's title. */
  name: string;
  productId: string;
  /** The base price in US dollars, e.g. "4.99": the United States price the stores convert from. */
  price: string;
}

function checkName(name: string): string {
  const n = name.trim();
  if (!n) throw new Error('The product needs a name.');
  if (n.length > PRODUCT_NAME_MAX) throw new Error(`The name can be at most ${PRODUCT_NAME_MAX} characters (Google Play's limit).`);
  return n;
}

/**
 * Create a non-consumable in-app purchase in App Store Connect and give it its US price, from which
 * Apple sets every other territory. It is created unsubmitted, so it reaches no buyers until it is
 * submitted with an app version.
 */
export async function createAppStoreProduct(
  input: CreateInput & { credentials: AppleCredentials; dir?: string; bundleId: string },
  options: { fetch?: Fetch } = {},
): Promise<AccessCheck> {
  const fetch = options.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const { session, client, steps: basics } = appleBasics(input, fetch);
  const price = canonicalPrice(input.price);
  let priced: ApplePriced | undefined;
  return steps([
    ...basics,
    [
      'Create the in-app purchase',
      async () => {
        const name = checkName(input.name);
        const existing = await client.get<{ data: unknown[] }>(`/v1/apps/${session.appId}/inAppPurchasesV2?filter[productId]=${encodeURIComponent(input.productId)}`);
        if (existing.data.length) throw new Error(`The app already has an in-app purchase ${input.productId}.`);
        const created = await client.post<{ data: { id: string } }>('/v2/inAppPurchases', {
          data: {
            type: 'inAppPurchases',
            attributes: { name, productId: input.productId, inAppPurchaseType: 'NON_CONSUMABLE' },
            relationships: { app: { data: { type: 'apps', id: session.appId } } },
          },
        });
        priced = { type: 'iap', appId: session.appId, id: created.data.id };
        return `${name} (${input.productId}), not submitted`;
      },
    ],
    [
      'Set its price',
      async () => {
        const p = priced as ApplePriced;
        const point = (await readBasePricePoints(client, p, 'USA')).get(price);
        if (!point) throw new Error(`USD ${price} is not an App Store price point. Choose a nearby price, such as one ending in .99.`);
        await postPriceSchedule(client, p, 'USA', [point]);
        return `USD ${price} in the United States; Apple sets the other territories from it`;
      },
    ],
    [
      'Read it back',
      async () => {
        const schedule = await readSchedule(client, priced as ApplePriced);
        const us = schedule.prices.get('USA');
        if (!us || canonicalPrice(String(us.price.amount)) !== price) throw new Error(`The United States price reads back as ${us ? `USD ${us.price.amount}` : 'missing'}, not USD ${price}.`);
        return `${schedule.prices.size} territories priced`;
      },
    ],
  ]);
}

interface PlayProductRead {
  purchaseOptions?: { state?: string; regionalPricingAndAvailabilityConfigs?: unknown[] }[];
}

/**
 * Create a one-time product on Google Play, priced in every region at Play's conversion of the base
 * price (as Play Console fills a new product). Play starts a new purchase option as a draft, which
 * reaches no buyers until it is activated in Play Console; the read-back refuses one that is active.
 */
export async function createPlayProduct(
  input: CreateInput & { credentials: GoogleCredentials; dir?: string; packageName: string },
  options: { fetch?: Fetch } = {},
): Promise<AccessCheck> {
  const fetch = options.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const { call, steps: basics, problem } = playBasics(input, fetch);
  const price = canonicalPrice(input.price);
  const sku = encodeURIComponent(input.productId);
  let conversion: { regions: { regionCode: string; price: PlayMoney }[]; usd: PlayMoney; eur: PlayMoney; version: string } | undefined;
  return steps([
    ...basics,
    [
      'Convert the price',
      async () => {
        const { res, text } = await call('POST', '/pricing:convertRegionPrices', { price: { currencyCode: 'USD', ...decimalToUnitsNanos(price) } });
        if (!res.ok) throw new Error(problem(res.status, text));
        const body = JSON.parse(text) as {
          convertedRegionPrices: Record<string, { regionCode: string; price: PlayMoney }>;
          convertedOtherRegionsPrice: { usdPrice: PlayMoney; eurPrice: PlayMoney };
          regionVersion: { version: string };
        };
        const regions = Object.values(body.convertedRegionPrices).map((r) => ({ regionCode: r.regionCode, price: r.price }));
        conversion = { regions, usd: body.convertedOtherRegionsPrice.usdPrice, eur: body.convertedOtherRegionsPrice.eurPrice, version: body.regionVersion.version };
        return `USD ${price} in ${regions.length} regions`;
      },
    ],
    [
      'Create the product',
      async () => {
        const name = checkName(input.name);
        // allowMissing also replaces a product that exists, so make sure it still doesn't.
        const before = await call('GET', `/oneTimeProducts/${sku}`);
        if (before.res.ok) throw new Error(`${input.packageName} already has a one-time product ${input.productId}.`);
        if (before.res.status !== 404 || playAppMissing(before.text)) throw new Error(problem(before.res.status, before.text));
        const c = conversion as NonNullable<typeof conversion>;
        // Lowercase `onetimeproducts`, as for the price PATCH (the camel-case PATCH 404s).
        const { res, text } = await call('PATCH', `/onetimeproducts/${sku}?allowMissing=true&updateMask=listings,purchaseOptions&regionsVersion.version=${encodeURIComponent(c.version)}`, {
          packageName: input.packageName,
          productId: input.productId,
          // Play requires a description; the name stands in until one is written in Play Console.
          listings: [{ languageCode: 'en-US', title: name, description: name }],
          purchaseOptions: [
            {
              purchaseOptionId: 'buy',
              buyOption: { legacyCompatible: true, multiQuantityEnabled: false },
              regionalPricingAndAvailabilityConfigs: c.regions.map((r) => ({ ...r, availability: 'AVAILABLE' })),
              newRegionsConfig: { usdPrice: c.usd, eurPrice: c.eur, availability: 'AVAILABLE' },
            },
          ],
        });
        if (!res.ok) throw new Error(res.status === 400 ? `Google Play refused the product: ${text.slice(0, 400)}` : problem(res.status, text));
        return `${name} (${input.productId})`;
      },
    ],
    [
      'Read it back',
      async () => {
        const { res, text } = await call('GET', `/oneTimeProducts/${sku}`);
        if (!res.ok) throw new Error(problem(res.status, text));
        const option = (JSON.parse(text) as PlayProductRead).purchaseOptions?.[0];
        const regions = option?.regionalPricingAndAvailabilityConfigs?.length ?? 0;
        if (option?.state === 'ACTIVE') throw new Error(`Play made the product active, so it is on sale. Deactivate it in Play Console (Monetize > Products > One-time products) if it shouldn't be.`);
        return `${regions} regions priced; ${option?.state === 'DRAFT' ? 'a draft' : (option?.state?.toLowerCase() ?? 'not active')}, not on sale`;
      },
    ],
  ]);
}

/**
 * Create a new in-app purchase on the stores of a config that lack it, with the config's own
 * credentials. `stores` names which: normally those whose access check found no such product.
 */
export async function createStoreProducts(
  options: { config: string; product: NewProduct; name: string; stores: ('apple' | 'google')[] },
  fetchOptions: { fetch?: Fetch } = {},
): Promise<{ apple?: AccessCheck; google?: AccessCheck }> {
  const { product: p, name, stores } = options;
  if (p.type !== 'iap') throw new Error('Only an in-app purchase can be created. An app is created in App Store Connect and Play Console.');
  const loaded = loadConfig(options.config);
  const creds = loaded.file.credentials;
  const out: { apple?: AccessCheck; google?: AccessCheck } = {};
  if (stores.includes('apple')) {
    if (!p.apple?.productId || !creds.apple) throw new Error('Creating it on the App Store needs the app on the App Store and its key.');
    out.apple = await createAppStoreProduct({ credentials: creds.apple, dir: loaded.dir, bundleId: p.apple.bundleId, productId: p.apple.productId, name, price: p.price }, fetchOptions);
  }
  if (stores.includes('google')) {
    if (!p.google?.productId || !creds.google) throw new Error('Creating it on Google Play needs the app on Google Play and its service account.');
    out.google = await createPlayProduct({ credentials: creds.google, dir: loaded.dir, packageName: p.google.packageName, productId: p.google.productId, name, price: p.price }, fetchOptions);
  }
  return out;
}
