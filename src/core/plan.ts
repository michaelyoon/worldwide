// The pricing engine: World Bank data + store conversions + live prices -> per-country targets.
// Pure: no I/O.

import type { Band } from './bands.ts';
import type { PricingConfig } from './config.ts';
import { appleTerritoryToIso3, iso3ToAppleTerritory, type Country, type CountryData, type PriceLevel } from './countries.ts';
import { fromPlay, type Money, type PlayMoney, withinTolerance } from './money.ts';
import { fixedRate, PEGS } from './pegs.ts';

export interface AppleInput {
  /** Apple territory -> price point now in force, and whether it is a manual price. */
  current: Map<string, { pointId: string; price: Money; manual: boolean }>;
  /** Base-territory price ("1.49") -> territory -> Apple's equalized price point. Includes the base territory. */
  equalized: Map<string, Map<string, { pointId: string; price: Money }>>;
  /**
   * Every price is fixed, with no automatic prices following the base: a subscription. Then
   * Apple is priced as Play is: an unbanded territory keeps its price, and one this tool banded
   * that has left every band (`previouslyBanded`) goes back to the base price's equalization.
   */
  fixed?: boolean;
  /** Territories this tool banded at the last apply, for `fixed` prices. */
  previouslyBanded?: ReadonlySet<string>;
}

export interface GoogleInput {
  /** Play region (ISO2) -> price now set. */
  current: Map<string, PlayMoney>;
  /** Base-currency price ("1.49") -> region -> Play's conversion. */
  converted: Map<string, Map<string, PlayMoney>>;
  /** Regions this tool banded at the last apply (from its snapshot). Ones no longer banded are reset to base. */
  previouslyBanded?: ReadonlySet<string>;
  /**
   * A paid app: Play's API can't read or set its price, so `current` is empty and each banded or
   * overridden region gets a price to set by hand in Play Console instead of a GoogleRow.
   */
  byHand?: boolean;
}

export interface PlanInput {
  config: PricingConfig;
  bands: readonly Band[];
  data: CountryData;
  apple?: AppleInput;
  google?: GoogleInput;
  /**
   * Each store's conversion of the base price, for the exchange-rate guard: from every store the
   * config names, including one left out of this run (--store), so the decisions never depend on
   * which stores are written. Defaults to the base-price conversions in `apple` and `google`.
   */
  rates?: { google?: Map<string, PlayMoney>; apple?: Map<string, { price: Money }> };
}

export type GuardProblem =
  | { kind: 'stale'; year: number }
  | { kind: 'implausible'; level: number }
  | { kind: 'fx'; fx: number; store: 'Play' | 'App Store'; currency: string; implied: number };

export type Decision =
  /** rateUnchecked: no store sells in the country's own currency (or one fixed to it), so the exchange-rate guard had nothing to compare. */
  | { status: 'banded'; band: Band; rateUnchecked?: { currency: string; storeCurrencies: string[] } }
  | { status: 'override'; price: string }
  | { status: 'excluded'; income: string }
  | { status: 'skipped'; problem: GuardProblem }
  | { status: 'unbanded' }
  | { status: 'no-data' };

export type Warning =
  | { kind: 'play-reset'; from: Money; to: Money }
  | { kind: 'play-underpriced'; price: Money; base: Money; share: number }
  /** The same two for an Apple subscription, whose prices are fixed as Play's are. */
  | { kind: 'apple-reset'; from: Money; to: Money }
  | { kind: 'apple-underpriced'; price: Money; base: Money; share: number }
  /**
   * A country this tool banded that now fails a data guard keeps the price it has: the
   * guards exist to stop bad data underpricing a country, not to raise one already priced.
   */
  | { kind: 'guard-hold'; store: 'App Store' | 'Play'; price: Money };

export interface AppleRow {
  territory: string;
  current: Money;
  currentPointId: string;
  currentManual: boolean;
  target: Money;
  /** Price point to set manually; absent when the territory follows automatic equalization. */
  manualPointId?: string;
  inSync: boolean;
}

export interface GoogleRow {
  region: string;
  current: PlayMoney;
  target: PlayMoney;
  inSync: boolean;
}

export interface PlanRow {
  /** ISO3 when the country is known, else the store's own code. */
  key: string;
  name: string;
  country?: Country;
  level?: PriceLevel;
  decision: Decision;
  /** For a country with an override: what the bands alone would decide. */
  withoutOverride?: Decision;
  apple?: AppleRow;
  google?: GoogleRow;
  /** A paid app's Play price for this region, to set by hand in Play Console (no API). */
  playByHand?: { region: string; target: PlayMoney };
  warnings: Warning[];
}

