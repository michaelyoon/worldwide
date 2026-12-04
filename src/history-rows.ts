import { fromPlay, type Money, type PlayMoney } from './core/money.ts';
import type { PlanRow } from './core/plan.ts';
import type { HistoryRow } from './history.ts';
import { reasonText } from './core/describe.ts';

const round = (n: number) => Number(n.toFixed(2));

/** What a write left each store at: every App Store territory's price, every Play region's. */
export interface AfterWrite {
  apple?: { territories: Map<string, { price: Money; manual: boolean }> };
  google?: { regions: Map<string, PlayMoney> };
}

/** Plan rows as history rows. `after` is what an apply or restore left each store at. */
export function historyRows(rows: readonly PlanRow[], base: { territory: string }, after?: AfterWrite): HistoryRow[] {
  return rows.map((r) => {
    const d = r.decision;
    const appleAfter = r.apple && after?.apple?.territories.get(r.apple.territory);
    const googleAfter = r.google && after?.google?.regions.get(r.google.region);
    return {
      key: r.key,
      name: r.name,
      income: r.country?.income ?? null,
      level: r.level ? Number(r.level.level.toFixed(4)) : null,
      year: r.level?.year ?? null,
      status: d.status,
      bandPrice: d.status === 'banded' ? d.band.price : d.status === 'override' ? d.price : null,
      reason: reasonText(r, base),
      apple: r.apple
        ? {
            territory: r.apple.territory,
            currentCurrency: r.apple.current.currency,
            current: round(r.apple.current.amount),
            currentManual: r.apple.currentManual,
            targetCurrency: r.apple.target.currency,
            target: round(r.apple.target.amount),
            targetManual: r.apple.manualPointId !== undefined,
            inSync: r.apple.inSync,
            after: appleAfter ? round(appleAfter.price.amount) : null,
            afterManual: appleAfter ? appleAfter.manual : null,
          }
        : null,
      google: r.google
        ? {
            region: r.google.region,
            currentCurrency: r.google.current.currencyCode,
            current: round(fromPlay(r.google.current).amount),
            targetCurrency: r.google.target.currencyCode,
            target: round(fromPlay(r.google.target).amount),
            inSync: r.google.inSync,
            after: googleAfter ? round(fromPlay(googleAfter).amount) : null,
          }
        : null,
    };
  });
}
