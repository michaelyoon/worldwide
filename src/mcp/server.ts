// The MCP server: Worldwide as tools for an agent, over stdio (`worldwide mcp`). A front end
// like the CLI, over the same library interface.
//
// Three kinds of tool:
// - Reads: plan, explain_country, check, history, check_access, list_store_products. They read the
//   stores and the local history and change nothing.
// - Local config writes: create_config, add_product, edit_config. Every edit is validated as a
//   whole config before the file is written, as in the app.
// - Store writes: apply, restore, create_store_product. Each asks the person directly, through the
//   client's own dialog (MCP elicitation), so the agent can't answer for them. A client that can't
//   ask is refused, and told how to apply from a terminal or the app instead. apply takes only a
//   plan this server made and the agent has seen, and refuses it if live prices changed since.
//
// No tool returns a credential value: key files are named by path and read only to sign requests.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { listAppStoreProducts, listPlayProducts } from '../api/catalog.ts';
import { createStoreProducts } from '../api/create.ts';
import { explainError } from '../api/errors.ts';
import { type ApplyResult, openProject, type OpenOptions, type Plan, type RestoreChange, type RestoreResult, savePlan, type StoreChoice } from '../api/project.ts';
import { checkAccess, checkProductAccess, createConfig } from '../api/setup.ts';
import { addProduct, type NewProduct } from '../config/add-product.ts';
import { ConfigEditor } from '../config/edit.ts';
import { DEFAULT_CONFIG_FILE, loadConfig, selectProduct } from '../config/load.ts';
import type { ConfigAnswers } from '../config/new.ts';
import { INCOME_GROUPS } from '../config/steps.ts';
import { isChange, reasonText, statusExplanation, summarize, warningText } from '../core/describe.ts';
import { fromPlay, label } from '../core/money.ts';
import type { PlanRow } from '../core/plan.ts';
import { rowJson, renderWrites } from '../cli/output.ts';
import { dataDir } from '../storage.ts';
import { VERSION } from '../run.ts';
import SETUP_GUIDE from '../guides/setup.md' with { type: 'text' };
import { PLAN_VIEW_HTML, planPage, planPageData } from './views/page.ts';

export interface ServerOptions {
  /** The config tools use when they name none: `pricing.yaml` in the working directory by default. */
  config?: string;
  /** Where relative paths resolve: the working directory by default. */
  cwd?: string;
  /** Diagnostic lines (what the client supports); `runStdio` sends them to stderr, the client's MCP log. */
  log?: (line: string) => void;
}

/** How long a store write waits for the person to answer its confirmation. */
const CONFIRM_TIMEOUT_MS = 30 * 60_000;
/**
 * Store writes: Claude Code asks the person before every call, in every permission mode, with no
 * "don't ask again", and its auto-mode classifier never decides them. Other clients ignore it;
 * the server's own confirmation (elicitation) still asks either way.
 */
const ASK_FIRST = { 'anthropic/requiresUserInteraction': true };
/**
 * The plan view: an MCP App, which hosts that support MCP Apps (the Claude desktop app,
 * claude.ai) show beside the plan tool's result. Other hosts ignore it and show the text.
 */
const PLAN_VIEW = 'ui://worldwide/plan.html';
const MCP_APP_MIME = 'text/html;profile=mcp-app';
/** What a client announces when it shows MCP Apps, and so keeps app-only tools from the model. */
const UI_EXTENSION = 'io.modelcontextprotocol/ui';
/** Plans kept per session, newest last. */
const MAX_PLANS = 20;

const INSTRUCTIONS = `Worldwide sets purchasing-power-adjusted prices for an app's in-app purchases, subscriptions and paid-app price on the App Store and Google Play, from World Bank price levels. Everything runs locally; store credentials stay on this machine.

Typical flow: plan (reads the stores, changes nothing) -> show the user the changes -> apply with the plan's planId. apply, restore and create_store_product ask the user directly to confirm; never claim a write happened unless the tool says it was applied and verified. To change the pricing, use edit_config (validated edits to pricing.yaml), then plan again. explain_country says why one country gets its price.

Seeing every country: a client that shows MCP Apps (the Claude desktop app) shows the plan as a table under plan's result, with its own Apply button. Elsewhere (Claude Code), plan_page writes the same table as a local HTML page; open it in the browser. Publishing that page (as a claude.ai artifact, for a phone or to share) puts the plan's prices and product IDs online: offer it when it would help, and do it only when the user asks, never by default.

Setting up a new app: read setup_guide first. It says what to ask the person, what they do in App Store Connect and Play Console, and which tools to call. In short: list_store_products (with key files) shows what the app already sells; create_config writes pricing.yaml; check_access checks the keys against the stores. Never read a key file's contents.`;

type Stored = { plan: Plan; open: OpenOptions };

