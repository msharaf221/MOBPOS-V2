// ============================================================
//  Tenant isolation proof for the cloud-sync RLS model
// ------------------------------------------------------------
//  Runs the real schema against a real Postgres engine (PGlite = Postgres in
//  WASM) and plays two shops against it exactly the way supabase-js does:
//  role `anon`, the public anon key, and (after enforcement) the
//  `x-tenant-secret` header. Synthetic data only.
//
//  What it proves
//    1. BEFORE the migration, an anon client with only the public anon key can
//       read and write every shop's rows (the reported defect).
//    2. AFTER the migration and enforcement, shop A's client cannot read, insert
//       into, update or delete shop B's rows, with or without a wrong secret.
//    3. Shop A's own sync path (record upsert, catch-up select, snapshot upsert)
//       still works.
//    4. A tenant with no secret yet keeps working (staged rollout on a live DB).
//    5. Clearing the secret restores the previous behaviour (rollback).
//
//  Run: npm run test:rls      (needs: npm i --no-save @electric-sql/pglite)
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

let PGlite;
try {
  ({ PGlite } = await import('@electric-sql/pglite'));
} catch {
  console.error('[rls] SKIPPED: @electric-sql/pglite is not installed, so the tenant isolation');
  console.error('[rls] proof did not run. Install it with: npm i --no-save @electric-sql/pglite');
  process.exit(0);
}

const MIGRATION = readFileSync(`${root}supabase/migrations/2026-12-14_tenant_isolation.sql`, 'utf8');

// The state HEAD shipped before the migration: two tables, allow_all policies
// and full grants to anon. Trimmed to the parts that matter for the proof.
const BEFORE = `
create table public.mobpos_stores (
  tenant_id text not null,
  store text not null,
  data jsonb not null default '[]'::jsonb,
  owner_id uuid default null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, store)
);
create table public.mobpos_records (
  tenant_id text not null,
  store text not null,
  record_id text not null,
  data jsonb not null default '{}'::jsonb,
  version bigint not null default 1,
  client_id text not null default 'unknown',
  updated_at timestamptz not null default now(),
  deleted_at timestamptz default null,
  owner_id uuid default null,
  primary key (tenant_id, store, record_id)
);
grant usage on schema public to anon, authenticated, service_role;
grant all on table public.mobpos_stores to anon, authenticated, service_role;
grant all on table public.mobpos_records to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter table public.mobpos_stores enable row level security;
alter table public.mobpos_records enable row level security;
create policy "mobpos_stores_allow_all" on public.mobpos_stores
  for all to anon, authenticated, service_role using (true) with check (true);
create policy "mobpos_records_allow_all" on public.mobpos_records
  for all to anon, authenticated, service_role using (true) with check (true);
`;

const SHOP_A = 'license-key-a';
const SHOP_B = 'license-key-b';

function makeClient(db) {
  return {
    /** Become the API role with (or without) a tenant secret, like PostgREST does. */
    async as(role, secret) {
      await db.exec('reset role');
      await db.query("select set_config('request.headers', $1, false)", [
        secret ? JSON.stringify({ 'x-tenant-secret': secret }) : '',
      ]);
      if (role) await db.exec(`set role ${role}`);
    },
    async sql(query, params = []) {
      try {
        const res = await db.query(query, params);
        return { rows: res.rows, error: null };
      } catch (err) {
        return { rows: [], error: err.message };
      }
    },
  };
}

async function upsertRecord(c, tenantId, recordId, clientId, store = 'inventory') {
  return c.sql(
    `insert into public.mobpos_records (tenant_id, store, record_id, data, version, client_id, updated_at)
     values ($1, $2, $3, $4::jsonb, 1, $5, now())
     on conflict (tenant_id, store, record_id)
     do update set data = excluded.data, version = public.mobpos_records.version + 1,
                   client_id = excluded.client_id, updated_at = excluded.updated_at
     returning record_id`,
    [tenantId, store, recordId, JSON.stringify({ id: recordId, tenant: tenantId }), clientId]
  );
}

async function pullRecords(c, tenantId, cursor = '1970-01-01T00:00:00Z') {
  return c.sql(
    `select record_id from public.mobpos_records
      where tenant_id = $1 and updated_at >= $2
      order by updated_at asc limit 1000`,
    [tenantId, cursor]
  );
}

