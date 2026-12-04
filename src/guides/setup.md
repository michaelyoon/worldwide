# Setting up Worldwide for an app: a guide for agents

This guide is for an AI agent (Claude, ChatGPT, Gemini or another) helping a person set Worldwide up for their app. The person does the steps that need their accounts, in App Store Connect and Play Console. You find what you can, ask what only they can decide, call Worldwide's tools, and explain the results.

It assumes Worldwide's MCP server is connected (`worldwide mcp`). Without it, the same steps work through the command line: `worldwide init` with flags, then `worldwide plan --json` (see `worldwide --help`).

## Rules

1. **Never read a key file's contents.** That means the App Store Connect `.p8` file, its JSON form, and the Google service account JSON. Don't open, print, `cat`, `head`, `base64` or parse them. Their contents would go to your AI provider, and Worldwide's promise is that credentials stay on the person's machine. You may move a key file, set its permissions, and check that it exists (`ls -l`). Worldwide's tools take key files by path and never return their contents.
2. **Never write to a store on the person's behalf.** `apply`, `restore` and `create_store_product` ask the person directly, in a dialog from your client. If one is refused because your client can't ask, give the person the command the refusal includes, to run in their own terminal. Don't work around it, for example by running `worldwide apply --yes` yourself.
3. **Ask, don't assume,** for every decision listed under step 4. A price that is wrong in 100 countries is costly to find later.
4. **Say what happened, and nothing more.** A write is done only when the tool says it was applied and verified. If something didn't take, say which countries.
5. **Don't publish a plan unless the person asks.** A plan page published as a claude.ai artifact (or anywhere else) puts the app's prices and product IDs online. Offer it when it would help; never do it by default.

## What Worldwide does, in two sentences

Both stores convert a US price at the exchange rate, so $4.99 costs about what $20 feels like in a country where prices run at a quarter of US levels. Worldwide puts each country in a price band by its World Bank price level and lets each store convert the band's US price. So tax and local price endings are the store's own, and high-income countries are never discounted.

The default bands, as shares of the base price: price level under 0.20 pays 0.2x, under 0.30 pays 0.3x, under 0.45 pays 0.4x, under 0.60 pays 0.5x, and everyone else pays full price. On a $4.99 base that is $0.99, $1.49, $1.99 and $2.49.

## 1. Find out about the app

Look in the app's repository before asking:

- **Bundle ID (App Store) and package name (Google Play).**
  - Xcode: `PRODUCT_BUNDLE_IDENTIFIER` in `*.xcodeproj/project.pbxproj`.
  - Android: `applicationId` in `app/build.gradle` or `build.gradle.kts`.
  - Expo: `ios.bundleIdentifier` and `android.package` in `app.json` or `app.config.*`.
  - Capacitor: `appId` in `capacitor.config.*`.
  - They are often the same on both stores, but not always.
- **Product IDs.** Look for purchase code (StoreKit, Play Billing, RevenueCat, expo-iap, react-native-iap) and StoreKit configuration files (`*.storekit`). With RevenueCat the IDs may live only in its dashboard. Once the keys work (step 3), `list_store_products` lists what each store actually sells, with prices, so don't worry if the code doesn't show them.

Then ask the person what you couldn't find, and:

- Which stores sell the app.
- What it sells, and which of those to price. Worldwide handles:
  - non-consumable in-app purchases (Play: one-time products);
  - auto-renewing subscriptions (on Play, one base plan per product in the config);
  - a paid app's own price.

  Not yet: consumables, subscription intro offers and free trials, Apple's monthly-billed 12-month commitment plans.
- Whether the app is a paid app on Google Play. Play has no API for an app's price, so Worldwide lists Play's prices for the person to enter by hand in Play Console. It sets App Store paid-app prices itself. Tell them Play's rule before they choose: an app published free on Play can't become paid there (a paid app can go free, but not back). So an app that is free on Play gets its paid-app price on the App Store only, and that product names only `apple` in the config.

## 2. Keys: what the person does in each console

Worldwide reads and writes prices through each store's API, so it needs a key for each store the app is on. These steps need the person's account. Give them the steps for one store at a time, and wait for them.

### App Store Connect API key

