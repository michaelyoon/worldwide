// How a config differs from the defaults: what "Restore defaults" would change, setting by
// setting, so it can be shown before anything is changed. The restore itself is
// ConfigEditor.restoreDefaults.
import { type BandSpec, DEFAULT_METHOD } from '../core/config.ts';
import type { ConfigEditor } from './edit.ts';

/** One setting that isn't at its default: what it is now, and what it would be. */
export interface DefaultsDifference {
  setting: string;
  now: string;
  default: string;
}

const pct = (share: number) => `±${Math.round(share * 1000) / 10}%`;
const level = (n: number) => `level ${n.toFixed(2)}`;
const share = (b: BandSpec, currency: string) => ('multiplier' in b ? `${b.multiplier} of the base price` : `${currency} ${b.price}`);
const list = (xs: readonly string[]) => (xs.length ? xs.join(', ') : 'none');

/**
 * Every setting Restore defaults would change, in the order Settings shows them. `bandPrices` (each
 * current band's price, as the grid shows it) names the bands; without it they are numbered.
 * Per-country prices are counted apart (`overrides`), since restoring them is a separate choice.
 */
export function differencesFromDefaults(editor: ConfigEditor, opts: { bandPrices?: readonly string[] } = {}): { differences: DefaultsDifference[]; overrides: number } {
  const config = editor.config();
  const product = editor.product();
  const currency = product.base.currency;
  const out: DefaultsDifference[] = [];
  const bands = editor.bands();
  const defaults = DEFAULT_METHOD.bands;
  const name = (i: number) => (opts.bandPrices?.[i] ? `The ${currency} ${opts.bandPrices[i]} band` : `Band ${i + 1}`);

  if (bands.length !== defaults.length) {
    out.push({ setting: 'Bands', now: `${bands.length}`, default: `${defaults.length}, at ${defaults.map((b) => share(b, currency).replace(' of the base price', '')).join(', ')} of the base price` });
  } else {
    bands.forEach((b, i) => {
      const d = defaults[i] as BandSpec;
      if (b.below !== d.below) out.push({ setting: `${name(i)}: up to`, now: level(b.below), default: level(d.below) });
      if (share(b, currency) !== share(d, currency)) out.push({ setting: `${name(i)}: price`, now: share(b, currency), default: share(d, currency) });
    });
  }

  const excluded = editor.excludedIncome();
  if ([...excluded].sort().join('|') !== [...DEFAULT_METHOD.excludedIncome].sort().join('|')) {
    out.push({ setting: 'Kept at full price', now: list(excluded), default: list(DEFAULT_METHOD.excludedIncome) });
  }

  const dg = DEFAULT_METHOD.guards;
  const set = config.method.guards ?? {};
  const g = { minDataYear: set.minDataYear ?? dg.minDataYear, minPlausibleLevel: set.minPlausibleLevel ?? dg.minPlausibleLevel, fxAgreement: set.fxAgreement ?? dg.fxAgreement, cfaPerEur: set.cfaPerEur ?? dg.cfaPerEur };
  if (g.minDataYear !== dg.minDataYear) out.push({ setting: 'Oldest World Bank data used', now: `${g.minDataYear}`, default: `${dg.minDataYear}` });
  if (g.minPlausibleLevel !== dg.minPlausibleLevel) out.push({ setting: 'Lowest believable price level', now: `${g.minPlausibleLevel}`, default: `${dg.minPlausibleLevel}` });
  if (g.fxAgreement.join() !== dg.fxAgreement.join()) out.push({ setting: 'Exchange-rate check', now: g.fxAgreement.join('-'), default: dg.fxAgreement.join('-') });
  if (g.cfaPerEur !== dg.cfaPerEur) out.push({ setting: 'CFA francs per euro', now: `${g.cfaPerEur}`, default: `${dg.cfaPerEur}` });
  const under = config.method.playUnderpricedShare ?? DEFAULT_METHOD.playUnderpricedShare;
  if (under !== DEFAULT_METHOD.playUnderpricedShare) out.push({ setting: 'Flag unbanded prices below', now: pct(under).slice(1), default: pct(DEFAULT_METHOD.playUnderpricedShare).slice(1) });

  if (config.tolerance !== DEFAULT_METHOD.tolerance) out.push({ setting: 'Tolerance', now: pct(config.tolerance), default: pct(DEFAULT_METHOD.tolerance) });
  if (product.floor) out.push({ setting: 'Lowest price', now: `${currency} ${product.floor}`, default: 'none' });

  return { differences: out, overrides: Object.keys(product.overrides).length };
}
