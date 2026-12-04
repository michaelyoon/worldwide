// What an app already sells on each store, read with its keys for setup to offer as a list:
// its in-app purchases, subscriptions and, on the App Store, its own price. Only reads. Shapes
// checked live on 2026-11-28 against two apps on both stores.
import { canonicalPrice, fromPlay, type PlayMoney } from '../core/money.ts';
import type { AppleCredentials, GoogleCredentials } from '../credentials.ts';
import type { Fetch } from '../recording.ts';
import type { JsonApiResource } from '../stores/apple/client.ts';
import { appleBasics, playBasics, playList } from './setup.ts';

/** One product on one store. `kind` says whether Worldwide can price it. */
export interface StoreProduct {
  productId: string;
  /** Its name in that store's console, when it has one. */
  name: string | null;
  /** non-consumable / one-time: priced as an in-app purchase. subscription: priced per billing period. The rest aren't priced yet. */
  kind: 'non-consumable' | 'one-time' | 'subscription' | 'consumable' | 'non-renewing';
  /** The US price now, such as "4.99", or null when it has none yet. */
  usPrice: string | null;
  /** The store's own state, such as APPROVED, MISSING_METADATA, ACTIVE or DRAFT. */
  state: string | null;
  /** An App Store subscription's billing period, such as ONE_MONTH. */
  period?: string;
  /** A Play subscription's base plans, each one billing period. */
  basePlans?: { basePlanId: string; period: string | null; usPrice: string | null; state: string | null }[];
}

export interface AppStoreCatalog {
  products: StoreProduct[];
  /** The app's own US price ("0.00" when free), or null when it has none. */
  appPrice: string | null;
}

const price = (s: unknown): string | null => (typeof s === 'string' || typeof s === 'number' ? canonicalPrice(s) : null);
const playPrice = (m: PlayMoney | undefined): string | null => (m ? canonicalPrice(fromPlay(m).amount.toFixed(2)) : null);
const APPLE_KINDS: Record<string, StoreProduct['kind']> = { NON_CONSUMABLE: 'non-consumable', CONSUMABLE: 'consumable', NON_RENEWING_SUBSCRIPTION: 'non-renewing' };

/** The customer price of the included price point, from a price list filtered to the US. */
const usPoint = (res: { included?: JsonApiResource[] }, pointType: string): string | null => price(res.included?.find((x) => x.type === pointType)?.attributes?.customerPrice);

/** Everything the app sells on the App Store, with each one's US price. */
export async function listAppStoreProducts(input: { credentials: AppleCredentials; dir?: string; bundleId: string }, options: { fetch?: Fetch } = {}): Promise<AppStoreCatalog> {
  const fetch = options.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const { session, client, steps } = appleBasics(input, fetch);
  for (const [, run] of steps) await run();
  const appId = session.appId;
  const products: StoreProduct[] = [];

  for (const iap of (await client.all(`/v1/apps/${appId}/inAppPurchasesV2?limit=200`)).data) {
    const a = iap.attributes ?? {};
    let usPrice: string | null = null;
    try {
      const schedule = await client.get<{ data: JsonApiResource }>(`/v2/inAppPurchases/${iap.id}/iapPriceSchedule`);
      usPrice = usPoint(await client.get(`/v1/inAppPurchasePriceSchedules/${schedule.data.id}/manualPrices?filter[territory]=USA&include=inAppPurchasePricePoint&limit=200`), 'inAppPurchasePricePoints');
    } catch {
      // No price yet: a new in-app purchase has a schedule but no prices.
    }
    products.push({
      productId: String(a.productId),
      name: typeof a.name === 'string' ? a.name : null,
      kind: APPLE_KINDS[String(a.inAppPurchaseType)] ?? 'consumable',
      usPrice,
      state: typeof a.state === 'string' ? a.state : null,
    });
  }

  for (const group of (await client.all(`/v1/apps/${appId}/subscriptionGroups?limit=200`)).data) {
    for (const sub of (await client.all(`/v1/subscriptionGroups/${group.id}/subscriptions?limit=200`)).data) {
      const a = sub.attributes ?? {};
      // The US price in force: of the US prices, the one with the latest start date not after today.
      const today = new Date().toISOString().slice(0, 10);
      const prices = await client.get<{ data: JsonApiResource[]; included?: JsonApiResource[] }>(`/v1/subscriptions/${sub.id}/prices?filter[territory]=USA&include=subscriptionPricePoint&limit=200`);
      const now = prices.data
        .filter((p) => !p.attributes?.startDate || String(p.attributes.startDate) <= today)
        .sort((x, y) => String(x.attributes?.startDate ?? '').localeCompare(String(y.attributes?.startDate ?? '')))
        .at(-1);
      const pointId = now?.relationships?.subscriptionPricePoint?.data?.id;
      products.push({
        productId: String(a.productId),
        name: typeof a.name === 'string' ? a.name : null,
        kind: 'subscription',
        usPrice: price(prices.included?.find((x) => x.type === 'subscriptionPricePoints' && x.id === pointId)?.attributes?.customerPrice),
        state: typeof a.state === 'string' ? a.state : null,
        ...(typeof a.subscriptionPeriod === 'string' ? { period: a.subscriptionPeriod } : {}),
      });
    }
  }

  let appPrice: string | null = null;
  try {
    const schedule = await client.get<{ data: JsonApiResource }>(`/v1/apps/${appId}/appPriceSchedule`);
    appPrice = usPoint(await client.get(`/v1/appPriceSchedules/${schedule.data.id}/manualPrices?filter[territory]=USA&include=appPricePoint&limit=200`), 'appPricePoints');
  } catch {
    // No price schedule read: say nothing about the app's own price.
  }
  return { products, appPrice };
}

