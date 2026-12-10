-- Naive sign-in codes (the 6-digit codes emailed for sign-up and password reset).
-- Needed when Naive runs on Vercel, because there each request can reach a different copy of the server, so the codes cannot stay in memory.
-- Run this ONCE in Supabase: left menu "SQL Editor" -> "New query" -> paste everything -> "Run".
-- Safe to run again (it only creates what is missing). Only the server (secret key) can use these; the website itself cannot.

create table if not exists public.auth_codes (
  k     text   primary key,          -- "signup:email" or "reset:email"
  h     text   not null,             -- keyed hash of the code (the code itself is never stored)
  exp   bigint not null,             -- when it stops working (ms since 1970)
  tries int    not null default 0,   -- wrong guesses so far
  sent  bigint not null              -- when it was emailed (ms since 1970)
);
alter table public.auth_codes enable row level security;
revoke all on public.auth_codes from anon, authenticated;
grant all on public.auth_codes to service_role;

-- A new code: returns 0 when it was stored, or the seconds still to wait if one was sent a moment ago.
create or replace function public.auth_code_issue(p_k text, p_h text, p_ttl_ms bigint, p_cooldown_ms bigint)
returns integer language plpgsql set search_path = public as $$
declare
  now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  r public.auth_codes;
begin
  delete from public.auth_codes where exp < now_ms - 60000;   -- old leftovers
  select * into r from public.auth_codes where k = p_k for update;
  if found and now_ms - r.sent < p_cooldown_ms then
    return ceil((p_cooldown_ms - (now_ms - r.sent)) / 1000.0)::integer;
  end if;
  insert into public.auth_codes (k, h, exp, tries, sent) values (p_k, p_h, now_ms + p_ttl_ms, 0, now_ms)
  on conflict (k) do update set h = excluded.h, exp = excluded.exp, tries = 0, sent = excluded.sent;
  return 0;
end $$;

-- Check a code: 'ok' | 'bad' | 'expired' | 'locked'. Every guess is counted here, in one step, so guesses sent at the same moment cannot beat the limit.
create or replace function public.auth_code_check(p_k text, p_h text, p_max integer)
returns text language plpgsql set search_path = public as $$
declare
  now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  r public.auth_codes;
begin
  select * into r from public.auth_codes where k = p_k for update;
  if not found or now_ms > r.exp then
    delete from public.auth_codes where k = p_k;
    return 'expired';
  end if;
  if r.tries >= p_max then
    delete from public.auth_codes where k = p_k;
    return 'locked';
  end if;
  update public.auth_codes set tries = tries + 1 where k = p_k;
  if r.h = p_h then return 'ok'; end if;
  if r.tries + 1 >= p_max then
    delete from public.auth_codes where k = p_k;
    return 'locked';
  end if;
  return 'bad';
end $$;

revoke all on function public.auth_code_issue(text, text, bigint, bigint) from public, anon, authenticated;
revoke all on function public.auth_code_check(text, text, integer)        from public, anon, authenticated;
grant execute on function public.auth_code_issue(text, text, bigint, bigint) to service_role;
grant execute on function public.auth_code_check(text, text, integer)        to service_role;
