// Reading a Play subscription's base plan. A subscription has one or more base plans, each one
// billing period with its own regional prices; the config names the one to price. Shapes checked
// against a live read of the draft test base plan on 2026-11-13 (CLAUDE.md, Product types).
import type { PlayMoney } from '../../core/money.ts';
import type { PlayClient } from './client.ts';

export interface PlayBasePlan {
  basePlanId: string;
  state?: string;
  regionalConfigs: { regionCode: string; price: PlayMoney; newSubscriberAvailability?: boolean }[];
  otherRegionsConfig?: { usdPrice: PlayMoney; eurPrice: PlayMoney; newSubscriberAvailability?: boolean };
  [key: string]: unknown;
}

export interface PlaySubscription {
  packageName: string;
  productId: string;
  basePlans: PlayBasePlan[];
  [key: string]: unknown;
}

/** The subscription, and the named base plan's price in each region. */
export async function readBasePlan(
  client: PlayClient,
  productId: string,
  basePlanId: string,
): Promise<{ subscription: PlaySubscription; basePlan: PlayBasePlan; current: Map<string, PlayMoney> }> {
  const subscription = await client.call<PlaySubscription>('GET', `/subscriptions/${encodeURIComponent(productId)}`);
  const basePlan = subscription.basePlans.find((b) => b.basePlanId === basePlanId);
  if (!basePlan) {
    const ids = subscription.basePlans.map((b) => b.basePlanId).join(', ') || 'none';
    throw new Error(`the Play subscription ${productId} has no base plan ${basePlanId} (its base plans: ${ids})`);
  }
  return { subscription, basePlan, current: new Map(basePlan.regionalConfigs.map((c) => [c.regionCode, c.price])) };
}

/**
 * Write the whole subscription back with `updateMask=basePlans`, as the one-time product PATCH
 * carries the whole product: every base plan and region is resent, changed or not. A new price
 * applies to new subscribers; existing ones stay on theirs until `migrateBasePlanPrices`.
 */
export async function patchSubscription(client: PlayClient, subscription: PlaySubscription, regionsVersion: string): Promise<void> {
  await client.call(
    'PATCH',
    `/subscriptions/${encodeURIComponent(subscription.productId)}?updateMask=basePlans&regionsVersion.version=${encodeURIComponent(regionsVersion)}`,
    subscription,
  );
}

/**
 * Move existing subscribers in these regions onto the base plan's current price (whether and how
 * Play tells them of a decrease is unverified). Play keeps people on any price still offered at the
 * cutoff, so `cutoff` is a time after the PATCH took effect: the old price was no longer offered
 * then. Only used for decreases (`existingSubscribers: lower`); a higher price never moves anyone.
 */
export async function migrateBasePlanPrices(client: PlayClient, productId: string, basePlanId: string, regions: readonly string[], cutoff: Date, regionsVersion: string): Promise<void> {
  await client.call('POST', `/subscriptions/${encodeURIComponent(productId)}/basePlans/${encodeURIComponent(basePlanId)}:migratePrices`, {
    regionalPriceMigrations: regions.map((regionCode) => ({ regionCode, oldestAllowedPriceVersionTime: cutoff.toISOString() })),
    regionsVersion: { version: regionsVersion },
  });
}
