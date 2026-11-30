import { stringify } from 'csv-stringify/sync';
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { uuidSchema, uuidv7 } from '@relief/shared';
import { z } from 'zod';
import { authOf, operationAccess, requireAuth } from '../auth/guard.js';
import type { AppContext, AuthInfo } from '../context.js';
import type { DbOrTx, Tx } from '../db/client.js';
import {
  appUser,
  donation,
  ledgerEntry,
  ledgerTxn,
  operation,
  payoutAttempt,
  payoutDestination,
  settlementBatch,
  withdrawalEvent,
  withdrawalRequest,
  type WithdrawalStatus,
} from '../db/schema.js';
import { audit, type Actor } from '../lib/audit.js';
import { AppError, badRequest, conflictError, forbidden, notFound } from '../lib/errors.js';
import { balances, lockFund, parseTakaToPaisa, post, scopeOperationId, scopeWhere, type FundScope } from '../services/ledger.js';
import { railOf, type PayoutProvider } from '../services/payouts.js';

/**
 * Relief fund financial management: incoming donations, settlement, payouts.
 *
 * Who may do what (enforced here, server-side; the UI only mirrors it):
 *   OPERATION_ADMINISTRATOR  read the funds of operations they administer; add payout destinations;
 *                            request withdrawals; approve, reject or execute a teammate's request.
 *   SYSTEM_ADMINISTRATOR     read every fund; record settlements, refunds and chargebacks; verify
 *                            destinations; approve (never their own) requests; reconcile payouts;
 *                            request withdrawals from the general fund, which no operation owns.
 *   GROUP_COORDINATOR        read-only summaries and the donation ledger of operations their
 *                            organisation is an approved member of. No payout data, no gateway ids.
 *   FIELD_VOLUNTEER, OBSERVER  no access (the public fund summary stays at /api/donations/summary).
 *
 * The creator of a request or destination never approves or verifies it (maker-checker, also a
 * database CHECK). Balances come from the ledger (services/ledger.ts), never from donation sums.
 */
type Capability = 'read' | 'manage';

interface ScopeAccess {
  scope: FundScope;
  role: AuthInfo['role'];
  /** May see payout destinations, withdrawals and gateway references. */
  payouts: boolean;
}

const scopeParam = z.union([uuidSchema, z.literal('general'), z.literal('all')]);

async function fundAccess(ctx: AppContext, auth: AuthInfo, raw: unknown, capability: Capability): Promise<ScopeAccess> {
  if (auth.role === 'FIELD_VOLUNTEER' || auth.role === 'OBSERVER') throw forbidden('finance_not_allowed');
  const parsed = scopeParam.safeParse(raw ?? (auth.role === 'SYSTEM_ADMINISTRATOR' ? 'all' : undefined));
  if (!parsed.success) throw badRequest('scope_required');
  const value = parsed.data;
  if (auth.role === 'SYSTEM_ADMINISTRATOR') {
    if (value !== 'all' && value !== 'general') await operationAccess(ctx, auth, value);
    const scope: FundScope = value === 'all' ? { kind: 'all' } : value === 'general' ? { kind: 'general' } : { kind: 'operation', operationId: value };
    return { scope, role: auth.role, payouts: true };
  }
  if (value === 'all' || value === 'general') throw forbidden('finance_scope_not_allowed');
  const access = await operationAccess(ctx, auth, value);
  if (auth.role === 'OPERATION_ADMINISTRATOR' && access.relation === 'admin') return { scope: { kind: 'operation', operationId: value }, role: auth.role, payouts: true };
  if (auth.role === 'GROUP_COORDINATOR' && access.relation === 'member') {
    if (capability === 'manage') throw forbidden('finance_read_only');
    return { scope: { kind: 'operation', operationId: value }, role: auth.role, payouts: false };
  }
  throw forbidden('finance_not_allowed');
}

const scopeOfRow = (operationId: string | null): string => operationId ?? 'general';
const actorOf = (auth: AuthInfo): Actor => ({ userId: auth.userId, organisationId: auth.organisationId, deviceId: auth.deviceId });

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}

/** "•••• 1234": account numbers are never returned whole. */
export const maskAccount = (last4: string) => `•••• ${last4}`;

/** Account numbers at rest: AES-256-GCM under DATA_MASTER_KEY (the same envelope as operation keys). */
const encryptAccount = (ctx: AppContext, number: string) => ctx.crypto.wrap(Buffer.from(number, 'utf8'));
const decryptAccount = (ctx: AppContext, enc: string) => ctx.crypto.unwrap(enc).toString('utf8');

// ---------- incoming transactions ----------
const SORTS = { date: donation.createdAt, amount: donation.amountBdt, status: donation.status } as const;

const ledgerQuery = z.object({
  scope: scopeParam.optional(),
  q: z.string().trim().max(80).optional(),
  status: z.enum(['pending', 'completed', 'failed', 'cancelled', 'refunded', 'reversed']).optional(),
  settlement: z.enum(['settled', 'unsettled']).optional(),
  channel: z.enum(['bkash', 'nagad', 'rocket', 'visa', 'mastercard', 'other']).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  sort: z.enum(['date', 'amount', 'status']).default('date'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).default(20),
});
type LedgerQuery = z.infer<typeof ledgerQuery>;

