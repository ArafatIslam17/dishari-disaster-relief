/**
 * Emergency SOS: who may see and act on an SOS, how it is shown to each of them, who is notified,
 * and the automatic escalation of SOS requests nobody has taken.
 *
 * Scope (never wider than the existing operation access rules, NFR01):
 *  - Observer: only the SOS requests they reported.
 *  - Field Volunteer: open SOS requests in operations their organisation is an approved member of,
 *    plus any SOS they have held.
 *  - Group Coordinator: every SOS in operations their organisation is an approved member of.
 *  - Operation Administrator: every SOS in operations on their administrator team.
 *  - System Administrator: every SOS.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  EMERGENCY_ACTIVE_STATUSES,
  EMERGENCY_TERMINAL_STATUSES,
  FIELD_ROLES,
  RESPONDER_STATUSES,
  canTransition,
  maskPhone,
  type EmergencySettings,
  type EmergencyStatus,
  type NotificationType,
  type ResponderStatus,
  type Role,
} from '@relief/shared';
import type { AppContext, AuthInfo } from '../context.js';
import { query, queryOne, type DbOrTx } from '../db/client.js';
import { audit, notify, SYSTEM_ACTOR } from '../lib/audit.js';
import { forbidden, notFound } from '../lib/errors.js';
import { enqueue } from './jobs.js';

export const DEFAULT_SETTINGS: EmergencySettings = { sosEnabled: true, publicSosEnabled: true, escalateAfterMinutes: 10, shareReporterPhone: true, maxOpenPerReporter: 3 };
/** After this many automatic escalations, nothing more is sent automatically (System Administrators are told at level 2). */
export const MAX_AUTO_ESCALATION_LEVEL = 2;

export async function loadSettings(db: DbOrTx): Promise<EmergencySettings> {
  const row = await queryOne<{
    sos_enabled: boolean;
    public_sos_enabled: boolean;
    escalate_after_minutes: number;
    share_reporter_phone: boolean;
    max_open_per_reporter: number;
  }>(
    db,
    sql`select sos_enabled, public_sos_enabled, escalate_after_minutes, share_reporter_phone, max_open_per_reporter from emergency_setting where id = 1`,
  );
  if (!row) return DEFAULT_SETTINGS;
  return {
    sosEnabled: row.sos_enabled,
    publicSosEnabled: row.public_sos_enabled,
    escalateAfterMinutes: row.escalate_after_minutes,
    shareReporterPhone: row.share_reporter_phone,
    maxOpenPerReporter: row.max_open_per_reporter,
  };
}

export const inList = (values: readonly string[]): SQL => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
export const OPEN_SQL = sql`e.status not in ('resolved', 'cancelled')`;

export const isTerminal = (s: EmergencyStatus) => EMERGENCY_TERMINAL_STATUSES.includes(s);

/** Operations whose approved member organisation includes this user's organisation. */
export async function memberOperationIds(db: DbOrTx, organisationId: string | null): Promise<string[]> {
  if (!organisationId) return [];
  const rows = await query<{ id: string }>(
    db,
    sql`select operation_id as id from operation_membership where organisation_id = ${organisationId} and status = 'approved'`,
  );
  return rows.map((r) => r.id);
}

export async function adminOperationIds(db: DbOrTx, userId: string): Promise<string[]> {
  const rows = await query<{ id: string }>(db, sql`select operation_id as id from operation_admin where user_id = ${userId}`);
  return rows.map((r) => r.id);
}

/**
 * SQL predicate (over alias `e`) for the SOS requests a caller may see. Never wider than their
 * existing operation access.
 */
export async function visibilityFilter(ctx: AppContext, auth: AuthInfo): Promise<SQL> {
  switch (auth.role) {
    case 'SYSTEM_ADMINISTRATOR':
      return sql`true`;
    case 'OPERATION_ADMINISTRATOR':
      return sql`e.operation_id in (select operation_id from operation_admin where user_id = ${auth.userId})`;
    case 'OBSERVER':
      return sql`e.reporter_id = ${auth.userId}`;
    case 'GROUP_COORDINATOR':
      return sql`(e.operation_id in (select operation_id from operation_membership
                                      where organisation_id = ${auth.organisationId} and status = 'approved')
                  or exists (select 1 from emergency_assignment h where h.emergency_id = e.emergency_id and h.volunteer_id = ${auth.userId}))`;
    case 'FIELD_VOLUNTEER':
      return sql`((${OPEN_SQL} and e.operation_id in (select operation_id from operation_membership
                                                        where organisation_id = ${auth.organisationId} and status = 'approved'))
                  or exists (select 1 from emergency_assignment h where h.emergency_id = e.emergency_id and h.volunteer_id = ${auth.userId}))`;
  }
}

