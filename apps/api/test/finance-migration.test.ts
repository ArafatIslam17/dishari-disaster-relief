import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, query, type DbHandle } from '../src/db/client.js';
import { MIGRATIONS_DIR } from '../src/db/migrate.js';
import { schemaStatus } from '../src/db/schema-status.js';

/**
 * Migration 0005 (finance ledger) applied on top of a database that already holds donations, the
 * way it will run on an existing deployment: migrate to 0004, add donations, then migrate to 0005.
 * Runs on in-memory PGlite so it never touches a real database.
 */
let handle: DbHandle;
let before: string;

async function migrateFrom(folder: string) {
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  await migrate(handle.db as unknown as Parameters<typeof migrate>[0], { migrationsFolder: folder });
}

beforeAll(async () => {
  // A copy of the migrations folder that stops at 0004 (the state before this change).
  before = mkdtempSync(join(tmpdir(), 'relief-mig-'));
  cpSync(MIGRATIONS_DIR, before, { recursive: true });
  const journalPath = join(before, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number; tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.idx <= 4);
  writeFileSync(journalPath, JSON.stringify(journal));
  handle = await openDatabase('pglite:memory');
  await migrateFrom(before);
});
afterAll(async () => {
  await handle?.close();
  rmSync(before, { recursive: true, force: true });
});

describe('Migration 0005: finance ledger on existing data', () => {
  it('backfills verified donations as unsettled, leaves the rest alone, and keeps every row', async () => {
    const db = handle.db;
    await db.execute(sql`insert into donation (donation_id, amount_bdt, transaction_id, status, completed_at) values
      ('0190a000-0000-7000-8000-000000000001', 1000, 'DSH-2026-AAAAAA', 'completed', now()),
      ('0190a000-0000-7000-8000-000000000002', 2500, 'DSH-2026-BBBBBB', 'completed', now()),
      ('0190a000-0000-7000-8000-000000000003', 700, 'DSH-2026-CCCCCC', 'pending', null),
      ('0190a000-0000-7000-8000-000000000004', 300, 'DSH-2026-DDDDDD', 'failed', null)`);

    // A database on 0004 (production before the finance release) reports 0005 and every later migration as pending.
    expect(await schemaStatus(db)).toEqual({ upToDate: false, expected: '0008_sos_guest_media', pending: ['0005_finance_ledger', '0006_sos_emergency', '0007_sos_public', '0008_sos_guest_media'] });
    await migrateFrom(MIGRATIONS_DIR);
    expect((await schemaStatus(db)).upToDate).toBe(true);

    const rows = await query<{ n: number }>(db, sql`select count(*)::int as n from donation`);
    expect(rows[0]?.n).toBe(4);
    const balances = await query<{ account: string; total: string }>(db, sql`select account, sum(amount_paisa)::text as total from ledger_entry group by account order by account`);
    expect(Object.fromEntries(balances.map((b) => [b.account, Number(b.total)]))).toEqual({ donations_received: -350_000, incoming_unsettled: 350_000 });
    const credited = await query<{ id: string }>(db, sql`select donation_id as id from ledger_txn where kind = 'donation_verified' order by donation_id`);
    expect(credited.map((c) => c.id)).toEqual(['0190a000-0000-7000-8000-000000000001', '0190a000-0000-7000-8000-000000000002']);
    // The widened status check accepts the new states; existing values are untouched.
    await db.execute(sql`update donation set status = 'refunded' where donation_id = '0190a000-0000-7000-8000-000000000001'`);
    await expect(db.execute(sql`update donation set status = 'bogus' where donation_id = '0190a000-0000-7000-8000-000000000002'`)).rejects.toThrow();
  });

  it('rejects an unbalanced ledger transaction and an overdrawn holding account', async () => {
    const db = handle.db;
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`insert into ledger_txn (ledger_txn_id, idempotency_key, kind) values ('0190a000-0000-7000-8000-0000000000a1', 'test:unbalanced', 'donation_settled')`);
        await tx.execute(sql`insert into ledger_entry (ledger_txn_id, account, amount_paisa) values ('0190a000-0000-7000-8000-0000000000a1', 'available', 100)`);
      }),
    ).rejects.toThrow();
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`insert into ledger_txn (ledger_txn_id, idempotency_key, kind) values ('0190a000-0000-7000-8000-0000000000a2', 'test:overdraw', 'withdrawal_reserved')`);
        await tx.execute(sql`insert into ledger_entry (ledger_txn_id, account, amount_paisa) values ('0190a000-0000-7000-8000-0000000000a2', 'available', -100), ('0190a000-0000-7000-8000-0000000000a2', 'reserved', 100)`);
      }),
    ).rejects.toThrow();
  });
});
