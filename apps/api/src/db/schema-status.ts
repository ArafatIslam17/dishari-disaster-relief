import { sql } from 'drizzle-orm';
// Bundled into the build (tsup inlines JSON), so a deployment knows which migrations its code expects
// even where the drizzle/ folder is not shipped (Vercel).
import journal from '../../drizzle/meta/_journal.json' with { type: 'json' };
import { queryOne, type DbOrTx } from './client.js';

const ENTRIES: readonly { tag: string; when: number }[] = journal.entries;

export interface SchemaStatus {
  upToDate: boolean;
  /** Tag of the newest migration this build expects (e.g. 0005_finance_ledger). */
  expected: string | null;
  /** Migrations this build has that the database has not applied, oldest first. */
  pending: string[];
}

/**
 * Compares the database's applied migrations (drizzle.__drizzle_migrations) with the migrations
 * bundled into this build. Drizzle applies a migration when its journal `when` is newer than the
 * newest applied `created_at`, so the same rule decides what is pending here.
 */
export async function schemaStatus(db: DbOrTx): Promise<SchemaStatus> {
  let last = -1;
  try {
    const row = await queryOne<{ last: string | null }>(db, sql`select max(created_at)::text as last from drizzle.__drizzle_migrations`);
    last = row?.last ? Number(row.last) : -1;
  } catch {
    last = -1; // no migrations table: nothing applied
  }
  const pending = ENTRIES.filter((e) => e.when > last).map((e) => e.tag);
  return { upToDate: pending.length === 0, expected: ENTRIES.at(-1)?.tag ?? null, pending };
}
