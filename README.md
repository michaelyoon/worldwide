# Worldwide

Set purchasing-power-adjusted prices for your app on every App Store territory and Google Play region, from your own machine, by asking Claude or from the command line.

Left alone, both stores only convert currency. A $4.99 price becomes the exchange-rate equivalent plus local tax, so in a country where prices run at a quarter of US levels it costs what about $20 feels like in the US. Worldwide sets prices that feel like your base price in each country, using World Bank price-level data, and lets each store turn them into valid local prices.

- **Local only.** No server and no account. It talks to the App Store Connect, Google Play and World Bank APIs and nothing else, and your keys never leave your machine.
- **Plan, then apply.** A plan shows every country's current price, proposed price and the reason, and changes nothing. Applying snapshots the current prices, writes, then re-reads both stores and lists anything that didn't take. `restore` puts the snapshot back.
- **Ask Claude.** An MCP server lets Claude set an app up with you, plan, explain any country's price and edit the config. Writes to the stores always ask you first, in a dialog Claude can't answer.
- **Traceable.** Every price traces back to the data that produced it. The World Bank data is pinned, and every run is recorded so it can be replayed later.
- **Scriptable.** Every command works without a terminal and has `--json` output, for cron and CI.

It prices **non-consumable in-app purchases** (Google Play: one-time products), **auto-renewing subscriptions** and **paid apps**. Not yet: consumables, subscription intro offers and free trials.

Status: early (0.1). It has been used on real apps on both stores, and every store write is verified by reading the store again, but the interface will change before 1.0.

## Install

