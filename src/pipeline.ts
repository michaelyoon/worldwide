// Read everything a plan needs from the stores, then run the engine on the pinned World Bank data.
// `fetch` is injected, so the same code runs live, recorded, or replayed from a recording.
import { type Band, ladderPrices, resolveBands } from './core/bands.ts';
import type { PricingConfig } from './core/config.ts';
import { type CountryData, parseWorldBank, type WorldBankRaw } from './core/countries.ts';
import type { Money, PlayMoney } from './core/money.ts';
import { CURRENCIES } from './data/currencies.ts';
import { type AppleInput, computePlan, type GoogleInput, type PlanRow } from './core/plan.ts';
import type { Fetch } from './recording.ts';
import { type AppleClient, appleClient } from './stores/apple/client.ts';
import { type ApplePriced, findPriced, type ProductType, readBasePricePoints, readEqualizations, readSchedule } from './stores/apple/schedule.ts';
import { type PlayClient, playClient } from './stores/google/client.ts';
import { convertPrices, type OneTimeProduct, readOneTimeProduct } from './stores/google/onetime.ts';
import { readSubscriptionPrices } from './stores/apple/subscription.ts';
import { type PlayBasePlan, type PlaySubscription, readBasePlan } from './stores/google/subscription.ts';

export interface StoreTargets {
  /** What is priced: an in-app purchase (default) or a paid app. */
  type?: ProductType;
  /** productId is the in-app purchase's; absent for a paid app. */
  apple?: { bundleId: string; productId?: string | undefined; token: () => string };
  /** basePlanId: a subscription's base plan. */
  google?: { packageName: string; productId?: string | undefined; basePlanId?: string | undefined; token: () => Promise<string> };
  /** Play regions this tool banded at the last apply. */
  previouslyBanded?: ReadonlySet<string>;
  /** App Store territories this tool banded at the last apply: a subscription's, whose prices are fixed as Play's are. */
  appleBanded?: ReadonlySet<string>;
  /**
   * Plan (and write) only this store (--store). The other, when configured, is still read for its
   * conversion of the base price, so the data guards and band prices decide exactly as in a full plan.
   */
  only?: 'apple' | 'google';
}

export interface BuiltPlan {
  config: PricingConfig;
  bands: Band[];
  data: CountryData;
  rows: PlanRow[];
  /** Handles `apply` writes through, and the live schedule's base territory (the config's, checked to match). */
  apple?: { client: AppleClient; priced: ApplePriced; baseTerritory: string };
  /** Absent for a paid app: Play has no API for its price, so there is nothing to write through. */
  google?: { client: PlayClient; productId: string; product: OneTimeProduct };
  /**
   * A subscription's live objects, for writing a subscription. Kept apart
   * from `apple` and `google`, whose writes are a schedule POST and a one-time product PATCH.
   */
  subscription?: {
    apple?: { client: AppleClient; priced: ApplePriced };
    google?: { client: PlayClient; subscription: PlaySubscription; basePlan: PlayBasePlan; regionsVersion: string };
  };
}

