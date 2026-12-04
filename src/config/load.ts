import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { DEFAULT_METHOD, type PricingConfig } from '../core/config.ts';
import { type ConfigFile, configSchema, type ProductConfig } from './schema.ts';

export const DEFAULT_CONFIG_FILE = 'pricing.yaml';

export interface LoadedConfig {
  path: string;
  /** Directory relative paths in the config resolve against. */
  dir: string;
  file: ConfigFile;
}

export class ConfigError extends Error {
  /**
   * What is wrong, as sentences for a person rather than a terminal: no file path, no `✖` or
   * `→ at` markers. A rule written for people (a custom issue) says which setting it means, so its
   * path is left out; a generic one ("expected number") keeps it, since it says nothing else.
   */
  readonly issues: string[];
  constructor(message: string, issues: string[] = []) {
    super(message);
    this.issues = issues;
  }
}

const sentence = (s: string) => {
  const t = s.trim();
  const capped = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?)]$/.test(capped) ? capped : `${capped}.`;
};

function issuesOf(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    if (i.code === 'custom' || !i.path.length) return sentence(i.message);
    const at = i.path.map((k, n) => (typeof k === 'number' ? `[${k}]` : n ? `.${String(k)}` : String(k))).join('');
    return `${sentence(i.message)} (at ${at})`;
  });
}

export function loadConfig(path: string): LoadedConfig {
  const abs = resolve(path);
  let text: string;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    throw new ConfigError(`no config at ${abs} (create one with \`worldwide init\`, or pass --config)`, ['There is no file at this path.']);
  }
  let raw: unknown;
  try {
    // YAML 1.2 core schema (the yaml package's default): `NO` stays the string "NO", not false.
    raw = parse(text);
  } catch (e) {
    throw new ConfigError(`${abs}: ${(e as Error).message}`, [`It is not valid YAML: ${(e as Error).message}`]);
  }
  const result = configSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(`${abs} is not a valid config:\n${z.prettifyError(result.error)}`, issuesOf(result.error));
  const ids = result.data.products.map((p) => p.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new ConfigError(`${abs}: product id ${dup} appears twice`, [`Product ${dup} appears twice.`]);
  for (const p of result.data.products) {
    if (!p.apple && !p.google) throw new ConfigError(`${abs}: product ${p.id} names neither an apple nor a google product`, [`Product ${p.id} names neither an App Store nor a Google Play product.`]);
  }
  return { path: abs, dir: dirname(abs), file: result.data };
}

export function selectProduct(config: LoadedConfig, id: string | undefined): ProductConfig {
  const { products } = config.file;
  if (id === undefined) {
    if (products.length === 1 && products[0]) return products[0];
    throw new ConfigError(`${config.path} has ${products.length} products; choose one with --product (${products.map((p) => p.id).join(', ')})`);
  }
  const p = products.find((x) => x.id === id);
  if (!p) throw new ConfigError(`no product ${id} in ${config.path} (have: ${products.map((x) => x.id).join(', ')})`);
  return p;
}

/** The engine's view of one product: the default method with the file's settings on top. */
export function pricingConfig(file: ConfigFile, product: ProductConfig): PricingConfig {
  const m = file.method;
  return {
    base: product.base,
    method: {
      bands: m.bands ?? DEFAULT_METHOD.bands,
      excludedIncome: m.excludedIncome ?? DEFAULT_METHOD.excludedIncome,
      guards: {
        minDataYear: m.guards?.minDataYear ?? DEFAULT_METHOD.guards.minDataYear,
        minPlausibleLevel: m.guards?.minPlausibleLevel ?? DEFAULT_METHOD.guards.minPlausibleLevel,
        fxAgreement: m.guards?.fxAgreement ?? DEFAULT_METHOD.guards.fxAgreement,
        cfaPerEur: m.guards?.cfaPerEur ?? DEFAULT_METHOD.guards.cfaPerEur,
      },
      playUnderpricedShare: m.playUnderpricedShare ?? DEFAULT_METHOD.playUnderpricedShare,
      tolerance: file.tolerance,
    },
    overrides: product.overrides,
    ...(product.floor !== undefined ? { floor: product.floor } : {}),
  };
}
