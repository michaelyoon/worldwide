// Currencies fixed to another by law or a currency board: units per one unit of the anchor. The
// exchange-rate guard uses them to check a store price in the anchor currency against a country's
// own (Play sells most CFA countries in EUR; the App Store sells Bosnia in EUR). Only hard pegs belong
// here: a managed or official rate that the market has left (Bolivia's BOB 6.96 to the USD) would let
// the guard pass a rate it should catch. Loose bands (HKD 7.75-7.85) sit well inside the guard's range.
export const PEGS: Readonly<Record<string, { anchor: string; perAnchor: number }>> = {
  // Euro
  XOF: { anchor: 'EUR', perAnchor: 655.957 },
  XAF: { anchor: 'EUR', perAnchor: 655.957 },
  KMF: { anchor: 'EUR', perAnchor: 491.96775 },
  CVE: { anchor: 'EUR', perAnchor: 110.265 },
  BAM: { anchor: 'EUR', perAnchor: 1.95583 },
  STN: { anchor: 'EUR', perAnchor: 24.5 },
  XPF: { anchor: 'EUR', perAnchor: 119.33174 },
  // US dollar
  PAB: { anchor: 'USD', perAnchor: 1 },
  BSD: { anchor: 'USD', perAnchor: 1 },
  BMD: { anchor: 'USD', perAnchor: 1 },
  BZD: { anchor: 'USD', perAnchor: 2 },
  BBD: { anchor: 'USD', perAnchor: 2 },
  XCD: { anchor: 'USD', perAnchor: 2.7 },
  AWG: { anchor: 'USD', perAnchor: 1.79 },
  ANG: { anchor: 'USD', perAnchor: 1.79 },
  XCG: { anchor: 'USD', perAnchor: 1.79 },
  KYD: { anchor: 'USD', perAnchor: 0.833333 },
  DJF: { anchor: 'USD', perAnchor: 177.721 },
  ERN: { anchor: 'USD', perAnchor: 15 },
  JOD: { anchor: 'USD', perAnchor: 0.709 },
  SAR: { anchor: 'USD', perAnchor: 3.75 },
  AED: { anchor: 'USD', perAnchor: 3.6725 },
  QAR: { anchor: 'USD', perAnchor: 3.64 },
  OMR: { anchor: 'USD', perAnchor: 0.3845 },
  BHD: { anchor: 'USD', perAnchor: 0.376 },
  HKD: { anchor: 'USD', perAnchor: 7.8 },
  // Others
  BTN: { anchor: 'INR', perAnchor: 1 },
  NPR: { anchor: 'INR', perAnchor: 1.6 },
  LSL: { anchor: 'ZAR', perAnchor: 1 },
  NAD: { anchor: 'ZAR', perAnchor: 1 },
  SZL: { anchor: 'ZAR', perAnchor: 1 },
  FKP: { anchor: 'GBP', perAnchor: 1 },
  GIP: { anchor: 'GBP', perAnchor: 1 },
  SHP: { anchor: 'GBP', perAnchor: 1 },
};

/**
 * How many units of `to` one unit of `from` is worth, when the two are the same currency or fixed to
 * each other (directly, or through a shared anchor); undefined when nothing fixes them.
 */
export function fixedRate(from: string, to: string, pegs: Readonly<Record<string, { anchor: string; perAnchor: number }>> = PEGS): number | undefined {
  if (from === to) return 1;
  const f = pegs[from];
  const t = pegs[to];
  if (f?.anchor === to) return 1 / f.perAnchor;
  if (t?.anchor === from) return t.perAnchor;
  if (f && t && f.anchor === t.anchor) return t.perAnchor / f.perAnchor;
  return undefined;
}
