-- ============================================================
-- MOBPOS-V2 — tenant isolation for cloud sync (RLS)
-- ============================================================
-- Run once in the Supabase SQL Editor of the project that serves your stores.
--
-- WHAT IT CHANGES
--   * replaces the "allow_all" RLS policies (using (true)) with per-tenant ones
--   * adds public.mobpos_tenant_secrets (hash only) + the policies that read it
--   * drops the blanket `grant all ... to anon` and the default privileges that
--     gave every future table open access to anon
--   * drops the old opt-in Step 8 function fn_verify_tenant_secret() and its
--     policies (superseded here; it was callable by anon as a guess oracle)
--
-- WHAT IT DOES NOT CHANGE (by design, so it is safe to run on a live database)
--   * no table is dropped, no column is dropped, no row is touched
--   * a tenant with NO row in mobpos_tenant_secrets keeps the old behaviour,
--     so old clients keep syncing until you enforce that tenant
--   * enforcement is per tenant and starts the moment you run
--       select public.mobpos_set_tenant_secret('<tenant-id>');
--     (it prints the new secret once — type it into the app, then rotate it
--     into every device of that store)
--
-- ROLLBACK
--   select public.mobpos_clear_tenant_secret('<tenant-id>');   -- un-enforce
--   The tables, grants and policies of this migration are safe to leave in
--   place; nothing here needs undoing to restore the previous sync behaviour.
--
-- ORDER MATTERS ON A LIVE STORE
--   1. run this migration            (no behaviour change)
--   2. set the secret on every device of the store (Settings -> Cloud sync ->
--      Tenant Secret, and each mobile branch), confirm the status badge goes
--      back to "synced"
--   3. only then: select public.mobpos_set_tenant_secret('<tenant-id>');
--      from now on a client without the secret reads and writes nothing
-- ============================================================

begin;

-- Drop the old opt-in Step 8 artifacts first (they reference the old function).
drop policy if exists "mobpos_stores_tenant_secret" on public.mobpos_stores;
drop policy if exists "mobpos_records_tenant_secret" on public.mobpos_records;
drop policy if exists "mobpos_stores_allow_all" on public.mobpos_stores;
drop policy if exists "mobpos_records_allow_all" on public.mobpos_records;
drop function if exists public.fn_verify_tenant_secret(text);

-- ============================================================
-- Step 4: Tenant secrets table (only the hash is ever stored)
-- ============================================================
-- One row per store ("tenant"). A tenant with a row here is ENFORCED:
-- the API roles can only reach its rows by presenting the matching
-- x-tenant-secret header. A tenant with no row here is still open
-- (this is what lets you roll devices over one at a time).

