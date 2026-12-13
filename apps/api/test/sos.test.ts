// Emergency SOS & volunteer rescue coordination: the whole workflow through the real API and database.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { uuidv7 } from '@relief/shared';
import { query, queryOne } from '../src/db/client.js';
import { operationObserver } from '../src/db/schema.js';
import { S3MediaStorage } from '../src/services/media-storage.js';
import { runRetention } from '../src/services/retention.js';
import { PASSWORD, buildWorld, createTestEnv, insertUser, type Session, type TestEnv, type World } from './helpers.js';

let env: TestEnv;
let w: World;
let observer: Session;
let observer2: Session;
const db = () => env.runtime.ctx.db;

interface SosBody {
  created?: boolean;
  emergency: {
    id: string;
    reference: string;
    status: string;
    priority: string;
    version: number;
    location: { source: string; lat: number | null; lng: number | null; accuracyM: number | null; deviceFix: unknown };
    reporter: { mobile: string | null; mobileMasked: string };
    assignee: { id: string } | null;
    escalationLevel: number;
    can: Record<string, unknown> & { statuses: string[] };
  };
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF'), Buffer.alloc(200, 7)]);

async function addObserver(mobile: string, name: string): Promise<Session> {
  const id = await insertUser(env, 'OBSERVER', mobile, null, name);
  await db().insert(operationObserver).values({ operationId: w.operationId, userId: id, invitedBy: w.opAdmin.userId });
  return w.client.login(mobile, PASSWORD);
}

function sosInput(extra: Record<string, unknown> = {}) {
  return {
    clientRequestId: uuidv7(),
    operationId: w.operationId,
    category: 'trapped',
    description: 'Family of five on the roof, water rising',
    peopleAffected: 5,
    location: { lat: 23.0159, lng: 91.3976, source: 'gps', accuracyM: 12.4, capturedAt: new Date(env.clock.t - 5000).toISOString() },
    addressText: 'Behind Dharmapur primary school',
    ...extra,
  };
}

async function create(session: Session = observer, extra: Record<string, unknown> = {}) {
  const r = await w.client.call<SosBody>('POST', '/api/sos', { session, body: sosInput(extra) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.emergency;
}

async function notificationsOf(session: Session) {
  const r = await w.client.call<{ notifications: { type: string; params: Record<string, unknown>; link: string | null }[] }>('GET', '/api/notifications', { session });
  return r.body.notifications;
}

/** Moves the clock and signs everyone in again (access tokens last 15 minutes). */
async function advance(ms: number) {
  await w.advance(ms);
  for (const [s, mobile] of [
    [observer, '01900000001'],
    [observer2, '01900000002'],
  ] as const) {
    s.token = (await w.client.login(mobile, PASSWORD, s.deviceId)).token;
  }
}

const statusOf = async (id: string) => (await queryOne<{ status: string }>(db(), sql`select status from emergency where emergency_id = ${id}`))?.status;

beforeAll(async () => {
  env = await createTestEnv();
  w = await buildWorld(env);
  observer = await addObserver('01900000001', 'Observer One');
  observer2 = await addObserver('01900000002', 'Observer Two');
});
afterAll(async () => env?.close());

describe('creating an SOS (Observer)', () => {
  it('saves it as pending at once, with an honest location, and notifies responders in the app', async () => {
    const r = await w.client.call<SosBody>('POST', '/api/sos', { session: observer, body: sosInput() });
    expect(r.status).toBe(201);
    const e = r.body.emergency;
    expect(e.status).toBe('pending');
    expect(e.reference).toMatch(/^SOS-[2-9A-Z]{6}$/);
    expect(e.priority).toBe('critical');
    expect(e.location).toMatchObject({ source: 'gps', lat: 23.0159, lng: 91.3976, accuracyM: 12 });

    for (const s of [w.orgA.volunteer, w.orgA.coordinator, w.orgB.volunteer, w.opAdmin]) {
      const n = (await notificationsOf(s)).find((x) => x.type === 'sos.new');
      expect(n?.params).toMatchObject({ ref: e.reference, category: 'trapped' });
    }
    expect((await notificationsOf(w.orgA.volunteer)).find((x) => x.type === 'sos.new')?.link).toBe(`/field/sos/${e.id}`);
    // System administrators are told only from escalation level 2.
    expect((await notificationsOf(w.sysadmin)).some((x) => x.type === 'sos.new')).toBe(false);

    const history = await query<{ to_status: string; action: string }>(db(), sql`select to_status, action from emergency_status_event where emergency_id = ${e.id}`);
    expect(history).toEqual([{ to_status: 'pending', action: 'created' }]);
    const audit = await queryOne<{ details: Record<string, unknown> }>(db(), sql`select details from audit_log where action = 'sos.created' and entity_id = ${e.id}`);
    expect(audit?.details).toMatchObject({ reference: e.reference, hasCoordinates: true });
    // No free text or coordinates in the audit trail.
    expect(JSON.stringify(audit?.details)).not.toContain('roof');
    expect(JSON.stringify(audit?.details)).not.toContain('23.0159');
    await w.client.call('POST', `/api/sos/${e.id}/cancel`, { session: observer, body: {} });
  });

  it('keeps the phone number the reporter typed, and shows it to staff instead of the account number', async () => {
    const r = await w.client.call<SosBody>('POST', '/api/sos', { session: observer2, body: sosInput({ contactMobile: '01977665544' }) });
    expect(r.status).toBe(201);
    const asStaff = await w.client.call<SosBody>('GET', `/api/sos/${r.body.emergency.id}`, { session: w.opAdmin });
    expect(asStaff.body.emergency.reporter.mobile).toBe('01977665544');
    expect((await w.client.call('POST', '/api/sos', { session: observer2, body: sosInput({ contactMobile: '123' }) })).status).toBe(400);
  });

  it('returns the first SOS when the same request is sent again (duplicate protection)', async () => {
    const input = sosInput({ category: 'medical' });
    const first = await w.client.call<SosBody>('POST', '/api/sos', { session: observer, body: input });
    const again = await w.client.call<SosBody>('POST', '/api/sos', { session: observer, body: input });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.emergency.id).toBe(first.body.emergency.id);
    const n = await queryOne<{ n: number }>(db(), sql`select count(*)::int as n from emergency where client_request_id = ${input.clientRequestId}`);
    expect(n?.n).toBe(1);
    await w.client.call('POST', `/api/sos/${first.body.emergency.id}/cancel`, { session: observer, body: {} });
  });

  it('claims no accuracy for a hand-placed pin, and keeps the device reading beside it', async () => {
    const e = await create(observer, {
      category: 'flood',
      location: { lat: 23.02, lng: 91.4, source: 'map', accuracyM: 3 },
      deviceFix: { lat: 23.03, lng: 91.41, accuracyM: 850, capturedAt: new Date(env.clock.t).toISOString() },
    });
    expect(e.location).toMatchObject({ source: 'map', lat: 23.02, lng: 91.4, accuracyM: null, deviceFix: { lat: 23.03, lng: 91.41, accuracyM: 850 } });
    await w.client.call('POST', `/api/sos/${e.id}/cancel`, { session: observer, body: {} });
  });

  it('accepts an address alone, and refuses a report with no location at all', async () => {
    const r = await w.client.call<SosBody>('POST', '/api/sos', { session: observer, body: sosInput({ location: undefined, category: 'food_water' }) });
    expect(r.status).toBe(201);
    expect(r.body.emergency.location).toMatchObject({ source: 'address', lat: null, lng: null, accuracyM: null });
    await w.client.call('POST', `/api/sos/${r.body.emergency.id}/cancel`, { session: observer, body: {} });

    const none = await w.client.call('POST', '/api/sos', { session: observer, body: sosInput({ location: undefined, addressText: undefined }) });
    expect(none.status).toBe(400);
    expect(JSON.stringify(none.body)).toContain('location_required');
  });

  it('is open only to Observers invited to the operation', async () => {
    expect((await w.client.call('POST', '/api/sos', { session: w.orgA.volunteer, body: sosInput() })).status).toBe(403);
    await insertUser(env, 'OBSERVER', '01900000003', null, 'Uninvited');
    const outsider = await w.client.login('01900000003', PASSWORD);
    expect((await w.client.call('POST', '/api/sos', { session: outsider, body: sosInput() })).status).toBe(403);
  });

  it('limits how many SOS one Observer can have open', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await create(observer, { category: 'other' })).id);
    const r = await w.client.call<{ code: string }>('POST', '/api/sos', { session: observer, body: sosInput() });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('too_many_open_sos');
    for (const id of ids) await w.client.call('POST', `/api/sos/${id}/cancel`, { session: observer, body: {} });
  });
});

