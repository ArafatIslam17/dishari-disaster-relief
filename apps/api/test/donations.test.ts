import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, createTestEnv, type TestEnv } from './helpers.js';
import { donation } from '../src/db/schema.js';
import { seedDonations } from '../src/seed.js';
import {
  paymentMethodOf,
  type GatewayInitRequest,
  type GatewayInitResult,
  type GatewayValidation,
  type PaymentGateway,
} from '../src/services/sslcommerz.js';

/** Stands in for SSLCommerz: records init calls and answers validation from a table. */
class FakeGateway implements PaymentGateway {
  readonly live = false;
  inits: GatewayInitRequest[] = [];
  validateCalls: string[] = [];
  validations = new Map<string, GatewayValidation | Error>();
  initAnswer: (r: GatewayInitRequest) => GatewayInitResult = (r) => ({
    status: 'SUCCESS',
    GatewayPageURL: `https://sandbox.sslcommerz.com/EasyCheckOut/test${r.tran_id}`,
  });

  async init(r: GatewayInitRequest): Promise<GatewayInitResult> {
    this.inits.push(r);
    return this.initAnswer(r);
  }

  async validate(valId: string): Promise<GatewayValidation> {
    this.validateCalls.push(valId);
    const v = this.validations.get(valId);
    if (v instanceof Error) throw v;
    return v ?? { status: 'INVALID_TRANSACTION' };
  }

  /** Registers a payment SSLCommerz would confirm for this transaction. */
  pay(tranId: string, amount: number, valId: string, extra: Partial<GatewayValidation> = {}): string {
    this.validations.set(valId, {
      status: 'VALID',
      tran_id: tranId,
      val_id: valId,
      amount: amount.toFixed(2),
      currency: 'BDT',
      currency_type: 'BDT',
      currency_amount: amount.toFixed(2),
      card_type: 'BKASH-BKash',
      bank_tran_id: `BT${valId}`,
      ...extra,
    });
    return valId;
  }
}

let env: TestEnv;
let client: Client;
let gateway: FakeGateway;
beforeAll(async () => {
  env = await createTestEnv();
  client = new Client(env);
});
beforeEach(() => {
  gateway = new FakeGateway();
  env.runtime.ctx.payments = gateway;
});
afterAll(async () => env?.close());

interface Receipt {
  id: string;
  transactionId: string;
  amountBdt: number;
  status: string;
  paymentMethod: string | null;
  paymentChannel: string | null;
  isAnonymous: boolean;
  donorName: string | null;
}

const APP = 'http://localhost:5173';
const GATEWAY_ORIGIN = 'https://sandbox.sslcommerz.com';

async function initiate(body: Record<string, unknown>, headers: Record<string, string> = { origin: APP }) {
  return client.call<{ donationId: string; transactionId: string; gatewayUrl: string; code?: string }>('POST', '/api/donations/initiate', {
    body,
    headers,
  });
}

/** What the donor's browser sends when SSLCommerz returns it: a form POST from the gateway's origin. */
async function callback(path: string, fields: Record<string, string>, contentType: 'urlencoded' | 'multipart' = 'urlencoded') {
  if (contentType === 'multipart') {
    const boundary = '----dishari';
    const payload =
      Object.entries(fields)
        .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
        .join('') + `--${boundary}--\r\n`;
    return env.app.inject({ method: 'POST', url: path, payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, origin: GATEWAY_ORIGIN } });
  }
  return env.app.inject({
    method: 'POST',
    url: path,
    payload: new URLSearchParams(fields).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: GATEWAY_ORIGIN },
  });
}

async function getDonation(id: string) {
  return (await client.call<{ donation: Receipt }>('GET', `/api/donations/${id}`)).body.donation;
}

async function summary() {
  return (await client.call<{ totalBdt: number; completedCount: number; latest: Receipt[] }>('GET', '/api/donations/summary')).body;
}

