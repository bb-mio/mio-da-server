const { test } = require('node:test');
const assert = require('node:assert');
const { buildCard, buildTicketCard } = require('./successCard');

const t = {
  id: '48538156183',
  subject: 'Scale Plan Credit - 30-Min DWY Call',
  stageName: 'New',
  senderEmail: 'sally@sallyzimney.com',
  senderName: 'Sally Zimney',
  url: 'https://app.hubspot.com/contacts/x/ticket/48538156183',
};

const elements = (c) => c.blocks.flatMap((b) => b.elements || []);

test('generate button carries the ticket id', () => {
  const btn = elements(buildTicketCard(t)).find((e) => e.action_id === 'gen_success_from_ticket');
  assert.equal(btn.value, '48538156183');
});

test('card shows subject and sender', () => {
  const s = JSON.stringify(buildTicketCard(t).blocks);
  assert.ok(s.includes('Scale Plan Credit'));
  assert.ok(s.includes('sally@sallyzimney.com'));
});

test('numeric id is coerced for the button value', () => {
  const btn = elements(buildTicketCard({ id: 123, subject: 'x' })).find((e) => e.action_id === 'gen_success_from_ticket');
  assert.strictEqual(btn.value, '123');
});

test('fallback text is never empty', () => {
  assert.ok(buildTicketCard({ id: '1' }).text.length > 0);
});

test('missing optional fields do not throw', () => {
  assert.doesNotThrow(() => buildTicketCard({ id: '1' }));
});

test('the Zapier card still works unchanged', () => {
  const c = buildCard('1789483976.972629');
  const btn = elements(c).find((e) => e.action_id === 'gen_success_response');
  assert.equal(btn.value, '1789483976.972629');
});
