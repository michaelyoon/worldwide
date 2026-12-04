import { describe, expect, test } from 'bun:test';
import { ladderPrices, resolveBands, snapPrice } from '../src/core/bands.ts';
import { DEFAULT_METHOD, type PricingConfig } from '../src/core/config.ts';
import { parseWorldBank, type WbCountry, type WbIndicatorRow } from '../src/core/countries.ts';
import { decimalToUnitsNanos, withinTolerance } from '../src/core/money.ts';
import { computePlan, guardReason, type PlanInput } from '../src/core/plan.ts';
import { warningText } from '../src/core/describe.ts';
import { appleBandedTerritories, playBandedRegions } from '../src/apply.ts';

// Apple's US price points around the bands, including the round ones ($1.00, $2.00) that break plain nearest-snapping.
const APPLE_POINTS = ['0.89', '0.9', '0.95', '0.99', '1.0', '1.09', '1.39', '1.49', '1.59', '1.9', '1.95', '1.99', '2.0', '2.09', '2.39', '2.49', '2.5', '2.59', '4.99', '5.0'];

describe('bands', () => {
  test('the default multipliers on $4.99 snap to $0.99 / $1.49 / $1.99 / $2.49', () => {
    expect(resolveBands(DEFAULT_METHOD.bands, '4.99', APPLE_POINTS).map((b) => b.price)).toEqual(['0.99', '1.49', '1.99', '2.49']);
  });

  test('a Play-only ladder gives the same prices', () => {
    expect(resolveBands(DEFAULT_METHOD.bands, '4.99', ladderPrices('4.99')).map((b) => b.price)).toEqual(['0.99', '1.49', '1.99', '2.49']);
  });

  test('snapping keeps the base price ending, ties going down', () => {
    expect(snapPrice(0.998, '4.99', APPLE_POINTS)).toBe('0.99'); // not $1.00
    expect(snapPrice(1.996, '4.99', APPLE_POINTS)).toBe('1.99'); // not $2.00
    expect(snapPrice(1.54, '4.99', APPLE_POINTS)).toBe('1.49'); // equidistant from 1.49 and 1.59
    expect(snapPrice(2.2, '5.0', APPLE_POINTS)).toBe('2.00'); // a base ending in 0 keeps round prices
  });

  test('a band above the base price is an error (the cap applies to the base-currency price)', () => {
    expect(() => resolveBands([{ below: 0.5, price: '6.0' }], '4.99', [...APPLE_POINTS, '5.99'])).toThrow(/above the base price/);
  });

  test('the floor raises a band to the lowest valid price at or above it', () => {
    expect(resolveBands([{ below: 0.2, multiplier: 0.2 }], '4.99', APPLE_POINTS, '1.00')[0]?.price).toBe('1.00');
  });

  test('bands must be in increasing order of price level', () => {
    expect(() => resolveBands([{ below: 0.3, multiplier: 0.3 }, { below: 0.2, multiplier: 0.2 }], '4.99', APPLE_POINTS)).toThrow();
  });
});

describe('money', () => {
  test('decimal strings convert to units and nanos exactly', () => {
    expect(decimalToUnitsNanos('0.99')).toEqual({ units: '0', nanos: 990000000 });
    expect(decimalToUnitsNanos('1.5')).toEqual({ units: '1', nanos: 500000000 });
    expect(decimalToUnitsNanos('4')).toEqual({ units: '4', nanos: 0 });
  });

  test('tolerance: India INR 170 at ±10%', () => {
    const target = { currency: 'INR', amount: 170 };
    expect(withinTolerance({ currency: 'INR', amount: 160 }, target, 0.1)).toBe(true);
    expect(withinTolerance({ currency: 'INR', amount: 185 }, target, 0.1)).toBe(true);
    expect(withinTolerance({ currency: 'INR', amount: 150 }, target, 0.1)).toBe(false);
    expect(withinTolerance({ currency: 'INR', amount: 550 }, target, 0.1)).toBe(false);
    expect(withinTolerance({ currency: 'USD', amount: 170 }, target, 0.1)).toBe(false);
  });
});

