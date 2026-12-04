// Record every HTTP exchange a run makes, and replay a recording in place of the network.
//
// Credentials are never recorded: request headers are not kept at all, and
// Google's OAuth token exchange keeps neither its request body (a signed
// assertion) nor its response (an access token).

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface RecordedExchange {
  method: string;
  url: string;
  body: string | null;
  status: number;
  contentType: string | null;
  response: string;
}

export interface Recording {
  recordedAt: string;
  argv?: string[];
  exitCode?: number;
  entries: RecordedExchange[];
  /** Added by worldwide runs: who ran what, and the derived result, so history can be rebuilt from recordings alone. */
  meta?: Record<string, unknown>;
  derived?: unknown;
}

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REDACTED = '[redacted]';

/** Requests a read-only run may make: GETs, the token exchange, and Play's convertRegionPrices (a read sent as a POST). */
export function isReadOnly(method: string, url: string): boolean {
  if (method === 'GET') return true;
  const path = url.split('?')[0] ?? '';
  return method === 'POST' && (path === TOKEN_URL || path.endsWith('/pricing:convertRegionPrices'));
}

/** Wrap `realFetch` so every exchange is appended to `entries`. With `readOnly`, anything else throws before it is sent. */
export function recordingFetch(realFetch: Fetch, entries: RecordedExchange[], opts: { readOnly: boolean }): Fetch {
  return async (input, init = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    if (opts.readOnly && !isReadOnly(method, url)) throw new Error(`refusing ${method} ${url}: this run is read-only`);
    const res = await realFetch(input, init);
    const isToken = url.split('?')[0] === TOKEN_URL;
    entries.push({
      method,
      url,
      body: isToken ? REDACTED : typeof init.body === 'string' ? init.body : null,
      status: res.status,
      contentType: res.headers.get('content-type'),
      response: isToken ? REDACTED : await res.clone().text(),
    });
    return res;
  };
}

/** Match key for a request: method, URL with decoded and sorted query, and JSON body with sorted keys. */
export function requestKey(method: string, url: string, body: string | null | undefined): string {
  const u = new URL(url);
  const query = [...u.searchParams].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`);
  return `${method.toUpperCase()} ${u.origin}${decodeURIComponent(u.pathname)}?${query.join('&')} ${canonicalJson(body)}`;
}

function canonicalJson(body: string | null | undefined): string {
  if (!body || body === REDACTED) return '';
  try {
    return JSON.stringify(sortKeys(JSON.parse(body)));
  } catch {
    return body;
  }
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortKeys(x)]));
  }
  return v;
}

/**
 * A fetch that answers from a recording. A request recorded more than once (an apply reads the
 * same URLs before and after its write) gets its responses in recorded order, the last one
 * repeating. An unrecorded request throws, naming it.
 */
export const asksForBase = (url: string): boolean => /[?&]include=baseTerritory(&|$)/.test(url);

/** A schedule URL without `include=baseTerritory`, as recordings made before the tool asked for it have it. */
export function withoutBaseInclude(url: string): string {
  const u = new URL(url);
  u.searchParams.delete('include');
  return u.toString();
}

export function replayFetch(recording: Recording): Fetch {
  const byKey = new Map<string, RecordedExchange[]>();
  for (const e of recording.entries) {
    const k = requestKey(e.method, e.url, e.body);
    byKey.set(k, [...(byKey.get(k) ?? []), e]);
  }
  const served = new Map<string, number>();
  const next = (k: string): RecordedExchange | undefined => {
    const list = byKey.get(k);
    if (!list) return undefined;
    const i = served.get(k) ?? 0;
    served.set(k, i + 1);
    return list[Math.min(i, list.length - 1)];
  };
  return async (input, init = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    if (url.split('?')[0] === TOKEN_URL) {
      return Response.json({ access_token: 'replay', token_type: 'Bearer', expires_in: 3600 });
    }
    const body = typeof init.body === 'string' ? init.body : null;
    // Recordings made before the tool asked for a schedule's base territory have the same GET without `include`.
    const e = next(requestKey(method, url, body)) ?? (method === 'GET' && asksForBase(url) ? next(requestKey(method, withoutBaseInclude(url), body)) : undefined);
    if (!e) throw new Error(`not in the recording: ${method} ${url}${body ? ` ${body}` : ''}`);
    return new Response(e.response, { status: e.status, headers: e.contentType ? { 'content-type': e.contentType } : {} });
  };
}