async function upsertSnapshot(c, tenantId, store, rows) {
  return c.sql(
    `insert into public.mobpos_stores (tenant_id, store, data, updated_at)
     values ($1, $2, $3::jsonb, now())
     on conflict (tenant_id, store)
     do update set data = excluded.data, updated_at = excluded.updated_at
     returning store`,
    [tenantId, store, JSON.stringify(rows)]
  );
}

test('cloud sync: a shop can only reach its own rows', async t => {
  const db = await PGlite.create();
  await db.exec('create role anon nologin');
  await db.exec('create role authenticated nologin');
  await db.exec('create role service_role nologin bypassrls');
  const c = makeClient(db);

  // ---------- before the migration ----------
  await db.exec(BEFORE);
  await c.as('anon');
  const seededA = await upsertRecord(c, SHOP_A, 'prod-a-1', 'client-a');
  const seededB = await upsertRecord(c, SHOP_B, 'prod-b-1', 'client-b');
  assert.equal(seededA.error, null);
  assert.equal(seededB.error, null);

  await t.test('BEFORE: the anon key alone reads every shop (the defect)', async () => {
    const all = await c.sql('select tenant_id from public.mobpos_records order by tenant_id');
    assert.deepEqual(all.rows.map(r => r.tenant_id), [SHOP_A, SHOP_B]);
    const foreign = await c.sql('select record_id from public.mobpos_records where tenant_id = $1', [SHOP_B]);
    assert.equal(foreign.rows.length, 1, 'shop A can read shop B before the fix');
  });

  // ---------- migrate ----------
  await db.exec('reset role');
  await db.exec(MIGRATION);

  await t.test('staged rollout: a tenant with no secret yet keeps working', async () => {
    await c.as('anon');
    const own = await pullRecords(c, SHOP_A);
    assert.equal(own.error, null);
    assert.equal(own.rows.length, 1, 'unenforced tenants are untouched by the migration');
  });

  // Operator work (Supabase SQL Editor = the postgres role).
  await c.as(null);
  const secretA = (await c.sql('select public.mobpos_set_tenant_secret($1) as s', [SHOP_A])).rows[0].s;
  const secretB = (await c.sql('select public.mobpos_set_tenant_secret($1) as s', [SHOP_B])).rows[0].s;
  assert.match(secretA, /^[0-9a-f]{64}$/);
  assert.notEqual(secretA, secretB);

  await t.test('enforced shop A: own sync path still works', async () => {
    await c.as('anon', secretA);

    const write = await upsertRecord(c, SHOP_A, 'prod-a-2', 'client-a');
    assert.equal(write.error, null, `own-record upsert failed: ${write.error}`);

    const pull = await pullRecords(c, SHOP_A);
    assert.equal(pull.error, null);
    assert.equal(pull.rows.length, 2);

    const snap = await upsertSnapshot(c, SHOP_A, 'inventory', [{ id: 'prod-a-2' }]);
    assert.equal(snap.error, null, `own snapshot upsert failed: ${snap.error}`);

    const readSnap = await c.sql('select store from public.mobpos_stores where tenant_id = $1', [SHOP_A]);
    assert.equal(readSnap.rows.length, 1);
  });

  await t.test('enforced shop A cannot READ shop B', async () => {
    await c.as('anon', secretA);
    const foreign = await c.sql('select record_id from public.mobpos_records where tenant_id = $1', [SHOP_B]);
    assert.equal(foreign.error, null);
    assert.deepEqual(foreign.rows, [], 'shop B rows must be invisible to shop A');
    const unfiltered = await c.sql('select distinct tenant_id from public.mobpos_records');
    assert.deepEqual(unfiltered.rows.map(r => r.tenant_id), [SHOP_A]);
    const foreignSnap = await c.sql('select store from public.mobpos_stores where tenant_id = $1', [SHOP_B]);
    assert.deepEqual(foreignSnap.rows, []);
  });

  await t.test('enforced shop A cannot INSERT into shop B', async () => {
    await c.as('anon', secretA);
    const res = await upsertRecord(c, SHOP_B, 'planted-by-a', 'client-a');
    assert.match(String(res.error), /row-level security/i, 'insert into another tenant must be rejected');
  });

  await t.test('enforced shop A cannot UPDATE or DELETE shop B rows', async () => {
    await c.as('anon', secretA);
    const upd = await c.sql(
      `update public.mobpos_records set data = '{"hacked":true}'::jsonb where tenant_id = $1 returning record_id`,
      [SHOP_B]
    );
    assert.equal(upd.error, null);
    assert.deepEqual(upd.rows, [], 'no row of shop B may be updated');
    const del = await c.sql('delete from public.mobpos_records where tenant_id = $1 returning record_id', [SHOP_B]);
    assert.equal(del.error, null);
    assert.deepEqual(del.rows, [], 'no row of shop B may be deleted');

    await c.as(null);
    const stillThere = await c.sql('select data from public.mobpos_records where tenant_id = $1 and record_id = $2', [
      SHOP_B,
      'prod-b-1',
    ]);
    assert.equal(stillThere.rows.length, 1);
    assert.deepEqual(stillThere.rows[0].data, { id: 'prod-b-1', tenant: SHOP_B }, 'shop B data is intact');
  });

  await t.test('no secret or a wrong secret reads nothing at all', async () => {
    await c.as('anon');
    const noSecret = await c.sql('select record_id from public.mobpos_records');
    assert.deepEqual(noSecret.rows, []);
    const noSecretSnap = await c.sql('select store from public.mobpos_stores');
    assert.deepEqual(noSecretSnap.rows, []);

    await c.as('anon', 'not-the-secret-but-long-enough-to-pass-the-length-check');
    const wrong = await c.sql('select record_id from public.mobpos_records');
    assert.deepEqual(wrong.rows, []);
    const wrongWrite = await upsertRecord(c, SHOP_A, 'planted', 'attacker');
    assert.match(String(wrongWrite.error), /row-level security/i);
  });

  await t.test('shop B is isolated from shop A in the same way', async () => {
    await c.as('anon', secretB);
    const seen = await c.sql('select distinct tenant_id from public.mobpos_records');
    assert.deepEqual(seen.rows.map(r => r.tenant_id), [SHOP_B]);
    const write = await upsertRecord(c, SHOP_A, 'planted-by-b', 'client-b');
    assert.match(String(write.error), /row-level security/i);
  });

  await t.test('the secrets table and the operator helpers are not exposed', async () => {
    await c.as('anon', secretA);
    const read = await c.sql('select tenant_id from public.mobpos_tenant_secrets');
    assert.notEqual(read.error, null, 'anon must not be able to read secret hashes');
    assert.match(read.error, /permission denied|row-level security/i);

    const rotate = await c.sql("select public.mobpos_set_tenant_secret('license-key-a')");
    assert.notEqual(rotate.error, null, 'anon must not be able to rotate a secret');
    assert.match(rotate.error, /permission denied/i);

    const clear = await c.sql("select public.mobpos_clear_tenant_secret('license-key-a')");
    assert.notEqual(clear.error, null, 'anon must not be able to un-enforce a tenant');
    assert.match(clear.error, /permission denied/i);
  });

  await t.test('blanket grants are gone', async () => {
    await c.as(null);
    const priv = await c.sql(`
      select
        has_table_privilege('anon', 'public.mobpos_records', 'truncate') as can_truncate,
        has_table_privilege('anon', 'public.mobpos_records', 'trigger') as can_trigger,
        has_table_privilege('anon', 'public.mobpos_records', 'select') as can_select,
        has_table_privilege('anon', 'public.mobpos_records', 'insert') as can_insert,
        has_table_privilege('anon', 'public.mobpos_tenant_secrets', 'select') as can_read_secrets
    `);
    const row = priv.rows[0];
    assert.equal(row.can_truncate, false);
    assert.equal(row.can_trigger, false);
    assert.equal(row.can_read_secrets, false);
    assert.equal(row.can_select, true, 'PostgREST still needs SELECT on the sync table');
    assert.equal(row.can_insert, true, 'PostgREST still needs INSERT on the sync table');
  });

  await t.test('rollback: clearing the secret restores the previous behaviour', async () => {
    await c.as(null);
    const cleared = await c.sql('select public.mobpos_clear_tenant_secret($1) as ok', [SHOP_A]);
    assert.equal(cleared.rows[0].ok, true);
    await c.as('anon');
    const open = await c.sql('select record_id from public.mobpos_records where tenant_id = $1', [SHOP_A]);
    assert.equal(open.error, null);
    assert.ok(open.rows.length >= 1, 'the tenant is reachable again once it is not enforced');
  });
});

