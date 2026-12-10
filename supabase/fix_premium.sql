-- Naive: makes Premium STAY after a page refresh.
-- Fits your database (license_keys with BOTH the old columns key_code / duration_days / is_used / used_by / used_at
-- and the new ones code / days / redeemed_by / redeemed_at).
-- Supabase -> SQL Editor -> New query -> paste everything -> Run. Safe to run again.
--
-- Why it was needed: after you press Activate the page showed Premium from what redeem_license() returned, but after a refresh the
-- site reads the "premium" table. If redeem_license() did not save the end date in that table (or the server could not read it),
-- Premium disappeared on refresh. This file makes the function save it in the same step that uses up the key.

-- 1. The premium table: one row per person, only the server can touch it.
create table if not exists public.premium (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  premium_until timestamptz not null,
  updated_at    timestamptz not null default now()
);
create unique index if not exists premium_user_id_uq on public.premium (user_id);   -- the upsert below needs this
alter table public.premium enable row level security;
revoke all on public.premium from anon, authenticated;
grant select, insert, update on public.premium to service_role;                     -- the server must be able to READ it after a refresh

-- 2. redeem_license: use the key AND save the end date, together (all or nothing).
create or replace function public.redeem_license(p_code text, p_user uuid)
returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  k         public.license_keys%rowtype;
  base      timestamptz;
  new_until timestamptz;
begin
  select * into k from public.license_keys where upper(code) = upper(trim(p_code)) for update;
  if not found then raise exception 'invalid_key'; end if;
  if k.redeemed_by is not null or coalesce(k.is_used, false) then raise exception 'used_key'; end if;

  -- days are added after the current end date when Premium is still running, otherwise they start now
  select greatest(coalesce(max(premium_until), now()), now()) into base from public.premium where user_id = p_user;
  new_until := base + make_interval(days => k.days);

  update public.license_keys
     set redeemed_by = p_user, redeemed_at = now(),      -- new columns
         is_used = true,       used_by = p_user, used_at = now()   -- old columns
   where id = k.id;

  insert into public.premium (user_id, premium_until, updated_at) values (p_user, new_until, now())
  on conflict (user_id) do update set premium_until = excluded.premium_until, updated_at = now();

  return new_until;
end $$;
revoke all on function public.redeem_license(text, uuid) from public, anon, authenticated;
grant execute on function public.redeem_license(text, uuid) to service_role;

-- 3. Repair: anyone who already used a key but has no (or a too short) Premium date gets it back (days of all their keys, counted from their first key).
insert into public.premium (user_id, premium_until)
select redeemed_by, min(redeemed_at) + make_interval(days => sum(days)::int)
from public.license_keys where redeemed_by is not null
group by redeemed_by
on conflict (user_id) do update set premium_until = greatest(public.premium.premium_until, excluded.premium_until), updated_at = now();

-- 4. Show the result: everyone with Premium.
select u.email, p.premium_until from public.premium p join auth.users u on u.id = p.user_id order by p.premium_until desc;
