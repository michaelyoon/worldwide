// The pricing method, as the engine sees it. Loading it from YAML comes later.

/** A band applies to countries whose price level is below `below`. */
export type BandSpec = { below: number; multiplier: number } | { below: number; price: string };

export interface Guards {
  /** Skip a country whose World Bank data is older than this year. */
  minDataYear: number;
  /** Skip a country whose price level is below this (broken data, e.g. a dollarized economy). */
  minPlausibleLevel: number;
  /** Allowed range of World Bank exchange rate / rate implied by the store's own conversion of the base price. */
  fxAgreement: [number, number];
  /** CFA francs per euro (fixed peg). Play prices most CFA countries in euros. */
  cfaPerEur: number;
}

export interface PricingMethod {
  bands: BandSpec[];
  /** World Bank income groups never banded, whatever their price level. */
  excludedIncome: string[];
  guards: Guards;
  /** Flag an unbanded Play region priced below this share of the base conversion. */
  playUnderpricedShare: number;
  /** A live price within this share of its target counts as in sync (0.1 = ±10%). */
  tolerance: number;
}

export interface Base {
  /** Apple base territory (ISO3). */
  territory: string;
  currency: string;
  /** Base price as a decimal string, e.g. "4.99". */
  price: string;
}

export interface PricingConfig {
  base: Base;
  method: PricingMethod;
  /** ISO3 -> base-currency price, or "default" to leave the country at the store default. Always wins. */
  overrides: Record<string, string>;
  /** Never set a band price below this (base currency). */
  floor?: string;
}

/**
 * The default method: the bands of the first app priced this way, as multipliers of
 * the base price. On a $4.99 base they snap to exactly $0.99 / $1.49 / $1.99 / $2.49.
 */
export const DEFAULT_METHOD: PricingMethod = {
  bands: [
    { below: 0.2, multiplier: 0.2 },
    { below: 0.3, multiplier: 0.3 },
    { below: 0.45, multiplier: 0.4 },
    { below: 0.6, multiplier: 0.5 },
  ],
  excludedIncome: ['High income'],
  guards: { minDataYear: 2021, minPlausibleLevel: 0.08, fxAgreement: [0.65, 1.4], cfaPerEur: 655.957 },
  playUnderpricedShare: 0.8,
  tolerance: 0.1,
};
