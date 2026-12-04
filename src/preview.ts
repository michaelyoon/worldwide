// Prices for a config editor (the desktop app), recomputed after every edit. Store reads come from the latest
// recording for this app and product first, and from the stores only for what it lacks (a band
// price never read before) or when the user asks for a fresh read. Nothing here writes to a store.
import { basename, sep } from 'node:path';
import type { ConfigEditor } from './config/edit.ts';
import { pricingConfig } from './config/load.ts';
import { appleKey, googleServiceAccount } from './credentials.ts';
import type { Dataset } from './data/dataset.ts';
import type { Band } from './core/bands.ts';
import type { PricingConfig } from './core/config.ts';
import type { PlanRow } from './core/plan.ts';
import { buildPlan } from './pipeline.ts';
import { asksForBase, type Fetch, type RecordedExchange, type Recording, recordingFetch, requestKey, TOKEN_URL, withoutBaseInclude } from './recording.ts';
import { listRecordings, readRecording, readState } from './storage.ts';
import { ascToken } from './stores/apple/client.ts';
import { playAccessToken } from './stores/google/client.ts';

/** A preview needs store data the recording lacks, and live reads are off. */
export class StoreDataMissing extends Error {
  override name = 'StoreDataMissing';
}

const APPLE_API = 'https://api.appstoreconnect.apple.com/';

/**
 * The newest recording for this app and product that read everything a plan needs: any command's
 * but review's, whose recordings hold only what its cache lacked.
 */
export function latestRecording(app: string, product: string): { path: string; recording: Recording } | undefined {
  const dir = `${sep}runs${sep}${app}${sep}${product}${sep}`;
  const path = listRecordings()
    .filter((p) => p.includes(dir) && !p.endsWith('-review.json.gz'))
    .at(-1);
  return path ? { path, recording: readRecording(path) } : undefined;
}

export interface PreviewSource {
  fetch: Fetch;
  /** When the cached store reads were made, or null when everything came from the stores this session. */
  readAt(): string | null;
  /** Forget cached reads, so the next preview reads the stores again. */
  refresh(): void;
  /** Exchanges made with the stores this session, for a recording. */
  liveEntries: RecordedExchange[];
}

/** Live access: a fetch, and the bearer token for a store URL (read from credentials only when needed). */
export interface LiveAccess {
  fetch: Fetch;
  token(url: string): Promise<string>;
}

/**
 * Serve reads from `seed` (later entries win, so an apply's re-read beats its before-read), and
 * fall back to the stores for anything missing. Store clients are given a placeholder token; a
 * live request gets a real one here, so a fully cached preview never reads a credential.
 */
export function previewSource(seed: Recording | undefined, live: LiveAccess | undefined): PreviewSource {
  const cache = new Map<string, { status: number; contentType: string | null; response: string }>();
  let readAt: string | null = null;
  const loadSeed = () => {
    cache.clear();
    readAt = seed?.recordedAt ?? null;
    for (const e of seed?.entries ?? []) if (e.url.split('?')[0] !== TOKEN_URL && e.status < 400) cache.set(requestKey(e.method, e.url, e.body), e);
  };
  loadSeed();
  const liveEntries: RecordedExchange[] = [];
  const recorded = live && recordingFetch(live.fetch, liveEntries, { readOnly: true });
  return {
    liveEntries,
    readAt: () => readAt,
    refresh() {
      seed = undefined;
      loadSeed();
    },
    fetch: async (input, init = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      const body = typeof init.body === 'string' ? init.body : null;
      const key = requestKey(method, url, body);
      const hit = cache.get(key) ?? (method === 'GET' && asksForBase(url) ? cache.get(requestKey(method, withoutBaseInclude(url), body)) : undefined);
      if (hit) return new Response(hit.response, { status: hit.status, headers: hit.contentType ? { 'content-type': hit.contentType } : {} });
      if (!live || !recorded) throw new StoreDataMissing(`no saved store data for ${method} ${url.split('?')[0]}`);
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${await live.token(url)}`);
      const res = await recorded(input, { ...init, headers });
      if (res.ok) cache.set(key, { status: res.status, contentType: res.headers.get('content-type'), response: await res.clone().text() });
      return res;
    },
  };
}

/** A plan priced for preview: rows and bands, with no way to write. */
export interface PreviewPlan {
  /** The pricing method as the engine applied it. */
  config: PricingConfig;
  bands: Band[];
  rows: PlanRow[];
}

export interface PreviewSession {
  source: PreviewSource;
  /** The recording the cached reads came from. */
  seededFrom?: string;
  /** Price the editor's config as it stands now, saved or not. */
  plan(editor: ConfigEditor): Promise<PreviewPlan>;
}

/**
 * Price a config as it is edited, for an editor such as the desktop app. Store reads come from
 * the latest recording for the app and product first; with `live`, anything it lacks is read from
 * the stores (read-only), with credentials read only then. Without `live`, a missing read throws
 * {@link StoreDataMissing}. Nothing here writes to a store.
 */
export function previewSession(editor: ConfigEditor, dataset: Dataset, opts: { live: boolean; configDir: string }): PreviewSession {
  const file = editor.config();
  const product = editor.product();
  const latest = latestRecording(file.app, product.id);
  let appleToken: { value: string; at: number } | undefined;
  let googleToken: { value: Promise<string>; at: number } | undefined;
  const live: LiveAccess = {
    fetch: (input, init) => globalThis.fetch(input, init),
    token(url) {
      if (url.startsWith(APPLE_API)) {
        if (!appleToken || Date.now() - appleToken.at > 8 * 60_000) appleToken = { value: ascToken(appleKey(editor.config(), opts.configDir)), at: Date.now() };
        return Promise.resolve(appleToken.value);
      }
      if (!googleToken || Date.now() - googleToken.at > 50 * 60_000) {
        googleToken = { value: playAccessToken(live.fetch, googleServiceAccount(editor.config(), opts.configDir)), at: Date.now() };
      }
      return googleToken.value;
    },
  };
  const source = previewSource(latest?.recording, opts.live ? live : undefined);
  const placeholder = 'preview';

  return {
    source,
    ...(latest ? { seededFrom: basename(latest.path) } : {}),
    plan(ed) {
      const f = ed.config();
      const p = ed.product();
      const state = readState(f.app, p.id);
      return buildPlan(
        pricingConfig(f, p),
        dataset.raw,
        {
          type: p.type,
          ...(p.apple ? { apple: { ...p.apple, token: () => placeholder } } : {}),
          ...(p.google ? { google: { ...p.google, token: async () => placeholder } } : {}),
          ...(state ? { previouslyBanded: new Set(state.playBandedRegions) } : {}),
          ...(state?.appleBandedTerritories ? { appleBanded: new Set(state.appleBandedTerritories) } : {}),
        },
        source.fetch,
      );
    },
  };
}