create table if not exists public.mobpos_tenant_secrets (
  tenant_id   text primary key,
  secret_hash text not null,
  label       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.mobpos_tenant_secrets add column if not exists label text;

-- The table is never readable or writable through the API.
alter table public.mobpos_tenant_secrets enable row level security;

drop policy if exists "mobpos_tenant_secrets_no_direct_access" on public.mobpos_tenant_secrets;
create policy "mobpos_tenant_secrets_no_direct_access"
  on public.mobpos_tenant_secrets
  for all
  to anon, authenticated
  using (false)
  with check (false);

revoke all on table public.mobpos_tenant_secrets from anon, authenticated;

-- ------------------------------------------------------------
-- Step 5: Tenant helper functions
-- ------------------------------------------------------------
-- Hash of the secret in the current request's x-tenant-secret header.
-- Returns null when the header is absent, malformed, or shorter than 24
-- characters (a short secret can never match, so it fails closed).
create or replace function public.mobpos_request_secret_hash()
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  raw_headers text;
  secret text;
begin
  raw_headers := nullif(current_setting('request.headers', true), '');
  if raw_headers is null then
    return null;
  end if;
  begin
    secret := (raw_headers::jsonb) ->> 'x-tenant-secret';
  exception when others then
    return null;
  end;
  if secret is null or length(secret) < 24 then
    return null;
  end if;
  return encode(sha256(convert_to(secret, 'UTF8')), 'hex');
end;
$$;

-- Every tenant the current request's secret unlocks (usually exactly one).
-- Uncorrelated + stable, so Postgres evaluates it once per statement and the
-- policies stay cheap: tenant_id = any(mobpos_tenant_ok_tenants()).
create or replace function public.mobpos_tenant_ok_tenants()
returns text[]
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(array_agg(s.tenant_id), '{}'::text[])
  from public.mobpos_tenant_secrets s
  where s.secret_hash = public.mobpos_request_secret_hash();
$$;

-- Is this tenant protected by a secret?
create or replace function public.mobpos_tenant_is_enforced(p_tenant_id text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.mobpos_tenant_secrets s
    where s.tenant_id = p_tenant_id
  );
$$;

-- Operator helper: create or rotate a tenant secret.
-- Returns the plaintext secret ONCE so you can type it into the app; only the
-- SHA-256 hash is stored. Call it from the Supabase SQL Editor, never from the
-- app: it is revoked from the API roles at the end of this script.
create or replace function public.mobpos_set_tenant_secret(p_tenant_id text, p_secret text default null)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant text := btrim(coalesce(p_tenant_id, ''));
  v_secret text := nullif(btrim(coalesce(p_secret, '')), '');
begin
  if v_tenant = '' then
    raise exception 'tenant_id is required';
  end if;
  if v_secret is null then
    -- 2 x 122 random bits, hex. Copy it into the app; it is not stored anywhere else.
    v_secret := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  end if;
  if length(v_secret) < 24 then
    raise exception 'tenant secret must be at least 24 characters';
  end if;
  insert into public.mobpos_tenant_secrets (tenant_id, secret_hash)
  values (v_tenant, encode(sha256(convert_to(v_secret, 'UTF8')), 'hex'))
  on conflict (tenant_id) do update
    set secret_hash = excluded.secret_hash,
        updated_at = now();
  return v_secret;
end;
$$;

-- Operator helper: stop enforcing a tenant (rollback switch: back to the
-- open policy). Use only to unbreak a store, then set a new secret.
create or replace function public.mobpos_clear_tenant_secret(p_tenant_id text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted int;
begin
  delete from public.mobpos_tenant_secrets where tenant_id = btrim(coalesce(p_tenant_id, ''));
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

-- The API roles need EXECUTE on the two read helpers (RLS calls them), and
-- must NOT be able to call the operator helpers.
revoke execute on function public.mobpos_set_tenant_secret(text, text) from public, anon, authenticated;
revoke execute on function public.mobpos_clear_tenant_secret(text) from public, anon, authenticated;
grant execute on function public.mobpos_request_secret_hash() to anon, authenticated;
grant execute on function public.mobpos_tenant_ok_tenants() to anon, authenticated;
grant execute on function public.mobpos_tenant_is_enforced(text) to anon, authenticated;


-- ============================================================
-- Step 6: Permissions for the API roles
-- ============================================================
-- anon keeps the four DML verbs PostgREST needs. Which ROWS it may touch is
-- decided by the RLS policies in Step 7, never by these table grants.
grant usage on schema public to anon, authenticated, service_role;

revoke all on table public.mobpos_stores from anon, authenticated;
revoke all on table public.mobpos_records from anon, authenticated;
grant select, insert, update, delete on table public.mobpos_stores to anon, authenticated;
grant select, insert, update, delete on table public.mobpos_records to anon, authenticated;
grant all on table public.mobpos_stores to service_role;
grant all on table public.mobpos_records to service_role;

revoke all on all sequences in schema public from anon, authenticated;

-- New objects created in this schema must not inherit open access.
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;


-- ============================================================
-- Step 7: Row Level Security
-- ============================================================
-- Two permissive policies per table:
--   * *_tenant_open   -> tenants that have no secret yet (rollout window)
--   * *_tenant_secret -> tenants that DO have a secret: only that secret opens them

alter table public.mobpos_stores enable row level security;
alter table public.mobpos_records enable row level security;

drop policy if exists "mobpos_stores_allow_all" on public.mobpos_stores;
drop policy if exists "mobpos_stores_policy" on public.mobpos_stores;
drop policy if exists "Allow all operations for mobpos_stores" on public.mobpos_stores;
drop policy if exists "Enable all operations for all users" on public.mobpos_stores;
drop policy if exists "mobpos_stores_tenant_open" on public.mobpos_stores;
drop policy if exists "mobpos_stores_tenant_secret" on public.mobpos_stores;

create policy "mobpos_stores_tenant_open"
  on public.mobpos_stores
  for all
  to anon, authenticated
  using (not public.mobpos_tenant_is_enforced(tenant_id))
  with check (not public.mobpos_tenant_is_enforced(tenant_id));

create policy "mobpos_stores_tenant_secret"
  on public.mobpos_stores
  for all
  to anon, authenticated
  using (tenant_id = any (public.mobpos_tenant_ok_tenants()))
  with check (tenant_id = any (public.mobpos_tenant_ok_tenants()));

drop policy if exists "mobpos_records_allow_all" on public.mobpos_records;
drop policy if exists "mobpos_records_policy" on public.mobpos_records;
drop policy if exists "Allow all operations for mobpos_records" on public.mobpos_records;
drop policy if exists "Enable all operations for all users" on public.mobpos_records;
drop policy if exists "mobpos_records_tenant_open" on public.mobpos_records;
drop policy if exists "mobpos_records_tenant_secret" on public.mobpos_records;

create policy "mobpos_records_tenant_open"
  on public.mobpos_records
  for all
  to anon, authenticated
  using (not public.mobpos_tenant_is_enforced(tenant_id))
  with check (not public.mobpos_tenant_is_enforced(tenant_id));

create policy "mobpos_records_tenant_secret"
  on public.mobpos_records
  for all
  to anon, authenticated
  using (tenant_id = any (public.mobpos_tenant_ok_tenants()))
  with check (tenant_id = any (public.mobpos_tenant_ok_tenants()));


-- ============================================================
-- Step 8: Supabase Realtime Publication Setup
-- ============================================================
-- Enables WebSocket broadcasts whenever records are inserted/updated/deleted.
-- NOTE: Realtime's postgres_changes check runs with the subscriber's JWT role
-- and claims, not with PostgREST request headers, so for an ENFORCED tenant
-- realtime delivers nothing and devices rely on the 15s catch-up poll in
-- SyncEngine. REST sync (push + pull) is unaffected.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables 
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'mobpos_records'
  ) then
    alter publication supabase_realtime add table public.mobpos_records;
  end if;

  if not exists (
    select 1 from pg_publication_tables 
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'mobpos_stores'
  ) then
    alter publication supabase_realtime add table public.mobpos_stores;
  end if;
exception
  when undefined_object then
    null; -- Publication doesn't exist in local/vanilla postgres without supabase realtime extension
end $$;


-- ============================================================
-- Step 9: Reload PostgREST Schema Cache
-- ============================================================
notify pgrst, 'reload schema';
commit;
