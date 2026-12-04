// Google Play Developer API: service-account JWT (RS256) exchanged for an access token, plain fetch.
import { createSign } from 'node:crypto';
import { type Fetch, TOKEN_URL } from '../../recording.ts';
import { reach, StoreError } from '../errors.ts';

export interface ServiceAccount {
  client_email: string;
  private_key: string;
}

export async function playAccessToken(fetch: Fetch, sa: ServiceAccount): Promise<string> {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  })}`;
  const sig = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const res = await reach('google', 'POST', TOKEN_URL, () =>
    fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${unsigned}.${sig}`,
    }),
  );
  // An outage can answer with an HTML page, so a body that isn't JSON counts as no token.
  const body = (await res.json().catch(() => ({}))) as { access_token?: string };
  // Never include the response body in the error: on success it holds the token.
  if (!res.ok || !body.access_token) throw new StoreError(`Google token exchange failed: ${res.status}`, 'google', res.status, 'POST', TOKEN_URL);
  return body.access_token;
}

export interface PlayClient {
  call<T = unknown>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T>;
}

export function playClient(fetch: Fetch, token: string, packageName: string): PlayClient {
  const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}`;
  return {
    async call<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
      const res = await reach(
        'google',
        method,
        path,
        () =>
          fetch(`${base}${path}`, {
            method,
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        packageName,
      );
      if (!res.ok) throw new StoreError(`Play ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 800)}`, 'google', res.status, method, path, packageName);
      // migratePrices answers 204 with no body (seen live 2026-11-30): success with nothing to read.
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as T;
    },
  };
}
