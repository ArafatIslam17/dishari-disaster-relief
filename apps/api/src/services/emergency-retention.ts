import { sql } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { query } from '../db/client.js';
import { audit, SYSTEM_ACTOR } from '../lib/audit.js';

/**
 * Retention for SOS reports (NFR07 applied to emergencies). Once `cutoff` has passed for a report,
 * either because it was resolved or cancelled before then or because its operation closed before then,
 * its coordinates, device fix, address and free-text fields are removed and its photos and videos are
 * deleted from storage. The reference, category, priority, status, timestamps and the append-only
 * status history (roles, actions and short staff notes) stay, so response times can still be reported.
 */
export async function redactEmergencies(ctx: AppContext, cutoff: Date): Promise<{ emergencies: number; mediaDeleted: number; mediaKept: number }> {
  const due = await query<{ id: string; operation_id: string; reference: string }>(
    ctx.db,
    sql`select e.emergency_id as id, e.operation_id, e.reference
          from emergency e join operation o on o.operation_id = e.operation_id
         where e.redacted_at is null
           and ((e.status = 'resolved' and e.resolved_at <= ${cutoff})
             or (e.status = 'cancelled' and e.cancelled_at <= ${cutoff})
             or (o.status = 'closed' and o.closed_at <= ${cutoff}))
         order by e.created_at
         limit 500`,
  );
  let mediaDeleted = 0;
  let mediaKept = 0;
  for (const e of due) {
    const files = await query<{ id: string; storage: string; storage_key: string }>(
      ctx.db,
      sql`select media_id as id, storage, storage_key from emergency_media where emergency_id = ${e.id} and status <> 'deleted'`,
    );
    for (const f of files) {
      // A file is marked deleted only once storage confirms it; otherwise the next run tries again.
      if (!ctx.media || ctx.media.driver !== f.storage) {
        mediaKept++;
        continue;
      }
      try {
        await ctx.media.remove(f.storage_key);
        await ctx.db.execute(sql`update emergency_media set status = 'deleted', deleted_at = ${ctx.now()} where media_id = ${f.id}`);
        mediaDeleted++;
      } catch {
        mediaKept++;
      }
    }
    await ctx.db.transaction(async (tx) => {
      const now = ctx.now();
      await tx.execute(
        sql`update emergency set latitude = null, longitude = null, accuracy_m = null, location_captured_at = null,
                   device_lat = null, device_lng = null, device_accuracy_m = null, address_text = null,
                   description = null, guest_name = null, guest_mobile = null, assistance_needed = null, additional_info = null, close_reason = null,
                   redacted_at = ${now}, escalate_due_at = null
             where emergency_id = ${e.id} and redacted_at is null`,
      );
      await audit(tx, ctx.crypto, SYSTEM_ACTOR, {
        action: 'retention.sos_redacted',
        entityType: 'emergency',
        entityId: e.id,
        operationId: e.operation_id,
        details: { reference: e.reference, fields: ['location', 'address', 'contact', 'description', 'assistanceNeeded', 'additionalInfo', 'closeReason'] },
      });
    });
  }
  return { emergencies: due.length, mediaDeleted, mediaKept };
}
