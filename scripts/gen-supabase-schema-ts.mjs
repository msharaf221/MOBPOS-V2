// ============================================================
//  Regenerates the in-app "copy this SQL" snippets from supabase/schema.sql
// ------------------------------------------------------------
//  The desktop Settings screen and the mobile branch editor both show the
//  schema so the owner can paste it into the Supabase SQL Editor. Those
//  strings used to be maintained by hand next to schema.sql, which is how a
//  copy button could re-open a hole the database had already closed.
//
//  Usage: node scripts/gen-supabase-schema-ts.mjs
// ============================================================
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sql = readFileSync(`${root}supabase/schema.sql`, 'utf8').trim();

// Escape for a JS template literal: backslash, backtick, ${.
const escaped = sql
  .replace(/\\/g, '\\\\')
  .replace(/`/g, '\\`')
  .replace(/\$\{/g, '\\${');

const out = `/**
 * MOBPOS Cloud Auto Sync Schema (v2.1 - Universal Compatibility)
 * Script to be run in Supabase SQL Editor.
 *
 * GENERATED from supabase/schema.sql - do not edit by hand.
 *   node scripts/gen-supabase-schema-ts.mjs
 */
export const SUPABASE_SCHEMA_SQL = \`${escaped}
\`;
`;

for (const target of ['src/utils/supabaseSchemaSql.ts', 'mobile/src/utils/supabaseSchemaSql.ts']) {
  writeFileSync(`${root}${target}`, out);
  console.log(`wrote ${target} (${out.length} bytes)`);
}
