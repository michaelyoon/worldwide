// A store listing link, read for what it says about an app: its IDs, its name and its icon.
// An App Store link is looked up through Apple's public lookup, which needs no key; a Google Play
// link holds the package name itself. Play has no public lookup, and its listing page isn't scraped.
//
// The lookup and the icon are on hosts beyond the store APIs (itunes.apple.com, Apple's image host),
// the one exception to the local-only rule: public, read-only, and nothing about the user is sent but
// the app's own Apple ID or bundle ID.
import { canonicalPrice } from '../core/money.ts';
import type { Fetch } from '../recording.ts';

export type StoreLink = { store: 'apple'; appleId: string } | { store: 'google'; packageName: string };

/** What a pasted link names, or null when it isn't a store listing link. */
export function parseStoreLink(text: string): StoreLink | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host === 'apps.apple.com' || host === 'itunes.apple.com') {
    const id = url.pathname.match(/\/id(\d+)(?:\/|$)/)?.[1];
    return id ? { store: 'apple', appleId: id } : null;
  }
  if (host === 'play.google.com') {
    const id = url.searchParams.get('id');
    return id && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(id) ? { store: 'google', packageName: id } : null;
  }
  return null;
}

export interface AppStoreListing {
  appleId: string;
  /** The listing's title, such as "Example App: Daily Reminders". */
  title: string;
  /** The part before a subtitle, such as "Example App": a suggestion for the app's name. */
  name: string;
  bundleId: string;
  /** The US price as "4.99", or null for a free app. */
  price: string | null;
  /** The icon at 512 pixels, on Apple's image host. */
  iconUrl: string;
}

/** The name in a title, without a subtitle after ": " or " - ". */
export const nameFromTitle = (title: string): string => title.split(/: | [-–—] /)[0]?.trim() || title.trim();

/** An Apple artwork URL at another size: its last path part is a template like `512x512bb.jpg`. */
export const iconAt = (url: string, px: number): string => url.replace(/\/\d+x\d+bb\.(jpg|png)$/, `/${px}x${px}bb.png`);

/**
 * Look an app up in the US App Store, by its Apple ID (from a link) or its bundle ID. Null when it
 * has no public listing there, as with an app never released.
 */
export async function lookupAppStore(q: { appleId: string } | { bundleId: string }, fetch: Fetch = (i, init) => globalThis.fetch(i, init)): Promise<AppStoreListing | null> {
  const query = 'appleId' in q ? `id=${encodeURIComponent(q.appleId)}` : `bundleId=${encodeURIComponent(q.bundleId)}`;
  const res = await fetch(`https://itunes.apple.com/lookup?${query}&country=us&entity=software`, {});
  if (!res.ok) throw new Error(`The App Store lookup answered ${res.status}.`);
  const body = (await res.json()) as { results?: Record<string, unknown>[] };
  const r = body.results?.find((x) => x.kind === 'software' || x.wrapperType === 'software');
  if (!r || typeof r.trackName !== 'string' || typeof r.bundleId !== 'string') return null;
  const icon = [r.artworkUrl512, r.artworkUrl100, r.artworkUrl60].find((u): u is string => typeof u === 'string');
  if (!icon) return null;
  const price = typeof r.price === 'number' && r.price > 0 ? canonicalPrice(r.price) : null;
  return { appleId: String(r.trackId), title: r.trackName, name: nameFromTitle(r.trackName), bundleId: r.bundleId, price, iconUrl: icon };
}
