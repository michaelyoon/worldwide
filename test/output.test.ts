import { describe, expect, test } from 'bun:test';
import type { WriteSummary } from '../src/apply.ts';
import { renderWrites } from '../src/cli/output.ts';

function subscriptionSummary(moved: number, store: 'apple' | 'google', changed: number, total: number): WriteSummary {
  const subscription: NonNullable<WriteSummary['subscription']> = { existingSubscribers: 'lower' };
  if (store === 'apple') {
    subscription.apple = { write: true, changed, territories: total, moved };
  } else {
    subscription.google = { write: true, regions: total, changed, moved };
  }
  return { subscription };
}

describe('renderWrites subscription summary', () => {
  test('says "1 territory" on the App Store when one price goes down', () => {
    const text = renderWrites(subscriptionSummary(1, 'apple', 1, 2));
    expect(text).toContain('in 1 territory,');
    expect(text).not.toContain('in 1 territories');
  });

  test('says "2 territories" on the App Store when two prices go down', () => {
    expect(renderWrites(subscriptionSummary(2, 'apple', 2, 3))).toContain('in 2 territories,');
  });

  test('says "1 region" on Google Play when one price goes down', () => {
    const text = renderWrites(subscriptionSummary(1, 'google', 1, 2));
    expect(text).toContain('in 1 region,');
    expect(text).not.toContain('in 1 regions');
  });

  test('says "2 regions" on Google Play when two prices go down', () => {
    expect(renderWrites(subscriptionSummary(2, 'google', 2, 3))).toContain('in 2 regions,');
  });
});
