import type { BandSpec } from './config.ts';
import { canonicalPrice } from './money.ts';

/** A band with its price resolved to a valid base-territory price point (canonical, e.g. "1.49"). */
export interface Band {
  below: number;
  price: string;
}

const cents = (price: string): number => Math.round(Number(price) * 100);

/**
 * Snap `wanted` to the nearest valid price with the same ending (last cent
 * digit) as the base price, ties going down. Plain nearest isn't enough:
 * Apple has round points like $1.00 and $2.00, so 0.2 x $4.99 = $0.998 would
 * become $1.00 instead of $0.99.
 */
export function snapPrice(wanted: number, base: string, validPrices: readonly string[]): string {
  const ending = cents(base) % 10;
  const target = Math.round(wanted * 1000) / 10; // in cents, to 0.1 cent
  let best: string | undefined;
  for (const p of validPrices) {
    const c = cents(p);
    if (c <= 0 || c % 10 !== ending) continue;
    if (best === undefined) {
      best = p;
      continue;
    }
    const d = Math.abs(c - target);
    const bestD = Math.abs(cents(best) - target);
    if (d < bestD || (d === bestD && c < cents(best))) best = p;
  }
  if (best === undefined) throw new Error(`no valid price ending in ${ending} near ${wanted}`);
  return canonicalPrice(best);
}

/** Prices for a store with no fixed price points (Play only): every amount with the base price's ending, up to the base. */
export function ladderPrices(base: string): string[] {
  const top = cents(base);
  const out: string[] = [];
  for (let c = top % 10; c <= top; c += 10) if (c > 0) out.push((c / 100).toFixed(2));
  return out;
}

export function resolveBands(specs: readonly BandSpec[], base: string, validPrices: readonly string[], floor?: string): Band[] {
  let previous = -Infinity;
  return specs.map((spec) => {
    if (!(spec.below > previous)) throw new Error(`bands must be in increasing order of price level (${spec.below})`);
    previous = spec.below;
    const wanted = 'price' in spec ? Number(spec.price) : Number(base) * spec.multiplier;
    let price = snapPrice(wanted, base, validPrices);
    if (floor !== undefined && cents(price) < cents(floor)) {
      const above = validPrices.filter((p) => cents(p) >= cents(floor)).sort((a, b) => cents(a) - cents(b));
      if (!above[0]) throw new Error(`no valid price at or above the floor ${floor}`);
      price = canonicalPrice(above[0]);
    }
    // Cap on the base-currency price, never the displayed local one (Apple's own
    // conversion of $4.99 is USD 5.99 in some territories, tax included).
    if (cents(price) > cents(base)) throw new Error(`band below ${spec.below} resolves to ${price}, above the base price ${base}`);
    return { below: spec.below, price };
  });
}
