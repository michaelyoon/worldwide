// Turning a plan into store writes, snapshotting first and verifying after. A write that isn't verified isn't done.
import { readFileSync } from 'node:fs';
import { fromPlay, label, type Money, type PlayMoney, withinTolerance } from './core/money.ts';
import type { PlanRow } from './core/plan.ts';
import type { BuiltPlan } from './pipeline.ts';
import { writeFileAtomic } from './storage.ts';
import type { AppleClient } from './stores/apple/client.ts';
import { type ApplePriced, postPriceSchedule, readSchedule } from './stores/apple/schedule.ts';
import type { PlayClient } from './stores/google/client.ts';
import { type OneTimeProduct, patchOneTimeProduct, readOneTimeProduct } from './stores/google/onetime.ts';
import { type NewSubscriptionPrice, patchSubscriptionPrices, readSubscriptionPrices } from './stores/apple/subscription.ts';
import { migrateBasePlanPrices, patchSubscription, type PlaySubscription, readBasePlan } from './stores/google/subscription.ts';

// ---- what to write ----

export interface AppleIntent {
  /** What each territory should show after the write. */
  territories: Map<string, { price: Money; manual: boolean; pointId?: string }>;
  /** The manual price points to POST (the base territory's among them). */
  manualPointIds: string[];
  /** True when at least one territory differs from the plan's target beyond tolerance. */
  needed: boolean;
}

/**
 * Territories in sync keep what they have (a manual one keeps its current point,
 * so a price within tolerance doesn't move); the rest get their target.
 */
export function appleIntent(rows: readonly PlanRow[]): AppleIntent {
  const territories: AppleIntent['territories'] = new Map();
  const manualPointIds: string[] = [];
  let needed = false;
  for (const r of rows) {
    const a = r.apple;
    if (!a) continue;
    if (a.inSync) {
      territories.set(a.territory, { price: a.current, manual: a.currentManual, ...(a.currentManual ? { pointId: a.currentPointId } : {}) });
      if (a.currentManual) manualPointIds.push(a.currentPointId);
    } else {
      needed = true;
      const manual = a.manualPointId !== undefined;
      territories.set(a.territory, { price: a.target, manual, ...(a.manualPointId ? { pointId: a.manualPointId } : {}) });
      if (a.manualPointId) manualPointIds.push(a.manualPointId);
    }
  }
  return { territories, manualPointIds, needed };
}

export interface GoogleIntent {
  /** The product to PATCH: the live one with out-of-sync regions set to their targets. */
  product: OneTimeProduct;
  regions: Map<string, PlayMoney>;
  needed: boolean;
}

export function googleIntent(rows: readonly PlanRow[], live: OneTimeProduct): GoogleIntent {
  const byRegion = new Map(rows.flatMap((r) => (r.google ? [[r.google.region, r.google] as const] : [])));
  const product = structuredClone(live);
  const regions = new Map<string, PlayMoney>();
  let needed = false;
  for (const c of product.purchaseOptions[0]?.regionalPricingAndAvailabilityConfigs ?? []) {
    const g = byRegion.get(c.regionCode);
    if (g && !g.inSync) {
      c.price = g.target;
      needed = true;
    }
    regions.set(c.regionCode, c.price);
  }
  return { product, regions, needed };
}

/**
 * What an apply would send. Both stores only take whole objects: Apple's POST replaces the entire
 * price schedule (a territory left out goes back to automatic pricing), and Play's PATCH carries
 * every region of the product. So unchanged prices are resent as they are.
 */
export interface WriteSummary {
  apple?: { write: boolean; manual: number; changed: number; unchanged: number; toAutomatic: number; automatic: number };
  google?: { write: boolean; regions: number; changed: number };
  /** A paid app on Play: nothing is written; this many regions are listed to set by hand. */
  playByHand?: { regions: number };
  /**
   * A subscription: on the App Store a new price per territory that changes (the others keep
   * theirs); on Play the whole subscription. `moved`: where people already subscribed move to the
   * lower price, which only `existingSubscribers: lower` does.
   */
  subscription?: {
    existingSubscribers: ExistingSubscribers;
    apple?: { write: boolean; changed: number; territories: number; moved: number };
    google?: { write: boolean; regions: number; changed: number; moved: number };
  };
}

