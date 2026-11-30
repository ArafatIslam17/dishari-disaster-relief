/**
 * SSLCommerz checkout over its documented REST endpoints, with Node's built-in fetch:
 *  - session:    POST {host}/gwprocess/v4/api.php                    (form-encoded)
 *  - validation: GET  {host}/validator/api/validationserverAPI.php    (query string)
 * where {host} is https://sandbox.sslcommerz.com, or https://securepay.sslcommerz.com when live.
 *
 * This replaces the `sslcommerz-lts` package. It was CommonJS on node-fetch 2 / form-data 2, had to be
 * loaded through createRequire to survive the ESM bundle, depended on Vercel's file tracer finding it,
 * and swallowed network errors. Native fetch removes all of that: nothing to trace, nothing to load.
 *
 * Every failure becomes a GatewayError whose message says what happened (network cause, timeout,
 * HTTP status, non-JSON body) with the store password redacted, so it is safe to log and return.
 */

/** The fields Dishari sends to /gwprocess/v4/api.php (all mandatory for SSLCommerz v4 unless marked). */
export interface GatewayInitRequest {
  tran_id: string;
  total_amount: number;
  currency: 'BDT';
  success_url: string;
  fail_url: string;
  cancel_url: string;
  ipn_url: string;
  product_name: string;
  product_category: string;
  product_profile: 'non-physical-goods';
  shipping_method: 'NO';
  num_of_item: number;
  cus_name: string;
  cus_email: string;
  cus_phone: string;
  cus_add1: string;
  cus_city: string;
  cus_postcode: string;
  cus_country: string;
  /** Pass-through value returned on every callback (optional). */
  value_a?: string;
}

export interface GatewayInitResult {
  status?: string; // SUCCESS | FAILED
  failedreason?: string;
  sessionkey?: string;
  GatewayPageURL?: string;
}

/** Answer of the validation API (validationserverAPI.php). Only the fields Dishari reads. */
export interface GatewayValidation {
  status?: string; // VALID | VALIDATED | INVALID_TRANSACTION
  tran_id?: string;
  val_id?: string;
  amount?: string;
  /** Settlement currency; currency_type / currency_amount are what the merchant asked for. */
  currency?: string;
  currency_type?: string;
  currency_amount?: string;
  card_type?: string;
  bank_tran_id?: string;
  risk_level?: string;
}

export interface PaymentGateway {
  /** false: sandbox.sslcommerz.com; true: securepay.sslcommerz.com. */
  readonly live: boolean;
  init(request: GatewayInitRequest): Promise<GatewayInitResult>;
  validate(valId: string): Promise<GatewayValidation>;
}

/** The gateway could not be reached or did not answer with JSON. The message is safe to log and show. */
export class GatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayError';
  }
}

export const SSLCOMMERZ_HOSTS = { sandbox: 'https://sandbox.sslcommerz.com', live: 'https://securepay.sslcommerz.com' } as const;

/** Below Vercel's 30 s function limit, so a slow gateway yields a clean error rather than a killed function. */
const TIMEOUT_MS = 20_000;

/** A validation id as SSLCommerz issues it; anything else is not sent on. */
export const VAL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** "fetch failed" alone says nothing; undici puts the real reason (ENOTFOUND, ECONNRESET, a TLS error) in `cause`. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return `timed out after ${TIMEOUT_MS} ms`;
  const cause = err.cause as { code?: string; message?: string } | undefined;
  const detail = cause ? [cause.code, cause.message].filter(Boolean).join(' ') : '';
  return detail ? `${err.message} (${detail})` : err.message;
}

function snippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat || '(empty body)';
}

export function createSslcommerzGateway(storeId: string, storePassword: string, live: boolean, fetchImpl: typeof fetch = fetch): PaymentGateway {
  const host = live ? SSLCOMMERZ_HOSTS.live : SSLCOMMERZ_HOSTS.sandbox;
  const redact = (text: string) => (storePassword ? text.split(storePassword).join('***') : text);

  async function callJson<T>(label: string, url: string, init: RequestInit): Promise<T> {
    let text: string;
    let status: number;
    try {
      const res = await fetchImpl(url, { ...init, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = res.status;
      text = await res.text();
    } catch (err) {
      throw new GatewayError(redact(`${label}: ${describe(err)}`));
    }
    if (status < 200 || status >= 300) throw new GatewayError(redact(`${label}: HTTP ${status} ${snippet(text)}`));
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new GatewayError(redact(`${label}: expected JSON, got ${snippet(text)}`));
    }
    if (!json || typeof json !== 'object') throw new GatewayError(redact(`${label}: expected a JSON object, got ${snippet(text)}`));
    return json as T;
  }

  return {
    live,
    init: (request) => {
      const form = new URLSearchParams({ store_id: storeId, store_passwd: storePassword });
      for (const [key, value] of Object.entries(request)) if (value !== undefined && value !== null) form.append(key, String(value));
      // A URLSearchParams body is sent as application/x-www-form-urlencoded;charset=UTF-8.
      return callJson<GatewayInitResult>('SSLCommerz init', `${host}/gwprocess/v4/api.php`, { method: 'POST', body: form });
    },
    validate: (valId) => {
      if (!VAL_ID_RE.test(valId)) return Promise.reject(new GatewayError('SSLCommerz validation: malformed val_id'));
      const query = new URLSearchParams({ val_id: valId, store_id: storeId, store_passwd: storePassword, v: '1', format: 'json' });
      return callJson<GatewayValidation>('SSLCommerz validation', `${host}/validator/api/validationserverAPI.php?${query}`, { method: 'GET' });
    },
  };
}

export type PaymentMethod = 'bkash' | 'nagad' | 'rocket' | 'visa' | 'mastercard';

/**
 * The receipt's payment method from SSLCommerz's `card_type`, such as "BKASH-BKash",
 * "DBBLMOBILEB-Dbbl Mobile Banking" (Rocket) or "VISA-Dutch Bangla". Other channels (AMEX, internet
 * banking) return null; the raw card_type is kept in gateway_card_type for the receipt.
 */
export function paymentMethodOf(cardType: string | undefined | null): PaymentMethod | null {
  const brand = (cardType ?? '').split('-')[0]?.trim().toUpperCase() ?? '';
  if (brand.startsWith('BKASH')) return 'bkash';
  if (brand.startsWith('NAGAD')) return 'nagad';
  if (brand.startsWith('ROCKET') || brand.startsWith('DBBLMOBILE')) return 'rocket';
  if (brand.startsWith('VISA')) return 'visa';
  if (brand.startsWith('MASTER')) return 'mastercard';
  return null;
}
