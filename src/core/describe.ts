// Plan rows in words: why each country is at its price, and counts over a whole plan. Shared by
// the CLI, the MCP server and the desktop app, so they all say the same thing.
import type { Band } from './bands.ts';
import type { Base } from './config.ts';
import { fromPlay, label, type Money, shown } from './money.ts';
import { guardReason, type PlanRow, type Warning } from './plan.ts';

/** The short reason in `plan` output: "band <0.30 -> $1.49", "upper middle income, not banded", "base territory". */
export function reasonText(r: PlanRow, base: { territory: string }): string {
  const d = r.decision;
  if (r.apple?.territory === base.territory) return 'base territory';
  switch (d.status) {
    case 'banded':
      return `band <${d.band.below.toFixed(2)} -> $${d.band.price}`;
    case 'override':
      return `override -> $${d.price}`;
    case 'excluded':
      return `${d.income.toLowerCase()}, not banded`;
    case 'skipped':
      return guardReason(d.problem);
    case 'unbanded':
      return 'no band';
    case 'no-data':
      return 'no World Bank data';
  }
}

/** Why a country the last apply banded is no longer priced from a band. */
function whyNotBanded(r: PlanRow): string {
  const d = r.decision;
  switch (d.status) {
    case 'skipped':
      return `a data guard skips it (${guardReason(d.problem)})`;
    case 'excluded':
      return `${d.income} countries are never discounted`;
    case 'unbanded':
      return r.withoutOverride ? 'its override sets the full price' : 'its price level is above every band';
    case 'no-data':
      return 'it has no World Bank data';
    default:
      return 'it is no longer in a band';
  }
}

/** A plan warning as one line, naming the country. */
export function warningText(r: PlanRow, w: Warning): string {
  switch (w.kind) {
    case 'play-reset':
      return `${r.key} ${r.name}: Play price goes back up, ${label(w.from)} -> ${label(w.to)}. The last apply banded it, and now ${whyNotBanded(r)}.`;
    case 'play-underpriced':
      return `${r.key} ${r.name}: Play price ${label(w.price)} is below ${Math.round(w.share * 100)}% of the base conversion ${label(w.base)}, but the country is not banded. Left as is; check it in Play Console.`;
    case 'apple-reset':
      return `${r.key} ${r.name}: App Store price goes back up, ${label(w.from)} -> ${label(w.to)}. It had a band's price, and now ${whyNotBanded(r)}.`;
    case 'apple-underpriced':
      return `${r.key} ${r.name}: App Store price ${label(w.price)} is below ${Math.round(w.share * 100)}% of the base equalization ${label(w.base)}, but the country is not banded. Left as is; check it in App Store Connect.`;
    case 'guard-hold':
      return `${r.key} ${r.name}: ${w.store} price kept at ${label(w.price)}. It had a band's price, and now ${whyNotBanded(r)}, so it is not repriced: kept rather than raised to the full price. Check it, or set its price with an override.`;
  }
}

/** True when applying the plan would change this row's price in some store. */
export const isChange = (r: PlanRow): boolean => (r.apple !== undefined && !r.apple.inSync) || (r.google !== undefined && !r.google.inSync);

export interface PlanSummary {
  changes: { apple: number; google: number };
  /** Play regions of a paid app to set by hand in Play Console. */
  playByHand: number;
  banded: number;
  bandedInSync: number;
  excluded: number;
  skipped: number;
  noData: number;
  /** Banded countries whose World Bank exchange rate no store price could check (no store sells in their currency). */
  rateUnchecked: number;
  warnings: number;
}

/** Counts over a whole plan: changes per store, and how many countries are banded, excluded, skipped and so on. */
export function summarize(rows: readonly PlanRow[]): PlanSummary {
  const count = (f: (r: PlanRow) => boolean) => rows.filter(f).length;
  return {
    changes: { apple: count((r) => r.apple !== undefined && !r.apple.inSync), google: count((r) => r.google !== undefined && !r.google.inSync) },
    playByHand: count((r) => r.playByHand !== undefined),
    banded: count((r) => r.decision.status === 'banded' || r.decision.status === 'override'),
    bandedInSync: count((r) => (r.decision.status === 'banded' || r.decision.status === 'override') && !isChange(r)),
    excluded: count((r) => r.decision.status === 'excluded'),
    skipped: count((r) => r.decision.status === 'skipped'),
    noData: count((r) => r.decision.status === 'no-data'),
    rateUnchecked: count((r) => r.decision.status === 'banded' && r.decision.rateUnchecked !== undefined),
    warnings: rows.reduce((n, r) => n + r.warnings.length, 0),
  };
}