/** Build the server. `runStdio` connects it to stdin and stdout. */
export function createServer(options: ServerOptions = {}): McpServer {
  const cwd = options.cwd ?? process.cwd();
  const path = (p: string | undefined) => (p === undefined ? resolve(cwd, options.config ?? DEFAULT_CONFIG_FILE) : isAbsolute(p) ? p : resolve(cwd, p));
  const plans = new Map<string, Stored>();
  const server = new McpServer({ name: 'worldwide', version: VERSION }, { instructions: INSTRUCTIONS, capabilities: { tools: {} } });

  const openOptions = (a: { config?: string | undefined; product?: string | undefined; store?: StoreChoice | undefined }): OpenOptions => ({
    config: path(a.config),
    ...(a.product !== undefined ? { product: a.product } : {}),
    ...(a.store !== undefined ? { store: a.store } : {}),
  });

  const remember = (plan: Plan, open: OpenOptions): string => {
    const id = `plan-${randomBytes(4).toString('hex')}`;
    plans.set(id, { plan, open });
    while (plans.size > MAX_PLANS) plans.delete(plans.keys().next().value as string);
    return id;
  };

  /** The newest plan this session made for the config and product, if any. */
  const latestPlan = (open: OpenOptions): Plan | undefined =>
    [...plans.values()].reverse().find((s) => s.open.config === open.config && (open.product === undefined || s.plan.product === open.product))?.plan;

  /**
   * Refuse a store write before anything starts when the client can't ask the person directly.
   * `fallback` says how to do it without the agent.
   */
  const requireAsking = (fallback: () => string): void => {
    if (server.server.getClientCapabilities()?.elicitation?.form) return;
    throw new Refused(
      `Not written: this client can't ask you to confirm directly (MCP elicitation), and Worldwide writes to the stores only with your own confirmation. ${fallback()}`,
    );
  };

  /**
   * Whether the client shows MCP Apps. Such a client keeps a tool marked `visibility: ['app']` from
   * the model, so only a click in the view can call it. The view's Apply rests on this.
   */
  const showsViews = (): boolean => server.server.getClientCapabilities()?.extensions?.[UI_EXTENSION] !== undefined;
  /** Plans and snapshots with a write from the view under way, so a second click is refused. */
  const applying = new Set<string>();
  /** Snapshots the view's Apply took, and the product each belongs to: the only ones the view's Restore puts back. */
  const viewSnapshots = new Map<string, OpenOptions>();

  server.server.oninitialized = () => {
    const client = server.server.getClientVersion();
    const caps = server.server.getClientCapabilities();
    // One line in the client's MCP log, for working out what a client supports. No user data.
    options.log?.(`worldwide mcp: client ${client?.name ?? '?'} ${client?.version ?? ''}; MCP Apps: ${showsViews() ? 'yes' : 'no'}; elicitation: ${caps?.elicitation?.form ? 'yes' : 'no'}`);
    if (showsViews()) registerViewWrites();
  };

  /** Ask the person, through the client's own dialog. True only when they accept. */
  const ask = async (message: string): Promise<boolean> => {
    const r = await server.server.elicitInput({ mode: 'form', message, requestedSchema: { type: 'object', properties: {} } }, { timeout: CONFIRM_TIMEOUT_MS });
    return r.action === 'accept';
  };

  // ---- reads ----

  const target = {
    config: z.string().optional().describe(`Path to the app's config file (default: ${DEFAULT_CONFIG_FILE} in the working directory).`),
    product: z.string().optional().describe('Product id in the config; needed when it has more than one.'),
  };
  const store = z.enum(['apple', 'google', 'both']).optional().describe('Plan and write only this store (default both). Both are still read.');

  server.registerTool(
    'plan',
    {
      title: 'Plan prices',
      description:
        "Compare the config with live store prices and list what apply would change, country by country, with the reason for each. Reads the stores; changes nothing. Returns a planId for apply. Countries left at full price (high income, failed data guards, no data) are listed too. detail 'all' returns every country.",
      inputSchema: { ...target, store, detail: z.enum(['changes', 'all']).optional().describe("'changes' (default): changed countries in full, the rest counted. 'all': every country.") },
      annotations: { readOnlyHint: true, openWorldHint: true },
      // The legacy key too, for hosts from before `_meta.ui`.
      _meta: { ui: { resourceUri: PLAN_VIEW }, 'ui/resourceUri': PLAN_VIEW },
    },
    (a) =>
      run(async () => {
        const open = openOptions(a);
        const plan = await openProject(open).plan();
        const planId = remember(plan, open);
        return { planId, ...planView(plan, a.detail ?? 'changes'), next: next(plan, showsViews()) };
      }),
  );

  server.registerTool(
    'plan_countries',
    {
      title: 'Plan countries (for the plan view)',
      description:
        "Every country of a plan this session made, for the plan view to show. Reads nothing new. Agents: use plan with detail 'all' instead.",
      inputSchema: { planId: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: false },
      // Called by the view, not the model, in hosts that support MCP Apps.
      _meta: { ui: { resourceUri: PLAN_VIEW, visibility: ['app'] } },
    },
    (a) =>
      run(async () => {
        const stored = plans.get(a.planId);
        if (!stored) throw new Refused(`No plan ${a.planId} in this session. Plan again.`);
        // The view offers Apply only where apply_from_view exists.
        return planPageData(stored.plan, { canApply: showsViews() });
      }),
  );

  server.registerTool(
    'plan_page',
    {
      title: 'Save a plan as a page',
      description:
        "Write a plan from this session as one self-contained HTML page (every country, with filters, sorting and each country's reason) and return its path, for a client that doesn't show the plan view, such as Claude Code: open it in the browser. Reads nothing new. The page holds the plan's prices, product IDs and app name, never credentials. Publishing it (for example as a claude.ai artifact) stores that online: offer it when a link would help (a phone, sharing), and publish only when the person asks.",
      inputSchema: { planId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        const stored = plans.get(a.planId);
        if (!stored) throw new Refused(`No plan ${a.planId} in this session. Plan again.`);
        const dir = join(dataDir(), 'plans');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${a.planId}.html`);
        await Bun.write(file, planPage(stored.plan));
        return {
          path: file,
          next: `Open it in the browser (macOS: open ${shellQuote(file)}). It works offline and changes nothing. If the person wants it on a phone or to share it, offer to publish it as a claude.ai artifact (private until they share it); do that only when they ask.`,
        };
      }),
  );

  server.registerResource(
    'Plan view',
    PLAN_VIEW,
    { title: 'Plan view', description: "A plan's countries: what changes, each store's price, and why.", mimeType: MCP_APP_MIME },
    () => ({
      // No network access: the view gets everything through the host. prefersBorder: it has no frame of its own.
      contents: [{ uri: PLAN_VIEW, mimeType: MCP_APP_MIME, text: PLAN_VIEW_HTML, _meta: { ui: { csp: {}, prefersBorder: true } } }],
    }),
  );

  server.registerTool(
    'explain_country',
    {
      title: 'Explain a country',
      description:
        "Why one country gets its price: its World Bank price level and income group, its band or the rule that left it at full price, and its current and target price on each store, with its recent history. Uses this session's latest plan for the config, or plans first.",
      inputSchema: { ...target, country: z.string().describe('ISO 3166 alpha-3 or alpha-2 code, or the English name: IND, IN or India.') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        const open = openOptions(a);
        const plan = latestPlan(open) ?? (await openProject(open).plan());
        const row = findRow(plan.rows, a.country);
        if (!row) throw new Refused(`No country ${a.country} in the plan. Use an ISO 3166 code (IND, IN) or the English name.`);
        const history = openProject({ ...open, product: plan.product }).countryHistory(row.key, 10);
        return {
          app: plan.app,
          product: plan.product,
          planCreatedAt: plan.createdAt,
          explanation: statusExplanation(row, `$${plan.config.base.price}`),
          ...rowJson(row, plan.config.base),
          history: history.map((h) => ({
            at: h.at,
            command: h.command,
            status: h.status,
            appStore: h.apple_current !== null ? { now: h.apple_current, target: h.apple_target, after: h.apple_after, currency: h.apple_current_currency } : null,
            googlePlay: h.google_current !== null ? { now: h.google_current, target: h.google_target, after: h.google_after, currency: h.google_current_currency } : null,
          })),
        };
      }),
  );

  server.registerTool(
    'check',
    {
      title: 'Check for drift',
      description:
        'Drift detection: live prices outside the tolerance (and whether the price or its target moved), countries whose band or income group changed since the last apply, prices the last apply reported as not taken, and an out-of-date dataset. Reads the stores; changes nothing.',
      inputSchema: target,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        const project = openProject(openOptions(a));
        const r = await project.check();
        return {
          app: project.app,
          product: project.product,
          inSync: r.findings.length === 0,
          lastApply: r.lastApply,
          dataset: { name: r.dataset.name, retrievedAt: r.dataset.retrievedAt, ageDays: r.dataset.ageDays, stale: r.dataset.stale },
          findings: r.findings,
          notes: r.notes,
          ...(r.historyReadError ? { historyReadError: r.historyReadError } : {}),
        };
      }),
  );

  server.registerTool(
    'history',
    {
      title: 'Run history',
      description: "Past runs (plans, checks, applies, restores), newest first, and the snapshots restore can go back to. With a country, that country's prices over time instead.",
      inputSchema: { ...target, country: z.string().optional().describe('ISO3, ISO2 or English name.'), limit: z.number().int().min(1).max(200).optional() },
      annotations: { readOnlyHint: true },
    },
    (a) =>
      run(async () => {
        const project = openProject(openOptions(a));
        if (a.country) return { app: project.app, product: project.product, country: a.country, rows: project.countryHistory(a.country, a.limit ?? 20) };
        return { app: project.app, product: project.product, runs: project.runs(a.limit ?? 20), snapshots: project.snapshots() };
      }),
  );

  server.registerTool(
    'setup_guide',
    {
      title: 'Setup guide',
      description:
        "How to set Worldwide up for an app with the person, step by step: what to find in their repository, what they do in App Store Connect and Play Console to make keys, what to ask them, which tools to call, and what the common errors mean. Read it before setting up an app that has no config yet. Returns Markdown.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => ({ content: [{ type: 'text', text: SETUP_GUIDE }] }),
  );

  server.registerTool(
    'check_access',
    {
      title: 'Check store access',
      description:
        "Check the config's App Store Connect key and Google Play service account against the stores, step by step, stopping at the first failure with how to fix it. Reads only. Whether a key may write can't be checked without writing.",
      inputSchema: target,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) => run(async () => checkAccess({ config: path(a.config), ...(a.product !== undefined ? { product: a.product } : {}) })),
  );

  const appleKey = z
    .union([z.strictObject({ keyFile: z.string() }), z.strictObject({ p8File: z.string(), keyId: z.string(), issuerId: z.string() })])
    .describe('The App Store Connect key: a JSON file with key, key_id and issuer_id, or the .p8 file with its key ID and issuer ID.');
  const playKey = z.union([z.strictObject({ serviceAccountFile: z.string() }), z.strictObject({ serviceAccountEnv: z.string() })]).describe('The Google Play service account JSON file, or an env var holding it base64-encoded.');

  server.registerTool(
    'list_store_products',
    {
      title: 'List store products',
      description:
        "What an app already sells on each store: in-app purchases, subscriptions (with Play base plans) and, on the App Store, the app's own price, each with its US price and state. Give a config, or (before one exists) the app's IDs and key files. Reads only.",
      inputSchema: {
        config: target.config,
        apple: z.object({ bundleId: z.string(), credentials: appleKey }).optional(),
        google: z.object({ packageName: z.string(), credentials: playKey }).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        let apple = a.apple;
        let google = a.google;
        let dir = cwd;
        if (!apple && !google) {
          const loaded = loadConfig(path(a.config));
          dir = loaded.dir;
          const creds = loaded.file.credentials;
          const firstApple = loaded.file.products.find((p) => p.apple)?.apple;
          const firstGoogle = loaded.file.products.find((p) => p.google)?.google;
          if (firstApple && creds.apple) apple = { bundleId: firstApple.bundleId, credentials: creds.apple };
          if (firstGoogle && creds.google) google = { packageName: firstGoogle.packageName, credentials: creds.google as z.infer<typeof playKey> };
        }
        if (!apple && !google) throw new Refused('Give the app on at least one store: its bundle ID and App Store Connect key, or its package name and service account.');
        const out: Record<string, unknown> = {};
        if (apple) {
          const r = await listAppStoreProducts({ credentials: apple.credentials, dir, bundleId: apple.bundleId }).catch((e: Error) => ({ error: e.message }));
          out.appStore = r;
        }
        if (google) out.googlePlay = await listPlayProducts({ credentials: google.credentials, dir, packageName: google.packageName }).then((products) => ({ products }), (e: Error) => ({ error: e.message }));
        return out;
      }),
  );

  // ---- local config writes ----

  const price = z.string().regex(/^\d*\.?\d{0,2}$/, 'a price in US dollars, such as 4.99').describe('US dollars, such as "4.99".');
  const productFields = {
    type: z.enum(['iap', 'paid-app', 'subscription']).describe("iap: a non-consumable in-app purchase (Play: one-time product). paid-app: the app's own price (no product IDs). subscription: one auto-renewing subscription (Play: one base plan)."),
    price: price.describe('The base price in US dollars, such as "4.99": what the United States pays, and what bands are shares of.'),
    existingSubscribers: z
      .enum(['keep', 'lower'])
      .optional()
      .describe('A subscription only, and required: keep (a new price is for new subscribers only) or lower (a lower price also moves people already subscribed). Ask the user.'),
  };

  server.registerTool(
    'create_config',
    {
      title: 'Create a config',
      description:
        "Write a new config file (pricing.yaml) for an app, with comments, from the app's IDs, its first product and the key file paths. Refuses to overwrite one. Key files are named by path (relative to the config), never copied or read into the output. Ask the user for the drift tolerance (default 10%: a live price within 10% of its target counts as in sync).",
      inputSchema: {
        path: z.string().optional().describe(`Where to write it (default: ${DEFAULT_CONFIG_FILE} in the working directory).`),
        app: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe('A fixed ID for the app, lowercase with hyphens (it names recordings and snapshots), such as example-app.'),
        name: z.string().optional().describe('The app name as people know it, such as Example App.'),
        product: z.string().describe('A local ID for the first product, such as premium.'),
        ...productFields,
        apple: z
          .object({ bundleId: z.string(), productId: z.string().optional().describe('Not for a paid app.') })
          .and(appleKey)
          .optional(),
        google: z
          .object({ packageName: z.string(), productId: z.string().optional().describe('Not for a paid app.'), basePlanId: z.string().optional().describe('A subscription only, and required on Play.') })
          .and(z.union([z.object({ serviceAccountFile: z.string() }), z.object({ serviceAccountEnv: z.string() })]))
          .optional(),
        tolerancePercent: z.number().min(1).max(50).optional().describe('Drift tolerance in percent (default 10).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        if (!a.apple && !a.google) throw new Refused('Give at least one store.');
        const answers: ConfigAnswers = {
          app: a.app,
          ...(a.name ? { name: a.name } : {}),
          product: a.product,
          type: a.type,
          price: a.price,
          ...(a.existingSubscribers ? { existingSubscribers: a.existingSubscribers } : {}),
          ...(a.apple ? { apple: stripUndefined(a.apple) as NonNullable<ConfigAnswers['apple']> } : {}),
          ...(a.google ? { google: stripUndefined(a.google) } : {}),
          tolerance: (a.tolerancePercent ?? 10) / 100,
        };
        const file = path(a.path);
        mkdirSync(resolve(file, '..'), { recursive: true });
        const r = createConfig(file, answers);
        return { ...r, next: 'Run check_access to check the keys, then plan.' };
      }),
  );

  server.registerTool(
    'add_product',
    {
      title: 'Add a product',
      description:
        "Add a product to an existing config: another in-app purchase or subscription, or a paid app's own price. It shares the app's bands and keys. Refuses an ID the config already has. To create the product on the stores as well, call create_store_product afterwards.",
      inputSchema: {
        config: target.config,
        id: z.string().optional().describe('Local ID (default: the store product ID, or app for a paid app).'),
        ...productFields,
        apple: z.object({ bundleId: z.string(), productId: z.string().optional() }).optional(),
        google: z.object({ packageName: z.string(), productId: z.string().optional(), basePlanId: z.string().optional() }).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        const p: NewProduct = {
          type: a.type,
          price: a.price,
          ...(a.id ? { id: a.id } : {}),
          ...(a.existingSubscribers ? { existingSubscribers: a.existingSubscribers } : {}),
          ...(a.apple ? { apple: stripUndefined(a.apple) } : {}),
          ...(a.google ? { google: stripUndefined(a.google) } : {}),
        };
        const id = addProduct(path(a.config), p);
        return { added: id, config: path(a.config), next: `Run check_access with product ${id}, then plan.` };
      }),
  );

  const band = z.union([
    z.strictObject({ below: z.number().gt(0), multiplier: z.number().gt(0).lte(1) }),
    z.strictObject({ below: z.number().gt(0), price }),
  ]);
  const edit = z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('basePrice'), price }),
    z.strictObject({ op: z.literal('floor'), price: price.nullable().describe('null removes the floor.') }),
    z.strictObject({ op: z.literal('tolerance'), percent: z.number().min(1).max(50) }),
    z.strictObject({
      op: z.literal('bands'),
      bands: z.array(band).min(1).describe('Every band, replacing the current ones: a country whose price level is below `below` pays `multiplier` x the base price (snapped to a valid price with the base price\'s ending), or an explicit `price`.'),
    }),
    z.strictObject({ op: z.literal('excludedIncome'), groups: z.array(z.enum(INCOME_GROUPS)).describe('Income groups never discounted. The default is High income.') }),
    z.strictObject({
      op: z.literal('override'),
      country: z.string().describe('ISO3, ISO2 or English name.'),
      price: z.union([price, z.literal('default'), z.null()]).describe('A base-currency price; "default" for the store\'s own conversion of the base price; null to remove the override.'),
    }),
    z.strictObject({ op: z.literal('name'), name: z.string().nullable() }),
    z.strictObject({ op: z.literal('existingSubscribers'), value: z.enum(['keep', 'lower']) }),
    z.strictObject({ op: z.literal('restoreDefaults'), overrides: z.boolean().describe('Also remove every per-country price.') }),
  ]);

  server.registerTool(
    'edit_config',
    {
      title: 'Edit the config',
      description:
        "Change the pricing in the config file, keeping its comments: base price, lowest price (floor), tolerance, bands, income groups never discounted, per-country prices, the app's name, and what happens to existing subscribers. The edits apply in order and are validated as a whole; if any fails, the file is left unchanged. save false shows the result without writing it. Then run plan to see the new prices.",
      inputSchema: { ...target, edits: z.array(edit).min(1), save: z.boolean().optional().describe('Write the file (default true).') },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        const open = openOptions(a);
        const editor = ConfigEditor.open(open.config, a.product);
        const done: string[] = [];
        for (const e of a.edits) {
          try {
            done.push(applyEdit(editor, e, (c) => resolveCountry(c, latestPlan(open)?.rows)));
          } catch (err) {
            throw new Refused(`Nothing saved: ${describeEdit(e)} failed: ${(err as Error).message}`);
          }
        }
        const save = a.save ?? true;
        if (save && editor.dirty) editor.save();
        return { saved: save && editor.savedOnce, config: open.config, product: editor.product().id, edits: done, ...(save ? {} : { text: editor.text() }), next: 'Run plan to see the prices this gives.' };
      }),
  );

  // ---- store writes ----

  server.registerTool(
    'apply',
    {
      title: 'Apply a plan',
      description:
        "Write a plan's prices to the stores. Takes a planId from plan; show the user the plan's changes first. Asks the user to confirm in their client, takes a snapshot of the current prices (restore puts them back), writes, then re-reads every store and lists any price that did not take. Refused if live prices or the config changed since the plan: plan again.",
      inputSchema: { planId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: ASK_FIRST,
    },
    (a) =>
      run(async () => {
        const stored = plans.get(a.planId);
        if (!stored) throw new Refused(`No plan ${a.planId} in this session. Run plan, show the user its changes, then apply its planId.`);
        const { plan, open } = stored;
        requireAsking(() => {
          const file = join(dataDir(), 'plans', `${a.planId}.json`);
          mkdirSync(join(dataDir(), 'plans'), { recursive: true });
          savePlan(plan, file);
          const view = showsViews() ? 'The person can also click Apply in the plan view under the plan, which asks them there. ' : '';
          return `${view}To apply this plan yourself, run in a terminal:\n  worldwide apply ${shellQuote(file)} -c ${shellQuote(open.config)} -p ${shellQuote(plan.product)}\nor review and apply it in the Worldwide app.`;
        });
        return applyOutcome(a.planId, await openProject({ ...open, product: plan.product }).apply({ plan, confirm: (pending) => ask(applyMessage(pending.plan)) }));
      }),
  );

  /** An apply's result, for the agent or the view; a plan that was applied can't be applied again. */
  function applyOutcome(planId: string, r: ApplyResult) {
    switch (r.outcome) {
      case 'stale':
        return { applied: false, reason: 'Live prices or the config changed since this plan, so it was not applied. Run plan again and show the user the new changes.', changed: r.stale };
      case 'declined':
        return { applied: false, reason: 'The user declined. Nothing was written.' };
      case 'nothing-to-apply':
        return { applied: false, reason: 'Nothing to apply: the stores already match the plan.' };
      case 'dry-run':
        return { applied: false };
      case 'applied':
        plans.delete(planId);
        return {
          applied: true,
          verified: r.didNotTake.length === 0,
          didNotTake: r.didNotTake,
          notMoved: r.notMoved ?? null,
          snapshot: r.snapshot ?? null,
          note: r.didNotTake.length
            ? `Some prices did not take. restore with snapshot ${r.snapshot} puts the previous prices back.`
            : 'Verified: every store written now matches the plan. Prices take a few hours to reach devices.',
          recording: r.run.recording ?? null,
        };
    }
  }

  /**
   * The plan view's Apply, for clients that show MCP Apps and so keep this tool from the
   * model: the person clicks Apply in the view and confirms there, which stands in for elicitation
   * in a client without it (the Claude desktop app). Registered only for such clients.
   */
  function registerViewWrites() {
    server.registerTool(
      'apply_from_view',
      {
        title: 'Apply a plan from the plan view',
        description: "For the plan view only: writes a plan's prices after the person clicks Apply in the view and confirms there. Agents use apply.",
        inputSchema: { planId: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        _meta: { ui: { resourceUri: PLAN_VIEW, visibility: ['app'] } },
      },
      (a) =>
        run(async () => {
          if (!showsViews()) throw new Refused('Not written: only the plan view can apply this way.');
          const stored = plans.get(a.planId);
          if (!stored) throw new Refused(`No plan ${a.planId} in this session: it was applied already, or the server restarted. Ask Claude to plan again.`);
          if (applying.has(a.planId)) throw new Refused('This plan is being applied already.');
          applying.add(a.planId);
          try {
            const { plan, open } = stored;
            // The person's click in the view, and their confirmation there, are the confirmation.
            const r = await openProject({ ...open, product: plan.product }).apply({ plan, confirm: () => true });
            if (r.outcome === 'applied' && r.snapshot) viewSnapshots.set(r.snapshot, { ...open, product: plan.product });
            return applyOutcome(a.planId, r);
          } finally {
            applying.delete(a.planId);
          }
        }),
    );

    server.registerTool(
      'restore_from_view',
      {
        title: 'Restore the prices from before an apply, from the plan view',
        description:
          "For the plan view only: puts back the prices from before an apply the person made in the view, after they click Restore there and confirm. Takes only a snapshot that apply_from_view took in this session. Agents use restore.",
        inputSchema: { snapshot: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        _meta: { ui: { resourceUri: PLAN_VIEW, visibility: ['app'] } },
      },
      (a) =>
        run(async () => {
          if (!showsViews()) throw new Refused('Not written: only the plan view can restore this way.');
          const open = viewSnapshots.get(a.snapshot);
          if (!open) throw new Refused('Not written: the plan view restores only the snapshot its own Apply took in this session. Ask Claude to restore instead.');
          if (applying.has(a.snapshot)) throw new Refused('This snapshot is being restored already.');
          applying.add(a.snapshot);
          try {
            // As with Apply, the person's click in the view and their confirmation there are the confirmation.
            const r = await openProject(open).restore(a.snapshot, { confirm: () => true });
            if (r.outcome !== 'declined') viewSnapshots.delete(a.snapshot);
            return restoreOutcome(r);
          } finally {
            applying.delete(a.snapshot);
          }
        }),
    );
  }

  /** A restore's result, for the agent or the view. */
  function restoreOutcome(r: RestoreResult) {
    if (r.outcome === 'declined') return { restored: false, reason: 'The user declined. Nothing was written.' };
    if (r.outcome === 'nothing-to-restore') return { restored: false, reason: 'Nothing to restore: the stores already match the snapshot.' };
    return { restored: true, verified: r.didNotTake.length === 0, changes: r.changes.length, didNotTake: r.didNotTake, before: r.before ?? null, recording: r.run.recording ?? null };
  }

  server.registerTool(
    'restore',
    {
      title: 'Restore prices',
      description:
        'Put the prices back to a snapshot: "latest" (the one before the last apply or restore) or a path from history. Asks the user to confirm in their client, snapshots the current prices first, writes, then re-reads and lists any price that did not take. A subscription is restored for new subscribers only.',
      inputSchema: { ...target, snapshot: z.string().describe('"latest", or a snapshot path listed by history.') },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: ASK_FIRST,
    },
    (a) =>
      run(async () => {
        const open = openOptions(a);
        const project = openProject(open);
        requireAsking(() => `${showsViews() ? "If the person applied from the plan view, its Restore previous prices button puts that apply's prices back and asks them there. " : ''}To restore it yourself, run in a terminal:\n  worldwide restore ${shellQuote(a.snapshot)} -c ${shellQuote(open.config)} -p ${shellQuote(project.product)}`);
        return restoreOutcome(await project.restore(a.snapshot, { confirm: (pending) => ask(restoreMessage(`${project.app} / ${project.product}`, pending.takenAt, pending.changes)) }));
      }),
  );

  server.registerTool(
    'create_store_product',
    {
      title: 'Create an in-app purchase',
      description:
        "Create a config's in-app purchase on the stores that don't have it yet, with its base price; each store converts it for every other country. It is created not for sale: on the App Store unsubmitted, on Google Play as a draft. Asks the user to confirm in their client. Only non-consumable in-app purchases; apps and subscriptions are created in App Store Connect and Play Console.",
      inputSchema: { ...target, name: z.string().min(1).max(55).describe('The name buyers and the consoles show, such as Premium (at most 55 characters).') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: ASK_FIRST,
    },
    (a) =>
      run(async () => {
        const config = path(a.config);
        const loaded = loadConfig(config);
        const p = selectProduct(loaded, a.product);
        if (p.type !== 'iap') throw new Refused('Only an in-app purchase can be created here. Create a subscription or an app in App Store Connect and Play Console.');
        const product: NewProduct = {
          id: p.id,
          type: 'iap',
          price: p.base.price,
          ...(p.apple ? { apple: stripUndefined(p.apple) } : {}),
          ...(p.google ? { google: stripUndefined(p.google) } : {}),
        };
        const access = await checkProductAccess({ config, product });
        const stores = (['apple', 'google'] as const).filter((s) => access[s]?.steps.some((x) => x.missing));
        const blocked = (['apple', 'google'] as const).filter((s) => access[s] && !access[s]?.ok && !access[s]?.steps.some((x) => x.missing));
        if (!stores.length) return { created: false, reason: blocked.length ? 'The access check failed before the product step.' : 'Every store already has it.', access };
        requireAsking(() => 'Create it in the Worldwide app (Add a product), or in App Store Connect and Play Console.');
        const where = stores.map((s) => (s === 'apple' ? 'the App Store' : 'Google Play')).join(' and ');
        const yes = await ask(
          `Create the in-app purchase "${a.name}" (${p.apple?.productId ?? p.google?.productId}) at USD ${p.base.price} on ${where}, for ${loaded.file.name ?? loaded.file.app}?\n\nIt is created not for sale (${stores.includes('apple') ? 'unsubmitted on the App Store' : ''}${stores.length === 2 ? ', ' : ''}${stores.includes('google') ? 'a draft on Google Play' : ''}); the store sets every other country's price from the US one.`,
        );
        if (!yes) return { created: false, reason: 'The user declined. Nothing was created.' };
        const r = await createStoreProducts({ config, product, name: a.name, stores: [...stores] });
        return { created: Object.values(r).every((c) => c?.ok), stores: r, next: 'Run plan to price it.' };
      }),
  );

  return server;
}

