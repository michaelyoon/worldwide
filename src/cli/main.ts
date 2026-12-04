#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import { ConfigError, DEFAULT_CONFIG_FILE } from '../config/load.ts';
import { errorContext, explainError, plainText } from '../api/errors.ts';
import { CredentialError } from '../credentials.ts';
import {
  applyCommand,
  checkCommand,
  type CommandOptions,
  dataPurgeCommand,
  dataRefreshCommand,
  dataReindexCommand,
  historyCommand,
  Out,
  planCommand,
  restoreCommand,
} from './commands.ts';
import { VERSION } from '../run.ts';
import { initCommand, InitError } from './init.ts';

const HELP = `worldwide ${VERSION} - set purchasing-power-adjusted app prices on the App Store and Google Play

Usage: worldwide <command> [options]
       worldwide pricing <command> [options]   (the same: pricing is the default)

Commands:
  init                  Write a config (pricing.yaml), asking in a terminal or from the init flags below.
  plan                  Compare the config with live store prices and show what would change. Changes nothing.
  apply [plan-file]     Show the plan, confirm, snapshot the current prices, write, then re-read and verify.
                        With a plan file saved by \`plan --out\`, apply exactly that plan (refused if live prices moved).
  restore [snapshot]    Put the prices back to a snapshot ("latest", or a path). Without one, list snapshots.
  check                 Report drift (live prices outside the tolerance, and why), countries whose band or
                        income group changed since the last apply, and an out-of-date dataset.
                        Exits 3 when something needs a look, 0 when all is in sync.
  history [country]     Past runs, or one country's prices over time (ISO3, ISO2 or name).
  data refresh          Fetch the current World Bank data and pin it.
  data reindex          Rebuild the history database from the recordings.
  data purge            Delete old run recordings (--older-than 90d|12w|6m; --include-applies to also remove apply runs).
  mcp                   Run as an MCP server on stdin and stdout, for an agent: claude mcp add worldwide -- worldwide mcp
                        Writes to the stores only after you confirm in the client's own dialog (MCP elicitation).

Options:
  -c, --config <file>   Config file (default: ./${DEFAULT_CONFIG_FILE})
  -p, --product <id>    Product to price, when the config has several
      --store <s>       apple, google or both (default: both configured stores)
      --json            Print one JSON document instead of text
  -y, --yes             Don't ask for confirmation (apply, restore)
      --dry-run         apply: do everything up to the write, then stop (same as plan, in apply's words)
      --out <file>      plan: save the plan for a later \`apply <file>\`
      --html <file>     plan: also write it as one HTML page (every country, filters, reasons) to open in a browser
      --data <file>     Use this pinned World Bank dataset instead of the newest
      --replay <file>   plan, apply --dry-run: answer store requests from a recording instead of the network

init flags (all optional in a terminal; without one, --price and a store are required):
      --app <name>  --product <id>  --type iap|paid-app  --price <usd>  --tolerance <percent>  --force
      --bundle-id <id>  --apple-product <id>  --apple-key-file <path>
      --package <name>  --google-product <id>  --google-service-account <path>
      --google-service-account-env <var>

  -h, --help            Show this help
  -v, --version         Show the version

Run data (recordings, snapshots, pinned datasets) lives in $WORLDWIDE_DATA_DIR,
else $XDG_DATA_HOME/worldwide, else ~/.local/share/worldwide.`;

