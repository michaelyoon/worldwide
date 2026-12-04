// The config file, one per app (pricing.yaml in the app's repo). Validated strictly: a mistyped key is an error.
import { z } from 'zod';
import { canonicalPrice } from '../core/money.ts';

/** A base-currency price, written as 4.99 or "4.99". */
const price = z.union([z.string(), z.number()]).transform((v, ctx) => {
  try {
    return canonicalPrice(v);
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: (e as Error).message });
    return z.NEVER;
  }
});

const iso3 = z.string().regex(/^[A-Z]{3}$/, 'an ISO 3166 alpha-3 code such as IND');
const currency = z.string().regex(/^[A-Z]{3}$/, 'an ISO 4217 code such as USD');

const band = z.union([
  z.strictObject({ below: z.number().positive(), multiplier: z.number().positive().max(1) }),
  z.strictObject({ below: z.number().positive(), price }),
]);

const method = z.strictObject({
  bands: z.array(band).min(1).optional(),
  excludedIncome: z.array(z.string()).optional(),
  guards: z
    .strictObject({
      minDataYear: z.number().int(),
      minPlausibleLevel: z.number().nonnegative(),
      fxAgreement: z.tuple([z.number().positive(), z.number().positive()]),
      cfaPerEur: z.number().positive(),
    })
    .partial()
    .optional(),
  playUnderpricedShare: z.number().min(0).max(1).optional(),
});

const product = z
  .strictObject({
  /** Local name, used with --product and in recordings and snapshots. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  /**
   * iap: a non-consumable in-app purchase (Play: one-time product). paid-app: the app's own price.
   * subscription: an auto-renewable subscription (Play: one base plan of it).
   */
  type: z.enum(['iap', 'paid-app', 'subscription']).default('iap'),
  /**
   * A subscription only, and required for one: whether a lower price also moves people already
   * subscribed (lower) or only applies to new subscribers (keep). A higher price never moves them.
   */
  existingSubscribers: z.enum(['keep', 'lower']).optional(),
  base: z.strictObject({ territory: iso3.default('USA'), currency: currency.default('USD'), price }),
  /** productId is the in-app purchase's; a paid app has none. */
  apple: z.strictObject({ bundleId: z.string().min(1), productId: z.string().min(1).optional() }).optional(),
  /** basePlanId: a subscription's base plan on Play (one billing period); a subscription needs it. */
  google: z.strictObject({ packageName: z.string().min(1), productId: z.string().min(1).optional(), basePlanId: z.string().min(1).optional() }).optional(),
  /** ISO3 -> base-currency price, or "default" to leave the country at the store default. Always wins. */
  overrides: z
    .record(iso3, z.union([z.literal('default'), price]), {
      error: (iss) => (iss.code === 'invalid_key' ? 'override keys are ISO 3166 alpha-3 country codes, such as IND' : undefined),
    })
    .default({}),
  /** Never set a band price below this (base currency). */
  floor: price.optional(),
  })
  .superRefine((p, ctx) => {
    for (const store of ['apple', 'google'] as const) {
      const s = p[store];
      if (!s) continue;
      if (p.type === 'iap' && !s.productId) ctx.addIssue({ code: 'custom', path: [store, 'productId'], message: 'an in-app purchase needs its productId' });
      if (p.type === 'subscription' && !s.productId) ctx.addIssue({ code: 'custom', path: [store, 'productId'], message: 'a subscription needs its productId' });
      if (p.type === 'paid-app' && s.productId)
        ctx.addIssue({ code: 'custom', path: [store, 'productId'], message: 'a paid app has no productId (the app itself is priced); remove it' });
    }
    if (p.google?.basePlanId && p.type !== 'subscription')
      ctx.addIssue({ code: 'custom', path: ['google', 'basePlanId'], message: 'only a subscription has a base plan; remove basePlanId' });
    if (p.type === 'subscription' && p.google && !p.google.basePlanId)
      ctx.addIssue({ code: 'custom', path: ['google', 'basePlanId'], message: "a subscription needs the Play base plan to price (its basePlanId, such as monthly)" });
    if (p.type === 'subscription' && !p.existingSubscribers)
      ctx.addIssue({
        code: 'custom',
        path: ['existingSubscribers'],
        message: 'a subscription needs existingSubscribers: keep (a new price is for new subscribers only) or lower (a lower price also moves people already subscribed)',
      });
    if (p.existingSubscribers && p.type !== 'subscription')
      ctx.addIssue({ code: 'custom', path: ['existingSubscribers'], message: 'only a subscription has existing subscribers; remove existingSubscribers' });
    if (Number(p.base.price) <= 0) ctx.addIssue({ code: 'custom', path: ['base', 'price'], message: 'the base price must be above zero' });
    // The engine still assumes a US dollar base: price levels are relative to the US, the
    // exchange-rate guard compares with World Bank rates per dollar, and band prices snap to
    // two-decimal amounts. Another base would be accepted and priced wrongly, so it is refused.
    if (p.base.currency !== 'USD' || p.base.territory !== 'USA')
      ctx.addIssue({ code: 'custom', path: ['base'], message: 'only a US dollar base is supported for now (territory: USA, currency: USD); other base currencies are planned' });
  });

const credentials = z.strictObject({
  apple: z
    .union([
      /** A JSON file with `key` (the .p8 contents), `key_id` and `issuer_id`. */
      z.strictObject({ keyFile: z.string() }),
      z.strictObject({ p8File: z.string(), keyId: z.string(), issuerId: z.string() }),
    ])
    .optional(),
  google: z
    .strictObject({
      /** Service-account JSON file. */
      serviceAccountFile: z.string().optional(),
      /** Name of an env var holding the service-account JSON, base64-encoded (suits CI). */
      serviceAccountEnv: z.string().optional(),
    })
    .optional(),
});

export const configSchema = z.strictObject({
  /** Short name for the app, used to file recordings, snapshots and state. Stays fixed: renaming it would cut the app off from its history. */
  app: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  /** The app's name as people know it, such as Example App. Shown in place of `app` where there is room; optional. */
  name: z.string().trim().min(1).max(100).optional(),
  products: z.array(product).min(1),
  /** A live price within this share of its target counts as in sync (0.1 = ±10%). */
  tolerance: z.number().min(0).max(1).default(0.1),
  method: method.default({}),
  credentials: credentials.default({}),
  /** Purge recordings older than this at the start of each run, e.g. "90d", "12w", "6m". Off when absent. */
  retention: z.string().regex(/^\d+[dwm]$/).optional(),
});

export type ConfigFile = z.output<typeof configSchema>;
export type ProductConfig = ConfigFile['products'][number];