/** Run the server on stdin and stdout until the client closes it. */
export async function runStdio(options: ServerOptions = {}): Promise<void> {
  const server = createServer({ log: (line) => console.error(line), ...options });
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((done) => {
    transport.onclose = () => done();
    process.stdin.once('end', () => done());
  });
  await server.connect(transport);
  await closed;
}

// ---- helpers ----

/** A refusal the agent should read and act on, not a crash. */
class Refused extends Error {}

/** Run a tool body: its result as JSON text, or its error as a tool error the agent can read. */
async function run(body: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result = await body();
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    const x = explainError(e);
    const text = [x.message, x.link && `${x.link.label}: ${x.link.url}`, x.detail && `Details: ${x.detail}`].filter(Boolean).join('\n\n');
    return { isError: true, content: [{ type: 'text', text }] };
  }
}

const money = (m: { currency: string; amount: number }) => label(m);

/** One changed country, short. */
function changeLine(r: PlanRow, base: { territory: string }) {
  return {
    country: `${r.key} ${r.name}`,
    reason: reasonText(r, base),
    ...(r.apple && !r.apple.inSync ? { appStore: `${money(r.apple.current)} -> ${money(r.apple.target)}` } : {}),
    ...(r.google && !r.google.inSync ? { googlePlay: `${money(fromPlay(r.google.current))} -> ${money(fromPlay(r.google.target))}` } : {}),
    ...(r.warnings.length ? { warnings: r.warnings.map((w) => warningText(r, w)) } : {}),
  };
}