function ledgerWhere(scope: FundScope, q: LedgerQuery): SQL | undefined {
  const parts: (SQL | undefined)[] = [scopeWhere(donation.operationId, scope)];
  if (q.status) parts.push(eq(donation.status, q.status));
  if (q.settlement === 'settled') parts.push(isNotNull(donation.settledAt));
  if (q.settlement === 'unsettled') parts.push(and(eq(donation.status, 'completed'), isNull(donation.settledAt)));
  if (q.channel === 'other') parts.push(and(eq(donation.status, 'completed'), isNull(donation.paymentMethod)));
  else if (q.channel) parts.push(eq(donation.paymentMethod, q.channel));
  if (q.from) parts.push(gte(donation.createdAt, new Date(`${q.from}T00:00:00Z`)));
  if (q.to) parts.push(lt(donation.createdAt, new Date(Date.parse(`${q.to}T00:00:00Z`) + 86_400_000)));
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, '\\$&')}%`;
    // Anonymous donors are never searchable by name.
    parts.push(or(ilike(donation.transactionId, like), ilike(donation.gatewayValId, like), and(eq(donation.isAnonymous, false), ilike(donation.donorName, like))));
  }
  const defined = parts.filter((p): p is SQL => !!p);
  return defined.length ? and(...defined) : undefined;
}

type DonationRow = typeof donation.$inferSelect;

/** One ledger row as a stakeholder may see it: never phone or e-mail; gateway ids only with payout access. */
function txnView(d: DonationRow, operationName: string | null, access: ScopeAccess) {
  const anonymous = d.isAnonymous || !d.donorName;
  const paid = d.status === 'completed' || d.status === 'refunded' || d.status === 'reversed';
  return {
    id: d.id,
    transactionId: d.transactionId,
    valId: access.payouts ? d.gatewayValId : null,
    bankTranId: access.payouts ? d.gatewayBankTranId : null,
    donorName: anonymous ? null : d.donorName,
    isAnonymous: anonymous,
    amountPaisa: d.amountBdt * 100,
    paymentMethod: d.paymentMethod,
    paymentChannel: d.gatewayCardType,
    status: d.status,
    settlement: paid ? (d.settledAt ? 'settled' : 'unsettled') : 'not_applicable',
    operationId: d.operationId,
    operationName,
    createdAt: d.createdAt.toISOString(),
    completedAt: d.completedAt?.toISOString() ?? null,
    settledAt: d.settledAt?.toISOString() ?? null,
    reversedAt: d.reversedAt?.toISOString() ?? null,
    reversalRef: access.payouts ? d.reversalRef : null,
  };
}

// ---------- payout destinations ----------
const destinationFields = {
  label: z.string().trim().min(2).max(80),
  accountHolder: z.string().trim().min(2).max(100),
  accountNumber: z.string().trim().min(6).max(40),
  bankName: z.string().trim().min(2).max(100).nullish(),
  branch: z.string().trim().max(100).nullish(),
  routingNumber: z
    .string()
    .trim()
    .regex(/^\d{9}$/, 'routing_number')
    .nullish(),
  accountType: z.enum(['savings', 'current', 'personal', 'agent', 'merchant']).nullish(),
  mfsProvider: z.enum(['bkash', 'nagad', 'rocket']).nullish(),
};
const destinationBody = z
  .object({ scope: z.union([uuidSchema, z.literal('general')]), kind: z.enum(['own_bank', 'other_bank', 'mfs']), ...destinationFields })
  .strict();
const destinationPatch = z.object(destinationFields).partial().strict();

export function normaliseAccountNumber(kind: string, raw: string): string {
  const compact = raw.replace(/[\s-]/g, '');
  if (kind === 'mfs') {
    // MFS wallets are mobile numbers; Rocket adds a check digit (12 digits).
    if (!/^01[3-9]\d{8}\d?$/.test(compact)) throw badRequest('invalid_wallet_number');
    return compact;
  }
  if (!/^[0-9A-Za-z]{6,34}$/.test(compact)) throw badRequest('invalid_account_number');
  return compact.toUpperCase();
}

type DestinationRow = typeof payoutDestination.$inferSelect;

function destinationView(d: DestinationRow, ctx: AppContext) {
  const rail = railOf(d.kind, d.mfsProvider);
  return {
    id: d.id,
    operationId: d.operationId,
    kind: d.kind,
    label: d.label,
    accountHolder: d.accountHolder,
    accountMasked: maskAccount(d.accountLast4),
    bankName: d.bankName,
    branch: d.branch,
    routingNumber: d.routingNumber,
    accountType: d.accountType,
    mfsProvider: d.mfsProvider,
    rail,
    railState: ctx.payouts.rails().find((r) => r.rail === rail)?.state ?? 'not_configured',
    verificationStatus: d.verificationStatus,
    status: d.status,
    createdBy: d.createdBy,
    verifiedBy: d.verifiedBy,
    verifiedAt: d.verifiedAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

// ---------- withdrawals ----------
/** Allowed status changes; anything else is refused with 409 invalid_transition. */
const TRANSITIONS: Record<WithdrawalStatus, readonly WithdrawalStatus[]> = {
  draft: ['pending_approval', 'approved', 'cancelled'],
  pending_approval: ['approved', 'rejected', 'cancelled'],
  approved: ['processing', 'cancelled'],
  processing: ['pending_confirmation', 'failed', 'successful'],
  pending_confirmation: ['successful', 'failed'],
  successful: ['reversed'],
  failed: [],
  rejected: [],
  cancelled: [],
  reversed: [],
};
/** States in which the amount is held in "reserved". */
const RESERVED_STATES: readonly WithdrawalStatus[] = ['pending_approval', 'approved', 'processing', 'pending_confirmation'];

export function canTransition(from: WithdrawalStatus, to: WithdrawalStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

const withdrawalBody = z
  .object({
    scope: z.union([uuidSchema, z.literal('general')]),
    destinationId: uuidSchema,
    amount: z.union([z.string().trim().max(16), z.number()]),
    purpose: z.string().trim().min(3).max(200),
    referenceNote: z.string().trim().max(200).nullish(),
    idempotencyKey: z.string().trim().min(8).max(64),
    submit: z.boolean().default(true),
  })
  .strict();

type WithdrawalRow = typeof withdrawalRequest.$inferSelect;

async function loadWithdrawal(db: DbOrTx, id: string): Promise<WithdrawalRow> {
  const [w] = await db.select().from(withdrawalRequest).where(eq(withdrawalRequest.id, id));
  if (!w) throw notFound('withdrawal_not_found');
  return w;
}

/**
 * Moves a withdrawal to `to` when that is an allowed step and nobody changed it meanwhile
 * (compare-and-set on the status), and records the event.
 */
async function transition(
  tx: Tx,
  w: WithdrawalRow,
  to: WithdrawalStatus,
  actorUserId: string | null,
  note: string | null,
  patch: Partial<typeof withdrawalRequest.$inferInsert>,
  at: Date,
): Promise<WithdrawalRow> {
  const from = w.status as WithdrawalStatus;
  if (!canTransition(from, to)) throw conflictError('invalid_transition', { from, to });
  const [row] = await tx
    .update(withdrawalRequest)
    .set({ ...patch, status: to, updatedAt: at })
    .where(and(eq(withdrawalRequest.id, w.id), eq(withdrawalRequest.status, from)))
    .returning();
  if (!row) throw conflictError('withdrawal_changed');
  await tx.insert(withdrawalEvent).values({ withdrawalId: w.id, fromStatus: from, toStatus: to, actorUserId, note: note?.slice(0, 200) ?? null, createdAt: at });
  return row;
}

const fundOf = (operationId: string | null): FundScope => (operationId ? { kind: 'operation', operationId } : { kind: 'general' });

/** Holds the amount for a request (available → reserved); refused when the fund cannot cover it. */
async function reserve(tx: Tx, w: WithdrawalRow, actorUserId: string, at: Date): Promise<void> {
  await lockFund(tx, w.operationId);
  const b = await balances(tx, fundOf(w.operationId));
  if (w.amountPaisa > b.available) throw conflictError('insufficient_funds', { availablePaisa: b.available });
  await post(tx, {
    key: `withdrawal:${w.id}:reserve`,
    kind: 'withdrawal_reserved',
    operationId: w.operationId,
    withdrawalId: w.id,
    actorUserId,
    lines: [
      ['available', -w.amountPaisa],
      ['reserved', w.amountPaisa],
    ],
    at,
  });
}

/** Gives a held amount back (reserved → available) after a rejection, cancellation or failure. Once per request. */
async function release(tx: Tx, w: WithdrawalRow, actorUserId: string | null, reason: string, at: Date): Promise<void> {
  await lockFund(tx, w.operationId);
  const [held] = await tx
    .select({ id: ledgerTxn.id })
    .from(ledgerTxn)
    .where(and(eq(ledgerTxn.withdrawalId, w.id), eq(ledgerTxn.kind, 'withdrawal_reserved')));
  if (!held) return;
  await post(tx, {
    key: `withdrawal:${w.id}:release`,
    kind: 'withdrawal_released',
    operationId: w.operationId,
    withdrawalId: w.id,
    actorUserId,
    memo: reason.slice(0, 200),
    lines: [
      ['reserved', -w.amountPaisa],
      ['available', w.amountPaisa],
    ],
    at,
  });
}

/** Confirmed payout (reserved → paid_out): only from a provider's status or an authorised reconciliation. */
async function recordPayout(tx: Tx, w: WithdrawalRow, actorUserId: string | null, ref: string | null, at: Date): Promise<void> {
  await lockFund(tx, w.operationId);
  await post(tx, {
    key: `withdrawal:${w.id}:paid`,
    kind: 'payout_succeeded',
    operationId: w.operationId,
    withdrawalId: w.id,
    actorUserId,
    externalRef: ref,
    lines: [
      ['reserved', -w.amountPaisa],
      ['paid_out', w.amountPaisa],
    ],
    at,
  });
}

const WITHDRAWAL_STATUS_ENUM = z.enum(['draft', 'pending_approval', 'approved', 'processing', 'pending_confirmation', 'successful', 'failed', 'rejected', 'cancelled', 'reversed']);

export async function financeRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;
  const staff = requireAuth(ctx, 'OPERATION_ADMINISTRATOR', 'SYSTEM_ADMINISTRATOR', 'GROUP_COORDINATOR');
  const managers = requireAuth(ctx, 'OPERATION_ADMINISTRATOR', 'SYSTEM_ADMINISTRATOR');
  const sysadmin = requireAuth(ctx, 'SYSTEM_ADMINISTRATOR');
  const writeLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };
  const threshold = () => ctx.config.FINANCE_APPROVAL_THRESHOLD_BDT * 100;
  const scopeOf = (request: FastifyRequest) => (request.query as Record<string, unknown> | undefined)?.scope;

  // ---------- overview ----------
  app.get('/api/finance/overview', { preHandler: staff }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authOf(request);
    const access = await fundAccess(ctx, auth, scopeOf(request), 'read');
    const b = await balances(ctx.db, access.scope);
    const byStatus = await ctx.db
      .select({ status: donation.status, count: sql<number>`count(*)::int`, paisa: sql<string>`(coalesce(sum(${donation.amountBdt}), 0) * 100)::bigint::text` })
      .from(donation)
      .where(scopeWhere(donation.operationId, access.scope))
      .groupBy(donation.status);
    const st = (s: string) => byStatus.find((r) => r.status === s);
    let pendingWithdrawals = 0;
    if (access.payouts) {
      const [row] = await ctx.db
        .select({ n: sql<number>`count(*)::int` })
        .from(withdrawalRequest)
        .where(and(scopeWhere(withdrawalRequest.operationId, access.scope), inArray(withdrawalRequest.status, [...RESERVED_STATES])));
      pendingWithdrawals = row?.n ?? 0;
    }
    const isOpAdmin = auth.role === 'OPERATION_ADMINISTRATOR';
    const isSys = auth.role === 'SYSTEM_ADMINISTRATOR';
    return {
      scope: access.scope.kind === 'operation' ? access.scope.operationId : access.scope.kind,
      currency: 'BDT',
      balances: {
        /** Verified by the gateway, all time (refunds and chargebacks not deducted). */
        receivedPaisa: -b.donations_received,
        /** Verified, but the gateway's settlement is not reconciled yet: never withdrawable. */
        unsettledPaisa: b.incoming_unsettled,
        availablePaisa: b.available,
        reservedPaisa: b.reserved,
        withdrawnPaisa: b.paid_out,
        refundedPaisa: b.refunded,
        reversedPaisa: b.reversed,
        feesPaisa: b.fees,
        settledPaisa: b.available + b.reserved + b.paid_out + b.fees,
      },
      payments: {
        completed: st('completed')?.count ?? 0,
        pending: st('pending')?.count ?? 0,
        pendingPaisa: Number(st('pending')?.paisa ?? 0),
        failed: (st('failed')?.count ?? 0) + (st('cancelled')?.count ?? 0),
        failedPaisa: Number(st('failed')?.paisa ?? 0) + Number(st('cancelled')?.paisa ?? 0),
        refunded: st('refunded')?.count ?? 0,
        reversed: st('reversed')?.count ?? 0,
      },
      pendingWithdrawals,
      policy: { approvalThresholdPaisa: threshold(), maxWithdrawalPaisa: ctx.config.FINANCE_MAX_WITHDRAWAL_BDT * 100 },
      gateway: ctx.payments ? { live: ctx.payments.live } : null,
      rails: access.payouts ? ctx.payouts.rails() : [],
      can: {
        viewPayouts: access.payouts,
        requestWithdrawal: (isOpAdmin && access.scope.kind === 'operation') || (isSys && access.scope.kind === 'general'),
        approve: isOpAdmin || isSys,
        manageDestinations: (isOpAdmin && access.scope.kind === 'operation') || (isSys && access.scope.kind !== 'all'),
        verifyDestinations: isOpAdmin || isSys,
        recordSettlement: isSys && access.scope.kind !== 'all',
        reconcile: isSys,
      },
    };
  });

  // ---------- incoming transactions ----------
  async function ledgerPage(request: FastifyRequest, exportAll = false) {
    const auth = authOf(request);
    const q = ledgerQuery.parse(request.query);
    const access = await fundAccess(ctx, auth, q.scope, 'read');
    const where = ledgerWhere(access.scope, q);
    const order = q.order === 'asc' ? asc(SORTS[q.sort]) : desc(SORTS[q.sort]);
    const rows = await ctx.db
      .select({ d: donation, operationName: operation.name })
      .from(donation)
      .leftJoin(operation, eq(operation.id, donation.operationId))
      .where(where)
      .orderBy(order, desc(donation.id))
      .limit(exportAll ? 10_000 : q.pageSize)
      .offset(exportAll ? 0 : (q.page - 1) * q.pageSize);
    const [count] = await ctx.db
      .select({ n: sql<number>`count(*)::int`, paisa: sql<string>`(coalesce(sum(${donation.amountBdt}), 0) * 100)::bigint::text` })
      .from(donation)
      .where(where);
    return { auth, access, q, rows: rows.map((r) => txnView(r.d, r.operationName, access)), total: count?.n ?? 0, totalPaisa: Number(count?.paisa ?? 0) };
  }

  app.get('/api/finance/transactions', { preHandler: staff }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { q, rows, total, totalPaisa } = await ledgerPage(request);
    return { transactions: rows, total, totalPaisa, page: q.page, pageSize: q.pageSize };
  });

  app.get('/api/finance/transactions.csv', { preHandler: staff, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { auth, rows, access } = await ledgerPage(request, true);
    const csv = stringify(
      rows.map((r) => ({
        transaction_id: r.transactionId,
        val_id: r.valId ?? '',
        donor: r.donorName ?? 'Anonymous',
        amount_bdt: (r.amountPaisa / 100).toFixed(2),
        channel: r.paymentMethod ?? r.paymentChannel ?? '',
        status: r.status,
        settlement: r.settlement,
        operation: r.operationName ?? 'General relief fund',
        created_at: r.createdAt,
        completed_at: r.completedAt ?? '',
        settled_at: r.settledAt ?? '',
      })),
      { header: true },
    );
    await audit(ctx.db, ctx.crypto, actorOf(auth), {
      action: 'finance.ledger_exported',
      operationId: access.scope.kind === 'operation' ? access.scope.operationId : null,
      details: { rows: rows.length },
    });
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="dishari-relief-fund-transactions.csv"')
      .header('cache-control', 'no-store');
    return `\uFEFF${csv}`;
  });

  app.get('/api/finance/transactions/:id', { preHandler: staff }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authOf(request);
    const { id } = z.object({ id: uuidSchema }).parse(request.params);
    const [row] = await ctx.db
      .select({ d: donation, operationName: operation.name })
      .from(donation)
      .leftJoin(operation, eq(operation.id, donation.operationId))
      .where(eq(donation.id, id));
    if (!row) throw notFound('donation_not_found');
    const access = await fundAccess(ctx, auth, scopeOfRow(row.d.operationId), 'read');
    const lines = await ctx.db
      .select({ kind: ledgerTxn.kind, at: ledgerTxn.createdAt, account: ledgerEntry.account, amountPaisa: ledgerEntry.amountPaisa, ref: ledgerTxn.externalRef })
      .from(ledgerTxn)
      .innerJoin(ledgerEntry, eq(ledgerEntry.txnId, ledgerTxn.id))
      .where(eq(ledgerTxn.donationId, id))
      .orderBy(asc(ledgerEntry.id));
    return {
      transaction: txnView(row.d, row.operationName, access),
      ledger: lines.map((l) => ({ kind: l.kind, at: l.at.toISOString(), account: l.account, amountPaisa: l.amountPaisa, ref: access.payouts ? l.ref : null })),
    };
  });

  // ---------- settlement: a System Administrator records the gateway's settlement report ----------
  app.post('/api/finance/settlements', { preHandler: sysadmin, config: writeLimit }, async (request, reply) => {
    const auth = authOf(request);
    const body = z
      .object({
        scope: z.union([uuidSchema, z.literal('general')]),
        reference: z.string().trim().min(3).max(80),
        settledOn: z.iso.date(),
        donationIds: z.array(uuidSchema).min(1).max(500),
      })
      .strict()
      .parse(request.body);
    const access = await fundAccess(ctx, auth, body.scope, 'manage');
    const operationId = scopeOperationId(access.scope);
    const now = ctx.now();
    const id = uuidv7(now.getTime());
    const result = await ctx.db
      .transaction(async (tx) => {
        await lockFund(tx, operationId);
        const ids = [...new Set(body.donationIds)];
        const rows = await tx
          .select()
          .from(donation)
          .where(and(inArray(donation.id, ids), scopeWhere(donation.operationId, access.scope)))
          .for('update');
        if (rows.length !== ids.length) throw badRequest('donation_out_of_scope');
        const bad = rows.find((d) => d.status !== 'completed' || d.settledAt);
        if (bad) throw conflictError('donation_not_settleable', { transactionId: bad.transactionId, status: bad.status, settled: !!bad.settledAt });
        const total = rows.reduce((s, d) => s + d.amountBdt * 100, 0);
        await tx.insert(settlementBatch).values({ id, operationId, reference: body.reference, settledOn: body.settledOn, donationCount: rows.length, totalPaisa: total, recordedBy: auth.userId, createdAt: now });
        for (const d of rows) {
          const paisa = d.amountBdt * 100;
          await post(tx, {
            key: `donation:${d.id}:settled`,
            kind: 'donation_settled',
            operationId,
            donationId: d.id,
            settlementId: id,
            actorUserId: auth.userId,
            externalRef: body.reference,
            lines: [
              ['incoming_unsettled', -paisa],
              ['available', paisa],
            ],
            at: now,
          });
        }
        await tx.update(donation).set({ settlementId: id, settledAt: now }).where(inArray(donation.id, ids));
        await audit(tx, ctx.crypto, actorOf(auth), {
          action: 'finance.settlement_recorded',
          entityType: 'settlement',
          entityId: id,
          operationId,
          details: { reference: body.reference, count: rows.length, totalPaisa: total, settledOn: body.settledOn },
        });
        return { count: rows.length, totalPaisa: total };
      })
      .catch((err: unknown) => {
        if (pgCode(err) === '23505') throw conflictError('settlement_reference_exists');
        throw err;
      });
    return reply.status(201).send({ id, ...result });
  });

  app.get('/api/finance/settlements', { preHandler: managers }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authOf(request);
    const access = await fundAccess(ctx, auth, scopeOf(request), 'read');
    const rows = await ctx.db
      .select({ s: settlementBatch, by: appUser.fullName })
      .from(settlementBatch)
      .leftJoin(appUser, eq(appUser.id, settlementBatch.recordedBy))
      .where(scopeWhere(settlementBatch.operationId, access.scope))
      .orderBy(desc(settlementBatch.createdAt))
      .limit(100);
    return {
      settlements: rows.map(({ s, by }) => ({
        id: s.id,
        operationId: s.operationId,
        reference: s.reference,
        settledOn: s.settledOn,
        donationCount: s.donationCount,
        totalPaisa: s.totalPaisa,
        recordedBy: by,
        createdAt: s.createdAt.toISOString(),
      })),
    };
  });

  // ---------- refunds and chargebacks: a System Administrator records what the gateway did ----------
  app.post('/api/finance/donations/:id/reversal', { preHandler: sysadmin, config: writeLimit }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: uuidSchema }).parse(request.params);
    const body = z
      .object({ kind: z.enum(['refund', 'chargeback']), reference: z.string().trim().min(3).max(80), note: z.string().trim().max(200).nullish() })
      .strict()
      .parse(request.body);
    const now = ctx.now();
    return ctx.db.transaction(async (tx) => {
      const [d] = await tx.select().from(donation).where(eq(donation.id, id)).for('update');
      if (!d) throw notFound('donation_not_found');
      if (d.status !== 'completed') throw conflictError('donation_not_reversible', { status: d.status });
      await lockFund(tx, d.operationId);
      const paisa = d.amountBdt * 100;
      const from = d.settledAt ? 'available' : 'incoming_unsettled';
      const b = await balances(tx, fundOf(d.operationId));
      if (b[from] < paisa) throw conflictError('insufficient_funds_for_reversal', { availablePaisa: b[from] });
      const target = body.kind === 'refund' ? 'refunded' : 'reversed';
      await post(tx, {
        key: `donation:${d.id}:${target}`,
        kind: body.kind === 'refund' ? 'donation_refunded' : 'donation_reversed',
        operationId: d.operationId,
        donationId: d.id,
        actorUserId: auth.userId,
        externalRef: body.reference,
        memo: body.note ?? null,
        lines: [
          [from, -paisa],
          [target, paisa],
        ],
        at: now,
      });
      await tx.update(donation).set({ status: target, reversalRef: body.reference, reversedAt: now }).where(eq(donation.id, d.id));
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: `finance.donation_${target}`,
        entityType: 'donation',
        entityId: d.id,
        operationId: d.operationId,
        details: { reference: body.reference, amountPaisa: paisa, from },
      });
      return { id: d.id, status: target };
    });
  });

  // ---------- payout destinations ----------
  const loadDestination = async (db: DbOrTx, id: string) => {
    const [d] = await db.select().from(payoutDestination).where(eq(payoutDestination.id, id));
    if (!d) throw notFound('destination_not_found');
    return d;
  };

  app.get('/api/finance/destinations', { preHandler: managers }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authOf(request);
    const access = await fundAccess(ctx, auth, scopeOf(request), 'read');
    const rows = await ctx.db
      .select()
      .from(payoutDestination)
      .where(scopeWhere(payoutDestination.operationId, access.scope))
      .orderBy(asc(payoutDestination.status), desc(payoutDestination.createdAt));
    return { destinations: rows.map((d) => destinationView(d, ctx)), rails: ctx.payouts.rails() };
  });

  app.post('/api/finance/destinations', { preHandler: managers, config: writeLimit }, async (request, reply) => {
    const auth = authOf(request);
    const body = destinationBody.parse(request.body);
    const access = await fundAccess(ctx, auth, body.scope, 'manage');
    if (body.kind === 'mfs' && !body.mfsProvider) throw badRequest('mfs_provider_required');
    if (body.kind !== 'mfs' && !body.bankName) throw badRequest('bank_name_required');
    const number = normaliseAccountNumber(body.kind, body.accountNumber);
    const now = ctx.now();
    const id = uuidv7(now.getTime());
    const operationId = scopeOperationId(access.scope);
    const bank = body.kind !== 'mfs';
    await ctx.db.transaction(async (tx) => {
      await tx.insert(payoutDestination).values({
        id,
        operationId,
        kind: body.kind,
        label: body.label,
        accountHolder: body.accountHolder,
        accountNumberEnc: encryptAccount(ctx, number),
        accountLast4: number.slice(-4),
        bankName: bank ? (body.bankName ?? null) : null,
        branch: bank ? (body.branch ?? null) : null,
        routingNumber: bank ? (body.routingNumber ?? null) : null,
        accountType: body.accountType ?? null,
        mfsProvider: bank ? null : (body.mfsProvider ?? null),
        createdBy: auth.userId,
        createdAt: now,
        updatedAt: now,
      });
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'finance.destination_added',
        entityType: 'payout_destination',
        entityId: id,
        operationId,
        // Hashed, never stored raw in the audit trail.
        changes: { accountNumber: number },
        details: { kind: body.kind, last4: number.slice(-4), mfsProvider: body.mfsProvider ?? null },
      });
    });
    return reply.status(201).send({ destination: destinationView(await loadDestination(ctx.db, id), ctx) });
  });

  app.patch('/api/finance/destinations/:id', { preHandler: managers, config: writeLimit }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: uuidSchema }).parse(request.params);
    const body = destinationPatch.parse(request.body);
    const d = await loadDestination(ctx.db, id);
    await fundAccess(ctx, auth, scopeOfRow(d.operationId), 'manage');
    if (d.status !== 'active') throw conflictError('destination_disabled');
    const number = body.accountNumber ? normaliseAccountNumber(d.kind, body.accountNumber) : null;
    // Any change to where the money goes needs a fresh verification by someone else; the editor
    // becomes the destination's maker.
    const sensitive = number !== null || body.accountHolder !== undefined || body.bankName !== undefined || body.routingNumber !== undefined || body.mfsProvider !== undefined;
    const bank = d.kind !== 'mfs';
    await ctx.db.transaction(async (tx) => {
      await tx
        .update(payoutDestination)
        .set({
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.accountHolder !== undefined ? { accountHolder: body.accountHolder } : {}),
          ...(number ? { accountNumberEnc: encryptAccount(ctx, number), accountLast4: number.slice(-4) } : {}),
          ...(bank && body.bankName ? { bankName: body.bankName } : {}),
          ...(bank && body.branch !== undefined ? { branch: body.branch ?? null } : {}),
          ...(bank && body.routingNumber !== undefined ? { routingNumber: body.routingNumber ?? null } : {}),
          ...(body.accountType !== undefined ? { accountType: body.accountType ?? null } : {}),
          ...(!bank && body.mfsProvider ? { mfsProvider: body.mfsProvider } : {}),
          ...(sensitive ? { verificationStatus: 'unverified', verifiedBy: null, verifiedAt: null, createdBy: auth.userId } : {}),
          updatedAt: ctx.now(),
        })
        .where(eq(payoutDestination.id, id));
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'finance.destination_updated',
        entityType: 'payout_destination',
        entityId: id,
        operationId: d.operationId,
        changes: Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)),
        details: { reverify: sensitive },
      });
    });
    return { destination: destinationView(await loadDestination(ctx.db, id), ctx) };
  });

  app.post('/api/finance/destinations/:id/verify', { preHandler: managers, config: writeLimit }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: uuidSchema }).parse(request.params);
    const { decision } = z.object({ decision: z.enum(['verified', 'rejected']) }).strict().parse(request.body);
    const d = await loadDestination(ctx.db, id);
    await fundAccess(ctx, auth, scopeOfRow(d.operationId), 'manage');
    if (d.createdBy === auth.userId) throw forbidden('maker_checker_violation');
    if (d.status !== 'active') throw conflictError('destination_disabled');
    const now = ctx.now();
    await ctx.db.transaction(async (tx) => {
      await tx.update(payoutDestination).set({ verificationStatus: decision, verifiedBy: auth.userId, verifiedAt: now, updatedAt: now }).where(eq(payoutDestination.id, id));
      await audit(tx, ctx.crypto, actorOf(auth), { action: `finance.destination_${decision}`, entityType: 'payout_destination', entityId: id, operationId: d.operationId });
    });
    return { destination: destinationView(await loadDestination(ctx.db, id), ctx) };
  });

  app.post('/api/finance/destinations/:id/disable', { preHandler: managers, config: writeLimit }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: uuidSchema }).parse(request.params);
    const d = await loadDestination(ctx.db, id);
    await fundAccess(ctx, auth, scopeOfRow(d.operationId), 'manage');
    const [inFlight] = await ctx.db
      .select({ id: withdrawalRequest.id })
      .from(withdrawalRequest)
      .where(and(eq(withdrawalRequest.destinationId, id), inArray(withdrawalRequest.status, ['draft', ...RESERVED_STATES])))
      .limit(1);
    if (inFlight) throw conflictError('destination_in_use');
    await ctx.db.transaction(async (tx) => {
      await tx.update(payoutDestination).set({ status: 'disabled', updatedAt: ctx.now() }).where(eq(payoutDestination.id, id));
      await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.destination_disabled', entityType: 'payout_destination', entityId: id, operationId: d.operationId });
    });
    return { destination: destinationView(await loadDestination(ctx.db, id), ctx) };
  });

  // ---------- withdrawals ----------
  async function withdrawalView(db: DbOrTx, w: WithdrawalRow, withHistory = false) {
    const [dest] = await db.select().from(payoutDestination).where(eq(payoutDestination.id, w.destinationId));
    const people = [w.createdBy, w.approvedBy, w.rejectedBy, w.executedBy].filter((x): x is string => !!x);
    const names = new Map<string, string>();
    if (people.length) for (const u of await db.select({ id: appUser.id, name: appUser.fullName }).from(appUser).where(inArray(appUser.id, people))) names.set(u.id, u.name);
    const person = (id: string | null) => (id ? { id, name: names.get(id) ?? null } : null);
    const base = {
      id: w.id,
      operationId: w.operationId,
      amountPaisa: w.amountPaisa,
      feePaisa: w.feePaisa,
      purpose: w.purpose,
      referenceNote: w.referenceNote,
      status: w.status as WithdrawalStatus,
      requiresApproval: w.requiresApproval,
      destination: dest
        ? { id: dest.id, label: dest.label, kind: dest.kind, accountHolder: dest.accountHolder, accountMasked: maskAccount(dest.accountLast4), bankName: dest.bankName, mfsProvider: dest.mfsProvider }
        : null,
      createdBy: person(w.createdBy),
      approvedBy: person(w.approvedBy),
      approvedAt: w.approvedAt?.toISOString() ?? null,
      rejectedBy: person(w.rejectedBy),
      rejectionReason: w.rejectionReason,
      executedBy: person(w.executedBy),
      executedAt: w.executedAt?.toISOString() ?? null,
      provider: w.provider,
      providerMode: w.providerMode,
      providerRef: w.providerRef,
      failureReason: w.failureReason,
      confirmedAt: w.confirmedAt?.toISOString() ?? null,
      createdAt: w.createdAt.toISOString(),
      updatedAt: w.updatedAt.toISOString(),
    };
    if (!withHistory) return base;
    const events = await db.select().from(withdrawalEvent).where(eq(withdrawalEvent.withdrawalId, w.id)).orderBy(asc(withdrawalEvent.id));
    const attempts = await db.select().from(payoutAttempt).where(eq(payoutAttempt.withdrawalId, w.id)).orderBy(asc(payoutAttempt.createdAt));
    return {
      ...base,
      events: events.map((e) => ({ from: e.fromStatus, to: e.toStatus, actorUserId: e.actorUserId, note: e.note, at: e.createdAt.toISOString() })),
      attempts: attempts.map((a) => ({ provider: a.provider, mode: a.mode, action: a.action, outcome: a.outcome, providerRef: a.providerRef, at: a.createdAt.toISOString() })),
    };
  }

  /** The withdrawal named in the URL, after checking the caller may act on its fund. */
  async function withdrawalFor(request: FastifyRequest, capability: Capability) {
    const auth = authOf(request);
    const { id } = z.object({ id: uuidSchema }).parse(request.params);
    const w = await loadWithdrawal(ctx.db, id);
    const access = await fundAccess(ctx, auth, scopeOfRow(w.operationId), capability);
    if (!access.payouts) throw forbidden('finance_not_allowed');
    return { auth, w };
  }

  app.get('/api/finance/withdrawals', { preHandler: managers }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const auth = authOf(request);
    const q = z.object({ scope: scopeParam.optional(), status: WITHDRAWAL_STATUS_ENUM.optional() }).parse(request.query);
    const access = await fundAccess(ctx, auth, q.scope, 'read');
    const rows = await ctx.db
      .select()
      .from(withdrawalRequest)
      .where(and(scopeWhere(withdrawalRequest.operationId, access.scope), q.status ? eq(withdrawalRequest.status, q.status) : undefined))
      .orderBy(desc(withdrawalRequest.createdAt))
      .limit(200);
    const out = [];
    for (const w of rows) out.push(await withdrawalView(ctx.db, w));
    return { withdrawals: out };
  });

  app.get('/api/finance/withdrawals/:id', { preHandler: managers }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { w } = await withdrawalFor(request, 'read');
    return { withdrawal: await withdrawalView(ctx.db, w, true) };
  });

  app.post('/api/finance/withdrawals', { preHandler: managers, config: writeLimit }, async (request, reply) => {
    const auth = authOf(request);
    const body = withdrawalBody.parse(request.body);
    const access = await fundAccess(ctx, auth, body.scope, 'manage');
    // An operation's fund is requested by its administrators; the general fund only by a System Administrator.
    if (auth.role === 'SYSTEM_ADMINISTRATOR' && access.scope.kind !== 'general') throw forbidden('withdrawal_by_operation_admin_only');
    const amount = parseTakaToPaisa(body.amount);
    if (amount === null || amount <= 0) throw badRequest('invalid_amount');
    const max = ctx.config.FINANCE_MAX_WITHDRAWAL_BDT * 100;
    if (amount > max) throw badRequest('amount_over_limit', { maxPaisa: max });
    const operationId = scopeOperationId(access.scope);

    // A retried submit with the same key gets the first request back: never a second withdrawal.
    const [existing] = await ctx.db
      .select()
      .from(withdrawalRequest)
      .where(and(eq(withdrawalRequest.createdBy, auth.userId), eq(withdrawalRequest.idempotencyKey, body.idempotencyKey)));
    if (existing) {
      if (existing.amountPaisa !== amount || existing.destinationId !== body.destinationId) throw conflictError('idempotency_key_reused');
      return reply.status(200).send({ withdrawal: await withdrawalView(ctx.db, existing), duplicate: true });
    }

    const dest = await loadDestination(ctx.db, body.destinationId);
    if ((dest.operationId ?? null) !== operationId) throw badRequest('destination_out_of_scope');
    if (dest.status !== 'active') throw conflictError('destination_disabled');
    if (dest.verificationStatus !== 'verified') throw conflictError('destination_unverified');

    const requiresApproval = amount >= threshold();
    const now = ctx.now();
    const id = uuidv7(now.getTime());
    const row = await ctx.db
      .transaction(async (tx) => {
        const [created] = await tx
          .insert(withdrawalRequest)
          .values({
            id,
            idempotencyKey: body.idempotencyKey,
            operationId,
            destinationId: dest.id,
            amountPaisa: amount,
            purpose: body.purpose,
            referenceNote: body.referenceNote ?? null,
            status: 'draft',
            requiresApproval,
            createdBy: auth.userId,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!created) throw new AppError(500, 'internal_error');
        await tx.insert(withdrawalEvent).values({ withdrawalId: id, fromStatus: null, toStatus: 'draft', actorUserId: auth.userId, createdAt: now });
        let w = created;
        if (body.submit) {
          await reserve(tx, w, auth.userId, now);
          w = await transition(tx, w, requiresApproval ? 'pending_approval' : 'approved', auth.userId, requiresApproval ? null : 'below the approval threshold', {}, now);
        }
        await audit(tx, ctx.crypto, actorOf(auth), {
          action: 'finance.withdrawal_requested',
          entityType: 'withdrawal',
          entityId: id,
          operationId,
          details: { amountPaisa: amount, destination: dest.id, status: w.status, requiresApproval },
        });
        return w;
      })
      .catch((err: unknown) => {
        if (pgCode(err) === '23505') throw conflictError('duplicate_withdrawal');
        throw err;
      });
    return reply.status(201).send({ withdrawal: await withdrawalView(ctx.db, row) });
  });

  app.post('/api/finance/withdrawals/:id/submit', { preHandler: managers, config: writeLimit }, async (request) => {
    const { auth, w } = await withdrawalFor(request, 'manage');
    if (w.createdBy !== auth.userId) throw forbidden('not_request_owner');
    const now = ctx.now();
    const row = await ctx.db.transaction(async (tx) => {
      const fresh = await loadWithdrawal(tx, w.id);
      if (fresh.status !== 'draft') throw conflictError('invalid_transition', { from: fresh.status, to: 'pending_approval' });
      await reserve(tx, fresh, auth.userId, now);
      const next = await transition(tx, fresh, fresh.requiresApproval ? 'pending_approval' : 'approved', auth.userId, null, {}, now);
      await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.withdrawal_submitted', entityType: 'withdrawal', entityId: w.id, operationId: w.operationId });
      return next;
    });
    return { withdrawal: await withdrawalView(ctx.db, row) };
  });

  app.post('/api/finance/withdrawals/:id/approve', { preHandler: managers, config: writeLimit }, async (request) => {
    const { auth, w } = await withdrawalFor(request, 'manage');
    if (w.createdBy === auth.userId) throw forbidden('maker_checker_violation');
    const now = ctx.now();
    const row = await ctx.db.transaction(async (tx) => {
      const next = await transition(tx, w, 'approved', auth.userId, null, { approvedBy: auth.userId, approvedAt: now }, now);
      await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.withdrawal_approved', entityType: 'withdrawal', entityId: w.id, operationId: w.operationId, details: { amountPaisa: w.amountPaisa } });
      return next;
    });
    return { withdrawal: await withdrawalView(ctx.db, row) };
  });

  app.post('/api/finance/withdrawals/:id/reject', { preHandler: managers, config: writeLimit }, async (request) => {
    const { auth, w } = await withdrawalFor(request, 'manage');
    const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).strict().parse(request.body);
    if (w.createdBy === auth.userId) throw forbidden('maker_checker_violation');
    const now = ctx.now();
    const row = await ctx.db.transaction(async (tx) => {
      const next = await transition(tx, w, 'rejected', auth.userId, reason, { rejectedBy: auth.userId, rejectionReason: reason }, now);
      await release(tx, w, auth.userId, `rejected: ${reason}`, now);
      await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.withdrawal_rejected', entityType: 'withdrawal', entityId: w.id, operationId: w.operationId, details: { reason } });
      return next;
    });
    return { withdrawal: await withdrawalView(ctx.db, row) };
  });

  app.post('/api/finance/withdrawals/:id/cancel', { preHandler: managers, config: writeLimit }, async (request) => {
    const { auth, w } = await withdrawalFor(request, 'manage');
    if (w.createdBy !== auth.userId && auth.role !== 'SYSTEM_ADMINISTRATOR') throw forbidden('not_request_owner');
    const now = ctx.now();
    const row = await ctx.db.transaction(async (tx) => {
      const next = await transition(tx, w, 'cancelled', auth.userId, null, {}, now);
      await release(tx, w, auth.userId, 'cancelled', now);
      await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.withdrawal_cancelled', entityType: 'withdrawal', entityId: w.id, operationId: w.operationId });
      return next;
    });
    return { withdrawal: await withdrawalView(ctx.db, row) };
  });

  /**
   * Sends an approved request to the payout provider. The provider only *accepts* it here; the
   * money counts as paid out once /refresh sees the provider confirm it, or a reconciliation does.
   */
  app.post('/api/finance/withdrawals/:id/execute', { preHandler: managers, config: writeLimit }, async (request) => {
    const { auth, w } = await withdrawalFor(request, 'manage');
    const dest = await loadDestination(ctx.db, w.destinationId);
    if (dest.status !== 'active' || dest.verificationStatus !== 'verified') throw conflictError('destination_unverified');
    const rail = railOf(dest.kind, dest.mfsProvider);
    const provider: PayoutProvider | null = ctx.payouts.forRail(rail);
    if (!provider) throw new AppError(503, 'payout_provider_unconfigured', undefined, { rail });
    const now = ctx.now();
    const processing = await ctx.db.transaction(async (tx) => {
      const next = await transition(tx, w, 'processing', auth.userId, null, { executedBy: auth.userId, executedAt: now, provider: provider.id, providerMode: provider.mode }, now);
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'finance.payout_submitted',
        entityType: 'withdrawal',
        entityId: w.id,
        operationId: w.operationId,
        details: { provider: provider.id, mode: provider.mode, rail },
      });
      return next;
    });

    let result: Awaited<ReturnType<PayoutProvider['submit']>>;
    try {
      result = await provider.submit({
        withdrawalId: w.id,
        amountPaisa: w.amountPaisa,
        rail,
        accountHolder: dest.accountHolder,
        accountNumber: decryptAccount(ctx, dest.accountNumberEnc),
        bankName: dest.bankName,
        branch: dest.branch,
        routingNumber: dest.routingNumber,
        purpose: w.purpose,
      });
    } catch (err) {
      // Whether the provider took the instruction is unknown: the request stays "processing" with its
      // money reserved until a reconciliation settles it. Never released blindly (it may have been
      // paid) and never marked successful blindly.
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 180);
      request.log.error({ withdrawalId: w.id, provider: provider.id, reason }, 'payout submit failed');
      await ctx.db.insert(payoutAttempt).values({ id: uuidv7(), withdrawalId: w.id, provider: provider.id, mode: provider.mode, action: 'submit', outcome: 'error', detail: { reason } });
      await ctx.db.update(withdrawalRequest).set({ failureReason: `provider unreachable: ${reason}`, updatedAt: ctx.now() }).where(eq(withdrawalRequest.id, w.id));
      throw new AppError(502, 'payout_provider_error', reason, { withdrawalId: w.id });
    }

    const row = await ctx.db.transaction(async (tx) => {
      await tx.insert(payoutAttempt).values({
        id: uuidv7(),
        withdrawalId: w.id,
        provider: provider.id,
        mode: provider.mode,
        action: 'submit',
        outcome: result.accepted ? 'accepted' : 'rejected',
        providerRef: result.providerRef,
        detail: { message: result.message },
      });
      if (result.accepted) return transition(tx, processing, 'pending_confirmation', null, null, { providerRef: result.providerRef, feePaisa: result.feePaisa }, ctx.now());
      const reason = (result.message ?? 'rejected by provider').slice(0, 200);
      const failed = await transition(tx, processing, 'failed', null, reason, { failureReason: reason }, ctx.now());
      await release(tx, processing, null, `provider rejected: ${reason}`, ctx.now());
      await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.payout_failed', entityType: 'withdrawal', entityId: w.id, operationId: w.operationId, details: { reason } });
      return failed;
    });
    return { withdrawal: await withdrawalView(ctx.db, row) };
  });

  /** Asks the provider how the transfer went and books a confirmed outcome. */
  app.post('/api/finance/withdrawals/:id/refresh', { preHandler: managers, config: writeLimit }, async (request) => {
    const { auth, w } = await withdrawalFor(request, 'read');
    if (w.status !== 'pending_confirmation' || !w.providerRef || !w.provider) return { withdrawal: await withdrawalView(ctx.db, w), changed: false };
    const provider = ctx.payouts.byId(w.provider);
    if (!provider) throw new AppError(503, 'payout_provider_unconfigured');
    let status: Awaited<ReturnType<PayoutProvider['status']>>;
    try {
      status = await provider.status(w.providerRef);
    } catch (err) {
      throw new AppError(502, 'payout_provider_error', err instanceof Error ? err.message : String(err));
    }
    const providerRef = w.providerRef;
    await ctx.db.insert(payoutAttempt).values({ id: uuidv7(), withdrawalId: w.id, provider: provider.id, mode: provider.mode, action: 'status', outcome: status.state, providerRef, detail: { reason: status.reason } });
    if (status.state === 'pending') return { withdrawal: await withdrawalView(ctx.db, w), changed: false };
    const now = ctx.now();
    const row = await ctx.db.transaction(async (tx) => {
      const fresh = await loadWithdrawal(tx, w.id);
      if (status.state === 'successful') {
        const next = await transition(tx, fresh, 'successful', null, 'confirmed by provider', { confirmedAt: now }, now);
        await recordPayout(tx, fresh, null, providerRef, now);
        await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.payout_confirmed', entityType: 'withdrawal', entityId: w.id, operationId: w.operationId, details: { providerRef, mode: provider.mode } });
        return next;
      }
      const reason = (status.reason ?? `provider reported ${status.state}`).slice(0, 200);
      const next = await transition(tx, fresh, 'failed', null, reason, { failureReason: reason }, now);
      await release(tx, fresh, null, `provider: ${reason}`, now);
      await audit(tx, ctx.crypto, actorOf(auth), { action: 'finance.payout_failed', entityType: 'withdrawal', entityId: w.id, operationId: w.operationId, details: { reason } });
      return next;
    });
    return { withdrawal: await withdrawalView(ctx.db, row), changed: true };
  });

  /**
   * Authorised reconciliation (a System Administrator who did not make the request): books an
   * outcome the provider or bank statement confirmed outside the API, such as after an outage.
   */
  app.post('/api/finance/withdrawals/:id/reconcile', { preHandler: sysadmin, config: writeLimit }, async (request) => {
    const { auth, w } = await withdrawalFor(request, 'manage');
    const body = z
      .object({ outcome: z.enum(['successful', 'failed', 'reversed']), reference: z.string().trim().min(3).max(120), note: z.string().trim().max(200).nullish() })
      .strict()
      .parse(request.body);
    if (w.createdBy === auth.userId) throw forbidden('maker_checker_violation');
    const now = ctx.now();
    const row = await ctx.db.transaction(async (tx) => {
      const fresh = await loadWithdrawal(tx, w.id);
      const note = `reconciled: ${body.reference}${body.note ? ` (${body.note})` : ''}`.slice(0, 200);
      let next: WithdrawalRow;
      if (body.outcome === 'successful') {
        next = await transition(tx, fresh, 'successful', auth.userId, note, { confirmedAt: now, providerRef: fresh.providerRef ?? body.reference }, now);
        await recordPayout(tx, fresh, auth.userId, body.reference, now);
      } else if (body.outcome === 'failed') {
        next = await transition(tx, fresh, 'failed', auth.userId, note, { failureReason: note }, now);
        await release(tx, fresh, auth.userId, note, now);
      } else {
        next = await transition(tx, fresh, 'reversed', auth.userId, note, {}, now);
        await lockFund(tx, fresh.operationId);
        await post(tx, {
          key: `withdrawal:${fresh.id}:reversed`,
          kind: 'payout_reversed',
          operationId: fresh.operationId,
          withdrawalId: fresh.id,
          actorUserId: auth.userId,
          externalRef: body.reference,
          lines: [
            ['paid_out', -fresh.amountPaisa],
            ['available', fresh.amountPaisa],
          ],
          at: now,
        });
      }
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: `finance.payout_reconciled_${body.outcome}`,
        entityType: 'withdrawal',
        entityId: w.id,
        operationId: w.operationId,
        details: { reference: body.reference, from: fresh.status },
      });
      return next;
    });
    return { withdrawal: await withdrawalView(ctx.db, row) };
  });
}