describe('who sees an SOS', () => {
  it('shows it to responders and staff of the operation and to the reporter, and to no other Observer', async () => {
    const e = await create(observer2, { category: 'fire' });
    for (const s of [w.orgA.volunteer, w.orgB.volunteer, w.orgA.coordinator, w.opAdmin, w.sysadmin, observer2]) {
      expect((await w.client.call('GET', `/api/sos/${e.id}`, { session: s })).status).toBe(200);
    }
    expect((await w.client.call('GET', `/api/sos/${e.id}`, { session: observer })).status).toBe(404);
    const mine = await w.client.call<{ emergencies: { id: string }[] }>('GET', '/api/sos?view=all', { session: observer });
    expect(mine.body.emergencies.some((x) => x.id === e.id)).toBe(false);

    // Phone numbers: staff see them; a volunteer only while handling the SOS; others see the masked form.
    const asVolunteer = await w.client.call<SosBody>('GET', `/api/sos/${e.id}`, { session: w.orgA.volunteer });
    expect(asVolunteer.body.emergency.reporter.mobile).toBeNull();
    expect(asVolunteer.body.emergency.reporter.mobileMasked).not.toBe('01900000002');
    const asCoordinator = await w.client.call<SosBody>('GET', `/api/sos/${e.id}`, { session: w.orgA.coordinator });
    expect(asCoordinator.body.emergency.reporter.mobile).toBe('01900000002');
    await w.client.call('POST', `/api/sos/${e.id}/cancel`, { session: observer2, body: {} });
  });

  it('keeps dashboards and settings to the roles that own them', async () => {
    expect((await w.client.call('GET', '/api/sos/stats', { session: observer })).status).toBe(403);
    expect((await w.client.call('GET', '/api/sos/stats', { session: w.orgA.volunteer })).status).toBe(403);
    expect((await w.client.call('GET', '/api/sos/settings', { session: w.opAdmin })).status).toBe(403);
    expect((await w.client.call('GET', '/api/sos/notification-stats', { session: w.orgA.coordinator })).status).toBe(403);
    expect((await w.client.call('GET', '/api/sos/stats', { session: w.opAdmin })).status).toBe(200);
  });
});

