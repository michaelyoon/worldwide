// Write src/data/currencies.json: each region's current legal-tender currencies, from Unicode CLDR.
// bun tools/currencies.ts <path to cldr-core>/supplemental/currencyData.json <cldr version> [as-of date]
// The engine's exchange-rate guard uses it to tell a store price in a country's own currency from one
// in a foreign currency (the App Store sells in EUR in Serbia, in USD in Bolivia).
import { readFileSync, writeFileSync } from 'node:fs';

const [file, version, asOf = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
if (!file || !version) throw new Error('usage: bun tools/currencies.ts <currencyData.json> <cldr version> [as-of date]');

type Entry = Record<string, { _from?: string; _to?: string; _tender?: string }>;
const regions = (JSON.parse(readFileSync(file, 'utf8')) as { supplemental: { currencyData: { region: Record<string, Entry[]> } } }).supplemental.currencyData.region;

const currencies: Record<string, string[]> = {};
for (const [region, entries] of Object.entries(regions)) {
  if (!/^[A-Z]{2}$/.test(region)) continue;
  const current = entries
    .flatMap((e) => Object.entries(e))
    .filter(([, v]) => v._tender !== 'false' && (!v._from || v._from <= asOf) && (!v._to || v._to > asOf))
    .map(([code]) => code);
  if (current.length) currencies[region] = current;
}

writeFileSync(
  'src/data/currencies.json',
  `${JSON.stringify(
    {
      source: `Unicode CLDR ${version}, supplemental/currencyData.json (npm cldr-core), via tools/currencies.ts`,
      asOf,
      note: 'Region (ISO 3166 alpha-2) -> legal-tender currencies in force on asOf, in CLDR order. The first is taken as the one the World Bank reports.',
      currencies: Object.fromEntries(Object.entries(currencies).sort()),
    },
    null,
    1,
  )}\n`,
);
console.log(`${Object.keys(currencies).length} regions`);
