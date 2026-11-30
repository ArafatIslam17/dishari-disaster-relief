import { randomInt } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { normalisePhone, uuidSchema, uuidv7 } from '@relief/shared';
import { z } from 'zod';
import { isAllowedOrigin, type AppConfig } from '../config.js';
import type { AppContext } from '../context.js';
import { donation, operation } from '../db/schema.js';
import { AppError, badRequest, conflictError, notFound } from '../lib/errors.js';
import type { GatewayInitResult } from '../services/sslcommerz.js';

/**
 * Relief fund: public donations paid through SSLCommerz (sandbox unless SSLCOMMERZ_IS_LIVE=true).
 * The donor pays on SSLCommerz's own page, so no card or wallet data reaches Dishari. A donation is
 * only marked paid after the gateway's validation API confirms it (routes/payments.ts).
 * Donor phone and e-mail are stored for receipt follow-up and never returned by any endpoint.
 */
const TXN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newTransactionId(now: Date): string {
  let tail = '';
  for (let i = 0; i < 6; i++) tail += TXN_ALPHABET[randomInt(TXN_ALPHABET.length)];
  return `DSH-${now.getUTCFullYear()}-${tail}`;
}

const initiateSchema = z
  .object({
    operationId: uuidSchema.nullish(),
    amountBdt: z.number().int('amount_whole').min(10, 'amount_min').max(1_000_000, 'amount_max'),
    donorName: z.string().trim().max(80).nullish(),
    donorPhone: z.string().trim().max(20).nullish(),
    donorEmail: z.string().trim().max(120).nullish(),
    isAnonymous: z.boolean().default(false),
  })
  .strict();

type DonationRow = typeof donation.$inferSelect;

/**
 * The donation columns a public receipt shows. Public reads select exactly these (never the whole
 * row), so they keep working whatever finance or gateway columns later migrations add.
 */
const RECEIPT_COLUMNS = {
  id: donation.id,
  transactionId: donation.transactionId,
  amountBdt: donation.amountBdt,
  status: donation.status,
  paymentMethod: donation.paymentMethod,
  gatewayCardType: donation.gatewayCardType,
  isAnonymous: donation.isAnonymous,
  donorName: donation.donorName,
  operationId: donation.operationId,
  createdAt: donation.createdAt,
  completedAt: donation.completedAt,
};
type ReceiptRow = Pick<DonationRow, keyof typeof RECEIPT_COLUMNS>;

/** A receipt reference: the donation id, or its transaction id (DSH-2026-AB12CD) as SSLCommerz knows it. */
export const TRANSACTION_ID_RE = /^DSH-\d{4}-[A-Z2-9]{6}$/;
const refSchema = z.object({ id: z.union([uuidSchema, z.string().trim().toUpperCase().regex(TRANSACTION_ID_RE)]) });

/** Public receipt: no phone, no e-mail; anonymous donors carry no name at all. */
export function receipt(d: ReceiptRow, operationName: string | null) {
  const anonymous = d.isAnonymous || !d.donorName;
  return {
    id: d.id,
    transactionId: d.transactionId,
    amountBdt: d.amountBdt,
    status: d.status,
    paymentMethod: d.paymentMethod,
    /** SSLCommerz's channel name, for methods outside paymentMethod's list (AMEX, internet banking). */
    paymentChannel: d.gatewayCardType,
    isAnonymous: anonymous,
    donorName: anonymous ? null : d.donorName,
    operationId: d.operationId,
    operationName,
    createdAt: d.createdAt.toISOString(),
    completedAt: d.completedAt ? d.completedAt.toISOString() : null,
  };
}

/** The donation and its operation name, by donation id or transaction id; 404 when neither matches. */
export async function loadDonation(ctx: AppContext, ref: string) {
  const byTransaction = TRANSACTION_ID_RE.test(ref);
  const [row] = await ctx.db
    .select({ d: donation, operationName: operation.name })
    .from(donation)
    .leftJoin(operation, eq(operation.id, donation.operationId))
    .where(byTransaction ? eq(donation.transactionId, ref) : eq(donation.id, ref));
  if (!row) throw notFound('donation_not_found');
  return row;
}