describe('Relief fund: SSLCommerz initiation', () => {
  it('creates a pending donation and returns the SSLCommerz GatewayPageURL', async () => {
    const r = await initiate({ amountBdt: 1000, donorName: 'Test Donor', donorPhone: '01712345678', donorEmail: 'Donor@Example.org' });
    expect(r.status).toBe(201);
    expect(r.body.transactionId).toMatch(/^DSH-\d{4}-[A-Z2-9]{6}$/);
    expect(r.body.gatewayUrl).toBe(`https://sandbox.sslcommerz.com/EasyCheckOut/test${r.body.transactionId}`);

    const sent = gateway.inits[0];
    expect(sent).toMatchObject({
      tran_id: r.body.transactionId,
      total_amount: 1000,
      currency: 'BDT',
      cus_name: 'Test Donor',
      cus_email: 'donor@example.org',
      cus_phone: '01712345678',
      shipping_method: 'NO',
      value_a: r.body.donationId,
    });

    const got = await client.call<{ donation: Receipt & Record<string, unknown> }>('GET', `/api/donations/${r.body.donationId}`);
    expect(got.body.donation.status).toBe('pending');
    expect(got.body.donation).not.toHaveProperty('donorPhone');
  });

  it('builds the callback URLs from the browser origin the request came from', async () => {
    await initiate({ amountBdt: 500, isAnonymous: true });
    expect(gateway.inits[0]).toMatchObject({
      success_url: `${APP}/api/payment/success`,
      fail_url: `${APP}/api/payment/fail`,
      cancel_url: `${APP}/api/payment/cancel`,
      ipn_url: `${APP}/api/payment/ipn`,
      cus_name: 'Anonymous Donor',
    });
  });

  it('falls back to the request host when no browser origin is sent', async () => {
    const r = await initiate({ amountBdt: 500, isAnonymous: true }, { host: 'relief.example.org' });
    expect(r.status).toBe(201);
    expect(gateway.inits[0]?.success_url).toBe('http://relief.example.org/api/payment/success');
    expect(gateway.inits[0]?.ipn_url).toBe('http://relief.example.org/api/payment/ipn');
  });

  it('rejects bad amounts and a missing name for a named donation', async () => {
    expect((await initiate({ amountBdt: 0, donorName: 'X' })).status).toBe(400);
    expect((await initiate({ amountBdt: 12.5, donorName: 'X' })).status).toBe(400);
    const r = await initiate({ amountBdt: 500 });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('donor_name_required');
    expect((await initiate({ amountBdt: 500, isAnonymous: true })).status).toBe(201);
    expect((await initiate({ amountBdt: 500, donorName: 'X', donorEmail: 'not-mail' })).body.code).toBe('invalid_email');
    expect(gateway.inits).toHaveLength(1);
  });

  it('answers 503 when the store credentials are not configured', async () => {
    env.runtime.ctx.payments = null;
    const r = await initiate({ amountBdt: 500, isAnonymous: true });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('payment_gateway_unconfigured');
  });

  it('closes the donation and answers 502 when SSLCommerz refuses or cannot be reached', async () => {
    gateway.initAnswer = () => ({ status: 'FAILED', failedreason: 'Store Credential Error Or Store is De-active' });
    const refused = await initiate({ amountBdt: 800, isAnonymous: true });
    expect(refused.status).toBe(502);
    expect(refused.body.code).toBe('payment_gateway_error');
    expect(refused.body).toMatchObject({ details: { reason: 'SSLCommerz init refused: Store Credential Error Or Store is De-active' } });
    const tranId = gateway.inits[0]?.tran_id ?? '';
    const [row] = await env.runtime.ctx.db.select().from(donation).where(eq(donation.transactionId, tranId));
    expect(row?.status).toBe('failed');

    gateway.initAnswer = () => {
      throw new Error('SSLCommerz init: fetch failed (ECONNRESET)');
    };
    const unreachable = await initiate({ amountBdt: 800, isAnonymous: true });
    expect(unreachable.status).toBe(502);
    expect(unreachable.body).toMatchObject({ details: { reason: 'SSLCommerz init: fetch failed (ECONNRESET)' } });

    gateway.initAnswer = () => ({ status: 'SUCCESS', GatewayPageURL: 'javascript:alert(1)' });
    expect((await initiate({ amountBdt: 800, isAnonymous: true })).status).toBe(502);
  });

  it('no longer exposes the old sandbox settle endpoint', async () => {
    const r = await initiate({ amountBdt: 300, isAnonymous: true });
    const old = await client.call('POST', `/api/donations/${r.body.donationId}/sandbox-complete`, { body: { outcome: 'success', paymentMethod: 'bkash' } });
    expect(old.status).toBe(404);
  });
});

