# Naive

TikTok video and audio downloader (TikWM API) with sign-in (Supabase + Resend). YouTube, Facebook and Instagram show "coming soon" for now.
There is no yt-dlp and no FFmpeg any more, so it runs on Vercel.

## Run on your PC (Windows)
1. `npm install`
2. Copy `.env.example` to `.env` and fill it in (at least `TIKWM_KEY`).
3. `npm start`, then open http://localhost:3000

## Deploy (GitHub + Vercel)
1. Push this folder to your GitHub repo.
2. In Vercel: Add New > Project > pick the repo > Deploy (no build settings needed).
3. Project Settings > Environment Variables: add `TIKWM_KEY`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `RESEND_API_KEY`, `RESEND_FROM`, `UPGRADE_REQUEST_URL`. Redeploy.
4. Supabase > SQL Editor: run `supabase/premium.sql` (once) and `supabase/auth_codes.sql` (once). The second one is needed on Vercel so sign-up codes work.
5. Supabase > Authentication > URL Configuration: add your Vercel address to the allowed redirect URLs (for Google sign-in).

## Look
The whole app uses the login page's light design: flat `#f0f0f0` background (the same colour as the browser's `theme-color`, so it fills the phone's top and bottom bars), white cards with a `#d1d1d1` border, teal `#42bec7` buttons, Inter font. The old photo background is gone. The colours are set at the top of `public/index.html` (design tokens) and in the "Light iOS look" block at the end of its `<style>`.

## Premium
Run `supabase/premium.sql` once, then make keys either by pasting `supabase/make_keys.sql` in the Supabase SQL Editor (no setup), or with `node make-keys.js 10 30 "note"` on your PC (10 keys, 30 days each). People type a key on the Premium page. Premium-only so far: the More menu links (Instagram, Pixabay, Editing Tools) and Feedback. The menu buttons point at `/go/<name>`; the server checks "signed in AND Premium active" on every click and only then redirects, so the real links never reach the browser of anyone else. Free people get an "Upgrade to Premium" popup. The real links are in `PREMIUM_LINKS` in `server.js`.

If Premium disappears after a refresh: run `supabase/fix_premium.sql` once (it makes `redeem_license` save the end date and gives the server the right to read it).

Note: if your `license_keys` table already had the older columns (`key_code`, `duration_days`, `is_used`, `used_by`, `used_at`), do NOT run `supabase/premium.sql` again: it would replace your own `redeem_license` function. `make_keys.sql` and `make-keys.js` fill both the old and the new columns.

## How downloads work now
Lookup (TikWM) -> signed 2-hour download links -> the file streams through the server to the browser's own download. Nothing is stored on the server.
Audio is the sound TikWM provides for the video, saved as it comes (MP3).

## Known limits on Vercel
- Speech to Text uploads are limited to about 4.5 MB by Vercel, and it keeps progress in memory, so it needs its own change before it is reliable there.
- Spam limits are per running copy of the server (a light brake only).