describe('volunteer response', () => {
  let id: string;

  it('lets exactly one of two volunteers claim the same SOS', async () => {
    id = (await create(observer, { category: 'collapse' })).id;
    const [a, b] = await Promise.all([
      w.client.call<SosBody & { code?: string }>('POST', `/api/sos/${id}/claim`, { session: w.orgA.volunteer, body: {} }),
      w.client.call<SosBody & { code?: string }>('POST', `/api/sos/${id}/claim`, { session: w.orgB.volunteer, body: {} }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((a.status === 409 ? a : b).body.code).toBe('sos_already_taken');
    const winner = a.status === 200 ? w.orgA.volunteer : w.orgB.volunteer;
    const row = await queryOne<{ status: string; assigned_volunteer_id: string }>(db(), sql`select status, assigned_volunteer_id from emergency where emergency_id = ${id}`);
    expect(row).toEqual({ status: 'accepted', assigned_volunteer_id: winner.userId });
    expect(await query(db(), sql`select 1 from emergency_assignment where emergency_id = ${id} and status = 'active'`)).toHaveLength(1);
    // Keep orgA's first volunteer on it for the rest of this block.
    if (winner !== w.orgA.volunteer) {
      expect((await w.client.call('POST', `/api/sos/${id}/release`, { session: winner, body: { reason: 'test reset' } })).status).toBe(200);
      expect((await w.client.call('POST', `/api/sos/${id}/claim`, { session: w.orgA.volunteer, body: {} })).status).toBe(200);
    }
    expect((await notificationsOf(observer)).find((n) => n.type === 'sos.status')?.params).toMatchObject({ status: 'accepted' });
    // The volunteer handling it may now call the reporter (the default setting allows it).
    const held = await w.client.call<SosBody>('GET', `/api/sos/${id}`, { session: w.orgA.volunteer });
    expect(held.body.emergency.reporter.mobile).toBe('01900000001');
  });

  it('allows one active SOS per volunteer', async () => {
    const other = await create(observer2, { category: 'rescue' });
    const r = await w.client.call<{ code: string }>('POST', `/api/sos/${other.id}/claim`, { session: w.orgA.volunteer, body: {} });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('volunteer_has_active_sos');
    await w.client.call('POST', `/api/sos/${other.id}/cancel`, { session: observer2, body: {} });
  });

  it('validates every status change on the server and records who made it', async () => {
    const skip = await w.client.call<{ code: string }>('POST', `/api/sos/${id}/status`, { session: w.orgA.volunteer, body: { status: 'resolved' } });
    expect(skip.status).toBe(409);
    expect(skip.body.code).toBe('sos_invalid_transition');
    expect((await w.client.call('POST', `/api/sos/${id}/status`, { session: w.orgA.volunteer2, body: { status: 'responding' } })).status).toBe(403);

    let version = (await w.client.call<SosBody>('GET', `/api/sos/${id}`, { session: w.orgA.volunteer })).body.emergency.version;
    const stale = await w.client.call<{ code: string }>('POST', `/api/sos/${id}/status`, { session: w.orgA.volunteer, body: { status: 'responding', version: version - 1 } });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('sos_changed');

    for (const status of ['responding', 'arrived', 'in_progress', 'resolved']) {
      const r = await w.client.call<SosBody>('POST', `/api/sos/${id}/status`, { session: w.orgA.volunteer, body: { status, version } });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.emergency.status).toBe(status);
      version = r.body.emergency.version;
    }
    const events = await query<{ to_status: string; actor_user_id: string | null }>(
      db(),
      sql`select to_status, actor_user_id from emergency_status_event where emergency_id = ${id} order by event_id`,
    );
    expect(events.slice(-4).map((x) => x.to_status)).toEqual(['responding', 'arrived', 'in_progress', 'resolved']);
    expect(events.slice(-4).every((x) => x.actor_user_id === w.orgA.volunteer.userId)).toBe(true);
    const assignment = await queryOne<{ status: string }>(
      db(),
      sql`select status from emergency_assignment where emergency_id = ${id} and volunteer_id = ${w.orgA.volunteer.userId} order by created_at desc limit 1`,
    );
    expect(assignment?.status).toBe('completed');
    // Closed: it leaves other volunteers' view, and its own responder cannot take it again.
    expect((await w.client.call('POST', `/api/sos/${id}/claim`, { session: w.orgB.volunteer, body: {} })).status).toBe(404);
    const again = await w.client.call<{ code: string }>('POST', `/api/sos/${id}/claim`, { session: w.orgA.volunteer, body: {} });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('sos_closed');
  });

  it('keeps the status history append-only and SOS rows undeletable in the database', async () => {
    await expect(db().execute(sql`update emergency_status_event set note = 'edited' where emergency_id = ${id}`)).rejects.toThrow();
    await expect(db().execute(sql`delete from emergency where emergency_id = ${id}`)).rejects.toThrow();
  });
});

describe('coordinators and administrators', () => {
  it('assign and reassign within their own scope', async () => {
    const e = await create(observer, { category: 'missing_person' });
    // A coordinator assigns only their own organisation's volunteers.
    expect((await w.client.call('POST', `/api/sos/${e.id}/assign`, { session: w.orgA.coordinator, body: { volunteerId: w.orgB.volunteer.userId } })).status).toBe(403);
    const own = await w.client.call<SosBody>('POST', `/api/sos/${e.id}/assign`, { session: w.orgA.coordinator, body: { volunteerId: w.orgA.volunteer2.userId } });
    expect(own.status).toBe(200);
    expect(own.body.emergency.status).toBe('assigned');
    expect((await notificationsOf(w.orgA.volunteer2)).find((n) => n.type === 'sos.assigned')?.params).toMatchObject({ ref: e.reference });

    // The operation administrator reassigns across organisations; the previous volunteer is told.
    const re = await w.client.call<SosBody>('POST', `/api/sos/${e.id}/assign`, { session: w.opAdmin, body: { volunteerId: w.orgB.volunteer.userId } });
    expect(re.status).toBe(200);
    expect(re.body.emergency.assignee?.id).toBe(w.orgB.volunteer.userId);
    expect((await notificationsOf(w.orgA.volunteer2)).some((n) => n.type === 'sos.released')).toBe(true);
    const assignments = await query<{ status: string; kind: string }>(db(), sql`select status, kind from emergency_assignment where emergency_id = ${e.id} order by created_at`);
    expect(assignments).toEqual([
      { status: 'replaced', kind: 'assigned' },
      { status: 'active', kind: 'reassigned' },
    ]);
    // orgA's coordinator no longer manages it once another organisation holds it.
    expect((await w.client.call('POST', `/api/sos/${e.id}/assign`, { session: w.orgA.coordinator, body: { volunteerId: w.orgA.volunteer2.userId } })).status).toBe(403);

    // The assigned volunteer confirms, then hands it back.
    const accept = await w.client.call<SosBody>('POST', `/api/sos/${e.id}/status`, { session: w.orgB.volunteer, body: { status: 'accepted' } });
    expect(accept.body.emergency.status).toBe('accepted');
    const back = await w.client.call<SosBody>('POST', `/api/sos/${e.id}/release`, { session: w.orgB.volunteer, body: { reason: 'boat engine failed' } });
    expect(back.status).toBe(200);
    expect(back.body.emergency.status).toBe('pending');
    expect(back.body.emergency.assignee).toBeNull();

    // Closing someone else's SOS needs a reason.
    const noReason = await w.client.call<{ code: string }>('POST', `/api/sos/${e.id}/cancel`, { session: w.opAdmin, body: {} });
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('reason_required');
    const cancelled = await w.client.call<SosBody>('POST', `/api/sos/${e.id}/cancel`, { session: w.opAdmin, body: { reason: 'Found safe by family' } });
    expect(cancelled.body.emergency.status).toBe('cancelled');
    expect((await notificationsOf(observer)).some((n) => n.type === 'sos.status' && n.params.status === 'cancelled')).toBe(true);
  });

  it('shows volunteer availability, and does not notify off-duty volunteers', async () => {
    expect((await w.client.call('PUT', '/api/sos/availability', { session: w.orgA.volunteer2, body: { status: 'off_duty' } })).status).toBe(200);
    const board = await w.client.call<{ volunteers: { id: string; availability: string }[] }>('GET', `/api/sos/volunteers?operationId=${w.operationId}`, { session: w.opAdmin });
    expect(board.body.volunteers.find((v) => v.id === w.orgA.volunteer2.userId)?.availability).toBe('off_duty');
    const before = (await notificationsOf(w.orgA.volunteer2)).filter((n) => n.type === 'sos.new').length;
    const e = await create(observer2, { category: 'other' });
    expect((await notificationsOf(w.orgA.volunteer2)).filter((n) => n.type === 'sos.new').length).toBe(before);
    await w.client.call('PUT', '/api/sos/availability', { session: w.orgA.volunteer2, body: { status: 'available' } });
    await w.client.call('POST', `/api/sos/${e.id}/cancel`, { session: observer2, body: {} });
  });
});

describe('automatic escalation', () => {
  it('escalates an SOS nobody took: first to coordinators and administrators, then to system administrators', async () => {
    const e = await create(observer2, { category: 'flood' });
    await env.runtime.worker.drain();
    expect(await statusOf(e.id)).toBe('pending');

    await advance(11 * 60_000);
    await env.runtime.worker.drain();
    const one = await queryOne<{ status: string; escalation_level: number }>(db(), sql`select status, escalation_level from emergency where emergency_id = ${e.id}`);
    expect(one).toEqual({ status: 'escalated', escalation_level: 1 });
    expect((await notificationsOf(w.opAdmin)).find((n) => n.type === 'sos.escalated' && n.params.ref === e.reference)?.params).toMatchObject({ level: 1 });
    expect((await notificationsOf(w.sysadmin)).some((n) => n.type === 'sos.escalated' && n.params.ref === e.reference)).toBe(false);

    await advance(11 * 60_000);
    await env.runtime.worker.drain();
    expect((await queryOne<{ escalation_level: number }>(db(), sql`select escalation_level from emergency where emergency_id = ${e.id}`))?.escalation_level).toBe(2);
    expect((await notificationsOf(w.sysadmin)).find((n) => n.type === 'sos.escalated' && n.params.ref === e.reference)?.link).toBe(`/app/emergencies/${e.id}`);

    // Level 2 is the last automatic step.
    await advance(30 * 60_000);
    await env.runtime.worker.drain();
    expect((await queryOne<{ escalation_level: number }>(db(), sql`select escalation_level from emergency where emergency_id = ${e.id}`))?.escalation_level).toBe(2);
    const auto = await query<{ actor_role: string }>(db(), sql`select actor_role from emergency_status_event where emergency_id = ${e.id} and action = 'auto_escalated'`);
    expect(auto).toEqual([{ actor_role: 'SYSTEM' }, { actor_role: 'SYSTEM' }]);
    // An escalated SOS can still be claimed.
    const claim = await w.client.call<SosBody>('POST', `/api/sos/${e.id}/claim`, { session: w.orgB.volunteer, body: {} });
    expect(claim.body.emergency.status).toBe('accepted');
    await w.client.call('POST', `/api/sos/${e.id}/release`, { session: w.orgB.volunteer, body: {} });
    await w.client.call('POST', `/api/sos/${e.id}/cancel`, { session: observer2, body: {} });
  });

  it('does not escalate an SOS a volunteer has taken', async () => {
    const e = await create(observer2, { category: 'medical' });
    expect((await w.client.call('POST', `/api/sos/${e.id}/claim`, { session: w.orgA.volunteer, body: {} })).status).toBe(200);
    await advance(15 * 60_000);
    await env.runtime.worker.drain();
    expect(await statusOf(e.id)).toBe('accepted');
    await w.client.call('POST', `/api/sos/${e.id}/release`, { session: w.orgA.volunteer, body: {} });
    await w.client.call('POST', `/api/sos/${e.id}/cancel`, { session: observer2, body: {} });
  });
});

describe('photos and videos', () => {
  let id: string;
  beforeAll(async () => {
    id = (await create(observer, { category: 'collapse' })).id;
  });

  const init = (mime: string, sizeBytes: number, session: Session = observer) =>
    w.client.call<{ media: { id: string }; upload: { url: string; headers: Record<string, string> } }>('POST', `/api/sos/${id}/media`, {
      session,
      body: { mime, sizeBytes },
    });

  it('uploads separately from the SOS, checks the stored bytes, and serves them through short-lived signed links', async () => {
    const r = await init('image/jpeg', JPEG.length);
    expect(r.status).toBe(201);
    const put = await env.app.inject({ method: 'PUT', url: r.body.upload.url, payload: JPEG, headers: { 'content-type': 'image/jpeg' } });
    expect(put.statusCode).toBe(204);
    const done = await w.client.call<{ media: { status: string } }>('POST', `/api/sos/${id}/media/${r.body.media.id}/complete`, { session: observer, body: {} });
    expect(done.body.media.status).toBe('ready');

    const detail = await w.client.call<{ media: { url: string | null }[]; emergency: { mediaCount: number } }>('GET', `/api/sos/${id}`, { session: w.orgA.volunteer });
    expect(detail.body.emergency.mediaCount).toBe(1);
    const url = detail.body.media[0]?.url as string;
    expect(url).toMatch(/^\/api\/sos\/media\/[0-9a-f-]+\/content\?exp=\d+&sig=/);
    const get = await env.app.inject({ method: 'GET', url });
    expect(get.statusCode).toBe(200);
    expect(get.headers['content-type']).toBe('image/jpeg');
    expect(Buffer.compare(get.rawPayload, JPEG)).toBe(0);
    const ranged = await env.app.inject({ method: 'GET', url, headers: { range: 'bytes=0-3' } });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.rawPayload.length).toBe(4);

    // A tampered, unsigned or expired link is refused.
    expect((await env.app.inject({ method: 'GET', url: url.replace(/sig=.{4}/, 'sig=AAAA') })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'GET', url: url.split('?')[0] as string })).statusCode).toBe(400);
    await advance(11 * 60_000);
    expect((await env.app.inject({ method: 'GET', url })).statusCode).toBe(403);
    const row = await queryOne<{ storage: string }>(db(), sql`select storage from emergency_media where media_id = ${r.body.media.id}`);
    expect(row?.storage).toBe('local');
  });

  it('rejects content that does not match its declared type, without touching the SOS', async () => {
    const r = await init('image/png', 64);
    const html = Buffer.from('<html><script>alert(1)</script></html>'.padEnd(64, ' '));
    expect((await env.app.inject({ method: 'PUT', url: r.body.upload.url, payload: html, headers: { 'content-type': 'image/png' } })).statusCode).toBe(204);
    const done = await w.client.call<{ code: string }>('POST', `/api/sos/${id}/media/${r.body.media.id}/complete`, { session: observer, body: {} });
    expect(done.status).toBe(400);
    expect(done.body.code).toBe('media_content_invalid');
    expect((await queryOne<{ status: string }>(db(), sql`select status from emergency_media where media_id = ${r.body.media.id}`))?.status).toBe('failed');
    expect(await statusOf(id)).toBe('pending');
  });

  it('enforces type and size before and during upload, and who may add files', async () => {
    expect((await init('image/gif', 100)).status).toBe(400);
    expect((await init('image/jpeg', 6 * 1024 * 1024)).status).toBe(400);
    const small = await init('image/jpeg', 50);
    // More bytes than declared are refused while writing.
    expect((await env.app.inject({ method: 'PUT', url: small.body.upload.url, payload: Buffer.concat([JPEG, JPEG]), headers: { 'content-type': 'image/jpeg' } })).statusCode).toBe(400);
    const wrongType = await init('image/jpeg', JPEG.length);
    expect((await env.app.inject({ method: 'PUT', url: wrongType.body.upload.url, payload: JPEG, headers: { 'content-type': 'image/png' } })).statusCode).toBe(400);
    // Another Observer cannot even see this SOS.
    expect((await init('image/jpeg', 100, observer2)).status).toBe(404);
  });
});