describe('Relief fund: SSLCommerz callbacks', () => {
  it('success: validates the val_id, marks the donation paid and redirects to the receipt', async () => {
    const before = await summary();
    const r = await initiate({ amountBdt: 2500, isAnonymous: true, donorName: 'Hidden Name' });
    const valId = gateway.pay(r.body.transactionId, 2500, 'VAL2500A');

    const res = await callback('/api/payment/success', { tran_id: r.body.transactionId, val_id: valId, status: 'VALID', amount: '2500.00' });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe(`/donate/receipt/${r.body.donationId}`);
    expect(gateway.validateCalls).toEqual([valId]);

    const d = await getDonation(r.body.donationId);
    expect(d).toMatchObject({ status: 'completed', paymentMethod: 'bkash', paymentChannel: 'BKASH-BKash', isAnonymous: true, donorName: null });
    const [row] = await env.runtime.ctx.db.select().from(donation).where(eq(donation.id, r.body.donationId));
    expect(row).toMatchObject({ gatewayValId: valId, gatewayBankTranId: `BT${valId}` });

    const after = await summary();
    expect(after.totalBdt - before.totalBdt).toBe(2500);
    expect(after.completedCount - before.completedCount).toBe(1);
    expect(after.latest[0]?.donorName).toBeNull();
  });

  it('success and IPN racing settle the donation once', async () => {
    const before = await summary();
    const r = await initiate({ amountBdt: 1200, donorName: 'Racer' });
    const valId = gateway.pay(r.body.transactionId, 1200, 'VALRACE1');
    const ipn = await callback('/api/payment/ipn', { tran_id: r.body.transactionId, val_id: valId, status: 'VALID' });
    expect(ipn.statusCode).toBe(200);
    expect(ipn.json()).toMatchObject({ received: true, status: 'completed' });
    const back = await callback('/api/payment/success', { tran_id: r.body.transactionId, val_id: valId, status: 'VALID' });
    expect(back.statusCode).toBe(303);
    expect(gateway.validateCalls).toEqual([valId]); // already paid: no second validation
    const after = await summary();
    expect(after.totalBdt - before.totalBdt).toBe(1200);
  });

  it('never trusts the posted status: an unknown val_id leaves the donation pending', async () => {
    const r = await initiate({ amountBdt: 900, isAnonymous: true });
    const res = await callback('/api/payment/success', { tran_id: r.body.transactionId, val_id: 'FORGED123', status: 'VALID', amount: '900.00' });
    expect(res.statusCode).toBe(303);
    expect((await getDonation(r.body.donationId)).status).toBe('pending');
    // No val_id at all: nothing to validate.
    await callback('/api/payment/success', { tran_id: r.body.transactionId, status: 'VALID' });
    expect((await getDonation(r.body.donationId)).status).toBe('pending');
  });

  it('rejects a validated payment for another amount, currency or transaction', async () => {
    const r = await initiate({ amountBdt: 1500, isAnonymous: true });
    const tran = r.body.transactionId;
    gateway.pay(tran, 15, 'VALLOW');
    gateway.pay(tran, 1500, 'VALUSD', { currency_type: 'USD' });
    gateway.pay('DSH-2026-OTHER2', 1500, 'VALOTHER');
    for (const valId of ['VALLOW', 'VALUSD', 'VALOTHER']) {
      await callback('/api/payment/success', { tran_id: tran, val_id: valId });
    }
    expect(gateway.validateCalls).toEqual(['VALLOW', 'VALUSD', 'VALOTHER']);
    expect((await getDonation(r.body.donationId)).status).toBe('pending');
  });

  it('fail and cancel close a pending donation without counting it', async () => {
    const before = await summary();
    const failed = await initiate({ amountBdt: 700, donorName: 'Someone' });
    const f = await callback('/api/payment/fail', { tran_id: failed.body.transactionId, status: 'FAILED', error: 'Insufficient balance' });
    expect(f.statusCode).toBe(303);
    expect(f.headers.location).toBe(`/donate/receipt/${failed.body.donationId}`);
    expect((await getDonation(failed.body.donationId)).status).toBe('failed');

    const cancelled = await initiate({ amountBdt: 700, donorName: 'Someone' });
    await callback('/api/payment/cancel', { tran_id: cancelled.body.transactionId, status: 'CANCELLED' });
    expect((await getDonation(cancelled.body.donationId)).status).toBe('cancelled');

    expect((await summary()).totalBdt).toBe(before.totalBdt);
    expect(gateway.validateCalls).toEqual([]);
  });

  it('a validated payment wins over an earlier (possibly forged) cancel; a later cancel changes nothing', async () => {
    const r = await initiate({ amountBdt: 600, isAnonymous: true });
    await callback('/api/payment/cancel', { tran_id: r.body.transactionId });
    expect((await getDonation(r.body.donationId)).status).toBe('cancelled');
    const valId = gateway.pay(r.body.transactionId, 600, 'VALLATE');
    await callback('/api/payment/success', { tran_id: r.body.transactionId, val_id: valId });
    expect((await getDonation(r.body.donationId)).status).toBe('completed');
    await callback('/api/payment/fail', { tran_id: r.body.transactionId });
    expect((await getDonation(r.body.donationId)).status).toBe('completed');
  });

  it('IPN: asks for a retry while validation is unreachable, then settles (multipart body)', async () => {
    const r = await initiate({ amountBdt: 400, isAnonymous: true });
    gateway.validations.set('VALDOWN', new Error('timed out'));
    const first = await callback('/api/payment/ipn', { tran_id: r.body.transactionId, val_id: 'VALDOWN', status: 'VALID' }, 'multipart');
    expect(first.statusCode).toBe(503);
    expect((await getDonation(r.body.donationId)).status).toBe('pending');

    gateway.pay(r.body.transactionId, 400, 'VALDOWN', { card_type: 'VISA-Dutch Bangla' });
    const retry = await callback('/api/payment/ipn', { tran_id: r.body.transactionId, val_id: 'VALDOWN', status: 'VALID' }, 'multipart');
    expect(retry.statusCode).toBe(200);
    expect(await getDonation(r.body.donationId)).toMatchObject({ status: 'completed', paymentMethod: 'visa' });
  });

  it('IPN: failed and expired notices close the donation; unknown transactions are 404', async () => {
    const a = await initiate({ amountBdt: 400, isAnonymous: true });
    const failed = await callback('/api/payment/ipn', { tran_id: a.body.transactionId, status: 'FAILED' });
    expect(failed.json()).toMatchObject({ received: true, status: 'failed' });
    const b = await initiate({ amountBdt: 400, isAnonymous: true });
    await callback('/api/payment/ipn', { tran_id: b.body.transactionId, status: 'EXPIRED' });
    expect((await getDonation(b.body.donationId)).status).toBe('cancelled');
    expect((await callback('/api/payment/ipn', { tran_id: 'DSH-2026-NOPE22', status: 'VALID', val_id: 'X1' })).statusCode).toBe(404);
  });

  it('returns an unknown transaction to the donation page, and accepts a GET return', async () => {
    const res = await callback('/api/payment/success', { tran_id: 'DSH-2026-NOPE22', val_id: 'X1' });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe('/donate');

    const r = await initiate({ amountBdt: 350, isAnonymous: true });
    const get = await env.app.inject({ method: 'GET', url: `/api/payment/cancel?tran_id=${r.body.transactionId}` });
    expect(get.statusCode).toBe(303);
    expect((await getDonation(r.body.donationId)).status).toBe('cancelled');
  });

  it('seeds demo donations only into an empty fund', async () => {
    expect(await seedDonations(env.runtime.ctx, null as unknown as string)).toBe(0);
  });
});

describe('paymentMethodOf', () => {
  it('maps SSLCommerz card types onto the receipt methods', () => {
    expect(paymentMethodOf('BKASH-BKash')).toBe('bkash');
    expect(paymentMethodOf('NAGAD-Nagad')).toBe('nagad');
    expect(paymentMethodOf('DBBLMOBILEB-Dbbl Mobile Banking')).toBe('rocket');
    expect(paymentMethodOf('VISA-Dutch Bangla')).toBe('visa');
    expect(paymentMethodOf('MASTER-Brac bank')).toBe('mastercard');
    expect(paymentMethodOf('AMEX-City Bank')).toBeNull();
    expect(paymentMethodOf(undefined)).toBeNull();
  });
});
