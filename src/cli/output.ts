// Plain-text and JSON rendering of a plan. Text is plain enough to survive scrollback and pipes;
// color (yellow warnings only) appears only on a terminal, and never with NO_COLOR.
import type { WriteSummary } from '../apply.ts';
import type { Band } from '../core/bands.ts';
import type { PricingConfig } from '../core/config.ts';
import { fromPlay, label, type Money } from '../core/money.ts';
import type { PlanRow } from '../core/plan.ts';
import type { Dataset } from '../data/dataset.ts';

export const useColor = (): boolean => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
const yellow = (s: string, color: boolean) => (color ? `\x1b[33m${s}\x1b[39m` : s);
const bold = (s: string, color: boolean) => (color ? `\x1b[1m${s}\x1b[22m` : s);
export const WARN = '⚠';

/** Pad columns to their widest cell, two spaces apart. Trailing empty cells are dropped. */
export function table(rows: string[][], indent = '  '): string[] {
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, [...c].length)));
  return rows.map((r) => {
    let last = r.length;
    while (last > 0 && !r[last - 1]) last--;
    return indent + r.slice(0, last).map((c, i) => (i === last - 1 ? c : c + ' '.repeat((widths[i] ?? 0) - [...c].length))).join('  ');
  });
}

// ---- per-row text ----

import { isChange, reasonText, summarize, warningText } from '../core/describe.ts';
export { isChange, type PlanSummary, reasonText, summarize, warningText } from '../core/describe.ts';

const targetManual = (r: PlanRow) => r.apple?.manualPointId !== undefined;


export function appleCell(r: PlanRow): string {
  const a = r.apple;
  if (!a) return '';
  const cur = label(a.current);
  const tgt = label(a.target);
  if (a.inSync) return `App Store ${cur}${cur === tgt ? '' : ` (target ${tgt})`}`;
  const mode = a.currentManual === targetManual(r) ? '' : targetManual(r) ? ' (manual)' : ' (back to automatic)';
  return `App Store ${cur} -> ${tgt}${mode}`;
}

export function googleCell(r: PlanRow): string {
  if (r.playByHand) return `Play by hand ${label(fromPlay(r.playByHand.target))}`;
  const g = r.google;
  if (!g) return '';
  const cur = label(fromPlay(g.current));
  const tgt = label(fromPlay(g.target));
  if (g.inSync) return `Play ${cur}${cur === tgt ? '' : ` (target ${tgt})`}`;
  return `Play ${cur} -> ${tgt}`;
}

/** "level 0.23 (2025)"; three decimals when two would land exactly on a band edge (Belarus 0.2996 is "0.300", not "0.30" in the <0.30 band). */
export function levelText(r: PlanRow, bands: readonly Band[]): string {
  if (!r.level) return '';
  const two = r.level.level.toFixed(2);
  const onEdge = bands.some((b) => b.below.toFixed(2) === two) && Number(two) !== r.level.level;
  return `level ${onEdge ? r.level.level.toFixed(3) : two} (${r.level.year})`;
}
const incomeText = (r: PlanRow) => r.country?.income?.toLowerCase() ?? '';




// ---- whole plan ----

export interface PlanHeader {
  title: string;
  configPath: string;
  config: PricingConfig;
  bands: readonly Band[];
  dataset: Pick<Dataset, 'name' | 'origin' | 'retrievedAt'>;
  stores: string[];
  /** A paid app with Play configured: Play prices are listed to set by hand. */
  playByHand?: boolean;
}

export function methodLines(config: PricingConfig, bands: readonly Band[]): string[] {
  const m = config.method;
  const g = m.guards;
  return [
    `price level ${bands.map((b) => `<${b.below.toFixed(2)} $${b.price}`).join(', ')}, else $${config.base.price} (each store's own conversion)`,
    `never banded: ${m.excludedIncome.join(', ') || 'none'}`,
    `data guards: data from ${g.minDataYear} or later, level at least ${g.minPlausibleLevel}, World Bank exchange rate within ${g.fxAgreement[0]}-${g.fxAgreement[1]}x the store's`,
  ];
}

