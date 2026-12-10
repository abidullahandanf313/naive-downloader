const express = require('express');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');

// Optional .env file next to server.js (KEY=value per line). Real environment variables win (on Vercel they come from the project settings).
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* no .env: fine */ }

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1'; // set HOST=0.0.0.0 to open the app from a phone on the same Wi-Fi

const app = express();
if (process.env.VERCEL) app.set('trust proxy', true); // on Vercel the visitor's address arrives in X-Forwarded-For (Vercel sets it itself)
app.use(express.json());
// Fast static files: text files (html/js/css/svg/json) are sent gzipped (compressed once, then kept in memory), pictures and fonts are cached by the phone
const PUB = path.join(__dirname, 'public'), zCache = new Map(), zlib = require('zlib');
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (req.method !== 'GET' || !/\.(html|js|css|svg|json|webmanifest)$/i.test(req.path === '/' ? '/index.html' : req.path) || !/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  let file; try { file = path.join(PUB, decodeURIComponent(req.path === '/' ? '/index.html' : req.path)); } catch { return next(); }
  if (!file.startsWith(PUB + path.sep)) return next();
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return next();
    const tag = '"' + st.size + '-' + Math.round(st.mtimeMs) + '"';
    const base = { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', ETag: tag, 'Cache-Control': 'no-cache' };
    if (/\.html$/i.test(file)) base['Content-Type'] = 'text/html; charset=utf-8';
    else if (/\.js$/i.test(file)) base['Content-Type'] = 'text/javascript; charset=utf-8';
    else if (/\.css$/i.test(file)) base['Content-Type'] = 'text/css; charset=utf-8';
    else if (/\.svg$/i.test(file)) { base['Content-Type'] = 'image/svg+xml'; base['Cache-Control'] = 'public, max-age=86400'; }
    else if (/\.json$/i.test(file)) base['Content-Type'] = 'application/json; charset=utf-8';
    else base['Content-Type'] = 'application/manifest+json';
    if (req.headers['if-none-match'] === tag) return res.status(304).set(base).end();
    const hit = zCache.get(file);
    if (hit && hit.tag === tag) return res.set(base).send(hit.z);
    fs.readFile(file, (e, buf) => {
      if (e) return next();
      zlib.gzip(buf, { level: 9 }, (e2, z) => { if (e2) return next(); zCache.set(file, { tag, z }); res.set(base).send(z); });
    });
  });
});
app.use(express.static(PUB, { etag: true, setHeaders: (res, f) => {
  if (/\.(png|jpe?g|webp|ico|woff2?)$/i.test(f)) res.setHeader('Cache-Control', 'public, max-age=604800');
  else res.setHeader('Cache-Control', 'no-cache');
} }));


// ---------- TikTok downloads (TikWM only, nothing kept in memory: see tiktok.js) ----------
require('./tiktok')(app);