describe('System Administrator settings', () => {
  it('can switch new SOS off, with a clear answer to the Observer', async () => {
    const settings = (await w.client.call<{ settings: Record<string, unknown> }>('GET', '/api/sos/settings', { session: w.sysadmin })).body.settings;
    expect(settings).toMatchObject({ sosEnabled: true, escalateAfterMinutes: 10 });
    expect((await w.client.call('PUT', '/api/sos/settings', { session: w.sysadmin, body: { ...settings, sosEnabled: false } })).status).toBe(200);
    const r = await w.client.call<{ code: string }>('POST', '/api/sos', { session: observer2, body: sosInput() });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('sos_disabled');
    expect((await w.client.call('PUT', '/api/sos/settings', { session: w.sysadmin, body: settings })).status).toBe(200);
    expect(await queryOne(db(), sql`select 1 from audit_log where action = 'sos.settings_changed'`)).toBeTruthy();
  });

  it('reports in-app notification delivery honestly (no SMS or push claimed)', async () => {
    const r = await w.client.call<{ channel: string; types: { type: string; sent: number }[] }>('GET', '/api/sos/notification-stats', { session: w.sysadmin });
    expect(r.body.channel).toBe('in_app');
    expect(r.body.types.find((x) => x.type === 'sos.new')?.sent).toBeGreaterThan(0);
  });
});

