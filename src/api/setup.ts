// Setting an app up: write its config, and check each store's credentials one step at a time, so a
// setup screen can say exactly which step failed and what to do about it. Nothing here writes to a store.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { NewProduct } from '../config/add-product.ts';
import { type LoadedConfig, loadConfig, selectProduct } from '../config/load.ts';
import { type ConfigAnswers, renderConfig } from '../config/new.ts';
import { type ConfigFile, configSchema } from '../config/schema.ts';
import { type AppleCredentials, CredentialError, type GoogleCredentials, keyPath, readAppleKey, readServiceAccount } from '../credentials.ts';
import type { Fetch } from '../recording.ts';
import { appleClient, appleError, type AscKey, ascToken } from '../stores/apple/client.ts';
import { findPriced, type ProductType, readSchedule } from '../stores/apple/schedule.ts';
import { readSubscriptionPrices } from '../stores/apple/subscription.ts';
import { type ServiceAccount, playAccessToken } from '../stores/google/client.ts';
import { dataDir, writeFileAtomic } from '../storage.ts';

export interface CreateConfigResult {
  path: string;
  config: ConfigFile;
  /** Credential files the config names that don't exist yet, as the config names them (`~/...` is the home folder). */
  missingCredentialFiles: string[];
}

/** Write a new config file, with comments explaining each setting. Refuses to replace one unless `force`. */
export function createConfig(path: string, answers: ConfigAnswers, options: { force?: boolean } = {}): CreateConfigResult {
  const abs = resolve(path);
  if (existsSync(abs) && !options.force) throw new Error(`${abs} already exists`);
  const text = renderConfig(answers);
  // The generated file must load like any hand-written one.
  const check = configSchema.safeParse(parse(text));
  if (!check.success) throw new Error(`the new config would not be valid:\n${z.prettifyError(check.error)}`);
  writeFileAtomic(abs, text);
  const dir = dirname(abs);
  const appleFile = answers.apple && ('keyFile' in answers.apple ? answers.apple.keyFile : answers.apple.p8File);
  const missingCredentialFiles = [appleFile, answers.google?.serviceAccountFile].filter((k): k is string => !!k && !existsSync(keyPath(dir, k)));
  return { path: abs, config: check.data, missingCredentialFiles };
}

// ---- key files ----

/** Where the desktop app keeps the apps it sets up, one folder each: `<data dir>/apps`. */
export function appsDir(): string {
  return join(dataDir(), 'apps');
}

/** What an App Store Connect key file is, read without showing any of it. */
export interface AppleKeyFileInfo {
  /** `p8`: the file Apple gives you (AuthKey_XXXXXXXXXX.p8). `json`: one file with key, key_id and issuer_id. */
  format: 'p8' | 'json';
  /** From the JSON, or from a .p8 file's name when it still has Apple's. */
  keyId: string | null;
  /** From the JSON; a .p8 file doesn't contain it (App Store Connect shows it above the list of keys). */
  issuerId: string | null;
}

/** Tell what kind of App Store Connect key a file is. Throws a {@link CredentialError} saying what was expected. */
export function inspectAppleKeyFile(path: string): AppleKeyFileInfo {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new CredentialError(`cannot read ${path}`);
  }
  // JSON first: a JSON key holds the PEM text too, so testing for the PEM header first took every
  // JSON key for a bare .p8 and asked for a Key ID and Issuer ID the file already has.
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    if (typeof o.key === 'string' && o.key.includes('PRIVATE KEY')) {
      return { format: 'json', keyId: typeof o.key_id === 'string' ? o.key_id : null, issuerId: typeof o.issuer_id === 'string' ? o.issuer_id : null };
    }
  } catch {
    // Not JSON; try a .p8 below. The parser's message is not shown: it can quote the file.
  }
  if (text.includes('-----BEGIN PRIVATE KEY-----')) {
    return { format: 'p8', keyId: basename(path).match(/^AuthKey_([A-Z0-9]+)\.p8$/)?.[1] ?? null, issuerId: null };
  }
  throw new CredentialError(`${basename(path)} is not an App Store Connect API key. Choose the .p8 file you downloaded when you created the key (named like AuthKey_ABC123DEFG.p8).`);
}

/** What a Google service account file is: the email to invite in Play Console, and its Cloud project. */
export interface ServiceAccountInfo {
  clientEmail: string;
  projectId: string | null;
}

