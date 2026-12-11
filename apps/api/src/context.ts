import type { AppConfig } from './config.js';
import type { Db, DbHandle } from './db/client.js';
import type { ServerCrypto } from './lib/crypto.js';
import type { PhoneVerifier } from './services/firebase-phone.js';
import type { MediaStorage } from './services/media-storage.js';
import type { PayoutRegistry } from './services/payouts.js';
import type { PaymentGateway } from './services/sslcommerz.js';

import type { Role } from '@relief/shared';

export interface AppContext {
  db: Db;
  handle: DbHandle;
  config: AppConfig;
  crypto: ServerCrypto;
  /** Injectable clock (tests move time forward for lockout, retention and the 24-hour rules). */
  now(): Date;
  /** Wakes the job worker after work is queued (duplicate scoring within 2 minutes, UC18 QR2). */
  kickJobs(): void;
  /** SSLCommerz client; null when the store credentials are not configured. Tests swap in a fake. */
  payments: PaymentGateway | null;
  /** Outgoing payout providers (bank / MFS). Tests swap in fakes. */
  payouts: PayoutRegistry;
  /** Checks Firebase Phone Auth ID tokens at sign-up. Tests swap in one keyed to a local signing key. */
  phoneVerifier: PhoneVerifier;
  /** Object storage for SOS photos and videos; null when MEDIA_STORAGE=none (uploads off, SOS still works). */
  media: MediaStorage | null;
}

export interface AuthInfo {
  userId: string;
  role: Role;
  organisationId: string | null;
  deviceId: string | null;
  fullName: string;
  mustChangePassword: boolean;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    auth: AuthInfo | null;
  }
}
