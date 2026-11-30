import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { uuidSchema } from '@relief/shared';
import type { AppContext } from '../context.js';
import { donation } from '../db/schema.js';
import { badRequest } from '../lib/errors.js';
import { creditVerifiedDonation } from '../services/ledger.js';
import { isValidStatus, paymentMethodOf, VAL_ID_RE, type GatewayValidation } from '../services/sslcommerz.js';
import { loadDonation, parseRef, receipt, TRANSACTION_ID_RE } from './donations.js';

/**
 * SSLCommerz callbacks.
 *
 *  - success / fail / cancel: the donor's browser comes back from the gateway's page (an HTML form
 *    POST). Each answers 303 to the receipt page on the same origin, /donate/receipt/:id, always:
 *    even when the form body is missing or unreadable, or the database errors.
 *  - ipn: SSLCommerz's server-to-server notice, which settles the donation even when the donor
 *    closes the tab before the redirect. It cannot reach localhost, so local runs rely on /success.
 *  - POST /api/donations/:id/verify: the receipt page asks for a re-check while a payment is pending.
 *
 * Which donation: the `?d=<donation id>` Dishari put into each callback URL, else the posted tran_id,
 * else value_a. Nothing in a callback is trusted beyond that. A donation becomes paid ('completed',
 * shown as "Paid") only after the validation API confirms a val_id for its tran_id, in BDT, for the
 * exact amount. The val_id comes from the callback, or, when that is missing or does not validate,
 * from SSLCommerz's Transaction Query API for the tran_id. A validated payment wins even over an
 * earlier fail/cancel notice, which anyone could post. Settling is idempotent: returns, IPN and
 * re-checks often race.
 */
declare module 'fastify' {
  interface FastifyContextConfig {
    /** @fastify/cors reads this per route; false turns the CORS check off for that route. */
    cors?: false;
  }
}

type DonationRow = typeof donation.$inferSelect;
/** paid: confirmed by SSLCommerz. unpaid: SSLCommerz says there is no valid payment. unverified: SSLCommerz could not be asked. */
export type Verification = 'paid' | 'unpaid' | 'unverified';

const FORM_LIMIT = 64 * 1024;
/** A donation in one of these states may still become paid; refunded / reversed ones never return. */
const UNPAID = ['pending', 'failed', 'cancelled'];
/** Paid at some point: never re-validated or re-credited. */
const SETTLED_STATES = new Set(['completed', 'refunded', 'reversed']);

/** Callback fields: the query string (which carries ?d=), then the form body on top. */
function fieldsOf(request: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const source of [request.query, request.body]) {
    if (!source || typeof source !== 'object') continue;
    for (const [k, v] of Object.entries(source)) if (typeof v === 'string') out[k] = v.trim();
  }
  return out;
}

const isUuid = (v: string | undefined): v is string => !!v && uuidSchema.safeParse(v).success;

/** The donation a callback is about: posted tran_id, else ?d= in the callback URL, else value_a. */
async function findDonation(ctx: AppContext, fields: Record<string, string>): Promise<DonationRow | null> {
  const tranId = fields.tran_id?.toUpperCase();
  if (tranId && TRANSACTION_ID_RE.test(tranId)) {
    const [row] = await ctx.db.select().from(donation).where(eq(donation.transactionId, tranId));
    if (row) return row;
  }
  for (const id of [fields.d, fields.value_a]) {
    if (!isUuid(id)) continue;
    const [row] = await ctx.db.select().from(donation).where(eq(donation.id, id));
    if (row) return row;
  }
  return null;
}

