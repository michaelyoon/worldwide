// Store errors in words (src/api/errors.ts), with the raw error kept for a bug report.
import { expect, test } from 'bun:test';
import { APPLE_STATUS_PAGE, explainError, isNetworkFailure, plainText, StoreError } from '../src/index.ts';
import { appleClient } from '../src/stores/apple/client.ts';
import { playClient } from '../src/stores/google/client.ts';
import type { Fetch } from '../src/recording.ts';

const answer = (status: number, body: string, type = 'application/json'): Fetch => async () => new Response(body, { status, headers: { 'content-type': type } });
const caught = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: unknown) => e as Error);

test("Play's 403 names the app and where its permissions are, and keeps the raw answer", async () => {
  const body = JSON.stringify({ error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } });
  const e = await caught(playClient(answer(403, body), 'token', 'com.example.app').call('POST', '/pricing:convertRegionPrices', {}));
  expect(e).toBeInstanceOf(StoreError);
  expect(e.message).toStartWith('Play POST /pricing:convertRegionPrices: 403 ');
  const x = explainError(e);
  expect(x.message).toContain('Google Play refused this request for com.example.app (error 403)');
  expect(x.message).toContain('**Manage developer account > Users and permissions**');
  expect(x.detail).toBe(e.message);
  expect(x.link).toEqual({ label: 'Open Play Console', url: 'https://play.google.com/console' });
  // A new app never sent for review is refused conversions whatever its permissions.
  expect(x.message.split('\n\n').at(-1)).toStartWith('If the permissions are already right and the app is new, Play may refuse to convert prices');
  expect(x.message).toContain('**Closed testing**');
});

test('with the config, a refusal names the service account or key once, in its own paragraph', () => {
  const play = new StoreError('Play POST /x: 403 {}', 'google', 403, 'POST', '/x', 'com.example.app');
  const x = explainError(play, { serviceAccount: 'worldwide@example.iam.gserviceaccount.com' });
  expect(x.message.split('\n\n')).toEqual([
    'Worldwide uses the service account **worldwide@example.iam.gserviceaccount.com**.',
    "Google Play refused this request for com.example.app (error 403): that account doesn't have permission to do this for the app.",
    'In Play Console, open the account menu at the top right, then **Manage developer account > Users and permissions**. Click the service account, and on its **App permissions** tab check com.example.app: it needs to view the app and manage its products. A change can take a few minutes to apply.',
  ]);
  expect(x.message.split('worldwide@example').length - 1).toBe(1);
  // Only a refused conversion mentions review: other refusals are about permissions.
  expect(x.message).not.toContain('sent for review');
  expect(plainText(x.message)).toStartWith('Worldwide uses the service account worldwide@example.iam.gserviceaccount.com.');
  const apple = new StoreError('App Store Connect GET /v1/apps: 401 {}', 'apple', 401, 'GET', '/v1/apps');
  const a = explainError(apple, { appleKeyId: 'ABC123' });
  expect(a.message).toStartWith("Worldwide uses the App Store Connect API key **ABC123**.\n\nApp Store Connect didn't accept it (error 401).");
  expect(a.link?.label).toBe('Open the keys page');
});

test('an App Store Connect outage answered with a web page points to Apple\'s status page', async () => {
  const e = await caught(appleClient(answer(503, '<html>Service Unavailable</html>', 'text/html'), () => 'jwt').get('/v1/apps'));
  expect(e).toBeInstanceOf(StoreError);
  expect((e as StoreError).status).toBe(503);
  const x = explainError(e);
  expect(x.message).toContain("App Store Connect isn't answering properly right now (error 503)");
  expect(x.link).toEqual({ label: "Check Apple's status page", url: APPLE_STATUS_PAGE });
  expect(x.detail).toContain('<html>Service Unavailable</html>');
});

test('no answer at all says which store could not be reached', async () => {
  const offline: Fetch = async () => {
    throw new TypeError('fetch failed');
  };
  const e = await caught(playClient(offline, 'token', 'com.example.app').call('GET', '/oneTimeProducts'));
  expect((e as StoreError).status).toBe(0);
  expect(explainError(e).message).toBe("Couldn't reach Google Play. Check the internet connection, then try again.");
});

test("a recording's own errors are not network failures, and pass through unchanged", async () => {
  const miss = new Error('not in the recording: GET https://example.com');
  expect(isNetworkFailure(miss)).toBe(false);
  const replay: Fetch = async () => {
    throw miss;
  };
  expect(await caught(playClient(replay, 'token', 'com.example.app').call('GET', '/x'))).toBe(miss);
  expect(explainError(miss)).toEqual({ message: miss.message });
});

test('a store error wrapped with a cause is still explained', () => {
  const inner = new StoreError('App Store Connect GET /v1/apps: 401 {}', 'apple', 401, 'GET', '/v1/apps');
  const x = explainError(new Error('reading the App Store conversion: ...', { cause: inner }));
  expect(x.message).toContain("didn't accept the API key (error 401)");
});

test('an error that is not a store answer, or one already in words, is left as it is', () => {
  expect(explainError(new Error('The subscription has no price yet in App Store Connect.'))).toEqual({ message: 'The subscription has no price yet in App Store Connect.' });
});

test('an unexplained refusal says it is likely a problem in Worldwide', () => {
  const x = explainError(new StoreError('Play PATCH /x: 400 {}', 'google', 400, 'PATCH', '/x', 'com.example.app'));
  expect(x.message).toContain('most likely a problem in Worldwide');
  expect(x.detail).toBe('Play PATCH /x: 400 {}');
});
