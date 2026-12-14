-- ============================================================
-- MOBPOS-V2 — tenant isolation check (run on a SCRATCH Supabase project)
-- ============================================================
-- Paste this whole file into the Supabase SQL Editor AFTER running
-- supabase/migrations/2026-12-14_tenant_isolation.sql.
--
-- It creates two synthetic shops, plays the API role `anon` against them the
-- same way the app does (public anon key + x-tenant-secret header), checks that
-- one shop cannot touch the other's rows, and rolls everything back.
-- It writes nothing permanent and needs no real data.
--
-- Every check raises an exception on failure, so the editor stops at the
-- failing line; a clean run prints "ALL CHECKS PASSED".
-- ============================================================

begin;

create temp table _iso_result (check_name text, ok boolean) on commit drop;
grant all on _iso_result to anon;

-- ---------- two synthetic shops ----------
insert into public.mobpos_records (tenant_id, store, record_id, data, client_id)
values ('iso-shop-a', 'inventory', 'a-1', '{"id":"a-1"}'::jsonb, 'client-a'),
       ('iso-shop-b', 'inventory', 'b-1', '{"id":"b-1"}'::jsonb, 'client-b');

insert into public.mobpos_stores (tenant_id, store, data)
values ('iso-shop-a', 'inventory', '[{"id":"a-1"}]'::jsonb),
       ('iso-shop-b', 'inventory', '[{"id":"b-1"}]'::jsonb);

-- ---------- enforce both shops (prints the generated secrets once) ----------
select public.mobpos_set_tenant_secret('iso-shop-a', repeat('a', 48));
select public.mobpos_set_tenant_secret('iso-shop-b', repeat('b', 48));

-- ---------- shop A holding A's secret ----------
set local role anon;
select set_config('request.headers', json_build_object('x-tenant-secret', repeat('a', 48))::text, true);

insert into _iso_result
select 'A sees only its own tenant',
       count(distinct tenant_id) = 1 and bool_and(tenant_id = 'iso-shop-a')
from public.mobpos_records;

insert into _iso_result
select 'A reads its own records',
       (select count(*) from public.mobpos_records where tenant_id = 'iso-shop-a') = 1;

insert into _iso_result
select 'A cannot read B records',
       (select count(*) from public.mobpos_records where tenant_id = 'iso-shop-b') = 0;

insert into _iso_result
select 'A cannot read B snapshots',
       (select count(*) from public.mobpos_stores where tenant_id = 'iso-shop-b') = 0;

-- ---------- shop A without a secret ----------
reset role;
select set_config('request.headers', '', true);
set local role anon;
insert into _iso_result
select 'no secret reads nothing', (select count(*) from public.mobpos_records) = 0;
reset role;

-- ---------- shop B holding B's secret ----------
select set_config('request.headers', json_build_object('x-tenant-secret', repeat('b', 48))::text, true);
set local role anon;
insert into _iso_result
select 'B sees only its own tenant',
       count(distinct tenant_id) = 1 and bool_and(tenant_id = 'iso-shop-b')
from public.mobpos_records;
reset role;

-- ---------- A tries to write into B ----------
select set_config('request.headers', json_build_object('x-tenant-secret', repeat('a', 48))::text, true);
set local role anon;
do $$
begin
  begin
    insert into public.mobpos_records (tenant_id, store, record_id, data, client_id)
    values ('iso-shop-b', 'inventory', 'planted', '{}'::jsonb, 'attacker');
    insert into _iso_result values ('A cannot insert into B', false);
  exception when insufficient_privilege then
    insert into _iso_result values ('A cannot insert into B', true);
  end;
end $$;

with upd as (
  update public.mobpos_records set data = '{"hacked":true}'::jsonb
  where tenant_id = 'iso-shop-b' returning 1
)
insert into _iso_result select 'A cannot update B rows', (select count(*) from upd) = 0;

with del as (
  delete from public.mobpos_records where tenant_id = 'iso-shop-b' returning 1
)
insert into _iso_result select 'A cannot delete B rows', (select count(*) from del) = 0;

-- ---------- the secrets table and the operator helpers are closed ----------
do $$
begin
  begin
    perform 1 from public.mobpos_tenant_secrets limit 1;
    insert into _iso_result values ('anon cannot read secret hashes', false);
  exception when insufficient_privilege then
    insert into _iso_result values ('anon cannot read secret hashes', true);
  end;

  begin
    perform public.mobpos_set_tenant_secret('iso-shop-a', repeat('z', 48));
    insert into _iso_result values ('anon cannot rotate a secret', false);
  exception when insufficient_privilege then
    insert into _iso_result values ('anon cannot rotate a secret', true);
  end;
end $$;
reset role;

-- ---------- B's data survived every attempt ----------
insert into _iso_result
select 'B data is intact',
       (select data = '{"id":"b-1"}'::jsonb from public.mobpos_records
         where tenant_id = 'iso-shop-b' and record_id = 'b-1');

-- ---------- report ----------
select check_name as "check", case when ok then 'PASS' else 'FAIL' end as result
from _iso_result order by check_name;

do $$
declare
  failures int;
begin
  select count(*) into failures from _iso_result where not ok;
  if failures > 0 then
    raise exception 'tenant isolation FAILED: % check(s) did not pass', failures;
  end if;
  raise notice 'ALL CHECKS PASSED';
end $$;

rollback;
