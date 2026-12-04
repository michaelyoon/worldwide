// Reading and writing a price schedule in App Store Connect: an in-app purchase's, or a paid app's.
// The two are the same shape under different resource names (checked against the OpenAPI spec 4.6
// and live reads, 2026-11-12): a base territory, manual prices, automatic prices for the rest, and
// a POST that replaces the whole schedule.
import { canonicalPrice, type Money } from '../../core/money.ts';
import type { AppleClient, JsonApiResource } from './client.ts';

export type ProductType = 'iap' | 'paid-app' | 'subscription';
/** The types priced by a schedule; a subscription has none (each territory's price stands alone, see subscription.ts). */
export type ScheduleType = Exclude<ProductType, 'subscription'>;

/** What is being priced: an in-app purchase of an app, or the app itself. */
export interface ApplePriced {
  type: ProductType;
  appId: string;
  /** The in-app purchase's or subscription's ID, or the app's. */
  id: string;
}

interface Resources {
  schedule: (id: string) => string;
  scheduleType: string;
  schedulePrices: (scheduleId: string, kind: 'manualPrices' | 'automaticPrices') => string;
  pointType: string;
  priceType: string;
  /** The schedule's relationship to what it prices. */
  owner: { rel: string; type: string };
  /** An inline price's relationships besides its price point. */
  priceOwner?: { rel: string; type: string };
  pointRel: string;
}

/** Price points and their equalizations, which every type has. */
const POINTS: Record<ProductType, { pricePoints: (id: string, territory: string) => string; equalizations: (pointId: string) => string }> = {
  iap: {
    pricePoints: (id, t) => `/v2/inAppPurchases/${id}/pricePoints?filter[territory]=${t}&limit=200`,
    equalizations: (p) => `/v1/inAppPurchasePricePoints/${p}/equalizations?include=territory&limit=200`,
  },
  'paid-app': {
    pricePoints: (id, t) => `/v1/apps/${id}/appPricePoints?filter[territory]=${t}&limit=200`,
    equalizations: (p) => `/v3/appPricePoints/${p}/equalizations?include=territory&limit=200`,
  },
  subscription: {
    pricePoints: (id, t) => `/v1/subscriptions/${id}/pricePoints?filter[territory]=${t}&limit=200`,
    equalizations: (p) => `/v1/subscriptionPricePoints/${p}/equalizations?include=territory&limit=200`,
  },
};

const RESOURCES: Record<ScheduleType, Resources> = {
  iap: {
    schedule: (id) => `/v2/inAppPurchases/${id}/iapPriceSchedule?include=baseTerritory`,
    scheduleType: 'inAppPurchasePriceSchedules',
    schedulePrices: (s, kind) => `/v1/inAppPurchasePriceSchedules/${s}/${kind}?include=inAppPurchasePricePoint,territory&limit=200`,
    pointType: 'inAppPurchasePricePoints',
    priceType: 'inAppPurchasePrices',
    owner: { rel: 'inAppPurchase', type: 'inAppPurchases' },
    priceOwner: { rel: 'inAppPurchaseV2', type: 'inAppPurchases' },
    pointRel: 'inAppPurchasePricePoint',
  },
  'paid-app': {
    schedule: (id) => `/v1/apps/${id}/appPriceSchedule?include=baseTerritory`,
    scheduleType: 'appPriceSchedules',
    schedulePrices: (s, kind) => `/v1/appPriceSchedules/${s}/${kind}?include=appPricePoint,territory&limit=200`,
    pointType: 'appPricePoints',
    priceType: 'appPrices',
    owner: { rel: 'app', type: 'apps' },
    pointRel: 'appPricePoint',
  },
};

export async function findPriced(client: AppleClient, type: ProductType, bundleId: string, productId?: string): Promise<ApplePriced> {
  const app = (await client.get<{ data: JsonApiResource[] }>(`/v1/apps?filter[bundleId]=${bundleId}`)).data[0];
  if (!app) throw new Error(`no App Store app with bundle ID ${bundleId}`);
  if (type === 'paid-app') return { type, appId: app.id, id: app.id };
  if (type === 'subscription') {
    if (!productId) throw new Error('a subscription needs its productId');
    // A subscription lives in a group; the API finds one by product ID only within a group.
    const groups = (await client.all(`/v1/apps/${app.id}/subscriptionGroups?limit=200`)).data;
    for (const g of groups) {
      const sub = (await client.get<{ data: JsonApiResource[] }>(`/v1/subscriptionGroups/${g.id}/subscriptions?filter[productId]=${productId}`)).data[0];
      if (sub) return { type, appId: app.id, id: sub.id };
    }
    throw new Error(`no subscription ${productId} in ${bundleId}`);
  }
  if (!productId) throw new Error('an in-app purchase needs its productId');
  const iap = (await client.get<{ data: JsonApiResource[] }>(`/v1/apps/${app.id}/inAppPurchasesV2?filter[productId]=${productId}`)).data[0];
  if (!iap) throw new Error(`no in-app purchase ${productId} in ${bundleId}`);
  return { type, appId: app.id, id: iap.id };
}

const scheduleOf = (priced: ApplePriced): Resources => {
  if (priced.type === 'subscription') throw new Error('a subscription has no price schedule; its prices are read and written per territory');
  return RESOURCES[priced.type];
};

const attr = (r: JsonApiResource | undefined, name: string): string => {
  const v = r?.attributes?.[name];
  if (typeof v !== 'string') throw new Error(`App Store Connect: ${r?.type ?? 'resource'} ${r?.id ?? '?'} has no ${name}`);
  return v;
};
const rel = (r: JsonApiResource, name: string): string => {
  const id = r.relationships?.[name]?.data?.id;
  if (!id) throw new Error(`App Store Connect: ${r.type} ${r.id} has no ${name}`);
  return id;
};

