// record-fetch - record every fetch a script makes, for replay in tests.
//
// Usage: RECORD_OUT=<file.json> node --import <this file> <script> [args]
//    or: RECORD_OUT=<file.json> bun --preload <this file> <script> [args]
//
// Loaded before the script, it wraps globalThis.fetch and writes every
// request and response to RECORD_OUT when the process exits. Read-only by
// construction: a request that could write to a store throws before it is
// sent, so a script run with --commit by mistake fails instead of writing.
// Credentials are never recorded (see src/recording.ts).
import { writeFileSync } from 'node:fs';
import { type RecordedExchange, type Recording, recordingFetch } from '../src/recording.ts';

const out = process.env.RECORD_OUT;
if (!out) throw new Error('record-fetch: set RECORD_OUT to the file to write');

const entries: RecordedExchange[] = [];
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = recordingFetch((input, init) => realFetch(input, init), entries, { readOnly: true }) as typeof fetch;

process.on('exit', (exitCode) => {
  const recording: Recording = { recordedAt: new Date().toISOString(), argv: process.argv.slice(1), exitCode, entries };
  writeFileSync(out, `${JSON.stringify(recording, null, 1)}\n`);
});