/** The base-currency price a country ends up at: its band's, its override's, or the base price. */
export function effectivePrice(r: PlanRow, basePrice: string): string {
  const d = r.decision;
  return d.status === 'banded' ? d.band.price : d.status === 'override' ? d.price : basePrice;
}

/** A country the user pinned to the store default with `d`: its override is "default". */
const pinnedToDefault = (r: PlanRow) => r.decision.status === 'unbanded' && r.withoutOverride !== undefined;

/** Why a country is at its price, as a short word for the table. The help screen lists them all. */
export function statusWord(r: PlanRow): string {
  const d = r.decision;
  if (pinnedToDefault(r)) return 'set by you';
  switch (d.status) {
    case 'banded':
      return 'band';
    case 'override':
      return 'set by you';
    case 'excluded':
      return d.income.toLowerCase().replace(/ income$/, (m) => (d.income.includes('middle') ? '' : m));
    case 'skipped':
      return d.problem.kind === 'stale' ? 'old data' : d.problem.kind === 'implausible' ? 'odd data' : 'rate mismatch';
    case 'unbanded':
      return 'above bands';
    case 'no-data':
      return 'no data';
  }
}

/** The table's status words and what each means, for the help screen. */
export const STATUS_HELP: readonly (readonly [string, string])[] = [
  ['band', 'Discounted: its price level falls in a band, so it pays that band\'s price.'],
  ['set by you', 'You chose its price (an override), which wins over everything else.'],
  ['above bands', 'Its price level is above every band: prices there are close to the base country\'s, so it pays the full price.'],
  ['high income', 'Its World Bank income group is set never to be discounted (Settings panel), so it pays the full price whatever its price level.'],
  ['old data', 'Data guard: its World Bank data is too old to trust, so it is left at the full price rather than risk underpricing it.'],
  ['odd data', 'Data guard: its price level is implausibly low (a data error, or a dollarized economy), so it is left at the full price.'],
  ['rate mismatch', "Data guard: the World Bank's exchange rate disagrees with the store's, so its level can't be trusted; left at the full price. Only a store price in the country's own currency (or one fixed to it, like the CFA franc to the euro) is compared; where the stores sell only in USD, the rate goes unchecked and the band stands."],
  ['no data', 'The World Bank has no price level for it, so it is left at the full price.'],
];

/** One sentence on why the selected country is at its price. */
export function statusExplanation(r: PlanRow, basePrice: string): string {
  const d = r.decision;
  const level = r.level ? `Price level ${r.level.level.toFixed(2)}` : '';
  if (pinnedToDefault(r)) return `You pinned it to the full price (the store's own conversion of ${basePrice}).`;
  switch (d.status) {
    case 'banded': {
      const u = d.rateUnchecked;
      const unchecked = u ? ` Its exchange rate is unchecked: the stores sell there in ${u.storeCurrencies.join(' and ')}, not ${u.currency}.` : '';
      return `${level} is below ${d.band.below.toFixed(2)}, so it pays the ${d.band.price} band price.${unchecked}`;
    }
    case 'override': {
      const w = r.withoutOverride;
      const natural = w ? effectivePrice({ ...r, decision: w }, basePrice) : undefined;
      return `You set ${d.price}${natural && natural !== d.price ? `; without that it would pay ${natural}` : ''}.`;
    }
    case 'excluded':
      return `${d.income} countries are never discounted (Settings), so it pays the full price.`;
    case 'skipped':
      return d.problem.kind === 'stale'
        ? `Data guard: its World Bank data is from ${d.problem.year}, too old to trust, so it pays the full price.`
        : d.problem.kind === 'implausible'
          ? `Data guard: its price level ${d.problem.level.toFixed(2)} is implausibly low, so it pays the full price.`
          : `Data guard: the World Bank rate (${d.problem.fx.toFixed(2)}) disagrees with ${d.problem.store}'s (${d.problem.currency} ${d.problem.implied.toFixed(2)}), so it pays the full price.`;
    case 'unbanded':
      return `${level} is above every band, so it pays the full price.`;
    case 'no-data':
      return 'The World Bank has no price level for it, so it pays the full price.';
  }
}

export interface StoryContext {
  base: Base;
  bands: readonly Band[];
  tolerance: number;
  /** The stores the plan covers, so a country one of them doesn't sell in can say so. */
  stores: { apple: boolean; google: boolean };
}

/**
 * Why a country gets its price and what happens to it on each store, in sentences for someone who
 * hasn't learned the tool's terms (the plan view): the first says why, then one per store.
 */
export function rowStory(r: PlanRow, ctx: StoryContext): string[] {
  return [whyStory(r, ctx), ...storeStory(r, ctx)];
}