function planView(plan: Plan, detail: 'changes' | 'all') {
  const base = plan.config.base;
  const rows = plan.rows;
  const of = (status: string) => rows.filter((r) => r.decision.status === status);
  return {
    app: plan.app,
    product: plan.product,
    config: plan.configPath,
    base: `${base.currency} ${base.price}`,
    bands: plan.bands.map((b) => `price level < ${b.below.toFixed(2)}: $${b.price}`),
    tolerance: `±${Math.round(plan.config.method.tolerance * 100)}%`,
    dataset: { name: plan.dataset.name, retrievedAt: plan.dataset.retrievedAt, ageDays: plan.dataset.ageDays, stale: plan.dataset.stale },
    stores: plan.stores,
    summary: summarize(rows),
    whatApplySends: renderWrites(plan.writes),
    changes: rows.filter(isChange).map((r) => changeLine(r, base)),
    warnings: rows.flatMap((r) => r.warnings.map((w) => warningText(r, w))),
    leftAtFullPrice: {
      excludedByIncome: of('excluded').map((r) => `${r.key} ${r.name}`),
      dataGuard: of('skipped').map((r) => `${r.key} ${r.name}: ${reasonText(r, base)}`),
      noData: of('no-data').map((r) => `${r.key} ${r.name}`),
    },
    ...(plan.playByHand
      ? { playPricesToSetByHand: rows.flatMap((r) => (r.playByHand ? [`${r.playByHand.region} ${r.name}: ${money(fromPlay(r.playByHand.target))}`] : [])) }
      : {}),
    ...(detail === 'all' ? { countries: rows.map((r) => rowJson(r, base)) } : {}),
  };
}

