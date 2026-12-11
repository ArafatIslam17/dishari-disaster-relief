import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { isAllowedOrigin } from './config.js';
import type { AppContext } from './context.js';
import { schemaStatus } from './db/schema-status.js';
import { AppError } from './lib/errors.js';
import { adminRoutes } from './routes/admin.js';
import { auditRoutes } from './routes/audit.js';
import { authRoutes } from './routes/auth.js';
import { coverageRoutes } from './routes/coverage.js';
import { donationRoutes } from './routes/donations.js';
import { emergencyRoutes } from './routes/emergencies.js';
import { financeRoutes } from './routes/finance.js';
import { publicRoutes } from './routes/public.js';
import { householdRoutes } from './routes/households.js';
import { memberRoutes } from './routes/members.js';
import { notificationRoutes } from './routes/notifications.js';
import { operationRoutes } from './routes/operations.js';
import { paymentRoutes } from './routes/payments.js';
import { reportRoutes } from './routes/reports.js';
import { reviewRoutes } from './routes/reviews.js';
import { syncRoutes } from './routes/sync.js';

export async function buildApp(ctx: AppContext, options: { logger?: boolean } = {}): Promise<FastifyInstance> {
  // SOS photos and videos: an S3-compatible bucket's origin (presigned URLs), or none for local storage.
  const mediaOrigins = ctx.media?.origins ?? [];
  const app = Fastify({
    trustProxy: ctx.config.TRUST_PROXY,
    bodyLimit: 1024 * 1024,
    logger: options.logger
      ? {
          level: 'info',
          // No PII in logs: only method, path (no query string) and status are logged.
          serializers: {
            req: (req) => ({ method: req.method, path: req.url.split('?')[0] }),
            res: (res) => ({ statusCode: res.statusCode }),
          },
          redact: ['req.headers.authorization', 'req.headers.cookie'],
        }
      : false,
  });

  app.decorate('ctx', ctx);
  app.decorateRequest('auth', null);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // Sign-up OTP: Firebase Phone Auth loads Google reCAPTCHA (script + iframe) and calls the
        // Identity Toolkit API from the browser.
        scriptSrc: ["'self'", 'https://www.google.com/recaptcha/', 'https://www.gstatic.com/recaptcha/', 'https://apis.google.com'],
        frameSrc: ['https://www.google.com/recaptcha/', 'https://recaptcha.google.com', `https://${ctx.config.FIREBASE_PROJECT_ID}.firebaseapp.com`],
        styleSrc: ["'self'"],
        // Map tiles for the live operation map (OpenStreetMap, no API key).
        imgSrc: ["'self'", 'data:', 'blob:', 'https://tile.openstreetmap.org', ...mediaOrigins],
        mediaSrc: ["'self'", 'blob:', ...mediaOrigins],
        fontSrc: ["'self'"],
        connectSrc: ["'self'", 'https://identitytoolkit.googleapis.com', 'https://securetoken.googleapis.com', 'https://www.google.com/recaptcha/', ...mediaOrigins],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: ctx.config.COOKIE_SECURE ? [] : null,
      },
    },
    hsts: ctx.config.COOKIE_SECURE ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginEmbedderPolicy: false,
  });
  await app.register(cors, {
    origin: (origin, cb) => {
      // Same-origin requests and non-browser clients send no Origin header.
      if (!origin || isAllowedOrigin(ctx.config, origin)) cb(null, true);
      else cb(new AppError(403, 'cors_origin_denied'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Relief-Client'],
    maxAge: 600,
  });
  await app.register(cookie);
  await app.register(compress, { global: true, threshold: 1024 });
  await app.register(rateLimit, {
    global: true,
    max: ctx.config.RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    allowList: ctx.config.NODE_ENV === 'test' ? () => true : undefined,
  });

  app.setErrorHandler(async (rawError, request, reply) => {
    const error = rawError as Error & { statusCode?: number; code?: string };
    if (error instanceof ZodError) {
      return reply.status(400).send({
        code: 'validation_failed',
        issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({ code: error.code, details: error.details });
    }
    const status = error.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ code: error.code ?? 'bad_request' });
    }
    // node-postgres errors carry the SQLSTATE (Drizzle wraps them in `cause`): log it so the cause is
    // visible in the function logs instead of only "Something went wrong".
    const pg = ((error as { cause?: unknown }).cause ?? error) as { code?: unknown; message?: string; detail?: string };
    const sqlState = typeof pg.code === 'string' && /^[0-9A-Z]{5}$/.test(pg.code) ? pg.code : undefined;
    const route = request.routeOptions.url ?? request.url.split('?')[0];
    if (sqlState === '42703' || sqlState === '42P01') {
      // Undefined column / table: the code is newer than the database. Vercel never migrates on deploy.
      const message = pg.message ?? error.message;
      const missing = /(?:column|relation) "([^"]+)"(?: of relation "([^"]+)")?/.exec(message);
      const details = {
        reason: sqlState === '42703' ? 'missing_column' : 'missing_table',
        sqlState,
        missing: missing ? (missing[2] ? `${missing[2]}.${missing[1]}` : missing[1]) : null,
        pendingMigrations: [] as string[],
        fix: 'Run `pnpm db:migrate` against the DATABASE_URL this deployment uses.',
      };
      try {
        details.pendingMigrations = (await schemaStatus(ctx.db)).pending;
      } catch {
        /* the original error is what matters */
      }
      request.log.error({ route, ...details, db: message }, 'database schema is behind the code: run `pnpm db:migrate` against this DATABASE_URL');
      return reply.status(503).send({ code: 'database_schema_outdated', details });
    }
    request.log.error({ route, sqlState, err: { message: error.message, detail: pg.detail, stack: error.stack } }, 'unhandled error');
    return reply.status(500).send({ code: 'internal_error' });
  });

  app.get('/api/health', async () => {
    await ctx.db.execute(sql`select 1`);
    // schema.upToDate false: this deployment's database still needs `pnpm db:migrate`.
    // payments.configured false: SSLCOMMERZ_STORE_ID / SSLCOMMERZ_STORE_PASSWORD are not set.
    return {
      ok: true,
      time: ctx.now().toISOString(),
      schema: await schemaStatus(ctx.db),
      payments: { configured: !!ctx.payments, live: ctx.payments?.live ?? null },
      // media.driver null: MEDIA_STORAGE=none, so SOS photos and videos cannot be uploaded (SOS reports still work).
      media: { driver: ctx.media?.driver ?? null },
    };
  });

  await app.register(authRoutes);
  await app.register(memberRoutes);
  await app.register(adminRoutes);
  await app.register(operationRoutes);
  await app.register(syncRoutes);
  await app.register(householdRoutes);
  await app.register(reviewRoutes);
  await app.register(notificationRoutes);
  await app.register(coverageRoutes);
  await app.register(auditRoutes);
  await app.register(reportRoutes);
  await app.register(donationRoutes);
  await app.register(paymentRoutes);
  await app.register(financeRoutes);
  await app.register(publicRoutes);
  await app.register(emergencyRoutes);

  // Production: serve the built PWA from the same origin (strict CORS, one HTTPS endpoint).
  const webDist = ctx.config.WEB_DIST ? resolve(ctx.config.WEB_DIST) : null;
  if (webDist && existsSync(resolve(webDist, 'index.html'))) {
    // Loaded only when needed: @fastify/static is CommonJS and require()s the ESM-only
    // content-disposition, which crashes runtimes without require(esm), such as Vercel's.
    // Vercel serves the PWA itself and never sets WEB_DIST.
    const { default: fastifyStatic } = await import('@fastify/static');
    await app.register(fastifyStatic, { root: webDist, wildcard: false, index: ['index.html'] });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) return reply.status(404).send({ code: 'not_found' });
      return reply.sendFile('index.html');
    });
  } else {
    app.setNotFoundHandler((_request, reply) => reply.status(404).send({ code: 'not_found' }));
  }

  return app;
}
