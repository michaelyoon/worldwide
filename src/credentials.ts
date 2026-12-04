// Credentials are read from files or env vars the config names, and never printed or logged.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { ConfigFile } from './config/schema.ts';
import type { AscKey } from './stores/apple/client.ts';
import type { ServiceAccount } from './stores/google/client.ts';

export class CredentialError extends Error {}

function readJson(path: string, what: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new CredentialError(`cannot read the ${what} at ${path}`);
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Don't echo the parser's message: it can quote the file's contents.
    throw new CredentialError(`the ${what} at ${path} is not valid JSON`);
  }
}

const str = (o: Record<string, unknown>, key: string, what: string): string => {
  const v = o[key];
  if (typeof v !== 'string' || !v) throw new CredentialError(`the ${what} has no "${key}"`);
  return v;
};

/** Where an App Store Connect API key is: one JSON file, or a .p8 file with its key ID and issuer ID. */
export type AppleCredentials = NonNullable<ConfigFile['credentials']['apple']>;
/** Where a Google service account is: a JSON file, or an env var holding the JSON base64-encoded. */
export type GoogleCredentials = NonNullable<ConfigFile['credentials']['google']>;

export function appleKey(config: ConfigFile, dir: string): AscKey {
  const c = config.credentials.apple;
  if (!c) throw new CredentialError('the config has no credentials.apple (an App Store Connect API key)');
  return readAppleKey(c, dir);
}

/**
 * A key file's path from the config: `~/...` is in the home folder, which lets a config kept in a
 * repository name keys outside it without anyone's username; other relative paths resolve
 * against the config's folder.
 */
export function keyPath(dir: string, p: string): string {
  if (p === '~' || p.startsWith('~/')) return join(homedir(), p.slice(1));
  return isAbsolute(p) ? p : resolve(dir, p);
}

/** Read an App Store Connect key. Relative paths resolve against `dir`. */
export function readAppleKey(c: AppleCredentials, dir: string): AscKey {
  if ('keyFile' in c) {
    const what = 'App Store Connect key file';
    const o = readJson(keyPath(dir, c.keyFile), what);
    return { key: str(o, 'key', what), key_id: str(o, 'key_id', what), issuer_id: str(o, 'issuer_id', what) };
  }
  let key: string;
  try {
    key = readFileSync(keyPath(dir, c.p8File), 'utf8');
  } catch {
    throw new CredentialError(`cannot read the App Store Connect key at ${keyPath(dir, c.p8File)}`);
  }
  return { key, key_id: c.keyId, issuer_id: c.issuerId };
}

export function googleServiceAccount(config: ConfigFile, dir: string): ServiceAccount {
  return readServiceAccount(config.credentials.google, dir);
}

/** Read a Google service account. Relative paths resolve against `dir`. */
export function readServiceAccount(c: GoogleCredentials | undefined, dir: string): ServiceAccount {
  const what = 'Google service account';
  let o: Record<string, unknown> | undefined;
  if (c?.serviceAccountFile) {
    o = readJson(keyPath(dir, c.serviceAccountFile), what);
  } else if (c?.serviceAccountEnv) {
    const b64 = process.env[c.serviceAccountEnv];
    if (!b64) throw new CredentialError(`env var ${c.serviceAccountEnv} (the ${what}) is not set`);
    try {
      o = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new CredentialError(`env var ${c.serviceAccountEnv} is not base64-encoded JSON`);
    }
  }
  if (!o) throw new CredentialError('the config has no credentials.google (serviceAccountFile or serviceAccountEnv)');
  return { client_email: str(o, 'client_email', what), private_key: str(o, 'private_key', what) };
}