// ---------- app updates ----------
// Set UPDATE_URL to a JSON file { "version": "1.1.0", "notes": "...", "url": "https://download-page" } or UPDATE_REPO=owner/repo (GitHub releases).
const VERSION = (() => { try { return require('./package.json').version; } catch { return '0.0.0'; } })();
const UPDATE_URL = process.env.UPDATE_URL || (process.env.UPDATE_REPO ? `https://api.github.com/repos/${process.env.UPDATE_REPO}/releases/latest` : '');
const vnum = v => String(v || '').replace(/^v/i, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
const isNewer = (a, b) => { const x = vnum(a), y = vnum(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; } return false; };
let upCache = null;
app.get('/api/update', async (req, res) => {
  const base = { current: VERSION, latest: VERSION, available: false, configured: !!UPDATE_URL, error: false, notes: '', url: '' };
  if (!UPDATE_URL) return res.json(base);
  if (!req.query.force && upCache && Date.now() - upCache.t < 10 * 60 * 1000) return res.json(upCache.d);
  try {
    const r = await fetch(UPDATE_URL, { headers: { 'User-Agent': 'Naive', Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(), latest = String(j.version || j.tag_name || '').replace(/^v/i, '');
    if (!latest) throw new Error('bad update file');
    const url = String(j.url || j.html_url || '');
    const d = { ...base, latest, available: isNewer(latest, VERSION), notes: String(j.notes || j.body || '').slice(0, 400), url: /^https?:\/\//i.test(url) ? url : '' };
    upCache = { t: Date.now(), d }; res.json(d);
  } catch { res.json({ ...base, error: true }); }
});
// ---- Premium upgrade requests and feedback ----
// The pages post here; the details are checked, then handed to the owner's collector URL (UPGRADE_REQUEST_URL in .env; feedback may use its own
// FEEDBACK_REQUEST_URL). Those URLs never reach the browser, so a page cannot show or leak where messages are stored.
const REQUEST_URL = (process.env.UPGRADE_REQUEST_URL || '').trim();
const FEEDBACK_URL = (process.env.FEEDBACK_REQUEST_URL || '').trim() || REQUEST_URL;
const reqLog = new Map(); // key -> times of recent requests (simple spam brake)
setInterval(() => { const t = Date.now() - 600000; for (const [k, a] of reqLog) if (!a.some(x => x > t)) reqLog.delete(k); }, 600000).unref();
const tooMany = (key, max) => { const now = Date.now(), hits = (reqLog.get(key) || []).filter(t => now - t < 600000); if (hits.length >= max) { reqLog.set(key, hits); return true; } hits.push(now); reqLog.set(key, hits); return false; };
// text that starts with = + - @ would be read as a formula by a spreadsheet, so it gets a leading apostrophe
const safeCell = v => (/^[=+\-@\t\r]/.test(v) ? "'" + v : v);
const cleanText = (v, max, multi) => String(v ?? '').replace(multi ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g : /[\u0000-\u001F]/g, '').replace(multi ? /[ \t]+/g : /\s+/g, ' ').trim().slice(0, max);
const waCell = (raw, digits) => "'" + (String(raw || '').trim().startsWith('+') ? '+' : '') + digits; // always text, so a leading 0 is kept
// Sends one row to a collector. Throws when it could not be stored.
async function deliver(url, f) {
  const body = new URLSearchParams({ name: safeCell(f.name), whatsapp: f.whatsapp, description: safeCell(f.description) });
  const sig = AbortSignal.timeout(20000);
  // The collector answers a POST with a redirect to its result page. The details are stored when the POST arrives, so a redirect already means "received";
  // the result page is then read only to catch an explicit failure message.
  let r = await fetch(url, { method: 'POST', redirect: 'manual', signal: sig, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  let text = '', status = r.status;
  const loc = r.headers.get('location');
  if (r.status >= 300 && r.status < 400 && loc) {
    try { const g = await fetch(new URL(loc, url), { signal: sig }); status = g.status; text = await g.text(); } catch { status = 200; } // stored already; the result page just could not be read
  } else if (r.ok) text = await r.text();
  // the result page carries its text escaped (\x20 for a space, etc.), so decode it before looking for words
  const plain = text.replace(/\\x([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\u([0-9a-f]{4})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\s+/g, ' ');
  const failed = /submission failed|missing required|sheet not found|script function not found|accounts\.google\.com|sign in to continue|unable to open the file|page not found/i.exec(plain);
  if (failed || status >= 400) throw new Error('collector said: ' + (failed ? failed[0] : 'HTTP ' + status) + ' | ' + plain.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 160));
}
app.post('/api/upgrade-request', async (req, res) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (b.website) return res.json({ ok: true }); // hidden field that only bots fill in: pretend it worked
  const name = cleanText(b.name, 80), digits = String(b.whatsapp ?? '').replace(/\D/g, ''), description = cleanText(b.description, 600, true) || 'No description';
  if (!name) return res.status(400).json({ ok: false, error: 'Please enter your name.' });
  if (digits.length < 10 || digits.length > 15) return res.status(400).json({ ok: false, error: 'Please enter a valid WhatsApp number (at least 10 digits).' });
  if (tooMany(req.ip, 10)) return res.status(429).json({ ok: false, error: 'Too many requests. Please try again a little later.' });
  if (!REQUEST_URL) { console.error('upgrade-request: UPGRADE_REQUEST_URL is not set'); return res.status(503).json({ ok: false }); }
  try { await deliver(REQUEST_URL, { name, whatsapp: waCell(b.whatsapp, digits), description }); res.json({ ok: true }); }
  catch (e) { console.error('upgrade-request failed:', e.message); res.status(502).json({ ok: false }); }
});
// Feedback: name and WhatsApp number are optional, the message is required. It is stored in the same list, marked "[Feedback]".
// ---------- Premium-only: the More menu links and Feedback ----------
// The links live only here. They are sent to the browser just for a signed-in person whose Premium is active (checked with Supabase on every ask).
const PREMIUM_LINKS = {
  instagram: 'https://www.instagram.com/ellis12801/reposts/',
  pixabay: 'https://pixabay.com/videos/search/nature%20background/?resolution_hd=1',
  editing: 'https://www.pinterest.com/iq7322518/',
};
const isPremium = (req, res) => (app.locals.auth ? app.locals.auth.isPremium(req, res) : false);
// The menu buttons point at /go/<name>, never at the real address. Each click is checked here (signed in AND Premium active);
// only then does the server redirect. Nobody else ever receives the real link, and a copied /go/ link is useless without a Premium account.
app.get('/go/:k', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  const to = Object.prototype.hasOwnProperty.call(PREMIUM_LINKS, req.params.k) ? PREMIUM_LINKS[req.params.k] : null;
  if (!to) return res.status(404).type('text/plain').send('Not found.');
  if (!(await isPremium(req, res))) {
    return res.status(402).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Premium only</title><body style="font:16px system-ui,sans-serif;text-align:center;padding:64px 24px"><h2>Premium only</h2><p>Sign in with a Premium account to open this.</p><p><a href="/">Back to Naive</a></p>');
  }
  res.redirect(302, to);
});
app.post('/api/feedback', async (req, res) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (b.website) return res.json({ ok: true });
  if (!(await isPremium(req, res))) return res.status(402).json({ ok: false, error: 'Feedback is for Premium members.' });
  const name = cleanText(b.name, 80), digits = String(b.whatsapp ?? '').replace(/\D/g, ''), text = cleanText(b.feedback, 1000, true);
  if (!text) return res.status(400).json({ ok: false, error: 'Please write your feedback.' });
  if (digits && (digits.length < 10 || digits.length > 15)) return res.status(400).json({ ok: false, error: 'Please enter a valid WhatsApp number (at least 10 digits) or leave it empty.' });
  if (tooMany('fb:' + req.ip, 6)) return res.status(429).json({ ok: false, error: 'Too many messages. Please try again a little later.' });
  if (!FEEDBACK_URL) { console.error('feedback: neither FEEDBACK_REQUEST_URL nor UPGRADE_REQUEST_URL is set'); return res.status(503).json({ ok: false }); }
  try { await deliver(FEEDBACK_URL, { name: name || 'Not given', whatsapp: digits ? waCell(b.whatsapp, digits) : 'Not given', description: '[Feedback] ' + text }); res.json({ ok: true }); }
  catch (e) { console.error('feedback failed:', e.message); res.status(502).json({ ok: false }); }
});
require('./auth')(app); // sign in / sign up (see auth.js)

// ---------- Speech to Text ----------
// English  -> ElevenLabs Scribe   (ELEVENLABS_API_KEY in .env)
// Urdu / Hindi / Arabic -> AssemblyAI (ASSEMBLYAI_API_KEY in .env)
// The keys stay here on the server; the browser never sees them.
// Flow: browser -> POST /api/transcribe?lang=ur (raw audio) -> { id }; then GET /api/transcribe/:id until it answers completed / error.
//
// How the chosen language is handled (the person picks English / Urdu / Hindi / Arabic in the app):
//  1. The audio is transcribed FORCED to the chosen language, so the text always comes out in the right language and script.
//  2. If the engine is confident in that transcript (>= STT_CONF_OK) it is returned right away. Accented speech, music in
//     the background etc. do not matter, and the language detector is never asked.
//  3. If confidence is low, AssemblyAI's language detector gives a second opinion (English, Urdu, Hindi, Arabic).
//     Only when it clearly names ANOTHER language do we answer "language does not match"; the person can then switch or
//     keep their choice (force=1 skips this check). Urdu <-> Hindi sound the same, so that pair is never flagged.
//  4. Every transcript must be mostly in the chosen language's script, so garbled text is never shown.
const AAI = 'https://api.assemblyai.com/v2', EL = 'https://api.elevenlabs.io/v1/speech-to-text', AAI_MAX = 200 * 1024 * 1024;
const EL_MODELS = [process.env.ELEVENLABS_STT_MODEL || 'scribe_v2', 'scribe_v1']; // the second is only tried if the first is rejected as unknown
const STT_LANGS = { en: 'English', ur: 'Urdu', hi: 'Hindi', ar: 'Arabic' };
const STT_CONF_OK = 0.75;   // transcript confidence at/above this is trusted without any language check
const STT_DET_MIN = 0.6;    // detector confidence needed to call a mismatch (0.85 for clips under 15 s: detection is weak there)
const STT_SCRIPT = { // [letters that must belong to the script, minimum share of all letters]
  en: [/[A-Za-z]/g, 0.7], ur: [/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g, 0.6],
  ar: [/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g, 0.6], hi: [/[\u0900-\u097F]/g, 0.4]
};
const stt = new Map();     // public id -> { lang, engine, audio, aaiId, el, stage, skip, forced, busy, final, at }
const audios = new Map();  // uploaded recordings kept in a temp file for ~2 h (re-use for another language / retry)
const dropAudio = (k, a) => { audios.delete(k); fs.promises.unlink(a.path).catch(() => {}); };
setInterval(() => {
  const old = Date.now() - 2 * 3600e3;
  for (const [k, v] of stt) if (v.at < old) stt.delete(k);
  for (const [k, a] of audios) if (a.at < old) dropAudio(k, a);
}, 600e3).unref();

const aaiKey = () => (process.env.ASSEMBLYAI_API_KEY || '').trim();
const elKey = () => (process.env.ELEVENLABS_API_KEY || '').trim();
const NOKEY = /^YOUR_/i;
const aaiJson = async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'AssemblyAI request failed (HTTP ' + r.status + ').'); return j; };
const aaiPost = (key, body) => fetch(AAI + '/transcript', { method: 'POST', headers: { authorization: key, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(aaiJson);
const baseLang = c => String(c || '').toLowerCase().split(/[-_]/)[0];
const scriptOk = (text, lang) => {
  const letters = (text.match(/\p{L}/gu) || []).length; if (!letters) return false;
  const [re, min] = STT_SCRIPT[lang]; return (text.match(re) || []).length / letters >= min;
};

// AssemblyAI needs the audio at its own URL: upload once, remember the link
async function aaiUrl(key, audio) {
  if (audio.aaiUrl) return audio.aaiUrl;
  audio.aaiP = audio.aaiP || (async () => {
    const buf = await fs.promises.readFile(audio.path);
    const up = await aaiJson(await fetch(AAI + '/upload', { method: 'POST', headers: { authorization: key, 'content-type': 'application/octet-stream' }, body: buf }));
    if (!up.upload_url) throw new Error('AssemblyAI audio upload failed.');
    return (audio.aaiUrl = up.upload_url);
  })();
  try { return await audio.aaiP; } finally { if (!audio.aaiUrl) audio.aaiP = null; }
}
// transcribe in exactly the chosen language (Universal-2 covers Urdu/Hindi/Arabic)
const startForced = (key, url, lang) => aaiPost(key, { audio_url: url, language_code: lang, speech_models: ['universal-2'] });
// second opinion: which of the four languages does AssemblyAI think is spoken?
const startDetect = (key, url) => aaiPost(key, { audio_url: url, language_detection: true, language_detection_options: { expected_languages: Object.keys(STT_LANGS) } });

// ElevenLabs Scribe (English): runs in the background, the status route reads its outcome
const elMessage = (j, status) => status === 401 ? 'ElevenLabs rejected the API key. Check ELEVENLABS_API_KEY in the .env file.'
  : status === 429 ? 'ElevenLabs is busy or the quota is used up. Please try again shortly.'
  : (j && j.detail && (j.detail.message || (typeof j.detail === 'string' && j.detail))) || (j && j.message) || 'ElevenLabs request failed (HTTP ' + status + ').';
const elConfidence = j => { // average word probability, from the per-word log probabilities
  const w = (j.words || []).filter(x => x && x.type === 'word' && typeof x.logprob === 'number');
  return w.length ? Math.exp(w.reduce((a, x) => a + x.logprob, 0) / w.length) : 1;
};
function startEleven(audio) {
  const st = { state: 'pending' };
  (async () => {
    try {
      const buf = await fs.promises.readFile(audio.path); let last;
      for (const model of EL_MODELS) {
        const fd = new FormData();
        fd.append('file', new Blob([buf], { type: audio.mime || 'application/octet-stream' }), audio.name || 'audio');
        fd.append('model_id', model); fd.append('language_code', 'eng'); fd.append('tag_audio_events', 'false');
        const r = await fetch(EL, { method: 'POST', headers: { 'xi-api-key': elKey() }, body: fd });
        const j = await r.json().catch(() => ({}));
        if (r.ok) { st.state = 'ok'; st.text = String(j.text || '').trim(); st.conf = elConfidence(j); return; }
        last = new Error(elMessage(j, r.status));
        if (!(r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 429 && /model/i.test(last.message))) break;
      }
      throw last;
    } catch (e) { console.error('elevenlabs:', e.message); st.state = 'error'; st.error = e.message; }
  })();
  return st;
}

app.post('/api/transcribe', express.raw({ type: () => true, limit: AAI_MAX }), async (req, res) => {
  try {
    const lang = String(req.query.lang || 'en').toLowerCase();
    if (!STT_LANGS[lang]) return res.status(400).json({ error: 'Please choose English, Urdu, Hindi or Arabic.' });
    const english = lang === 'en';
    if (english ? (!elKey() || NOKEY.test(elKey())) : (!aaiKey() || NOKEY.test(aaiKey())))
      return res.status(500).json({ error: english ? 'English Speech to Text is not set up yet. Put ELEVENLABS_API_KEY=... in the .env file and restart Naive.'
        : 'Urdu / Hindi / Arabic Speech to Text is not set up yet. Put ASSEMBLYAI_API_KEY=... in the .env file and restart Naive.' });
    let audio;
    if (req.query.from) { // same audio again (another language, or a retry): no need to upload it twice
      const prev = stt.get(String(req.query.from));
      if (!prev || !fs.existsSync(prev.audio.path)) return res.status(410).json({ code: 'expired', error: 'That upload is no longer available. Please add the file again.' });
      audio = prev.audio;
    } else {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'No audio file was uploaded.' });
      const key = crypto.randomUUID();
      audio = { path: path.join(os.tmpdir(), 'naive-stt-' + key), mime: String(req.headers['content-type'] || ''), name: decodeURIComponent(String(req.query.name || 'audio')).slice(0, 120), aaiUrl: null, aaiP: null, at: Date.now() };
      await fs.promises.writeFile(audio.path, req.body);
      audios.set(key, audio);
    }
    audio.at = Date.now();
    const c = { lang, engine: english ? 'el' : 'aai', audio, aaiId: null, el: null, stage: 'forced', skip: req.query.force === '1', forced: null, busy: false, final: null, at: Date.now() };
    let id;
    if (english) { c.el = startEleven(audio); id = crypto.randomUUID(); }
    else {
      const key = aaiKey(), job = await startForced(key, await aaiUrl(key, audio), lang);
      if (!job.id) throw new Error('Could not create the transcription job.');
      c.aaiId = id = job.id;
    }
    stt.set(id, c);
    res.json({ id });
  } catch (e) { console.error('transcribe:', e.message); res.status(500).json({ error: e.message || 'Unexpected server error.' }); }
});

app.get('/api/transcribe/:id', async (req, res) => {
  try {
    if (!/^[\w-]{6,80}$/.test(req.params.id)) return res.status(400).json({ error: 'Bad transcript id.' });
    const c = stt.get(req.params.id);
    if (!c) return res.status(404).json({ code: 'expired', error: 'This transcription is no longer available. Please add the file again.' });
    if (c.final) return res.json(c.final);
    const fin = o => (c.final = o);
    const done = () => res.json(fin({ status: 'completed', text: c.forced.text, language: c.lang }));
    const key = aaiKey();
    c.at = Date.now(); c.audio.at = Date.now();

    if (c.stage === 'detect') { // second opinion only; if it fails we simply keep the transcript we already have
      const j = await aaiJson(await fetch(AAI + '/transcript/' + c.aaiId, { headers: { authorization: key } }));
      if (j.status === 'error') return done();
      if (j.status !== 'completed') return res.json({ status: 'processing', stage: 'detect' });
      const det = baseLang(j.language_code), conf = Number(j.language_confidence) || 0, short = Number(j.audio_duration) < 15;
      const hindustani = (det === 'ur' || det === 'hi') && (c.lang === 'ur' || c.lang === 'hi'); // sounds the same, written differently
      console.log('stt check:', JSON.stringify({ chosen: c.lang, forcedConfidence: c.forced.conf, heard: det, heardConfidence: conf, seconds: j.audio_duration }));
      if (det !== c.lang && !hindustani && STT_LANGS[det] && conf >= (short ? 0.85 : STT_DET_MIN))
        return res.json(fin({ status: 'error', code: 'language_mismatch', detected: det, chosen: c.lang,
          error: 'You selected ' + STT_LANGS[c.lang] + ', but this audio sounds like ' + STT_LANGS[det] + '.' }));
      return done();
    }

    // stage "forced": the transcript in the chosen language (from ElevenLabs for English, AssemblyAI otherwise)
    let text, conf;
    if (c.engine === 'el') {
      if (c.el.state === 'pending') return res.json({ status: 'processing', stage: 'forced' });
      if (c.el.state === 'error') return res.json(fin({ status: 'error', code: 'failed', error: c.el.error }));
      text = c.el.text; conf = c.el.conf;
    } else {
      const j = await aaiJson(await fetch(AAI + '/transcript/' + c.aaiId, { headers: { authorization: key } }));
      if (j.status === 'error') {
        const m = String(j.error || ''), silent = /no spoken audio|no speech/i.test(m);
        return res.json(fin({ status: 'error', code: silent ? 'no_speech' : 'failed', error: silent ? 'No speech was found in this audio.' : (m || 'AssemblyAI could not transcribe this audio.') }));
      }
      if (j.status !== 'completed') return res.json({ status: j.status || 'processing', stage: 'forced' });
      text = String(j.text || '').trim(); conf = Number(j.confidence) || 0;
    }
    if (!text) return res.json(fin({ status: 'error', code: 'no_speech', error: 'No speech was found in this audio.' }));
    if (!scriptOk(text, c.lang)) return res.json(fin({ status: 'error', code: 'wrong_language',
      error: 'This audio does not seem to be in ' + STT_LANGS[c.lang] + '. Please choose the language that is spoken in the recording.' }));
    c.forced = { text, conf };
    if (c.skip || conf >= STT_CONF_OK || !key || NOKEY.test(key)) { console.log('stt ok:', JSON.stringify({ chosen: c.lang, engine: c.engine, confidence: +conf.toFixed(3), skippedCheck: c.skip })); return done(); }
    // not confident: ask the detector (guarded so two quick polls cannot start two jobs)
    if (c.busy) return res.json({ status: 'processing', stage: 'detect' });
    c.busy = true;
    try { const n = await startDetect(key, await aaiUrl(key, c.audio)); c.aaiId = n.id; c.stage = 'detect'; }
    catch (e) { console.error('detect:', e.message); return done(); } // detector unavailable: keep the transcript
    return res.json({ status: 'processing', stage: 'detect' });
  } catch (e) { res.status(500).json({ error: e.message || 'Could not read transcription status.' }); }
});
// body too large / broken upload -> a readable JSON message instead of an HTML error page
app.use('/api/transcribe', (err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.type === 'entity.too.large' ? 'That file is too large (200 MB maximum).' : (err.message || 'Upload failed.') });
});


module.exports = app; // Vercel runs the app from this export
if (require.main === module) app.listen(PORT, HOST, () => console.log(`\nNaive running -> http://localhost:${PORT}\n`)); // npm start on your own computer