test('the migration is safe on a database that already ran the old opt-in Step 8', async () => {
  const db = await PGlite.create();
  await db.exec('create role anon nologin');
  await db.exec('create role authenticated nologin');
  await db.exec('create role service_role nologin bypassrls');
  await db.exec(BEFORE);
  await db.exec(`
    create table public.mobpos_tenant_secrets (
      tenant_id text primary key,
      secret_hash text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    alter table public.mobpos_tenant_secrets enable row level security;
    create policy "mobpos_tenant_secrets_no_direct_access" on public.mobpos_tenant_secrets
      for all to anon, authenticated using (false) with check (false);
    create or replace function public.fn_verify_tenant_secret(request_tenant_id text)
    returns boolean language plpgsql security definer set search_path = public stable as $fn$
    begin
      return false;
    end;
    $fn$;
    create policy "mobpos_stores_tenant_secret" on public.mobpos_stores
      for all to anon, authenticated, service_role
      using (public.fn_verify_tenant_secret(tenant_id))
      with check (public.fn_verify_tenant_secret(tenant_id));
    create policy "mobpos_records_tenant_secret" on public.mobpos_records
      for all to anon, authenticated, service_role
      using (public.fn_verify_tenant_secret(tenant_id))
      with check (public.fn_verify_tenant_secret(tenant_id));
  `);
  await db.exec(MIGRATION);
  const leftover = await db.query("select proname from pg_proc where proname = 'fn_verify_tenant_secret'");
  assert.deepEqual(leftover.rows, [], 'the old guess-oracle function is gone');
  const policies = await db.query(
    "select policyname from pg_policies where schemaname = 'public' order by policyname"
  );
  assert.deepEqual(policies.rows.map(r => r.policyname), [
    'mobpos_records_tenant_open',
    'mobpos_records_tenant_secret',
    'mobpos_stores_tenant_open',
    'mobpos_stores_tenant_secret',
    'mobpos_tenant_secrets_no_direct_access',
  ]);
});

