import type { AppConfig } from './config.js';
import type { AppContext } from './context.js';
import { openDatabase } from './db/client.js';
import { ServerCrypto } from './lib/crypto.js';
import { checkDistributionFlags, scoreDuplicates } from './services/analysis.js';
import { escalateOverdue } from './services/emergency.js';
import { createMediaStorage } from './services/media-storage.js';
import { JobWorker } from './services/jobs.js';
import { runRetention } from './services/retention.js';
import { createFirebasePhoneVerifier } from './services/firebase-phone.js';
import { createPayoutRegistry } from './services/payouts.js';
import { createSslcommerzGateway } from './services/sslcommerz.js';

export interface Runtime {
  ctx: AppContext;
  worker: JobWorker;
  close(): Promise<void>;
}

export async function createRuntime(config: AppConfig, options: { now?: () => Date; pollMs?: number } = {}): Promise<Runtime> {
  const handle = await openDatabase(config.DATABASE_URL);
  let worker: JobWorker | null = null;
  const now = options.now ?? (() => new Date());
  const ctx: AppContext = {
    db: handle.db,
    handle,
    config,
    crypto: new ServerCrypto(config.PHONE_PEPPER, config.DATA_MASTER_KEY),
    now,
    kickJobs: () => worker?.kick(),
    payments:
      config.SSLCOMMERZ_STORE_ID && config.SSLCOMMERZ_STORE_PASSWORD
        ? createSslcommerzGateway(config.SSLCOMMERZ_STORE_ID, config.SSLCOMMERZ_STORE_PASSWORD, config.SSLCOMMERZ_IS_LIVE)
        : null,
    payouts: createPayoutRegistry({ nodeEnv: config.NODE_ENV, sandbox: config.PAYOUT_SANDBOX }),
    phoneVerifier: createFirebasePhoneVerifier(config.FIREBASE_PROJECT_ID, { now }),
    media: createMediaStorage(config),
  };
  worker = new JobWorker(
    ctx,
    {
      'duplicates.score': scoreDuplicates,
      'flags.check': checkDistributionFlags,
      'retention.run': async (c) => {
        await runRetention(c);
      },
      // SOS requests nobody has taken within the configured minutes are escalated (one sweep covers all due).
      'sos.escalate': async (c) => {
        await escalateOverdue(c);
      },
    },
    options.pollMs,
  );
  return {
    ctx,
    worker,
    close: async () => {
      await worker?.stop();
      await handle.close();
    },
  };
}