/** Every price point in the base territory: canonical customer price ("4.99", "1.00") -> point ID. */
export async function readBasePricePoints(client: AppleClient, priced: ApplePriced, territory: string): Promise<Map<string, string>> {
  const { data } = await client.all(POINTS[priced.type].pricePoints(priced.id, territory));
  return new Map(data.map((p) => [canonicalPrice(attr(p, 'customerPrice')), p.id]));
}

/** For each base price, Apple's equalized price point in every territory (the base territory included). */
export async function readEqualizations(
  client: AppleClient,
  priced: ApplePriced,
  basePoints: Map<string, string>,
  prices: Iterable<string>,
  base: { territory: string; currency: string },
): Promise<Map<string, Map<string, { pointId: string; price: Money }>>> {
  const out = new Map<string, Map<string, { pointId: string; price: Money }>>();
  for (const price of new Set(prices)) {
    const pointId = basePoints.get(price);
    if (!pointId) throw new Error(`no ${base.territory} price point at ${price}`);
    const { data, included } = await client.all(POINTS[priced.type].equalizations(pointId));
    const currency = new Map(included.filter((x) => x.type === 'territories').map((t) => [t.id, attr(t, 'currency')]));
    const byTerritory = new Map<string, { pointId: string; price: Money }>();
    for (const p of data) {
      const territory = rel(p, 'territory');
      const cur = currency.get(territory);
      if (!cur) throw new Error(`App Store Connect: no currency for territory ${territory}`);
      byTerritory.set(territory, { pointId: p.id, price: { currency: cur, amount: Number(attr(p, 'customerPrice')) } });
    }
    byTerritory.set(base.territory, { pointId, price: { currency: base.currency, amount: Number(price) } });
    out.set(price, byTerritory);
  }
  return out;
}

export interface AppleCurrentPrice {
  pointId: string;
  price: Money;
  manual: boolean;
}

/** The live schedule: its base territory, and territory -> the price now in force, manual or automatic. */
export interface AppleSchedule {
  /** Absent only when the response doesn't say (recordings made before the tool asked for it). */
  baseTerritory?: string;
  prices: Map<string, AppleCurrentPrice>;
}

/** Rows with an end date are past prices and skipped. */
export async function readSchedule(client: AppleClient, priced: ApplePriced): Promise<AppleSchedule> {
  const r = scheduleOf(priced);
  const res = await client.get<{ data: JsonApiResource; included?: JsonApiResource[] }>(r.schedule(priced.id));
  const schedule = res.data;
  const baseTerritory = schedule.relationships?.baseTerritory?.data?.id ?? res.included?.find((x) => x.type === 'territories')?.id;
  const prices = new Map<string, AppleCurrentPrice>();
  for (const kind of ['manualPrices', 'automaticPrices'] as const) {
    let page: Awaited<ReturnType<AppleClient['all']>>;
    try {
      page = await client.all(r.schedulePrices(schedule.id, kind));
    } catch (e) {
      // A product that was never given a price has a schedule resource but no price lists.
      if (/: 404 /.test((e as Error).message)) {
        throw new Error(
          priced.type === 'paid-app'
            ? 'The app has no price yet in App Store Connect. Set one there first (the app\'s Pricing and Availability page), then try again.'
            : 'The in-app purchase has no price yet in App Store Connect. Set one there first (the purchase\'s Price Schedule), then try again.',
        );
      }
      throw e;
    }
    const { data, included } = page;
    const inc = new Map(included.map((x) => [`${x.type}:${x.id}`, x]));
    for (const p of data) {
      if (p.attributes?.endDate) continue;
      const pointId = rel(p, r.pointRel);
      const point = inc.get(`${r.pointType}:${pointId}`);
      const territory = inc.get(`territories:${rel(p, 'territory')}`);
      if (!territory) throw new Error(`App Store Connect: price ${p.id} has no territory`);
      prices.set(territory.id, {
        pointId,
        price: { currency: attr(territory, 'currency'), amount: Number(attr(point, 'customerPrice')) },
        manual: kind === 'manualPrices',
      });
    }
  }
  return { ...(baseTerritory ? { baseTerritory } : {}), prices };
}

/**
 * Replace the whole price schedule. Territories given a manual price point keep it; every other
 * territory reverts to automatic equalization from the base territory. The base territory itself
 * must be among the manual prices.
 */
export async function postPriceSchedule(client: AppleClient, priced: ApplePriced, baseTerritory: string, manualPointIds: readonly string[]): Promise<void> {
  const r = scheduleOf(priced);
  await client.post(`/v1/${r.scheduleType}`, {
    data: {
      type: r.scheduleType,
      relationships: {
        [r.owner.rel]: { data: { type: r.owner.type, id: priced.id } },
        baseTerritory: { data: { type: 'territories', id: baseTerritory } },
        manualPrices: { data: manualPointIds.map((_, i) => ({ type: r.priceType, id: `\${price${i}}` })) },
      },
    },
    included: manualPointIds.map((pointId, i) => ({
      type: r.priceType,
      id: `\${price${i}}`,
      attributes: { startDate: null },
      relationships: {
        ...(r.priceOwner ? { [r.priceOwner.rel]: { data: { type: r.priceOwner.type, id: priced.id } } } : {}),
        [r.pointRel]: { data: { type: r.pointType, id: pointId } },
      },
    })),
  });
}
