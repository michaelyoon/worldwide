# CLAUDE.md

Guidance for coding agents (and people) working on Worldwide.

## What it is

A local-only tool that sets purchasing-power-adjusted prices for apps across every App Store territory and Google Play region, through the App Store Connect API and the Google Play Developer API. A command line (`worldwide`), an MCP server for agents (`worldwide mcp`) and a library (`worldwide-pricing`), all on one engine. README.md describes it for users; this file is for working on it.

Principles:

- **Local only.** Network calls go only to the App Store Connect, Google Play and World Bank APIs. No server, account or telemetry. Credentials never leave the machine (SECURITY.md).
- **Plan, then apply.** `plan` never mutates. `apply` snapshots, writes, then re-reads every store it wrote and reports any country that didn't take. A write that isn't verified isn't done.
- **The store does the local pricing.** A band price is set in the base currency and each store converts it (Apple's equalizations, Play's `convertRegionPrices`), so Apple never rejects a price and tax and price endings are the store's.
- **Nothing dropped silently.** Countries excluded by income, skipped by a data guard, or without data are listed with the reason.
- **Every command works without a TTY** and has `--json` output.

## Commands

`bun install`, `bun test`, `bun run typecheck`, `bun run docs` (TypeDoc into `docs/api/`; `docs/` is a separate install because TypeDoc lags TypeScript). Run the CLI from source with `bun src/cli/main.ts <command>`.

## Layout

- `src/core/` - the pure pricing engine: bands, guards, floors and caps, overrides, plan rows and their descriptions (`describe.ts`). No I/O. `core/` imports only `core/`.
- `src/stores/apple/`, `src/stores/google/` - store adapters per product type: read prices, convert a base price, write, re-read. `src/stores/worldbank.ts` fetches World Bank data.
- `src/recording.ts` - record and replay HTTP exchanges. Every adapter takes an injected `fetch`, so the same code runs live, recorded or replayed.
- `src/pipeline.ts` reads what a plan needs and runs the engine; `src/apply.ts` writes and verifies.
- `src/api/` - the library interface (`openProject`, setup and access checks, store product creation, errors in words). `src/index.ts` is the package entry.
- `src/config/` - the YAML config: schema (zod), loading, editing in place with comments kept (the `yaml` document API).
- `src/cli/` - commands, text and JSON output. `src/mcp/` - the MCP server, its plan view (`views/plan.html`, an MCP App) and the plan page. `src/guides/setup.md` is the guide the server gives an agent to set an app up with someone.
- `src/data/` - the pinned World Bank dataset and the CLDR currency table (NOTICE.md).
- `test/api.test.ts` enforces the boundaries: the library never imports `cli/` or `mcp/`, and `core/` is pure.

## Testing

Tests never touch the network. Store traffic comes from recordings of real read-only runs on a test app, with the account's IDs replaced by `tools/scrub-recording.ts` (`fixtures/example-app/`). Writes are captured by a fake `fetch`; some tests script the store's answers after a write so the re-read, a later plan and a restore see the new prices. To add a fixture, record a read-only `plan` of a test app (every run is recorded in the data directory), scrub it with a map of the private strings, and commit the output: the tool refuses to write if anything listed, or any original ID, survives.

Store writes in development go to a test app that reaches no buyers: on the App Store an app or product never submitted for review, on Play an inactive one-time product or a draft base plan.

## Store behavior worth knowing

App Store Connect:

- JWT, ES256 (`kid` key ID, `iss` issuer ID, `aud: appstoreconnect-v1`, 10 minutes), signed with `node:crypto` (`dsaEncoding: 'ieee-p1363'`). Territories are ISO 3166 alpha-3.
- In-app purchases and paid apps have a price schedule, and **a POST replaces the whole schedule**: it names a base territory and every manual price; a territory left out goes back to automatic equalization. So snapshots hold the base territory and every manual price. `plan` refuses when the live base territory differs from the config's.
- Paid apps use `appPriceSchedules`, which mirrors the in-app purchase schedule. App price strings come back as `"499.0"`.
- Subscriptions have no schedule and no automatic prices: each territory's price is its own `subscriptionPrices` resource. One `PATCH /v1/subscriptions/{id}` with inline `subscriptionPrices` creates new prices only where they change. `preserveCurrentPrice` keeps existing subscribers on their price. Prices with `planType: MONTHLY` (12-month commitments billed monthly) are refused.
- Apple's price point IDs are base64url JSON that encodes the product ID; the scrub tool rewrites them.

Google Play:

- Service-account JWT (RS256, scope `androidpublisher`) exchanged at `oauth2.googleapis.com`. Plain `fetch`, no `googleapis`. Regions are ISO 3166 alpha-2.
- **The one-time product PATCH path is lowercase `onetimeproducts`**; the GET is `oneTimeProducts`, and the camel-case PATCH 404s.
- Writes carry the whole product (or the whole subscription with every base plan), every region included.
- **Play has no automatic pricing.** Every region's price is fixed once set. Unbanded regions keep their current price; a region this tool banded that leaves every band is reset to today's conversion of the base, with a warning; one priced well below base by hand is flagged. Which regions were banded comes from the last apply's state.
- Subscription prices change for new subscribers; `migratePrices` moves existing ones (it answers 204 with no body).
- Paid-app prices can't be read or set through the API at all: `plan` lists them to set by hand in Play Console.

## Pricing method

Price level = World Bank PPP conversion factor / market exchange rate (`PA.NUS.PPP` / `PA.NUS.FCRF`, most recent values). Bands map a level to a share of the base price, snapped to the nearest valid base-territory price with the same ending, ties down (on $4.99: $0.99 / $1.49 / $1.99 / $2.49). High-income countries are never banded (`excludedIncome`). Data guards leave a country at the store default, listed, when its data is older than 2021, its level is below 0.08, or the World Bank rate disagrees with the store's implied rate (0.65-1.4x; only a store price in the country's own currency, or one hard-pegged to it, `src/core/pegs.ts`, is compared). A country this tool banded that later fails a guard keeps its price, with a warning, rather than going back up. A live price within the tolerance (default ±10%) of its target is in sync.

## Recordings

Every command that calls a store records the raw responses (and, for an apply, the requests) to a gzipped file in the data directory, with the derived result, so any run can be explained and replayed (`--replay`). Never recorded: the OAuth token exchange, `Authorization` headers, anything read from a credential file. `history.sqlite` is derived from recordings (`data reindex` rebuilds it).

## Style

- No em dashes in docs, output or commit messages; plain hyphens.
- Plain, calm wording in output: name the thing, no hype.
- Store errors reach people in words: `explainError` (`src/api/errors.ts`) says what happened and what to do, keeping the raw error as detail.
- Pin dependencies to exact versions.
- TypeScript strict, Bun runtime; scripts are TypeScript in `tools/`.
