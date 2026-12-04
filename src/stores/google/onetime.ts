// Reading a Play one-time product's prices, and Play's own currency conversion. Writing comes with `apply`.
import { decimalToUnitsNanos, type PlayMoney } from '../../core/money.ts';
import type { PlayClient } from './client.ts';

export interface OneTimeProduct {
  productId: string;
  regionsVersion: { version: string };
  purchaseOptions: {
    purchaseOptionId: string;
    regionalPricingAndAvailabilityConfigs: { regionCode: string; price: PlayMoney; availability?: string }[];
  }[];
}

/** The product and its regional prices. The script expects exactly one purchase option, and so does this. */
export async function readOneTimeProduct(client: PlayClient, sku: string): Promise<{ product: OneTimeProduct; current: Map<string, PlayMoney> }> {
  // GET is camel-case `oneTimeProducts`; the PATCH must be lowercase `onetimeproducts` (the camel-case PATCH 404s).
  const product = await client.call<OneTimeProduct>('GET', `/oneTimeProducts/${sku}`);
  const [option, ...rest] = product.purchaseOptions;
  if (!option || rest.length) throw new Error(`expected 1 purchase option on ${sku}, found ${product.purchaseOptions.length}`);
  return { product, current: new Map(option.regionalPricingAndAvailabilityConfigs.map((c) => [c.regionCode, c.price])) };
}

/** Play's conversion of each base price to every region: price ("1.49") -> region -> local price. */
export async function convertPrices(
  client: PlayClient,
  currency: string,
  prices: Iterable<string>,
  /** Called with Play's regions version, which a subscription PATCH must name. */
  onVersion?: (version: string) => void,
): Promise<Map<string, Map<string, PlayMoney>>> {
  const out = new Map<string, Map<string, PlayMoney>>();
  for (const price of new Set(prices)) {
    const res = await client.call<{ convertedRegionPrices: Record<string, { regionCode: string; price: PlayMoney }>; regionVersion?: { version: string } }>(
      'POST',
      '/pricing:convertRegionPrices',
      { price: { currencyCode: currency, ...decimalToUnitsNanos(price) } },
    );
    out.set(price, new Map(Object.values(res.convertedRegionPrices).map((r) => [r.regionCode, r.price])));
    if (res.regionVersion?.version) onVersion?.(res.regionVersion.version);
  }
  return out;
}

/** Write the whole product back (all purchase options and regional prices). */
export async function patchOneTimeProduct(client: PlayClient, product: OneTimeProduct): Promise<void> {
  // Lowercase on purpose: Play routes the PATCH at `onetimeproducts` while the GET is `oneTimeProducts`, and the camel-case PATCH 404s.
  await client.call(
    'PATCH',
    `/onetimeproducts/${product.productId}?updateMask=purchaseOptions&regionsVersion.version=${encodeURIComponent(product.regionsVersion.version)}`,
    product,
  );
}