function whyStory(r: PlanRow, ctx: StoryContext): string {
  const d = r.decision;
  const n = r.name;
  const money = (price: string) => (ctx.base.currency === 'USD' ? `$${price}` : `${ctx.base.currency} ${price}`);
  const full = `the full price (each store's own conversion of ${money(ctx.base.price)})`;
  const prices = r.level ? `Prices in ${n} are about ${levelPercent(r.level.level, ctx.bands)} of US prices (World Bank, ${r.level.year})` : '';
  if (r.apple?.territory === ctx.base.territory) return `${n} is the base country: it pays the base price, ${money(ctx.base.price)}, and every other country's price is worked out from it.`;
  if (pinnedToDefault(r)) return `You set ${n} to keep ${full}, with an override, which always wins.`;
  switch (d.status) {
    case 'banded': {
      const u = d.rateUnchecked;
      const unchecked = u ? ` The World Bank's exchange rate for it can't be checked, since the stores sell there in ${u.storeCurrencies.join(' and ')}, not ${u.currency}.` : '';
      return `${prices}, which puts it in the under-${percent(d.band.below)} band: countries there pay ${money(d.band.price)}, which each store turns into its own local price.${unchecked}`;
    }
    case 'override': {
      const w = r.withoutOverride;
      const natural = w ? effectivePrice({ ...r, decision: w }, ctx.base.price) : undefined;
      const instead = natural && natural !== d.price ? ` Without it, the bands would give ${money(natural)}.` : '';
      return `You set ${n}'s price to ${money(d.price)} (an override, which always wins), and each store turns it into its own local price.${instead}`;
    }
    case 'excluded': {
      const g = d.income.toLowerCase();
      return `${n} is ${g} (World Bank), and ${g.replace(/ /g, '-')} countries are never discounted, so it pays ${full}.`;
    }
    case 'skipped': {
      const p = d.problem;
      const why =
        p.kind === 'stale'
          ? `its World Bank data is from ${p.year}, too old to trust`
          : p.kind === 'implausible'
            ? `its price level of ${p.level.toFixed(2)} is implausibly low (a data error, or an economy that uses the US dollar)`
            : `the World Bank's exchange rate (${p.fx.toFixed(2)}) disagrees with the one ${p.store}'s price implies (${p.currency} ${p.implied.toFixed(2)}), so its price level can't be trusted`;
      return `A data guard leaves ${n} at ${full}: ${why}, and bad data could underprice it.`;
    }
    case 'unbanded': {
      const top = ctx.bands.at(-1);
      const above = `above every band${top ? ` (the highest is under ${percent(top.below)})` : ''}`;
      return prices ? `${prices}, ${above}, so it pays ${full}.` : `${n} is ${above}, so it pays ${full}.`;
    }
    case 'no-data':
      return `The World Bank has no price level for ${n}, so it pays ${full}.`;
  }
}

/** A band limit as a percentage of US prices: 0.45 -> "45%". */
export const percent = (level: number): string => `${Math.round(level * 100)}%`;

/** A price level as a percentage, with a decimal when rounding would land on a band's limit (60.1%, not 60%, above the under-60% band). */
function levelPercent(level: number, bands: readonly Band[]): string {
  const whole = Math.round(level * 100);
  return bands.some((b) => Math.round(b.below * 100) === whole) && Math.abs(level * 100 - whole) > 1e-9 ? `${(level * 100).toFixed(1)}%` : `${whole}%`;
}

function storeStory(r: PlanRow, ctx: StoryContext): string[] {
  const pct = Math.round(ctx.tolerance * 100);
  const line = (store: string, current: Money, target: Money, inSync: boolean): string => {
    if (inSync) {
      return shown(current) === shown(target)
        ? `${store}: already ${shown(target)}, no change.`
        : `${store}: stays at ${shown(current)}, within ${pct}% of today's ${shown(target)}.`;
    }
    const same = current.currency === target.currency;
    const verb = same && target.amount < current.amount ? 'goes down' : same && target.amount > current.amount ? 'goes up' : 'changes';
    return `${store}: ${verb} from ${shown(current)} to ${shown(target)}.`;
  };
  const out: string[] = [];
  if (ctx.stores.apple) out.push(r.apple ? line('App Store', r.apple.current, r.apple.target, r.apple.inSync) : 'App Store: not available there.');
  if (ctx.stores.google) {
    if (r.google) out.push(line('Google Play', fromPlay(r.google.current), fromPlay(r.google.target), r.google.inSync));
    else if (r.playByHand) out.push(`Google Play: set it to ${shown(fromPlay(r.playByHand.target))} by hand in Play Console (Play has no API for an app's price).`);
    else out.push('Google Play: not available there.');
  }
  return out;
}