export function writeSummary(rows: readonly PlanRow[], liveProduct: OneTimeProduct | undefined, apple: boolean, playByHand = false): WriteSummary {
  const summary: WriteSummary = {};
  if (playByHand) summary.playByHand = { regions: rows.filter((r) => r.playByHand).length };
  const a = rows.flatMap((r) => (r.apple ? [r.apple] : []));
  if (apple) {
    const intent = appleIntent(rows);
    summary.apple = {
      write: intent.needed,
      manual: intent.manualPointIds.length,
      changed: a.filter((x) => !x.inSync && x.manualPointId !== undefined).length,
      unchanged: a.filter((x) => x.inSync && x.currentManual).length,
      toAutomatic: a.filter((x) => !x.inSync && x.manualPointId === undefined && x.currentManual).length,
      automatic: a.length - intent.manualPointIds.length,
    };
  }
  if (liveProduct) {
    const intent = googleIntent(rows, liveProduct);
    summary.google = { write: intent.needed, regions: intent.regions.size, changed: rows.filter((r) => r.google && !r.google.inSync).length };
  }
  return summary;
}

/** Whether a row's price on a store comes from a band: banded, overridden, or held while a data guard skips it. */
const bandPriced = (r: PlanRow, store: 'App Store' | 'Play') =>
  r.decision.status === 'banded' || r.decision.status === 'override' || r.warnings.some((w) => w.kind === 'guard-hold' && w.store === store);

/** Play regions the plan prices from a band or override; recorded so a region that later leaves every band is reset. */
export const playBandedRegions = (rows: readonly PlanRow[]): string[] => rows.flatMap((r) => (r.google && bandPriced(r, 'Play') ? [r.google.region] : [])).sort();

// ---- verification ----

export function verifyApple(intent: AppleIntent, after: Map<string, { pointId: string; price: Money; manual: boolean }>, tolerance: number): string[] {
  const missed: string[] = [];
  for (const [territory, want] of intent.territories) {
    const got = after.get(territory);
    const wanted = `${label(want.price)} (${want.manual ? 'manual' : 'automatic'})`;
    if (!got) {
      missed.push(`${territory} App Store: wanted ${wanted}, got nothing`);
      continue;
    }
    const ok = want.manual
      ? got.manual && label(got.price) === label(want.price)
      : !got.manual && withinTolerance(got.price, want.price, tolerance);
    if (!ok) missed.push(`${territory} App Store: wanted ${wanted}, got ${label(got.price)} (${got.manual ? 'manual' : 'automatic'})`);
  }
  return missed;
}

export function verifyGoogle(regions: Map<string, PlayMoney>, after: Map<string, PlayMoney>): string[] {
  const missed: string[] = [];
  for (const [region, want] of regions) {
    const got = after.get(region);
    const w = label(fromPlay(want));
    if (!got || label(fromPlay(got)) !== w) missed.push(`${region} Play: wanted ${w}, got ${got ? label(fromPlay(got)) : 'nothing'}`);
  }
  return missed;
}

// ---- snapshots ----

export interface Snapshot {
  format: 1;
  takenAt: string;
  app: string;
  product: string;
  apple?: {
    /** What was priced. Snapshots from before paid apps have `iapId` instead, read as an in-app purchase. */
    type: ApplePriced['type'];
    id: string;
    baseTerritory: string;
    prices: { territory: string; pointId: string; price: Money; manual: boolean }[];
  };
  google?: { productId: string; product: OneTimeProduct };
  /** A subscription's prices: each App Store territory's, and the Play base plan's regions. */
  subscription?: {
    apple?: { id: string; prices: { territory: string; pointId: string; price: Money }[] };
    google?: { productId: string; basePlanId: string; regionalConfigs: { regionCode: string; price: PlayMoney }[] };
  };
}

