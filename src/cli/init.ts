// `worldwide init`: write a config, interactively in a terminal or entirely from flags.
// The one setting it always explains is the tolerance, since its effect isn't obvious.
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import * as p from '@clack/prompts';
import { canonicalPrice } from '../core/money.ts';
import type { Out } from './commands.ts';
import { createConfig } from '../api/setup.ts';
import { type ConfigAnswers as InitAnswers, toleranceExplanation, toleranceRange } from '../config/new.ts';

export { toleranceExplanation, toleranceRange };


export interface InitFlags {
  config: string;
  force: boolean;
  interactive: boolean;
  app?: string;
  product?: string;
  type?: string;
  price?: string;
  bundleId?: string;
  appleProduct?: string;
  appleKeyFile?: string;
  packageName?: string;
  googleProduct?: string;
  googleServiceAccount?: string;
  googleServiceAccountEnv?: string;
  tolerance?: string;
}





class InitError extends Error {}

function answersFromFlags(f: InitFlags, dir: string): InitAnswers {
  const missing: string[] = [];
  if (!f.price) missing.push('--price');
  if (!f.bundleId && !f.packageName) missing.push('--bundle-id and/or --package');
  if (missing.length) throw new InitError(`init without a terminal needs ${missing.join(' and ')} (see worldwide --help)`);
  const type = parseType(f.type);
  const paid = type === 'paid-app';
  if (paid && (f.appleProduct || f.googleProduct)) throw new InitError('a paid app has no product IDs: drop --apple-product and --google-product');
  const product = f.product ?? (paid ? 'app' : 'premium');
  const tolerance = f.tolerance === undefined ? 0.1 : parseTolerance(f.tolerance);
  return {
    app: f.app ?? basename(dir),
    product,
    type,
    price: canonicalPrice(f.price as string),
    ...(f.bundleId
      ? { apple: { bundleId: f.bundleId, ...(paid ? {} : { productId: f.appleProduct ?? product }), keyFile: f.appleKeyFile ?? 'secrets/asc-api-key.json' } }
      : {}),
    ...(f.packageName
      ? {
          google: {
            packageName: f.packageName,
            ...(paid ? {} : { productId: f.googleProduct ?? f.appleProduct ?? product }),
            ...(f.googleServiceAccountEnv ? { serviceAccountEnv: f.googleServiceAccountEnv } : { serviceAccountFile: f.googleServiceAccount ?? 'secrets/play-service-account.json' }),
          },
        }
      : {}),
    tolerance,
  };
}

function parseType(t: string | undefined): InitAnswers['type'] {
  if (t === undefined || t === 'iap') return 'iap';
  if (t === 'paid-app') return 'paid-app';
  throw new InitError(`--type must be iap or paid-app, not ${t}`);
}

/** "10", "10%" or "0.1" -> 0.1 */
export function parseTolerance(s: string): number {
  const n = Number(s.trim().replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0) throw new InitError(`not a tolerance: ${s} (use e.g. 10%)`);
  const t = s.trim().endsWith('%') || n > 1 ? n / 100 : n;
  if (t > 0.5) throw new InitError(`a tolerance of ${Math.round(t * 100)}% would leave prices far from their targets; use 50% or less`);
  return Number(t.toFixed(4));
}

function must<T>(v: T): Exclude<T, symbol> {
  if (p.isCancel(v)) throw new InitError('cancelled; nothing written');
  return v as Exclude<T, symbol>;
}

const required = (what: string) => (v: string | undefined) => (v?.trim() ? undefined : `${what} is required`);

