// Reading an auto-renewable subscription's prices in App Store Connect. Unlike an in-app
// purchase there is no schedule and no automatic price: each territory holds its own fixed price,
// a `subscriptionPrices` resource with a start date, and a new one is added to change it. Shapes
// checked against a live read of the test subscription on 2026-11-13 (CLAUDE.md, Product types).
import type { Money } from '../../core/money.ts';
import type { AppleClient, JsonApiResource } from './client.ts';
import type { AppleCurrentPrice, ApplePriced } from './schedule.ts';

/** Today as App Store Connect writes dates, in UTC. */
export const todayUtc = (now = new Date()): string => now.toISOString().slice(0, 10);

/**
 * Territory -> the price in force today: of its prices whose start date is not after today (null
 * meaning since the start), the latest. Every price is fixed, so all count as manual.
 *
 * Refused rather than guessed at: a commitment plan billed monthly (`planType: MONTHLY`), and a
 * price change already scheduled for a later date, which a new price could quietly replace.
 */
export async function readSubscriptionPrices(client: AppleClient, priced: ApplePriced, today = todayUtc()): Promise<Map<string, AppleCurrentPrice>> {
  const { data, included } = await client.all(`/v1/subscriptions/${priced.id}/prices?include=subscriptionPricePoint,territory&limit=200`);
  if (!data.length) throw new Error('The subscription has no price yet in App Store Connect. Set one there first (its Subscription Prices), then try again.');
  const inc = new Map(included.map((x) => [`${x.type}:${x.id}`, x]));
  const rel = (r: JsonApiResource, name: string) => {
    const id = r.relationships?.[name]?.data?.id;
    if (!id) throw new Error(`App Store Connect: subscription price ${r.id} has no ${name}`);
    return id;
  };

  const monthly = data.filter((p) => p.attributes?.planType === 'MONTHLY');
  if (monthly.length) {
    throw new Error(
      `The subscription has ${monthly.length} prices for a commitment plan billed monthly (planType MONTHLY). Worldwide prices ordinary subscriptions only, so it leaves this one alone.`,
    );
  }
  const later = data.filter((p) => typeof p.attributes?.startDate === 'string' && (p.attributes.startDate as string) > today);
  if (later.length) {
    const dates = [...new Set(later.map((p) => p.attributes?.startDate as string))].sort();
    throw new Error(
      `The subscription has a price change scheduled for ${dates.join(', ')} in ${later.length} territories. Worldwide can't price around a scheduled change yet; let it take effect or cancel it in App Store Connect, then try again.`,
    );
  }

  const inForce = new Map<string, { start: string; price: AppleCurrentPrice }>();
  for (const p of data) {
    const start = (p.attributes?.startDate as string | null | undefined) ?? '';
    const territoryId = rel(p, 'territory');
    const pointId = rel(p, 'subscriptionPricePoint');
    const territory = inc.get(`territories:${territoryId}`);
    const point = inc.get(`subscriptionPricePoints:${pointId}`);
    const currency = territory?.attributes?.currency;
    const amount = point?.attributes?.customerPrice;
    if (typeof currency !== 'string' || typeof amount !== 'string') throw new Error(`App Store Connect: subscription price ${p.id} has no territory currency or customer price`);
    const price: Money = { currency, amount: Number(amount) };
    const was = inForce.get(territoryId);
    if (!was || start >= was.start) inForce.set(territoryId, { start, price: { pointId, price, manual: true } });
  }
  return new Map([...inForce].map(([t, v]) => [t, v.price]));
}

/** A new price for one territory: its price point, and whether people already subscribed keep what they pay. */
export interface NewSubscriptionPrice {
  territory: string;
  pointId: string;
  /** True keeps existing subscribers on their current price; false moves them too (only ever for a decrease). */
  preserveCurrentPrice: boolean;
}

/**
 * Give territories a new price, in force now. One PATCH of the subscription carries every one as an
 * inline `subscriptionPrices` create, as Apple's spec allows (SubscriptionUpdateRequest, 2026-11);
 * territories not named keep the price they have. Verified by the re-read that follows, not here.
 */
export async function patchSubscriptionPrices(client: AppleClient, priced: ApplePriced, prices: readonly NewSubscriptionPrice[]): Promise<void> {
  await client.patch(`/v1/subscriptions/${priced.id}`, {
    data: {
      type: 'subscriptions',
      id: priced.id,
      relationships: { prices: { data: prices.map((_, i) => ({ type: 'subscriptionPrices', id: `\${price${i}}` })) } },
    },
    included: prices.map((p, i) => ({
      type: 'subscriptionPrices',
      id: `\${price${i}}`,
      attributes: { startDate: null, preserveCurrentPrice: p.preserveCurrentPrice },
      relationships: {
        subscription: { data: { type: 'subscriptions', id: priced.id } },
        territory: { data: { type: 'territories', id: p.territory } },
        subscriptionPricePoint: { data: { type: 'subscriptionPricePoints', id: p.pointId } },
      },
    })),
  });
}
