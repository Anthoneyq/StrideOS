// Local calendar-day probes (issue #3).
// new Date().toISOString().slice(0,10) is the UTC date. At 8pm Central on
// Dec 23 that slice is already Dec 24, so the team calendar, the athlete
// check-in, and the saved session date all jump a day.
//
// The assertion runs under TZ=America/Chicago even when the caller did not
// set TZ, so a UTC CI machine still exercises the evening case.
// Run: node tests/local-date-probes.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if(process.env.TZ !== 'America/Chicago'){
  const rerun = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, TZ: 'America/Chicago' },
    encoding: 'utf8'
  });
  process.stdout.write(rerun.stdout || '');
  process.stderr.write(rerun.stderr || '');
  process.exit(rerun.status == null ? 1 : rerun.status);
}

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function extractBlock(source, startIdx, openChar, closeChar){
  let depth = 0;
  for(let i = startIdx; i < source.length; i++){
    if(source[i] === openChar) depth++;
    else if(source[i] === closeChar){
      depth--;
      if(depth === 0) return source.slice(startIdx, i + 1);
    }
  }
  throw new Error('unbalanced block');
}
function extractFn(name){
  const sig = `function ${name}(`;
  const at = html.indexOf(sig);
  assert.ok(at >= 0, `missing function ${name}`);
  const body = html.indexOf('{', at);
  return html.slice(at, body) + extractBlock(html, body, '{', '}');
}

const api = new Function([
  extractFn('localCalendarISO'),
  extractFn('localIsoDate'),
  extractFn('isoDateAdd'),
  extractFn('mondayForIso'),
  extractFn('normalizeSessionCheckIn'),
  'return { localCalendarISO, localIsoDate, isoDateAdd, mondayForIso, normalizeSessionCheckIn };'
].join('\n'))();

let passed = 0;
const eq = (actual, expected, message) => { assert.equal(actual, expected, message); passed++; };
const ok = (value, message) => { assert.ok(value, message); passed++; };

// 8:00 pm Central on Dec 23, 2026 is 2026-12-24T02:00:00Z.
const evening = new Date('2026-12-24T02:00:00Z');
eq(evening.toISOString().slice(0, 10), '2026-12-24', 'fixture is already the next UTC day');
eq(api.localCalendarISO(evening), '2026-12-23', '8pm Central on Dec 23 stays Dec 23');
eq(api.localIsoDate(evening), '2026-12-23', 'localIsoDate of that instant is the local day');
eq(api.localIsoDate('2026-12-23'), '2026-12-23', 'a date-only string is not shifted');
eq(api.localIsoDate('2026-12-24T02:00:00Z'), '2026-12-23', 'an evening UTC timestamp uses the local day');
eq(api.localIsoDate('not-a-date'), '', 'invalid dates stay invalid');
eq(api.isoDateAdd('2026-12-23', 1), '2026-12-24', 'date-only arithmetic is unchanged');
eq(api.mondayForIso('2026-12-23'), '2026-12-21', 'week start stays Monday');

// A session check-in with no date uses the local calendar day, not UTC.
const RealDate = Date;
class EveningDate extends RealDate {
  constructor(...args){
    if(args.length === 0) super('2026-12-24T02:00:00Z');
    else super(...args);
  }
  static now(){ return new RealDate('2026-12-24T02:00:00Z').getTime(); }
}
globalThis.Date = EveningDate;
const session = api.normalizeSessionCheckIn({
  athleteId: 'a', sleepQuality: 3, trainingReadiness: 3, totalStress: 2, preHealthStatus: 'no'
});
globalThis.Date = RealDate;
eq(session.sessionDate, '2026-12-23', 'an evening session check-in saves on the local day');
ok(String(session.preSubmittedAt).includes('T'), 'the submitted instant stays a full timestamp');

// No remaining "today" derivation may take the UTC date slice.
const utcToday = [...html.matchAll(/new Date\(\)\.toISOString\(\)\.slice\(\s*0,\s*10\s*\)/g)];
eq(utcToday.length, 0, 'index.html still derives today from the UTC date');
ok(/function localCalendarISO\(/.test(html), 'the shared local-date helper is present');

console.log(`${passed}/${passed} local-date probes passed`);
