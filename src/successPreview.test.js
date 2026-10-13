const { test } = require('node:test');
const assert = require('node:assert');
const { parsePreview } = require('./successPreview');

const full = [
  'A hub review is a recorded screenshare walkthrough. We suggest, we do not change.',
  '===DRAFT===',
  'Subject options:',
  '1. Your hub review',
  '',
  'Hi Traci,',
  '===META===',
  '{"contactEmail":"traci@artsyalbums.com","subject":"DFY Services - Active Member (Grow, no credit)","plan":"grow"}',
].join('\n');

test('splits explanation, draft and meta', () => {
  const r = parsePreview(full);
  assert.ok(r.explanation.startsWith('A hub review is'));
  assert.ok(r.draft.includes('Hi Traci,'));
  assert.ok(!r.draft.includes('==='));
  assert.equal(r.meta.contactEmail, 'traci@artsyalbums.com');
  assert.equal(r.meta.plan, 'grow');
  assert.equal(r.ok, true);
});

test('explanation never leaks into the draft', () => {
  assert.ok(!parsePreview(full).draft.includes('recorded screenshare'));
});

test('a refusal with no draft marker becomes the explanation', () => {
  const r = parsePreview('There is no customer content here, just "Try again".');
  assert.equal(r.ok, false);
  assert.equal(r.draft, '');
  assert.ok(r.explanation.includes('no customer content'));
});

test('missing meta block still yields a usable draft', () => {
  const r = parsePreview('why\n===DRAFT===\nHi Traci,');
  assert.equal(r.ok, true);
  assert.equal(r.draft, 'Hi Traci,');
  assert.deepEqual(r.meta, {});
});

test('malformed meta json does not throw', () => {
  const r = parsePreview('why\n===DRAFT===\nbody\n===META===\n{not json');
  assert.equal(r.ok, true);
  assert.deepEqual(r.meta, {});
});

test('empty input is handled', () => {
  const r = parsePreview('');
  assert.equal(r.ok, false);
  assert.equal(r.explanation, '');
});

const { htmlToText, truncateForSlack } = require('./successPreview');

test('div-per-line html becomes newline text', () => {
  const t = htmlToText('<div>Hi Traci,</div><div><br></div><div>Thanks for asking.</div>');
  assert.equal(t, 'Hi Traci,\n\nThanks for asking.');
  assert.ok(!t.includes('<'));
});

test('strips every tag including attributes', () => {
  assert.equal(htmlToText('<p class="x">A</p><span data-y="1">B</span>'), 'A\nB');
});

test('decodes the entities that show up in drafts', () => {
  assert.equal(htmlToText('<div>Tom &amp; Jerry &quot;quoted&quot; &#39;s&#39;</div>'), 'Tom & Jerry "quoted" \'s\'');
});

test('list items get bullets', () => {
  assert.equal(htmlToText('<ul><li>one</li><li>two</li></ul>'), '• one\n• two');
});

test('collapses runaway blank lines', () => {
  assert.ok(!/\n{3,}/.test(htmlToText('<div>a</div><div><br></div><div><br></div><div><br></div><div>b</div>')));
});

test('plain text passes through untouched', () => {
  assert.equal(htmlToText('just text'), 'just text');
});

test('short text is not truncated', () => {
  const r = truncateForSlack('short', 1400);
  assert.equal(r.truncated, false);
  assert.equal(r.shown, 'short');
});

test('long text truncates and flags', () => {
  const r = truncateForSlack('x'.repeat(3000), 1400);
  assert.equal(r.truncated, true);
  assert.ok(r.shown.length < 1500);
  assert.ok(r.shown.endsWith('…'));
});

test('truncation prefers a line boundary', () => {
  const body = 'a'.repeat(1200) + '\n' + 'b'.repeat(900);
  const r = truncateForSlack(body, 1400);
  assert.ok(!r.shown.includes('b'));
});

test('decodes named entities beyond the basics', () => {
  assert.equal(htmlToText('<div>a &mdash; b &hellip; c &rsquo;s</div>'), 'a — b … c \u2019s');
});

test('decodes numeric and hex entities', () => {
  assert.equal(htmlToText('<div>&#8217;&#x2014;</div>'), '\u2019\u2014');
});

test('double-encoded ampersand is not double-decoded', () => {
  assert.equal(htmlToText('<div>&amp;lt;tag&amp;gt;</div>'), '&lt;tag&gt;');
});

test('unknown entity is left alone rather than mangled', () => {
  assert.equal(htmlToText('<div>&notarealentity;</div>'), '&notarealentity;');
});