export async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\nRun \`worldwide --help\` for usage.\n`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  if (v.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  // `pricing` is the default module, so `worldwide pricing plan` is `worldwide plan`.
  const [command, ...rest] = positionals[0] === 'pricing' ? positionals.slice(1) : positionals;
  if (v.help || !command) {
    process.stdout.write(`${HELP}\n`);
    return command || v.help ? 0 : 2;
  }
  if (v.store !== undefined && !['apple', 'google', 'both'].includes(v.store)) {
    process.stderr.write(`--store must be apple, google or both\n`);
    return 2;
  }
  const opts: CommandOptions = {
    config: v.config ?? DEFAULT_CONFIG_FILE,
    store: (v.store ?? 'both') as CommandOptions['store'],
    json: v.json ?? false,
    yes: v.yes ?? false,
    dryRun: v['dry-run'] ?? false,
    includeApplies: v['include-applies'] ?? false,
    ...(v.product !== undefined ? { product: v.product } : {}),
    ...(v.data !== undefined ? { data: v.data } : {}),
    ...(v.replay !== undefined ? { replay: v.replay } : {}),
    ...(v.out !== undefined ? { out: v.out } : {}),
    ...(v.html !== undefined ? { html: v.html } : {}),
    ...(v['older-than'] !== undefined ? { olderThan: v['older-than'] } : {}),
  };
  const out = new Out(opts.json);
  try {
    switch (command) {
      case 'init':
        return await initCommand(
          {
            config: opts.config,
            force: v.force ?? false,
            interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !opts.json && !opts.yes,
            ...defined({
              app: v.app,
              product: v.product,
              type: v.type,
              price: v.price,
              bundleId: v['bundle-id'],
              appleProduct: v['apple-product'],
              appleKeyFile: v['apple-key-file'],
              packageName: v.package,
              googleProduct: v['google-product'],
              googleServiceAccount: v['google-service-account'],
              googleServiceAccountEnv: v['google-service-account-env'],
              tolerance: v.tolerance,
            }),
          },
          out,
        );
      case 'plan':
        return await planCommand(opts, out);
      case 'apply':
        return await applyCommand(opts, rest[0], out);
      case 'restore':
        return await restoreCommand(opts, rest[0], out);
      case 'check':
        return await checkCommand(opts, out);
      case 'history':
        return historyCommand(opts, rest[0], out);
      case 'mcp': {
        // stdout belongs to the protocol: nothing else may be printed there.
        const { runStdio } = await import('../mcp/server.ts');
        // Claude Code tells a plugin's server the project folder this way, and doesn't promise to
        // start it there; relative config paths mean the project's.
        const project = process.env.CLAUDE_PROJECT_DIR;
        await runStdio({ ...(v.config !== undefined ? { config: v.config } : {}), ...(project ? { cwd: project } : {}) });
        return 0;
      }
      case 'data':
        if (rest[0] === 'refresh') return await dataRefreshCommand(out);
        if (rest[0] === 'purge') return dataPurgeCommand(opts, out);
        if (rest[0] === 'reindex') return await dataReindexCommand(opts, out);
        throw new UsageError(`unknown data command ${rest[0] ?? '(none)'}: use data refresh, data reindex or data purge`);
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (e) {
    const err = e as Error;
    // A store error in words, with the raw one after it for a bug report.
    const x = explainError(err, errorContext(opts.config));
    const message = plainText(x.message);
    out.set({ error: message, ...(x.detail ? { detail: x.detail } : {}), ...(x.link ? { link: x.link.url } : {}) });
    const known = err instanceof ConfigError || err instanceof CredentialError || err instanceof UsageError || err instanceof InitError;
    const more = `${x.link ? `\n${x.link.label}: ${x.link.url}\n` : ''}${x.detail ? `\nDetails: ${x.detail}\n` : ''}`;
    process.stderr.write(`Error: ${message}\n${more}${known || !process.env.DEBUG ? '' : `${err.stack}\n`}`);
    return err instanceof UsageError ? 2 : 1;
  } finally {
    out.flush();
  }
}

class UsageError extends Error {}

/** Drop undefined values (exactOptionalPropertyTypes). */
function defined<T extends Record<string, string | undefined>>(o: T): { [K in keyof T]?: string } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: string };
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      product: { type: 'string', short: 'p' },
      store: { type: 'string' },
      json: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      'dry-run': { type: 'boolean' },
      out: { type: 'string' },
      html: { type: 'string' },
      data: { type: 'string' },
      replay: { type: 'string' },
      'older-than': { type: 'string' },
      'include-applies': { type: 'boolean' },
      force: { type: 'boolean' },
      app: { type: 'string' },
      price: { type: 'string' },
      type: { type: 'string' },
      tolerance: { type: 'string' },
      'bundle-id': { type: 'string' },
      'apple-product': { type: 'string' },
      'apple-key-file': { type: 'string' },
      package: { type: 'string' },
      'google-product': { type: 'string' },
      'google-service-account': { type: 'string' },
      'google-service-account-env': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