export async function buildPlan(config: PricingConfig, worldBank: WorldBankRaw, stores: StoreTargets, fetch: Fetch): Promise<BuiltPlan> {
  const { base } = config;
  const type = stores.type ?? 'iap';
  const data = parseWorldBank(worldBank, CURRENCIES);
  const planApple = stores.only !== 'google';
  const planGoogle = stores.only !== 'apple';
  /** Reads for the guard from a store this run doesn't plan; its errors say why it was read at all. */
  const forGuard = async <T>(store: string, f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      const flag = store === 'Google Play' ? 'apple' : 'google';
      throw new Error(
        `reading ${store}'s conversion of the base price, which the exchange-rate guard uses even with --store ${flag} so that decisions match a full plan: ${(e as Error).message}`,
        { cause: e },
      );
    }
  };

  const apple = stores.apple && appleClient(fetch, stores.apple.token);
  const priced = apple && stores.apple && (await findPriced(apple, type, stores.apple.bundleId, stores.apple.productId));
  const basePoints = apple && priced ? await readBasePricePoints(apple, priced, base.territory) : undefined;

  // Apple's base-territory price points are the valid prices when Apple is configured; otherwise a ladder of base-like endings.
  const validPrices = basePoints ? [...basePoints.keys()] : ladderPrices(base.price);
  if (basePoints && !basePoints.has(base.price)) throw new Error(`the base price ${base.price} is not a ${base.territory} price point`);
  const bands = resolveBands(config.method.bands, base.price, validPrices, config.floor);
  const overridePrices = Object.values(config.overrides).filter((p) => p !== 'default');
  for (const p of overridePrices) {
    if (!validPrices.includes(p)) throw new Error(`override price ${p} is not a valid ${base.territory} price point`);
  }
  const prices = [...new Set([...bands.map((b) => b.price), ...overridePrices, base.price])];

  let appleInput: AppleInput | undefined;
  let appleRates: Map<string, { price: Money }> | undefined;
  if (apple && priced && basePoints && !planApple) {
    appleRates = (await forGuard('the App Store', () => readEqualizations(apple, priced, basePoints, [base.price], base))).get(base.price);
  } else if (apple && priced && basePoints && type === 'subscription') {
    // No schedule and no base territory: every territory holds a fixed price of its own.
    appleInput = {
      equalized: await readEqualizations(apple, priced, basePoints, prices, base),
      current: await readSubscriptionPrices(apple, priced),
      fixed: true,
      ...(stores.appleBanded ? { previouslyBanded: stores.appleBanded } : {}),
    };
    appleRates = appleInput.equalized.get(base.price);
  } else if (apple && priced && basePoints) {
    const schedule = await readSchedule(apple, priced);
    // A POST names the base territory, so writing with a different one would quietly move the base
    // that every automatic price follows. Changing it is left to App Store Connect.
    if (schedule.baseTerritory && schedule.baseTerritory !== base.territory) {
      throw new Error(
        `the App Store base territory is ${schedule.baseTerritory} in App Store Connect, but ${base.territory} in the config. ` +
          `Set base.territory (and its currency and price) to match, or change the base in App Store Connect first.`,
      );
    }
    appleInput = { equalized: await readEqualizations(apple, priced, basePoints, prices, base), current: schedule.prices };
    appleRates = appleInput.equalized.get(base.price);
  }

  let googleInput: GoogleInput | undefined;
  let google: BuiltPlan['google'];
  let playSubscription: NonNullable<BuiltPlan['subscription']>['google'];
  let playRates: Map<string, PlayMoney> | undefined;
  if (stores.google && !planGoogle) {
    const g = stores.google;
    playRates = await forGuard('Google Play', async () => {
      const client = playClient(fetch, await g.token(), g.packageName);
      return (await convertPrices(client, base.currency, [base.price])).get(base.price);
    });
  } else if (stores.google && type === 'paid-app') {
    // Play's API can't read or set a paid app's price. Its conversions still give each region's target, to set by hand.
    const client = playClient(fetch, await stores.google.token(), stores.google.packageName);
    googleInput = { converted: await convertPrices(client, base.currency, prices), current: new Map(), byHand: true };
  } else if (stores.google && type === 'subscription') {
    const client = playClient(fetch, await stores.google.token(), stores.google.packageName);
    if (!stores.google.productId || !stores.google.basePlanId) throw new Error('a subscription needs its Play productId and basePlanId');
    const { subscription, basePlan, current } = await readBasePlan(client, stores.google.productId, stores.google.basePlanId);
    let regionsVersion = '';
    const converted = await convertPrices(client, base.currency, prices, (v) => (regionsVersion = v));
    if (!regionsVersion) throw new Error("Play's price conversion named no regions version, which a subscription write needs");
    playSubscription = { client, subscription, basePlan, regionsVersion };
    googleInput = {
      converted,
      current,
      ...(stores.previouslyBanded ? { previouslyBanded: stores.previouslyBanded } : {}),
    };
  } else if (stores.google) {
    const client = playClient(fetch, await stores.google.token(), stores.google.packageName);
    if (!stores.google.productId) throw new Error('an in-app purchase needs its Play productId');
    const { product, current } = await readOneTimeProduct(client, stores.google.productId);
    google = { client, productId: stores.google.productId, product };
    googleInput = {
      converted: await convertPrices(client, base.currency, prices),
      current,
      ...(stores.previouslyBanded ? { previouslyBanded: stores.previouslyBanded } : {}),
    };
  }

  playRates ??= googleInput?.converted.get(base.price);

  const rows = computePlan({
    config,
    bands,
    data,
    ...(appleInput ? { apple: appleInput } : {}),
    ...(googleInput ? { google: googleInput } : {}),
    rates: { ...(playRates ? { google: playRates } : {}), ...(appleRates ? { apple: appleRates } : {}) },
  });
  const subscription: BuiltPlan['subscription'] =
    type === 'subscription'
      ? { ...(apple && priced && planApple ? { apple: { client: apple, priced } } : {}), ...(playSubscription ? { google: playSubscription } : {}) }
      : undefined;
  return {
    config,
    bands,
    data,
    rows,
    ...(apple && priced && planApple && type !== 'subscription' ? { apple: { client: apple, priced, baseTerritory: base.territory } } : {}),
    ...(google ? { google } : {}),
    ...(subscription ? { subscription } : {}),
  };
}
