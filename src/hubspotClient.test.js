const { test } = require('node:test');
const assert = require('node:assert');
const { buildTicketSearchFilters } = require('./hubspotClient');

test('no pipeline id yields only the createdate filter', () => {
  const f = buildTicketSearchFilters('1757800000000', null);
  assert.equal(f.length, 1);
  assert.equal(f[0].propertyName, 'createdate');
  assert.equal(f[0].operator, 'GTE');
});

test('pipeline id adds an EQ hs_pipeline filter', () => {
  const f = buildTicketSearchFilters('1757800000000', '27082084');
  assert.equal(f.length, 2);
  const p = f.find((x) => x.propertyName === 'hs_pipeline');
  assert.deepEqual(p, { propertyName: 'hs_pipeline', operator: 'EQ', value: '27082084' });
});

test('numeric pipeline id is coerced to string', () => {
  const f = buildTicketSearchFilters('1757800000000', 27082084);
  assert.strictEqual(f.find((x) => x.propertyName === 'hs_pipeline').value, '27082084');
});
