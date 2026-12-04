// Make a store recording safe to publish as a test fixture: replace the account's identifiers with
// example ones, keeping every price, currency and country as read. Run it on read-only recordings
// of a test app, then commit the output.
//
//   bun tools/scrub-recording.ts --map map.json --out fixtures/example-app in1.json.gz in2.json.gz
//
// map.json lists the private strings and what each becomes, longest first wins:
//   { "com.yourco.app": "com.example.app", "your_unlock": "example_unlock", "Your App": "Example App" }
//
// Replaced as well, without being listed:
// - Apple's numeric resource IDs (apps, products, schedules, subscription groups), each with a fake
//   ID of the same length, the same in every file of one run;
// - the same IDs inside Apple's price point and price IDs, which are base64url-encoded JSON such as
//   {"s":"<product id>","t":"USA","p":"10001"}.
// Dropped: the run's derived result (it holds the config text, with key IDs and paths) and argv.
//
// It refuses to write when any private string or original ID is still there afterwards, decoded
// IDs included. The OAuth token exchange is never recorded in the first place.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Recording } from '../src/recording.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { map: { type: 'string' }, out: { type: 'string' } } });
if (!values.map || !values.out || !positionals.length) {
  console.error('usage: bun tools/scrub-recording.ts --map map.json --out <dir> <recording.json.gz>...');
  process.exit(2);
}
const named = Object.entries(JSON.parse(readFileSync(values.map, 'utf8')) as Record<string, string>).sort((a, b) => b[0].length - a[0].length);

const read = (f: string): Recording => JSON.parse((f.endsWith('.gz') ? gunzipSync(readFileSync(f)) : readFileSync(f)).toString('utf8')) as Recording;
const recordings = positionals.map((f) => ({ file: f, rec: read(f) }));

// Apple's numeric IDs: every resource "id" that is all digits, and long digit runs in URL paths.
const ids = new Map<string, string>();
const idOf = (id: string) => {
  if (!ids.has(id)) ids.set(id, `9${String(ids.size + 1).padStart(id.length - 1, '0')}`);
};
for (const { rec } of recordings)
  for (const e of rec.entries) {
    for (const m of e.response.matchAll(/"id"\s*:\s*"(\d{6,})"/g)) idOf(m[1] as string);
    for (const m of new URL(e.url).pathname.matchAll(/\/(\d{6,})(?=\/|$)/g)) idOf(m[1] as string);
  }

const b64 = /[A-Za-z0-9_-]{24,}={0,2}/g;
const decode = (t: string): string | null => {
  try {
    const s = Buffer.from(t, 'base64url').toString('utf8');
    return s.startsWith('{') && s.endsWith('}') && Buffer.from(s, 'utf8').toString('base64url') === t.replace(/=+$/, '') ? s : null;
  } catch {
    return null;
  }
};

function plain(s: string): string {
  for (const [from, to] of named) s = s.split(from).join(to);
  for (const [from, to] of ids) s = s.replace(new RegExp(`(?<!\\d)${from}(?!\\d)`, 'g'), to);
  return s;
}
/** Replace in the text and inside every base64url JSON token in it. */
const scrub = (s: string): string =>
  plain(
    s.replace(b64, (t) => {
      const d = decode(t);
      return d === null ? t : Buffer.from(plain(d), 'utf8').toString('base64url');
    }),
  );

/** Everything that must not survive, checked in the text and in each decoded token. */
function leaks(s: string): string[] {
  const texts = [s, ...[...s.matchAll(b64)].map((m) => decode(m[0])).filter((d): d is string => d !== null)];
  const found = new Set<string>();
  for (const t of texts) {
    for (const [from] of named) if (t.includes(from)) found.add(from);
    for (const [from] of ids) if (new RegExp(`(?<!\\d)${from}(?!\\d)`).test(t)) found.add(from);
  }
  return [...found];
}

mkdirSync(values.out, { recursive: true });
let failed = false;
for (const { file, rec } of recordings) {
  const out: Recording = {
    recordedAt: rec.recordedAt,
    entries: rec.entries.map((e) => ({ ...e, url: scrub(e.url), body: e.body === null ? null : scrub(e.body), response: scrub(e.response) })),
    ...(rec.meta ? { meta: JSON.parse(scrub(JSON.stringify(rec.meta))) as Record<string, unknown> } : {}),
  };
  const text = JSON.stringify(out);
  const left = leaks(text);
  const dest = join(values.out, basename(file));
  if (left.length) {
    failed = true;
    console.error(`${file}: still holds ${left.join(', ')}; not written`);
  } else {
    writeFileSync(dest, gzipSync(text));
    console.log(`${dest}: ${out.entries.length} requests`);
  }
}
console.log(`${ids.size} numeric IDs replaced`);
process.exit(failed ? 1 : 0);