/** Columns every SOS view is built from (alias `e`). */
export const EMERGENCY_SELECT = sql`
  select e.emergency_id as id, e.reference, e.operation_id, o.name as operation_name, o.status as operation_status,
         e.area_id, a.upazila, a.union_name, a.ward, a.upazila_bn, a.union_bn,
         e.reporter_id, coalesce(r.full_name, e.guest_name, '') as reporter_name, coalesce(r.mobile_number, e.guest_mobile, '') as reporter_mobile,
         e.category, e.priority, e.status, e.version, e.description, e.assistance_needed, e.people_affected, e.additional_info,
         e.location_source, e.latitude::float8 as lat, e.longitude::float8 as lng, e.accuracy_m, e.location_captured_at,
         e.device_lat::float8 as device_lat, e.device_lng::float8 as device_lng, e.device_accuracy_m, e.address_text,
         e.assigned_volunteer_id, v.full_name as assignee_name, v.mobile_number as assignee_mobile, v.role as assignee_role,
         e.assigned_organisation_id, ao.name as assignee_org, e.assigned_at,
         e.escalation_level, e.escalated_at, e.escalate_due_at, e.resolved_at, e.cancelled_at, e.close_reason,
         e.reported_at, e.created_at, e.updated_at, e.redacted_at,
         (select count(*)::int from emergency_media m where m.emergency_id = e.emergency_id and m.status = 'ready') as media_count
    from emergency e
    join operation o on o.operation_id = e.operation_id
    left join app_user r on r.user_id = e.reporter_id
    left join area a on a.area_id = e.area_id
    left join app_user v on v.user_id = e.assigned_volunteer_id
    left join organisation ao on ao.organisation_id = e.assigned_organisation_id`;

export interface EmergencyRow {
  id: string;
  reference: string;
  operation_id: string;
  operation_name: string;
  operation_status: 'active' | 'closed';
  area_id: string | null;
  upazila: string | null;
  union_name: string | null;
  ward: string | null;
  upazila_bn: string | null;
  union_bn: string | null;
  /** Null for a report sent from the public page by someone without an account. */
  reporter_id: string | null;
  reporter_name: string;
  reporter_mobile: string;
  category: string;
  priority: string;
  status: EmergencyStatus;
  version: number;
  description: string | null;
  assistance_needed: string | null;
  people_affected: number | null;
  additional_info: string | null;
  location_source: 'gps' | 'map' | 'address';
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  location_captured_at: Date | null;
  device_lat: number | null;
  device_lng: number | null;
  device_accuracy_m: number | null;
  address_text: string | null;
  assigned_volunteer_id: string | null;
  assignee_name: string | null;
  assignee_mobile: string | null;
  assignee_role: Role | null;
  assigned_organisation_id: string | null;
  assignee_org: string | null;
  assigned_at: Date | null;
  escalation_level: number;
  escalated_at: Date | null;
  escalate_due_at: Date | null;
  resolved_at: Date | null;
  cancelled_at: Date | null;
  close_reason: string | null;
  reported_at: Date;
  created_at: Date;
  updated_at: Date;
  redacted_at: Date | null;
  media_count: number;
}

export async function loadEmergencyRow(db: DbOrTx, id: string): Promise<EmergencyRow> {
  const row = await queryOne<EmergencyRow>(db, sql`${EMERGENCY_SELECT} where e.emergency_id = ${id}`);
  if (!row) throw notFound('sos_not_found');
  return row;
}

/** How the caller relates to one SOS; null means outside their scope. */
export type Relation = 'reporter' | 'responder' | 'coordinator' | 'admin' | 'system';

/** What a caller's scope rests on, loaded once per request. */
export interface Scope {
  memberOps: Set<string>;
  adminOps: Set<string>;
  /** SOS requests this user has held at any time. */
  held: Set<string>;
}

export async function loadScope(db: DbOrTx, auth: AuthInfo): Promise<Scope> {
  const field = auth.role === 'FIELD_VOLUNTEER' || auth.role === 'GROUP_COORDINATOR';
  const held = field
    ? (await query<{ id: string }>(db, sql`select distinct emergency_id as id from emergency_assignment where volunteer_id = ${auth.userId}`)).map((r) => r.id)
    : [];
  return {
    memberOps: new Set(field ? await memberOperationIds(db, auth.organisationId) : []),
    adminOps: new Set(auth.role === 'OPERATION_ADMINISTRATOR' ? await adminOperationIds(db, auth.userId) : []),
    held: new Set(held),
  };
}

