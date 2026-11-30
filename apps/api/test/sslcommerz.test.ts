import { describe, expect, it } from 'vitest';
import { cleanCredential, createSslcommerzGateway, GatewayError, isValidStatus, type GatewayInitRequest } from '../src/services/sslcommerz.js';

const PASSWORD = 'secret@pass#1';

interface Call {
  url: string;
  method: string;
  contentType: string | null;
  body: string | null;
}

/** A fetch stand-in that records each request and answers with `respond`. */
function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const call: Call = { url: req.url, method: req.method, contentType: req.headers.get('content-type'), body: req.method === 'GET' ? null : await req.text() };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const REQUEST: GatewayInitRequest = {
  tran_id: 'DSH-2026-ABCDEF',
  total_amount: 1000,
  currency: 'BDT',
  success_url: 'https://dishari-disaster-relief.vercel.app/api/payment/success',
  fail_url: 'https://dishari-disaster-relief.vercel.app/api/payment/fail',
  cancel_url: 'https://dishari-disaster-relief.vercel.app/api/payment/cancel',
  ipn_url: 'https://dishari-disaster-relief.vercel.app/api/payment/ipn',
  product_name: 'Feni Flash Flood & Relief',
  product_category: 'Donation',
  product_profile: 'non-physical-goods',
  shipping_method: 'NO',
  num_of_item: 1,
  cus_name: 'রহিম উদ্দিন',
  cus_email: 'donor@example.com',
  cus_phone: '01712345678',
  cus_add1: 'Bangladesh',
  cus_city: 'Dhaka',
  cus_postcode: '1000',
  cus_country: 'Bangladesh',
  value_a: '01a22c74-0000-7000-8000-000000000000',
};

