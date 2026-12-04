import { expect, test } from 'bun:test';
import { iconAt, lookupAppStore, nameFromTitle, parseStoreLink } from '../src/api/listing.ts';

test('store links: an App Store link gives its Apple ID, a Play link its package name, anything else nothing', () => {
  expect(parseStoreLink('https://apps.apple.com/us/app/example-app/id1234567890')).toEqual({ store: 'apple', appleId: '1234567890' });
  expect(parseStoreLink(' https://apps.apple.com/app/id1234567890?l=fr ')).toEqual({ store: 'apple', appleId: '1234567890' });
  expect(parseStoreLink('https://play.google.com/store/apps/details?id=com.example.reminders&hl=en')).toEqual({ store: 'google', packageName: 'com.example.reminders' });
  expect(parseStoreLink('https://play.google.com/store/apps/details?id=nope')).toBeNull();
  expect(parseStoreLink('https://example.com/id123')).toBeNull();
  expect(parseStoreLink('Example App')).toBeNull();
});

test('a name is the title without its subtitle', () => {
  expect(nameFromTitle('Example App: Daily Reminders')).toBe('Example App');
  expect(nameFromTitle('Things 3 - To Do List')).toBe('Things 3');
  expect(nameFromTitle('Overcast')).toBe('Overcast');
});

test('the lookup reads the name, bundle ID, price and icon, and says null for an app with no listing', async () => {
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    if (String(input).includes('id=1')) return Response.json({ resultCount: 0, results: [] });
    return Response.json({
      resultCount: 1,
      results: [{ kind: 'software', trackId: 1234567890, trackName: 'Example App: Daily Reminders', bundleId: 'com.example.reminders', price: 4.99, artworkUrl512: 'https://is1-ssl.mzstatic.com/image/thumb/x/app.png/512x512bb.jpg' }],
    });
  }) as typeof globalThis.fetch;
  expect(await lookupAppStore({ bundleId: 'com.example.reminders' }, fetch)).toEqual({
    appleId: '1234567890',
    title: 'Example App: Daily Reminders',
    name: 'Example App',
    bundleId: 'com.example.reminders',
    price: '4.99',
    iconUrl: 'https://is1-ssl.mzstatic.com/image/thumb/x/app.png/512x512bb.jpg',
  });
  expect(await lookupAppStore({ appleId: '1' }, fetch)).toBeNull();
  expect(urls[0]).toBe('https://itunes.apple.com/lookup?bundleId=com.example.reminders&country=us&entity=software');
  expect(iconAt('https://is1-ssl.mzstatic.com/image/thumb/x/app.png/512x512bb.jpg', 128)).toBe('https://is1-ssl.mzstatic.com/image/thumb/x/app.png/128x128bb.png');
});
