// A new config file's text, with comments, from a few answers: what `init` and the desktop app's
// setup write. The tolerance explanation is here too, since both show it.

/** What a new config needs. */
export interface ConfigAnswers {
  app: string;
  /** The app's name as people know it; `app` is the ID made from it. */
  name?: string;
  product: string;
  /** iap (the default), paid-app (no product IDs), or subscription. */
  type: 'iap' | 'paid-app' | 'subscription';
  /** A subscription's: whether a lower price also moves people already subscribed. */
  existingSubscribers?: 'keep' | 'lower';
  price: string;
  /**
   * The App Store Connect key: one JSON file (`keyFile`, with key, key_id and issuer_id), or the
   * .p8 file Apple gives you with its key ID and issuer ID.
   */
  apple?: { bundleId: string; productId?: string } & ({ keyFile: string } | { p8File: string; keyId: string; issuerId: string });
  /** basePlanId: a subscription's base plan on Play. */
  google?: { packageName: string; productId?: string; basePlanId?: string; serviceAccountFile?: string; serviceAccountEnv?: string };
  tolerance: number;
  /**
   * Which stores the product itself is on, when not every store the app uses (setup with several
   * products, where the first may be on one store only). The credentials are written either way.
   */
  productStores?: { apple: boolean; google: boolean };
}

/** Inclusive in-sync range for a target at a tolerance, in whole units: 170 at 10% -> [153, 187]. */
export const toleranceRange = (target: number, t: number): [number, number] => [Math.ceil(target * (1 - t) - 1e-9), Math.floor(target * (1 + t) + 1e-9)];

export function toleranceExplanation(): string {
  const [lo, hi] = toleranceRange(170, 0.1);
  return [
    'plan works out each target price from the stores\' own conversion today, and that',
    'moves with exchange rates. Play keeps a price fixed once set, so a few weeks after',
    'an apply, a Play price written as INR 170 may have a target of INR 160 (Play also',
    'rounds to steps like INR 10). Without a tolerance, every run would rewrite prices.',
    '',
    'The tolerance is how far a live price may sit from its target and still count as',
    'in sync. Outside it, plan lists a change and apply rewrites the price.',
    '',
    `At ±10%, for India's Play target of INR 170: INR ${lo}-${hi} is in sync, and INR 150`,
    'or 190 would be rewritten. A country still at its old default price (INR 550) is',
    'far outside any tolerance, so it is always written.',
    '',
    'Smaller: prices follow exchange rates more closely, with more frequent writes.',
    'Larger: fewer writes, prices drift further first. One app, five days after its',
    'first apply: 8 Play prices had moved 0.2-6%, all inside ±10%.',
  ].join('\n');
}

const q = (s: string) => JSON.stringify(s);
/** The config file text, with comments. */
export function renderConfig(a: ConfigAnswers): string {
  const lines = [
    '# worldwide config. `worldwide plan` shows what would change; `worldwide apply` writes it.',
    '# Prices are in the base currency; each store converts them to local prices itself.',
    `app: ${q(a.app)}`,
    ...(a.name && a.name !== a.app ? [`name: ${q(a.name)}  # as shown in the desktop app; app above names this app's files and stays as it is`] : []),
    'products:',
    `  - id: ${q(a.product)}`,
  ];
  if (a.type === 'paid-app') {
    lines.push("    type: paid-app  # the app's own price. Play has no API for it: plan lists Play prices to set by hand.");
  }
  if (a.type === 'subscription') {
    lines.push('    type: subscription  # one billing period; on Play, the base plan named below');
    lines.push(
      a.existingSubscribers === 'lower'
        ? '    existingSubscribers: lower  # a lower price also moves people already subscribed; a higher one never does'
        : '    existingSubscribers: keep  # a new price is for new subscribers; people already subscribed keep theirs',
    );
  }
  lines.push(`    base: { territory: USA, currency: USD, price: ${q(a.price)} }`);
  const id = (productId: string | undefined) => (productId ? `, productId: ${q(productId)}` : '');
  if (a.apple && a.productStores?.apple !== false) lines.push(`    apple: { bundleId: ${q(a.apple.bundleId)}${id(a.apple.productId)} }`);
  if (a.google && a.productStores?.google !== false) lines.push(`    google: { packageName: ${q(a.google.packageName)}${id(a.google.productId)}${a.google.basePlanId ? `, basePlanId: ${q(a.google.basePlanId)}` : ''} }`);
  lines.push(
    '    # Per-country prices that always win, e.g. IND: 1.99, or POL: default to leave a country alone.',
    '    overrides: {}',
    '',
    `# A live price within ${Math.round(a.tolerance * 100)}% of its target counts as in sync, so exchange-rate drift alone`,
    "# doesn't rewrite prices on every run.",
    `tolerance: ${a.tolerance}`,
    '',
    '# The default method: World Bank price-level bands at 0.2x / 0.3x / 0.4x / 0.5x of the base price,',
    '# high-income countries never banded. Uncomment to change it.',
    '# method:',
    '#   bands:',
    '#     - { below: 0.2, multiplier: 0.2 }',
    '#     - { below: 0.3, multiplier: 0.3 }',
    '#     - { below: 0.45, multiplier: 0.4 }',
    '#     - { below: 0.6, multiplier: 0.5 }',
    '#   excludedIncome: [High income]',
    '',
    '# Paths are relative to this file. Keep the key files out of git.',
    'credentials:',
  );
  if (a.apple && 'keyFile' in a.apple) lines.push(`  apple: { keyFile: ${q(a.apple.keyFile)} }  # JSON with key (the .p8 contents), key_id, issuer_id`);
  else if (a.apple) lines.push(`  apple: { p8File: ${q(a.apple.p8File)}, keyId: ${q(a.apple.keyId)}, issuerId: ${q(a.apple.issuerId)} }`);
  if (a.google) {
    lines.push(
      a.google.serviceAccountEnv
        ? `  google: { serviceAccountEnv: ${q(a.google.serviceAccountEnv)} }  # env var holding the service-account JSON, base64`
        : `  google: { serviceAccountFile: ${q(a.google.serviceAccountFile ?? 'secrets/play-service-account.json')} }`,
    );
  }
  if (!a.apple && !a.google) lines.push('  {}');
  return `${lines.join('\n')}\n`;
}