describe('SSLCommerz REST client', () => {
  it('init: form-encodes the request with the store credentials to the sandbox endpoint', async () => {
    const f = fakeFetch(() => json({ status: 'SUCCESS', GatewayPageURL: 'https://sandbox.sslcommerz.com/EasyCheckOut/abc' }));
    const gw = createSslcommerzGateway('store1', PASSWORD, false, f.impl);
    const res = await gw.init(REQUEST);
    expect(res.GatewayPageURL).toBe('https://sandbox.sslcommerz.com/EasyCheckOut/abc');

    const [call] = f.calls;
    expect(call?.url).toBe('https://sandbox.sslcommerz.com/gwprocess/v4/api.php');
    expect(call?.method).toBe('POST');
    expect(call?.contentType).toContain('application/x-www-form-urlencoded');
    const sent = new URLSearchParams(call?.body ?? '');
    expect(sent.get('store_id')).toBe('store1');
    expect(sent.get('store_passwd')).toBe(PASSWORD);
    expect(sent.get('total_amount')).toBe('1000');
    expect(sent.get('product_name')).toBe('Feni Flash Flood & Relief');
    expect(sent.get('cus_name')).toBe('রহিম উদ্দিন');
    expect(sent.get('success_url')).toBe(REQUEST.success_url);
  });

  it('uses securepay when live', async () => {
    const f = fakeFetch(() => json({ status: 'SUCCESS', GatewayPageURL: 'https://securepay.sslcommerz.com/x' }));
    await createSslcommerzGateway('store1', PASSWORD, true, f.impl).init(REQUEST);
    expect(f.calls[0]?.url).toBe('https://securepay.sslcommerz.com/gwprocess/v4/api.php');
  });

  it('validate: GETs the validation API with an encoded query', async () => {
    const f = fakeFetch(() => json({ status: 'VALID', tran_id: 'DSH-2026-ABCDEF' }));
    const v = await createSslcommerzGateway('store1', PASSWORD, false, f.impl).validate('2511301234abcdEFG');
    expect(v.status).toBe('VALID');
    const url = new URL(f.calls[0]?.url ?? '');
    expect(`${url.origin}${url.pathname}`).toBe('https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php');
    expect(f.calls[0]?.method).toBe('GET');
    expect(Object.fromEntries(url.searchParams)).toEqual({ val_id: '2511301234abcdEFG', store_id: 'store1', store_passwd: PASSWORD, v: '1', format: 'json' });
  });

  it('queryByTransaction: GETs the Transaction Query API for the tran_id', async () => {
    const f = fakeFetch(() => json({ APIConnect: 'DONE', no_of_trans_found: 1, element: [{ val_id: 'V1', status: 'VALID', tran_id: 'DSH-2026-ABCDEF' }] }));
    const q = await createSslcommerzGateway('store1', PASSWORD, false, f.impl).queryByTransaction('DSH-2026-ABCDEF');
    expect(q.element?.[0]?.val_id).toBe('V1');
    const url = new URL(f.calls[0]?.url ?? '');
    expect(`${url.origin}${url.pathname}`).toBe('https://sandbox.sslcommerz.com/validator/api/merchantTransIDvalidationAPI.php');
    expect(Object.fromEntries(url.searchParams)).toEqual({ tran_id: 'DSH-2026-ABCDEF', store_id: 'store1', store_passwd: PASSWORD, v: '1', format: 'json' });
    await expect(createSslcommerzGateway('s', PASSWORD, false, f.impl).queryByTransaction('a&b=c')).rejects.toBeInstanceOf(GatewayError);
  });

  it('cleans credentials pasted with spaces or quotes', async () => {
    expect(cleanCredential('  store1 ')).toBe('store1');
    expect(cleanCredential('"store1"')).toBe('store1');
    expect(cleanCredential("' pass@1 '")).toBe('pass@1');
    expect(cleanCredential('pa"ss')).toBe('pa"ss');
    const f = fakeFetch(() => json({ status: 'SUCCESS', GatewayPageURL: 'https://sandbox.sslcommerz.com/x' }));
    await createSslcommerzGateway(' "store1" ', ` ${PASSWORD}\n`, false, f.impl).init(REQUEST);
    const sent = new URLSearchParams(f.calls[0]?.body ?? '');
    expect([sent.get('store_id'), sent.get('store_passwd')]).toEqual(['store1', PASSWORD]);
  });

  it('isValidStatus accepts VALID and VALIDATED in any case', () => {
    expect(['VALID', 'validated', ' Valid '].map(isValidStatus)).toEqual([true, true, true]);
    expect(['INVALID_TRANSACTION', 'FAILED', '', undefined].map(isValidStatus)).toEqual([false, false, false, false]);
  });

  it('refuses a malformed val_id without calling the gateway', async () => {
    const f = fakeFetch(() => json({}));
    await expect(createSslcommerzGateway('s', PASSWORD, false, f.impl).validate('a&store_id=x')).rejects.toBeInstanceOf(GatewayError);
    expect(f.calls).toHaveLength(0);
  });

  it('reports the network cause, never the password', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ENOTFOUND sandbox.sslcommerz.com ${PASSWORD}`), { code: 'ENOTFOUND' }) });
    }) as typeof fetch;
    const err = await createSslcommerzGateway('s', PASSWORD, false, impl).init(REQUEST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as Error).message).toContain('SSLCommerz init: fetch failed (ENOTFOUND getaddrinfo ENOTFOUND sandbox.sslcommerz.com');
    expect((err as Error).message).not.toContain(PASSWORD);
  });

  it('reports a timeout plainly', async () => {
    const impl = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    await expect(createSslcommerzGateway('s', PASSWORD, false, impl).init(REQUEST)).rejects.toThrow('SSLCommerz init: timed out after 20000 ms');
  });

  it('reports HTTP errors and non-JSON bodies (such as a firewall page) with a snippet', async () => {
    const http = fakeFetch(() => new Response('Service Unavailable', { status: 503 }));
    await expect(createSslcommerzGateway('s', PASSWORD, false, http.impl).init(REQUEST)).rejects.toThrow('SSLCommerz init: HTTP 503 Service Unavailable');

    const html = fakeFetch(() => new Response('<html><body>Access denied</body></html>', { status: 200 }));
    await expect(createSslcommerzGateway('s', PASSWORD, false, html.impl).init(REQUEST)).rejects.toThrow(
      'SSLCommerz init: expected JSON, got <html><body>Access denied</body></html>',
    );
  });

  it('passes SSLCommerz refusals through for the caller to report', async () => {
    const f = fakeFetch(() => json({ status: 'FAILED', failedreason: 'Store Credential Error Or Store is De-active' }));
    const res = await createSslcommerzGateway('s', PASSWORD, false, f.impl).init(REQUEST);
    expect(res).toEqual({ status: 'FAILED', failedreason: 'Store Credential Error Or Store is De-active' });
  });
});