export function snapshotOf(plan: BuiltPlan, app: string, product: string, now = new Date()): Snapshot {
  const snap: Snapshot = { format: 1, takenAt: now.toISOString(), app, product };
  if (plan.apple) {
    snap.apple = {
      type: plan.apple.priced.type,
      id: plan.apple.priced.id,
      baseTerritory: plan.apple.baseTerritory,
      prices: plan.rows.flatMap((r) =>
        r.apple ? [{ territory: r.apple.territory, pointId: r.apple.currentPointId, price: r.apple.current, manual: r.apple.currentManual }] : [],
      ),
    };
  }
  if (plan.google) snap.google = { productId: plan.google.productId, product: plan.google.product };
  if (plan.subscription) {
    const { apple, google } = plan.subscription;
    snap.subscription = {
      ...(apple
        ? { apple: { id: apple.priced.id, prices: plan.rows.flatMap((r) => (r.apple ? [{ territory: r.apple.territory, pointId: r.apple.currentPointId, price: r.apple.current }] : [])) } }
        : {}),
      ...(google
        ? {
            google: {
              productId: google.subscription.productId,
              basePlanId: google.basePlan.basePlanId,
              regionalConfigs: google.basePlan.regionalConfigs.map((c) => ({ regionCode: c.regionCode, price: c.price })),
            },
          }
        : {}),
    };
  }
  return snap;
}

export function writeSnapshot(path: string, snap: Snapshot): void {
  writeFileAtomic(path, `${JSON.stringify(snap, null, 1)}\n`);
}

export function readSnapshot(path: string): Snapshot {
  const notSnapshot = new Error(`${path} is not a worldwide snapshot`);
  let s: Snapshot & { apple?: { iapId?: string } };
  try {
    s = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    // A run recording (gzipped), or any other file: say what it isn't, not how the parser failed.
    if (e instanceof SyntaxError) throw notSnapshot;
    throw e;
  }
  if (!s || typeof s !== 'object' || s.format !== 1 || !s.app || !s.product) throw notSnapshot;
  if (s.apple?.iapId && !s.apple.id) {
    const { iapId, ...rest } = s.apple;
    s.apple = { ...rest, type: 'iap', id: iapId };
  }
  return s;
}

// ---- executing writes ----

export interface WriteResult {
  apple?: { written: boolean; missed: string[] };
  google?: { written: boolean; missed: string[] };
}

export async function writeApple(client: AppleClient, priced: ApplePriced, baseTerritory: string, intent: AppleIntent, tolerance: number) {
  if (!intent.needed) return { written: false, missed: [] };
  await postPriceSchedule(client, priced, baseTerritory, intent.manualPointIds);
  return { written: true, missed: verifyApple(intent, (await readSchedule(client, priced)).prices, tolerance) };
}

export async function writeGoogle(client: PlayClient, intent: GoogleIntent) {
  if (!intent.needed) return { written: false, missed: [] };
  await patchOneTimeProduct(client, intent.product);
  return { written: true, missed: verifyGoogle(intent.regions, (await readOneTimeProduct(client, intent.product.productId)).current) };
}

/** Apple intent and Play intent that put the stores back to a snapshot. */
export function restoreIntents(snap: Snapshot, liveProduct: OneTimeProduct | undefined) {
  let apple: AppleIntent | undefined;
  if (snap.apple) {
    apple = {
      territories: new Map(snap.apple.prices.map((p) => [p.territory, { price: p.price, manual: p.manual, ...(p.manual ? { pointId: p.pointId } : {}) }])),
      manualPointIds: snap.apple.prices.filter((p) => p.manual).map((p) => p.pointId),
      needed: true,
    };
  }
  let google: GoogleIntent | undefined;
  if (snap.google && liveProduct) {
    const old = new Map(snap.google.product.purchaseOptions[0]?.regionalPricingAndAvailabilityConfigs.map((c) => [c.regionCode, c.price]));
    const product = structuredClone(liveProduct);
    const regions = new Map<string, PlayMoney>();
    for (const c of product.purchaseOptions[0]?.regionalPricingAndAvailabilityConfigs ?? []) {
      const was = old.get(c.regionCode);
      if (was) c.price = was;
      regions.set(c.regionCode, c.price);
    }
    google = { product, regions, needed: true };
  }
  return { apple, google };
}