// ---- engine ----

interface C {
  iso3: string;
  iso2: string;
  name: string;
  income: string;
  ppp?: number;
  fx?: number;
  year?: number;
}

function worldBank(countries: C[], currencies?: Record<string, string[]>) {
  const wb: WbCountry[] = countries.map((c) => ({ id: c.iso3, iso2Code: c.iso2, name: c.name, incomeLevel: { id: 'X', value: c.income } }));
  wb.push({ id: 'WLD', iso2Code: '1W', name: 'World', incomeLevel: { id: 'NA', value: 'Aggregates' } });
  const row = (c: C, value: number | undefined): WbIndicatorRow => ({ countryiso3code: c.iso3, date: String(c.year ?? 2024), value: value ?? null });
  return parseWorldBank({ countries: wb, ppp: countries.map((c) => row(c, c.ppp)), fx: countries.map((c) => row(c, c.fx)) }, currencies);
}

const CONFIG: PricingConfig = { base: { territory: 'USA', currency: 'USD', price: '4.99' }, method: DEFAULT_METHOD, overrides: {} };
const BANDS = resolveBands(DEFAULT_METHOD.bands, '4.99', APPLE_POINTS);
const play = (currencyCode: string, amount: number) => ({ currencyCode, units: String(Math.floor(amount)), nanos: Math.round((amount % 1) * 1e9) });

const COUNTRIES: C[] = [
  { iso3: 'USA', iso2: 'US', name: 'United States', income: 'High income', ppp: 1, fx: 1 },
  { iso3: 'IND', iso2: 'IN', name: 'India', income: 'Lower middle income', ppp: 20, fx: 87 }, // 0.23
  { iso3: 'POL', iso2: 'PL', name: 'Poland', income: 'High income', ppp: 1.9, fx: 3.65 }, // 0.52
  { iso3: 'BGR', iso2: 'BG', name: 'Bulgaria', income: 'High income', ppp: 0.8, fx: 1.74 }, // 0.46, fx mismatch with EUR
  { iso3: 'SEN', iso2: 'SN', name: 'Senegal', income: 'Lower middle income', ppp: 230, fx: 600 }, // 0.38, CFA priced in EUR
  { iso3: 'VEN', iso2: 'VE', name: 'Venezuela, RB', income: 'Not classified', ppp: 1, fx: 4, year: 2011 },
  { iso3: 'LBR', iso2: 'LR', name: 'Liberia', income: 'Low income', ppp: 0.4, fx: 190 },
  { iso3: 'GIB', iso2: 'GI', name: 'Gibraltar', income: 'High income' }, // no indicators
];

function input(over: Partial<PlanInput> = {}): PlanInput {
  const conv = (price: string) => {
    const usd = Number(price);
    return new Map([
      ['US', play('USD', usd)],
      ['IN', play('INR', Math.round(usd * 110))],
      ['PL', play('PLN', usd * 4.4)],
      ['BG', play('EUR', usd * 0.9)],
      ['SN', play('EUR', usd * 0.95)],
      ['VE', play('USD', usd)],
      ['LR', play('USD', usd)],
      ['GI', play('GBP', usd * 0.8)],
    ]);
  };
  return {
    config: CONFIG,
    bands: BANDS,
    data: worldBank(COUNTRIES),
    google: {
      current: conv('4.99'),
      converted: new Map(['0.99', '1.49', '1.99', '2.49', '4.99'].map((p) => [p, conv(p)])),
    },
    ...over,
  };
}

const byName = (rows: ReturnType<typeof computePlan>) => new Map(rows.map((r) => [r.name, r]));

