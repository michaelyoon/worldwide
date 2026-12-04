import { expect, test } from 'bun:test';
import { appleClient } from '../src/stores/apple/client.ts';

test('an expired App Store Connect agreement is reported in plain words', async () => {
  const body = { errors: [{ status: '403', code: 'FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED', title: 'A required agreement is missing or has expired.' }] };
  const client = appleClient(async () => Response.json(body, { status: 403 }), () => 'token');
  expect(client.get('/v1/apps')).rejects.toThrow('an agreement is missing or has expired. The Account Holder signs it in App Store Connect under Business');
});