// ---- subscriptions ----
// Every price is fixed on both stores, so only what changes is written on Apple (a new price per
// territory), while Play's PATCH still carries every region. People already subscribed keep their
// price, unless the config says `existingSubscribers: lower` and the price went down.

export type ExistingSubscribers = 'keep' | 'lower';

/** Lower in the same currency: the only case where existing subscribers may be moved. */
const isDecrease = (from: Money, to: Money) => from.currency === to.currency && to.amount < from.amount;

export interface SubscriptionAppleIntent {
  /** The territories given a new price. */
  prices: NewSubscriptionPrice[];
  /** What every territory should show after the write: changed ones their target, the rest as they are. */
  territories: Map<string, { price: Money; manual: true }>;
  /** Territories whose existing subscribers move to the lower price. */
  moved: string[];
  needed: boolean;
}

export function subscriptionAppleIntent(rows: readonly PlanRow[], existing: ExistingSubscribers): SubscriptionAppleIntent {
  const prices: NewSubscriptionPrice[] = [];
  const territories: SubscriptionAppleIntent['territories'] = new Map();
  const moved: string[] = [];
  for (const r of rows) {
    const a = r.apple;
    if (!a) continue;
    if (a.inSync || !a.manualPointId) {
      territories.set(a.territory, { price: a.current, manual: true });
      continue;
    }
    const move = existing === 'lower' && isDecrease(a.current, a.target);
    prices.push({ territory: a.territory, pointId: a.manualPointId, preserveCurrentPrice: !move });
    if (move) moved.push(a.territory);
    territories.set(a.territory, { price: a.target, manual: true });
  }
  return { prices, territories, moved, needed: prices.length > 0 };
}

export interface SubscriptionGoogleIntent {
  /** The subscription to PATCH: the live one with the base plan's out-of-sync regions set to their targets. */
  subscription: PlaySubscription;
  basePlanId: string;
  regions: Map<string, PlayMoney>;
  /** Regions whose existing subscribers are migrated to the lower price. */
  moved: string[];
  needed: boolean;
}

export function subscriptionGoogleIntent(rows: readonly PlanRow[], live: PlaySubscription, basePlanId: string, existing: ExistingSubscribers): SubscriptionGoogleIntent {
  const byRegion = new Map(rows.flatMap((r) => (r.google ? [[r.google.region, r.google] as const] : [])));
  const subscription = structuredClone(live);
  const regions = new Map<string, PlayMoney>();
  const moved: string[] = [];
  let needed = false;
  for (const c of subscription.basePlans.find((b) => b.basePlanId === basePlanId)?.regionalConfigs ?? []) {
    const g = byRegion.get(c.regionCode);
    if (g && !g.inSync) {
      if (existing === 'lower' && isDecrease(fromPlay(c.price), fromPlay(g.target))) moved.push(c.regionCode);
      c.price = g.target;
      needed = true;
    }
    regions.set(c.regionCode, c.price);
  }
  return { subscription, basePlanId, regions, moved, needed };
}

/** Each territory's price after the write against what it should be. Fixed prices match exactly. */
export function verifyFixedApple(territories: SubscriptionAppleIntent['territories'], after: Map<string, { price: Money }>): string[] {
  const missed: string[] = [];
  for (const [territory, want] of territories) {
    const got = after.get(territory);
    if (!got || label(got.price) !== label(want.price)) missed.push(`${territory} App Store: wanted ${label(want.price)}, got ${got ? label(got.price) : 'nothing'}`);
  }
  return missed;
}

export async function writeSubscriptionApple(client: AppleClient, priced: ApplePriced, intent: SubscriptionAppleIntent) {
  if (!intent.needed) return { written: false, missed: [] as string[] };
  await patchSubscriptionPrices(client, priced, intent.prices);
  return { written: true, missed: verifyFixedApple(intent.territories, await readSubscriptionPrices(client, priced)) };
}

/**
 * PATCH the subscription, then (for `lower`) migrate existing subscribers where the price went
 * down, then re-read. A migration that fails after the prices were written is reported on its own
 * (`notMoved`): the prices stand, and applying again won't retry it, since they already match.
 */
