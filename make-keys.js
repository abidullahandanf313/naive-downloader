// Makes Premium keys and saves them in your Supabase database.
//   node make-keys.js <how many> <days of Premium each> [note]
//   e.g.  node make-keys.js 10 30 "March batch"      -> 10 keys, 30 days each
// Needs SUPABASE_URL and SUPABASE_SECRET_KEY in .env, and supabase/premium.sql already run.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
try { // read .env (same simple format the server uses)
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''), secret = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const count = parseInt(process.argv[2], 10), days = parseInt(process.argv[3], 10), note = (process.argv[4] || '').slice(0, 200);
if (!url || !secret) { console.error('SUPABASE_URL and SUPABASE_SECRET_KEY must be set in .env'); process.exit(1); }
if (!(count >= 1 && count <= 500) || !(days >= 1 && days <= 3650)) { console.error('Usage: node make-keys.js <how many, 1-500> <days, 1-3650> ["note"]'); process.exit(1); }
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I, easy to read out loud or type
const part = () => Array.from({ length: 4 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join('');
const keys = [...new Set(Array.from({ length: count }, () => `NAIVE-${part()}-${part()}-${part()}`))];
(async () => {
  const headers = { 'Content-Type': 'application/json', apikey: secret, Prefer: 'return=minimal' };
  if (!secret.startsWith('sb_')) headers.Authorization = 'Bearer ' + secret; // old-style (JWT) keys need this too; new-style keys must NOT
  const save = rows => fetch(url + '/rest/v1/license_keys', { method: 'POST', headers, body: JSON.stringify(rows) });
  // A table that started with the older columns (key_code, duration_days) needs those filled too; a fresh table does not have them.
  let r = await save(keys.map(code => ({ code, key_code: code, days, duration_days: days, note: note || null })));
  if (!r.ok && /PGRST204|Could not find the/.test(await r.clone().text())) r = await save(keys.map(code => ({ code, days, note: note || null })));
  if (!r.ok) {
    const t = await r.text();
    console.error('Could not save the keys (HTTP ' + r.status + '): ' + t.slice(0, 300));
    if (/license_keys|PGRST205|42P01/.test(t)) console.error('-> Run supabase/premium.sql in the Supabase SQL Editor first.');
    process.exit(1);
  }
  console.log(`\n${keys.length} key(s), ${days} days each${note ? ' (' + note + ')' : ''}. Give each one to one person:\n`);
  keys.forEach(k => console.log('  ' + k));
  console.log('');
})().catch(e => { console.error('Failed:', e.message); process.exit(1); });