/** Everything the app sells on Google Play, with each one's US price. Play has no API for the app's own price. */
export async function listPlayProducts(input: { credentials: GoogleCredentials; dir?: string; packageName: string }, options: { fetch?: Fetch } = {}): Promise<StoreProduct[]> {
  const fetch = options.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const { call, steps, problem } = playBasics(input, fetch);
  for (const [, run] of steps) await run();
  const all = async <T>(path: string, key: string): Promise<T[]> => {
    const out: T[] = [];
    let token = '';
    do {
      const { res, text } = await call('GET', `${path}?pageSize=100${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
      if (!res.ok) throw new Error(problem(res.status, text));
      const body = playList(text);
      out.push(...((body[key] as T[] | undefined) ?? []));
      token = typeof body.nextPageToken === 'string' ? body.nextPageToken : '';
    } while (token);
    return out;
  };
  type Listing = { title?: string }[] | undefined;
  type OneTime = { productId: string; listings?: Listing; purchaseOptions?: { state?: string; regionalPricingAndAvailabilityConfigs?: { regionCode: string; price?: PlayMoney }[] }[] };
  type Sub = { productId: string; listings?: Listing; basePlans?: { basePlanId: string; state?: string; autoRenewingBasePlanType?: { billingPeriodDuration?: string }; regionalConfigs?: { regionCode: string; price?: PlayMoney }[] }[] };
  const products: StoreProduct[] = [];
  for (const p of await all<OneTime>('/oneTimeProducts', 'oneTimeProducts')) {
    const option = p.purchaseOptions?.[0];
    products.push({
      productId: p.productId,
      name: p.listings?.[0]?.title ?? null,
      kind: 'one-time',
      usPrice: playPrice(option?.regionalPricingAndAvailabilityConfigs?.find((r) => r.regionCode === 'US')?.price),
      state: option?.state ?? null,
    });
  }
  for (const s of await all<Sub>('/subscriptions', 'subscriptions')) {
    products.push({
      productId: s.productId,
      name: s.listings?.[0]?.title ?? null,
      kind: 'subscription',
      usPrice: null,
      state: null,
      basePlans: (s.basePlans ?? []).map((b) => ({
        basePlanId: b.basePlanId,
        period: b.autoRenewingBasePlanType?.billingPeriodDuration ?? null,
        usPrice: playPrice(b.regionalConfigs?.find((r) => r.regionCode === 'US')?.price),
        state: b.state ?? null,
      })),
    });
  }
  return products;
}
