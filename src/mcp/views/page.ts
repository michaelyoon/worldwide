// The plan page: one self-contained HTML page of a plan's countries, used three ways.
// - The MCP App view, in a client that shows one (the Claude desktop app): the host passes it the
//   plan tool's result, and the page asks the server for this data (plan_countries).
// - A local file (`plan_page` over MCP, `worldwide plan --html` in a terminal): the same page with
//   this data written into it, opened in a browser.
// - A claude.ai artifact, which Claude publishes from that file when the person asks. So the page
//   follows the artifact rules: everything inline, a short title, light and dark tokens, no
//   horizontal page scroll at phone width.
import type { Plan } from '../../api/project.ts';
import { rowJson } from '../../cli/output.ts';
import { effectivePrice, isChange, percent, rowStory, summarize } from '../../core/describe.ts';
import { fromPlay, shown } from '../../core/money.ts';
import planViewImport from './plan.html' with { type: 'text' };

// Imported as text, so a string at run time; Bun's types declare every .html import as a bundle.
export const PLAN_VIEW_HTML = planViewImport as unknown as string;

const PRODUCT_TYPE: Record<Plan['productType'], string> = { iap: 'In-app purchase', 'paid-app': 'Paid app', subscription: 'Subscription' };

/** What the page shows for a plan. `canApply`: offer the Apply button (only the MCP App view in a client that keeps app-only tools from the model). */
export function planPageData(plan: Plan, options: { canApply: boolean }) {
  const base = plan.config.base;
  const stores = {
    apple: plan.rows.some((r) => r.apple !== undefined),
    google: plan.rows.some((r) => r.google !== undefined || r.playByHand !== undefined),
  };
  const story = { base, bands: plan.bands, tolerance: plan.config.method.tolerance, stores };
  const money = (price: string) => (base.currency === 'USD' ? `$${price}` : `${base.currency} ${price}`);
  // Bands that snap to the same price read as one: "$0.29 under 30%", not "$0.29, $0.29".
  const bands = plan.bands.filter((b, i) => plan.bands[i + 1]?.price !== b.price);
  return {
    app: plan.appName ?? plan.app,
    product: plan.product,
    productType: PRODUCT_TYPE[plan.productType],
    base: money(base.price),
    bands: bands.map((b, i) => `${money(b.price)} under ${percent(b.below)}${i === 0 ? ' of US prices' : ''}`).join(', '),
    tolerance: `±${Math.round(plan.config.method.tolerance * 100)}%`,
    ...stores,
    summary: summarize(plan.rows),
    canApply: options.canApply && plan.rows.some(isChange),
    createdAt: plan.createdAt,
    dataset: plan.dataset.name,
    countries: plan.rows.map((r) => ({
      ...rowJson(r, base),
      story: rowStory(r, story),
      // For the page's flag.
      iso2: r.country?.iso2 ?? null,
      usd: effectivePrice(r, base.price),
      // Prices as the stores show them: "EUR 5.99", "JPY 600".
      apple: r.apple ? { current: shown(r.apple.current), target: shown(r.apple.target), inSync: r.apple.inSync } : null,
      google: r.google ? { region: r.google.region, current: shown(fromPlay(r.google.current)), target: shown(fromPlay(r.google.target)), inSync: r.google.inSync } : null,
      playByHand: r.playByHand ? { target: shown(fromPlay(r.playByHand.target)) } : null,
    })),
  };
}

/**
 * The page as a file: the plan's data written into it, so it renders with no host and no network.
 * It holds the plan's prices, product IDs and app name; never credentials.
 */
export function planPage(plan: Plan): string {
  const data = planPageData(plan, { canApply: false });
  // `<` escaped, so no string in the data can close the script element.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const title = `${plan.product} prices`.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] as string);
  const page = PLAN_VIEW_HTML.replace('<title>Worldwide plan</title>', `<title>${title}</title>`).replace(
    '</head>',
    `<script type="application/json" id="plan-data">${json}</script>\n</head>`,
  );
  if (!page.includes('id="plan-data"') || !page.includes(`<title>${title}</title>`)) throw new Error('the plan page template has changed: its title or head was not found');
  return page;
}