/** Mirrors visibilityFilter for one row. */
export function relationIn(auth: AuthInfo, row: Pick<EmergencyRow, 'id' | 'operation_id' | 'reporter_id' | 'status' | 'assigned_volunteer_id'>, scope: Scope): Relation | null {
  const heldByMe = row.assigned_volunteer_id === auth.userId || scope.held.has(row.id);
  switch (auth.role) {
    case 'SYSTEM_ADMINISTRATOR':
      return 'system';
    case 'OPERATION_ADMINISTRATOR':
      return scope.adminOps.has(row.operation_id) ? 'admin' : null;
    case 'OBSERVER':
      return row.reporter_id === auth.userId ? 'reporter' : null;
    case 'GROUP_COORDINATOR':
      if (scope.memberOps.has(row.operation_id)) return 'coordinator';
      return heldByMe ? 'responder' : null;
    case 'FIELD_VOLUNTEER':
      if (scope.memberOps.has(row.operation_id) && !isTerminal(row.status)) return 'responder';
      return heldByMe ? 'responder' : null;
  }
}

export async function relationTo(ctx: AppContext, auth: AuthInfo, row: EmergencyRow, db: DbOrTx = ctx.db): Promise<Relation | null> {
  return relationIn(auth, row, await loadScope(db, auth));
}

/** Loads an SOS the caller may see, or 404 (an SOS outside the caller's scope does not exist for them). */
export async function loadVisible(ctx: AppContext, auth: AuthInfo, id: string): Promise<{ row: EmergencyRow; relation: Relation }> {
  const row = await loadEmergencyRow(ctx.db, id);
  const relation = await relationTo(ctx, auth, row);
  if (!relation) throw notFound('sos_not_found');
  return { row, relation };
}

export interface Permissions {
  claim: boolean;
  statuses: ResponderStatus[];
  release: boolean;
  escalate: boolean;
  cancel: boolean;
  assign: boolean;
  edit: boolean;
  addMedia: boolean;
  contactReporter: boolean;
}

const STAFF: readonly Relation[] = ['coordinator', 'admin', 'system'];

