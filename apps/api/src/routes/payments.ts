import { and, eq, ne } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { donation } from '../db/schema.js';
import { badRequest } from '../lib/errors.js';
import { paymentMethodOf, VAL_ID_RE, type GatewayValidation } from '../services/sslcommerz.js';

/**
 * SSLCommerz callbacks.
 *
 *  - success / fail / cancel: the donor's browser comes back from the gateway's page with an HTML
 *    form POST. Each answers 303 to the receipt page on the same origin, /donate/receipt/:id.
 *  - ipn: SSLCommerz's server-to-server notice, which settles the donation even when the donor
 *    closes the tab before the redirect. It cannot reach localhost, so local runs rely on /success.
 *
 * Nothing in a callback body is trusted. A donation becomes paid ('completed') only after the
 * validation API confirms the val_id for this tran_id, in BDT, for the exact amount. A validated
 * payment wins even over an earlier fail/cancel notice, which anyone could post, so a forged notice
 * can never hide a real payment. Settling is idempotent: success and IPN often race.
 */
declare module 'fastify' {
  interface FastifyContextConfig {
    /** @fastify/cors reads this per route; false turns the CORS check off for that route. */
    cors?: false;
  }
}

type DonationRow = typeof donation.$inferSelect;
export type Verification = 'paid' | 'rejected' | 'unverified';

const FORM_LIMIT = 64 * 1024;

/** Callback fields: the form body, with the query string merged so a GET return works too. */
function fieldsOf(request: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const source of [request.query, request.body]) {
    if (!source || typeof source !== 'object') continue;
    for (const [k, v] of Object.entries(source)) if (typeof v === 'string') out[k] = v;
  }
  return out;
}

async function findByTransaction(ctx: AppContext, tranId: string | undefined): Promise<DonationRow | null> {
  if (!tranId || tranId.length > 24) return null;
  const [row] = await ctx.db.select().from(donation).where(eq(donation.transactionId, tranId));
  return row ?? null;
}

/** Same money as the donation: whole taka compared in paisa, so "1000.00" equals 1000. */
function sameAmount(paid: string | undefined, amountBdt: number): boolean {
  const n = Number(paid);
  return Number.isFinite(n) && Math.round(n * 100) === amountBdt * 100;
}

/**
 * Asks SSLCommerz whether `valId` is a real, completed payment of donation `d`, and if so marks it
 * paid. 'unverified' means the gateway could not be asked (network, timeout, not configured): the
 * donation stays as it was, and the IPN or a later return can settle it.
 */
export async function confirmPayment(ctx: AppContext, d: DonationRow, valId: string, log: FastifyBaseLogger): Promise<Verification> {
  if (d.status === 'completed') return 'paid';
  if (!VAL_ID_RE.test(valId)) return 'rejected';
  const gateway = ctx.payments;
  if (!gateway) return 'unverified';
  let v: GatewayValidation;
  try {
    v = await gateway.validate(valId);
  } catch (err) {
    log.warn({ transactionId: d.transactionId, err: { message: err instanceof Error ? err.message : String(err) } }, 'SSLCommerz validation unavailable');
    return 'unverified';
  }
  if (v.status !== 'VALID' && v.status !== 'VALIDATED') {
    log.warn({ transactionId: d.transactionId, status: v.status }, 'SSLCommerz did not validate the payment');
    return 'rejected';
  }
  const currency = v.currency_type ?? v.currency;
  const amount = v.currency_amount ?? v.amount;
  if (v.tran_id !== d.transactionId || currency !== 'BDT' || !sameAmount(amount, d.amountBdt)) {
    // A valid payment that is not this donation's: tampering or a mix-up. Leave it for a person to reconcile.
    log.error(
      { transactionId: d.transactionId, gatewayTranId: v.tran_id, currency, amount, expected: d.amountBdt },
      'SSLCommerz payment does not match the donation',
    );
    return 'rejected';
  }
  if (v.risk_level === '1') log.warn({ transactionId: d.transactionId }, 'SSLCommerz flagged the payment as risky; review it');
  await ctx.db
    .update(donation)
    .set({
      status: 'completed',
      paymentMethod: paymentMethodOf(v.card_type),
      completedAt: ctx.now(),
      gatewayValId: valId,
      gatewayBankTranId: v.bank_tran_id?.slice(0, 80) || null,
      gatewayCardType: v.card_type?.slice(0, 60) || null,
    })
    .where(and(eq(donation.id, d.id), ne(donation.status, 'completed')));
  return 'paid';
}

/** fail / cancel: only a donation still waiting for payment is closed. */
async function closeUnpaid(ctx: AppContext, d: DonationRow, status: 'failed' | 'cancelled'): Promise<void> {
  await ctx.db
    .update(donation)
    .set({ status, completedAt: ctx.now() })
    .where(and(eq(donation.id, d.id), eq(donation.status, 'pending')));
}

export const receiptPath = (donationId: string) => `/donate/receipt/${donationId}`;

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;

  // SSLCommerz posts HTML forms (url-encoded; multipart is accepted too). The parser is scoped to
  // this plugin, so the rest of the API stays JSON-only.
  app.addContentTypeParser(
    ['application/x-www-form-urlencoded', 'multipart/form-data'],
    { parseAs: 'buffer', bodyLimit: FORM_LIMIT },
    async (request: FastifyRequest, body: Buffer) => {
      try {
        const form = await new Response(body, { headers: { 'content-type': String(request.headers['content-type']) } }).formData();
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
    const d = await findByTransaction(ctx, fields.tran_id);
    reply.header('cache-control', 'no-store');
    if (!d) return reply.redirect('/donate', 303);
    if (outcome === 'success') {
      if (fields.val_id) await confirmPayment(ctx, d, fields.val_id, request.log);
    } else {
      await closeUnpaid(ctx, d, outcome === 'fail' ? 'failed' : 'cancelled');
    }
    // Relative, so the browser stays on the origin it came back to (Vite in dev, Vercel in production).
    return reply.redirect(receiptPath(d.id), 303);
  };

  for (const outcome of ['success', 'fail', 'cancel'] as const) {
    app.route({ method: ['GET', 'POST'], url: `/api/payment/${outcome}`, config: callback, handler: browserReturn(outcome) });
  }

  app.post('/api/payment/ipn', { config: callback }, async (request, reply) => {
    const fields = fieldsOf(request);
    const d = await findByTransaction(ctx, fields.tran_id);
    if (!d) return reply.status(404).send({ code: 'donation_not_found' });
    const status = (fields.status ?? '').toUpperCase();
    let verification: Verification | null = null;
    if (status === 'VALID' || status === 'VALIDATED') {
      verification = fields.val_id ? await confirmPayment(ctx, d, fields.val_id, request.log) : 'rejected';
      // Not 200, so SSLCommerz sends the notice again once the validation API answers.
      if (verification === 'unverified') return reply.status(503).send({ code: 'payment_validation_unavailable' });
    } else if (status === 'FAILED') {
      await closeUnpaid(ctx, d, 'failed');
    } else if (status === 'CANCELLED' || status === 'UNATTEMPTED' || status === 'EXPIRED') {
      await closeUnpaid(ctx, d, 'cancelled');
    }
    const [now] = await ctx.db.select({ status: donation.status }).from(donation).where(eq(donation.id, d.id));
    return { received: true, status: now?.status ?? d.status, ...(verification === 'rejected' ? { accepted: false } : {}) };
  });
}
