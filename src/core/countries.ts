// World Bank data parsed into what the pricing engine needs. Pure: no I/O.

export interface Country {
  iso3: string;
  iso2: string;
  name: string;
  /** World Bank income group, e.g. "Lower middle income". Null when the World Bank doesn't cover the territory. */
  income: string | null;
  /** Its own currency (ISO 4217), the one the World Bank's exchange rate is in. Absent when unknown. */
  currency?: string;
}

export interface PriceLevel {
  /** PPP conversion factor / market exchange rate. 1 means US price levels. */
  level: number;
  /** Market exchange rate, local currency units per US dollar (PA.NUS.FCRF). */
  fx: number;
  /** The older of the two indicators' years. */
  year: number;
}

/** The parts of the World Bank API v2 responses the engine reads (the second element of each response). */
export interface WorldBankRaw {
  countries: WbCountry[];
  ppp: WbIndicatorRow[];
  fx: WbIndicatorRow[];
}

export interface WbCountry {
  id: string;
  iso2Code: string;
  name: string;
  incomeLevel: { id: string; value: string };
}

export interface WbIndicatorRow {
  countryiso3code: string;
  date: string;
  value: number | null;
}

export interface CountryData {
  byIso3: Map<string, Country>;
  byIso2: Map<string, Country>;
  /** Only countries with both indicators. */
  levels: Map<string, PriceLevel>;
}

/** Store territories the World Bank doesn't list at all, so rows can still be named and joined across stores. */
const NOT_IN_WORLD_BANK: Country[] = [
  { iso3: 'TWN', iso2: 'TW', name: 'Taiwan', income: null },
  { iso3: 'AIA', iso2: 'AI', name: 'Anguilla', income: null },
  { iso3: 'MSR', iso2: 'MS', name: 'Montserrat', income: null },
  { iso3: 'VAT', iso2: 'VA', name: 'Vatican City', income: null },
];

/** Apple territory codes that differ from the World Bank's ISO3 codes. */
const APPLE_TERRITORY_ALIASES: Record<string, string> = { XKS: 'XKX' };

export const appleTerritoryToIso3 = (territory: string): string => APPLE_TERRITORY_ALIASES[territory] ?? territory;

export const iso3ToAppleTerritory = (iso3: string): string =>
  Object.entries(APPLE_TERRITORY_ALIASES).find(([, wb]) => wb === iso3)?.[0] ?? iso3;

/** `currencies`: region (ISO2) -> legal-tender currencies, the World Bank's first (src/data/currencies.json). */
export function parseWorldBank(raw: WorldBankRaw, currencies?: Readonly<Record<string, readonly string[]>>): CountryData {
  const byIso3 = new Map<string, Country>();
  const byIso2 = new Map<string, Country>();
  const add = (given: Country) => {
    const currency = currencies?.[given.iso2]?.[0];
    const c: Country = currency ? { ...given, currency } : given;
    byIso3.set(c.iso3, c);
    byIso2.set(c.iso2, c);
  };
  for (const c of raw.countries) {
    // Aggregates (regions, income groups) have no income level of their own.
    if (c.incomeLevel.id === 'NA') continue;
    add({ iso3: c.id, iso2: c.iso2Code, name: c.name, income: c.incomeLevel.value });
  }
  for (const c of NOT_IN_WORLD_BANK) if (!byIso3.has(c.iso3)) add(c);

  const fxBy = new Map(raw.fx.map((r) => [r.countryiso3code, r]));
  const levels = new Map<string, PriceLevel>();
  for (const p of raw.ppp) {
    const f = fxBy.get(p.countryiso3code);
    const c = byIso3.get(p.countryiso3code);
    if (!c || c.income === null || !p.value || !f?.value) continue;
    levels.set(c.iso3, { level: p.value / f.value, fx: f.value, year: Math.min(Number(p.date), Number(f.date)) });
  }
  return { byIso3, byIso2, levels };
}
