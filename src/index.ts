/**
 * Purchasing-power-adjusted prices for apps on the App Store and Google Play.
 *
 * `worldwide-pricing` is the engine behind the `worldwide` command, as a library. It runs on Bun,
 * on your machine: store credentials are read from local files and sent only to Apple and Google.
 *
 * ```ts
 * import { openProject } from 'worldwide-pricing';
 *
 * const project = openProject({ config: 'pricing.yaml' });
 * const plan = await project.plan();                  // reads the stores, changes nothing
 * console.log(plan.summary.changes);                  // { apple: 3, google: 0 }
 *
 * const result = await project.apply({
 *   plan,                                             // refused if live prices moved since
 *   confirm: ({ changes }) => askUser(changes),       // nothing is written without this
 * });
 * if (result.didNotTake.length) await project.restore(result.snapshot!, { confirm: () => true });
 * ```
 *
 * The main entry points:
 * - {@link openProject}: plan, apply, restore, check and history for one product in a config.
 * - {@link createConfig}, {@link checkAccess}, {@link checkAppStoreAccess}, {@link checkPlayAccess}: setting an app up.
 * - {@link addProduct} and {@link checkProductAccess}: adding a product (a paid app's in-app purchases) to an app.
 * - {@link createStoreProducts}: creating an in-app purchase a store doesn't have yet, not for sale.
 * - {@link ConfigEditor} and {@link previewSession}: editing a config with prices recomputed as you go.
 * - {@link refreshData}, {@link reindexHistory}, {@link purgeRecordings}: the tool's local data.
 *
 * This interface is new and will change before 1.0.
 *
 * @packageDocumentation
 */

// ---- one app's pricing ----
export {
  type ApplyOptions,
  type ApplyProgress,
  type ApplyResult,
  type CheckResult,
  type DatasetInfo,
  type Finding,
  loadPlan,
  type OpenOptions,
  openProject,
  type PendingApply,
  type Plan,
  type Project,
  type RestoreChange,
  type RestoreOptions,
  type RestoreProgress,
  type RestoreResult,
  type RunInfo,
  runOf,
  savePlan,
  type SavedPlan,
  STALE_DATASET_DAYS,
  type StoreChoice,
} from './api/project.ts';

// ---- setup ----
export {
  type AccessCheck,
  type AccessStep,
  type AppleKeyFileInfo,
  appsDir,
  type AppStoreAccessInput,
  checkAccess,
  checkProductAccess,
  checkAppStoreAccess,
  checkPlayAccess,
  createConfig,
  type CreateConfigResult,
  importKeyFile,
  inspectAppleKeyFile,
  inspectServiceAccountFile,
  type PlayAccessInput,
  type ServiceAccountInfo,
} from './api/setup.ts';
export { createAppStoreProduct, createPlayProduct, type CreateInput, createStoreProducts, PRODUCT_NAME_MAX } from './api/create.ts';
export { type ConfigAnswers, toleranceExplanation, toleranceRange } from './config/new.ts';
export { type AppleCredentials, CredentialError, type GoogleCredentials } from './credentials.ts';

// ---- editing a config ----
export { ConfigEditor, type OverrideValue } from './config/edit.ts';
export { addProduct, type NewProduct, newProductId } from './config/add-product.ts';
export { ConfigError, DEFAULT_CONFIG_FILE, type LoadedConfig, loadConfig } from './config/load.ts';
export { type ConfigFile, configSchema, type ProductConfig } from './config/schema.ts';
export {
  addBand,
  EDGE_STEP,
  INCOME_GROUPS,
  MULTIPLIER_STEP,
  priceLadder,
  removeBand,
  stepBandEdge,
  stepBandMultiplier,
  stepCountry,
  stepTolerance,
  toggleIncome,
} from './config/steps.ts';
export { type PreviewPlan, type PreviewSession, previewSession, type PreviewSource, StoreDataMissing } from './preview.ts';

// ---- reading a plan ----
export {
  effectivePrice,
  isChange,
  type PlanSummary,
  reasonText,
  STATUS_HELP,
  statusExplanation,
  statusWord,
  summarize,
  warningText,
} from './core/describe.ts';
export type { AppleRow, Decision, GoogleRow, GuardProblem, PlanRow, Warning } from './core/plan.ts';
export type { Band } from './core/bands.ts';
export type { Base, BandSpec, Guards, PricingConfig, PricingMethod } from './core/config.ts';
export { DEFAULT_METHOD } from './core/config.ts';
export type { Country, PriceLevel, WbCountry, WbIndicatorRow, WorldBankRaw } from './core/countries.ts';
export { fromPlay, label, type Money, type PlayMoney } from './core/money.ts';
export type { WriteSummary } from './apply.ts';
export type { ProductType } from './stores/apple/schedule.ts';

// ---- local data ----
export { type AppHistory, appHistory, type DataRefreshResult, forgetAppHistory, refreshData, reindexHistory, type ReindexResult } from './api/data.ts';
export { type Dataset, loadDataset } from './data/dataset.ts';
export type { ObservationDbRow, RunSummary } from './history.ts';
export { dataDir, purgeRecordings } from './storage.ts';
export type { Fetch, RecordedExchange } from './recording.ts';
export { VERSION } from './run.ts';
export { APP_STORE_CONNECT_KEYS, APPLE_STATUS_PAGE, type ErrorContext, errorContext, type ErrorExplanation, explainError, PLAY_CONSOLE, plainText } from './api/errors.ts';
export { isNetworkFailure, StoreError, type StoreName } from './stores/errors.ts';
export { type AppStoreListing, iconAt, lookupAppStore, nameFromTitle, parseStoreLink, type StoreLink } from './api/listing.ts';
export { type DefaultsDifference, differencesFromDefaults } from './config/defaults.ts';
export { type AppStoreCatalog, listAppStoreProducts, listPlayProducts, type StoreProduct } from './api/catalog.ts';
