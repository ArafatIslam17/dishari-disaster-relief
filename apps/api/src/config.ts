import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

/** Repository root (two levels above apps/api/src or apps/api/dist). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export function loadEnvFile(): void {
  const file = resolve(REPO_ROOT, '.env');
  if (existsSync(file)) loadDotenv({ path: file, quiet: true });
}

const base64Key = z
  .string()
  .refine((v) => !v.startsWith('CHANGE_ME'), 'still a placeholder - generate a value (see .env.example)')
  .refine((v) => Buffer.from(v, 'base64').length >= 32, 'must be at least 32 random bytes, base64-encoded');

/** A true/false switch. Surrounding spaces and case are ignored ("True " from a dashboard paste is true). */
const flag = (def: 'true' | 'false') =>
  z
    .preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() || undefined : v), z.enum(['true', 'false']).default(def))
    .transform((v) => v === 'true');

/** Optional text where a blank value (`KEY=` in .env) counts as unset. */
const optionalText = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().default(4000),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  /**
   * Also allow https://<name>.trycloudflare.com origins (Cloudflare quick tunnels, for demos on a
   * phone). Defaults to on outside production and off in production.
   */
  CORS_ALLOW_TUNNELS: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  COOKIE_SECURE: flag('false'),
  TRUST_PROXY: flag('false'),
  JWT_SECRET: base64Key,
  PHONE_PEPPER: base64Key,
  DATA_MASTER_KEY: base64Key,
  RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  SYNC_STALE_HOURS: z.coerce.number().int().min(1).default(24),
  BACKUP_DIR: z.string().default('./backups'),
  BACKUP_DAILY: flag('true'),
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).default(14),
  /** Serve the built PWA from the API (single origin in production). */
  WEB_DIST: z.string().optional(),
  RATE_LIMIT_MAX: z.coerce.number().int().min(10).default(600),
  /**
   * Firebase project whose Phone Auth ID tokens prove a sign-up's mobile number (audience and
   * issuer check). Every registration needs one; there is no switch to turn the OTP off.
   */
  FIREBASE_PROJECT_ID: z
    .string()
    .optional()
    .transform((v) => v?.trim() || 'dishari-auth')
    .pipe(z.string().regex(/^[a-z0-9-]{4,40}$/, 'must be a Firebase project id such as dishari-auth')),
  /** SSLCommerz store credentials. Without both, donations answer 503 payment_gateway_unconfigured. */
  SSLCOMMERZ_STORE_ID: optionalText,
  SSLCOMMERZ_STORE_PASSWORD: optionalText,
  /** false: sandbox.sslcommerz.com (test cards, no real money); true: securepay.sslcommerz.com. */
  SSLCOMMERZ_IS_LIVE: flag('false'),
  /**
   * Relief fund withdrawals at or above this amount (whole BDT) need a second person's approval
   * (maker-checker). 0 means every withdrawal needs one; that is the default.
   */
  FINANCE_APPROVAL_THRESHOLD_BDT: z.coerce.number().int().min(0).default(0),
  /** Largest single withdrawal in whole BDT. */
  FINANCE_MAX_WITHDRAWAL_BDT: z.coerce.number().int().min(1).default(5_000_000),
  /** Simulated payout provider (moves no money). Default: on outside production, off in production. */
  PAYOUT_SANDBOX: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  /**
   * Where SOS photos and videos are stored (never in PostgreSQL). `local`: files under MEDIA_DIR on
   * this server (development and self-hosted servers). `s3`: an S3-compatible bucket (AWS S3,
   * Cloudflare R2, Supabase Storage, MinIO). `none`: media uploads are off; SOS reports still work.
   * Default: s3 when S3_BUCKET is set, otherwise local.
   */
  MEDIA_STORAGE: z.enum(['local', 's3', 'none']).optional(),
  MEDIA_DIR: z.string().default('./media-store'),
  S3_ENDPOINT: optionalText,
  S3_REGION: z
    .string()
    .optional()
    .transform((v) => v?.trim() || 'us-east-1'),
  S3_BUCKET: optionalText,
  S3_ACCESS_KEY_ID: optionalText,
  S3_SECRET_ACCESS_KEY: optionalText,
  /** Path-style URLs (https://endpoint/bucket/key): needed by R2, MinIO and Supabase. */
  S3_FORCE_PATH_STYLE: flag('true'),
});

export type AppConfig = Omit<z.infer<typeof envSchema>, 'CORS_ALLOW_TUNNELS' | 'MEDIA_STORAGE'> & {
  CORS_ALLOW_TUNNELS: boolean;
  MEDIA_STORAGE: 'local' | 's3' | 'none';
};

/** An https origin on a Cloudflare quick tunnel, such as https://calm-river-1234.trycloudflare.com. */
export function isTunnelOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' && u.hostname.endsWith('.trycloudflare.com') && u.origin === origin;
  } catch {
    return false;
  }
}

/** A browser origin the API accepts (strict CORS): a configured origin, or a dev tunnel when allowed. */
export function isAllowedOrigin(config: Pick<AppConfig, 'CORS_ORIGINS' | 'CORS_ALLOW_TUNNELS'>, origin: string): boolean {
  return config.CORS_ORIGINS.includes(origin) || (config.CORS_ALLOW_TUNNELS && isTunnelOrigin(origin));
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration (.env):\n${lines.join('\n')}`);
  }
  const cfg: AppConfig = {
    ...parsed.data,
    CORS_ALLOW_TUNNELS: parsed.data.CORS_ALLOW_TUNNELS ?? parsed.data.NODE_ENV !== 'production',
    MEDIA_STORAGE: parsed.data.MEDIA_STORAGE ?? (parsed.data.S3_BUCKET ? 's3' : 'local'),
  };
  if (cfg.NODE_ENV === 'production' && !cfg.COOKIE_SECURE) {
    throw new Error('COOKIE_SECURE must be true in production (the API must be served over HTTPS).');
  }
  if (cfg.MEDIA_STORAGE === 's3') {
    const missing = (['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const).filter((k) => !cfg[k]);
    if (missing.length > 0) throw new Error(`Invalid environment configuration (.env):\n  MEDIA_STORAGE=s3 needs ${missing.join(', ')}`);
    try {
      if (new URL(cfg.S3_ENDPOINT as string).protocol !== 'https:' && cfg.NODE_ENV === 'production') throw new Error('https');
    } catch {
      throw new Error('Invalid environment configuration (.env):\n  S3_ENDPOINT: must be an https:// URL such as https://<account>.r2.cloudflarestorage.com');
    }
  }
  return cfg;
}