describe('engine', () => {
  test('decisions: band, income gate, guards and no data', () => {
    const rows = byName(computePlan(input()));
    expect(rows.get('India')?.decision).toEqual({ status: 'banded', band: { below: 0.3, price: '1.49' } });
    expect(rows.get('Poland')?.decision).toEqual({ status: 'excluded', income: 'High income' });
    expect(rows.get('United States')?.decision).toEqual({ status: 'unbanded' });
    expect(rows.get('Gibraltar')?.decision).toEqual({ status: 'no-data' });
    const reason = (name: string) => {
      const d = rows.get(name)?.decision;
      return d?.status === 'skipped' ? guardReason(d.problem) : d?.status;
    };
    expect(reason('Venezuela, RB')).toBe('data from 2011');
    expect(reason('Liberia')).toBe('implausible level 0.00');
    // Guards run before the income gate: Bulgaria is high income but listed as a data problem.
    expect(reason('Bulgaria')).toBe("World Bank exchange rate 1.74 vs Play's EUR 0.90");
  });

  test('a CFA franc rate is checked through the euro peg', () => {
    expect(byName(computePlan(input())).get('Senegal')?.decision.status).toBe('banded');
  });

  test('banded Play regions get Play’s conversion of the band price; unbanded ones keep their price', () => {
    const rows = byName(computePlan(input()));
    expect(rows.get('India')?.google?.target).toEqual(play('INR', 164));
    expect(rows.get('India')?.google?.inSync).toBe(false);
    expect(rows.get('Poland')?.google?.target).toEqual(rows.get('Poland')?.google?.current);
  });

  test('a Play region the tool banded before and no longer bands is reset to base, with a warning', () => {
    const base = input();
    const current = new Map(base.google?.current);
    current.set('PL', play('PLN', 9.99));
    const rows = byName(computePlan(input({ google: { ...base.google!, current, previouslyBanded: new Set(['PL']) } })));
    const poland = rows.get('Poland');
    expect(poland?.google?.target).toEqual(play('PLN', 4.99 * 4.4));
    expect(poland?.warnings.map((w) => w.kind)).toEqual(['play-reset']);
  });

  test('an underpriced unbanded Play region the tool did not band is left alone and flagged', () => {
    const base = input();
    const current = new Map(base.google?.current);
    current.set('PL', play('PLN', 9.99));
    const poland = byName(computePlan(input({ google: { ...base.google!, current } }))).get('Poland');
    expect(poland?.google?.target).toEqual(play('PLN', 9.99));
    expect(poland?.warnings.map((w) => w.kind)).toEqual(['play-underpriced']);
  });

  test('overrides win over bands and the income gate', () => {
    const rows = byName(computePlan(input({ config: { ...CONFIG, overrides: { POL: '2.49', IND: 'default' } } })));
    expect(rows.get('Poland')?.decision).toEqual({ status: 'override', price: '2.49' });
    expect(rows.get('India')?.decision).toEqual({ status: 'unbanded' });
  });

  test('Apple: banded territories get a manual price point, others follow automatic equalization', () => {
    const eq = (price: string, inr: number) =>
      new Map([
        ['IND', { pointId: `IND-${price}`, price: { currency: 'INR', amount: inr } }],
        ['POL', { pointId: `POL-${price}`, price: { currency: 'PLN', amount: 22.99 } }],
        ['USA', { pointId: `USA-${price}`, price: { currency: 'USD', amount: Number(price) } }],
      ]);
    const apple = {
      current: new Map([
        ['IND', { pointId: 'IND-1.49', price: { currency: 'INR', amount: 149 }, manual: true }],
        ['POL', { pointId: 'POL-4.99', price: { currency: 'PLN', amount: 22.99 }, manual: false }],
        ['USA', { pointId: 'USA-4.99', price: { currency: 'USD', amount: 4.99 }, manual: true }],
      ]),
      equalized: new Map([
        ['1.49', eq('1.49', 149)],
        ['4.99', eq('4.99', 499)],
      ]),
    };
    const rows = byName(computePlan({ ...input(), apple }));
    expect(rows.get('India')?.apple).toMatchObject({ manualPointId: 'IND-1.49', inSync: true });
    expect(rows.get('Poland')?.apple?.manualPointId).toBeUndefined();
    expect(rows.get('Poland')?.apple?.inSync).toBe(true);
    expect(rows.get('United States')?.apple?.manualPointId).toBe('USA-4.99');
  });

  describe('Apple subscriptions: every price fixed, as on Play', () => {
    const eq = (price: string, inr: number, pln: number) =>
      new Map([
        ['IND', { pointId: `IND-${price}`, price: { currency: 'INR', amount: inr } }],
        ['POL', { pointId: `POL-${price}`, price: { currency: 'PLN', amount: pln } }],
        ['USA', { pointId: `USA-${price}`, price: { currency: 'USD', amount: Number(price) } }],
      ]);
    const equalized = new Map([
      ['1.49', eq('1.49', 149, 6.99)],
      ['4.99', eq('4.99', 499, 22.99)],
    ]);
    const fixed = (pln: number, previouslyBanded?: Set<string>) => ({
      current: new Map([
        // As set when the subscription was created: Apple's equalization of $4.99 everywhere.
        ['IND', { pointId: 'IND-4.99', price: { currency: 'INR', amount: 499 }, manual: true }],
        ['POL', { pointId: `POL-${pln}`, price: { currency: 'PLN', amount: pln }, manual: true }],
        ['USA', { pointId: 'USA-4.99', price: { currency: 'USD', amount: 4.99 }, manual: true }],
      ]),
      equalized,
      fixed: true,
      ...(previouslyBanded ? { previouslyBanded } : {}),
    });

    test('a banded territory gets its band equalization; an unbanded one keeps its price, never reverting to automatic', () => {
      const rows = byName(computePlan({ ...input(), apple: fixed(22.99) }));
      expect(rows.get('India')?.apple).toMatchObject({ target: { currency: 'INR', amount: 149 }, manualPointId: 'IND-1.49', inSync: false });
      expect(rows.get('Poland')?.apple).toMatchObject({ target: { currency: 'PLN', amount: 22.99 }, manualPointId: 'POL-22.99', currentManual: true, inSync: true });
      expect(rows.get('United States')?.apple).toMatchObject({ manualPointId: 'USA-4.99', inSync: true });
      expect([...rows.values()].flatMap((r) => r.warnings)).toEqual([]);
    });

    test('a territory the tool banded and no longer bands goes back to the base equalization, with a warning', () => {
      const poland = byName(computePlan({ ...input(), apple: fixed(6.99, new Set(['POL'])) })).get('Poland');
      expect(poland?.apple).toMatchObject({ target: { currency: 'PLN', amount: 22.99 }, manualPointId: 'POL-4.99', inSync: false });
      expect(poland?.warnings.map((w) => w.kind)).toEqual(['apple-reset']);
    });

    test('an underpriced territory the tool did not band is left alone and flagged', () => {
      const poland = byName(computePlan({ ...input(), apple: fixed(6.99) })).get('Poland');
      expect(poland?.apple).toMatchObject({ target: { currency: 'PLN', amount: 6.99 }, inSync: true });
      expect(poland?.warnings.map((w) => w.kind)).toEqual(['apple-underpriced']);
    });
  });
});