export function guardReason(p: GuardProblem): string {
  switch (p.kind) {
    case 'stale':
      return `data from ${p.year}`;
    case 'implausible':
      return `implausible level ${p.level.toFixed(2)}`;
    case 'fx':
      return `World Bank exchange rate ${p.fx.toFixed(2)} vs ${p.store}'s ${p.currency} ${p.implied.toFixed(2)}`;
  }
}

export function computePlan(input: PlanInput): PlanRow[] {
  const { config, bands, data, apple, google } = input;
  const { method, base } = config;
  const rows = new Map<string, PlanRow>();
  const g = method.guards;
  const pegs = { ...PEGS, XOF: { anchor: 'EUR', perAnchor: g.cfaPerEur }, XAF: { anchor: 'EUR', perAnchor: g.cfaPerEur } };
  const playRates = input.rates ? input.rates.google : google?.converted.get(base.price);
  const appleRates = input.rates ? input.rates.apple : apple?.equalized.get(base.price);

  /** The stores' own conversions of the base price, Play first as in the script. */
  const baseConversions = (country: Country): { store: 'Play' | 'App Store'; price: Money }[] => {
    const play = playRates?.get(country.iso2);
    const point = appleRates?.get(iso3ToAppleTerritory(country.iso3));
    return [...(play ? [{ store: 'Play' as const, price: fromPlay(play) }] : []), ...(point ? [{ store: 'App Store' as const, price: point.price }] : [])];
  };

  type Guarded = { problem: GuardProblem } | { unchecked: { currency: string; storeCurrencies: string[] } } | null;

  /**
   * The data guards. The exchange-rate one compares the World Bank's rate with the one implied by a
   * store's conversion of the base price. Only a conversion in the country's own currency, or one
   * fixed to it, says anything about the World Bank's rate; the first such store decides. When none
   * is, the rate goes unchecked and the country is banded, as before, with that noted.
   */
  const guard = (country: Country, level: PriceLevel): Guarded => {
    if (level.year < g.minDataYear) return { problem: { kind: 'stale', year: level.year } };
    if (level.level < g.minPlausibleLevel) return { problem: { kind: 'implausible', level: level.level } };
    const convs = baseConversions(country);
    const [lo, hi] = g.fxAgreement;
    for (const conv of convs) {
      let rates: number[];
      if (country.currency) {
        // World Bank rate (own currency per USD) in the store's currency, when the two are fixed.
        const k = fixedRate(country.currency, conv.price.currency, pegs);
        if (k === undefined) continue;
        rates = [level.fx * k];
      } else {
        // Currency unknown: assume a store price not in the base currency is in the country's own, or a CFA franc in euros.
        if (conv.price.currency === base.currency) continue;
        rates = conv.price.currency === 'EUR' ? [level.fx, level.fx / g.cfaPerEur] : [level.fx];
      }
      const implied = conv.price.amount / Number(base.price);
      if (rates.some((r) => r / implied >= lo && r / implied <= hi)) return null;
      return { problem: { kind: 'fx', fx: level.fx, store: conv.store, currency: conv.price.currency, implied } };
    }
    if (!country.currency || !convs.length) return null;
    return { unchecked: { currency: country.currency, storeCurrencies: [...new Set(convs.map((c) => c.price.currency))] } };
  };

  const decide = (country: Country | undefined, level: PriceLevel | undefined): Decision => {
    const override = country && config.overrides[country.iso3];
    if (override && override !== 'default') return { status: 'override', price: override };
    if (override === 'default') return { status: 'unbanded' };
    return decideByBands(country, level);
  };

  /** The decision without any override: bands, guards and the income gate. */
  const decideByBands = (country: Country | undefined, level: PriceLevel | undefined): Decision => {
    if (!country || !level) return { status: 'no-data' };
    const band = bands.find((b) => level.level < b.below);
    if (!band) return { status: 'unbanded' };
    // Guards run before the income gate, as in the script: a high-income country with broken data is listed as skipped.
    const guarded = guard(country, level);
    if (guarded && 'problem' in guarded) return { status: 'skipped', problem: guarded.problem };
    if (country.income !== null && method.excludedIncome.includes(country.income)) return { status: 'excluded', income: country.income };
    return { status: 'banded', band, ...(guarded ? { rateUnchecked: guarded.unchecked } : {}) };
  };

  const row = (country: Country | undefined, storeCode: string): PlanRow => {
    const key = country?.iso3 ?? storeCode;
    let r = rows.get(key);
    if (!r) {
      const level = country && data.levels.get(country.iso3);
      r = { key, name: country?.name ?? storeCode, decision: decide(country, level), warnings: [] };
      if (country && config.overrides[country.iso3] !== undefined) r.withoutOverride = decideByBands(country, level);
      if (country) r.country = country;
      if (level) r.level = level;
      rows.set(key, r);
    }
    return r;
  };

  const bandPrice = (d: Decision): string | undefined =>
    d.status === 'banded' ? d.band.price : d.status === 'override' ? d.price : undefined;

  if (apple) {
    const baseEq = apple.equalized.get(base.price);
    if (!baseEq) throw new Error(`no App Store equalizations for the base price ${base.price}`);
    for (const [territory, now] of apple.current) {
      const r = row(data.byIso3.get(appleTerritoryToIso3(territory)), territory);
      const price = territory === base.territory ? base.price : bandPrice(r.decision);
      if (apple.fixed) {
        r.apple = fixedAppleRow(territory, now, price, r);
        continue;
      }
      let next = price !== undefined ? apple.equalized.get(price)?.get(territory) : baseEq.get(territory);
      let manual = price !== undefined && next !== undefined;
      // A manual price is one a band (or someone, by hand) set. When a data guard now skips the
      // country, it keeps that price instead of going back up to the automatic one.
      if (price === undefined && now.manual && r.decision.status === 'skipped') {
        next = { pointId: now.pointId, price: now.price };
        manual = true;
        r.warnings.push({ kind: 'guard-hold', store: 'App Store', price: now.price });
      }
      const target = next?.price ?? now.price;
      // Back to automatic at a higher price: the country left its band, so its price goes up.
      if (now.manual && !manual && target.amount > now.price.amount) r.warnings.push({ kind: 'apple-reset', from: now.price, to: target });
      r.apple = {
        territory,
        current: now.price,
        currentPointId: now.pointId,
        currentManual: now.manual,
        target,
        ...(manual && next ? { manualPointId: next.pointId } : {}),
        inSync: now.manual === manual && withinTolerance(now.price, target, method.tolerance),
      };
    }
  }

  /**
   * A fixed Apple price (a subscription): banded or overridden territories get their band's
   * equalization; the rest keep their price, except one this tool banded, which goes back to the
   * base equalization with a warning, as on Play.
   */
  function fixedAppleRow(territory: string, now: { pointId: string; price: Money }, price: string | undefined, r: PlanRow): AppleRow {
    const baseHere = apple?.equalized.get(base.price)?.get(territory);
    let next = price !== undefined ? apple?.equalized.get(price)?.get(territory) : undefined;
    if (!next && baseHere && price === undefined) {
      if (apple?.previouslyBanded?.has(territory)) {
        if (r.decision.status === 'skipped') r.warnings.push({ kind: 'guard-hold', store: 'App Store', price: now.price });
        else {
          next = baseHere;
          r.warnings.push({ kind: 'apple-reset', from: now.price, to: baseHere.price });
        }
      } else if (now.price.amount < baseHere.price.amount * method.playUnderpricedShare) {
        r.warnings.push({ kind: 'apple-underpriced', price: now.price, base: baseHere.price, share: method.playUnderpricedShare });
      }
    }
    const target = next ?? { pointId: now.pointId, price: now.price };
    return {
      territory,
      current: now.price,
      currentPointId: now.pointId,
      currentManual: true,
      target: target.price,
      manualPointId: target.pointId,
      inSync: withinTolerance(now.price, target.price, method.tolerance),
    };
  }

  if (google) {
    const baseConv = google.converted.get(base.price);
    if (!baseConv) throw new Error(`no Play conversion for the base price ${base.price}`);
    for (const [region, now] of google.current) {
      const r = row(data.byIso2.get(region), region);
      const price = bandPrice(r.decision);
      const banded = price !== undefined ? google.converted.get(price)?.get(region) : undefined;
      const baseHere = baseConv.get(region);
      let target = banded ?? now;
      if (!banded && baseHere) {
        if (google.previouslyBanded?.has(region)) {
          if (r.decision.status === 'skipped') r.warnings.push({ kind: 'guard-hold', store: 'Play', price: fromPlay(now) });
          else {
            target = baseHere;
            r.warnings.push({ kind: 'play-reset', from: fromPlay(now), to: fromPlay(baseHere) });
          }
        } else if (fromPlay(now).amount < fromPlay(baseHere).amount * method.playUnderpricedShare) {
          r.warnings.push({ kind: 'play-underpriced', price: fromPlay(now), base: fromPlay(baseHere), share: method.playUnderpricedShare });
        }
      }
      r.google = { region, current: now, target, inSync: withinTolerance(fromPlay(now), fromPlay(target), method.tolerance) };
    }
    if (google.byHand) {
      for (const region of baseConv.keys()) {
        const r = row(data.byIso2.get(region), region);
        const price = bandPrice(r.decision);
        const target = price !== undefined ? google.converted.get(price)?.get(region) : undefined;
        if (target) r.playByHand = { region, target };
      }
    }
  }

  return [...rows.values()].sort((a, b) => (a.level?.level ?? 9) - (b.level?.level ?? 9));
}