export function permissionsFor(auth: AuthInfo, relation: Relation, row: EmergencyRow, settings: EmergencySettings, mediaEnabled: boolean): Permissions {
  const open = !isTerminal(row.status);
  const opActive = row.operation_status === 'active';
  const isAssignee = !!row.assigned_volunteer_id && row.assigned_volunteer_id === auth.userId;
  const staff = STAFF.includes(relation);
  // A coordinator manages SOS requests that nobody holds, or that a volunteer of their own organisation holds.
  const manages = relation === 'admin' || relation === 'system' || (relation === 'coordinator' && (!row.assigned_organisation_id || row.assigned_organisation_id === auth.organisationId));
  const unheld = (row.status === 'pending' || row.status === 'escalated') && !row.assigned_volunteer_id;
  const inField = FIELD_ROLES.includes(auth.role) && (relation === 'responder' || relation === 'coordinator');
  const statuses = isAssignee && open && opActive ? RESPONDER_STATUSES.filter((s) => canTransition(row.status, s)) : [];
  const workingIt = isAssignee && (EMERGENCY_ACTIVE_STATUSES.includes(row.status) || row.status === 'escalated');
  return {
    claim: inField && open && opActive && unheld,
    statuses,
    release: open && !!row.assigned_volunteer_id && (isAssignee || manages) && row.status !== 'arrived' && row.status !== 'in_progress',
    escalate: open && opActive && relation !== 'reporter',
    cancel: open && (relation === 'reporter' || (staff && manages)),
    assign: open && opActive && staff && manages,
    edit: open && staff && manages,
    addMedia: open && mediaEnabled && (relation === 'reporter' || isAssignee),
    contactReporter: staff || (workingIt && settings.shareReporterPhone),
  };
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/**
 * The SOS as one caller may see it. Precise location goes only to people inside the SOS's scope
 * (this function is never reached otherwise); the reporter's phone only to coordinators,
 * administrators and the volunteer working the SOS.
 */
export function present(auth: AuthInfo, relation: Relation, row: EmergencyRow, settings: EmergencySettings, mediaEnabled: boolean) {
  const can = permissionsFor(auth, relation, row, settings, mediaEnabled);
  const isReporter = relation === 'reporter';
  return {
    id: row.id,
    reference: row.reference,
    operation: { id: row.operation_id, name: row.operation_name, status: row.operation_status },
    area: row.area_id
      ? { id: row.area_id, upazila: row.upazila, union: row.union_name, ward: row.ward, upazilaBn: row.upazila_bn, unionBn: row.union_bn }
      : null,
    category: row.category,
    priority: row.priority,
    status: row.status,
    version: row.version,
    description: row.description,
    assistanceNeeded: row.assistance_needed,
    peopleAffected: row.people_affected,
    additionalInfo: row.additional_info,
    location: {
      source: row.location_source,
      lat: row.lat,
      lng: row.lng,
      accuracyM: row.accuracy_m,
      capturedAt: iso(row.location_captured_at),
      addressText: row.address_text,
      deviceFix: row.device_lat !== null && row.device_lng !== null ? { lat: row.device_lat, lng: row.device_lng, accuracyM: row.device_accuracy_m } : null,
    },
    reporter: {
      id: isReporter || STAFF.includes(relation) ? row.reporter_id : null,
      name: row.reporter_name,
      mobile: can.contactReporter || isReporter ? row.reporter_mobile : null,
      mobileMasked: maskPhone(row.reporter_mobile),
    },
    assignee: row.assigned_volunteer_id
      ? {
          id: row.assigned_volunteer_id,
          name: row.assignee_name,
          organisation: row.assignee_org,
          organisationId: row.assigned_organisation_id,
          // Staff can call the volunteer; the reporter and other volunteers cannot.
          mobile: STAFF.includes(relation) ? row.assignee_mobile : null,
          isMe: row.assigned_volunteer_id === auth.userId,
        }
      : null,
    assignedAt: iso(row.assigned_at),
    escalationLevel: row.escalation_level,
    escalatedAt: iso(row.escalated_at),
    resolvedAt: iso(row.resolved_at),
    cancelledAt: iso(row.cancelled_at),
    closeReason: row.close_reason,
    reportedAt: iso(row.reported_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    redacted: !!row.redacted_at,
    mediaCount: row.media_count,
    viewer: relation,
    can,
  };
}
export type EmergencyView = ReturnType<typeof present>;

// ---------------------------------------------------------------- recipients and notifications
type Recipient = { id: string; role: Role };

/** Volunteers and coordinators of the operation's approved member organisations; off-duty volunteers are skipped. */
export async function responderRecipients(db: DbOrTx, operationId: string, exceptUserId?: string | null): Promise<Recipient[]> {
  return query<Recipient>(
    db,
    sql`select u.user_id as id, u.role
          from app_user u
          join operation_membership m on m.organisation_id = u.organisation_id and m.status = 'approved'
          left join volunteer_availability va on va.user_id = u.user_id
         where m.operation_id = ${operationId}
           and u.status = 'active'
           and u.role in ('FIELD_VOLUNTEER', 'GROUP_COORDINATOR')
           and (u.role = 'GROUP_COORDINATOR' or coalesce(va.status, 'available') <> 'off_duty')
           and u.user_id is distinct from ${exceptUserId ?? null}::uuid`,
  );
}

/** Coordinators of member organisations and the operation's administrators; System Administrators from `level` 2. */
export async function escalationRecipients(db: DbOrTx, operationId: string, level: number): Promise<Recipient[]> {
  return query<Recipient>(
    db,
    sql`select u.user_id as id, u.role from app_user u
          join operation_membership m on m.organisation_id = u.organisation_id and m.status = 'approved'
         where m.operation_id = ${operationId} and u.status = 'active' and u.role = 'GROUP_COORDINATOR'
        union
        select u.user_id, u.role from app_user u
          join operation_admin oa on oa.user_id = u.user_id
         where oa.operation_id = ${operationId} and u.status = 'active'
        union
        select u.user_id, u.role from app_user u
         where ${level} >= 2 and u.role = 'SYSTEM_ADMINISTRATOR' and u.status = 'active'`,
  );
}

/** Where a notification about an SOS opens for each role. */
export function sosLink(role: Role, id: string): string {
  if (role === 'FIELD_VOLUNTEER') return `/field/sos/${id}`;
  if (role === 'OBSERVER') return `/app/sos/${id}`;
  return `/app/emergencies/${id}`;
}

/** In-app notifications (the existing notification table); one call per role so each gets its own link. */
export async function notifySos(
  db: DbOrTx,
  recipients: Recipient[],
  type: NotificationType,
  row: Pick<EmergencyRow, 'id' | 'reference' | 'category'>,
  extra: Record<string, string | number> = {},
): Promise<void> {
  const byRole = new Map<Role, string[]>();
  for (const r of recipients) byRole.set(r.role, [...(byRole.get(r.role) ?? []), r.id]);
  for (const [role, ids] of byRole) {
    await notify(db, ids, type, { ref: row.reference, category: row.category, ...extra }, sosLink(role, row.id));
  }
}

export async function recordStatusEvent(
  db: DbOrTx,
  e: { id: string },
  from: EmergencyStatus | null,
  to: EmergencyStatus,
  action: string,
  actor: AuthInfo | null,
  note: string | null | undefined,
  at: Date,
  /** Role recorded when there is no signed-in actor (default SYSTEM; PUBLIC for a report from the public page). */
  fallbackRole = 'SYSTEM',
): Promise<void> {
  await db.execute(
    sql`insert into emergency_status_event (emergency_id, from_status, to_status, action, actor_user_id, actor_role, note, created_at)
        values (${e.id}, ${from}, ${to}, ${action}, ${actor?.userId ?? null}, ${actor?.role ?? fallbackRole}, ${note ?? null}, ${at})`,
  );
}

export function actorOf(auth: AuthInfo) {
  return { userId: auth.userId, organisationId: auth.organisationId, deviceId: auth.deviceId };
}

export function assertScope(relation: Relation | null): asserts relation is Relation {
  if (!relation) throw forbidden('sos_out_of_scope');
}

// ---------------------------------------------------------------- escalation
/** Schedules the next automatic escalation check for an SOS nobody holds. */
export async function scheduleEscalation(db: DbOrTx, emergencyId: string, dueAt: Date): Promise<void> {
  await db.execute(sql`update emergency set escalate_due_at = ${dueAt} where emergency_id = ${emergencyId}`);
  // One second late, so the check never runs a moment before the SOS is due.
  await enqueue(db, 'sos.escalate', { emergencyId }, new Date(dueAt.getTime() + 1000));
}

/**
 * Escalates every SOS that has waited past its threshold with nobody holding it: status becomes
 * `escalated`, coordinators and the operation's administrators are notified (System Administrators
 * too from level 2), and the next check is scheduled until the last level.
 */
export async function escalateOverdue(ctx: AppContext): Promise<number> {
  const now = ctx.now();
  const settings = await loadSettings(ctx.db);
  let done = 0;
  for (;;) {
    const batch = await ctx.db.transaction(async (tx) => {
      const rows = await query<{ id: string; reference: string; category: string; operation_id: string; status: EmergencyStatus; escalation_level: number }>(
        tx,
        sql`select emergency_id as id, reference, category, operation_id, status, escalation_level from emergency
             where escalate_due_at is not null and escalate_due_at <= ${now}
               and status in ('pending', 'escalated') and assigned_volunteer_id is null
             order by escalate_due_at limit 20 for update skip locked`,
      );
      for (const r of rows) {
        const level = r.escalation_level + 1;
        const next = level < MAX_AUTO_ESCALATION_LEVEL ? new Date(now.getTime() + settings.escalateAfterMinutes * 60_000) : null;
        await tx.execute(
          sql`update emergency set status = 'escalated', escalation_level = ${level}, escalated_at = ${now},
                     escalate_due_at = ${next}, updated_at = ${now}, version = version + 1
               where emergency_id = ${r.id}`,
        );
        if (next) await enqueue(tx, 'sos.escalate', { emergencyId: r.id }, new Date(next.getTime() + 1000));
        await recordStatusEvent(tx, r, r.status, 'escalated', 'auto_escalated', null, `level ${level}`, now);
        await audit(tx, ctx.crypto, SYSTEM_ACTOR, {
          action: 'sos.auto_escalated',
          entityType: 'emergency',
          entityId: r.id,
          operationId: r.operation_id,
          details: { reference: r.reference, level, unassignedMinutes: settings.escalateAfterMinutes * level },
        });
        await notifySos(tx, await escalationRecipients(tx, r.operation_id, level), 'sos.escalated', r, { level, minutes: settings.escalateAfterMinutes * level });
      }
      return rows.length;
    });
    done += batch;
    if (batch < 20) return done;
  }
}

let lastSweep = 0;
/** Runs the escalation sweep at most every 30 seconds per process, on top of the job queue (serverless instances may sleep). */
export async function sweepIfDue(ctx: AppContext): Promise<void> {
  const t = Date.now();
  if (t - lastSweep < 30_000) return;
  lastSweep = t;
  try {
    await escalateOverdue(ctx);
  } catch {
    lastSweep = 0;
  }
}