test('the paste-into-Supabase proof file passes', async () => {
  const db = await PGlite.create();
  await db.exec('create role anon nologin');
  await db.exec('create role authenticated nologin');
  await db.exec('create role service_role nologin bypassrls');
  await db.exec(BEFORE);
  await db.exec(MIGRATION);
  await db.exec(readFileSync(`${root}supabase/tests/tenant_isolation.sql`, 'utf8'));
});

test('a fresh install of supabase/schema.sql is valid and already closed', async () => {
  const db = await PGlite.create();
  await db.exec('create role anon nologin');
  await db.exec('create role authenticated nologin');
  await db.exec('create role service_role nologin bypassrls');
  const schema = readFileSync(`${root}supabase/schema.sql`, 'utf8')
    // PGlite ships no contrib extensions; uuid-ossp is unrelated to isolation.
    .replace('create extension if not exists "uuid-ossp";', '');
  await db.exec(schema);
  const policies = await db.query(
    "select policyname from pg_policies where schemaname = 'public' order by policyname"
  );
  const names = policies.rows.map(r => r.policyname);
  assert.deepEqual(names, [
    'mobpos_records_tenant_open',
    'mobpos_records_tenant_secret',
    'mobpos_stores_tenant_open',
    'mobpos_stores_tenant_secret',
    'mobpos_tenant_secrets_no_direct_access',
  ]);
  assert.ok(!/create policy[^;]*allow_all/i.test(schema), 'schema.sql must not recreate an allow_all policy');
  // the migration must be a no-op on top of a fresh install
  await db.exec(MIGRATION);
});

test('the in-app SQL snippets are generated from supabase/schema.sql', async () => {
  const schema = readFileSync(`${root}supabase/schema.sql`, 'utf8').trim();
  for (const file of ['src/utils/supabaseSchemaSql.ts', 'mobile/src/utils/supabaseSchemaSql.ts']) {
    const src = readFileSync(`${root}${file}`, 'utf8');
    // Parse the template literal the way the app does: it must be valid JS.
    const asJs = src.replace('export const SUPABASE_SCHEMA_SQL', 'const SUPABASE_SCHEMA_SQL');
    const embedded = new Function(`${asJs}; return SUPABASE_SCHEMA_SQL;`)();
    assert.equal(embedded.trim(), schema, `${file} is stale - run: node scripts/gen-supabase-schema-ts.mjs`);
  }
});
