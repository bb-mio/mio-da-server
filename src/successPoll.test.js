const { test } = require('node:test');
const assert = require('node:assert');
const { unseenTickets, nextWatermark, seedWatermark } = require('./successPoll');

test('filters out already-carded tickets', () => {
  const seen = new Set(['1']);
  const out = unseenTickets([{ id: '1' }, { id: '2' }], (id) => seen.has(id));
  assert.deepEqual(out.map((t) => t.id), ['2']);
});

test('numeric ids compare as strings', () => {
  const seen = new Set(['1']);
  assert.equal(unseenTickets([{ id: 1 }], (id) => seen.has(id)).length, 0);
});

test('skips rows with no id', () => {
  assert.equal(unseenTickets([{}, { id: null }], () => false).length, 0);
});

test('handles an empty or missing list', () => {
  assert.deepEqual(unseenTickets(null, () => false), []);
});

test('watermark advances to the newest createdate', () => {
  const out = nextWatermark('2026-09-01T00:00:00Z', [
    { createdate: '2026-09-10T00:00:00Z' }, { createdate: '2026-09-12T00:00:00Z' },
  ]);
  assert.equal(out, '2026-09-12T00:00:00Z');
});

test('watermark never moves backwards', () => {
  assert.equal(nextWatermark('2026-09-20T00:00:00Z', [{ createdate: '2026-09-01T00:00:00Z' }]), '2026-09-20T00:00:00Z');
});

test('empty batch leaves the watermark alone', () => {
  assert.equal(nextWatermark('2026-09-20T00:00:00Z', []), '2026-09-20T00:00:00Z');
});

test('unparseable createdate is ignored', () => {
  assert.equal(nextWatermark('2026-09-20T00:00:00Z', [{ createdate: 'nonsense' }]), '2026-09-20T00:00:00Z');
});

test('seedWatermark returns now, never the epoch', () => {
  assert.equal(seedWatermark(new Date('2026-09-15T12:00:00Z')), '2026-09-15T12:00:00.000Z');
});
