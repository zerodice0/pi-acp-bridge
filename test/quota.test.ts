import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeQuota, Quota, QUOTA_FRESH, QUOTA_INTERVAL } from '../src/quota.ts';

test('quota freshness is measured from the response and simultaneous readers share a query', async t => {
  let now = 100;
  let reads = 0;
  const quota = new Quota(async () => {
    reads++;
    now += 100;
    return { groups: [] };
  }, QUOTA_INTERVAL, QUOTA_FRESH, () => now);
  t.after(() => quota.stop());
  assert.equal(QUOTA_INTERVAL, 180_000);
  const snapshot = await quota.read();
  assert.ok(snapshot);
  now = snapshot.at + QUOTA_FRESH - 1;
  assert.equal(await quota.read(), snapshot);
  assert.equal(reads, 1);
  now++;
  const [one, two] = await Promise.all([quota.read(), quota.read()]);
  assert.equal(one, two);
  assert.equal(reads, 2);
});

test('quota decoder keeps group and bucket availability without storing the CLI envelope', () => {
  const now = new Date('2000-01-01T00:00:00Z').toISOString();
  const valid = { id: 'example', remaining_fraction: 1, reset_time: now };
  const input = { response: 'not stored', command: { data: { groups: [{ name: 'example', description: 'not stored',
    buckets: [{ ...valid, description: 'not stored' }, { remaining_fraction: 'invalid' }] }] } } };
  assert.deepEqual(decodeQuota(input), { groups: [{ name: 'example', buckets: [valid] }] });
  assert.throws(() => decodeQuota({}), /No quota groups/);
});
