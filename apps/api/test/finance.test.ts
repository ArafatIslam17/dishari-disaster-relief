import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@relief/shared';
import { query } from '../src/db/client.js';
import { canTransition, normaliseAccountNumber } from '../src/routes/finance.js';
import { parseTakaToPaisa } from '../src/services/ledger.js';
import { PayoutRegistry, SandboxPayoutProvider } from '../src/services/payouts.js';
import { seedDonations } from '../src/seed.js';
import type { GatewayInitRequest, GatewayInitResult, GatewayTransactionQuery, GatewayValidation, PaymentGateway } from '../src/services/sslcommerz.js';
import { buildWorld, createTestEnv, insertUser, PASSWORD, type Client, type Session, type TestEnv, type World } from './helpers.js';

/** SSLCommerz stand-in: validates only the payments registered with pay(). */
class FakeGateway implements PaymentGateway {
  readonly live = false;
  validations = new Map<string, GatewayValidation>();
  async init(r: GatewayInitRequest): Promise<GatewayInitResult> {
    return { status: 'SUCCESS', GatewayPageURL: `https://sandbox.sslcommerz.com/EasyCheckOut/test${r.tran_id}` };
  }
  async validate(valId: string): Promise<GatewayValidation> {
    return this.validations.get(valId) ?? { status: 'INVALID_TRANSACTION' };
  }
  async queryByTransaction(tranId: string): Promise<GatewayTransactionQuery> {
    const element = [...this.validations.values()].filter((v) => v.tran_id === tranId);
    return { APIConnect: 'DONE', no_of_trans_found: element.length, element };
  }
  pay(tranId: string, amount: number, valId: string) {
    this.validations.set(valId, {
      status: 'VALID',
      tran_id: tranId,
      val_id: valId,
      amount: amount.toFixed(2),
      currency: 'BDT',
      currency_type: 'BDT',
      currency_amount: amount.toFixed(2),
      card_type: 'BKASH-BKash',
    });
  }
}

let env: TestEnv;
let w: World;
let client: Client;
let gateway: FakeGateway;
let observer: Session;
let sysadmin2: Session;
let op: string;

interface Overview {
  balances: Record<'receivedPaisa' | 'unsettledPaisa' | 'availablePaisa' | 'reservedPaisa' | 'withdrawnPaisa' | 'refundedPaisa' | 'reversedPaisa' | 'settledPaisa', number>;
  payments: { pending: number; failed: number; completed: number };
  can: Record<string, boolean>;
}
interface Withdrawal {
  id: string;
  status: string;
  amountPaisa: number;
  providerRef: string | null;
  providerMode: string | null;
  destination: { accountMasked: string } | null;
}

beforeAll(async () => {
  env = await createTestEnv();
  w = await buildWorld(env);
  client = w.client;
  op = w.operationId;
  gateway = new FakeGateway();
  env.runtime.ctx.payments = gateway;
  await insertUser(env, 'OBSERVER', '01900000001', null, 'Watcher');
  observer = await client.login('01900000001', PASSWORD);
  await insertUser(env, 'SYSTEM_ADMINISTRATOR', '01900000002', null, 'Second Admin');
  sysadmin2 = await client.login('01900000002', PASSWORD);
});
afterAll(async () => env?.close());
beforeEach(() => {
  env.runtime.ctx.payouts = new PayoutRegistry([new SandboxPayoutProvider()]);
});

let valSeq = 0;
/** A donation through the real initiate path; `pay` registers a valid SSLCommerz payment for it. */
async function donate(amountBdt: number, opts: { pay?: boolean; operationId?: string | null } = {}): Promise<{ id: string; tranId: string; valId: string }> {
  const r = await client.call<{ donationId: string; transactionId: string }>('POST', '/api/donations/initiate', {
    body: { amountBdt, donorName: 'Ledger Donor', operationId: opts.operationId === undefined ? op : opts.operationId },
    headers: { origin: 'http://localhost:5173' },
  });
  expect(r.status).toBe(201);
  const valId = `VAL${++valSeq}X${Date.now()}`;
  if (opts.pay !== false) gateway.pay(r.body.transactionId, amountBdt, valId);
  return { id: r.body.donationId, tranId: r.body.transactionId, valId };
}