export function renderPlan(h: PlanHeader, rows: readonly PlanRow[], color: boolean): string {
  const out: string[] = [];
  const { config } = h;
  const tol = Math.round(config.method.tolerance * 100);
  const [m0, ...mRest] = methodLines(config, h.bands);
  out.push(bold(h.title, color));
  out.push(
    ...table([
      ['config', h.configPath],
      ['base', `${config.base.territory} ${config.base.currency} ${config.base.price}`],
      ['method', m0 ?? ''],
      ...mRest.map((l) => ['', l]),
      ['data', `${h.dataset.name} (${h.dataset.origin}, retrieved ${h.dataset.retrievedAt.slice(0, 10)})`],
      ['tolerance', `±${tol}%: a live price within ${tol}% of its target counts as in sync`],
      ['stores', h.stores.join(', ')],
    ]),
  );

  const row = (r: PlanRow, withReason = true) => [r.key, r.name, incomeText(r), levelText(r, h.bands), withReason ? reasonText(r, config.base) : '', appleCell(r), googleCell(r)];
  const section = (title: string, list: readonly PlanRow[], cells: (r: PlanRow) => string[]) => {
    out.push('', `${title} (${list.length})`);
    if (list.length) out.push(...table(list.map(cells)));
  };

  const changes = rows.filter(isChange);
  out.push('', `Changes (${changes.length})`);
  if (changes.length) {
    const lines = table(changes.map((r) => row(r)));
    changes.forEach((r, i) => out.push(r.warnings.length ? yellow(`${WARN}${(lines[i] ?? '').slice(1)}`, color) : (lines[i] ?? '')));
  }
  section(
    'Banded, in sync',
    rows.filter((r) => (r.decision.status === 'banded' || r.decision.status === 'override') && !isChange(r)),
    (r) => row(r),
  );
  const unchanged = (status: PlanRow['decision']['status']) => rows.filter((r) => r.decision.status === status && !isChange(r));
  section('Excluded by income group, left at the store default', unchanged('excluded'), (r) => [r.key, r.name, incomeText(r), levelText(r, h.bands)]);
  section('Skipped by a data guard, left at the store default', unchanged('skipped'), (r) => [r.key, r.name, reasonText(r, config.base)]);
  section('No World Bank data, left at the store default', unchanged('no-data'), (r) => [r.key, r.name]);
  if (h.playByHand) {
    const byHand = rows.filter((r) => r.playByHand).sort((a, b) => (a.playByHand?.region ?? '').localeCompare(b.playByHand?.region ?? ''));
    out.push('', `Google Play prices to set by hand in Play Console (${byHand.length})`);
    out.push(`  Play's API can't set a paid app's price. Set these regions in Play Console; leave every other region at Play's own conversion of ${config.base.currency} ${config.base.price}.`);
    if (byHand.length) out.push(...table(byHand.map((r) => [r.playByHand?.region ?? '', r.name, label(fromPlay(r.playByHand!.target)), reasonText(r, config.base)])));
  }

  const warnings = rows.flatMap((r) => r.warnings.map((w) => warningText(r, w)));
  out.push('', `Warnings (${warnings.length})`);
  for (const w of warnings) out.push(yellow(`  ${WARN} ${w}`, color));

  const s = summarize(rows);
  if (s.rateUnchecked) {
    out.push(
      '',
      `Exchange rate not checked for ${s.rateUnchecked} banded ${s.rateUnchecked === 1 ? 'country' : 'countries'}: the stores sell there only in a currency not fixed to the local one (usually USD), so the World Bank's rate is used as is. \`--json\` lists them (rateUnchecked).`,
    );
  }
  const n = (k: number, store: string) => (k ? `${k} change${k === 1 ? '' : 's'} on ${store}` : `no changes on ${store}`);
  out.push(
    '',
    `${s.banded} countries banded. ${[
      h.stores.includes('App Store') ? n(s.changes.apple, 'the App Store') : '',
      h.playByHand ? `${s.playByHand} region${s.playByHand === 1 ? '' : 's'} to set by hand on Google Play` : h.stores.includes('Google Play') ? n(s.changes.google, 'Google Play') : '',
    ]
      .filter(Boolean)
      .join(', ')}.`,
  );
  return out.join('\n');
}

// ---- JSON ----