describe('retention', () => {
  it('removes location, free text and media of closed SOS after the retention period', async () => {
    const e = await create(observer2, { category: 'fire' });
    const init = await w.client.call<{ media: { id: string }; upload: { url: string } }>('POST', `/api/sos/${e.id}/media`, {
      session: observer2,
      body: { mime: 'image/jpeg', sizeBytes: JPEG.length },
    });
    await env.app.inject({ method: 'PUT', url: init.body.upload.url, payload: JPEG, headers: { 'content-type': 'image/jpeg' } });
    await w.client.call('POST', `/api/sos/${e.id}/media/${init.body.media.id}/complete`, { session: observer2, body: {} });
    await w.client.call('POST', `/api/sos/${e.id}/cancel`, { session: observer2, body: {} });

    await runRetention(env.runtime.ctx);
    expect((await queryOne<{ redacted_at: Date | null }>(db(), sql`select redacted_at from emergency where emergency_id = ${e.id}`))?.redacted_at).toBeNull();

    await advance(91 * 86_400_000);
    await runRetention(env.runtime.ctx);
    const row = await queryOne<Record<string, unknown>>(
      db(),
      sql`select latitude, longitude, accuracy_m, address_text, description, redacted_at, reference, category from emergency where emergency_id = ${e.id}`,
    );
    expect(row).toMatchObject({ latitude: null, longitude: null, accuracy_m: null, address_text: null, description: null, reference: e.reference, category: 'fire' });
    expect(row?.redacted_at).not.toBeNull();
    expect((await queryOne<{ status: string }>(db(), sql`select status from emergency_media where media_id = ${init.body.media.id}`))?.status).toBe('deleted');
  });
});