/** What the agent does after a plan. In a client that shows the plan view, the view's Apply is the one way to write. */
function next(plan: Plan, views: boolean): string {
  const { apple, google } = summarize(plan.rows).changes;
  if (!apple && !google) return plan.playByHand ? 'Nothing for apply to write. The Play prices listed are set by hand in Play Console.' : 'Nothing to apply: every store is in sync.';
  if (views) {
    return "The user sees every country in the plan view under this result, with an Apply button that asks them to confirm there. Summarize the changes briefly and tell them to review and apply in the view. Don't offer to apply yourself or ask whether to apply (no Apply buttons or choices of your own): that would be a second, competing way to do the same thing.";
  }
  return 'Show the user these changes; to show every country, call plan_page and open the page it writes. To write them, call apply with this planId; the user confirms in their client.';
}

// The confirmations the person sees. Claude Code shows only the first few lines of one, so the
// question carries the counts and each line stays short.

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The confirmation the person sees before an apply. */
function applyMessage(plan: Plan): string {
  const changed = plan.rows.filter(isChange);
  const a = changed.filter((r) => r.apple && !r.apple.inSync);
  const g = changed.filter((r) => r.google && !r.google.inSync);
  const counts = [a.length ? `${a.length} on the App Store` : '', g.length ? `${g.length} on Google Play` : ''].filter(Boolean).join(' and ');
  const example = (r: PlanRow) =>
    r.apple && !r.apple.inSync ? `${r.name} ${money(r.apple.current)} -> ${money(r.apple.target)}` : `${r.name} ${money(fromPlay(r.google!.current))} -> ${money(fromPlay(r.google!.target))}`;
  const ups = plan.rows.filter((r) => r.warnings.some((w) => w.kind === 'play-reset' || w.kind === 'apple-reset')).map((r) => r.name);
  return [
    `Write ${plural(a.length + g.length, 'price', 'prices')} (${counts}) for ${plan.app} / ${plan.product}?`,
    ...changed.slice(0, 3).map((r) => `- ${example(r)}`),
    ...(changed.length > 3 ? [`- and ${changed.length - 3} more`] : []),
    ...(ups.length ? [`Going back up to full price: ${ups.join(', ')}`] : []),
    'A snapshot is taken first; restore puts the prices back.',
  ].join('\n');
}