/** Parses the :id route parameter (donation id or transaction id). */
export const parseRef = (params: unknown) => refSchema.parse(params).id;

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}

/**
 * Origin of the site the donor is on, used as the base of SSLCommerz's success, fail, cancel and IPN
 * URLs so the same build works on localhost and on https://dishari-disaster-relief.vercel.app.
 *
 * A browser sends Origin on every POST; it is used when CORS accepts it (CORS_ORIGINS, the Vercel
 * deployment's own URLs, dev tunnels). In development that is the Vite server, which proxies /api,
 * so the callbacks come back through it and the receipt redirect lands on the app. Without an
 * accepted Origin, the request's own scheme and host are used; behind a trusted proxy
 * (TRUST_PROXY, on by default on Vercel) they come from X-Forwarded-Proto and X-Forwarded-Host.
 */
export function publicOrigin(request: FastifyRequest, config: Pick<AppConfig, 'CORS_ORIGINS' | 'CORS_ALLOW_TUNNELS'>): string {
  const origin = request.headers.origin;
  if (origin && isAllowedOrigin(config, origin)) return origin;
  try {
    const own = new URL(`${request.protocol}://${request.host}`);
    if (own.pathname === '/' && !own.search && !own.username) return own.origin;
  } catch {
    /* falls through */
  }
  throw badRequest('invalid_host');
}

