// Config edits in steps: move a country one price up or down, nudge a band's share or edge, add or
// remove a band, toggle an income group, step the tolerance. Editors (the desktop app) edit through
// these, so a step means the same in each.
import type { Band } from '../core/bands.ts';
import type { BandSpec } from '../core/config.ts';
import { effectivePrice } from '../core/describe.ts';
import type { PlanRow } from '../core/plan.ts';
import type { ConfigEditor } from './edit.ts';

/** The prices a country can be moved between with left and right: every band price and the base, ascending. */
export function priceLadder(bands: readonly Band[], basePrice: string): string[] {
  return [...new Set([...bands.map((b) => b.price), basePrice])].sort((a, b) => Number(a) - Number(b));
}

/**
 * Move a country one step cheaper (-1) or dearer (+1). Lands on an override, or removes the
 * override when the step lands where the bands would put the country anyway. Returns false at
 * either end of the ladder.
 */
export function stepCountry(editor: ConfigEditor, r: PlanRow, bands: readonly Band[], basePrice: string, dir: -1 | 1): boolean {
  if (!r.country) return false;
  const ladder = priceLadder(bands, basePrice);
  const now = effectivePrice(r, basePrice);
  const next = dir < 0 ? [...ladder].reverse().find((p) => Number(p) < Number(now)) : ladder.find((p) => Number(p) > Number(now));
  if (next === undefined) return false;
  const iso3 = r.country.iso3;
  const natural = effectivePrice({ ...r, decision: r.withoutOverride ?? r.decision }, basePrice);
  if (next === natural) editor.setOverride(iso3, null);
  else editor.setOverride(iso3, next === basePrice ? 'default' : next);
  return true;
}

// ---- bands ----

export const MULTIPLIER_STEP = 0.05;
export const EDGE_STEP = 0.01;

/** Turn a band into its multiplier form, so it can be stepped. A fixed-price band becomes its price over the base. */
const asMultiplier = (b: BandSpec, basePrice: string): { below: number; multiplier: number } =>
  'multiplier' in b ? b : { below: b.below, multiplier: Number(b.price) / Number(basePrice) };

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const r2 = (n: number) => Math.round(n * 100) / 100;

export function stepBandMultiplier(editor: ConfigEditor, i: number, dir: -1 | 1, basePrice: string): void {
  const bands = editor.bands().map((b) => asMultiplier(b, basePrice));
  const b = bands[i];
  if (!b) return;
  bands[i] = { below: b.below, multiplier: clamp(r2(b.multiplier + dir * MULTIPLIER_STEP), MULTIPLIER_STEP, 1) };
  editor.setBands(bands);
}

/** Move a band's upper edge, keeping it strictly between its neighbours'. */
export function stepBandEdge(editor: ConfigEditor, i: number, dir: -1 | 1): void {
  const bands = editor.bands();
  const b = bands[i];
  if (!b) return;
  const lo = (bands[i - 1]?.below ?? 0) + EDGE_STEP;
  const hi = (bands[i + 1]?.below ?? 1.5) - EDGE_STEP;
  const below = clamp(r2(b.below + dir * EDGE_STEP), lo, hi);
  if (below === b.below) return;
  editor.setBands(bands.map((x, j) => (j === i ? { ...x, below } : x)));
}

/** Add a band above the selected one (or the first band when there are none above), halfway to the next edge. */
export function addBand(editor: ConfigEditor, i: number, basePrice: string): number {
  const bands = editor.bands().map((b) => asMultiplier(b, basePrice));
  const b = bands[i];
  if (!b) return i;
  const nextEdge = bands[i + 1]?.below ?? Math.min(1, b.below + 0.2);
  const nextMult = bands[i + 1]?.multiplier ?? 1;
  const below = r2((b.below + nextEdge) / 2);
  if (below <= b.below || below >= nextEdge) throw new Error('no room for another band here; move an edge first');
  bands.splice(i + 1, 0, { below, multiplier: clamp(r2((b.multiplier + nextMult) / 2), MULTIPLIER_STEP, 1) });
  editor.setBands(bands);
  return i + 1;
}

export function removeBand(editor: ConfigEditor, i: number): number {
  const bands = editor.bands();
  if (bands.length <= 1) throw new Error('keep at least one band');
  editor.setBands(bands.filter((_, j) => j !== i));
  return Math.max(0, Math.min(i, bands.length - 2));
}

// ---- settings ----

export const INCOME_GROUPS = ['High income', 'Upper middle income', 'Lower middle income', 'Low income'] as const;

export function toggleIncome(editor: ConfigEditor, group: string): void {
  const now = editor.excludedIncome();
  editor.setExcludedIncome(now.includes(group) ? now.filter((g) => g !== group) : [...now, group]);
}

export function stepTolerance(editor: ConfigEditor, dir: -1 | 1): void {
  const t = editor.config().tolerance;
  editor.setTolerance(clamp(r2(t + dir * 0.01), 0, 0.5));
}