function restoreMessage(name: string, takenAt: string, changes: RestoreChange[]): string {
  const line = (c: RestoreChange) => `- ${c.code} ${c.store === 'apple' ? 'App Store' : 'Play'} ${c.from ? label(c.from) : '-'} -> ${label(c.to)}`;
  return [
    `Put ${plural(changes.length, 'price', 'prices')} for ${name} back as they were at ${takenAt.slice(0, 16).replace('T', ' ')} UTC?`,
    ...changes.slice(0, 3).map(line),
    ...(changes.length > 3 ? [`- and ${changes.length - 3} more`] : []),
    'A snapshot of the current prices is taken first.',
  ].join('\n');
}

/** A plan row by ISO3, ISO2, store code or English name. */
function findRow(rows: readonly PlanRow[], q: string): PlanRow | undefined {
  const u = q.trim().toUpperCase();
  return rows.find((r) => r.key === u || r.country?.iso2 === u || r.apple?.territory === u || r.google?.region === u || r.name.toUpperCase() === u);
}

/** An ISO3 code for an override: from the plan when there is one, else a three-letter code as given. */
function resolveCountry(q: string, rows: readonly PlanRow[] | undefined): string {
  const row = rows && findRow(rows, q);
  if (row?.country) return row.country.iso3;
  if (/^[A-Za-z]{3}$/.test(q.trim())) return q.trim().toUpperCase();
  throw new Error(`can't tell which country ${q} is: give its ISO 3166 alpha-3 code (such as IND), or run plan first so names and two-letter codes can be matched`);
}

