// App Store Connect API: ES256 JWT signed locally, plain fetch, links.next pagination.
import { createPrivateKey, sign } from 'node:crypto';
import type { Fetch } from '../../recording.ts';
import { reach, StoreError } from '../errors.ts';

export interface AscKey {
  key: string;
  key_id: string;
  issuer_id: string;
}

/** A bearer token valid for ten minutes. */
export function ascToken(key: AscKey): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${enc({ alg: 'ES256', kid: key.key_id, typ: 'JWT' })}.${enc({ iss: key.issuer_id, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' })}`;
  const sig = sign('sha256', Buffer.from(unsigned), { key: createPrivateKey(key.key), dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${sig.toString('base64url')}`;
}

export interface JsonApiResource {
  type: string;
  id: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { type: string; id: string } }>;
}

export interface JsonApiPage {
  data: JsonApiResource[];
  included?: JsonApiResource[];
  links?: { next?: string };
}

export interface AppleClient {
  get<T = unknown>(path: string): Promise<T>;
  /** Every page of a collection, following links.next. */
  all(path: string): Promise<{ data: JsonApiResource[]; included: JsonApiResource[] }>;
  post<T = unknown>(path: string, body: unknown): Promise<T>;
  patch<T = unknown>(path: string, body: unknown): Promise<T>;
}

const API = 'https://api.appstoreconnect.apple.com';

/** An App Store Connect error response as an Error, in words where the cause is known. */
export function appleError(method: string, path: string, status: number, body: unknown): Error {
  const code = (body as { errors?: { code?: string }[] } | null)?.errors?.[0]?.code;
  if (code === 'FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED') {
    return new Error(
      'App Store Connect refused the request because an agreement is missing or has expired. The Account Holder signs it in App Store Connect under Business (Agreements); requests work again once it is in effect.',
    );
  }
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new StoreError(`App Store Connect ${method} ${path}: ${status} ${text.slice(0, 800)}`, 'apple', status, method, path);
}

export function appleClient(fetch: Fetch, token: () => string): AppleClient {
  const request = async <T>(method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown): Promise<T> => {
    const res = await reach('apple', method, path, () =>
      fetch(path.startsWith('http') ? path : `${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      }),
    );
    if (res.status === 204) return null as T;
    // An outage can answer with an HTML page, so an error's body is kept as text when it isn't JSON.
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      if (res.ok) throw new StoreError(`App Store Connect ${method} ${path}: ${res.status} answered with something other than JSON`, 'apple', res.status, method, path);
    }
    if (!res.ok) throw appleError(method, path, res.status, body);
    return body as T;
  };
  const get = <T>(path: string) => request<T>('GET', path);
  return {
    get,
    post: <T>(path: string, payload: unknown) => request<T>('POST', path, payload),
    patch: <T>(path: string, payload: unknown) => request<T>('PATCH', path, payload),
    async all(path) {
      const data: JsonApiResource[] = [];
      const included: JsonApiResource[] = [];
      for (let url: string | undefined = path; url; ) {
        const page: JsonApiPage = await get<JsonApiPage>(url);
        data.push(...page.data);
        included.push(...(page.included ?? []));
        url = page.links?.next;
      }
      return { data, included };
    },
  };
}