describe('a country the tool banded that a data guard now skips keeps its price', () => {
  // Bulgaria fails the exchange-rate guard in these fixtures (World Bank leva vs Play's euros).
  const eur = (amount: number) => ({ currency: 'EUR', amount });
  const pln = (amount: number) => ({ currency: 'PLN', amount });
  const eq = (price: string, bg: number, pl: number) =>
    new Map([
      ['BGR', { pointId: `BGR-${price}`, price: eur(bg) }],
      ['POL', { pointId: `POL-${price}`, price: pln(pl) }],
      ['USA', { pointId: `USA-${price}`, price: { currency: 'USD', amount: Number(price) } }],
    ]);
  const equalized = new Map([
    ['1.99', eq('1.99', 1.99, 8.99)],
    ['4.99', eq('4.99', 4.99, 22.99)],
  ]);
  const appleNow = (fixed: boolean) => ({
    current: new Map([
      ['BGR', { pointId: 'BGR-1.99', price: eur(1.99), manual: true }],
      ['POL', { pointId: 'POL-1.99', price: pln(8.99), manual: true }],
      ['USA', { pointId: 'USA-4.99', price: { currency: 'USD', amount: 4.99 }, manual: true }],
    ]),
    equalized,
    ...(fixed ? { fixed: true, previouslyBanded: new Set(['BGR', 'POL']) } : {}),
  });

  test('on Play: kept at its price with a warning naming the guard, and still recorded as banded', () => {
    const base = input();
    const current = new Map(base.google?.current);
    current.set('BG', play('EUR', 1.79));
    const rows = computePlan(input({ google: { ...base.google!, current, previouslyBanded: new Set(['BG']) } }));
    const bulgaria = byName(rows).get('Bulgaria')!;
    expect(bulgaria.decision.status).toBe('skipped');
    expect(bulgaria.google).toMatchObject({ target: play('EUR', 1.79), inSync: true });
    expect(bulgaria.warnings.map((w) => w.kind)).toEqual(['guard-hold']);
    expect(warningText(bulgaria, bulgaria.warnings[0]!)).toBe(
      "BGR Bulgaria: Play price kept at EUR 1.79. It had a band's price, and now a data guard skips it (World Bank exchange rate 1.74 vs Play's EUR 0.90), so it is not repriced: kept rather than raised to the full price. Check it, or set its price with an override.",
    );
    expect(playBandedRegions(rows)).toContain('BG');
  });

  test('on the App Store (an in-app purchase): its manual price is kept rather than going back to automatic', () => {
    const rows = computePlan({ ...input(), apple: appleNow(false) });
    const bulgaria = byName(rows).get('Bulgaria')!;
    expect(bulgaria.apple).toMatchObject({ target: eur(1.99), manualPointId: 'BGR-1.99', inSync: true });
    expect(bulgaria.warnings.map((w) => w.kind)).toEqual(['guard-hold']);
  });

  test('an App Store subscription territory is kept too, and recorded as banded', () => {
    const rows = computePlan({ ...input(), apple: appleNow(true) });
    const bulgaria = byName(rows).get('Bulgaria')!;
    expect(bulgaria.apple).toMatchObject({ target: eur(1.99), manualPointId: 'BGR-1.99', inSync: true });
    expect(bulgaria.warnings.map((w) => w.kind)).toEqual(['guard-hold']);
    expect(appleBandedTerritories(rows)).toContain('BGR');
  });

  test('an App Store in-app purchase price going back up to automatic is warned about, with the reason', () => {
    // Poland had a band's manual price; it is high income, so now it goes back to the full price.
    const poland = byName(computePlan({ ...input(), apple: appleNow(false) })).get('Poland')!;
    expect(poland.apple).toMatchObject({ target: pln(22.99), inSync: false });
    expect(poland.apple?.manualPointId).toBeUndefined();
    expect(poland.warnings.map((w) => w.kind)).toEqual(['apple-reset']);
    expect(warningText(poland, poland.warnings[0]!)).toBe("POL Poland: App Store price goes back up, PLN 8.99 -> PLN 22.99. It had a band's price, and now High income countries are never discounted.");
  });
});

