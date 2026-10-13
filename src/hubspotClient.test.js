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

const { buildTicketPayload, buildNotePayload, ASSOC } = require('./hubspotClient');

test('ticket payload carries pipeline, stage and owner as strings', () => {
  const p = buildTicketPayload({ subject: 'DFY Services', pipelineId: 27082084, stageId: 61841189, ownerId: 304087471 });
  assert.equal(p.properties.subject, 'DFY Services');
  assert.strictEqual(p.properties.hs_pipeline, '27082084');
  assert.strictEqual(p.properties.hs_pipeline_stage, '61841189');
  assert.strictEqual(p.properties.hubspot_owner_id, '304087471');
});

test('ticket payload associates the contact with typeId 16', () => {
  const p = buildTicketPayload({ subject: 's', pipelineId: '1', stageId: '2', contactId: '201068425224' });
  assert.equal(p.associations.length, 1);
  assert.equal(p.associations[0].to.id, '201068425224');
  assert.equal(p.associations[0].types[0].associationTypeId, ASSOC.TICKET_TO_CONTACT);
  assert.equal(p.associations[0].types[0].associationTypeId, 16);
});

test('ticket payload omits associations when there is no contact', () => {
  assert.equal(buildTicketPayload({ subject: 's', pipelineId: '1', stageId: '2' }).associations, undefined);
});

test('ticket payload refuses to build without subject or pipeline', () => {
  assert.throws(() => buildTicketPayload({ pipelineId: '1', stageId: '2' }), /subject/);
  assert.throws(() => buildTicketPayload({ subject: 's' }), /pipeline/);
});

test('note payload associates BOTH ticket and contact', () => {
  const p = buildNotePayload({ body: '<div>draft</div>', timestamp: 1700000000000, ticketId: '1', contactId: '2' });
  const ids = p.associations.map((a) => a.types[0].associationTypeId).sort((a, b) => a - b);
  assert.deepEqual(ids, [ASSOC.NOTE_TO_CONTACT, ASSOC.NOTE_TO_TICKET].sort((a, b) => a - b));
  assert.strictEqual(p.properties.hs_timestamp, '1700000000000');
  assert.equal(p.properties.hs_note_body, '<div>draft</div>');
});

test('note payload with only a ticket associates just the ticket', () => {
  const p = buildNotePayload({ body: 'x', ticketId: '1' });
  assert.equal(p.associations.length, 1);
  assert.equal(p.associations[0].types[0].associationTypeId, ASSOC.NOTE_TO_TICKET);
});

test('note payload refuses an empty body', () => {
  assert.throws(() => buildNotePayload({ ticketId: '1' }), /body/);
});
