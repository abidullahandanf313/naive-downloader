// Naive: TikTok downloads through the TikWM API (no yt-dlp, no FFmpeg).
//
// Nothing is kept in memory between requests (no job list, no files on disk), so this runs on Vercel, where each
// request can reach a different copy of the server. How it works:
//   1. /api/resolve/stream  asks TikWM about the link and returns the quality list. Every row carries a signed, expiring token ("dl").
//   2. /api/download        checks the token and answers "ready" at once.
//   3. /api/file/:token     streams the file from TikWM's server to the browser as a normal download.
// Only TikTok works for now. YouTube, Facebook and Instagram answer "coming soon".
const crypto = require('crypto');
const { Readable } = require('stream');

const TT_RE = /^https?:\/\/([\w-]+\.)?tiktok\.com\//i;
const SOON = [
  ['YouTube', /^https?:\/\/([\w-]+\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)(\/|$|\?)/i],
  ['Facebook', /^https?:\/\/([\w-]+\.)?(facebook\.com|fb\.watch|fb\.com)(\/|$|\?)/i],
  ['Instagram', /^https?:\/\/([\w-]+\.)?(instagram\.com|instagr\.am)(\/|$|\?)/i],
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const LINK_LIFE = 2 * 3600e3; // a quality row stays usable for 2 hours (TikTok's own links expire too)

// ---------- what did the person type? ----------
function classify(raw) {
  let q = String(raw || '').trim();
  if (/^(www\.)?[\w-]+(\.[\w-]+)+\//i.test(q)) q = 'https://' + q; // "tiktok.com/..." without https://
  if (!/^https?:\/\//i.test(q)) return { kind: 'text' };
  if (TT_RE.test(q)) return { kind: 'tiktok', url: q };
  const s = SOON.find(([, re]) => re.test(q));
  return s ? { kind: 'soon', site: s[0] } : { kind: 'other' };
}
// The answer for anything that is not a TikTok link. `soon` + `site` make the page show its centered "coming soon" note.
function notTikTok(c) {
  if (c.kind === 'soon') return { error: `${c.site} is coming soon. For now, paste a TikTok link.`, soon: true, site: c.site };
  if (c.kind === 'other') return { error: 'Only TikTok links work for now.' };
  return { error: 'Paste a TikTok link to download.' };
}

// ---------- signed links (so the server needs no memory) ----------
let secretKey = null;
function secret() {
  if (secretKey) return secretKey;
  const parts = ['LINK_SECRET', 'SUPABASE_SECRET_KEY', 'TIKWM_KEY'].map(k => (process.env[k] || '').trim()).filter(Boolean);
  // No secret at all (only possible on a bare local test): a random one, which is fine because one process answers everything there.
  secretKey = parts.length ? crypto.createHash('sha256').update('naive-link|' + parts.join('|')).digest() : crypto.randomBytes(32);
  return secretKey;
}
const mac = p => crypto.createHmac('sha256', secret()).update(p).digest();
function sign(o) { const p = Buffer.from(JSON.stringify(o)).toString('base64url'); return p + '.' + mac(p).toString('base64url'); }
function verify(t) {
  if (typeof t !== 'string' || t.length > 4000) return null;
  const [p, s, extra] = t.split('.');
  if (!p || !s || extra !== undefined) return null;
  const given = Buffer.from(s, 'base64url'), good = mac(p);
  if (given.length !== good.length || !crypto.timingSafeEqual(given, good)) return null;
  try {
    const o = JSON.parse(Buffer.from(p, 'base64url').toString());
    return o && o.x > Date.now() && /^https?:\/\//i.test(o.u || '') ? o : null;
  } catch { return null; }
}

// ---------- a short, safe file name from the TikTok caption ----------
function cleanTitle(t, fallback = '') {
  let x = String(t || '');
  x = x.replace(/#[^\s#]+/g, ' ') // hashtags
    .replace(/[\u{1F000}-\u{1FFFF}\u{2190}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu, ' ') // emoji and symbols
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (x.length > 70) { const c = x.slice(0, 70), i = c.lastIndexOf(' '); x = (i > 30 ? c.slice(0, i) : c).trim(); }
  x = x.replace(/[\s.,;:!\-–—]+$/, '');
  return x || fallback;
}

// ---------- TikWM lookup ----------
const ttBase = () => (process.env.TIKWM_BASE || 'https://api.tikwmapi.com').trim();
const ttKey = () => (process.env.TIKWM_KEY || process.env.TIKWM_API_KEY || '').trim();
const fail = m => Object.assign(new Error(m), { user: true });

async function lookup(url) {
  const key = ttKey();
  if (!key || /^YOUR_/i.test(key)) {
    console.error('TikTok: TIKWM_KEY is not set (add it to .env, or to the Vercel project settings).');
    throw fail(process.env.VERCEL ? 'TikTok downloads are not available right now. Please try again later.' : 'TikTok needs your TikWM API key. Add TIKWM_KEY=your-key to the .env file, then restart Naive.');
  }
  const base = ttBase(), u = new URL(base);
  u.searchParams.set('url', url); u.searchParams.set('hd', '1');
  let r;
  try { r = await fetch(u, { headers: { 'x-tikwmapi-key': key, 'User-Agent': UA }, signal: AbortSignal.timeout(25000) }); }
  catch (e) { console.error('TikTok: TikWM request failed:', e.message); throw fail('Could not reach TikTok. Please try again.'); }
  if (r.status === 401 || r.status === 403) { console.error('TikTok: TikWM rejected the API key (HTTP ' + r.status + ').'); throw fail('TikTok downloads are not available right now. Please try again later.'); }
  const j = await r.json().catch(() => ({})), d = j.data;
  if (!r.ok || (j.code !== undefined && j.code !== 0) || !d) throw fail(String(j.msg || j.message || `TikTok lookup failed (HTTP ${r.status}).`).slice(0, 160));
  const abs = x => x ? (/^https?:/.test(x) ? x : base.replace(/\/+$/, '') + x) : '';
  const author = d.author && (d.author.unique_id || d.author.nickname) || '';
  const name = cleanTitle(d.title, 'tiktok-' + (d.id || Date.now())) || 'tiktok';
  const token = (link, ext) => sign({ u: abs(link), n: name, e: ext, x: Date.now() + LINK_LIFE });
  const options = [], seen = new Set();
  const add = (link, row, ext) => { if (!link || seen.has(link)) return; seen.add(link); options.push({ ...row, dl: token(link, ext) }); };
  add(d.hdplay, { kind: 'video', container: 'mp4', label: 'HD no watermark', size: d.hd_size }, 'mp4');
  add(d.play, { kind: 'video', container: 'mp4', label: 'Standard no watermark', size: d.size }, 'mp4');
  // Audio: the sound TikWM gives for this video, saved as it comes (no re-encoding, so no FFmpeg).
  add(d.music || (d.music_info && d.music_info.play), { kind: 'audio', container: 'mp3', label: 'MP3 audio' }, 'mp3');
  if (!options.length) throw fail(d.images && d.images.length ? 'This is a photo post. Only video posts are supported.' : 'No downloadable video found.');
  return { type: 'video', options, video: { id: d.id, url, title: d.title || 'TikTok ' + d.id, author, duration: d.duration, thumb: abs(d.cover || d.origin_cover), w: 9, h: 16 } };
}

// answered lookups, kept 5 minutes inside one running copy: asking for the same link again is instant
const cache = new Map();
async function resolveTikTok(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < 5 * 60e3) return hit.r;
  const r = await lookup(url);
  if (cache.size > 60) cache.delete(cache.keys().next().value);
  cache.set(url, { t: Date.now(), r });
  return r;
}

// small spam brake so a bot cannot burn through the TikWM quota (per running copy of the server)
const hits = new Map();
setInterval(() => { const t = Date.now() - 600e3; for (const [k, a] of hits) if (!a.some(x => x > t)) hits.delete(k); }, 600e3).unref();
const tooMany = (key, max) => {
  const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < 600e3);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a); return false;
};

module.exports = function mountTikTok(app) {
  console.log(ttKey() ? 'OK TikWM key found (TikTok downloads)' : '!! TikTok is NOT set up yet: add TIKWM_KEY=your-key to .env (or to the Vercel settings)');

  const answer = async (q, req, on) => {
    const c = classify(q);
    if (c.kind !== 'tiktok') return { bad: notTikTok(c) };
    if (tooMany('r:' + req.ip, 40)) return { bad: { error: 'Too many requests. Please try again in a few minutes.' } };
    on && on({ label: 'Contacting TikTok', pct: 35 });
    try { return { ok: await resolveTikTok(c.url) }; }
    catch (e) { return { bad: { error: e.user ? e.message : 'Something went wrong. Please try again.' } }; }
  };
  app.get('/api/resolve', async (req, res) => {
    const a = await answer(String(req.query.q || ''), req);
    a.ok ? res.json(a.ok) : res.status(400).json(a.bad);
  });
  // live version: the page shows the loading ring while this answers
  app.get('/api/resolve/stream', async (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = (ev, d) => { if (!res.writableEnded) res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); };
    send('stage', { label: 'Starting', pct: 6 });
    const a = await answer(String(req.query.q || ''), req, d => send('stage', d));
    a.ok ? send('result', a.ok) : send('fail', a.bad);
    res.end();
  });

  // "Download" was tapped: nothing to prepare, the file is streamed when the browser asks for it (/api/file/...)
  app.post('/api/download', (req, res) => {
    const { url, title, opts } = req.body || {};
    const c = classify(String(url || ''));
    if (c.kind !== 'tiktok') return res.status(400).json(notTikTok(c));
    const t = verify(String((opts && opts.dl) || ''));
    if (!t) return res.status(400).json({ error: 'That link expired. Paste the TikTok link again.' });
    res.json({ id: opts.dl, status: 'done', pct: 100, title: String(title || t.n).slice(0, 200), name: t.n + '.' + t.e, opts: { kind: t.e === 'mp4' ? 'video' : 'audio', container: t.e } });
  });

  // the browser's own download: bytes come from TikWM's server and go straight through
  app.get('/api/file/:id', async (req, res) => {
    const t = verify(req.params.id), plain = (code, msg) => res.status(code).type('text/plain').send(msg);
    if (!t) return plain(410, 'This download link has expired. Please paste the TikTok link again.');
    if (tooMany('f:' + req.ip, 60)) return plain(429, 'Too many downloads. Please try again in a few minutes.');
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); }); // the person cancelled in the browser: stop fetching
    let r;
    try { r = await fetch(t.u, { signal: ac.signal, redirect: 'follow', headers: { 'User-Agent': UA, Referer: 'https://www.tiktok.com/' } }); }
    catch { return res.headersSent ? res.destroy() : plain(502, 'Could not reach the download server. Please try again.'); }
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (!r.ok || !r.body || /^(text\/|application\/json)/.test(ct)) {
      if (r.body && r.body.cancel) r.body.cancel().catch(() => {});
      return plain(502, 'The download link no longer works. Please paste the TikTok link again.');
    }
    const ext = t.e === 'mp4' ? 'mp4' : /mp4|m4a|aac/.test(ct) ? 'm4a' : 'mp3';
    const name = t.n + '.' + ext, len = r.headers.get('content-length');
    res.status(200).set({
      'Content-Type': ext === 'mp4' ? 'video/mp4' : ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg',
      'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      ...(len && !r.headers.get('content-encoding') ? { 'Content-Length': len } : {}),
    });
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
  });

  // The old live-updates and job controls are gone: there are no background jobs any more. These small answers keep the page calm.
  app.get('/api/events', (req, res) => res.sendStatus(204)); // 204 tells the browser "do not reconnect"
  app.delete('/api/jobs', (req, res) => res.sendStatus(204));
  app.delete('/api/jobs/:id', (req, res) => res.sendStatus(204));
  app.get('/api/info', (req, res) => res.json({ dir: '', local: false }));
};
module.exports.classify = classify;
