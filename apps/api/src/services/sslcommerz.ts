import { createRequire } from 'node:module';

/**
 * SSLCommerz checkout through the official `sslcommerz-lts` package.
 *
 * The package is CommonJS (node-fetch 2, form-data), so it is loaded with `createRequire` instead of
 * `import`:
 *  - tsup keeps it external, instead of inlining CommonJS that calls `require('stream')` into the ESM
 *    bundle, where that throws "Dynamic require of ... is not supported" on Vercel;
 *  - Vercel's file tracer follows `createRequire(import.meta.url)` plus a literal `require('...')`,
 *    so the package ships with the function (services/pdf.ts relies on the same pattern);
 *  - it loads on first use, so a cold start that takes no donation never reads it, and a load
 *    failure becomes a 503 on the payment routes rather than an API that does not boot.
 */
const require = createRequire(import.meta.url);

interface SslcommerzSdk {
  init(data: Record<string, unknown>): Promise<unknown>;
  validate(data: { val_id: string }): Promise<unknown>;
}
type SslcommerzCtor = new (storeId: string, storePassword: string, live?: boolean) => SslcommerzSdk;

let sdkCtor: SslcommerzCtor | null = null;
function loadSdk(): SslcommerzCtor {
  if (!sdkCtor) {
    try {
      sdkCtor = require('sslcommerz-lts') as SslcommerzCtor;
    } catch (err) {
      throw new GatewayError(`sslcommerz-lts could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return sdkCtor;
}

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

/** The gateway could not be reached or answered something that is not JSON. */
export class GatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayError';
  }
}

/** Below Vercel's 30 s function limit, so a slow gateway yields a clean error rather than a killed function. */
const TIMEOUT_MS = 20_000;

async function call<T>(label: string, run: () => Promise<unknown>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GatewayError(`${label} timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([run(), timeout]);
    // sslcommerz-lts resolves with the error (`.catch(err => err)`) when the request or the JSON parse fails.
    if (result instanceof Error) throw new GatewayError(`${label} failed: ${result.message}`);
    if (!result || typeof result !== 'object') throw new GatewayError(`${label} returned no JSON object`);
    return result as T;
  } finally {
    clearTimeout(timer);
  }
}

/** A validation id as SSLCommerz issues it; anything else is not sent on (the SDK puts it in a URL unencoded). */
export const VAL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function createSslcommerzGateway(storeId: string, storePassword: string, live: boolean): PaymentGateway {
  let sdk: SslcommerzSdk | null = null;
  const client = () => {
    sdk ??= new (loadSdk())(storeId, storePassword, live);
    return sdk;
  };
  return {
    live,
    init: (request) => call<GatewayInitResult>('SSLCommerz init', () => client().init({ ...request })),
    validate: (valId) => {
      if (!VAL_ID_RE.test(valId)) return Promise.reject(new GatewayError('malformed val_id'));
      return call<GatewayValidation>('SSLCommerz validation', () => client().validate({ val_id: valId }));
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
