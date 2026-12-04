// Each region's legal-tender currencies, from Unicode CLDR (see currencies.json and tools/currencies.ts).
import table from './currencies.json' with { type: 'json' };

export const CURRENCIES: Readonly<Record<string, readonly string[]>> = table.currencies;
export const CURRENCIES_SOURCE = `${table.source}, as of ${table.asOf}`;
