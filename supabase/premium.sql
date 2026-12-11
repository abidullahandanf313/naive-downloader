-- Naive Premium: license keys + each person's Premium end date.
-- Run this ONCE in Supabase: left menu "SQL Editor" -> "New query" -> paste everything -> "Run".
-- Safe to run again (it only creates what is missing).

create table if not exists public.license_keys (
  code        text primary key,                       -- e.g. NAIVE-7K2M-9QXA-4TBD
  days        integer not null check (days > 0),      -- how many days of Premium the key gives
  note        text,                                   -- anything you want to remember (who paid, which batch)
  created_at  timestamptz not null default now(),
  redeemed_by uuid references auth.users (id) on delete set null,
  redeemed_at timestamptz
);

create table if not exists public.premium (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  premium_until timestamptz not null,
  updated_at    timestamptz not null default now()
);

-- Lock both tables: the website's public key can never read or change them. Only the Naive server (secret key) can.
alter table public.license_keys enable row level security;
alter table public.premium      enable row level security;
revoke all on public.license_keys from anon, authenticated;
revoke all on public.premium      from anon, authenticated;

-- Redeeming a key in ONE step, so the same key can never be used twice (even by two people at the same second).
-- If the person already has Premium, the new days are added after their current end date.
create or replace function public.redeem_license(p_code text, p_user uuid)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  k   public.license_keys%rowtype;
  res timestamptz;
begin
  select * into k from public.license_keys where code = upper(trim(p_code)) for update;
  if not found then raise exception 'invalid_key'; end if;
  if k.redeemed_by is not null then raise exception 'used_key'; end if;

  res := greatest(now(), coalesce((select premium_until from public.premium where user_id = p_user), now()))
         + make_interval(days => k.days);

  update public.license_keys set redeemed_by = p_user, redeemed_at = now() where code = k.code;
  insert into public.premium (user_id, premium_until) values (p_user, res)
    on conflict (user_id) do update set premium_until = excluded.premium_until, updated_at = now();
  return res;
end;
$$;

revoke all on function public.redeem_license(text, uuid) from public, anon, authenticated;
grant execute on function public.redeem_license(text, uuid) to service_role;