export async function writeSubscriptionGoogle(client: PlayClient, intent: SubscriptionGoogleIntent, regionsVersion: string) {
  if (!intent.needed) return { written: false, missed: [] as string[] };
  const { productId } = intent.subscription;
  await patchSubscription(client, intent.subscription, regionsVersion);
  let notMoved: string | undefined;
  if (intent.moved.length) {
    try {
      await migrateBasePlanPrices(client, productId, intent.basePlanId, intent.moved, new Date(), regionsVersion);
    } catch (e) {
      const n = intent.moved.length;
      notMoved = `Google Play didn't move people already subscribed in ${n} region${n === 1 ? '' : 's'} to the lower price (${(e as Error).message}). The new prices are in place for new subscribers. Applying again won't retry the move, since the prices already match: move them in Play Console, on the subscription's base plan.`;
    }
  }
  const { current } = await readBasePlan(client, productId, intent.basePlanId);
  return { written: true, missed: verifyGoogle(intent.regions, current), ...(notMoved ? { notMoved } : {}) };
}

/**
 * Intents that put a subscription back to a snapshot. Restoring changes the price for new
 * subscribers only: nobody already subscribed is moved, whichever way the price goes.
 */
export function restoreSubscriptionIntents(snap: Snapshot, rows: readonly PlanRow[], live: PlaySubscription | undefined) {
  const s = snap.subscription;
  let apple: SubscriptionAppleIntent | undefined;
  if (s?.apple) {
    const old = new Map(s.apple.prices.map((p) => [p.territory, p]));
    const prices: NewSubscriptionPrice[] = [];
    const territories: SubscriptionAppleIntent['territories'] = new Map();
    for (const r of rows) {
      if (!r.apple) continue;
      const was = old.get(r.apple.territory);
      if (was && label(was.price) !== label(r.apple.current)) {
        prices.push({ territory: r.apple.territory, pointId: was.pointId, preserveCurrentPrice: true });
        territories.set(r.apple.territory, { price: was.price, manual: true });
      } else territories.set(r.apple.territory, { price: r.apple.current, manual: true });
    }
    apple = { prices, territories, moved: [], needed: prices.length > 0 };
  }
  let google: SubscriptionGoogleIntent | undefined;
  if (s?.google && live) {
    const old = new Map(s.google.regionalConfigs.map((c) => [c.regionCode, c.price]));
    const subscription = structuredClone(live);
    const regions = new Map<string, PlayMoney>();
    let needed = false;
    for (const c of subscription.basePlans.find((b) => b.basePlanId === s.google?.basePlanId)?.regionalConfigs ?? []) {
      const was = old.get(c.regionCode);
      if (was && label(fromPlay(was)) !== label(fromPlay(c.price))) {
        c.price = was;
        needed = true;
      }
      regions.set(c.regionCode, c.price);
    }
    google = { subscription, basePlanId: s.google.basePlanId, regions, moved: [], needed };
  }
  return { apple, google };
}

/** App Store territories the plan prices from a band or override; a subscription's, for resetting one that leaves every band. */
export const appleBandedTerritories = (rows: readonly PlanRow[]): string[] => rows.flatMap((r) => (r.apple && bandPriced(r, 'App Store') ? [r.apple.territory] : [])).sort();

export function subscriptionWriteSummary(
  rows: readonly PlanRow[],
  built: { apple?: unknown; google?: { subscription: PlaySubscription; basePlan: { basePlanId: string } } },
  existing: ExistingSubscribers,
): WriteSummary {
  const summary: NonNullable<WriteSummary['subscription']> = { existingSubscribers: existing };
  if (built.apple) {
    const i = subscriptionAppleIntent(rows, existing);
    summary.apple = { write: i.needed, changed: i.prices.length, territories: i.territories.size, moved: i.moved.length };
  }
  if (built.google) {
    const i = subscriptionGoogleIntent(rows, built.google.subscription, built.google.basePlan.basePlanId, existing);
    summary.google = { write: i.needed, regions: i.regions.size, changed: rows.filter((r) => r.google && !r.google.inSync).length, moved: i.moved.length };
  }
  return { subscription: summary };
}