export async function donationRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;
  const strict = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  /** Active operations a donor can give to (names only), and whether the gateway is the sandbox. */
  app.get('/api/donations/campaigns', async () => {
    const rows = await ctx.db
      .select({ id: operation.id, name: operation.name, startDate: operation.startDate })
      .from(operation)
      .where(eq(operation.status, 'active'))
      .orderBy(desc(operation.startDate));
    return { campaigns: rows, gateway: ctx.payments ? { live: ctx.payments.live } : null };
  });

  app.get('/api/donations/summary', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { operationId } = z.object({ operationId: uuidSchema.optional() }).parse(request.query);
    const scope = operationId ? and(eq(donation.status, 'completed'), eq(donation.operationId, operationId)) : eq(donation.status, 'completed');
    const [totals] = await ctx.db
      .select({ totalBdt: sql<number>`coalesce(sum(${donation.amountBdt}), 0)::int`, count: sql<number>`count(*)::int` })
      .from(donation)
      .where(scope);
    const latest = await ctx.db
      .select({ d: RECEIPT_COLUMNS, operationName: operation.name })
      .from(donation)
      .leftJoin(operation, eq(operation.id, donation.operationId))
      .where(scope)
      .orderBy(desc(donation.completedAt))
      .limit(10);
    return {
      totalBdt: totals?.totalBdt ?? 0,
      completedCount: totals?.count ?? 0,
      latest: latest.map((r) => receipt(r.d, r.operationName)),
    };
  });

  /**
   * Creates a pending donation and an SSLCommerz checkout session for it, and answers with the
   * gateway's hosted payment page (GatewayPageURL). The browser goes there; SSLCommerz then posts
   * the outcome to /api/payment/{success,fail,cancel} and, server to server, /api/payment/ipn.
   */
  app.post('/api/donations/initiate', strict, async (request, reply) => {
    const gateway = ctx.payments;
    if (!gateway) {
      // Names only, never values: which SSLCommerz variables this deployment is missing.
      const missingEnv = (['SSLCOMMERZ_STORE_ID', 'SSLCOMMERZ_STORE_PASSWORD'] as const).filter((k) => !ctx.config[k]);
      const reason = missingEnv.length > 0 ? 'missing_env' : 'gateway_not_initialised';
      request.log.error({ reason, missingEnv }, 'SSLCommerz is not configured: set SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD, then redeploy');
      throw new AppError(503, 'payment_gateway_unconfigured', 'SSLCommerz is not configured', { reason, missingEnv });
    }
    const body = initiateSchema.parse(request.body);
    const anonymous = body.isAnonymous;
    const name = body.donorName?.trim() || null;
    if (!anonymous && !name) throw badRequest('donor_name_required');
    let phone: string | null = null;
    if (body.donorPhone) {
      phone = normalisePhone(body.donorPhone);
      if (!phone) throw badRequest('invalid_phone');
    }
    let email: string | null = null;
    if (body.donorEmail) {
      const parsed = z.email().safeParse(body.donorEmail);
      if (!parsed.success) throw badRequest('invalid_email');
      email = parsed.data.toLowerCase();
    }
    let operationName: string | null = null;
    if (body.operationId) {
      const [op] = await ctx.db.select({ status: operation.status, name: operation.name }).from(operation).where(eq(operation.id, body.operationId));
      if (!op) throw notFound('operation_not_found');
      if (op.status !== 'active') throw conflictError('operation_closed');
      operationName = op.name;
    }
    const base = publicOrigin(request, ctx.config);

    const now = ctx.now();
    const id = uuidv7(now.getTime());
    let transactionId = '';
    // Six random symbols rarely collide; retry on the unique index just in case.
    for (let attempt = 0; ; attempt++) {
      transactionId = newTransactionId(now);
      try {
        await ctx.db.insert(donation).values({
          id,
          operationId: body.operationId ?? null,
          donorName: anonymous ? null : name,
          donorPhone: phone,
          donorEmail: email,
          isAnonymous: anonymous,
          amountBdt: body.amountBdt,
          transactionId,
          status: 'pending',
          createdAt: now,
        });
        break;
      } catch (err) {
        if (pgCode(err) !== '23505' || attempt >= 4) throw err;
      }
    }

    let session: GatewayInitResult | null = null;
    let reason: string | null = null;
    try {
      session = await gateway.init({
        tran_id: transactionId,
        total_amount: body.amountBdt,
        currency: 'BDT',
        // ?d= names the donation in the URL itself, so a return whose form body is lost or
        // unreadable still lands on the right receipt and can still be confirmed.
        success_url: `${base}/api/payment/success?d=${id}`,
        fail_url: `${base}/api/payment/fail?d=${id}`,
        cancel_url: `${base}/api/payment/cancel?d=${id}`,
        ipn_url: `${base}/api/payment/ipn?d=${id}`,
        product_name: (operationName ?? 'General relief fund').slice(0, 100),
        product_category: 'Donation',
        product_profile: 'non-physical-goods',
        shipping_method: 'NO',
        num_of_item: 1,
        // SSLCommerz requires customer fields; anonymous donors and blanks get neutral placeholders.
        cus_name: (anonymous ? null : name) ?? 'Anonymous Donor',
        cus_email: email ?? 'donor@example.com',
        cus_phone: phone ?? '01700000000',
        cus_add1: 'Bangladesh',
        cus_city: 'Dhaka',
        cus_postcode: '1000',
        cus_country: 'Bangladesh',
        value_a: id,
      });
    } catch (err) {
      // GatewayError messages carry the network cause / HTTP status and never the store password.
      reason = err instanceof Error ? err.message : String(err);
    }
    const gatewayUrl = session?.status === 'SUCCESS' ? safeHttpsUrl(session.GatewayPageURL) : null;
    if (!gatewayUrl) {
      reason ??=
        session?.status === 'SUCCESS'
          ? `SSLCommerz init: no usable GatewayPageURL (${String(session.GatewayPageURL ?? 'missing')})`
          : `SSLCommerz init refused: ${session?.failedreason || session?.status || 'no reason given'}`;
      request.log.error({ transactionId, reason, live: gateway.live }, 'SSLCommerz init failed');
      // The session never opened, so this donation can never be paid: close it instead of leaving it pending.
      await ctx.db
        .update(donation)
        .set({ status: 'failed', completedAt: ctx.now() })
        .where(and(eq(donation.id, id), eq(donation.status, 'pending')));
      // The reason goes back to the client too, so a credential or network problem is visible at once.
      throw new AppError(502, 'payment_gateway_error', reason, { reason });
    }
    return reply.status(201).send({ donationId: id, transactionId, gatewayUrl });
  });

  app.get('/api/donations/:id', async (request, reply) => {
    const row = await loadDonation(ctx, parseRef(request.params));
    // A receipt changes when the payment settles; never serve a stale one.
    reply.header('cache-control', 'no-store');
    return { donation: receipt(row.d, row.operationName) };
  });
}

/** Only an https URL is handed to the browser as the payment page. */
function safeHttpsUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}