/** Read a service account key file's email and project. Throws a {@link CredentialError} saying what was expected. */
export function inspectServiceAccountFile(path: string): ServiceAccountInfo {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new CredentialError(`${basename(path)} is not a Google service account key. Choose the JSON key file you downloaded for the service account (Google Cloud console > IAM & Admin > Service accounts > Keys).`);
  }
  if (o.type !== 'service_account' || typeof o.client_email !== 'string' || typeof o.private_key !== 'string') {
    throw new CredentialError(`${basename(path)} is not a Google service account key: it has no service account email and private key. Choose the JSON key file of a service account.`);
  }
  return { clientEmail: o.client_email, projectId: typeof o.project_id === 'string' ? o.project_id : null };
}

/**
 * Copy a key file into `dir` (created if needed), readable only by the user, and return the copy's
 * path. Configs point at the copy, so moving or deleting the downloaded original breaks nothing.
 */
export function importKeyFile(source: string, dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const dest = join(dir, basename(source));
  if (resolve(source) !== resolve(dest)) copyFileSync(source, dest);
  chmodSync(dest, 0o600);
  return dest;
}

// ---- checking access ----

/** One step of a credentials check. */
export interface AccessStep {
  /** What was checked, e.g. `Find the app`. */
  name: string;
  ok: boolean;
  /** What was found, or what went wrong and how to fix it. */
  detail: string;
  /**
   * The step failed only because the product isn't on the store yet: the key, the app and the
   * access before it all passed. {@link createStoreProducts} can create it.
   */
  missing?: true;
}

/** A step's failure that means the product isn't on the store yet. */
export class MissingProduct extends Error {}

/** The steps of a credentials check, in order. It stops at the first failure. */
export interface AccessCheck {
  ok: boolean;
  steps: AccessStep[];
}

export interface AppStoreAccessInput {
  credentials: AppleCredentials;
  /** Directory relative credential paths resolve against (the config's). Default: the working directory. */
  dir?: string;
  bundleId: string;
  /** The in-app purchase's or subscription's product ID. Absent for a paid app. */
  productId?: string;
  type?: ProductType;
}

export interface PlayAccessInput {
  credentials: GoogleCredentials;
  dir?: string;
  packageName: string;
  /** The one-time product's or subscription's ID. Absent for a paid app. */
  productId?: string;
  /** A subscription's base plan: with it, `productId` is a subscription's, not a one-time product's. */
  basePlanId?: string;
  /** paid-app: no product to read, so the check only reaches the app. Without a product or type, it counts the app's products. */
  type?: ProductType;
}

const APPLE_API = 'https://api.appstoreconnect.apple.com';
const PLAY_API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

export type Step = [string, () => Promise<string> | string];

/** Run steps in order, stopping at the first that throws. A step returns its detail. @internal */
export async function steps(list: Step[]): Promise<AccessCheck> {
  const done: AccessStep[] = [];
  for (const [name, f] of list) {
    try {
      done.push({ name, ok: true, detail: await f() });
    } catch (e) {
      done.push({ name, ok: false, detail: (e as Error).message, ...(e instanceof MissingProduct ? { missing: true as const } : {}) });
      return { ok: false, steps: done };
    }
  }
  return { ok: true, steps: done };
}

/**
 * The first App Store steps of a check or a create: read the key and find the app. The returned
 * session fills in as they run. @internal
 */
export function appleBasics(input: { credentials: AppleCredentials; dir?: string; bundleId: string }, fetch: Fetch) {
  const session = { token: '', appId: '', key: undefined as AscKey | undefined };
  const client = appleClient(fetch, () => session.token);
  const list: Step[] = [
    [
      'Read the key',
      () => {
        session.key = readAppleKey(input.credentials, input.dir ?? process.cwd());
        try {
          session.token = ascToken(session.key);
        } catch {
          throw new Error("The key file's private key can't be read. It should be the whole .p8 file, from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY-----.");
        }
        return `Key ${session.key.key_id}`;
      },
    ],
    [
      'Find the app',
      async () => {
        const res = await fetch(`${APPLE_API}/v1/apps?filter[bundleId]=${encodeURIComponent(input.bundleId)}`, { headers: { authorization: `Bearer ${session.token}` } });
        if (res.status === 401) {
          throw new Error(
            'App Store Connect did not accept the key. Check the key ID and the issuer ID (Users and Access > Integrations > App Store Connect API), and that the key has not been revoked.',
          );
        }
        const body: unknown = await res.json().catch(() => null);
        if (!res.ok) throw appleError('GET', '/v1/apps', res.status, body);
        const app = (body as { data: { id: string; attributes?: { name?: string } }[] }).data[0];
        if (!app) throw new Error(`This key's team has no app with bundle ID ${input.bundleId}. Check the bundle ID, and that the key belongs to the team that owns the app.`);
        session.appId = app.id;
        return `${app.attributes?.name ?? input.bundleId} (${input.bundleId})`;
      },
    ],
  ];
  return { session, client, steps: list };
}