async function answersFromPrompts(f: InitFlags, dir: string): Promise<InitAnswers> {
  p.intro('worldwide init');
  const app = must(await p.text({ message: 'A short name for the app (used to file snapshots and recordings)', initialValue: f.app ?? basename(dir), validate: required('A name') }));
  const type = must(
    await p.select({
      message: 'What are you pricing?',
      initialValue: parseType(f.type),
      options: [
        { value: 'iap' as const, label: 'An in-app purchase', hint: 'non-consumable; a one-time product on Play' },
        { value: 'paid-app' as const, label: 'The app itself (a paid app)', hint: "Play has no API for this: plan lists Play prices to set by hand" },
      ],
    }),
  );
  const paid = type === 'paid-app';
  const product = must(await p.text({ message: 'A name for the product you are pricing', initialValue: f.product ?? (paid ? 'app' : 'premium'), validate: required('A name') }));
  const price = must(
    await p.text({
      message: 'Its US price (the base price, in USD)',
      placeholder: '4.99',
      ...(f.price ? { initialValue: f.price } : {}),
      validate: (v) => {
        try {
          canonicalPrice(v ?? '');
          return undefined;
        } catch {
          return 'A price such as 4.99';
        }
      },
    }),
  );
  const stores = must(
    await p.multiselect({
      message: 'Stores (space to toggle, enter to continue)',
      options: [
        { value: 'apple', label: 'App Store', hint: paid ? 'paid app' : 'non-consumable in-app purchase' },
        { value: 'google', label: 'Google Play', hint: paid ? 'prices listed to set by hand' : 'one-time product' },
      ],
      initialValues: ['apple', 'google'],
      required: true,
    }),
  );

  let apple: InitAnswers['apple'];
  if (stores.includes('apple')) {
    const bundleId = must(await p.text({ message: 'App Store bundle ID', placeholder: 'com.example.app', ...(f.bundleId ? { initialValue: f.bundleId } : {}), validate: required('The bundle ID') }));
    const productId = paid
      ? undefined
      : must(await p.text({ message: 'App Store in-app purchase product ID', ...(f.appleProduct ? { initialValue: f.appleProduct } : {}), validate: required('The product ID') }));
    const keyFile = must(
      await p.text({
        message: 'App Store Connect API key file (JSON with key, key_id, issuer_id), relative to the config',
        initialValue: f.appleKeyFile ?? 'secrets/asc-api-key.json',
        validate: required('The key file'),
      }),
    );
    apple = { bundleId, ...(productId ? { productId } : {}), keyFile };
  }

  let google: InitAnswers['google'];
  if (stores.includes('google')) {
    const packageName = must(await p.text({ message: 'Google Play package name', initialValue: f.packageName ?? apple?.bundleId ?? '', validate: required('The package name') }));
    const productId = paid
      ? undefined
      : must(await p.text({ message: 'Google Play one-time product ID', initialValue: f.googleProduct ?? apple?.productId ?? '', validate: required('The product ID') }));
    const serviceAccountFile = must(
      await p.text({
        message: 'Google service-account JSON file, relative to the config',
        initialValue: f.googleServiceAccount ?? 'secrets/play-service-account.json',
        validate: required('The file'),
      }),
    );
    google = { packageName, ...(productId ? { productId } : {}), serviceAccountFile };
  }

  p.note(toleranceExplanation(), 'Tolerance');
  const choice = must(
    await p.select({
      message: 'Tolerance',
      initialValue: '0.1',
      options: [0.05, 0.1, 0.15].map((t) => {
        const [lo, hi] = toleranceRange(170, t);
        return { value: String(t), label: `±${t * 100}%${t === 0.1 ? ' (recommended)' : ''}`, hint: `INR 170 target: ${lo}-${hi} in sync` };
      }).concat([{ value: 'other', label: 'Other', hint: 'enter a percentage' }]),
    }),
  );
  const tolerance =
    choice === 'other'
      ? parseTolerance(
          must(
            await p.text({
              message: 'Tolerance in percent',
              placeholder: '8',
              validate: (v) => {
                try {
                  parseTolerance(v ?? '');
                  return undefined;
                } catch (e) {
                  return (e as Error).message;
                }
              },
            }),
          ),
        )
      : Number(choice);

  return { app, product, type, price: canonicalPrice(price), ...(apple ? { apple } : {}), ...(google ? { google } : {}), tolerance };
}

export async function initCommand(f: InitFlags, out: Out): Promise<number> {
  const path = resolve(f.config);
  if (existsSync(path) && !f.force) throw new InitError(`${path} already exists (pass --force to replace it)`);
  const dir = dirname(path);
  const answers = f.interactive ? await answersFromPrompts(f, dir) : answersFromFlags(f, dir);
  const created = createConfig(path, answers, { force: f.force });
  const missing = created.missingCredentialFiles;
  out.set({ command: 'init', path, config: created.config, missingCredentialFiles: missing });
  if (f.interactive) p.outro(`Wrote ${path}`);
  else out.text(`Wrote ${path}`);
  if (missing.length) out.text(`Not found yet (add them before running plan): ${missing.join(', ')}`);
  out.text('Next: `worldwide plan` to see what it would change. Nothing is written until `worldwide apply`.');
  return 0;
}

export { InitError };