describe('public SOS (no account)', () => {
  const guestInput = (extra: Record<string, unknown> = {}) => ({
    clientRequestId: uuidv7(),
    operationId: w.operationId,
    category: 'flood',
    peopleAffected: 3,
    addressText: 'Near the old bridge, Fulgazi',
    contactMobile: '01911222333',
    contactName: 'Passer By',
    ...extra,
  });
  const send = (body: unknown) => env.app.inject({ method: 'POST', url: '/api/sos/public', payload: body as Record<string, unknown> });

  it('saves a report from a visitor with no session, notifies responders, and shows staff how to reach them', async () => {
    const r = await send(guestInput());
    expect(r.statusCode).toBe(201);
    const body = r.json() as { created: boolean; reference: string; status: string };
    expect(body).toMatchObject({ created: true, status: 'pending' });
    expect(body.reference).toMatch(/^SOS-[2-9A-Z]{6}$/);

    const row = await queryOne<{ id: string; reporter_id: string | null; guest_mobile: string; location_source: string }>(
      db(),
      sql`select emergency_id as id, reporter_id, guest_mobile, location_source from emergency where reference = ${body.reference}`,
    );
    expect(row).toMatchObject({ reporter_id: null, guest_mobile: '01911222333', location_source: 'address' });
    for (const s of [w.orgA.volunteer, w.orgA.coordinator, w.opAdmin]) {
      expect((await notificationsOf(s)).some((n) => n.type === 'sos.new' && n.params.ref === body.reference)).toBe(true);
    }
    const event = await queryOne<{ actor_role: string; actor_user_id: string | null }>(db(), sql`select actor_role, actor_user_id from emergency_status_event where emergency_id = ${row?.id}`);
    expect(event).toEqual({ actor_role: 'PUBLIC', actor_user_id: null });
    const audit = await queryOne<{ details: Record<string, unknown> }>(db(), sql`select details from audit_log where action = 'sos.created' and entity_id = ${row?.id}`);
    expect(audit?.details).toMatchObject({ public: true });
    expect(JSON.stringify(audit?.details)).not.toContain('01911222333');

    // Staff and the volunteer who holds it can call the reporter; an unrelated volunteer cannot.
    const asCoordinator = await w.client.call<SosBody>('GET', `/api/sos/${row?.id}`, { session: w.orgA.coordinator });
    expect(asCoordinator.body.emergency.reporter).toMatchObject({ mobile: '01911222333', name: 'Passer By', id: null });
    const asVolunteer = await w.client.call<SosBody>('GET', `/api/sos/${row?.id}`, { session: w.orgA.volunteer });
    expect(asVolunteer.body.emergency.reporter.mobile).toBeNull();
    // The normal workflow carries on: claim, then resolve, with nobody to notify.
    expect((await w.client.call('POST', `/api/sos/${row?.id}/claim`, { session: w.orgA.volunteer, body: {} })).status).toBe(200);
    const held = await w.client.call<SosBody>('GET', `/api/sos/${row?.id}`, { session: w.orgA.volunteer });
    expect(held.body.emergency.reporter.mobile).toBe('01911222333');
    expect((await w.client.call('POST', `/api/sos/${row?.id}/release`, { session: w.orgA.volunteer, body: {} })).status).toBe(200);
    expect((await w.client.call('POST', `/api/sos/${row?.id}/cancel`, { session: w.opAdmin, body: { reason: 'Test report' } })).status).toBe(200);
    // No account, so no one but staff can open it.
    expect((await w.client.call('GET', `/api/sos/${row?.id}`, { session: observer })).status).toBe(404);
  });

  it('returns the first SOS when the same request is sent again', async () => {
    const input = guestInput({ contactMobile: '01911222334' });
    const first = (await send(input)).json() as { reference: string };
    const again = await send(input);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ created: false, reference: first.reference });
    const n = await queryOne<{ n: number }>(db(), sql`select count(*)::int as n from emergency where client_request_id = ${input.clientRequestId}`);
    expect(n?.n).toBe(1);
  });

  it('needs a valid phone number and a location or address', async () => {
    expect((await send(guestInput({ contactMobile: '12345', clientRequestId: uuidv7() }))).statusCode).toBe(400);
    expect((await send(guestInput({ contactMobile: undefined }))).statusCode).toBe(400);
    const noPlace = await send(guestInput({ addressText: undefined }));
    expect(noPlace.statusCode).toBe(400);
    expect(noPlace.body).toContain('location_required');
  });

  it('lets the visitor attach a photo with the upload token, and shows it to staff', async () => {
    const r = await send(guestInput({ contactMobile: '01911222340' }));
    const body = r.json() as { reference: string; upload: { emergencyId: string; token: string } | null };
    expect(body.upload).not.toBeNull();
    const { emergencyId, token } = body.upload as { emergencyId: string; token: string };
    const base = `/api/sos/public/${emergencyId}/media`;
    const post = (url: string, payload: Record<string, unknown>) => env.app.inject({ method: 'POST', url, payload });

    // No token, a wrong token and another SOS's token all fail.
    expect((await post(base, { mime: 'image/jpeg', sizeBytes: JPEG.length })).statusCode).toBe(400);
    expect((await post(base, { mime: 'image/jpeg', sizeBytes: JPEG.length, token: `${token}x` })).statusCode).toBe(403);
    const other = (await send(guestInput({ contactMobile: '01911222341' }))).json() as { upload: { token: string } };
    expect((await post(base, { mime: 'image/jpeg', sizeBytes: JPEG.length, token: other.upload.token })).statusCode).toBe(403);

    const init = await post(base, { mime: 'image/jpeg', sizeBytes: JPEG.length, token });
    expect(init.statusCode).toBe(201);
    const { media, upload } = init.json() as { media: { id: string }; upload: { url: string } };
    expect((await env.app.inject({ method: 'PUT', url: upload.url, payload: JPEG, headers: { 'content-type': 'image/jpeg' } })).statusCode).toBe(204);
    const done = await post(`${base}/${media.id}/complete`, { token });
    expect(done.json()).toMatchObject({ media: { status: 'ready' } });

    const detail = await w.client.call<{ media: { kind: string; url: string | null; byReporter: boolean }[]; emergency: { mediaCount: number } }>('GET', `/api/sos/${emergencyId}`, {
      session: w.orgA.coordinator,
    });
    expect(detail.body.emergency.mediaCount).toBe(1);
    expect(detail.body.media[0]).toMatchObject({ kind: 'image', byReporter: true });
    expect(detail.body.media[0]?.url).toMatch(/^\/api\/sos\/media\//);
    // The same type and content checks apply: a PNG body sent as image/jpeg is refused.
    const bad = (await post(base, { mime: 'image/jpeg', sizeBytes: 100, token })).json() as { media: { id: string }; upload: { url: string } };
    await env.app.inject({ method: 'PUT', url: bad.upload.url, payload: Buffer.alloc(100, 1), headers: { 'content-type': 'image/jpeg' } });
    expect((await post(`${base}/${bad.media.id}/complete`, { token })).statusCode).toBe(400);
  });

  it('stores nothing for a bot that fills the hidden field', async () => {
    const before = await queryOne<{ n: number }>(db(), sql`select count(*)::int as n from emergency`);
    const r = await send(guestInput({ website: 'http://spam.example', contactMobile: '01911222335' }));
    expect(r.statusCode).toBe(201);
    expect((await queryOne<{ n: number }>(db(), sql`select count(*)::int as n from emergency`))?.n).toBe(before?.n);
  });

  it('limits open reports per phone number, and can be switched off separately from signed-in SOS', async () => {
    const mobile = '01911222336';
    for (let i = 0; i < 3; i++) expect((await send(guestInput({ contactMobile: mobile }))).statusCode).toBe(201);
    const over = await send(guestInput({ contactMobile: mobile }));
    expect(over.statusCode).toBe(409);
    expect(over.body).toContain('too_many_open_sos');

    const settings = (await w.client.call<{ settings: Record<string, unknown> }>('GET', '/api/sos/settings', { session: w.sysadmin })).body.settings;
    expect(settings.publicSosEnabled).toBe(true);
    await w.client.call('PUT', '/api/sos/settings', { session: w.sysadmin, body: { ...settings, publicSosEnabled: false } });
    const off = await send(guestInput({ contactMobile: '01911222337' }));
    expect(off.statusCode).toBe(503);
    expect(off.body).toContain('sos_disabled');
    // Signed-in Observers are unaffected.
    expect((await create(observer2, { category: 'other' })).status).toBe('pending');
    await w.client.call('PUT', '/api/sos/settings', { session: w.sysadmin, body: settings });
  });

  it('refuses a closed or unknown operation', async () => {
    expect((await send(guestInput({ operationId: uuidv7(), contactMobile: '01911222338' }))).statusCode).toBe(404);
  });

  it('removes the contact details with the rest of the personal data on retention', async () => {
    const ref = ((await send(guestInput({ contactMobile: '01911222339' }))).json() as { reference: string }).reference;
    const id = (await queryOne<{ id: string }>(db(), sql`select emergency_id as id from emergency where reference = ${ref}`))?.id;
    await w.client.call('POST', `/api/sos/${id}/cancel`, { session: w.opAdmin, body: { reason: 'Test report' } });
    await advance(91 * 86_400_000);
    await runRetention(env.runtime.ctx);
    const row = await queryOne<Record<string, unknown>>(db(), sql`select guest_name, guest_mobile, address_text, redacted_at from emergency where emergency_id = ${id}`);
    expect(row).toMatchObject({ guest_name: null, guest_mobile: null, address_text: null });
    expect(row?.redacted_at).not.toBeNull();
  });

  it('refuses the upload token for a signed-in SOS and once the token has expired', async () => {
    const mine = await create(observer);
    const forged = `${Math.floor(env.clock.t / 1000) + 600}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    expect((await env.app.inject({ method: 'POST', url: `/api/sos/public/${mine.id}/media`, payload: { mime: 'image/jpeg', sizeBytes: 10, token: forged } })).statusCode).toBe(403);
    const r = (await send(guestInput({ contactMobile: '01911222342' }))).json() as { upload: { emergencyId: string; token: string } };
    await w.advance(31 * 60_000);
    const late = await env.app.inject({ method: 'POST', url: `/api/sos/public/${r.upload.emergencyId}/media`, payload: { mime: 'image/jpeg', sizeBytes: 10, token: r.upload.token } });
    expect(late.statusCode).toBe(403);
  });
});

describe('S3-compatible storage signing', () => {
  it('matches the AWS SigV4 presigned URL example', () => {
    const s3 = new S3MediaStorage({
      endpoint: 'https://s3.amazonaws.com',
      region: 'us-east-1',
      bucket: 'examplebucket',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      pathStyle: false,
    });
    const url = s3.presign('GET', 'test.txt', { now: new Date('2013-05-24T00:00:00Z'), expiresSec: 86400 });
    expect(url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });
});
