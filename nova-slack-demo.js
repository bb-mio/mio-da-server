#!/usr/bin/env node
/**
 * nova-slack-demo — demonstrate the READ-ONLY Nova tools posting through the
 * mio-da Slack bot's real slackClient. Runs from ~/mio-da-server (so ./src/*
 * resolves) with the bot's node. Shells out to ~/nova-tools for the reads.
 *
 * Posts ONE status card to SLACK_CHANNEL (#mio-da / C0BER0XHD2S). No customer
 * PII: Telescope is shown as pipeline status only (no recipient/subject).
 *
 *   ~/.local/node/bin/node nova-slack-demo.js
 */
const { execFileSync } = require('child_process');
const path = require('path');
require('./src/env');
const { createSlackClient } = require('./src/slackClient');

const NODE = '/usr/local/bin/node';                 // node 20 (has fetch) used for nova-tools
const NT = path.join(process.env.HOME, 'nova-tools');

const read = (script, args) => execFileSync(NODE, [script, ...args], { cwd: NT, encoding: 'utf8', timeout: 20000 });

(async () => {
  const t0 = Date.now();

  // 1. Nova reachability (read-only)
  let novaOk = false;
  try { novaOk = JSON.parse(read('nova-ro.mjs', ['/nova-api/users?perPage=1'])).label === 'Users'; } catch {}

  // 2. Horizon queue health
  let hz = {};
  try { hz = JSON.parse(read('nova-ro.mjs', ['/horizon/api/stats'])); } catch {}

  // 3. Telescope mail pipeline — status only, NO recipient/subject (keep PII out of Slack)
  let lastMail = null;
  try {
    const m = read('telescope-read.mjs', ['mail', '--take', '1']).match(/-\s(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
    if (m) lastMail = m[1];
  } catch {}

  const ms = Date.now() - t0;
  const lines = [
    '*Nova read-only tools — live check* _(via mio-da)_',
    `• Nova admin: ${novaOk ? '✅ reachable' : '❌ unreachable'}`,
    `• Horizon: ${hz.failedJobs != null ? `✅ ${hz.failedJobs} failed jobs · ${hz.jobsPerMinute}/min` : '❌ unreachable'}`,
    `• Telescope mail: ${lastMail ? `✅ pipeline active · last logged send ${lastMail}` : '❌ unreachable'}`,
    `_GET-only guardrail · writes blocked · ${ms}ms round-trip from mio-air_`,
  ];

  const md = lines.join('\n');
  if (process.env.DRY) { console.log('--- DRY (not posted) → SLACK_CHANNEL=' + (process.env.SLACK_CHANNEL || '#mio-da') + ' ---\n' + md); return; }
  const slack = createSlackClient({});
  // `markdown` is the mrkdwn STRING (slackClient builds blocks from it); `text` is the notification fallback.
  const res = await slack.post({ text: 'Nova read-only tools — live check', markdown: md });
  console.log('posted ts:', (res && (res.ts || res.messageTs)) || JSON.stringify(res).slice(0, 120));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