/**
 * Check an App Store Connect API key: that it can be read and signed with, that App Store Connect
 * accepts it, and that it can see the app, the in-app purchase and its prices. Only reads.
 * Whether the key may write prices (App Manager or Admin role) can't be checked without writing.
 */
export async function checkAppStoreAccess(input: AppStoreAccessInput, options: { fetch?: Fetch } = {}): Promise<AccessCheck> {
  const fetch = options.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const type = input.type ?? 'iap';
  const { session, client, steps: basics } = appleBasics(input, fetch);
  // No product named: a check of the key and the app, saying what the app sells (setup reads the
  // products themselves afterwards).
  if (type === 'iap' && !input.productId) {
    return steps([
      ...basics,
      [
        'Find its products',
        async () => {
          const iaps = (await client.all(`/v1/apps/${session.appId}/inAppPurchasesV2?limit=200`)).data.length;
          const groups = (await client.all(`/v1/apps/${session.appId}/subscriptionGroups?limit=200`)).data;
          let subs = 0;
          for (const g of groups) subs += (await client.all(`/v1/subscriptionGroups/${g.id}/subscriptions?limit=200`)).data.length;
          return `${iaps} in-app purchase${iaps === 1 ? '' : 's'}, ${subs} subscription${subs === 1 ? '' : 's'}`;
        },
      ],
    ]);
  }
  return steps([
    ...basics,
    ...(type === 'iap'
      ? [
          [
            'Find the in-app purchase',
            async () => {
              if (!input.productId) throw new Error('An in-app purchase needs its product ID.');
              const body = await client.get<{ data: { attributes?: { name?: string; state?: string } }[] }>(
                `/v1/apps/${session.appId}/inAppPurchasesV2?filter[productId]=${encodeURIComponent(input.productId)}`,
              );
              const iap = body.data[0];
              if (!iap) throw new MissingProduct(`No in-app purchase with product ID ${input.productId} in this app. Check the product ID in App Store Connect (the app's In-App Purchases page).`);
              return `${iap.attributes?.name ?? input.productId} (${input.productId})`;
            },
          ] as Step,
        ]
      : []),
    ...(type === 'subscription'
      ? [
          [
            'Find the subscription',
            async () => {
              if (!input.productId) throw new Error('A subscription needs its product ID.');
              try {
                await findPriced(client, 'subscription', input.bundleId, input.productId);
              } catch (e) {
                if (/^no subscription /.test((e as Error).message)) {
                  throw new MissingProduct(`No subscription with product ID ${input.productId} in this app. Check the product ID in App Store Connect (the app's Subscriptions page).`);
                }
                throw e;
              }
              return input.productId;
            },
          ] as Step,
          [
            'Read the prices',
            async () => {
              const prices = await readSubscriptionPrices(client, await findPriced(client, 'subscription', input.bundleId, input.productId));
              return `${prices.size} territories priced. Writing prices needs the key's role to be App Manager or Admin, which can only be checked by writing.`;
            },
          ] as Step,
        ]
      : []),
    ...(type === 'subscription' ? [] : [[
      'Read the prices',
      async () => {
        const priced = await findPriced(client, type, input.bundleId, input.productId);
        const schedule = await readSchedule(client, priced);
        const manual = [...schedule.prices.values()].filter((p) => p.manual).length;
        return `${schedule.prices.size} territories priced, ${manual} set manually. Writing prices needs the key's role to be App Manager or Admin, which can only be checked by writing.`;
      },
    ] as Step]),
  ]);
}

/** Why Play refused a request, in words, from its status and error body. */
/**
 * Whether a Play 404 means the app itself wasn't found, not a product in it. Play says "Package not
 * found: <package>." for an app, and "One-time product not found for package name '<package>' and
 * product ID '<id>'" for a product (both read live 2026-11-27). @internal
 */
export const playAppMissing = (body: string) => /package not found/i.test(body);