Worldwide runs on [Bun](https://bun.sh) 1.3 or later.

```sh
bun add -g worldwide-pricing   # puts `worldwide` on your PATH (~/.bun/bin)
worldwide --help
```

Or from source: `git clone https://github.com/michaelyoon/worldwide && cd worldwide && bun install && bun link`.

## Set it up with Claude

In [Claude Code](https://claude.com/claude-code), install the plugin, which runs the server through `bunx` (Bun must be installed; nothing else is needed):

```
/plugin install worldwide --marketplace michaelyoon/worldwide
```

On Claude Code before 2.1.275: `/plugin marketplace add michaelyoon/worldwide`, then `/plugin install worldwide@worldwide`. Or, with `worldwide` installed as above, add the server yourself: `claude mcp add -s user worldwide -- worldwide mcp`.

Then start Claude Code in your app's repository and ask it to **"set up Worldwide pricing for this app"**. It works from a step-by-step guide that comes with the server (`src/guides/setup.md`):

1. It looks in your repository for the bundle ID, package name and product IDs.
2. It walks you through creating an App Store Connect key and a Google Play service account, one click at a time. You do the clicks; it never reads your key files' contents.
3. It asks you the decisions that matter (the base price, how far a price may drift before it's rewritten, what happens to people already subscribed), and writes `pricing.yaml`.
4. It checks the keys work, read-only, and shows you a plan.

Nothing is written to a store until you ask, and then you confirm in a dialog that shows what will be written.

### The Claude desktop app

Add Worldwide to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), next to what's already there, and restart the app:

```json
{
  "mcpServers": {
    "worldwide": {
      "command": "/Users/you/.bun/bin/worldwide",
      "args": ["mcp", "-c", "/path/to/your-app/pricing.yaml"],
      "env": { "PATH": "/Users/you/.bun/bin:/usr/bin:/bin" }
    }
  }
}
```

The desktop app doesn't see your shell's `PATH` and doesn't start in your app's folder, so the paths are spelled out: `which worldwide` gives the first. `-c` names the config; without it, name the config in each request.

In the desktop app a plan also shows its countries in a table under the answer: changes, discounted, full price or every country, with each store's price and why. You apply from the table: its Apply button asks you there, and afterwards Restore previous prices can put back the prices from before that apply. Only you can click them.

### What Claude can do

- **Read:** `plan` (what an apply would change, with each country's reason), `explain_country`, `check` (drift), `history`, `check_access` (are the keys right?), `list_store_products` (what the app already sells), `setup_guide`.
- **Show every country:** in Claude Code, `plan_page` writes the plan as one HTML page and Claude opens it in your browser. It works offline and changes nothing. Claude can also publish it as a claude.ai artifact, to see it on a phone or share it, but only when you ask: the page holds the plan's prices and product IDs (never credentials).
- **Edit the config:** `create_config`, `add_product`, `edit_config` (base price, floor, tolerance, bands, income groups, per-country prices, name, existing subscribers). Each edit is checked as a whole config, and comments are kept.
- **Write to the stores:** `apply` (only a plan made in the same session, refused if live prices changed since), `restore`, `create_store_product`.

**Store writes ask you, not Claude.** Each opens a confirmation in the client's own window (MCP elicitation) with what will be written. In Claude Code the three write tools are marked as needing you, so Claude Code also asks before each call, in every permission mode. A client that can't show a confirmation is refused and given the `worldwide apply <plan-file>` command to run yourself. No tool returns a credential.

Worldwide supports Claude (Claude Code and the Claude desktop app). The server is standard MCP, so other agents may work, but they haven't been tested.

## Set it up by hand

```sh
cd path/to/your-app
worldwide init       # writes pricing.yaml: app, product IDs, base price, key files, tolerance
worldwide plan       # what would change; changes nothing
worldwide apply      # shows the plan, asks, snapshots, writes, re-reads and verifies
worldwide check      # later: has anything drifted?
```

### Keys

**App Store Connect:** an API key with the App Manager or Admin role (Users and Access > Integrations). Download the `.p8` file and note its key ID and your issuer ID. Point the config at the three, or at one JSON file with `key` (the `.p8` contents), `key_id` and `issuer_id`.

**Google Play:** a Google Cloud service account, invited in Play Console (Users and permissions) with permission to manage your app's products. Point the config at its JSON key file, or at an environment variable holding it base64-encoded, which suits CI.

Key paths are relative to the config file, or start with `~/` for your home folder, which keeps keys out of your repository. Worldwide never prints a credential and never writes one to its recordings.

## How it prices

1. **Price level.** For each country, the World Bank's PPP conversion factor divided by its market exchange rate (`PA.NUS.PPP` / `PA.NUS.FCRF`). A level of 0.25 means prices there run at about a quarter of US prices. See [Where does the data come from?](#where-does-the-data-come-from)
2. **Bands.** The level picks a band, and each band is a share of your base price, snapped to a valid price with the same ending (on $4.99: $0.99, $1.49, $1.99, $2.49):

   | Price level | Share of base | On $4.99 |
   |---|---|---|
   | below 0.20 | 0.2x | $0.99 |
   | below 0.30 | 0.3x | $1.49 |
   | below 0.45 | 0.4x | $1.99 |
   | below 0.60 | 0.5x | $2.49 |
   | otherwise | 1x | $4.99, the store's own conversion |

3. **Income group is a gate.** Countries the World Bank classes as high income are never banded, even with a low price level.
4. **The store converts.** A band price is set in your base currency, and each store converts it to local currency with its own price points, tax and price endings. Apple uses its equalized price for that tier, Google uses `convertRegionPrices`. So Apple never rejects a price, and the two stores can disagree (India at $1.49: INR 149 on the App Store, INR 160 on Play).

**Data guards.** A wrong price level silently underprices a country, so a country is left at the store default, and listed with the reason, when its data is older than 2021, its level is implausibly low (below 0.08), or the World Bank's exchange rate disagrees with the rate implied by the store's own conversion. These have caught real problems: Liberia's level comes out at 0.00 (a dollarized economy), and Bolivia's official rate is far from what the stores use. The rate check uses only a store price in the country's own currency (or one fixed to it, like the CFA franc to the euro). Where both stores sell only in US dollars it can't check the rate; the country is banded anyway, and the plan says how many such countries there are. A country Worldwide already discounted that later fails a guard keeps its price, with a warning, rather than going back up to full price.

Every threshold, band and income group above is a config setting. Per-country overrides always win.

`worldwide plan` for a $4.99 monthly subscription, abridged:

```
worldwide plan: myapp / monthly (nothing is changed)
  base       USA USD 4.99
  method     price level <0.20 $0.99, <0.30 $1.49, <0.45 $1.99, <0.60 $2.49, else $4.99 (each store's own conversion)
             never banded: High income
             data guards: data from 2021 or later, level at least 0.08, World Bank exchange rate within 0.65-1.4x the store's

Changes (98)
  NGA  Nigeria     lower middle income  level 0.13 (2025)  band <0.20 -> $0.99  App Store NGN 7900 -> NGN 1500    Play NGN 7370 -> NGN 1470
  IND  India       lower middle income  level 0.23 (2025)  band <0.30 -> $1.49  App Store INR 499 -> INR 149      Play INR 550 -> INR 160
  IDN  Indonesia   upper middle income  level 0.29 (2025)  band <0.30 -> $1.49  App Store IDR 99000 -> IDR 29000  Play IDR 91000 -> IDR 27000
  ...

Excluded by income group, left at the store default (24)
  GUY  Guyana               high income  level 0.33 (2025)
  ...

Skipped by a data guard, left at the store default (12)
  VEN  Venezuela, RB       data from 2011
  LBR  Liberia             implausible level 0.00
  BOL  Bolivia             World Bank exchange rate 6.91 vs Play's BOB 11.82
  ...

No World Bank data, left at the store default (8)
  TWN  Taiwan
  ...

98 countries banded. 92 changes on the App Store, 89 changes on Google Play.

What apply would send
  App Store    a new price in 92 territories; the other 83 keep theirs. People already subscribed keep what they pay.
  Google Play  update the subscription with all 174 regions of the base plan (Play accepts them only together): 89 change, 85 resent as they are. People already subscribed keep what they pay.
```

Nothing is dropped silently: countries left at the store default are listed with the reason. `--html <file>` writes the same plan as one page to open in a browser, with filters and each country's reason in plain sentences.

## Commands

| Command | What it does |
|---|---|
| `init` | Write `pricing.yaml`, asking in a terminal or from flags (`worldwide --help` lists them). |
| `plan` | Compare the config with live store prices and show what would change. Changes nothing. `--out <file>` saves the plan; `--html <file>` also writes it as one page. |
| `apply` | Recompute the plan, show it, confirm, snapshot the current prices, write, then re-read and report any country that didn't take. `--dry-run` stops before the confirmation. |
| `apply <plan-file>` | Apply a plan saved with `plan --out` exactly. Refused if live prices or the config changed since it was saved. |
| `restore [snapshot]` | Put prices back to a snapshot (`latest`, or a path), with the same verification. Without one, lists snapshots. |
| `check` | Drift since the last apply: prices outside the tolerance and the likely cause, countries whose band or income group changed, prices the last apply reported as not taken, an old dataset. |
| `history [country]` | Past runs, or one country's prices over time (`history india`, `history IN`, `history IND`). |
| `data refresh` | Fetch the current World Bank data and pin it. |
| `data reindex` | Rebuild the history database from the recordings. |
| `data purge --older-than 90d` | Delete old recordings. Apply runs are kept unless `--include-applies`. |
| `mcp` | Run as an MCP server on stdin and stdout, for Claude. See [Set it up with Claude](#set-it-up-with-claude). |

Global options: `-c, --config <file>` (default `./pricing.yaml`), `-p, --product <id>`, `--store apple|google|both` (which store to plan and write; both configured stores are still read, so the decisions are the same either way), `--json`, `-y, --yes`, `--data <file>` (a pinned dataset), `--replay <recording>` (answer store requests from a past run instead of the network).

Exit codes: 0 success, 1 error, 2 usage error, 3 `check` found something that needs a look. Without a terminal, `apply` and `restore` need `--yes`.

## Configuration

One YAML file per app, kept in the app's repository. It holds no secrets. A mistyped key is an error, not a silent default. Claude edits it for you; it is also fine to edit by hand, then run `worldwide plan` to check the result.

```yaml
app: myapp                      # names the folder for recordings, snapshots and history; keep it fixed
name: My App                    # optional: the name people know it by
products:
  - id: premium
    type: iap                   # iap (the default), subscription, or paid-app
    base: { territory: USA, currency: USD, price: 4.99 }   # territory must match the base in App Store Connect
    apple: { bundleId: com.example.myapp, productId: premium_lifetime }
    google: { packageName: com.example.myapp, productId: premium_lifetime }
    overrides:                  # always win; ISO 3166 alpha-3 codes
      IND: 0.99                 # a base-currency price
      CHN: default              # leave at the store default
    floor: 0.99                 # never set a band price below this

tolerance: 0.1                  # a live price within 10% of its target counts as in sync

method:                         # optional; these are the defaults
  bands:
    - { below: 0.2, multiplier: 0.2 }
    - { below: 0.3, multiplier: 0.3 }
    - { below: 0.45, multiplier: 0.4 }
    - { below: 0.6, multiplier: 0.5 }   # or { below: 0.6, price: 2.49 }
  excludedIncome: [High income]
  guards:
    minDataYear: 2021
    minPlausibleLevel: 0.08
    fxAgreement: [0.65, 1.4]
  playUnderpricedShare: 0.8     # flag unbanded Play regions below 80% of the base conversion

credentials:
  apple: { p8File: ~/keys/AuthKey_ABC123.p8, keyId: ABC123, issuerId: 00000000-0000-0000-0000-000000000000 }
  # or: apple: { keyFile: ~/keys/asc-api-key.json }
  google: { serviceAccountFile: ~/keys/play-service-account.json }
  # or: google: { serviceAccountEnv: PLAY_SERVICE_ACCOUNT_B64 }

retention: 90d                  # optional: purge recordings older than this at the start of each run
```

### Subscriptions

```yaml
  - id: pro_monthly
    type: subscription
    existingSubscribers: keep   # or lower
    base: { price: 4.99 }
    apple: { bundleId: com.example.myapp, productId: pro_monthly }
    google: { packageName: com.example.myapp, productId: pro_monthly, basePlanId: monthly }
```

A product is one billing period: on Play, the base plan named by `basePlanId`. `existingSubscribers` is required, because the stores treat people already subscribed differently from new ones:

- `keep`: new prices apply to new subscribers only.
- `lower`: where a price goes down, people already subscribed move to it too (Apple `preserveCurrentPrice: false`, Play `migratePrices`). A price going up never moves anyone, since that needs each store's consent and notice process.

Neither store has automatic prices for subscriptions, so every price is fixed: countries outside the bands keep their current price, and one Worldwide banded that leaves every band goes back to the store's conversion of the base price, with a warning.

### Paid apps

Set `type: paid-app` and leave out the `productId`s: the app's own price is what gets banded.

```yaml
  - id: app
    type: paid-app
    base: { price: 2.99 }
    apple: { bundleId: com.example.myapp }
    google: { packageName: com.example.myapp }
```

- **App Store:** the same as an in-app purchase. Apple's app price schedule works the same way, with the same local prices.
- **Google Play:** Play's API can't read or set a paid app's price; it's set in Play Console only. A plan still works out each region's price from Play's own conversion and lists the banded ones under "Google Play prices to set by hand in Play Console", so you can copy them in. `apply` writes the App Store only. Note that Play doesn't let an app published free become paid.

### Tolerance

Store conversions move with exchange rates. A Play price written as INR 160 can be INR 165 by today's conversion a few weeks later, and without a tolerance a plan would never be clean. A live price within the tolerance of its target counts as in sync; outside it, it's drift and the next apply rewrites it. At ±10%, India's INR 160 target is in sync from INR 144 to 176. A price still at the unbanded default (INR 550) is far outside, so a newly banded country is always written. Smaller means prices follow exchange rates more closely, with more writes; larger means fewer writes and more drift first.

## How the stores behave

- **Both stores take whole-object writes.** For in-app purchases and paid apps Apple replaces the entire price schedule on each write, and any territory left out goes back to automatic pricing. Google takes the whole product, or the whole base plan, with every region. So an apply resends unchanged prices too, and the plan says how many.
- **App Store:** an in-app purchase or paid-app territory given a manual price stops following Apple's exchange-rate adjustments; every other territory follows automatic pricing from the base. A country that leaves every band goes back to automatic pricing on the next apply, with a warning when that raises its price.
- **Google Play has no automatic pricing.** Every region holds a fixed amount once set. Worldwide leaves unbanded regions at their current price. A region it banded itself that has since left every band is reset to today's conversion of the base price, with a warning. Regions priced well below base by hand are flagged, not changed.
- **Price changes take hours** to reach devices. Apps read the live price from StoreKit or Play Billing, so no app release is needed.

> **Check your app for hardcoded prices.** If your app shows a fallback price string (for example "$4.99") until the store answers, buyers in banded countries will see a price higher than the one they'll pay. Show nothing, or a neutral placeholder, until the store returns the real price.

## Data and privacy

Everything Worldwide keeps is on your machine, in `$WORLDWIDE_DATA_DIR`, else `$XDG_DATA_HOME/worldwide`, else `~/.local/share/worldwide`:

- `worldbank/` - pinned World Bank datasets from `data refresh`. A dataset ships with the tool; a plan names the one it used and warns when it's over 400 days old.
- `runs/` - a gzipped recording of every run that called a store: the responses it read and, for an apply, the requests it sent. Never recorded: OAuth token exchanges, `Authorization` headers or anything read from a credential file. `--replay` reruns a past plan from its recording.
- `snapshots/` - store prices before each apply, which `restore` reads.
- `plans/` - plans saved for a later apply, and plan pages.
- `history.sqlite` - one row per run and per country per run, read by `check` and `history`, rebuilt from the recordings by `data reindex`.

See [SECURITY.md](SECURITY.md) for how keys are handled.

## Questions

### Where does the data come from?

From the [World Bank](https://www.worldbank.org/), through its public [data API](https://datahelpdesk.worldbank.org/knowledgebase/articles/889392). It publishes three things Worldwide uses for over 200 economies:

- **PPP conversion factor** (`PA.NUS.PPP`): how many units of local currency buy what one US dollar buys in the US. It comes from the International Comparison Program, a periodic survey of the prices of the same goods and services in every country.
- **Official exchange rate** (`PA.NUS.FCRF`): local currency per US dollar, annual average.
- **Income group** (low, lower middle, upper middle or high income), by gross national income per person, revised every July 1.

### What is a "price level"?

The PPP factor divided by the exchange rate. In India, for example, about 20 rupees buy what $1 buys in the US, while $1 exchanges for about 87 rupees, so the price level is about 20 / 87 = 0.23: things cost about a quarter of what they cost in the US. A $4.99 price converted at the exchange rate (INR 499 on the App Store) therefore feels like paying about $20 would feel in the US. The $1.49 band (INR 149) feels closer to $4.99.

### Why bands instead of an exact price per country?

Bands keep prices on familiar price points, keep countries with similar levels at the same price, and keep prices stable when the data is revised by a few percent each year.

### Why are high-income countries never discounted?

Price level alone would discount some wealthy markets. Several Gulf states, Korea and Poland have price levels below 0.6 but high incomes, where people can pay the full price. The income group check keeps them at the store's default. You can change which groups are excluded in the config.

### Why not use income (GDP per person) directly?

Income differences between countries are much larger than price differences, so prices scaled by income alone come out very low (often under 10% of base). Price level measures what a purchase feels like to a buyer there, which is the goal.

### Won't people buy from a cheaper country?

Each store ties purchases to the account's country, and changing it generally needs a payment method from the new country, so this is rare in practice. The accepted tradeoff is the reverse: well-off buyers in lower-income countries pay less than they could.

### Will this cost me revenue?

Prices in high-income countries don't change, and those are usually where nearly all sales come from. In banded countries the comparison is usually between a sale at $1-2.50 and no sale at all, since few people there buy at the converted full price. For an app without per-user costs, that's a gain.

### Why do the App Store and Google Play show different prices for the same country?

Each store converts the band price to local currency itself, with its own exchange rates, tax handling and price endings. Worldwide doesn't try to make them match.

### Do local prices include tax?

The stores' local prices include whatever tax they add in that country. Bands are set in your base currency before the store's conversion, so a band never compares a taxed price to an untaxed one.

### Why is my country left at the store default?

A plan lists every country it doesn't band, in one of three groups: excluded by income group, skipped by a data guard (with the reason), or no World Bank data at all (Taiwan, Monaco and a few others). You can price any of them with an override.

### Does anything change for people who already bought or subscribed?

A one-time purchase is made once; changing its price affects only future buyers. For subscriptions, see [Subscriptions](#subscriptions): `keep` changes prices for new subscribers only, and `lower` also moves existing subscribers where the price goes down.

### How often should I run it?

Run `worldwide check` monthly or from cron; it exits 3 when something needs a look. After each July 1, run `data refresh` and then `plan` to pick up the new income groups.

### What if something goes wrong?

A plan and `apply --dry-run` change nothing. Before writing, an apply saves a snapshot of every current price, and `restore` puts them back. After writing, it re-reads both stores and lists any country whose price didn't take.

## Use it as a library

The engine behind the command is the `worldwide-pricing` package; the CLI and the MCP server are thin layers over it. It runs on Bun.

```ts
import { openProject } from 'worldwide-pricing';

const project = openProject({ config: 'pricing.yaml' });
const plan = await project.plan();          // reads the stores, changes nothing
const result = await project.apply({
  plan,                                     // refused if live prices moved since
  confirm: ({ changes }) => askUser(changes),
});
```

`bun run docs:open` builds the API reference with TypeDoc and opens it in a browser.

## Contributing

`bun install`, then `bun test` and `bun run typecheck`. The tests run against recordings of real store responses with their IDs replaced (`fixtures/example-app/`, made by `tools/scrub-recording.ts`), so they need no keys and make no network calls.

## Prior art

- [ppp-pricing](https://github.com/iosdevmax/ppp-pricing): an open-source Python tool for subscriptions on both stores.
- StoreLocalizer: a free web tool that recommends GDP- and PPP-adjusted prices.
- PricePush: a hosted service that sets regional prices, with credentials stored server side.

## License

MIT (see [LICENSE](LICENSE)). The bundled World Bank and Unicode CLDR data are under their own licenses: see [NOTICE.md](NOTICE.md).