async function returnFromGateway(d: { id: string; tranId: string; valId: string }, outcome: 'success' | 'fail' = 'success') {
  return env.app.inject({
    method: 'POST',
    url: `/api/payment/${outcome}?d=${d.id}`,
    payload: new URLSearchParams({ tran_id: d.tranId, val_id: d.valId, status: outcome === 'success' ? 'VALID' : 'FAILED' }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://sandbox.sslcommerz.com' },
  });
}

const overview = async (s: Session = w.opAdmin, scope = op) => (await client.call<Overview>('GET', `/api/finance/overview?scope=${scope}`, { session: s })).body;

async function settle(ids: string[], scope = op) {
  return client.call<{ count: number }>('POST', '/api/finance/settlements', {
    session: w.sysadmin,
    body: { scope, reference: `STL-${uuidv7().slice(-12)}`, settledOn: '2026-08-25', donationIds: ids },
  });
}

async function verifiedDestination(kind: 'own_bank' | 'other_bank' | 'mfs', accountNumber: string, scope = op, maker?: Session): Promise<string> {
  const by = maker ?? w.opAdmin;
  const body =
    kind === 'mfs'
      ? { scope, kind, label: 'Field bKash wallet', accountHolder: 'Shapla Relief Team', accountNumber, mfsProvider: 'bkash', accountType: 'merchant' }
      : { scope, kind, label: 'Relief account', accountHolder: 'Feni Relief Cell', accountNumber, bankName: 'Sonali Bank', branch: 'Feni', routingNumber: '200270002', accountType: 'current' };
  const r = await client.call<{ destination: { id: string; accountMasked: string } }>('POST', '/api/finance/destinations', { session: by, body });
  expect(r.status).toBe(201);
  expect(r.raw).not.toContain(accountNumber);
  expect(r.body.destination.accountMasked).toBe(`•••• ${accountNumber.slice(-4)}`);
  const checker = by === w.sysadmin ? sysadmin2 : w.sysadmin;
  const v = await client.call('POST', `/api/finance/destinations/${r.body.destination.id}/verify`, { session: checker, body: { decision: 'verified' } });
  expect(v.status).toBe(200);
  return r.body.destination.id;
}

let keySeq = 0;
const requestWithdrawal = (destinationId: string, amount: string | number, opts: { session?: Session; scope?: string; key?: string; submit?: boolean } = {}) =>
  client.call<{ withdrawal: Withdrawal; duplicate?: boolean; code?: string }>('POST', '/api/finance/withdrawals', {
    session: opts.session ?? w.opAdmin,
    body: {
      scope: opts.scope ?? op,
      destinationId,
      amount,
      purpose: 'Rice and saline procurement',
      idempotencyKey: opts.key ?? `key-${++keySeq}-${Date.now()}`,
      submit: opts.submit ?? true,
    },
  });

const act = (id: string, action: string, session?: Session, body: unknown = {}) =>
  client.call<{ withdrawal: Withdrawal; changed?: boolean; code?: string }>('POST', `/api/finance/withdrawals/${id}/${action}`, { session: session ?? w.sysadmin, body });

describe('Finance helpers', () => {
  it('parses taka to exact paisa without floating point', () => {
    expect(parseTakaToPaisa('1500')).toBe(150_000);
    expect(parseTakaToPaisa('1500.5')).toBe(150_050);
    expect(parseTakaToPaisa('0.07')).toBe(7);
    expect(parseTakaToPaisa('12.345')).toBeNull();
    expect(parseTakaToPaisa('-5')).toBeNull();
    expect(parseTakaToPaisa('1e3')).toBeNull();
  });
  it('validates payout status transitions', () => {
    expect(canTransition('pending_approval', 'approved')).toBe(true);
    expect(canTransition('approved', 'successful')).toBe(false);
    expect(canTransition('pending_approval', 'successful')).toBe(false);
    expect(canTransition('failed', 'successful')).toBe(false);
    expect(canTransition('successful', 'reversed')).toBe(true);
  });
  it('normalises bank and wallet numbers', () => {
    expect(normaliseAccountNumber('mfs', '0171-234 5678')).toBe('01712345678');
    expect(() => normaliseAccountNumber('mfs', '12345')).toThrow();
    expect(normaliseAccountNumber('own_bank', '0012 3456 7890')).toBe('001234567890');
  });
});

describe('Incoming donations and the ledger', () => {
  it('credits a verified payment once, as unsettled (not withdrawable), despite duplicate callbacks', async () => {
    const before = await overview();
    const d = await donate(1000);
    expect((await returnFromGateway(d)).statusCode).toBe(303);
    await returnFromGateway(d);
    await env.app.inject({
      method: 'POST',
      url: `/api/payment/ipn?d=${d.id}`,
      payload: new URLSearchParams({ tran_id: d.tranId, val_id: d.valId, status: 'VALID' }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const after = await overview();
    expect(after.balances.receivedPaisa - before.balances.receivedPaisa).toBe(100_000);
    expect(after.balances.unsettledPaisa - before.balances.unsettledPaisa).toBe(100_000);
    expect(after.balances.availablePaisa).toBe(before.balances.availablePaisa);
    const credits = await query<{ n: number }>(env.runtime.ctx.db, sql`select count(*)::int as n from ledger_txn where donation_id = ${d.id} and kind = 'donation_verified'`);
    expect(credits[0]?.n).toBe(1);
  });

  it('never credits pending, failed, wrong-amount or unknown payments', async () => {
    const before = await overview();
    await donate(700, { pay: false });
    const failed = await donate(800, { pay: false });
    await returnFromGateway(failed, 'fail');
    const wrong = await donate(900, { pay: false });
    gateway.pay(wrong.tranId, 90, wrong.valId); // paid ৳90 against a ৳900 donation
    await returnFromGateway(wrong);
    const bogus = await env.app.inject({
      method: 'POST',
      url: '/api/payment/success',
      payload: new URLSearchParams({ tran_id: 'DSH-2026-ZZZZZZ', val_id: 'NOPE' }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(bogus.statusCode).toBe(303);
    const after = await overview();
    expect(after.balances.receivedPaisa).toBe(before.balances.receivedPaisa);
    expect(after.payments.pending).toBeGreaterThanOrEqual(2);
    expect(after.payments.failed).toBeGreaterThanOrEqual(1);
  });

  it('moves money to available only through a recorded settlement', async () => {
    const d = await donate(5000);
    await returnFromGateway(d);
    const before = await overview();
    expect((await settle([d.id])).status).toBe(201);
    const after = await overview();
    expect(after.balances.availablePaisa - before.balances.availablePaisa).toBe(500_000);
    expect(after.balances.unsettledPaisa - before.balances.unsettledPaisa).toBe(-500_000);
    expect((await settle([d.id])).status).toBe(409);
    const pending = await donate(100, { pay: false });
    expect((await settle([pending.id])).status).toBe(409);
    const byOa = await client.call('POST', '/api/finance/settlements', { session: w.opAdmin, body: { scope: op, reference: 'X-1', settledOn: '2026-08-25', donationIds: [d.id] } });
    expect(byOa.status).toBe(403);
  });

  it('records refunds and chargebacks against the right bucket', async () => {
    const unsettled = await donate(300);
    await returnFromGateway(unsettled);
    const settled = await donate(400);
    await returnFromGateway(settled);
    await settle([settled.id]);
    const before = await overview();
    expect((await client.call('POST', `/api/finance/donations/${unsettled.id}/reversal`, { session: w.sysadmin, body: { kind: 'refund', reference: 'RF-001' } })).status).toBe(200);
    expect((await client.call('POST', `/api/finance/donations/${settled.id}/reversal`, { session: w.sysadmin, body: { kind: 'chargeback', reference: 'CB-001' } })).status).toBe(200);
    const after = await overview();
    expect(after.balances.refundedPaisa - before.balances.refundedPaisa).toBe(30_000);
    expect(after.balances.reversedPaisa - before.balances.reversedPaisa).toBe(40_000);
    expect(after.balances.unsettledPaisa - before.balances.unsettledPaisa).toBe(-30_000);
    expect(after.balances.availablePaisa - before.balances.availablePaisa).toBe(-40_000);
    // A late callback never re-credits a refunded donation, and it cannot be refunded twice.
    await returnFromGateway(unsettled);
    expect((await overview()).balances.receivedPaisa).toBe(after.balances.receivedPaisa);
    expect((await client.call('POST', `/api/finance/donations/${unsettled.id}/reversal`, { session: w.sysadmin, body: { kind: 'refund', reference: 'RF-002' } })).status).toBe(409);
  });

  it('keeps the ledger append-only', async () => {
    await expect(env.runtime.ctx.db.execute(sql`update ledger_entry set amount_paisa = 1`)).rejects.toThrow();
    await expect(env.runtime.ctx.db.execute(sql`delete from ledger_txn`)).rejects.toThrow();
  });
});

describe('Access control', () => {
  it('scopes reads by role', async () => {
    expect((await client.call('GET', `/api/finance/overview?scope=${op}`, { session: w.orgA.volunteer })).status).toBe(403);
    expect((await client.call('GET', `/api/finance/overview?scope=${op}`, { session: observer })).status).toBe(403);
    expect((await client.call('GET', `/api/finance/overview?scope=${op}`)).status).toBe(401);
    const gc = await client.call<Overview>('GET', `/api/finance/overview?scope=${op}`, { session: w.orgA.coordinator });
    expect(gc.status).toBe(200);
    expect(gc.body.can.viewPayouts).toBe(false);
    expect(gc.body.can.requestWithdrawal).toBe(false);
    const txns = await client.call<{ transactions: { valId: string | null }[] }>('GET', `/api/finance/transactions?scope=${op}`, { session: w.orgA.coordinator });
    expect(txns.status).toBe(200);
    expect(txns.body.transactions.length).toBeGreaterThan(0);
    expect(txns.body.transactions.every((t) => t.valId === null)).toBe(true);
    expect(txns.raw).not.toContain('donorPhone');
    expect((await client.call('GET', '/api/finance/overview?scope=all', { session: w.orgA.coordinator })).status).toBe(403);
    expect((await client.call('GET', `/api/finance/withdrawals?scope=${op}`, { session: w.orgA.coordinator })).status).toBe(403);
    expect((await client.call('GET', `/api/finance/destinations?scope=${op}`, { session: w.orgA.coordinator })).status).toBe(403);
    expect((await client.call('GET', '/api/finance/overview?scope=all', { session: w.sysadmin })).status).toBe(200);
  });

  it('refuses withdrawals and destinations from unauthorised roles', async () => {
    const dest = await verifiedDestination('own_bank', '1234567890123');
    for (const s of [w.orgA.coordinator, w.orgA.volunteer, observer]) {
      expect((await requestWithdrawal(dest, '10', { session: s })).status).toBe(403);
      const add = await client.call('POST', '/api/finance/destinations', {
        session: s,
        body: { scope: op, kind: 'mfs', label: 'x wallet', accountHolder: 'xx', accountNumber: '01712345678', mfsProvider: 'bkash' },
      });
      expect(add.status).toBe(403);
    }
    // A System Administrator does not withdraw from an operation's fund; its administrators do.
    expect((await requestWithdrawal(dest, '10', { session: w.sysadmin })).status).toBe(403);
  });

  it('enforces maker-checker on destinations', async () => {
    const r = await client.call<{ destination: { id: string } }>('POST', '/api/finance/destinations', {
      session: w.opAdmin,
      body: { scope: op, kind: 'mfs', label: 'Nagad wallet', accountHolder: 'Relief Cell', accountNumber: '01812345678', mfsProvider: 'nagad' },
    });
    const self = await client.call<{ code: string }>('POST', `/api/finance/destinations/${r.body.destination.id}/verify`, { session: w.opAdmin, body: { decision: 'verified' } });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('maker_checker_violation');
    const wd = await requestWithdrawal(r.body.destination.id, '10');
    expect(wd.status).toBe(409);
    expect(wd.body.code).toBe('destination_unverified');
  });
});

describe('Withdrawals', () => {
  let bank: string;
  let wallet: string;
  beforeAll(async () => {
    const d = await donate(20_000);
    await returnFromGateway(d);
    await settle([d.id]);
    bank = await verifiedDestination('other_bank', '0099887766554');
    wallet = await verifiedDestination('mfs', '01712345678');
  });

  it('refuses unsettled money, bad amounts and amounts above the available balance', async () => {
    const o = await overview();
    const tooMuch = await requestWithdrawal(bank, ((o.balances.availablePaisa + o.balances.unsettledPaisa) / 100).toFixed(2));
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.code).toBe('insufficient_funds');
    expect((await requestWithdrawal(bank, '0')).status).toBe(400);
    expect((await requestWithdrawal(bank, '12.345')).status).toBe(400);
  });

  it('runs a bank withdrawal through approval, execution and provider confirmation', async () => {
    const before = await overview();
    const r = await requestWithdrawal(bank, '2500.50');
    expect(r.status).toBe(201);
    expect(r.body.withdrawal.status).toBe('pending_approval');
    expect(r.body.withdrawal.destination?.accountMasked).toBe('•••• 6554');
    let o = await overview();
    expect(o.balances.reservedPaisa - before.balances.reservedPaisa).toBe(250_050);
    expect(o.balances.availablePaisa - before.balances.availablePaisa).toBe(-250_050);
    const id = r.body.withdrawal.id;
    expect((await act(id, 'execute', w.opAdmin)).status).toBe(409);
    expect((await act(id, 'approve', w.opAdmin)).body.code).toBe('maker_checker_violation');
    expect((await act(id, 'approve')).body.withdrawal.status).toBe('approved');
    const exec = await act(id, 'execute', w.opAdmin);
    expect(exec.status).toBe(200);
    expect(exec.body.withdrawal.status).toBe('pending_confirmation');
    expect(exec.body.withdrawal.providerMode).toBe('sandbox');
    expect(exec.body.withdrawal.providerRef).toMatch(/^SBX-/);
    // Accepted is not paid: the money stays reserved until the provider confirms.
    o = await overview();
    expect(o.balances.withdrawnPaisa).toBe(before.balances.withdrawnPaisa);
    const done = await act(id, 'refresh', w.opAdmin);
    expect(done.body.withdrawal.status).toBe('successful');
    o = await overview();
    expect(o.balances.withdrawnPaisa - before.balances.withdrawnPaisa).toBe(250_050);
    expect(o.balances.reservedPaisa).toBe(before.balances.reservedPaisa);
    expect((await act(id, 'cancel', w.opAdmin)).status).toBe(409);
  });

  it('releases the reservation when the provider reports a failure', async () => {
    const closed = await verifiedDestination('mfs', '01799999999');
    const before = await overview();
    const r = await requestWithdrawal(closed, '1000');
    await act(r.body.withdrawal.id, 'approve');
    await act(r.body.withdrawal.id, 'execute', w.opAdmin);
    const res = await act(r.body.withdrawal.id, 'refresh', w.opAdmin);
    expect(res.body.withdrawal.status).toBe('failed');
    const o = await overview();
    expect(o.balances.availablePaisa).toBe(before.balances.availablePaisa);
    expect(o.balances.reservedPaisa).toBe(before.balances.reservedPaisa);
    expect(o.balances.withdrawnPaisa).toBe(before.balances.withdrawnPaisa);
  });

  it('fails cleanly when the provider refuses the instruction', async () => {
    const bad = await verifiedDestination('own_bank', '5555550000');
    const before = await overview();
    const r = await requestWithdrawal(bad, '50');
    await act(r.body.withdrawal.id, 'approve');
    const res = await act(r.body.withdrawal.id, 'execute', w.opAdmin);
    expect(res.body.withdrawal.status).toBe('failed');
    expect((await overview()).balances.availablePaisa).toBe(before.balances.availablePaisa);
  });

  it('returns the first request for a repeated idempotency key', async () => {
    const before = await overview();
    const a = await requestWithdrawal(wallet, '300', { key: 'retry-key-0001' });
    const b = await requestWithdrawal(wallet, '300', { key: 'retry-key-0001' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.duplicate).toBe(true);
    expect(b.body.withdrawal.id).toBe(a.body.withdrawal.id);
    expect((await overview()).balances.reservedPaisa - before.balances.reservedPaisa).toBe(30_000);
    expect((await requestWithdrawal(wallet, '301', { key: 'retry-key-0001' })).status).toBe(409);
    await act(a.body.withdrawal.id, 'cancel', w.opAdmin);
  });

  it('never lets concurrent requests spend the same money twice', async () => {
    const o = await overview();
    const amount = ((Math.floor(o.balances.availablePaisa / 2) + 100) / 100).toFixed(2);
    const results = await Promise.all([requestWithdrawal(bank, amount), requestWithdrawal(wallet, amount)]);
    const ok = results.filter((r) => r.status === 201);
    expect(ok).toHaveLength(1);
    expect(results.some((r) => r.body.code === 'insufficient_funds')).toBe(true);
    const created = ok[0]?.body.withdrawal;
    if (created) await act(created.id, 'cancel', w.opAdmin);
    expect((await overview()).balances.availablePaisa).toBe(o.balances.availablePaisa);
  });

  it('releases funds on rejection', async () => {
    const before = await overview();
    const r = await requestWithdrawal(wallet, '200');
    const rej = await act(r.body.withdrawal.id, 'reject', w.sysadmin, { reason: 'Purpose not documented' });
    expect(rej.body.withdrawal.status).toBe('rejected');
    expect((await overview()).balances.availablePaisa).toBe(before.balances.availablePaisa);
    expect((await act(r.body.withdrawal.id, 'approve')).status).toBe(409);
  });

  it('keeps drafts out of the reserve until they are submitted', async () => {
    const before = await overview();
    const r = await requestWithdrawal(wallet, '100', { submit: false });
    expect(r.body.withdrawal.status).toBe('draft');
    expect((await overview()).balances.reservedPaisa).toBe(before.balances.reservedPaisa);
    expect((await act(r.body.withdrawal.id, 'submit', w.opAdmin)).body.withdrawal.status).toBe('pending_approval');
    await act(r.body.withdrawal.id, 'cancel', w.opAdmin);
  });

  it('refuses execution when no payout provider is configured', async () => {
    env.runtime.ctx.payouts = new PayoutRegistry([]);
    const r = await requestWithdrawal(wallet, '10');
    await act(r.body.withdrawal.id, 'approve');
    const res = await act(r.body.withdrawal.id, 'execute', w.opAdmin);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('payout_provider_unconfigured');
    await act(r.body.withdrawal.id, 'cancel', w.opAdmin);
  });

  it('lets only an authorised reconciliation reverse a confirmed payout', async () => {
    const r = await requestWithdrawal(wallet, '150');
    await act(r.body.withdrawal.id, 'approve');
    await act(r.body.withdrawal.id, 'execute', w.opAdmin);
    await act(r.body.withdrawal.id, 'refresh', w.opAdmin);
    const before = await overview();
    expect((await act(r.body.withdrawal.id, 'reconcile', w.opAdmin, { outcome: 'reversed', reference: 'BANK-RTN-1' })).status).toBe(403);
    const rev = await act(r.body.withdrawal.id, 'reconcile', w.sysadmin, { outcome: 'reversed', reference: 'BANK-RTN-1' });
    expect(rev.body.withdrawal.status).toBe('reversed');
    const after = await overview();
    expect(after.balances.availablePaisa - before.balances.availablePaisa).toBe(15_000);
    expect(after.balances.withdrawnPaisa - before.balances.withdrawnPaisa).toBe(-15_000);
  });

  it('writes an audit trail without account numbers', async () => {
    const trail = await client.call<{ entries: { action: string }[] }>('GET', `/api/audit?operationId=${op}&action=finance.&limit=200`, { session: w.opAdmin });
    expect(trail.status).toBe(200);
    const actions = new Set(trail.body.entries.map((e) => e.action));
    for (const a of ['finance.withdrawal_requested', 'finance.withdrawal_approved', 'finance.payout_confirmed', 'finance.withdrawal_rejected', 'finance.destination_added', 'finance.settlement_recorded']) {
      expect(actions.has(a), a).toBe(true);
    }
    expect(trail.raw).not.toContain('0099887766554');
    expect(trail.raw).not.toContain('01712345678');
  });

  it('keeps the whole ledger balanced and holdings non-negative', async () => {
    const rows = await query<{ account: string; total: string }>(env.runtime.ctx.db, sql`select account, sum(amount_paisa)::text as total from ledger_entry group by account`);
    expect(rows.reduce((s, r) => s + Number(r.total), 0)).toBe(0);
    for (const r of rows.filter((x) => ['available', 'reserved', 'incoming_unsettled'].includes(x.account))) expect(Number(r.total)).toBeGreaterThanOrEqual(0);
  });
});

describe('General fund', () => {
  it('lets one System Administrator request and another approve a general-fund withdrawal', async () => {
    const d = await donate(1000, { operationId: null });
    await returnFromGateway(d);
    expect((await settle([d.id], 'general')).status).toBe(201);
    const dest = await verifiedDestination('own_bank', '7777888899', 'general', w.sysadmin);
    const r = await requestWithdrawal(dest, '400', { session: w.sysadmin, scope: 'general' });
    expect(r.status).toBe(201);
    expect((await act(r.body.withdrawal.id, 'approve', w.sysadmin)).status).toBe(403);
    expect((await act(r.body.withdrawal.id, 'approve', sysadmin2)).body.withdrawal.status).toBe('approved');
    expect((await client.call('GET', '/api/finance/overview?scope=general', { session: w.opAdmin })).status).toBe(403);
  });
});

// Runs last: it adds paid demo donations to the operation's fund.
describe('Demo donations (seed) and the public donate page', () => {
  it('seeds paid donations even when only failed checkout attempts exist, once, credited to the ledger', async () => {
    const ctx = env.runtime.ctx;
    const op = w.operationId;
    await ctx.db.execute(sql`insert into donation (donation_id, operation_id, amount_bdt, transaction_id, status) values (${uuidv7()}, ${op}, 500, 'DSH-2026-FA1L22', 'failed')`);
    const paidBefore = await query<{ n: number }>(ctx.db, sql`select count(*)::int as n from donation where operation_id = ${op} and status = 'completed'`);
    expect(await seedDonations(ctx, op)).toBe(paidBefore[0]?.n ? 0 : 5);
    expect(await seedDonations(ctx, op)).toBe(0);
    const summary = await client.call<{ completedCount: number; latest: { status: string }[] }>('GET', `/api/donations/summary?operationId=${op}`);
    expect(summary.status).toBe(200);
    expect(summary.body.completedCount).toBeGreaterThan(0);
    expect(summary.body.latest.every((d) => d.status === 'completed')).toBe(true);
    const unledgered = await query<{ n: number }>(
      ctx.db,
      sql`select count(*)::int as n from donation d where d.operation_id = ${op} and d.status = 'completed' and not exists (select 1 from ledger_txn t where t.donation_id = d.donation_id and t.kind = 'donation_verified')`,
    );
    expect(unledgered[0]?.n).toBe(0);
  });

  it('answers 503 database_schema_outdated (not a bare 500) when the database lags the code, while the summary keeps working', async () => {
    const ctx = env.runtime.ctx;
    await ctx.db.execute(sql`alter table donation rename column reversal_ref to reversal_ref_pending`);
    try {
      expect((await client.call('GET', '/api/donations/summary')).status).toBe(200);
      const r = await client.call<{ code: string }>('POST', '/api/donations/initiate', { body: { amountBdt: 500, isAnonymous: true }, headers: { origin: 'http://localhost:5173' } });
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('database_schema_outdated');
      const details = (r.body as unknown as { details: { reason: string; sqlState: string; missing: string | null; pendingMigrations: string[] } }).details;
      expect(details.reason).toBe('missing_column');
      expect(details.sqlState).toBe('42703');
      expect(details.missing).toContain('reversal_ref');
      expect(Array.isArray(details.pendingMigrations)).toBe(true);
      expect(details.pendingMigrations).toEqual([]); // migrations are recorded as applied; the column itself is missing
    } finally {
      await ctx.db.execute(sql`alter table donation rename column reversal_ref_pending to reversal_ref`);
    }
  });
});

describe('Health: schema and payment diagnostics', () => {
  it('reports whether the database has every migration this build expects, and whether SSLCommerz is configured', async () => {
    const r = await env.app.inject({ method: 'GET', url: '/api/health' });
    const body = r.json() as { ok: boolean; schema: { upToDate: boolean; expected: string; pending: string[] }; payments: { configured: boolean } };
    expect(body.ok).toBe(true);
    expect(body.schema).toEqual({ upToDate: true, expected: '0008_sos_guest_media', pending: [] });
    expect(typeof body.payments.configured).toBe('boolean');
  });
});