/** A Play list response. Play sends an empty body, not `{}`, when there is nothing to list: an app with no one-time products, for example. */
export function playList(text: string): Record<string, unknown> {
  return text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export function playProblem(status: number, body: string, packageName: string, account?: string): string {
  if (/SERVICE_DISABLED|has not been used in project|is disabled/.test(body)) {
    return "The Google Play Android Developer API is not enabled in the service account's Google Cloud project. Enable it in Google Cloud console under APIs & Services, then try again in a few minutes.";
  }
  if (status === 401 || status === 403) {
    const who = account ? `The service account ${account}` : 'The service account';
    return `${who} has no access to ${packageName}. In Play Console, open the account menu at the top right, then Manage developer account > Users and permissions. Invite the service account there if it isn't listed, give it access to this app with permission to manage products, and try again (it can take a few minutes to apply).`;
  }
  if (status === 404) return `Play has no app ${packageName} that this service account can see. Check the package name.`;
  return `Google Play answered ${status}.`;
}

/** The first Play steps of a check or a create: read the service account and sign in. @internal */
export function playBasics(input: { credentials: GoogleCredentials; dir?: string; packageName: string }, fetch: Fetch) {
  let sa: ServiceAccount | undefined;
  let token = '';
  const base = `${PLAY_API}/${input.packageName}`;
  const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { res, text };
  };
  const list: Step[] = [
    [
      'Read the service account',
      () => {
        sa = readServiceAccount(input.credentials, input.dir ?? process.cwd());
        return sa.client_email;
      },
    ],
    [
      'Sign in to Google',
      async () => {
        try {
          token = await playAccessToken(fetch, sa as ServiceAccount);
        } catch {
          throw new Error('Google did not accept the service account. Its key may have been deleted or disabled in Google Cloud console (IAM & Admin > Service accounts); create a new JSON key there.');
        }
        return 'Signed in';
      },
    ],
  ];
  /** A Play error in words, naming the service account once it has been read. */
  const problem = (status: number, text: string) => playProblem(status, text, input.packageName, sa?.client_email);
  return { call, steps: list, problem, account: () => sa?.client_email };
}

/**
 * Check a Google service account: that it can be read, that Google accepts it, and that it can see
 * the app and the one-time product in Play Console. Only reads (Play's price conversion for a paid app).
 */
export async function checkPlayAccess(input: PlayAccessInput, options: { fetch?: Fetch } = {}): Promise<AccessCheck> {
  const fetch = options.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const { call, steps: basics, problem, account } = playBasics(input, fetch);
  // Every plan converts the base price, and Play can refuse that while it lets the products be read.
  const convert: Step = [
    'Convert a price',
    async () => {
      const { res, text } = await call('POST', '/pricing:convertRegionPrices', { price: { currencyCode: 'USD', units: '1', nanos: 0 } });
      if (res.status === 401 || res.status === 403) {
        const who = account();
        throw new Error(
          [
            `Play let the service account ${who ? `${who} ` : ''}read ${input.packageName} but refused to convert a price for it (error ${res.status}), which every plan needs. There are two likely causes.`,
            "If the app is new, Play may refuse until it has been sent for review once. In Play Console, finish the setup tasks on the app's Dashboard, then send a release for review: Closed testing with only yourself as a tester is enough, and stays private. An internal testing release isn't reviewed, so it doesn't count.",
            'Otherwise, check the permissions. In Play Console, open the account menu at the top right, then Manage developer account > Users and permissions. Click the service account, and on its App permissions tab check this app: it needs to manage the app\'s products and prices. A change can take a few minutes to apply.',
          ].join('\n\n'),
        );
      }
      if (!res.ok) throw new Error(problem(res.status, text));
      return 'Play converts prices for this app.';
    },
  ];
  if (input.basePlanId) {
    const productId = input.productId ?? '';
    const basePlanId = input.basePlanId;
    return steps([
      ...basics,
      [
        'Find the subscription',
        async () => {
          if (!productId) throw new Error('A subscription needs its product ID.');
          const { res, text } = await call('GET', `/subscriptions/${encodeURIComponent(productId)}`);
          if (res.status === 404 && !playAppMissing(text)) {
            throw new MissingProduct(`No subscription ${productId} in ${input.packageName}. Check the product ID in Play Console (Monetize > Subscriptions).`);
          }
          if (!res.ok) throw new Error(problem(res.status, text));
          const sub = JSON.parse(text) as { basePlans?: { basePlanId: string; state?: string; regionalConfigs?: unknown[] }[] };
          const plan = sub.basePlans?.find((b) => b.basePlanId === basePlanId);
          if (!plan) {
            const ids = sub.basePlans?.map((b) => b.basePlanId).join(', ') || 'none';
            throw new Error(`The subscription ${productId} has no base plan ${basePlanId}. Its base plans: ${ids}. Check the base plan ID in Play Console.`);
          }
          return `${productId}, base plan ${basePlanId}: ${plan.regionalConfigs?.length ?? 0} regions priced${plan.state ? `, ${plan.state.toLowerCase()}` : ''}`;
        },
      ],
      convert,
    ]);
  }
  return steps([
    ...basics,
    input.productId
      ? [
          'Find the product',
          async () => {
            const { res, text } = await call('GET', `/oneTimeProducts/${encodeURIComponent(input.productId as string)}`);
            if (res.status === 404 && !playAppMissing(text)) {
              throw new MissingProduct(`No one-time product ${input.productId} in ${input.packageName}. Check the product ID in Play Console (Monetize > Products > One-time products).`);
            }
            if (!res.ok) throw new Error(problem(res.status, text));
            const product = JSON.parse(text) as { purchaseOptions?: { regionalPricingAndAvailabilityConfigs?: unknown[] }[] };
            const regions = product.purchaseOptions?.[0]?.regionalPricingAndAvailabilityConfigs?.length ?? 0;
            return `${input.productId}: ${regions} regions priced`;
          },
        ]
      : input.type !== 'paid-app'
        ? [
            'Find its products',
            async () => {
              const count = async (path: string, key: string) => {
                const { res, text } = await call('GET', `${path}?pageSize=100`);
                if (!res.ok) throw new Error(problem(res.status, text));
                return ((playList(text)[key] as unknown[] | undefined) ?? []).length;
              };
              const once = await count('/oneTimeProducts', 'oneTimeProducts');
              const subs = await count('/subscriptions', 'subscriptions');
              return `${once} one-time product${once === 1 ? '' : 's'}, ${subs} subscription${subs === 1 ? '' : 's'}`;
            },
          ]
        : [
            'Reach the app',
            async () => {
              // A paid app has no product to read; Play's price conversion is a read-only call that needs app access.
              const { res, text } = await call('POST', '/pricing:convertRegionPrices', { price: { currencyCode: 'USD', units: '1', nanos: 0 } });
              if (!res.ok) throw new Error(problem(res.status, text));
              return `${input.packageName}: reachable. A paid app's Play prices are set by hand in Play Console.`;
            },
          ],
    ...(input.type !== 'paid-app' ? [convert] : []),
  ]);
}