1. In App Store Connect: **Users and Access > Integrations > App Store Connect API**, then **Team Keys** (https://appstoreconnect.apple.com/access/integrations/api).
   - The first time, the Account Holder has to click **Request Access**.
2. **Generate API Key** (the + button):
   - Name: anything, such as "Worldwide".
   - Access: **App Manager**. Admin works too, but App Manager is enough.
3. **Download** the key. It's a file named `AuthKey_<KEY ID>.p8`, and Apple offers the download only once.
4. Note the **Key ID** (in the key's row) and the **Issuer ID** (above the table). These are identifiers, not secrets, so the person can tell you them. The Key ID is also in the file's name.
5. **Agreements:** selling in-app purchases or a paid app needs an active Paid Apps Agreement (App Store Connect, **Business**). The access check (step 3) says so if it's missing.

If the team already has a key with App Manager access and the person still has its `.p8` file, that key works too.

### Google Play service account

Play has no keys of its own: it uses a Google Cloud service account that is invited into Play Console.

1. **Google Cloud console** (https://console.cloud.google.com): choose a project, or create one, such as "Worldwide".
2. **Enable the API:** APIs & Services > Library > **Google Play Android Developer API** > Enable.
3. **Create a service account:** IAM & Admin > Service Accounts > **Create service account**.
   - Name: anything.
   - It needs no Google Cloud roles, so skip that step.
4. **Create a JSON key:** open the service account, **Keys > Add key > Create new key > JSON**. The file downloads once.
   - If Google refuses because of an organization policy ("Disable service account key creation"), an organization administrator has to allow key creation for this project.
5. **Invite it in Play Console:** Users and permissions > **Invite new users**.
   - Email address: the service account's email, shown in Google Cloud. It looks like `name@project.iam.gserviceaccount.com`.
   - **App permissions:** add the app, with **View app information** and **Manage store presence**.
   - No account permissions are needed.
6. **Wait a little.** Play can take a few minutes, sometimes longer, to apply a permission change. If the access check fails right after, try again before changing anything.

A service account another tool already uses (EAS Submit, fastlane) works too, if it has those two permissions on this app. Permissions on another app don't carry over.

**A brand-new Play app:** Play refuses to convert prices (`convertRegionPrices`, 403) until the app has been sent for review once. A closed testing release is enough, and the person can't do this through Worldwide. If the access check fails at "Convert a price" with permission denied, and the permissions above are right, this is the likely cause.

### Where the key files go

Keep them out of the app's repository and out of git. A good place, the one Worldwide's desktop app uses:

```sh
mkdir -p ~/.local/share/worldwide/apps/<app-id>/secrets
mv ~/Downloads/AuthKey_XXXXXXXXXX.p8 ~/.local/share/worldwide/apps/<app-id>/secrets/
mv ~/Downloads/<service-account>.json ~/.local/share/worldwide/apps/<app-id>/secrets/
chmod 600 ~/.local/share/worldwide/apps/<app-id>/secrets/*
```

The config can name them as `~/.local/share/...`, so a committed config holds no username. If the person keeps keys somewhere already, use that, as long as it isn't inside a git repository.

## 3. Check what the stores have

Once the key files are in place, call `list_store_products` with the bundle ID or package name and the key files. It lists every in-app purchase and subscription (with Play base plans), and the app's own price on the App Store, each with its US price and state. Show the person, and confirm which products to price.

- A product sold on only one store is fine.
- A product missing from one store can be created there after setup with `create_store_product`, but only for non-consumable in-app purchases, at a US price.
- A product whose US price differs between the stores can't be priced as one product yet.

If `list_store_products` fails, the error says why, in words. Fix the key first (step 2), and see "When something fails" below.

## 4. Decisions to ask the person

Ask each of these. Explain the choice briefly, and recommend the default when they have no view.

1. **The base price** for each product: what the United States pays, which every band is a share of. Usually it's the current US price. If it isn't, say that the first apply changes the US price too.
2. **For each subscription: people already subscribed.**
   - `keep`: a new price is for new subscribers only.
   - `lower`: where a price goes down, people already subscribed move to it too (on Play this sends them Play's own notice).

   A price going up never moves existing subscribers. There's no default; the person must choose.
3. **The drift tolerance** (default ±10%). Each store's conversion moves with exchange rates. Within the tolerance, a live price counts as in sync; outside it, the next apply rewrites it. Example for India's $1.49 band: target INR 170 on Play; live INR 160 or 185 is in sync; INR 150 or 190 is drift. Smaller means more writes; larger lets prices drift further first.
4. **The bands.** Most people keep the defaults to start, and can change them after seeing a plan. Mention that high-income countries are never discounted, and that this can be changed too.
5. **Where the config goes:** `pricing.yaml` at the root of the app's repository is usual. It holds no secrets and is meant to be committed.

## 5. Write the config and check access

1. `create_config` with the app, the first product, the key file paths and the answers above.
   - `app` is a fixed ID that names Worldwide's records, lowercase with hyphens, such as `my-app`.
   - `name` is the name people know it by.
   - Key paths are relative to the config, or start with `~/`.
2. `add_product` for each further product. They share the app's bands and keys.
3. `check_access`, once per product when there are several. It checks each store step by step and stops at the first failure with what to do. Its first Play step names the service account's email, which is what the person invites in Play Console.
   - It can't check whether a key may write without writing. A key with the roles above can.

## 6. Plan, and explain it

`plan` reads the stores and changes nothing. Summarize it for the person:

- how many countries are banded, and at which prices;
- what apply would change, on each store;
- what is left at full price, and why:
  - high income;
  - skipped by a data guard (old data, an implausible price level, or a World Bank exchange rate that disagrees with the store's);
  - no World Bank data;
- every warning, especially a price going back up (a country that left a band) and a country held at its price because its data now fails a guard;
- for a paid app on Play: the list of prices to enter by hand.

`explain_country` answers "why does X get this price?".

To see every country:

- **In a client that shows MCP Apps** (the Claude desktop app), the plan appears as a table under `plan`'s result: filters, search, and each country's reason on a click. It has its own Apply button, which asks the person there. Point them to it, and don't offer a separate apply of your own.
- **Elsewhere** (Claude Code), `plan_page` writes the same table as a local HTML page and returns its path. Open it in the browser (`open <path>` on macOS). It works offline and changes nothing.
- **To see it on a phone or share it**, offer to publish that page as a claude.ai artifact, if your client can. It stays private until the person shares it. Publish only when they say so (rule 5).

To change something (a band, one country's price, the high-income rule, the tolerance), use `edit_config`, then plan again. Every edit is checked as a whole config before it's saved.

Tell the person that nothing has been written to the stores yet.

## 7. Apply, when the person asks

Only when the person asks: `apply` with the `planId` from the last plan.

- Your client shows the person what will be written and asks them to confirm. Their answer goes to Worldwide, not to you.
- Worldwide saves the current prices first, writes, then reads the stores again and reports any country whose price didn't take.
- If your client can't show that dialog, `apply` is refused with a command for the person to run in a terminal. Pass it on as it is. In the Claude desktop app, the plan table's own Apply button is the way: it asks the person in the table, and afterwards offers to restore the previous prices.
- Price changes take a few hours to reach devices. Apps read prices from StoreKit and Play Billing, so no app release is needed. **But an app that shows a hardcoded price string (a fallback, a paywall, a screenshot) overstates the price in banded countries.** Offer to search the code for one.
- `restore` puts the saved prices back, verified the same way.

## 8. Afterwards

- `check` reports drift: prices outside the tolerance and why, countries whose band or income group changed, and old data. The World Bank updates income groups each July. Running `worldwide check` on a schedule (it exits 3 when something needs a look) catches these.
- `history` lists past runs and one country's prices over time.
- `worldwide data refresh` fetches the latest World Bank data.

## When something fails

Worldwide's errors say what happened and what to do, in words, with the store's raw error after them. Pass on the words, and the person's next step. The common ones:

- **App Store 401:** the key is wrong or revoked, or the Key ID or Issuer ID doesn't match the file.
- **App Store 403:** the key's role is too low, or an agreement is missing or expired.
- **Play: signing in to Google fails:** the JSON file isn't a service account key, or the key was deleted in Google Cloud.
- **Play 403 on reading products:** the service account isn't invited in Play Console, or not for this app.
- **Play 403 on "Convert a price":** a missing permission, or a brand-new app never sent for review (see step 2).
- **Play "API not enabled":** step 2.2, in the project the service account belongs to.
- **An app or product not found:** check the IDs against the console. They are case-sensitive.
- **The store is down or the connection failed:** try again later. Apple has a status page: https://developer.apple.com/system-status/
