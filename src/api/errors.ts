// Store errors in words people can act on. Every front end (the CLI, the MCP server, the desktop app)
// says the same thing, with the raw error kept as `detail` for a bug report.
import { dirname } from 'node:path';
import { loadConfig } from '../config/load.ts';
import { readAppleKey, readServiceAccount } from '../credentials.ts';
import { StoreError } from '../stores/errors.ts';

/** Apple's status page for its developer services, App Store Connect's API among them. */
export const APPLE_STATUS_PAGE = 'https://developer.apple.com/system-status/';
/** Play Console's home, which opens the developer account last used. */
export const PLAY_CONSOLE = 'https://play.google.com/console';
/** App Store Connect's API keys page. */
export const APP_STORE_CONNECT_KEYS = 'https://appstoreconnect.apple.com/access/integrations/api';

export interface ErrorExplanation {
  /**
   * What happened and what to do, in plain words: paragraphs separated by a blank line, with the
   * names of things to find in **bold**. The raw message when there is nothing to add.
   */
  message: string;
  /** The raw error, when `message` replaced it. */
  detail?: string;
  /** The page to go to next: a store's status page, or the console where the fix is. */
  link?: { label: string; url: string };
}

/** A message without its **bold** marks, for plain text. */
export const plainText = (message: string) => message.replace(/\*\*([^*]+)\*\*/g, '$1');

/**
 * Which credentials made the request, so an explanation can name the entry to fix in each console:
 * the service account's email and the App Store key's ID. Neither is secret.
 */
export interface ErrorContext {
  serviceAccount?: string;
  appleKeyId?: string;
}

/** The credentials a config names, as far as they can be read; nothing when they can't. */
export function errorContext(config: string): ErrorContext {
  const out: ErrorContext = {};
  try {
    const { file } = loadConfig(config);
    const dir = dirname(config);
    try {
      if (file.credentials.google) out.serviceAccount = readServiceAccount(file.credentials.google, dir).client_email;
    } catch {}
    try {
      const apple = file.credentials.apple;
      if (apple) out.appleKeyId = 'keyId' in apple ? apple.keyId : readAppleKey(apple, dir).key_id;
    } catch {}
  } catch {}
  return out;
}

/**
 * Play refuses to convert prices for a new app until it has been sent for review once, whatever the
 * service account's permissions (seen on a new test app, 2026-11-30): an internal testing release alone
 * isn't reviewed. Reads of the app's products work all along.
 */
const NEVER_REVIEWED =
  "If the permissions are already right and the app is new, Play may refuse to convert prices for it until it has been sent for review once. In Play Console, finish the setup tasks on the app's **Dashboard**, then send a release for review: **Closed testing** with only yourself as a tester is enough, and stays private. An internal testing release isn't reviewed, so it doesn't count.";

/** The first StoreError in an error's cause chain. */
function storeErrorIn(e: unknown): StoreError | undefined {
  for (let x = e, depth = 0; x instanceof Error && depth < 5; x = x.cause, depth++) if (x instanceof StoreError) return x;
  return undefined;
}

/**
 * An error in words, with the raw message kept as `detail` when it was replaced. With `context`, a
 * refusal names the service account or key involved ({@link errorContext}).
 */
export function explainError(e: unknown, context: ErrorContext = {}): ErrorExplanation {
  const raw = e instanceof Error ? e.message : String(e);
  const s = storeErrorIn(e);
  if (!s) return { message: raw };
  const apple = s.store === 'apple';
  const name = apple ? 'App Store Connect' : 'Google Play';
  const explained = (paragraphs: string[], link?: ErrorExplanation['link']): ErrorExplanation => ({ message: paragraphs.join('\n\n'), detail: raw, ...(link ? { link } : {}) });

  if (s.status === 0) return explained([`Couldn't reach ${name}. Check the internet connection, then try again.`]);
  if (s.status >= 500) {
    return apple
      ? explained([`App Store Connect isn't answering properly right now (error ${s.status}), so it may be down. Apple's status page says whether it is. Try again in a few minutes.`], {
          label: "Check Apple's status page",
          url: APPLE_STATUS_PAGE,
        })
      : explained([`Google Play isn't answering properly right now (error ${s.status}), so it may be down. Try again in a few minutes.`]);
  }
  if (s.status === 429) return explained([`${name} is limiting how often it can be asked (error 429). Wait a minute, then try again.`]);

  const keys = { label: 'Open the keys page', url: APP_STORE_CONNECT_KEYS };
  const key = context.appleKeyId ? [`Worldwide uses the App Store Connect API key **${context.appleKeyId}**.`] : [];
  if (apple && s.status === 401) {
    return explained(
      [...key, `App Store Connect didn't accept ${context.appleKeyId ? 'it' : 'the API key'} (error 401). It may have been revoked, or the key ID or issuer ID may be wrong.`, 'Check the key in App Store Connect under **Users and Access > Integrations**.'],
      keys,
    );
  }
  if (apple && s.status === 403) {
    return explained([...key, `App Store Connect refused this request (error 403). The key's role may not allow it: Worldwide needs **App Manager** or **Admin**.`, 'Check its role in App Store Connect under **Users and Access > Integrations**.'], keys);
  }
  if (!apple && (s.status === 401 || s.status === 403)) {
    const app = s.packageName ?? 'this app';
    const account = context.serviceAccount;
    return explained(
      [
        ...(account ? [`Worldwide uses the service account **${account}**.`] : []),
        `Google Play refused this request for ${app} (error ${s.status}): ${account ? 'that' : 'the service'} account doesn't have permission to do this for the app.`,
        `In Play Console, open the account menu at the top right, then **Manage developer account > Users and permissions**. Click the service account, and on its **App permissions** tab check ${app}: it needs to view the app and manage its products. A change can take a few minutes to apply.`,
        ...(s.path.includes('convertRegionPrices') ? [NEVER_REVIEWED] : []),
      ],
      { label: 'Open Play Console', url: PLAY_CONSOLE },
    );
  }
  return explained([`${name} turned down a request from Worldwide (error ${s.status}). This is most likely a problem in Worldwide itself; the details below help report it.`]);
}
