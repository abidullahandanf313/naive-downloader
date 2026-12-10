-- Make Premium keys directly in Supabase (no computer setup needed).
-- This version fits your table (it fills BOTH the old columns key_code / duration_days and the new ones code / days).
-- Supabase -> SQL Editor -> New query -> paste -> change the 3 values on the line marked CHANGE -> Run.
-- The new keys appear in the result table. Send one key per customer.

with p as (
  select 1 as how_many,                 -- CHANGE: how many keys (1 = one key, 10 = ten keys)
         30 as days,                    -- CHANGE: days of Premium per key (30 = 1 month, 90, 365 ...)
         'Ali Khan - 1 month'::text as note   -- CHANGE: a note for yourself (who paid, which plan)
),
raw as (
  select g, n, string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + get_byte(uuid_send(gen_random_uuid()), 0) % 32, 1), '') as part
  from p, generate_series(1, p.how_many) g, generate_series(1, 3) n, generate_series(1, 4) i
  group by g, n
),
k as (
  select 'NAIVE-' || string_agg(part, '-' order by n) as code from raw group by g
)
insert into public.license_keys (code, key_code, days, duration_days, note)
select k.code, k.code, p.days, p.days, p.note from k, p
returning code, days, note;