/** Check the credentials of every store a config's product names. */
export async function checkAccess(options: { config: string; product?: string }, fetchOptions: { fetch?: Fetch } = {}): Promise<{ apple?: AccessCheck; google?: AccessCheck }> {
  const loaded = loadConfig(options.config);
  return checkProduct(loaded, selectProduct(loaded, options.product), fetchOptions);
}

/**
 * Check a product that isn't in the config yet, with the config's own credentials, before adding it
 * ({@link addProduct}). Read-only, like {@link checkAccess}.
 */
export async function checkProductAccess(options: { config: string; product: NewProduct }, fetchOptions: { fetch?: Fetch } = {}): Promise<{ apple?: AccessCheck; google?: AccessCheck }> {
  return checkProduct(loadConfig(options.config), options.product, fetchOptions);
}

/** What a check needs of a product: a configured one, or a new one not in the file yet. */
interface ProductStores {
  type: ProductType;
  apple?: { bundleId: string; productId?: string | undefined } | undefined;
  google?: { packageName: string; productId?: string | undefined; basePlanId?: string | undefined } | undefined;
}

async function checkProduct(loaded: LoadedConfig, p: ProductStores, fetchOptions: { fetch?: Fetch }): Promise<{ apple?: AccessCheck; google?: AccessCheck }> {
  const creds = loaded.file.credentials;
  const missing = (what: string): AccessCheck => ({ ok: false, steps: [{ name: 'Find the credentials', ok: false, detail: `The config names no ${what}.` }] });
  const out: { apple?: AccessCheck; google?: AccessCheck } = {};
  if (p.apple) {
    out.apple = creds.apple
      ? await checkAppStoreAccess(
          { credentials: creds.apple, dir: loaded.dir, bundleId: p.apple.bundleId, type: p.type, ...(p.apple.productId ? { productId: p.apple.productId } : {}) },
          fetchOptions,
        )
      : missing('App Store Connect key (credentials.apple)');
  }
  if (p.google) {
    out.google = creds.google
      ? await checkPlayAccess(
          {
            credentials: creds.google,
            dir: loaded.dir,
            packageName: p.google.packageName,
            ...(p.google.productId ? { productId: p.google.productId } : {}),
            ...(p.type === 'subscription' && p.google.basePlanId ? { basePlanId: p.google.basePlanId } : {}),
            type: p.type,
          },
          fetchOptions,
        )
      : missing('Google service account (credentials.google)');
  }
  return out;
}
