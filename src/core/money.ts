/** A price in some currency, as a store reports it (tax included). */
export interface Money {
  currency: string;
  amount: number;
}

/** Google's money shape: whole units as a string plus nanos (1e-9 units). */
export interface PlayMoney {
  currencyCode: string;
  units?: string;
  nanos?: number;
}

export const fromPlay = (p: PlayMoney): Money => ({
  currency: p.currencyCode,
  amount: Number(p.units ?? 0) + (p.nanos ?? 0) / 1e9,
});

/** "INR 149", "USD 1.99", "MYR 9.9": the same text the reference script prints. */
export const label = (m: Money): string => `${m.currency} ${Number(m.amount.toFixed(2))}`;

/** A price as a store shows it: "USD 0.49", "JPY 600", "MYR 9.90" (label drops the trailing zero). */
export function shown(m: Money): string {
  const a = Number(m.amount.toFixed(2));
  return `${m.currency} ${Number.isInteger(a) ? a : a.toFixed(2)}`;
}

/** A price as the canonical two-decimal string used as a key everywhere: 4.99, "4.99", "4.990" -> "4.99"; "1.0" -> "1.00". */
export function canonicalPrice(price: string | number): string {
  const s = String(price).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a price: ${JSON.stringify(price)}`);
  const n = Number(s);
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw new Error(`price ${s} has more than two decimals`);
  return n.toFixed(2);
}

/** "4.99" -> { units: "4", nanos: 990000000 }, without going through a float. */
export function decimalToUnitsNanos(price: string): { units: string; nanos: number } {
  const [whole = '0', fraction = ''] = price.split('.');
  return { units: String(Number(whole)), nanos: Number(fraction.padEnd(9, '0').slice(0, 9)) };
}

/** True when `live` is within `tolerance` (0.1 = ±10%) of `target`, in the same currency. */
export function withinTolerance(live: Money, target: Money, tolerance: number): boolean {
  if (live.currency !== target.currency) return false;
  if (target.amount === 0) return live.amount === 0;
  return Math.abs(live.amount / target.amount - 1) <= tolerance + 1e-9;
}
