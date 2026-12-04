import type { WbCountry, WbIndicatorRow, WorldBankRaw } from '../core/countries.ts';
import type { Fetch } from '../recording.ts';

export const WORLD_BANK_API = 'https://api.worldbank.org/v2/';

export const WORLD_BANK_PATHS = {
  countries: 'country',
  ppp: 'country/all/indicator/PA.NUS.PPP?mrnev=1',
  fx: 'country/all/indicator/PA.NUS.FCRF?mrnev=1',
} as const;

async function get<T>(fetch: Fetch, path: string): Promise<T[]> {
  const res = await fetch(`${WORLD_BANK_API}${path}${path.includes('?') ? '&' : '?'}format=json&per_page=20000`);
  const body: unknown = await res.json();
  if (!Array.isArray(body) || !Array.isArray(body[1])) throw new Error(`World Bank ${path}: ${JSON.stringify(body).slice(0, 300)}`);
  return body[1] as T[];
}

export async function fetchWorldBank(fetch: Fetch): Promise<WorldBankRaw> {
  const [countries, ppp, fx] = await Promise.all([
    get<WbCountry>(fetch, WORLD_BANK_PATHS.countries),
    get<WbIndicatorRow>(fetch, WORLD_BANK_PATHS.ppp),
    get<WbIndicatorRow>(fetch, WORLD_BANK_PATHS.fx),
  ]);
  return { countries, ppp, fx };
}