/** Same money as the donation, compared in paisa: "500.00", "500", 500 and "1,000.00" all work. */
export function sameAmount(paid: string | number | undefined, amountBdt: number): boolean {
  const n = Number(String(paid ?? '').replace(/,/g, '').trim());
  return String(paid ?? '').trim() !== '' && Number.isFinite(n) && Math.round(n * 100) === amountBdt * 100;
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Asks SSLCommerz whether `valId` is a real, completed payment of donation `d`, and if so marks it
 * paid and stores val_id, bank_tran_id and the channel. The donation is left alone otherwise.
 */
export async function confirmPayment(ctx: AppContext, d: DonationRow, valId: string, log: FastifyBaseLogger): Promise<Verification> {
  if (SETTLED_STATES.has(d.status)) return 'paid';
  if (!VAL_ID_RE.test(valId)) return 'unpaid';
  const gateway = ctx.payments;
  if (!gateway) return 'unverified';
  let v: GatewayValidation;
  try {
    v = await gateway.validate(valId);
  } catch (err) {
    log.warn({ transactionId: d.transactionId, reason: errMessage(err) }, 'SSLCommerz validation unavailable');
    return 'unverified';
  }
  if (!isValidStatus(v.status)) {
    log.warn({ transactionId: d.transactionId, status: v.status }, 'SSLCommerz did not validate the payment');
    return 'unpaid';
  }
  const currency = (v.currency_type ?? v.currency ?? '').trim().toUpperCase();
  const amount = v.currency_amount ?? v.amount;
  const tranId = (v.tran_id ?? '').trim().toUpperCase();
  if (tranId !== d.transactionId || currency !== 'BDT' || !sameAmount(amount, d.amountBdt)) {
    // A valid payment that is not this donation's: tampering or a mix-up. Leave it for a person to reconcile.
    log.error(
      { transactionId: d.transactionId, gatewayTranId: v.tran_id, currency, amount, expected: d.amountBdt },
      'SSLCommerz payment does not match the donation',
    );
    return 'unpaid';
  }
  if (v.risk_level === '1') log.warn({ transactionId: d.transactionId }, 'SSLCommerz flagged the payment as risky; review it');
  // Marking paid and crediting the relief fund ledger happen in one transaction. Only the call
  // that actually moves the donation out of an unpaid state credits it, and the ledger's
  // idempotency key ("donation:<id>:verified") stops a racing return, IPN or re-check from
  // crediting the same payment twice.
  const now = ctx.now();
  await ctx.db.transaction(async (tx) => {
    const moved = await tx
      .update(donation)
      .set({
        status: 'completed',
        paymentMethod: paymentMethodOf(v.card_type),
        completedAt: now,
        gatewayValId: valId,
        gatewayBankTranId: v.bank_tran_id?.trim().slice(0, 80) || null,
        gatewayCardType: v.card_type?.trim().slice(0, 60) || null,
      })
      .where(and(eq(donation.id, d.id), inArray(donation.status, UNPAID)))
      .returning({ id: donation.id, operationId: donation.operationId, amountBdt: donation.amountBdt });
    const row = moved[0];
    if (row) await creditVerifiedDonation(tx, row, valId, now);
  });
  return 'paid';
}

/** Looks the tran_id up in SSLCommerz (Transaction Query API) and confirms any valid payment it lists. */
export async function confirmByTransaction(ctx: AppContext, d: DonationRow, log: FastifyBaseLogger, skip?: string): Promise<Verification> {
  if (SETTLED_STATES.has(d.status)) return 'paid';
  const gateway = ctx.payments;
  if (!gateway) return 'unverified';
  let found: GatewayValidation[];
  try {
    const q = await gateway.queryByTransaction(d.transactionId);
    found = Array.isArray(q.element) ? q.element : [];
  } catch (err) {
    log.warn({ transactionId: d.transactionId, reason: errMessage(err) }, 'SSLCommerz transaction query unavailable');
    return 'unverified';
  }
  let result: Verification = 'unpaid';
  for (const e of found) {
    if (!isValidStatus(e.status) || !e.val_id || e.val_id === skip) continue;
    const r = await confirmPayment(ctx, d, e.val_id.trim(), log);
    if (r === 'paid') return 'paid';
    if (r === 'unverified') result = 'unverified';
  }
  return result;
}

/** The posted val_id first; when it is missing or does not confirm, the transaction query. */
export async function settle(ctx: AppContext, d: DonationRow, valId: string | undefined, log: FastifyBaseLogger): Promise<Verification> {
  const posted = valId ? await confirmPayment(ctx, d, valId, log) : null;
  if (posted === 'paid') return 'paid';
  const byTransaction = await confirmByTransaction(ctx, d, log, posted === 'unpaid' ? valId : undefined);
  return byTransaction === 'paid' || posted !== 'unverified' ? byTransaction : 'unverified';
}

/** fail / cancel: only a donation still waiting for payment is closed. */
async function closeUnpaid(ctx: AppContext, d: DonationRow, status: 'failed' | 'cancelled'): Promise<void> {
  await ctx.db
    .update(donation)
    .set({ status, completedAt: ctx.now() })
    .where(and(eq(donation.id, d.id), eq(donation.status, 'pending')));
}

export const receiptPath = (ref: string) => `/donate/receipt/${encodeURIComponent(ref)}`;

/** Receipt for a return we could not tie to a donation: by transaction id when one was posted. */
function fallbackReceipt(fields: Record<string, string>): string {
  if (isUuid(fields.d)) return receiptPath(fields.d);
  const tranId = fields.tran_id?.toUpperCase();
  return receiptPath(tranId && TRANSACTION_ID_RE.test(tranId) ? tranId : 'unknown');
}

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;

  // SSLCommerz posts HTML forms. Url-encoded bodies are read with URLSearchParams; multipart with
  // the platform's FormData parser. Scoped to this plugin: the rest of the API stays JSON-only.
  app.addContentTypeParser(
    ['application/x-www-form-urlencoded', 'multipart/form-data'],
    { parseAs: 'buffer', bodyLimit: FORM_LIMIT },
    async (request: FastifyRequest, body: Buffer) => {
      const type = String(request.headers['content-type'] ?? '');
      try {
        if (!type.toLowerCase().startsWith('multipart/')) return Object.fromEntries(new URLSearchParams(body.toString('utf8')));
        const form = await new Response(body, { headers: { 'content-type': type } }).formData();
        const out: Record<string, string> = {};
        for (const [k, v] of form) if (typeof v === 'string') out[k] = v;
        return out;
      } catch {
        throw badRequest('invalid_form');
      }
    },
  );

  // The donor's browser posts these from the gateway's page (Origin https://sandbox.sslcommerz.com,
  // or "null" after a bank redirect), so the API's browser-origin CORS check must not reject them.
  // They read no cookies and change nothing a forged request could abuse (see the note above).
  const callback = { cors: false } as const;

  const browserReturn = (outcome: 'success' | 'fail' | 'cancel') => async (request: FastifyRequest, reply: FastifyReply) => {
    const fields = fieldsOf(request);
    const d = await findDonation(ctx, fields);
    request.log.info(
      { outcome, tranId: fields.tran_id ?? null, ref: fields.d ?? null, hasValId: !!fields.val_id, contentType: request.headers['content-type'] ?? null, found: !!d },
      'SSLCommerz return',
    );
    reply.header('cache-control', 'no-store');
    if (!d) return reply.redirect(fallbackReceipt(fields), 303);
    if (outcome === 'success') {
      const result = await settle(ctx, d, fields.val_id, request.log);
      request.log.info({ transactionId: d.transactionId, result }, 'SSLCommerz success return settled');
    } else {
      await closeUnpaid(ctx, d, outcome === 'fail' ? 'failed' : 'cancelled');
    }
    // Relative, so the browser stays on the origin it came back to (Vite in dev, Vercel in production).
    return reply.redirect(receiptPath(d.id), 303);
  };

  // Whatever goes wrong (unreadable body, database error), the donor still lands on a receipt page
  // rather than a JSON error; the receipt page re-checks the payment itself.
  const returnErrorHandler = (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    request.log.error({ err: { message: error.message, code: error.code }, url: request.url.split('?')[0] }, 'SSLCommerz return failed');
    const query = (request.query ?? {}) as Record<string, unknown>;
    const fields = Object.fromEntries(Object.entries(query).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    return reply.header('cache-control', 'no-store').redirect(fallbackReceipt(fields), 303);
  };

  for (const outcome of ['success', 'fail', 'cancel'] as const) {
    app.route({
      method: ['GET', 'POST'],
      url: `/api/payment/${outcome}`,
      config: callback,
      errorHandler: returnErrorHandler,
      handler: browserReturn(outcome),
    });
  }

  app.post('/api/payment/ipn', { config: callback }, async (request, reply) => {
    const fields = fieldsOf(request);
    const d = await findDonation(ctx, fields);
    const status = (fields.status ?? '').toUpperCase();
    request.log.info({ tranId: fields.tran_id ?? null, status, hasValId: !!fields.val_id, found: !!d }, 'SSLCommerz IPN');
    if (!d) return reply.status(404).send({ code: 'donation_not_found' });
    let verification: Verification | null = null;
    if (isValidStatus(status)) {
      verification = await settle(ctx, d, fields.val_id, request.log);
      // Not 200, so SSLCommerz sends the notice again once its APIs answer.
      if (verification === 'unverified') return reply.status(503).send({ code: 'payment_validation_unavailable' });
    } else if (status === 'FAILED') {
      await closeUnpaid(ctx, d, 'failed');
    } else if (status === 'CANCELLED' || status === 'UNATTEMPTED' || status === 'EXPIRED') {
      await closeUnpaid(ctx, d, 'cancelled');
    }
    const [now] = await ctx.db.select({ status: donation.status }).from(donation).where(eq(donation.id, d.id));
    return { received: true, status: now?.status ?? d.status, ...(verification === 'unpaid' ? { accepted: false } : {}) };
  });

  /**
   * The receipt page calls this while a donation is pending: it asks SSLCommerz about the tran_id
   * and settles a valid payment, so the receipt turns "Paid" even when the return or IPN never came.
   */
  app.post('/api/donations/:id/verify', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const ref = parseRef(request.params);
    const before = await loadDonation(ctx, ref);
    if (before.d.status === 'pending') {
      const result = await confirmByTransaction(ctx, before.d, request.log);
      request.log.info({ transactionId: before.d.transactionId, result }, 'SSLCommerz re-check');
    }
    const row = before.d.status === 'pending' ? await loadDonation(ctx, ref) : before;
    reply.header('cache-control', 'no-store');
    return { donation: receipt(row.d, row.operationName) };
  });
}
