// Naive sign-in.
//  - Email sign-up: a 6-digit code is emailed with Resend, and the account is created in Supabase only after the code is entered.
//  - Google: Supabase handles the sign-in, no code needed.
//  - The session lives in an httpOnly cookie (JavaScript on the page can never read it). Only the small refresh token is in the cookie.
// Keys (see .env.example): SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY, RESEND_API_KEY, RESEND_FROM, PUBLIC_URL (optional).
const crypto = require('crypto');
const path = require('path');

module.exports = function mountAuth(app) {
  const env = k => (process.env[k] || '').trim();
  const SB_URL = env('SUPABASE_URL').replace(/\/+$/, '');
  const SB_PUB = env('SUPABASE_PUBLISHABLE_KEY') || env('SUPABASE_ANON_KEY');
  const SB_SECRET = env('SUPABASE_SECRET_KEY') || env('SUPABASE_SERVICE_ROLE_KEY');
  const RESEND_KEY = env('RESEND_API_KEY');
  const RESEND_FROM = env('RESEND_FROM') || 'Naive <onboarding@resend.dev>';
  const RESEND_URL = env('RESEND_API_URL') || 'https://api.resend.com/emails';
  const READY = !!(SB_URL && SB_PUB && SB_SECRET && RESEND_KEY);
  console.log(READY ? 'OK sign-in is set up (Supabase + Resend)' : '!! sign-in is NOT set up yet: add SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY and RESEND_API_KEY to .env');

  const MSG = {
    setup: 'Sign in is not set up on this server yet.',
    busy: 'Too many attempts. Please wait a few minutes and try again.',
    code: 'That code is not right. Please check it and try again.',
    expired: 'This code has expired. Please request a new one.',
    locked: 'Too many wrong codes. Please request a new one.',
    generic: 'Something went wrong. Please try again.',
  };

  // ---------- small helpers ----------
  const nowS = () => Math.floor(Date.now() / 1000);
  const cleanEmail = v => String(v ?? '').trim().toLowerCase();
  const okEmail = v => v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  const cleanName = v => String(v ?? '').replace(/[\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  const okPass = v => typeof v === 'string' && v.length >= 8 && Buffer.byteLength(v) <= 72;
  const ip = req => req.ip || req.socket.remoteAddress || '?';
  const isHttps = req => req.secure || /https/i.test(req.headers['x-forwarded-proto'] || '');
  const origin = req => env('PUBLIC_URL').replace(/\/+$/, '') || (isHttps(req) ? 'https' : 'http') + '://' + req.get('host');

  // simple spam brake: at most `max` hits per `ms` for a key
  const hits = new Map();
  const limited = (key, max, ms) => {
    const t = Date.now(), a = (hits.get(key) || []).filter(x => t - x < ms);
    if (a.length >= max) { hits.set(key, a); return true; }
    a.push(t); hits.set(key, a); return false;
  };
  setInterval(() => { const t = Date.now() - 3600000; for (const [k, a] of hits) if (!a.some(x => x > t)) hits.delete(k); for (const [k, p] of pending) if (Date.now() > p.exp + 60000) pending.delete(k); for (const [k, r] of rotated) if (r.until < Date.now()) rotated.delete(k); }, 600000).unref();

  // ---------- Supabase ----------
  // key 'pub' = publishable key (what a browser could use), 'secret' = secret key (admin, server only), token = a signed-in user's access token
  async function sb(url, { method = 'POST', body, key = 'pub', token, prefer } = {}) {
    const k = key === 'secret' ? SB_SECRET : SB_PUB;
    // New-style keys (sb_publishable_..., sb_secret_...) go in the apikey header ONLY: they are not JWTs, so Supabase rejects them in Authorization.
    // Old-style keys (long, start with eyJ) are JWTs and are sent in both headers. A signed-in person's access token goes in Authorization.
    const bearer = token || (k.startsWith('sb_') ? '' : k);
    const r = await fetch(SB_URL + url, {
      method, signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', apikey: k, ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}), ...(prefer ? { Prefer: prefer } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let j = null; try { j = await r.json(); } catch {}
    return { ok: r.ok, status: r.status, j: j || {} };
  }
  const errCode = r => String(r.j.error_code || r.j.code || r.j.error || '');
  const errText = r => String(r.j.msg || r.j.message || r.j.error_description || '');

  // returns the Supabase user for an email, or null. (Asking for a recovery link is how the admin API looks a user up by email; it sends nothing.)
  async function findUser(email) {
    const r = await sb('/auth/v1/admin/generate_link', { key: 'secret', body: { type: 'recovery', email } });
    if (r.status === 404 || /user_not_found/.test(errCode(r)) || /not found/i.test(errText(r))) return null;
    if (!r.ok) throw new Error('user lookup failed: HTTP ' + r.status + ' ' + errCode(r) + ' ' + errText(r));
    return r.j.user || r.j;
  }
  const providersOf = u => { const a = (u && u.app_metadata) || {}; return Array.isArray(a.providers) && a.providers.length ? a.providers : [a.provider || 'email']; };

  // ---------- sessions: httpOnly cookie holds only the refresh token; access tokens are kept here ----------
  const CK = 'naive_rt', MAXAGE = 60 * 86400;
  const cache = new Map(), flight = new Map(), rotated = new Map(); // rotated: a refresh token that was just replaced -> its replacement (a second tab may still send the old one for a moment)
  const getCookie = (req, n) => {
    for (const p of (req.headers.cookie || '').split(';')) {
      const i = p.indexOf('=');
      if (i > 0 && p.slice(0, i).trim() === n) { try { return decodeURIComponent(p.slice(i + 1).trim()); } catch { return ''; } }
    }
    return '';
  };
  const setCookie = (req, res, v, maxAge) => res.append('Set-Cookie', `${CK}=${encodeURIComponent(v)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`);
  const pubUser = u => {
    const m = u.user_metadata || {}, a = u.app_metadata || {};
    return { id: u.id, email: u.email || '', name: m.full_name || m.name || (u.email || '').split('@')[0], avatar: m.avatar_url || m.picture || '', provider: a.provider || 'email' };
  };
  const jwtExp = t => { try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString()).exp || 0; } catch { return 0; } };
  function remember(tok, old) {
    if (old) { cache.delete(old); rotated.set(old, { to: tok.refresh_token, until: Date.now() + 30000 }); }
    cache.set(tok.refresh_token, { a: tok.access_token, e: tok.expires_at || jwtExp(tok.access_token) || nowS() + (tok.expires_in || 3600), user: pubUser(tok.user || {}) });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
  }
  function startSession(req, res, tok) { remember(tok); setCookie(req, res, tok.refresh_token, MAXAGE); return cache.get(tok.refresh_token).user; }

  async function getSession(req, res) {
    const rt = getCookie(req, CK);
    if (!rt) return null;
    const hit = cache.get(rt);
    if (hit && hit.e - 60 > nowS()) return hit;
    const rot = rotated.get(rt), fresh = rot && rot.until > Date.now() && cache.get(rot.to);
    if (fresh && fresh.e - 60 > nowS()) { setCookie(req, res, rot.to, MAXAGE); return fresh; }
    if (flight.has(rt)) return flight.get(rt);
    const p = (async () => {
      try {
        const r = await sb('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: rt } });
        if (r.ok && r.j.refresh_token) { remember(r.j, rt); setCookie(req, res, r.j.refresh_token, MAXAGE); return cache.get(r.j.refresh_token); }
        if (r.status >= 400 && r.status < 500) { cache.delete(rt); setCookie(req, res, '', 0); } // refresh token is no longer valid
      } catch (e) { console.error('auth: session refresh failed:', e.message); } // Supabase unreachable: keep the cookie, try again next time
      return null;
    })();
    flight.set(rt, p);
    try { return await p; } finally { flight.delete(rt); }
  }

  // ---------- 6-digit codes (valid 10 minutes, stored only as a keyed hash) ----------
  // On your own computer one server answers everything, so the codes live in memory.
  // On Vercel every request can reach a different copy of the server, so the codes live in the Supabase table "auth_codes"
  // (run supabase/auth_codes.sql once). Set AUTH_CODES=memory or AUTH_CODES=supabase to force one of the two.
  const SECRET = crypto.createHash('sha256').update('naive-code|' + SB_SECRET).digest(), pending = new Map();
  const TTL = 10 * 60e3, COOLDOWN = 45e3, MAX_TRIES = 5;
  const USE_DB = env('AUTH_CODES') ? env('AUTH_CODES') === 'supabase' : !!process.env.VERCEL;
  const mac = (k, code) => crypto.createHmac('sha256', SECRET).update(k + '|' + code).digest();
  const dbCall = async (fn, body) => {
    const r = await sb('/rest/v1/rpc/' + fn, { key: 'secret', body });
    if (!r.ok) throw new Error('code store failed: HTTP ' + r.status + ' ' + errCode(r) + ' ' + errText(r) + ' (did you run supabase/auth_codes.sql?)');
    return r.j;
  };
  async function issue(kind, email) {
    const k = kind + ':' + email, code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    if (USE_DB) {
      const wait = Number(await dbCall('auth_code_issue', { p_k: k, p_h: mac(k, code).toString('hex'), p_ttl_ms: TTL, p_cooldown_ms: COOLDOWN })) || 0;
      return wait > 0 ? { wait } : { code };
    }
    const p = pending.get(k), t = Date.now();
    if (p && t - p.sent < COOLDOWN) return { wait: Math.ceil((COOLDOWN - (t - p.sent)) / 1000) };
    pending.set(k, { h: mac(k, code), exp: t + TTL, tries: 0, sent: t });
    return { code };
  }
  async function check(kind, email, code) { // 'ok' | 'bad' | 'expired' | 'locked' (a right code stays valid until consume(), so a rejected password does not waste it)
    const k = kind + ':' + email;
    if (USE_DB) { const v = await dbCall('auth_code_check', { p_k: k, p_h: mac(k, code).toString('hex'), p_max: MAX_TRIES }); return ['ok', 'bad', 'expired', 'locked'].includes(v) ? v : 'expired'; }
    const p = pending.get(k);
    if (!p || Date.now() > p.exp) { pending.delete(k); return 'expired'; }
    if (p.tries >= MAX_TRIES) { pending.delete(k); return 'locked'; }
    p.tries++;
    if (crypto.timingSafeEqual(mac(k, code), p.h)) return 'ok';
    if (p.tries >= MAX_TRIES) { pending.delete(k); return 'locked'; }
    return 'bad';
  }
  async function consume(kind, email) {
    const k = kind + ':' + email;
    if (!USE_DB) return void pending.delete(k);
    try { await sb('/rest/v1/auth_codes?k=eq.' + encodeURIComponent(k), { method: 'DELETE', key: 'secret' }); } catch (e) { console.error('auth: could not remove a used code:', e.message); }
  }

  // ---------- email (Resend) ----------
  async function sendCode(to, code, kind) {
    const reset = kind === 'reset';
    const title = reset ? 'Reset your password' : 'Verify your email';
    const line = reset ? 'Use this code to choose a new password for your Naive account.' : 'Use this code to finish creating your Naive account.';
    const html = `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#d0cac5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:420px;margin:0 auto;background:#faf8f6;border:1px solid rgba(0,0,0,.12);border-radius:6px;padding:28px 24px;text-align:center">
<div style="font-size:20px;font-weight:700;margin-bottom:6px">${title}</div>
<div style="font-size:14px;line-height:1.5;color:#444;margin-bottom:20px">${line}</div>
<div style="display:inline-block;font-size:34px;font-weight:700;letter-spacing:10px;padding:12px 12px 12px 22px;border-radius:6px;background:#fbe9b0;border:1px solid #d9a431;color:#1d1405">${code}</div>
<div style="font-size:12.5px;line-height:1.5;color:#666;margin-top:20px">This code works for 10 minutes. If you did not ask for it, you can safely ignore this email.</div>
</div></body></html>`;
    const text = `${title}\n\nYour code: ${code}\n\n${line}\nThis code works for 10 minutes. If you did not ask for it, ignore this email.`;
    const r = await fetch(RESEND_URL, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: RESEND_FROM, to: [to], subject: `${code} is your Naive ${reset ? 'password reset' : 'verification'} code`, html, text }),
    });
    if (!r.ok) throw new Error('Resend HTTP ' + r.status + ': ' + (await r.text().catch(() => '')).slice(0, 240));
  }

  // ---------- Premium: keys and end dates live in two Supabase tables (see supabase/premium.sql) ----------
  const premCache = new Map(), warned = new Set();
  const warnOnce = m => { if (!warned.has(m)) { warned.add(m); console.error('auth: ' + m); } };
  async function readPremium(userId) { // the truth, straight from the database: a Date, null (no row), or an Error when the table cannot be read
    const r = await sb('/rest/v1/premium?select=premium_until&user_id=eq.' + encodeURIComponent(userId), { method: 'GET', key: 'secret' });
    if (!r.ok) throw new Error('Premium lookup failed: HTTP ' + r.status + ' ' + errCode(r) + ' ' + errText(r) + ' (the server key needs SELECT on public.premium: run supabase/fix_premium.sql)');
    const d = Array.isArray(r.j) && r.j[0] ? new Date(r.j[0].premium_until) : null;
    return d && !isNaN(d) ? d : null;
  }
  async function premiumUntil(userId) { // Date, or null when the person has never had Premium
    const c = premCache.get(userId);
    if (c && Date.now() - c.t < (c.until && c.until > new Date() ? 30000 : 3000)) return c.until; // 'not Premium' is remembered only 3 s, so a fresh key shows up fast on every copy of the server
    try {
      const until = await readPremium(userId);
      premCache.set(userId, { until, t: Date.now() });
      if (premCache.size > 5000) premCache.delete(premCache.keys().next().value);
      return until;
    } catch (e) { console.error('auth: ' + e.message); return null; }
  }
  const premiumInfo = until => ({ active: !!until && until > new Date(), until: until ? until.toISOString() : null });
  // for the rest of the server: await app.locals.auth.isPremium(req, res)  /  app.locals.auth.user(req, res)
  app.locals.auth = {
    user: async (req, res) => { const s = READY ? await getSession(req, res) : null; return s ? s.user : null; },
    isPremium: async (req, res) => { const s = READY ? await getSession(req, res) : null; return !!s && premiumInfo(await premiumUntil(s.user.id)).active; },
  };

  // ---------- routes ----------
  const route = (method, p, fn) => app[method]('/api/auth' + p, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!READY && p !== '/me') return res.status(503).json({ error: MSG.setup });
    try { await fn(req, res); }
    catch (e) { console.error('auth ' + p + ':', e.message); if (!res.headersSent) res.status(500).json({ error: MSG.generic }); }
  });
  const body = req => (req.body && typeof req.body === 'object' ? req.body : {});

  route('get', '/me', async (req, res) => {
    const s = READY ? await getSession(req, res) : null;
    res.json({ ready: READY, user: s ? s.user : null, premium: s ? premiumInfo(await premiumUntil(s.user.id)) : { active: false, until: null } });
  });

  // step 1 of the page: does this email already have an account?
  route('post', '/check', async (req, res) => {
    const email = cleanEmail(body(req).email);
    if (!okEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (limited('chk:' + ip(req), 40, 600e3)) return res.status(429).json({ error: MSG.busy });
    const u = await findUser(email), prov = u ? providersOf(u) : [];
    res.json({ exists: !!u, password: prov.includes('email'), providers: prov });
  });

  // new account, step 1: check the details and email a code (nothing is created yet)
  route('post', '/signup/start', async (req, res) => {
    const b = body(req), email = cleanEmail(b.email), name = cleanName(b.name);
    if (!okEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (!name) return res.status(400).json({ error: 'Please enter your name.' });
    if (!okPass(b.password)) return res.status(400).json({ error: 'Your password needs at least 8 characters.' });
    if (limited('su:' + ip(req), 12, 600e3) || limited('su:' + email, 5, 3600e3)) return res.status(429).json({ error: MSG.busy });
    if (await findUser(email)) return res.status(409).json({ code: 'exists', error: 'An account with this email already exists. Please log in.' });
    const c = await issue('signup', email);
    if (c.wait) return res.status(429).json({ error: `Please wait ${c.wait} seconds before asking for another code.`, wait: c.wait });
    try { await sendCode(email, c.code, 'signup'); }
    catch (e) { await consume('signup', email); console.error('auth: could not send the code:', e.message); return res.status(502).json({ error: 'We could not send the email. Please check the address and try again.' }); }
    res.json({ ok: true, wait: COOLDOWN / 1000 });
  });

  // new account, step 2: the right code creates the account and signs the person in
  route('post', '/signup/verify', async (req, res) => {
    const b = body(req), email = cleanEmail(b.email), name = cleanName(b.name), code = String(b.code ?? '').replace(/\D/g, '');
    if (!okEmail(email) || !name || !okPass(b.password)) return res.status(400).json({ error: MSG.generic });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Please enter the 6-digit code.' });
    if (limited('sv:' + ip(req), 30, 600e3)) return res.status(429).json({ error: MSG.busy });
    const v = await check('signup', email, code);
    if (v !== 'ok') return res.status(400).json({ code: v, error: MSG[v === 'bad' ? 'code' : v] });
    const c = await sb('/auth/v1/admin/users', { key: 'secret', body: { email, password: b.password, email_confirm: true, user_metadata: { full_name: name } } });
    if (!c.ok) {
      if (/exists|already/i.test(errCode(c) + ' ' + errText(c))) { await consume('signup', email); return res.status(409).json({ code: 'exists', error: 'An account with this email already exists. Please log in.' }); }
      if (/weak_password/.test(errCode(c))) return res.status(400).json({ error: errText(c) || 'Please choose a stronger password.' });
      throw new Error('create user failed: HTTP ' + c.status + ' ' + errCode(c) + ' ' + errText(c));
    }
    await consume('signup', email);
    const t = await sb('/auth/v1/token?grant_type=password', { body: { email, password: b.password } });
    if (!t.ok) throw new Error('sign-in after sign-up failed: HTTP ' + t.status + ' ' + errCode(t));
    res.json({ ok: true, user: startSession(req, res, t.j) });
  });

  route('post', '/login', async (req, res) => {
    const b = body(req), email = cleanEmail(b.email), password = typeof b.password === 'string' ? b.password : '';
    if (!okEmail(email) || !password || password.length > 200) return res.status(400).json({ error: 'Please enter your email and password.' });
    if (limited('li:' + ip(req), 30, 600e3) || limited('li:' + email, 8, 600e3)) return res.status(429).json({ error: MSG.busy });
    const t = await sb('/auth/v1/token?grant_type=password', { body: { email, password } });
    if (!t.ok) {
      if (t.status === 400 || t.status === 401 || /invalid_credentials|invalid_grant/.test(errCode(t))) return res.status(401).json({ error: 'Incorrect email or password.' });
      throw new Error('login failed: HTTP ' + t.status + ' ' + errCode(t));
    }
    res.json({ ok: true, user: startSession(req, res, t.j) });
  });

  // forgot password: same 6-digit code. Always answers "sent" so the form never confirms which emails exist.
  route('post', '/reset/start', async (req, res) => {
    const email = cleanEmail(body(req).email);
    if (!okEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (limited('rs:' + ip(req), 12, 600e3) || limited('rs:' + email, 5, 3600e3)) return res.status(429).json({ error: MSG.busy });
    if (await findUser(email)) {
      const c = await issue('reset', email);
      if (c.wait) return res.status(429).json({ error: `Please wait ${c.wait} seconds before asking for another code.`, wait: c.wait });
      try { await sendCode(email, c.code, 'reset'); }
      catch (e) { await consume('reset', email); console.error('auth: could not send the code:', e.message); return res.status(502).json({ error: 'We could not send the email. Please try again.' }); }
    }
    res.json({ ok: true, wait: COOLDOWN / 1000 });
  });

  route('post', '/reset/verify', async (req, res) => {
    const b = body(req), email = cleanEmail(b.email), code = String(b.code ?? '').replace(/\D/g, '');
    if (!okEmail(email)) return res.status(400).json({ error: MSG.generic });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Please enter the 6-digit code.' });
    if (!okPass(b.password)) return res.status(400).json({ error: 'Your password needs at least 8 characters.' });
    if (limited('rv:' + ip(req), 30, 600e3)) return res.status(429).json({ error: MSG.busy });
    const v = await check('reset', email, code);
    if (v !== 'ok') return res.status(400).json({ code: v, error: MSG[v === 'bad' ? 'code' : v] });
    const u = await findUser(email);
    if (!u) return res.status(400).json({ code: 'expired', error: MSG.expired });
    const up = await sb('/auth/v1/admin/users/' + encodeURIComponent(u.id), { method: 'PUT', key: 'secret', body: { password: b.password, email_confirm: true } });
    if (!up.ok) {
      if (/weak_password|same_password/.test(errCode(up))) return res.status(400).json({ error: errText(up) || 'Please choose a different password.' });
      throw new Error('password update failed: HTTP ' + up.status + ' ' + errCode(up));
    }
    await consume('reset', email);
    const t = await sb('/auth/v1/token?grant_type=password', { body: { email, password: b.password } });
    if (!t.ok) throw new Error('sign-in after reset failed: HTTP ' + t.status + ' ' + errCode(t));
    res.json({ ok: true, user: startSession(req, res, t.j) });
  });

  // type a Premium key: adds its days to the signed-in person's Premium
  route('post', '/premium/redeem', async (req, res) => {
    const s = await getSession(req, res);
    if (!s) return res.status(401).json({ code: 'login', error: 'Please log in first.' });
    const code = String(body(req).code ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
    if (!/^[A-Z0-9-]{8,40}$/.test(code)) return res.status(400).json({ error: 'That key is not valid.' });
    if (limited('rk:' + s.user.id, 6, 600e3) || limited('rk:' + ip(req), 20, 600e3)) return res.status(429).json({ error: MSG.busy });
    const r = await sb('/rest/v1/rpc/redeem_license', { key: 'secret', body: { p_code: code, p_user: s.user.id } });
    if (!r.ok) {
      const m = errText(r) + ' ' + errCode(r);
      if (/invalid_key/.test(m)) return res.status(400).json({ error: 'That key is not valid.' });
      if (/used_key/.test(m)) return res.status(400).json({ error: 'This key has already been used.' });
      throw new Error('redeem failed: HTTP ' + r.status + ' ' + m + ' (did you run supabase/premium.sql?)');
    }
    // The key is used up now. Do not trust the function's return value for the page: read back what is really SAVED, which is
    // exactly what /me reads after a refresh. If the end date was not saved, save it here, so a refresh can never lose a paid key.
    premCache.delete(s.user.id);
    const given = typeof r.j === 'string' && !isNaN(Date.parse(r.j)) ? new Date(r.j) : null;
    let until = await readPremium(s.user.id);
    if (given && given > new Date() && given < new Date(Date.now() + 20 * 365 * 864e5) && (!until || until < given)) {
      console.error('auth: redeem_license said "Premium until ' + given.toISOString() + '" but the premium table has ' + (until ? until.toISOString() : 'no row') + ' for this user: saving it now (run supabase/fix_premium.sql so the function does this itself).');
      const id = encodeURIComponent(s.user.id), row = { premium_until: given.toISOString() };
      let w = await sb('/rest/v1/premium?user_id=eq.' + id, { method: 'PATCH', key: 'secret', prefer: 'return=representation', body: row });
      if (w.ok && !(Array.isArray(w.j) && w.j.length)) w = await sb('/rest/v1/premium', { method: 'POST', key: 'secret', prefer: 'return=minimal', body: { user_id: s.user.id, ...row } });
      if (!w.ok) throw new Error('redeem: could not save Premium for ' + s.user.id + ': HTTP ' + w.status + ' ' + errCode(w) + ' ' + errText(w));
      until = await readPremium(s.user.id);
    }
    if (!until || until <= new Date()) throw new Error('redeem: the key was accepted but no Premium end date is saved for ' + s.user.id + ' (read back: ' + (until ? until.toISOString() : 'nothing') + ')');
    premCache.set(s.user.id, { until, t: Date.now() });
    res.json({ ok: true, premium: premiumInfo(until) });
  });

  // Google: send the browser to Supabase, which brings it back to /login.html with the tokens
  route('get', '/oauth/:provider', async (req, res) => {
    const prov = String(req.params.provider || '').toLowerCase();
    if (prov !== 'google') return res.status(404).json({ error: 'Unknown provider.' });
    res.redirect(`${SB_URL}/auth/v1/authorize?provider=${prov}&redirect_to=${encodeURIComponent(origin(req) + '/login.html')}`);
  });
  // login.html hands over the tokens it received from that redirect; they are checked with Supabase, then moved into the cookie
  route('post', '/session', async (req, res) => {
    const b = body(req), at = typeof b.access_token === 'string' ? b.access_token : '', rt = typeof b.refresh_token === 'string' ? b.refresh_token : '';
    if (!at || !rt || at.length > 6000 || rt.length > 500) return res.status(400).json({ error: MSG.generic });
    if (limited('se:' + ip(req), 30, 600e3)) return res.status(429).json({ error: MSG.busy });
    const u = await sb('/auth/v1/user', { method: 'GET', token: at });
    if (!u.ok || !u.j.id) return res.status(401).json({ error: 'Sign-in could not be confirmed. Please try again.' });
    res.json({ ok: true, user: startSession(req, res, { access_token: at, refresh_token: rt, user: u.j }) });
  });

  route('post', '/logout', async (req, res) => {
    const rt = getCookie(req, CK), s = cache.get(rt);
    cache.delete(rt); setCookie(req, res, '', 0);
    if (s) sb('/auth/v1/logout?scope=local', { token: s.a }).catch(() => {});
    res.json({ ok: true });
  });

  app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
};
