// A store answered with an error. The message stays the raw one (method, path, status and body),
// which is what a bug report needs; explainError (src/api/errors.ts) turns it into words for people.

export type StoreName = 'apple' | 'google';

export class StoreError extends Error {
  readonly store: StoreName;
  /** The HTTP status, or 0 when no answer came back. */
  readonly status: number;
  readonly method: string;
  readonly path: string;
  /** The Play package the request was about; Apple paths name their own resources. */
  readonly packageName: string | undefined;

  constructor(message: string, store: StoreName, status: number, method: string, path: string, packageName?: string) {
    super(message);
    this.name = 'StoreError';
    this.store = store;
    this.status = status;
    this.method = method;
    this.path = path;
    this.packageName = packageName;
  }
}

/**
 * Whether a fetch failed before any answer came back: no connection, a name that didn't resolve, a
 * dropped or timed-out socket. Errors from a recording or a read-only run are thrown by our own fetch
 * wrappers as plain Errors without a code, so they never count.
 */
export function isNetworkFailure(e: unknown): boolean {
  if (!(e instanceof Error) || e instanceof StoreError) return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string' && /^(E[A-Z]+|ConnectionRefused|ConnectionClosed|FailedToOpenSocket|UND_ERR_[A-Z_]+|Timeout.*)$/.test(code)) return true;
  return e.name === 'TypeError' && /fetch failed|unable to connect|network/i.test(e.message);
}

/** Run a fetch, turning a network failure into a StoreError with status 0 that names the store. */
export async function reach(store: StoreName, method: string, path: string, f: () => Promise<Response>, packageName?: string): Promise<Response> {
  try {
    return await f();
  } catch (e) {
    if (!isNetworkFailure(e)) throw e;
    const who = store === 'apple' ? 'App Store Connect' : 'Play';
    throw new StoreError(`${who} ${method} ${path}: no answer (${(e as Error).message})`, store, 0, method, path, packageName);
  }
}
