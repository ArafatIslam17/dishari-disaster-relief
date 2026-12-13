import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, query, type DbHandle } from '../src/db/client.js';
import { MIGRATIONS_DIR } from '../src/db/migrate.js';
import { schemaStatus } from '../src/db/schema-status.js';

/**
 * Migration 0006 (emergency SOS) applied to a database that already holds data, the way it runs on an
 * existing deployment (Neon or local): migrate to 0005, add rows, then migrate to the latest. In-memory
 * PGlite, so it never touches a real database.
 */
let handle: DbHandle;
let before: string;

async function migrateFrom(folder: string) {
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  await migrate(handle.db as unknown as Parameters<typeof migrate>[0], { migrationsFolder: folder });
}

beforeAll(async () => {
  before = mkdtempSync(join(tmpdir(), 'relief-mig-'));
  cpSync(MIGRATIONS_DIR, before, { recursive: true });
  const journalPath = join(before, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number; tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.idx <= 5);
  writeFileSync(journalPath, JSON.stringify(journal));
  handle = await openDatabase('pglite:memory');
  await migrateFrom(before);
});
afterAll(async () => {
  await handle?.close();
  rmSync(before, { recursive: true, force: true });
});

describe('Migration 0006: emergency SOS on existing data', () => {
  it('adds the SOS tables without touching existing rows, and seeds the default settings once', async () => {
    const db = handle.db;
    await db.execute(sql`insert into disaster_type (id, name_en, name_bn) values ('0190a000-0000-7000-8000-0000000000a1', 'Cyclone', 'ঘূর্ণিঝড়')`);
    await db.execute(sql`insert into app_user (user_id, full_name, mobile_number, password_hash, role, status)
                         values ('0190a000-0000-7000-8000-0000000000b1', 'Existing Observer', '01900000099', 'x', 'OBSERVER', 'active')`);
    expect(await schemaStatus(db)).toEqual({ upToDate: false, expected: '0008_sos_guest_media', pending: ['0006_sos_emergency', '0007_sos_public', '0008_sos_guest_media'] });

    await migrateFrom(MIGRATIONS_DIR);
    expect((await schemaStatus(db)).upToDate).toBe(true);
    expect((await query<{ n: number }>(db, sql`select count(*)::int as n from disaster_type`))[0]?.n).toBe(1);
    expect((await query<{ n: number }>(db, sql`select count(*)::int as n from app_user`))[0]?.n).toBe(1);

    const settings = await query(db, sql`select sos_enabled, public_sos_enabled, escalate_after_minutes, share_reporter_phone, max_open_per_reporter from emergency_setting`);
    expect(settings).toEqual([{ sos_enabled: true, public_sos_enabled: true, escalate_after_minutes: 10, share_reporter_phone: true, max_open_per_reporter: 3 }]);
    // Only one settings row can ever exist.
    await expect(db.execute(sql`insert into emergency_setting (id) values (2)`)).rejects.toThrow();
    for (const table of ['emergency', 'emergency_media', 'emergency_assignment', 'emergency_status_event', 'volunteer_availability']) {
      expect((await query<{ n: number }>(db, sql`select count(*)::int as n from ${sql.identifier(table)}`))[0]?.n).toBe(0);
    }
  });
});
