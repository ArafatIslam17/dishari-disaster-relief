import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { uuidv7 } from '@relief/shared';
import { query, type DbOrTx, type Tx } from '../db/client.js';
import { ledgerEntry, ledgerTxn, type LedgerAccount } from '../db/schema.js';

/**
 * Relief fund ledger: double-entry, append-only, idempotent.
 *
 * Accounts per fund scope (an operation, or null = the general relief fund):
 *   donations_received  source of donated money (negative balance = total verified donations)
 *   incoming_unsettled  verified by SSLCommerz, settlement to the bank not yet reconciled
 *   available           settled and free to withdraw
 *   reserved            held by withdrawal requests that are waiting or in flight
 *   paid_out            confirmed payouts (cumulative)
 *   refunded / reversed money returned to donors / charged back (cumulative)
 *   fees                provider fees reported on payouts (cumulative)
 *
 * Every posting is one ledger_txn whose lines sum to zero (a deferred trigger checks it at commit)
 * with a unique idempotency key, so a duplicate callback or a retried request never posts twice.
 * Holding accounts can never go negative (a second deferred trigger), and writers of one fund
 * serialise on an advisory lock, so two withdrawals cannot both spend the same taka.
 */
export type LedgerKind =
  | 'donation_verified'
  | 'donation_settled'
  | 'donation_refunded'
  | 'donation_reversed'
  | 'withdrawal_reserved'
  | 'withdrawal_released'
  | 'payout_succeeded'
  | 'payout_reversed';

export interface Posting {
  key: string;
  kind: LedgerKind;
  operationId: string | null;
  donationId?: string | null;
  withdrawalId?: string | null;
  settlementId?: string | null;
  actorUserId?: string | null;
  externalRef?: string | null;
  memo?: string | null;
  lines: [LedgerAccount, number][];
  at: Date;
}

/** Posts one balanced transaction. Returns false (and writes nothing) when the key was already used. */
export async function post(tx: DbOrTx, p: Posting): Promise<boolean> {
  const lines = p.lines.filter(([, amount]) => amount !== 0);
  if (lines.some(([, amount]) => !Number.isSafeInteger(amount))) throw new Error('ledger amounts must be whole paisa');
  if (lines.reduce((s, [, amount]) => s + amount, 0) !== 0) throw new Error(`unbalanced ledger posting ${p.key}`);
  const id = uuidv7(p.at.getTime());
  const inserted = await tx
    .insert(ledgerTxn)
    .values({
      id,
      idempotencyKey: p.key,
      kind: p.kind,
      operationId: p.operationId,
      donationId: p.donationId ?? null,
      withdrawalId: p.withdrawalId ?? null,
      settlementId: p.settlementId ?? null,
      actorUserId: p.actorUserId ?? null,
      externalRef: p.externalRef ?? null,
      memo: p.memo ?? null,
      createdAt: p.at,
    })
    .onConflictDoNothing({ target: ledgerTxn.idempotencyKey })
    .returning({ id: ledgerTxn.id });
  if (inserted.length === 0) return false;
  await tx.insert(ledgerEntry).values(lines.map(([account, amountPaisa]) => ({ txnId: id, operationId: p.operationId, account, amountPaisa, createdAt: p.at })));
  return true;
}

/** Serialises every balance-changing writer of one fund until the transaction ends. */
export async function lockFund(tx: Tx, operationId: string | null): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`fund:${operationId ?? 'general'}`}, 0))`);
}

/** Fund scope filter: one operation, the general fund (null), or every fund ('all'). */
export type FundScope = { kind: 'operation'; operationId: string } | { kind: 'general' } | { kind: 'all' };

export function scopeOperationId(scope: FundScope): string | null {
  if (scope.kind === 'all') throw new Error('scope "all" has no single fund');
  return scope.kind === 'operation' ? scope.operationId : null;
}

/** Drizzle condition on an operation_id column for a scope. */
export function scopeWhere(column: Parameters<typeof eq>[0], scope: FundScope): SQL | undefined {
  if (scope.kind === 'operation') return eq(column, scope.operationId);
  if (scope.kind === 'general') return isNull(column);
  return undefined;
}

export type Balances = Record<LedgerAccount, number>;

const ZERO: Balances = { donations_received: 0, incoming_unsettled: 0, available: 0, reserved: 0, paid_out: 0, refunded: 0, reversed: 0, fees: 0 };

export async function balances(db: DbOrTx, scope: FundScope): Promise<Balances> {
  const where = scope.kind === 'operation' ? sql`where operation_id = ${scope.operationId}` : scope.kind === 'general' ? sql`where operation_id is null` : sql``;
  const rows = await query<{ account: LedgerAccount; total: string }>(
    db,
    sql`select account, coalesce(sum(amount_paisa), 0)::bigint::text as total from ledger_entry ${where} group by account`,
  );
  const out = { ...ZERO };
  for (const r of rows) out[r.account] = Number(r.total);
  return out;
}

/** Credits a donation SSLCommerz confirmed. Safe to call any number of times. */
export function creditVerifiedDonation(tx: DbOrTx, d: { id: string; operationId: string | null; amountBdt: number }, valId: string | null, at: Date): Promise<boolean> {
  const paisa = d.amountBdt * 100;
  return post(tx, {
    key: `donation:${d.id}:verified`,
    kind: 'donation_verified',
    operationId: d.operationId,
    donationId: d.id,
    externalRef: valId,
    memo: 'Payment verified by the SSLCommerz validation API',
    lines: [
      ['donations_received', -paisa],
      ['incoming_unsettled', paisa],
    ],
    at,
  });
}

/** Whether this donation's verified credit has been settled (moved to available). */
export async function isSettled(db: DbOrTx, donationId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: ledgerTxn.id })
    .from(ledgerTxn)
    .where(and(eq(ledgerTxn.donationId, donationId), eq(ledgerTxn.kind, 'donation_settled')));
  return !!row;
}

/** Whole taka or taka.paisa ("1500", "1500.5", "1500.50") to paisa, exactly; null when malformed. */
export function parseTakaToPaisa(input: string | number): number | null {
  const s = typeof input === 'number' ? (Number.isFinite(input) ? input.toFixed(2) : '') : input.trim();
  const m = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const paisa = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
  return Number.isSafeInteger(paisa) ? paisa : null;
}