const money = (m: Money) => ({ currency: m.currency, amount: Number(m.amount.toFixed(2)) });

export function rowJson(r: PlanRow, base: { territory: string }) {
  const d = r.decision;
  return {
    key: r.key,
    name: r.name,
    income: r.country?.income ?? null,
    level: r.level ? Number(r.level.level.toFixed(4)) : null,
    year: r.level?.year ?? null,
    status: d.status,
    ...(d.status === 'banded' ? { band: d.band } : {}),
    ...(d.status === 'banded' && d.rateUnchecked ? { rateUnchecked: d.rateUnchecked } : {}),
    ...(d.status === 'override' ? { price: d.price } : {}),
    reason: reasonText(r, base),
    change: isChange(r),
    apple: r.apple
      ? {
          territory: r.apple.territory,
          current: money(r.apple.current),
          currentManual: r.apple.currentManual,
          target: money(r.apple.target),
          targetManual: targetManual(r),
          inSync: r.apple.inSync,
        }
      : null,
    google: r.google
      ? { region: r.google.region, current: money(fromPlay(r.google.current)), target: money(fromPlay(r.google.target)), inSync: r.google.inSync }
      : null,
    playByHand: r.playByHand ? { region: r.playByHand.region, target: money(fromPlay(r.playByHand.target)) } : null,
    warnings: r.warnings.map((w) => ({ kind: w.kind, message: warningText(r, w) })),
  };
}

export function planJson(h: PlanHeader, rows: readonly PlanRow[]) {
  return {
    config: h.configPath,
    base: h.config.base,
    method: { ...h.config.method, bands: h.bands },
    dataset: { name: h.dataset.name, origin: h.dataset.origin, retrievedAt: h.dataset.retrievedAt },
    stores: h.stores,
    summary: summarize(rows),
    rows: rows.map((r) => rowJson(r, h.config.base)),
  };
}

/** What happens to people already subscribed, in words. */
function existingText(existing: 'keep' | 'lower', moved: number, place: 'territory' | 'region'): string {
  if (existing === 'keep') return 'People already subscribed keep what they pay.';
  if (!moved) return 'People already subscribed keep what they pay: no price goes down.';
  return `People already subscribed move to the lower price in ${moved} ${moved === 1 ? place : place === 'territory' ? 'territories' : 'regions'}, and keep theirs where it goes up.`;
}

/** What apply would send, store by store. Both stores take only whole objects, so this says so. */
export function renderWrites(w: WriteSummary): string {
  const lines: string[][] = [];
  if (w.apple) {
    const a = w.apple;
    lines.push([
      'App Store',
      a.write
        ? `replace the whole price schedule (Apple accepts only the whole schedule): ${a.manual} manual prices (${a.changed} new or changed, ${a.unchanged} resent as they are)${a.toAutomatic ? `, ${a.toAutomatic} back to automatic` : ''}; the other ${a.automatic} territories follow automatic pricing`
        : 'no write',
    ]);
  }
  if (w.playByHand) {
    lines.push(['Google Play', `no write: Play's API can't set a paid app's price. Set the ${w.playByHand.regions} regions listed above in Play Console.`]);
  }
  if (w.google) {
    const g = w.google;
    lines.push([
      'Google Play',
      g.write
        ? `update the product with all ${g.regions} regions (Play accepts them only together): ${g.changed} change, ${g.regions - g.changed} resent as they are`
        : 'no write',
    ]);
  }
  const sub = w.subscription;
  if (sub?.apple) {
    const a = sub.apple;
    lines.push([
      'App Store',
      a.write
        ? `a new price in ${a.changed} territor${a.changed === 1 ? 'y' : 'ies'}; the other ${a.territories - a.changed} keep theirs. ${existingText(sub.existingSubscribers, a.moved, 'territory')}`
        : 'no write',
    ]);
  }
  if (sub?.google) {
    const g = sub.google;
    lines.push([
      'Google Play',
      g.write
        ? `update the subscription with all ${g.regions} regions of the base plan (Play accepts them only together): ${g.changed} change, ${g.regions - g.changed} resent as they are. ${existingText(sub.existingSubscribers, g.moved, 'region')}`
        : 'no write',
    ]);
  }
  return ['What apply would send', ...table(lines)].join('\n');
}