describe('the exchange-rate guard compares only prices in a country\'s own currency', () => {
  // Currency cases, with each country's currency known (as from src/data/currencies.json).
  const countries: C[] = [
    { iso3: 'USA', iso2: 'US', name: 'United States', income: 'High income', ppp: 1, fx: 1 },
    { iso3: 'BIH', iso2: 'BA', name: 'Bosnia and Herzegovina', income: 'Upper middle income', ppp: 0.7, fx: 1.74 }, // 0.40
    { iso3: 'SRB', iso2: 'RS', name: 'Serbia', income: 'Upper middle income', ppp: 50, fx: 104 }, // 0.48
    { iso3: 'BOL', iso2: 'BO', name: 'Bolivia', income: 'Lower middle income', ppp: 2.6, fx: 6.91 }, // 0.38
    { iso3: 'LAO', iso2: 'LA', name: 'Lao PDR', income: 'Lower middle income', ppp: 4500, fx: 21000 }, // 0.21
    // Now on the euro, while the World Bank's rate is still in leva: a mismatch to catch.
    { iso3: 'BGR', iso2: 'BG', name: 'Bulgaria', income: 'Upper middle income', ppp: 0.8, fx: 1.74 }, // 0.46
  ];
  const currencies = { US: ['USD'], BA: ['BAM'], RS: ['RSD'], BO: ['BOB'], LA: ['LAK'], BG: ['EUR'] };
  const usd = (amount: number) => ({ currency: 'USD', amount });
  const eur = (amount: number) => ({ currency: 'EUR', amount });
  // The App Store sells Bosnia, Serbia and Bulgaria in EUR, Bolivia and Laos in USD.
  const appleRates = new Map([
    ['USA', { price: usd(4.99) }],
    ['BIH', { price: eur(5.99) }],
    ['SRB', { price: eur(5.99) }],
    ['BOL', { price: usd(4.99) }],
    ['LAO', { price: usd(4.99) }],
    ['BGR', { price: eur(5.99) }],
  ]);
  // Play sells Serbia in RSD and Bolivia in BOB (at the market rate, far from the World Bank's), Bosnia in USD.
  const playRates = new Map([
    ['US', play('USD', 4.99)],
    ['BA', play('USD', 4.99)],
    ['RS', play('RSD', 599)],
    ['BO', play('BOB', 60.99)],
    ['LA', play('USD', 4.99)],
  ]);
  const plan = (rates: NonNullable<PlanInput['rates']>) => {
    // Rows come from a store's current prices; the guard reads only `rates`.
    const current = new Map(countries.map((c) => [c.iso2, play('USD', 4.99)]));
    return byName(
      computePlan({
        config: CONFIG,
        bands: BANDS,
        data: worldBank(countries, currencies),
        google: { current, converted: new Map(['1.99', '2.49', '4.99'].map((p) => [p, current])) },
        rates,
      }),
    );
  };

  test('with the App Store alone: a peg checks Bosnia; Serbia, Bolivia and Laos go unchecked but stay banded', () => {
    const rows = plan({ apple: appleRates });
    expect(rows.get('Bosnia and Herzegovina')?.decision).toEqual({ status: 'banded', band: { below: 0.45, price: '1.99' } });
    expect(rows.get('Serbia')?.decision).toEqual({ status: 'banded', band: { below: 0.6, price: '2.49' }, rateUnchecked: { currency: 'RSD', storeCurrencies: ['EUR'] } });
    expect(rows.get('Bolivia')?.decision).toEqual({ status: 'banded', band: { below: 0.45, price: '1.99' }, rateUnchecked: { currency: 'BOB', storeCurrencies: ['USD'] } });
    expect(rows.get('Lao PDR')?.decision).toMatchObject({ status: 'banded', rateUnchecked: { currency: 'LAK', storeCurrencies: ['USD'] } });
    const bg = rows.get('Bulgaria')?.decision;
    expect(bg?.status === 'skipped' && guardReason(bg.problem)).toBe("World Bank exchange rate 1.74 vs App Store's EUR 1.20");
  });

  test('with both stores: the first store in the country\'s own currency decides, Play first', () => {
    const rows = plan({ google: playRates, apple: appleRates });
    // Play's BOB price exposes the World Bank's official rate.
    const bo = rows.get('Bolivia')?.decision;
    expect(bo?.status === 'skipped' && guardReason(bo.problem)).toBe("World Bank exchange rate 6.91 vs Play's BOB 12.22");
    // Play's RSD price checks Serbia; Play's USD price says nothing about Bosnia, so Apple's EUR one (through the peg) does.
    expect(rows.get('Serbia')?.decision).toEqual({ status: 'banded', band: { below: 0.6, price: '2.49' } });
    expect(rows.get('Bosnia and Herzegovina')?.decision).toEqual({ status: 'banded', band: { below: 0.45, price: '1.99' } });
  });
});