type Edit =
  | { op: 'basePrice'; price: string }
  | { op: 'floor'; price: string | null }
  | { op: 'tolerance'; percent: number }
  | { op: 'bands'; bands: ({ below: number; multiplier: number } | { below: number; price: string })[] }
  | { op: 'excludedIncome'; groups: string[] }
  | { op: 'override'; country: string; price: string | 'default' | null }
  | { op: 'name'; name: string | null }
  | { op: 'existingSubscribers'; value: 'keep' | 'lower' }
  | { op: 'restoreDefaults'; overrides: boolean };

function describeEdit(e: Edit): string {
  switch (e.op) {
    case 'basePrice':
      return `base price ${e.price}`;
    case 'floor':
      return e.price === null ? 'removing the floor' : `floor ${e.price}`;
    case 'tolerance':
      return `tolerance ${e.percent}%`;
    case 'bands':
      return `bands ${e.bands.map((b) => `<${b.below}: ${'multiplier' in b ? `${b.multiplier}x` : `$${b.price}`}`).join(', ')}`;
    case 'excludedIncome':
      return `never discounted: ${e.groups.join(', ') || 'none'}`;
    case 'override':
      return e.price === null ? `removing ${e.country}'s price` : `${e.country} at ${e.price === 'default' ? 'the full price' : `$${e.price}`}`;
    case 'name':
      return e.name === null ? 'removing the name' : `name ${e.name}`;
    case 'existingSubscribers':
      return `existing subscribers: ${e.value}`;
    case 'restoreDefaults':
      return `restoring the defaults${e.overrides ? ' and removing per-country prices' : ''}`;
  }
}

function applyEdit(editor: ConfigEditor, e: Edit, country: (q: string) => string): string {
  switch (e.op) {
    case 'basePrice':
      editor.setBasePrice(e.price);
      break;
    case 'floor':
      editor.setFloor(e.price);
      break;
    case 'tolerance':
      editor.setTolerance(e.percent / 100);
      break;
    case 'bands':
      editor.setBands(e.bands);
      break;
    case 'excludedIncome':
      editor.setExcludedIncome(e.groups);
      break;
    case 'override': {
      const iso3 = country(e.country);
      editor.setOverride(iso3, e.price);
      return describeEdit({ ...e, country: iso3 });
    }
    case 'name':
      editor.setName(e.name);
      break;
    case 'existingSubscribers':
      editor.setExistingSubscribers(e.value);
      break;
    case 'restoreDefaults':
      editor.restoreDefaults({ overrides: e.overrides });
      break;
  }
  return describeEdit(e);
}

/** Drop undefined values (exactOptionalPropertyTypes). */
function stripUndefined<T extends Record<string, unknown>>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

const shellQuote = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
