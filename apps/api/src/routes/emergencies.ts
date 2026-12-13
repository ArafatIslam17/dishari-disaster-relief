/**
 * Emergency SOS & volunteer rescue coordination API (/api/sos/*).
 *
 * An Observer reports an SOS in an operation they were invited to. The record is created at once,
 * with whatever location is available, as `pending`, and the operation's volunteers, coordinators and
 * administrators are notified in the same transaction. Photos and videos are uploaded afterwards,
 * one by one; a failed upload never touches the SOS itself.
 *
 * Every state change is validated on the server (EMERGENCY_TRANSITIONS), written to the append-only
 * emergency_status_event history and the audit trail, and runs under a row lock. Claiming an SOS is
 * one conditional UPDATE, so two volunteers can never both take the same one.
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import { sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  EMERGENCY_MEDIA_LIMITS,
  availabilitySchema,
  canTransition,
  createEmergencySchema,
  createPublicEmergencySchema,
  defaultPriority,
  emergencyAssignSchema,
  emergencyListQuerySchema,
  emergencyMediaInitSchema,
  emergencyPatchSchema,
  emergencyReasonSchema,
  emergencySettingsSchema,
  emergencyStatusSchema,
  mediaKindOf,
  mediaMaxBytes,
  sniffMatches,
  sniffMediaType,
  uuidSchema,
  uuidv7,
  type EmergencySettings,
  type EmergencyStatus,
  type Role,
} from '@relief/shared';
import { z } from 'zod';
import { assertActive, authOf, operationAccess, requireAuth, requireOperationAdmin } from '../auth/guard.js';
import type { AuthInfo } from '../context.js';
import { query, queryOne, type DbOrTx, type Tx } from '../db/client.js';
import { SYSTEM_ACTOR, audit } from '../lib/audit.js';
import { AppError, badRequest, conflictError, forbidden, notFound } from '../lib/errors.js';
import { parse } from '../lib/validate.js';
import {
  EMERGENCY_SELECT,
  OPEN_SQL,
  actorOf,
  escalationRecipients,
  isTerminal,
  loadEmergencyRow,
  loadScope,
  loadSettings,
  loadVisible,
  notifySos,
  permissionsFor,
  present,
  recordStatusEvent,
  relationIn,
  relationTo,
  responderRecipients,
  scheduleEscalation,
  sweepIfDue,
  visibilityFilter,
  type EmergencyRow,
  type Relation,
} from '../services/emergency.js';
import { LocalMediaStorage, mediaKey } from '../services/media-storage.js';

const idParams = z.object({ id: uuidSchema });
const mediaParams = z.object({ id: uuidSchema, mediaId: uuidSchema });
const opQuery = z.object({ operationId: uuidSchema.optional() });
const signedQuery = z.object({ exp: z.coerce.number().int(), sig: z.string().min(10).max(100) });

const PRIORITY_RANK = sql`case e.priority when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`;
const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const newReference = () => `SOS-${Array.from({ length: 6 }, () => REF_ALPHABET[randomInt(REF_ALPHABET.length)]).join('')}`;

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}

function checkVersion(row: EmergencyRow, version: number | undefined): void {
  if (version !== undefined && version !== row.version) throw conflictError('sos_changed', { version: row.version });
}

// A public (no account) reporter cannot receive in-app notifications; staff reach them by phone.
const reporterOf = (row: EmergencyRow) => (row.reporter_id ? [{ id: row.reporter_id, role: 'OBSERVER' as Role }] : []);
const assigneeOf = (row: EmergencyRow) => [{ id: row.assigned_volunteer_id as string, role: row.assignee_role ?? ('FIELD_VOLUNTEER' as Role) }];

export async function emergencyRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;
  const anyone = requireAuth(ctx);
  const observer = requireAuth(ctx, 'OBSERVER');
  const field = requireAuth(ctx, 'FIELD_VOLUNTEER', 'GROUP_COORDINATOR');
  const staff = requireAuth(ctx, 'GROUP_COORDINATOR', 'OPERATION_ADMINISTRATOR', 'SYSTEM_ADMINISTRATOR');
  const sysadmin = requireAuth(ctx, 'SYSTEM_ADMINISTRATOR');
  const media = ctx.media;

  // Raw uploads for the local storage driver arrive as a stream; the size is checked while writing.
  const mediaTypes = [...EMERGENCY_MEDIA_LIMITS.imageTypes, ...EMERGENCY_MEDIA_LIMITS.videoTypes];
  app.addContentTypeParser(mediaTypes, (_request, payload, done) => done(null, payload));

  // A public reporter has no session, so the create call hands back a short-lived token that lets this
  // browser (and only it) attach photos and videos to the SOS it just made. HMAC over id and expiry.
  const GUEST_UPLOAD_TTL_SECONDS = 30 * 60;
  const guestKey = createHmac('sha256', Buffer.from(ctx.config.JWT_SECRET, 'base64')).update('relief:sos-guest-upload:v1').digest();
  const guestSig = (id: string, exp: number) => createHmac('sha256', guestKey).update(`${id}|${exp}`).digest('base64url');
  const guestToken = (id: string) => {
    const exp = Math.floor(ctx.now().getTime() / 1000) + GUEST_UPLOAD_TTL_SECONDS;
    return `${exp}.${guestSig(id, exp)}`;
  };
  function assertGuestToken(id: string, token: string): void {
    const [expText = '', sig = ''] = token.split('.');
    const exp = Number(expText);
    const expected = Buffer.from(guestSig(id, exp));
    const given = Buffer.from(sig);
    if (!Number.isInteger(exp) || exp * 1000 < ctx.now().getTime() || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw forbidden('media_link_expired');
    }
  }
  const guestUpload = (id: string) => (media ? { emergencyId: id, token: guestToken(id) } : null);

  /** The SOS as the caller sees it, freshly read. */
  async function view(auth: AuthInfo, id: string) {
    const { row, relation } = await loadVisible(ctx, auth, id);
    return present(auth, relation, row, await loadSettings(ctx.db), !!media);
  }

  /**
   * Runs a change on one SOS under a row lock: the row is re-read inside the transaction, so every
   * check below sees the state the change will be applied to.
   */
  async function withLocked<T>(
    auth: AuthInfo,
    id: string,
    fn: (tx: Tx, row: EmergencyRow, relation: Relation, settings: EmergencySettings) => Promise<T>,
  ): Promise<T> {
    return ctx.db.transaction(async (tx) => {
      const locked = await queryOne(tx, sql`select 1 from emergency where emergency_id = ${id} for update`);
      if (!locked) throw notFound('sos_not_found');
      const row = await loadEmergencyRow(tx, id);
      const relation = await relationTo(ctx, auth, row, tx);
      if (!relation) throw notFound('sos_not_found');
      return fn(tx, row, relation, await loadSettings(tx));
    });
  }

  const bump = (tx: DbOrTx, id: string, set: SQL) =>
    tx.execute(sql`update emergency set ${set}, updated_at = ${ctx.now()}, version = version + 1 where emergency_id = ${id}`);

  // ------------------------------------------------------------------ configuration for clients
  app.get('/api/sos/config', { preHandler: anyone }, async () => {
    const settings = await loadSettings(ctx.db);
    return {
      sosEnabled: settings.sosEnabled,
      escalateAfterMinutes: settings.escalateAfterMinutes,
      media: { enabled: !!media, driver: media?.driver ?? null, limits: EMERGENCY_MEDIA_LIMITS },
    };
  });

  // Public page: whether visitors without an account can send an SOS right now. No session needed.
  app.get('/api/sos/public-config', async () => {
    const settings = await loadSettings(ctx.db);
    return { enabled: settings.sosEnabled && settings.publicSosEnabled, mediaEnabled: !!media, limits: EMERGENCY_MEDIA_LIMITS };
  });

  app.get('/api/sos/areas', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { operationId } = z.object({ operationId: uuidSchema }).parse(request.query);
    await operationAccess(ctx, auth, operationId);
    const areas = await query<Record<string, string | null>>(
      ctx.db,
      sql`select area_id as id, upazila, union_name as "union", ward, upazila_bn as "upazilaBn", union_bn as "unionBn"
            from area where operation_id = ${operationId} order by upazila, union_name, ward`,
    );
    return { areas };
  });

  // ------------------------------------------------------------------ create
  type NewSos = z.output<typeof createEmergencySchema>;
  type Reporter = { auth: AuthInfo } | { guest: { mobile: string; name?: string } };

  /**
   * Saves a new pending SOS and, in the same transaction, its first status event, its escalation
   * timer, the audit entry and the in-app notices to responders. `existing` finds an earlier SOS with
   * the same client request id (a retry or a raced duplicate), which is then returned instead.
   */
  async function insertEmergency(
    input: NewSos,
    settings: EmergencySettings,
    reporter: Reporter,
    existing: SQL,
  ): Promise<{ id: string; created: boolean }> {
    const auth = 'auth' in reporter ? reporter.auth : null;
    const guest = 'guest' in reporter ? reporter.guest : null;
    const now = ctx.now();
    const loc = input.location;
    // Honest location: a device fix keeps its accuracy; a placed pin claims none; an address has no coordinates.
    const source = loc ? loc.source : 'address';
    const deviceFix = loc?.source === 'map' ? input.deviceFix : undefined;
    const reportedAt = input.reportedAt && new Date(input.reportedAt) < now ? new Date(input.reportedAt) : now;
    const escalateDue = new Date(now.getTime() + settings.escalateAfterMinutes * 60_000);
    const priority = defaultPriority(input.category, input.peopleAffected);
    const id = uuidv7();

    for (let attempt = 0; ; attempt++) {
      const reference = newReference();
      try {
        const inserted = await ctx.db.transaction(async (tx) => {
          const rows = await query<{ id: string }>(
            tx,
            sql`insert into emergency (emergency_id, reference, operation_id, area_id, reporter_id, guest_name, guest_mobile, client_request_id,
                                       category, priority, status, description, assistance_needed, people_affected, additional_info,
                                       location_source, latitude, longitude, accuracy_m, location_captured_at, device_lat, device_lng,
                                       device_accuracy_m, address_text, escalate_due_at, reported_at, created_at, updated_at)
                values (${id}, ${reference}, ${input.operationId}, ${input.areaId ?? null}, ${auth?.userId ?? null},
                        ${guest?.name ?? null}, ${guest?.mobile ?? input.contactMobile ?? null}, ${input.clientRequestId},
                        ${input.category}, ${priority}, 'pending', ${input.description ?? null}, ${input.assistanceNeeded ?? null},
                        ${input.peopleAffected ?? null}, ${input.additionalInfo ?? null}, ${source},
                        ${loc ? loc.lat.toFixed(6) : null}, ${loc ? loc.lng.toFixed(6) : null},
                        ${loc?.source === 'gps' && loc.accuracyM !== undefined ? Math.round(loc.accuracyM) : null},
                        ${loc?.capturedAt ? new Date(loc.capturedAt) : null},
                        ${deviceFix ? deviceFix.lat.toFixed(6) : null}, ${deviceFix ? deviceFix.lng.toFixed(6) : null},
                        ${deviceFix ? Math.round(deviceFix.accuracyM) : null},
                        ${input.addressText ?? null}, ${escalateDue}, ${reportedAt}, ${now}, ${now})
                on conflict do nothing
                returning emergency_id as id`,
          );
          if (rows.length === 0) return false;
          const ref = { id, reference, category: input.category };
          await recordStatusEvent(tx, ref, null, 'pending', 'created', auth, null, ctx.now(), 'PUBLIC');
          await scheduleEscalation(tx, id, escalateDue);
          await audit(tx, ctx.crypto, auth ? actorOf(auth) : SYSTEM_ACTOR, {
            action: 'sos.created',
            entityType: 'emergency',
            entityId: id,
            operationId: input.operationId,
            // No description, coordinates, address or phone in the audit trail: only what kind of report it was.
            details: { reference, category: input.category, priority, locationSource: source, hasCoordinates: !!loc, public: !!guest },
          });
          await notifySos(tx, await responderRecipients(tx, input.operationId), 'sos.new', ref, { priority });
          const admins = (await escalationRecipients(tx, input.operationId, 0)).filter((r) => r.role === 'OPERATION_ADMINISTRATOR');
          await notifySos(tx, admins, 'sos.new', ref, { priority });
          return true;
        });
        if (inserted) {
          ctx.kickJobs();
          return { id, created: true };
        }
      } catch (err) {
        if (pgCode(err) !== '23505' || attempt >= 4) throw err;
      }
      // Nothing inserted: either a concurrent retry of the same request won, or the reference clashed.
      const raced = await queryOne<{ id: string }>(ctx.db, existing);
      if (raced) return { id: raced.id, created: false };
      if (attempt >= 4) throw new AppError(503, 'sos_reference_exhausted');
    }
  }

  async function assertAreaInOperation(input: NewSos): Promise<void> {
    if (!input.areaId) return;
    const area = await queryOne(ctx.db, sql`select 1 from area where area_id = ${input.areaId} and operation_id = ${input.operationId}`);
    if (!area) throw badRequest('area_not_in_operation');
  }

  // Create (Observer, signed in)
  app.post('/api/sos', { preHandler: observer, config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (request, reply) => {
    const auth = authOf(request);
    const input = parse(createEmergencySchema, request.body);
    const access = await operationAccess(ctx, auth, input.operationId);
    assertActive(access);
    const settings = await loadSettings(ctx.db);
    if (!settings.sosEnabled) throw new AppError(503, 'sos_disabled');

    // Duplicate protection: the same client request id always answers with the first SOS.
    const byRequest = sql`select emergency_id as id from emergency where reporter_id = ${auth.userId} and client_request_id = ${input.clientRequestId}`;
    const earlier = await queryOne<{ id: string }>(ctx.db, byRequest);
    if (earlier) return reply.status(200).send({ created: false, emergency: await view(auth, earlier.id) });

    const [{ open } = { open: 0 }] = await query<{ open: number }>(
      ctx.db,
      sql`select count(*)::int as open from emergency e where e.reporter_id = ${auth.userId} and ${OPEN_SQL}`,
    );
    if (open >= settings.maxOpenPerReporter) throw conflictError('too_many_open_sos', { max: settings.maxOpenPerReporter });
    await assertAreaInOperation(input);

    const { id, created } = await insertEmergency(input, settings, { auth }, byRequest);
    return reply.status(created ? 201 : 200).send({ created, emergency: await view(auth, id) });
  });

  /**
   * Create from the public page, by someone without an account. Nothing here reads a session. Because
   * anyone can call it: a per-address rate limit, a hidden honeypot field, a limit on open and recent
   * reports per phone number, an on/off switch for System Administrators, and no media upload (media
   * needs an account). It answers with the reference only; there is no tracking page without an account.
   */
  app.post('/api/sos/public', { config: { rateLimit: { max: 4, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const input = parse(createPublicEmergencySchema, request.body);
    // Bots fill hidden fields. Answer as if it worked, so they learn nothing, and store nothing.
    if (input.website) return reply.status(201).send({ created: true, reference: 'SOS-000000' });

    const settings = await loadSettings(ctx.db);
    if (!settings.sosEnabled || !settings.publicSosEnabled) throw new AppError(503, 'sos_disabled');
    const op = await queryOne<{ status: string }>(ctx.db, sql`select status from operation where operation_id = ${input.operationId}`);
    if (!op) throw notFound('operation_not_found');
    if (op.status !== 'active') throw forbidden('operation_closed');

    const byRequest = sql`select emergency_id as id from emergency where reporter_id is null and client_request_id = ${input.clientRequestId}`;
    const refOf = async (emergencyId: string) =>
      (await queryOne<{ reference: string; status: string }>(ctx.db, sql`select reference, status from emergency where emergency_id = ${emergencyId}`)) as { reference: string; status: string };
    const earlier = await queryOne<{ id: string }>(ctx.db, byRequest);
    if (earlier) return reply.status(200).send({ created: false, ...(await refOf(earlier.id)), upload: guestUpload(earlier.id) });

    const since = new Date(ctx.now().getTime() - 3_600_000);
    const [{ open, recent } = { open: 0, recent: 0 }] = await query<{ open: number; recent: number }>(
      ctx.db,
      sql`select count(*) filter (where ${OPEN_SQL})::int as open, count(*) filter (where e.created_at >= ${since})::int as recent
            from emergency e where e.reporter_id is null and e.guest_mobile = ${input.contactMobile}`,
    );
    if (open >= settings.maxOpenPerReporter) throw conflictError('too_many_open_sos', { max: settings.maxOpenPerReporter });
    if (recent >= 6) throw new AppError(429, 'sos_rate_limited');
    await assertAreaInOperation(input);

    const guest = { mobile: input.contactMobile, name: input.contactName };
    const { id, created } = await insertEmergency(input, settings, { guest }, byRequest);
    return reply.status(created ? 201 : 200).send({ created, ...(await refOf(id)), upload: guestUpload(id) });
  });

  // ------------------------------------------------------------------ list, stats, detail
  app.get('/api/sos', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const q = emergencyListQuerySchema.parse(request.query);
    await sweepIfDue(ctx);
    const where: SQL[] = [await visibilityFilter(ctx, auth)];
    if (q.operationId) where.push(sql`e.operation_id = ${q.operationId}`);
    switch (q.view) {
      case 'open':
        where.push(OPEN_SQL);
        break;
      case 'unassigned':
        where.push(sql`e.status in ('pending', 'escalated') and e.assigned_volunteer_id is null`);
        break;
      case 'active':
        where.push(sql`${OPEN_SQL} and e.assigned_volunteer_id is not null`);
        break;
      case 'mine':
        where.push(sql`${OPEN_SQL} and e.assigned_volunteer_id = ${auth.userId}`);
        break;
      case 'closed':
        where.push(sql`e.status in ('resolved', 'cancelled')`);
        break;
      case 'all':
        break;
    }
    const order = q.view === 'closed' || q.view === 'all' ? sql`e.updated_at desc` : sql`${PRIORITY_RANK}, e.created_at asc`;
    const rows = await query<EmergencyRow>(ctx.db, sql`${EMERGENCY_SELECT} where ${sql.join(where, sql` and `)} order by ${order} limit ${q.limit}`);
    const scope = await loadScope(ctx.db, auth);
    const settings = await loadSettings(ctx.db);
    return {
      emergencies: rows.flatMap((row) => {
        const relation = relationIn(auth, row, scope);
        return relation ? [present(auth, relation, row, settings, !!media)] : [];
      }),
      serverTime: ctx.now().toISOString(),
    };
  });

  app.get('/api/sos/stats', { preHandler: staff }, async (request) => {
    const auth = authOf(request);
    const { operationId } = opQuery.parse(request.query);
    const where: SQL[] = [await visibilityFilter(ctx, auth)];
    if (operationId) where.push(sql`e.operation_id = ${operationId}`);
    const w = sql.join(where, sql` and `);
    const since = new Date(ctx.now().getTime() - 86_400_000);
    const [counts] = await query<Record<string, number>>(
      ctx.db,
      sql`select count(*) filter (where ${OPEN_SQL})::int as open,
                 count(*) filter (where e.status in ('pending','escalated') and e.assigned_volunteer_id is null)::int as unassigned,
                 count(*) filter (where e.status = 'escalated')::int as escalated,
                 count(*) filter (where ${OPEN_SQL} and e.assigned_volunteer_id is not null)::int as active,
                 count(*) filter (where ${OPEN_SQL} and e.priority = 'critical')::int as critical,
                 count(*) filter (where e.status = 'resolved' and e.resolved_at >= ${since})::int as "resolved24h",
                 count(*) filter (where e.status = 'cancelled' and e.cancelled_at >= ${since})::int as "cancelled24h"
            from emergency e where ${w}`,
    );
    // Median time from report to the first volunteer accepting, over the last 30 days (null when none).
    const [timing] = await query<{ minutes: number | null; n: number }>(
      ctx.db,
      sql`select round((percentile_cont(0.5) within group (order by extract(epoch from (f.first_at - e.created_at)) / 60))::numeric, 1)::float8 as minutes,
                 count(*)::int as n
            from emergency e
            join lateral (select min(s.created_at) as first_at from emergency_status_event s
                           where s.emergency_id = e.emergency_id and s.to_status = 'accepted') f on f.first_at is not null
           where ${w} and e.created_at >= ${new Date(ctx.now().getTime() - 30 * 86_400_000)}`,
    );
    return { counts, medianMinutesToAccept: timing?.minutes ?? null, acceptedSample: timing?.n ?? 0 };
  });

  app.get('/api/sos/:id', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const { row, relation } = await loadVisible(ctx, auth, id);
    const settings = await loadSettings(ctx.db);
    const emergency = present(auth, relation, row, settings, !!media);
    const staffView = relation === 'coordinator' || relation === 'admin' || relation === 'system';
    const history = await query<{ from: string | null; to: string; action: string; actorRole: string | null; actorName: string | null; note: string | null; at: Date }>(
      ctx.db,
      sql`select s.from_status as "from", s.to_status as "to", s.action, s.actor_role as "actorRole", u.full_name as "actorName", s.note, s.created_at as at
            from emergency_status_event s left join app_user u on u.user_id = s.actor_user_id
           where s.emergency_id = ${id} order by s.event_id`,
    );
    const assignments = staffView
      ? await query<Record<string, unknown>>(
          ctx.db,
          sql`select a.assignment_id as id, a.kind, a.status, a.note, a.created_at as "createdAt", a.ended_at as "endedAt",
                     v.full_name as "volunteerName", o.name as "organisationName", b.full_name as "assignedByName"
                from emergency_assignment a
                join app_user v on v.user_id = a.volunteer_id
                join organisation o on o.organisation_id = a.organisation_id
                join app_user b on b.user_id = a.assigned_by
               where a.emergency_id = ${id} order by a.created_at`,
        )
      : [];
    return {
      emergency,
      media: await mediaFor(auth, row, relation),
      // The reporter sees roles, not the names of every staff member who touched the SOS.
      history: history.map((h) => ({ ...h, actorName: relation === 'reporter' ? null : h.actorName, at: new Date(h.at).toISOString() })),
      assignments,
    };
  });

  async function mediaFor(auth: AuthInfo, row: EmergencyRow, relation: Relation) {
    const rows = await query<{
      id: string;
      kind: string;
      mime: string;
      size_bytes: number;
      duration_sec: number | null;
      storage: string;
      storage_key: string;
      status: string;
      uploaded_by: string | null;
      created_at: Date;
    }>(
      ctx.db,
      sql`select media_id as id, kind, mime, size_bytes, duration_sec, storage, storage_key, status, uploaded_by, created_at
            from emergency_media where emergency_id = ${row.id} and status <> 'deleted' order by created_at`,
    );
    const now = ctx.now();
    return rows
      .filter((m) => m.status === 'ready' || m.uploaded_by === auth.userId)
      .map((m) => ({
        id: m.id,
        kind: m.kind,
        mime: m.mime,
        sizeBytes: m.size_bytes,
        durationSec: m.duration_sec,
        status: m.status,
        mine: m.uploaded_by === auth.userId,
        byReporter: m.uploaded_by === row.reporter_id, // a public reporter's media has neither
        createdAt: new Date(m.created_at).toISOString(),
        url: m.status === 'ready' && media && media.driver === m.storage ? media.readUrl({ mediaId: m.id, key: m.storage_key, mime: m.mime }, now) : null,
        canRemove: m.uploaded_by !== null && m.uploaded_by === auth.userId && !isTerminal(row.status) && relation !== 'system',
      }));
  }

  // ------------------------------------------------------------------ volunteer actions
  /** Atomic claim: one conditional UPDATE decides; a second volunteer gets 409 sos_already_taken. */
  app.post('/api/sos/:id/claim', { preHandler: field, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const body = emergencyReasonSchema.parse(request.body ?? {});
    await withLocked(auth, id, async (tx, row, relation, settings) => {
      const can = permissionsFor(auth, relation, row, settings, !!media);
      if (!can.claim) {
        if (isTerminal(row.status)) throw conflictError('sos_closed');
        if (row.assigned_volunteer_id) throw conflictError('sos_already_taken', { reference: row.reference });
        throw forbidden('sos_out_of_scope');
      }
      if (!auth.organisationId) throw forbidden('sos_out_of_scope');
      const [{ held } = { held: 0 }] = await query<{ held: number }>(
        tx,
        sql`select count(*)::int as held from emergency e where e.assigned_volunteer_id = ${auth.userId} and ${OPEN_SQL}`,
      );
      if (held > 0) throw conflictError('volunteer_has_active_sos');
      const now = ctx.now();
      const taken = await query<{ id: string }>(
        tx,
        sql`update emergency set status = 'accepted', assigned_volunteer_id = ${auth.userId}, assigned_organisation_id = ${auth.organisationId},
                   assigned_at = ${now}, escalate_due_at = null, updated_at = ${now}, version = version + 1
             where emergency_id = ${id} and status in ('pending', 'escalated') and assigned_volunteer_id is null
         returning emergency_id as id`,
      );
      if (taken.length === 0) throw conflictError('sos_already_taken', { reference: row.reference });
      await tx.execute(
        sql`insert into emergency_assignment (assignment_id, emergency_id, volunteer_id, organisation_id, assigned_by, kind, status, note, created_at)
            values (${uuidv7()}, ${id}, ${auth.userId}, ${auth.organisationId}, ${auth.userId}, 'claimed', 'active', ${body.reason ?? null}, ${now})`,
      );
      await recordStatusEvent(tx, row, row.status, 'accepted', 'claimed', auth, body.reason, ctx.now());
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'sos.claimed',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, from: row.status },
      });
      await notifySos(tx, reporterOf(row), 'sos.status', row, { status: 'accepted' });
    });
    return { emergency: await view(auth, id) };
  });

  app.post('/api/sos/:id/status', { preHandler: field }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const input = parse(emergencyStatusSchema, request.body);
    await withLocked(auth, id, async (tx, row) => {
      if (row.assigned_volunteer_id !== auth.userId) throw forbidden('not_sos_assignee');
      if (row.operation_status !== 'active') throw forbidden('operation_closed');
      checkVersion(row, input.version);
      if (!canTransition(row.status, input.status)) throw conflictError('sos_invalid_transition', { from: row.status, to: input.status });
      const now = ctx.now();
      const done = input.status === 'resolved';
      await bump(
        tx,
        id,
        done
          ? sql`status = ${input.status}, resolved_at = ${now}, closed_by = ${auth.userId}, close_reason = ${input.note ?? null}, escalate_due_at = null`
          : sql`status = ${input.status}, escalate_due_at = null`,
      );
      if (done) {
        await tx.execute(sql`update emergency_assignment set status = 'completed', ended_at = ${now} where emergency_id = ${id} and status = 'active'`);
      }
      await recordStatusEvent(tx, row, row.status, input.status, 'status', auth, input.note, ctx.now());
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'sos.status_changed',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, from: row.status, to: input.status },
      });
      await notifySos(tx, reporterOf(row), 'sos.status', row, { status: input.status });
    });
    return { emergency: await view(auth, id) };
  });

  /** The volunteer (or a coordinator managing them) hands the SOS back; it waits for someone else. */
  app.post('/api/sos/:id/release', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const input = parse(emergencyReasonSchema, request.body ?? {});
    await withLocked(auth, id, async (tx, row, relation, settings) => {
      checkVersion(row, input.version);
      if (!permissionsFor(auth, relation, row, settings, !!media).release) throw forbidden('sos_release_not_allowed');
      const now = ctx.now();
      const next: EmergencyStatus = row.escalation_level > 0 ? 'escalated' : 'pending';
      await bump(tx, id, sql`status = ${next}, assigned_volunteer_id = null, assigned_organisation_id = null, assigned_at = null`);
      await tx.execute(sql`update emergency_assignment set status = 'released', ended_at = ${now} where emergency_id = ${id} and status = 'active'`);
      await scheduleEscalation(tx, id, new Date(now.getTime() + settings.escalateAfterMinutes * 60_000));
      await recordStatusEvent(tx, row, row.status, next, 'released', auth, input.reason, ctx.now());
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'sos.released',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, from: row.status, to: next },
      });
      await notifySos(tx, await responderRecipients(tx, row.operation_id, row.assigned_volunteer_id), 'sos.released', row);
      if (row.assigned_volunteer_id && row.assigned_volunteer_id !== auth.userId) await notifySos(tx, assigneeOf(row), 'sos.released', row);
      await notifySos(tx, reporterOf(row), 'sos.status', row, { status: next });
    });
    ctx.kickJobs();
    return { emergency: await view(auth, id) };
  });

  app.post('/api/sos/:id/escalate', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const input = parse(emergencyReasonSchema, request.body ?? {});
    await withLocked(auth, id, async (tx, row, relation, settings) => {
      checkVersion(row, input.version);
      if (!permissionsFor(auth, relation, row, settings, !!media).escalate) throw forbidden('sos_escalate_not_allowed');
      const now = ctx.now();
      const level = row.escalation_level + 1;
      await bump(tx, id, sql`status = 'escalated', escalation_level = ${level}, escalated_at = ${now}`);
      if (!row.assigned_volunteer_id) await scheduleEscalation(tx, id, new Date(now.getTime() + settings.escalateAfterMinutes * 60_000));
      await recordStatusEvent(tx, row, row.status, 'escalated', 'escalated', auth, input.reason, ctx.now());
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'sos.escalated',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, from: row.status, level },
      });
      const recipients = (await escalationRecipients(tx, row.operation_id, level)).filter((r) => r.id !== auth.userId);
      if (row.assigned_volunteer_id && row.assigned_volunteer_id !== auth.userId) recipients.push(...assigneeOf(row));
      await notifySos(tx, recipients, 'sos.escalated', row, { level, minutes: 0 });
      await notifySos(tx, reporterOf(row), 'sos.status', row, { status: 'escalated' });
    });
    ctx.kickJobs();
    return { emergency: await view(auth, id) };
  });

  app.post('/api/sos/:id/cancel', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const input = parse(emergencyReasonSchema, request.body ?? {});
    await withLocked(auth, id, async (tx, row, relation, settings) => {
      checkVersion(row, input.version);
      if (!permissionsFor(auth, relation, row, settings, !!media).cancel) {
        if (isTerminal(row.status)) throw conflictError('sos_closed');
        throw forbidden('sos_cancel_not_allowed');
      }
      // Staff must say why they close someone else's SOS; the reporter may simply withdraw it.
      if (relation !== 'reporter' && (input.reason?.length ?? 0) < 3) throw badRequest('reason_required');
      const now = ctx.now();
      await bump(tx, id, sql`status = 'cancelled', cancelled_at = ${now}, closed_by = ${auth.userId}, close_reason = ${input.reason ?? null}, escalate_due_at = null`);
      await tx.execute(sql`update emergency_assignment set status = 'cancelled', ended_at = ${now} where emergency_id = ${id} and status = 'active'`);
      await recordStatusEvent(tx, row, row.status, 'cancelled', relation === 'reporter' ? 'withdrawn' : 'cancelled', auth, input.reason, ctx.now());
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'sos.cancelled',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, from: row.status, by: relation },
      });
      if (row.assigned_volunteer_id) await notifySos(tx, assigneeOf(row), 'sos.cancelled', row);
      if (relation !== 'reporter') await notifySos(tx, reporterOf(row), 'sos.status', row, { status: 'cancelled' });
    });
    return { emergency: await view(auth, id) };
  });

  // ------------------------------------------------------------------ coordinator / administrator actions
  async function volunteersFor(operationId: string | null, organisationId: string | null) {
    const where: SQL[] = [sql`u.status = 'active'`, sql`u.role in ('FIELD_VOLUNTEER', 'GROUP_COORDINATOR')`];
    if (operationId) where.push(sql`u.organisation_id in (select organisation_id from operation_membership where operation_id = ${operationId} and status = 'approved')`);
    if (organisationId) where.push(sql`u.organisation_id = ${organisationId}`);
    const rows = await query<{ id: string; name: string; role: string; organisation: string; availability: string | null; availability_at: Date | null; held: number }>(
      ctx.db,
      sql`select u.user_id as id, u.full_name as name, u.role, o.name as organisation, va.status as availability, va.updated_at as availability_at,
                 (select count(*)::int from emergency e where e.assigned_volunteer_id = u.user_id and ${OPEN_SQL}) as held
            from app_user u
            join organisation o on o.organisation_id = u.organisation_id
            left join volunteer_availability va on va.user_id = u.user_id
           where ${sql.join(where, sql` and `)}
           order by case coalesce(va.status, 'available') when 'available' then 0 when 'busy' then 1 else 2 end, held, u.full_name
           limit 300`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      organisation: r.organisation,
      availability: r.availability ?? 'available',
      availabilitySet: r.availability !== null,
      availabilityAt: r.availability_at ? new Date(r.availability_at).toISOString() : null,
      activeSos: r.held,
    }));
  }

  app.get('/api/sos/:id/candidates', { preHandler: staff }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const { row, relation } = await loadVisible(ctx, auth, id);
    const settings = await loadSettings(ctx.db);
    if (!permissionsFor(auth, relation, row, settings, !!media).assign) throw forbidden('sos_assign_not_allowed');
    return { volunteers: await volunteersFor(row.operation_id, auth.role === 'GROUP_COORDINATOR' ? auth.organisationId : null) };
  });

  app.post('/api/sos/:id/assign', { preHandler: staff }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const input = parse(emergencyAssignSchema, request.body);
    await withLocked(auth, id, async (tx, row, relation, settings) => {
      checkVersion(row, input.version);
      if (!permissionsFor(auth, relation, row, settings, !!media).assign) throw forbidden('sos_assign_not_allowed');
      if (row.assigned_volunteer_id === input.volunteerId) throw conflictError('already_assigned');
      const target = await queryOne<{ id: string; role: Role; organisation_id: string }>(
        tx,
        sql`select u.user_id as id, u.role, u.organisation_id from app_user u
             where u.user_id = ${input.volunteerId} and u.status = 'active' and u.role in ('FIELD_VOLUNTEER', 'GROUP_COORDINATOR')
               and u.organisation_id in (select organisation_id from operation_membership where operation_id = ${row.operation_id} and status = 'approved')`,
      );
      if (!target) throw badRequest('volunteer_not_eligible');
      // A coordinator assigns only volunteers of their own organisation.
      if (auth.role === 'GROUP_COORDINATOR' && target.organisation_id !== auth.organisationId) throw forbidden('other_organisation');
      const now = ctx.now();
      const previous = row.assigned_volunteer_id;
      await tx.execute(sql`update emergency_assignment set status = 'replaced', ended_at = ${now} where emergency_id = ${id} and status = 'active'`);
      await tx.execute(
        sql`insert into emergency_assignment (assignment_id, emergency_id, volunteer_id, organisation_id, assigned_by, kind, status, note, created_at)
            values (${uuidv7()}, ${id}, ${target.id}, ${target.organisation_id}, ${auth.userId}, ${previous ? 'reassigned' : 'assigned'}, 'active', ${input.note ?? null}, ${now})`,
      );
      await bump(
        tx,
        id,
        sql`status = 'assigned', assigned_volunteer_id = ${target.id}, assigned_organisation_id = ${target.organisation_id}, assigned_at = ${now}, escalate_due_at = null`,
      );
      await recordStatusEvent(tx, row, row.status, 'assigned', previous ? 'reassigned' : 'assigned', auth, input.note, ctx.now());
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: previous ? 'sos.reassigned' : 'sos.assigned',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, from: row.status, volunteerId: target.id, previousVolunteerId: previous },
      });
      await notifySos(tx, [{ id: target.id, role: target.role }], 'sos.assigned', row);
      if (previous) await notifySos(tx, assigneeOf(row), 'sos.released', row);
      await notifySos(tx, reporterOf(row), 'sos.status', row, { status: 'assigned' });
    });
    return { emergency: await view(auth, id) };
  });

  app.patch('/api/sos/:id', { preHandler: staff }, async (request) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const input = parse(emergencyPatchSchema, request.body);
    await withLocked(auth, id, async (tx, row, relation, settings) => {
      if (!permissionsFor(auth, relation, row, settings, !!media).edit) throw forbidden('sos_edit_not_allowed');
      const sets: SQL[] = [];
      if (input.priority) sets.push(sql`priority = ${input.priority}`);
      if (input.areaId !== undefined) {
        if (input.areaId) {
          const area = await queryOne(tx, sql`select 1 from area where area_id = ${input.areaId} and operation_id = ${row.operation_id}`);
          if (!area) throw badRequest('area_not_in_operation');
        }
        sets.push(sql`area_id = ${input.areaId}`);
      }
      await bump(tx, id, sql.join(sets, sql`, `));
      await audit(tx, ctx.crypto, actorOf(auth), {
        action: 'sos.updated',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, priority: input.priority ?? null, areaChanged: input.areaId !== undefined },
      });
    });
    return { emergency: await view(auth, id) };
  });

  // ------------------------------------------------------------------ media
  function requireMedia() {
    if (!media) throw new AppError(503, 'media_storage_unconfigured');
    return media;
  }

  app.post('/api/sos/:id/media', { preHandler: anyone, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const auth = authOf(request);
    const { id } = idParams.parse(request.params);
    const store = requireMedia();
    const input = parse(emergencyMediaInitSchema, request.body);
    const kind = mediaKindOf(input.mime);
    if (!kind) throw badRequest('media_type_not_allowed');
    if (input.sizeBytes > mediaMaxBytes(kind)) throw badRequest('media_too_large', { maxMb: mediaMaxBytes(kind) / 1024 / 1024 });
    if (kind === 'video' && input.durationSec !== undefined && input.durationSec > EMERGENCY_MEDIA_LIMITS.videoMaxSeconds) {
      throw badRequest('video_too_long', { seconds: EMERGENCY_MEDIA_LIMITS.videoMaxSeconds });
    }
    const mediaId = uuidv7();
    const key = mediaKey(id, mediaId);
    await withLocked(auth, id, async (tx, row, relation, settings) => {
      if (!permissionsFor(auth, relation, row, settings, true).addMedia) throw forbidden('sos_media_not_allowed');
      const [{ n } = { n: 0 }] = await query<{ n: number }>(
        tx,
        sql`select count(*)::int as n from emergency_media where emergency_id = ${id} and status in ('pending', 'ready')`,
      );
      if (n >= EMERGENCY_MEDIA_LIMITS.maxFiles) throw conflictError('media_limit_reached', { max: EMERGENCY_MEDIA_LIMITS.maxFiles });
      await tx.execute(
        sql`insert into emergency_media (media_id, emergency_id, uploaded_by, kind, mime, size_bytes, duration_sec, storage, storage_key, status, created_at)
            values (${mediaId}, ${id}, ${auth.userId}, ${kind}, ${input.mime}, ${input.sizeBytes},
                    ${input.durationSec !== undefined ? Math.round(input.durationSec) : null}, ${store.driver}, ${key}, 'pending', ${ctx.now()})`,
      );
    });
    return reply.status(201).send({
      media: { id: mediaId, kind, mime: input.mime, sizeBytes: input.sizeBytes, status: 'pending' },
      upload: store.uploadTarget({ mediaId, key, mime: input.mime }, ctx.now()),
    });
  });

  // ---- public reporter media: the same checks, authorised by the token the public create call returned
  const guestBody = z.object({ token: z.string().min(10).max(200) });
  /** The public SOS this token belongs to; anything else (closed, redacted, signed-in report) is not found. */
  async function guestEmergency(id: string, token: string) {
    assertGuestToken(id, token);
    const row = await loadEmergencyRow(ctx.db, id);
    if (row.reporter_id !== null || row.redacted_at !== null) throw notFound('sos_not_found');
    if (isTerminal(row.status)) throw conflictError('sos_closed');
    return row;
  }
  async function guestMedia(id: string, mediaId: string) {
    const m = await queryOne<{ kind: 'image' | 'video'; mime: string; storage: string; storage_key: string; status: string }>(
      ctx.db,
      sql`select kind, mime, storage, storage_key, status from emergency_media where media_id = ${mediaId} and emergency_id = ${id} and uploaded_by is null`,
    );
    if (!m) throw notFound('media_not_found');
    return m;
  }

  app.post('/api/sos/public/:id/media', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const store = requireMedia();
    const { token, ...rest } = parse(guestBody.merge(emergencyMediaInitSchema), request.body);
    await guestEmergency(id, token);
    const kind = mediaKindOf(rest.mime);
    if (!kind) throw badRequest('media_type_not_allowed');
    if (rest.sizeBytes > mediaMaxBytes(kind)) throw badRequest('media_too_large', { maxMb: mediaMaxBytes(kind) / 1024 / 1024 });
    if (kind === 'video' && rest.durationSec !== undefined && rest.durationSec > EMERGENCY_MEDIA_LIMITS.videoMaxSeconds) {
      throw badRequest('video_too_long', { seconds: EMERGENCY_MEDIA_LIMITS.videoMaxSeconds });
    }
    const mediaId = uuidv7();
    const key = mediaKey(id, mediaId);
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from emergency where emergency_id = ${id} for update`);
      const [{ n } = { n: 0 }] = await query<{ n: number }>(
        tx,
        sql`select count(*)::int as n from emergency_media where emergency_id = ${id} and status in ('pending', 'ready')`,
      );
      if (n >= EMERGENCY_MEDIA_LIMITS.maxFiles) throw conflictError('media_limit_reached', { max: EMERGENCY_MEDIA_LIMITS.maxFiles });
      await tx.execute(
        sql`insert into emergency_media (media_id, emergency_id, uploaded_by, kind, mime, size_bytes, duration_sec, storage, storage_key, status, created_at)
            values (${mediaId}, ${id}, null, ${kind}, ${rest.mime}, ${rest.sizeBytes},
                    ${rest.durationSec !== undefined ? Math.round(rest.durationSec) : null}, ${store.driver}, ${key}, 'pending', ${ctx.now()})`,
      );
    });
    return reply.status(201).send({
      media: { id: mediaId, kind, mime: rest.mime, sizeBytes: rest.sizeBytes, status: 'pending' },
      upload: store.uploadTarget({ mediaId, key, mime: rest.mime }, ctx.now()),
    });
  });

  app.post('/api/sos/public/:id/media/:mediaId/retry', async (request) => {
    const { id, mediaId } = mediaParams.parse(request.params);
    const store = requireMedia();
    await guestEmergency(id, parse(guestBody, request.body).token);
    const m = await guestMedia(id, mediaId);
    if (m.status !== 'pending') throw conflictError('media_not_pending');
    if (m.storage !== store.driver) throw conflictError('media_storage_changed');
    return { upload: store.uploadTarget({ mediaId, key: m.storage_key, mime: m.mime }, ctx.now()) };
  });

  app.post('/api/sos/public/:id/media/:mediaId/complete', async (request) => {
    const { id, mediaId } = mediaParams.parse(request.params);
    const store = requireMedia();
    const row = await guestEmergency(id, parse(guestBody, request.body).token);
    const m = await guestMedia(id, mediaId);
    if (m.status === 'ready') return { media: { id: mediaId, status: 'ready' } };
    if (m.status !== 'pending') throw conflictError('media_not_pending');
    const stored = await store.inspect(m.storage_key);
    if (!stored) throw conflictError('media_not_uploaded');
    return finishMedia(SYSTEM_ACTOR, id, row, mediaId, m, stored);
  });

  async function ownMedia(auth: AuthInfo, id: string, mediaId: string) {
    const m = await queryOne<{ id: string; uploaded_by: string | null; kind: 'image' | 'video'; mime: string; storage: string; storage_key: string; status: string }>(
      ctx.db,
      sql`select media_id as id, uploaded_by, kind, mime, storage, storage_key, status
            from emergency_media where media_id = ${mediaId} and emergency_id = ${id}`,
    );
    if (!m || m.uploaded_by !== auth.userId) throw notFound('media_not_found');
    return m;
  }

  /** New upload URL for a file whose upload did not finish (the earlier URL may have expired). */
  app.post('/api/sos/:id/media/:mediaId/retry', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { id, mediaId } = mediaParams.parse(request.params);
    const store = requireMedia();
    await loadVisible(ctx, auth, id);
    const m = await ownMedia(auth, id, mediaId);
    if (m.status !== 'pending') throw conflictError('media_not_pending');
    if (m.storage !== store.driver) throw conflictError('media_storage_changed');
    return { upload: store.uploadTarget({ mediaId, key: m.storage_key, mime: m.mime }, ctx.now()) };
  });

  /** Shared by the signed-in and public upload paths: verifies the stored object, then makes it visible. */
  async function finishMedia(
    actor: Parameters<typeof audit>[2],
    id: string,
    row: EmergencyRow,
    mediaId: string,
    m: { kind: 'image' | 'video'; mime: string; storage_key: string },
    stored: { size: number; head: Uint8Array },
  ) {
    const store = requireMedia();
    const reason = stored.size <= 0 ? 'empty' : stored.size > mediaMaxBytes(m.kind) ? 'too_large' : !sniffMatches(m.mime, sniffMediaType(stored.head)) ? 'content_mismatch' : null;
    if (reason) {
      await store.remove(m.storage_key).catch(() => undefined);
      await ctx.db.execute(sql`update emergency_media set status = 'failed', failure_reason = ${reason} where media_id = ${mediaId}`);
      await audit(ctx.db, ctx.crypto, actor, {
        action: 'sos.media_rejected',
        entityType: 'emergency',
        entityId: id,
        operationId: row.operation_id,
        details: { reference: row.reference, mediaId, reason },
      });
      throw badRequest(reason === 'too_large' ? 'media_too_large' : 'media_content_invalid');
    }
    await ctx.db.execute(
      sql`update emergency_media set status = 'ready', size_bytes = ${stored.size}, uploaded_at = ${ctx.now()} where media_id = ${mediaId} and status = 'pending'`,
    );
    await audit(ctx.db, ctx.crypto, actor, {
      action: 'sos.media_uploaded',
      entityType: 'emergency',
      entityId: id,
      operationId: row.operation_id,
      details: { reference: row.reference, mediaId, kind: m.kind, sizeBytes: stored.size },
    });
    return { media: { id: mediaId, status: 'ready' } };
  }

  /** After the browser's PUT: checks the stored object's real size and type before anyone can see it. */
  app.post('/api/sos/:id/media/:mediaId/complete', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { id, mediaId } = mediaParams.parse(request.params);
    const store = requireMedia();
    const { row } = await loadVisible(ctx, auth, id);
    const m = await ownMedia(auth, id, mediaId);
    if (m.status === 'ready') return { media: { id: mediaId, status: 'ready' } };
    if (m.status !== 'pending') throw conflictError('media_not_pending');
    const stored = await store.inspect(m.storage_key);
    if (!stored) throw conflictError('media_not_uploaded');
    return finishMedia(actorOf(auth), id, row, mediaId, m, stored);
  });

  app.post('/api/sos/:id/media/:mediaId/remove', { preHandler: anyone }, async (request) => {
    const auth = authOf(request);
    const { id, mediaId } = mediaParams.parse(request.params);
    const { row } = await loadVisible(ctx, auth, id);
    const m = await ownMedia(auth, id, mediaId);
    if (isTerminal(row.status)) throw conflictError('sos_closed');
    if (m.status === 'deleted') return { ok: true };
    if (media && media.driver === m.storage) await media.remove(m.storage_key);
    await ctx.db.execute(sql`update emergency_media set status = 'deleted', deleted_at = ${ctx.now()} where media_id = ${mediaId}`);
    await audit(ctx.db, ctx.crypto, actorOf(auth), {
      action: 'sos.media_removed',
      entityType: 'emergency',
      entityId: id,
      operationId: row.operation_id,
      details: { reference: row.reference, mediaId },
    });
    return { ok: true };
  });

  // Local storage driver: signed upload and read URLs (S3 URLs point at the bucket instead).
  const local = media instanceof LocalMediaStorage ? media : null;
  async function signedMedia(request: FastifyRequest, op: 'put' | 'get') {
    if (!local) throw notFound();
    const { mediaId } = z.object({ mediaId: uuidSchema }).parse(request.params);
    const q = signedQuery.parse(request.query);
    if (!local.verify(mediaId, op, q.exp, q.sig, ctx.now())) throw forbidden('media_link_expired');
    const m = await queryOne<{ kind: 'image' | 'video'; mime: string; size_bytes: number; storage: string; storage_key: string; status: string }>(
      ctx.db,
      sql`select kind, mime, size_bytes, storage, storage_key, status from emergency_media where media_id = ${mediaId}`,
    );
    if (!m || m.storage !== 'local') throw notFound('media_not_found');
    return { store: local, m };
  }

  app.put('/api/sos/media/:mediaId/content', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { store, m } = await signedMedia(request, 'put');
    if (m.status !== 'pending') throw conflictError('media_not_pending');
    const type = String(request.headers['content-type'] ?? '').split(';')[0]?.trim();
    if (type !== m.mime) throw badRequest('media_type_mismatch');
    const body = request.body as Readable | undefined;
    if (!body || typeof body.pipe !== 'function') throw badRequest('media_body_missing');
    try {
      // The declared size is the ceiling: the browser promised this many bytes when it asked to upload.
      await store.write(m.storage_key, body, Math.min(m.size_bytes, mediaMaxBytes(m.kind)));
    } catch (err) {
      if ((err as { code?: string }).code === 'media_too_large') throw badRequest('media_too_large');
      throw err;
    }
    return reply.status(204).send();
  });

  app.get('/api/sos/media/:mediaId/content', async (request, reply: FastifyReply) => {
    const { store, m } = await signedMedia(request, 'get');
    if (m.status !== 'ready') throw new AppError(410, 'media_unavailable');
    const size = await store.size(m.storage_key);
    if (size === null) throw new AppError(410, 'media_unavailable');
    reply.header('Content-Type', m.mime).header('Cache-Control', 'private, max-age=600').header('Content-Disposition', 'inline').header('Accept-Ranges', 'bytes');
    // Single byte ranges, so phones can seek in a video.
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end) return reply.status(416).header('Content-Range', `bytes */${size}`).send();
      return reply
        .status(206)
        .header('Content-Range', `bytes ${start}-${end}/${size}`)
        .header('Content-Length', end - start + 1)
        .send(store.read(m.storage_key, { start, end }));
    }
    return reply.header('Content-Length', size).send(store.read(m.storage_key));
  });

  // ------------------------------------------------------------------ availability, volunteers, settings
  app.get('/api/sos/availability', { preHandler: field }, async (request) => {
    const auth = authOf(request);
    const row = await queryOne<{ status: string; updated_at: Date }>(ctx.db, sql`select status, updated_at from volunteer_availability where user_id = ${auth.userId}`);
    return { status: row?.status ?? 'available', updatedAt: row ? new Date(row.updated_at).toISOString() : null };
  });

  app.put('/api/sos/availability', { preHandler: field }, async (request) => {
    const auth = authOf(request);
    const input = parse(availabilitySchema, request.body);
    const now = ctx.now();
    await ctx.db.execute(
      sql`insert into volunteer_availability (user_id, status, updated_at) values (${auth.userId}, ${input.status}, ${now})
          on conflict (user_id) do update set status = excluded.status, updated_at = excluded.updated_at`,
    );
    await audit(ctx.db, ctx.crypto, actorOf(auth), { action: 'sos.availability_changed', entityType: 'user', entityId: auth.userId, details: { status: input.status } });
    return { status: input.status, updatedAt: now.toISOString() };
  });

  /** Volunteer availability board: coordinators see their organisation, administrators their operation. */
  app.get('/api/sos/volunteers', { preHandler: staff }, async (request) => {
    const auth = authOf(request);
    const { operationId } = opQuery.parse(request.query);
    if (auth.role === 'GROUP_COORDINATOR') return { volunteers: await volunteersFor(null, auth.organisationId) };
    if (auth.role === 'OPERATION_ADMINISTRATOR') {
      if (!operationId) throw badRequest('operation_required');
      await requireOperationAdmin(ctx, auth, operationId);
    }
    return { volunteers: await volunteersFor(operationId ?? null, null) };
  });

  app.get('/api/sos/settings', { preHandler: sysadmin }, async () => ({ settings: await loadSettings(ctx.db) }));

  app.put('/api/sos/settings', { preHandler: sysadmin }, async (request) => {
    const auth = authOf(request);
    const input = parse(emergencySettingsSchema, request.body);
    const before = await loadSettings(ctx.db);
    await ctx.db.execute(
      sql`insert into emergency_setting (id, sos_enabled, public_sos_enabled, escalate_after_minutes, share_reporter_phone, max_open_per_reporter, updated_by, updated_at)
          values (1, ${input.sosEnabled}, ${input.publicSosEnabled}, ${input.escalateAfterMinutes}, ${input.shareReporterPhone}, ${input.maxOpenPerReporter}, ${auth.userId}, ${ctx.now()})
          on conflict (id) do update set sos_enabled = excluded.sos_enabled, public_sos_enabled = excluded.public_sos_enabled, escalate_after_minutes = excluded.escalate_after_minutes,
             share_reporter_phone = excluded.share_reporter_phone, max_open_per_reporter = excluded.max_open_per_reporter,
             updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    );
    await audit(ctx.db, ctx.crypto, actorOf(auth), { action: 'sos.settings_changed', entityType: 'emergency_setting', details: { before, after: input } });
    return { settings: input };
  });

  /**
   * In-app notification delivery for SOS messages. These are in-app notices only (no SMS or push is
   * configured), so "delivered" means stored for the recipient and "read" means they opened it.
   */
  app.get('/api/sos/notification-stats', { preHandler: sysadmin }, async () => {
    const since = new Date(ctx.now().getTime() - 7 * 86_400_000);
    const rows = await query<{ type: string; sent: number; read: number; recipients: number; oldestUnread: Date | null; medianReadMinutes: number | null }>(
      ctx.db,
      sql`select n.type, count(*)::int as sent, count(*) filter (where n.is_read)::int as read,
                 count(distinct n.user_id)::int as recipients,
                 min(n.created_at) filter (where not n.is_read) as "oldestUnread",
                 round((percentile_cont(0.5) within group (order by extract(epoch from (n.read_at - n.created_at)) / 60)
                       filter (where n.read_at is not null))::numeric, 1)::float8 as "medianReadMinutes"
            from notification n
           where n.type like 'sos.%' and n.created_at >= ${since}
           group by n.type order by n.type`,
    );
    return {
      channel: 'in_app',
      windowDays: 7,
      types: rows.map((r) => ({ ...r, oldestUnread: r.oldestUnread ? new Date(r.oldestUnread).toISOString() : null })),
    };
  });
}
