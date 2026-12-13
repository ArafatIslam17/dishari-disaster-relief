/**
 * PostgreSQL schema. Derived from the ERD (Fig 5.15) with the attributes the
 * use cases need (DECISIONS C20-C23). Comments name the ERD entity.
 */
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();

/** Global change-feed sequence for device downloads (FR15). */
export const changeSeq = pgSequence('change_seq', { startWith: 1 });

// ORGANISATION
export const organisation = pgTable(
  'organisation',
  {
    id: uuid('organisation_id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    nameKey: varchar('name_key', { length: 100 }).notNull(),
    nameBn: varchar('name_bn', { length: 100 }),
    orgType: varchar('org_type', { length: 30 }).notNull(),
    contactName: varchar('contact_name', { length: 80 }).notNull(),
    contactPhone: varchar('contact_phone', { length: 15 }).notNull(),
    contactEmail: varchar('contact_email', { length: 120 }),
    status: varchar('status', { length: 10 }).notNull().default('pending'),
    rejectionReason: varchar('rejection_reason', { length: 200 }),
    reviewedBy: uuid('reviewed_by'),
    reviewedAt: ts('reviewed_at'),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex('organisation_name_key_uq').on(t.nameKey),
    check('organisation_status_ck', sql`${t.status} in ('pending','approved','rejected')`),
  ],
);

// USER
export const appUser = pgTable(
  'app_user',
  {
    id: uuid('user_id').primaryKey(),
    organisationId: uuid('organisation_id').references(() => organisation.id),
    fullName: varchar('full_name', { length: 80 }).notNull(),
    mobileNumber: varchar('mobile_number', { length: 15 }).notNull(),
    passwordHash: varchar('password_hash', { length: 255 }).notNull(),
    role: varchar('role', { length: 25 }).notNull(),
    status: varchar('status', { length: 12 }).notNull().default('pending'),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: ts('locked_until'),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    rejectionReason: varchar('rejection_reason', { length: 200 }),
    approvedBy: uuid('approved_by'),
    approvedAt: ts('approved_at'),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('app_user_mobile_uq').on(t.mobileNumber),
    index('app_user_org_idx').on(t.organisationId, t.status),
    check(
      'app_user_role_ck',
      sql`${t.role} in ('FIELD_VOLUNTEER','GROUP_COORDINATOR','OPERATION_ADMINISTRATOR','SYSTEM_ADMINISTRATOR','OBSERVER')`,
    ),
    check('app_user_status_ck', sql`${t.status} in ('pending','active','locked','deactivated','rejected')`),
    check(
      'app_user_org_role_ck',
      sql`(${t.role} in ('FIELD_VOLUNTEER','GROUP_COORDINATOR')) = (${t.organisationId} is not null) or ${t.role} = 'OBSERVER'`,
    ),
  ],
);

// DEVICE
export const device = pgTable(
  'device',
  {
    id: uuid('device_id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => appUser.id),
    deviceLabel: varchar('device_label', { length: 40 }).notNull(),
    status: varchar('status', { length: 10 }).notNull().default('active'),
    shortCodePrefix: varchar('short_code_prefix', { length: 3 }).notNull(),
    recoveryKeyEnc: text('recovery_key_enc').notNull(),
    lastClockOffsetMs: integer('last_clock_offset_ms'),
    registeredAt: ts('registered_at').notNull().defaultNow(),
    lastSyncAt: ts('last_sync_at'),
    revokedAt: ts('revoked_at'),
    revokedBy: uuid('revoked_by'),
  },
  (t) => [
    uniqueIndex('device_prefix_uq').on(t.shortCodePrefix),
    index('device_user_idx').on(t.userId),
    check('device_status_ck', sql`${t.status} in ('active','revoked')`),
  ],
);

export const refreshToken = pgTable(
  'refresh_token',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => appUser.id),
    deviceId: uuid('device_id').references(() => device.id),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    familyId: uuid('family_id').notNull(),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
    replacedBy: uuid('replaced_by'),
    createdAt: created(),
  },
  (t) => [uniqueIndex('refresh_token_hash_uq').on(t.tokenHash), index('refresh_token_family_idx').on(t.familyId)],
);

export const disasterType = pgTable(
  'disaster_type',
  {
    id: uuid('id').primaryKey(),
    nameEn: varchar('name_en', { length: 40 }).notNull(),
    nameBn: varchar('name_bn', { length: 60 }).notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: created(),
  },
  (t) => [uniqueIndex('disaster_type_name_uq').on(sql`lower(${t.nameEn})`)],
);

// OPERATION
export const operation = pgTable(
  'operation',
  {
    id: uuid('operation_id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    disasterTypeId: uuid('disaster_type_id')
      .notNull()
      .references(() => disasterType.id),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }),
    status: varchar('status', { length: 10 }).notNull().default('active'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => appUser.id),
    closedBy: uuid('closed_by'),
    closedAt: ts('closed_at'),
    redactedAt: ts('redacted_at'),
    createdAt: created(),
  },
  (t) => [check('operation_status_ck', sql`${t.status} in ('active','closed')`)],
);

/** Per-operation data key (wrapped by DATA_MASTER_KEY); destroyed by retention (C8). */
export const operationKey = pgTable('operation_key', {
  operationId: uuid('operation_id')
    .primaryKey()
    .references(() => operation.id),
  wrappedKey: text('wrapped_key'),
  destroyedAt: ts('destroyed_at'),
  createdAt: created(),
});

export const operationAdmin = pgTable(
  'operation_admin',
  {
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => appUser.id),
    addedBy: uuid('added_by').notNull(),
    addedAt: ts('added_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.operationId, t.userId] })],
);

export const operationObserver = pgTable(
  'operation_observer',
  {
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => appUser.id),
    invitedBy: uuid('invited_by').notNull(),
    addedAt: ts('added_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.operationId, t.userId] })],
);

// OPERATION_MEMBERSHIP
export const operationMembership = pgTable(
  'operation_membership',
  {
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisation.id),
    status: varchar('status', { length: 10 }).notNull().default('pending'),
    requestedBy: uuid('requested_by').notNull(),
    requestedAt: ts('requested_at').notNull().defaultNow(),
    reviewedBy: uuid('reviewed_by'),
    reviewedAt: ts('reviewed_at'),
    rejectionReason: varchar('rejection_reason', { length: 200 }),
  },
  (t) => [
    primaryKey({ columns: [t.operationId, t.organisationId] }),
    check('membership_status_ck', sql`${t.status} in ('pending','approved','rejected')`),
  ],
);

export const invite = pgTable(
  'invite',
  {
    id: uuid('id').primaryKey(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    organisationName: varchar('organisation_name', { length: 100 }),
    invitedBy: uuid('invited_by').notNull(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    usedBy: uuid('used_by'),
    createdAt: created(),
  },
  (t) => [uniqueIndex('invite_token_uq').on(t.tokenHash)],
);

// AREA
export const area = pgTable(
  'area',
  {
    id: uuid('area_id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    upazila: varchar('upazila', { length: 50 }).notNull(),
    unionName: varchar('union_name', { length: 50 }).notNull(),
    ward: varchar('ward', { length: 20 }).notNull(),
    upazilaBn: varchar('upazila_bn', { length: 100 }),
    unionBn: varchar('union_bn', { length: 100 }),
    /** lower(upazila)|lower(union): duplicate detection runs within one union (FR18). */
    unionKey: varchar('union_key', { length: 110 }).notNull(),
    wardKey: varchar('ward_key', { length: 20 }).notNull(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex('area_unique_ward_uq').on(t.operationId, t.unionKey, t.wardKey),
    index('area_operation_idx').on(t.operationId, t.unionKey),
  ],
);

// RELIEF_ITEM
export const reliefItem = pgTable(
  'relief_item',
  {
    id: uuid('item_id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    itemName: varchar('item_name', { length: 50 }).notNull(),
    nameKey: varchar('name_key', { length: 50 }).notNull(),
    itemNameBn: varchar('item_name_bn', { length: 100 }),
    unit: varchar('unit', { length: 15 }).notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: created(),
  },
  (t) => [uniqueIndex('relief_item_name_uq').on(t.operationId, t.nameKey)],
);

// HOUSEHOLD
export const household = pgTable(
  'household',
  {
    id: uuid('household_id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    areaId: uuid('area_id')
      .notNull()
      .references(() => area.id),
    shortCode: varchar('short_code', { length: 10 }).notNull(),
    registeredBy: uuid('registered_by')
      .notNull()
      .references(() => appUser.id),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisation.id),
    deviceId: uuid('device_id').notNull(),
    headName: varchar('head_name', { length: 80 }),
    nameNorm: varchar('name_norm', { length: 80 }),
    mobileNumber: varchar('mobile_number', { length: 15 }),
    mobileHmac: varchar('mobile_hmac', { length: 64 }),
    mobileMasked: varchar('mobile_masked', { length: 15 }),
    memberCount: integer('member_count').notNull(),
    consentGiven: boolean('consent_given').notNull(),
    consentAt: ts('consent_at').notNull(),
    gpsLat: numeric('gps_lat', { precision: 8, scale: 5 }),
    gpsLng: numeric('gps_lng', { precision: 8, scale: 5 }),
    version: integer('version').notNull().default(1),
    fieldStamps: jsonb('field_stamps').notNull(),
    linkGroupId: uuid('link_group_id'),
    createdAt: ts('created_at').notNull(),
    serverReceivedAt: ts('server_received_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    serverSeq: bigint('server_seq', { mode: 'bigint' }).notNull().default(sql`nextval('change_seq')`),
    redactedAt: ts('redacted_at'),
  },
  (t) => [
    uniqueIndex('household_short_code_uq').on(t.shortCode),
    index('household_area_seq_idx').on(t.areaId, t.serverSeq),
    index('household_op_hmac_idx').on(t.operationId, t.mobileHmac),
    index('household_link_idx').on(t.linkGroupId),
    index('household_name_trgm_idx').using('gin', sql`${t.nameNorm} gin_trgm_ops`),
    check('household_consent_ck', sql`${t.consentGiven} = true`),
    check('household_members_ck', sql`${t.memberCount} between 1 and 50`),
  ],
);

// DISTRIBUTION
export const distribution = pgTable(
  'distribution',
  {
    id: uuid('distribution_id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    areaId: uuid('area_id')
      .notNull()
      .references(() => area.id),
    householdId: uuid('household_id').references(() => household.id),
    isAnonymous: boolean('is_anonymous').notNull(),
    recordedBy: uuid('recorded_by')
      .notNull()
      .references(() => appUser.id),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisation.id),
    deviceId: uuid('device_id').notNull(),
    /** Server-corrected time of the distribution (C7). */
    distributedAt: ts('distributed_at').notNull(),
    clientTime: ts('client_time').notNull(),
    serverReceivedAt: ts('server_received_at').notNull().defaultNow(),
    status: varchar('status', { length: 10 }).notNull().default('recorded'),
    cancelReason: varchar('cancel_reason', { length: 100 }),
    voidedAt: ts('voided_at'),
    voidedBy: uuid('voided_by'),
    receivedElsewhereToday: boolean('received_elsewhere_today').notNull().default(false),
    version: integer('version').notNull().default(1),
    serverSeq: bigint('server_seq', { mode: 'bigint' }).notNull().default(sql`nextval('change_seq')`),
  },
  (t) => [
    index('distribution_area_seq_idx').on(t.areaId, t.serverSeq),
    index('distribution_household_idx').on(t.householdId),
    index('distribution_op_time_idx').on(t.operationId, t.distributedAt),
    check('distribution_status_ck', sql`${t.status} in ('recorded','voided')`),
    check('distribution_anon_ck', sql`${t.isAnonymous} = (${t.householdId} is null)`),
  ],
);

// DISTRIBUTION_ITEM
export const distributionItem = pgTable(
  'distribution_item',
  {
    distributionId: uuid('distribution_id')
      .notNull()
      .references(() => distribution.id),
    itemId: uuid('item_id')
      .notNull()
      .references(() => reliefItem.id),
    quantity: integer('quantity').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.distributionId, t.itemId] }),
    check('distribution_item_qty_ck', sql`${t.quantity} > 0`),
  ],
);

// DISTRIBUTION_FLAG
export const distributionFlag = pgTable(
  'distribution_flag',
  {
    id: uuid('flag_id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    firstDistributionId: uuid('first_distribution_id')
      .notNull()
      .references(() => distribution.id),
    secondDistributionId: uuid('second_distribution_id')
      .notNull()
      .references(() => distribution.id),
    itemId: uuid('item_id')
      .notNull()
      .references(() => reliefItem.id),
    status: varchar('status', { length: 10 }).notNull().default('pending'),
    note: varchar('note', { length: 300 }),
    reviewedBy: uuid('reviewed_by'),
    reviewedAt: ts('reviewed_at'),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex('distribution_flag_uq').on(t.firstDistributionId, t.secondDistributionId, t.itemId),
    index('distribution_flag_op_idx').on(t.operationId, t.status),
    check('distribution_flag_status_ck', sql`${t.status} in ('pending','justified','repeat')`),
  ],
);

// DUPLICATE_PAIR
export const duplicatePair = pgTable(
  'duplicate_pair',
  {
    id: uuid('pair_id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    householdAId: uuid('household_a_id')
      .notNull()
      .references(() => household.id),
    householdBId: uuid('household_b_id')
      .notNull()
      .references(() => household.id),
    score: numeric('score', { precision: 4, scale: 3 }).notNull(),
    label: varchar('label', { length: 10 }).notNull(),
    signals: jsonb('signals').notNull(),
    status: varchar('status', { length: 15 }).notNull().default('pending_review'),
    reviewedBy: uuid('reviewed_by'),
    reviewedAt: ts('reviewed_at'),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('duplicate_pair_uq').on(t.householdAId, t.householdBId),
    index('duplicate_pair_op_idx').on(t.operationId, t.status, t.score),
    check('duplicate_pair_order_ck', sql`${t.householdAId} < ${t.householdBId}`),
    check('duplicate_pair_status_ck', sql`${t.status} in ('pending_review','linked','not_duplicate')`),
    check('duplicate_pair_label_ck', sql`${t.label} in ('likely','possible')`),
  ],
);

// SYNC_EVENT (append-only; see triggers migration)
export const syncEvent = pgTable(
  'sync_event',
  {
    eventId: uuid('event_id').primaryKey(),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => device.id),
    userId: uuid('user_id').notNull(),
    organisationId: uuid('organisation_id'),
    operationId: uuid('operation_id'),
    entityType: varchar('entity_type', { length: 20 }).notNull(),
    entityId: uuid('entity_id').notNull(),
    action: varchar('action', { length: 10 }).notNull(),
    deviceSeq: integer('device_seq').notNull(),
    baseVersion: integer('base_version').notNull(),
    /** Payload without personal data. */
    payload: jsonb('payload').notNull(),
    /** Personal data, AES-256-GCM under the operation key (C8). */
    piiEnc: text('pii_enc'),
    clientTime: ts('client_time').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
    clockOffsetMs: integer('clock_offset_ms').notNull(),
    status: varchar('status', { length: 10 }).notNull(),
    rejectReason: varchar('reject_reason', { length: 60 }),
    seq: bigint('seq', { mode: 'bigint' }).generatedAlwaysAsIdentity(),
  },
  (t) => [
    index('sync_event_entity_idx').on(t.entityId, t.status),
    index('sync_event_device_idx').on(t.deviceId, t.deviceSeq),
    check('sync_event_status_ck', sql`${t.status} in ('applied','conflict','deferred','rejected')`),
  ],
);

// CONFLICT
export const conflict = pgTable(
  'conflict',
  {
    id: uuid('conflict_id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    householdId: uuid('household_id')
      .notNull()
      .references(() => household.id),
    eventId: uuid('event_id')
      .notNull()
      .references(() => syncEvent.eventId),
    fieldName: varchar('field_name', { length: 40 }).notNull(),
    localValue: text('local_value'),
    serverValue: text('server_value'),
    localUserId: uuid('local_user_id').notNull(),
    localDeviceId: uuid('local_device_id').notNull(),
    localOrganisationId: uuid('local_organisation_id'),
    localTime: ts('local_time').notNull(),
    serverUserId: uuid('server_user_id'),
    serverDeviceId: uuid('server_device_id'),
    serverOrganisationId: uuid('server_organisation_id'),
    serverTime: ts('server_time'),
    resolvedValue: text('resolved_value'),
    status: varchar('status', { length: 10 }).notNull().default('open'),
    resolvedBy: uuid('resolved_by'),
    resolvedAt: ts('resolved_at'),
    createdAt: created(),
  },
  (t) => [
    index('conflict_op_status_idx').on(t.operationId, t.status),
    index('conflict_household_idx').on(t.householdId),
    check('conflict_status_ck', sql`${t.status} in ('open','resolved')`),
  ],
);

// AUDIT_LOG (append-only; no raw PII, C8)
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigint('audit_id', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
    userId: uuid('user_id'),
    organisationId: uuid('organisation_id'),
    deviceId: uuid('device_id'),
    operationId: uuid('operation_id'),
    action: varchar('action', { length: 60 }).notNull(),
    entityType: varchar('entity_type', { length: 30 }),
    entityId: uuid('entity_id'),
    changedFields: text('changed_fields').array(),
    valueHashes: jsonb('value_hashes'),
    details: jsonb('details'),
    createdAt: created(),
  },
  (t) => [
    index('audit_created_idx').on(t.createdAt),
    index('audit_entity_idx').on(t.entityId),
    index('audit_user_idx').on(t.userId, t.createdAt),
    index('audit_op_idx').on(t.operationId, t.createdAt),
  ],
);

// NOTIFICATION
export const notification = pgTable(
  'notification',
  {
    id: uuid('notification_id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => appUser.id),
    type: varchar('type', { length: 30 }).notNull(),
    params: jsonb('params').notNull(),
    link: varchar('link', { length: 200 }),
    isRead: boolean('is_read').notNull().default(false),
    readAt: ts('read_at'),
    createdAt: created(),
  },
  (t) => [index('notification_user_idx').on(t.userId, t.isRead, t.createdAt)],
);

/** Unserved list sent to field devices (UC21 step 4). */
export const unservedRelease = pgTable(
  'unserved_release',
  {
    id: uuid('id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    areaId: uuid('area_id')
      .notNull()
      .references(() => area.id),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisation.id),
    releasedBy: uuid('released_by')
      .notNull()
      .references(() => appUser.id),
    householdIds: uuid('household_ids').array().notNull(),
    releasedAt: ts('released_at').notNull().defaultNow(),
    serverSeq: bigint('server_seq', { mode: 'bigint' }).notNull().default(sql`nextval('change_seq')`),
  },
  (t) => [index('unserved_release_org_idx').on(t.organisationId, t.serverSeq)],
);

/** Durable background jobs (duplicate scoring, flags, retention). */
export const job = pgTable(
  'job',
  {
    id: bigint('id', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
    type: varchar('type', { length: 40 }).notNull(),
    payload: jsonb('payload').notNull(),
    status: varchar('status', { length: 10 }).notNull().default('queued'),
    runAfter: ts('run_after').notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: created(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('job_queue_idx').on(t.status, t.runAfter)],
);

export const backupRun = pgTable('backup_run', {
  id: uuid('id').primaryKey(),
  kind: varchar('kind', { length: 10 }).notNull(),
  status: varchar('status', { length: 10 }).notNull(),
  file: varchar('file', { length: 300 }),
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  detail: text('detail'),
  startedAt: ts('started_at').notNull().defaultNow(),
  finishedAt: ts('finished_at'),
});

/**
 * Relief fund donations taken through SSLCommerz. `status = 'completed'` is a paid donation and is
 * only set after the gateway's validation API confirmed the payment (routes/payments.ts).
 */
export const donation = pgTable(
  'donation',
  {
    id: uuid('donation_id').primaryKey(),
    operationId: uuid('operation_id').references(() => operation.id),
    donorName: varchar('donor_name', { length: 80 }),
    donorPhone: varchar('donor_phone', { length: 15 }),
    donorEmail: varchar('donor_email', { length: 120 }),
    isAnonymous: boolean('is_anonymous').notNull().default(false),
    amountBdt: integer('amount_bdt').notNull(),
    paymentMethod: varchar('payment_method', { length: 12 }),
    transactionId: varchar('transaction_id', { length: 24 }).notNull(),
    status: varchar('status', { length: 10 }).notNull().default('pending'),
    createdAt: created(),
    completedAt: ts('completed_at'),
    /** SSLCommerz validation id of the confirmed payment (reconciliation). */
    gatewayValId: varchar('gateway_val_id', { length: 64 }),
    /** The bank's or wallet's own transaction id; SSLCommerz refunds need it. */
    gatewayBankTranId: varchar('gateway_bank_tran_id', { length: 80 }),
    /** Channel as SSLCommerz names it, such as "BKASH-BKash" or "VISA-Dutch Bangla". */
    gatewayCardType: varchar('gateway_card_type', { length: 60 }),
    /** Set when the gateway's settlement of this payment was reconciled (settlement_batch). */
    settlementId: uuid('settlement_id').references((): AnyPgColumn => settlementBatch.id),
    settledAt: ts('settled_at'),
    /** Refund / chargeback recorded against a paid donation (status refunded / reversed). */
    reversalRef: varchar('reversal_ref', { length: 80 }),
    reversedAt: ts('reversed_at'),
  },
  (t) => [
    uniqueIndex('donation_transaction_uq').on(t.transactionId),
    index('donation_status_idx').on(t.status, t.completedAt),
    index('donation_scope_idx').on(t.operationId, t.status, t.createdAt),
    check('donation_amount_ck', sql`${t.amountBdt} > 0 and ${t.amountBdt} <= 10000000`),
    check('donation_status_ck', sql`${t.status} in ('pending','completed','failed','cancelled','refunded','reversed')`),
    check('donation_method_ck', sql`${t.paymentMethod} is null or ${t.paymentMethod} in ('bkash','nagad','rocket','visa','mastercard')`),
  ],
);

// ======================================================================================
// RELIEF FUND ACCOUNTING. Money is whole paisa in bigint columns (1 BDT = 100 paisa):
// exact integers, never floating point. Balances come from the append-only double-entry
// ledger below, never from summing donation rows.
// ======================================================================================

/** Ledger accounts. Holding accounts (positive = money held): incoming_unsettled, available, reserved. */
export const LEDGER_ACCOUNTS = ['donations_received', 'incoming_unsettled', 'available', 'reserved', 'paid_out', 'refunded', 'reversed', 'fees'] as const;
export type LedgerAccount = (typeof LEDGER_ACCOUNTS)[number];

/** Gateway settlement recorded by a System Administrator from SSLCommerz's settlement report. */
export const settlementBatch = pgTable(
  'settlement_batch',
  {
    id: uuid('settlement_id').primaryKey(),
    operationId: uuid('operation_id').references(() => operation.id),
    /** Bank statement / SSLCommerz settlement reference (reconciliation). */
    reference: varchar('reference', { length: 80 }).notNull(),
    settledOn: date('settled_on', { mode: 'string' }).notNull(),
    donationCount: integer('donation_count').notNull(),
    totalPaisa: bigint('total_paisa', { mode: 'number' }).notNull(),
    recordedBy: uuid('recorded_by')
      .notNull()
      .references(() => appUser.id),
    createdAt: created(),
  },
  (t) => [uniqueIndex('settlement_reference_uq').on(t.reference), check('settlement_total_ck', sql`${t.totalPaisa} > 0 and ${t.donationCount} > 0`)],
);

/** One balanced accounting event. `idempotency_key` makes every posting happen at most once. */
export const ledgerTxn = pgTable(
  'ledger_txn',
  {
    id: uuid('ledger_txn_id').primaryKey(),
    idempotencyKey: varchar('idempotency_key', { length: 120 }).notNull(),
    kind: varchar('kind', { length: 30 }).notNull(),
    /** Fund scope: the operation, or null for the general relief fund. */
    operationId: uuid('operation_id').references(() => operation.id),
    donationId: uuid('donation_id').references(() => donation.id),
    withdrawalId: uuid('withdrawal_id').references((): AnyPgColumn => withdrawalRequest.id),
    settlementId: uuid('settlement_id').references(() => settlementBatch.id),
    actorUserId: uuid('actor_user_id'),
    /** Gateway / provider / bank reference for reconciliation. */
    externalRef: varchar('external_ref', { length: 120 }),
    memo: varchar('memo', { length: 200 }),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex('ledger_txn_idem_uq').on(t.idempotencyKey),
    index('ledger_txn_scope_idx').on(t.operationId, t.createdAt),
    index('ledger_txn_donation_idx').on(t.donationId),
    index('ledger_txn_withdrawal_idx').on(t.withdrawalId),
    check(
      'ledger_txn_kind_ck',
      sql`${t.kind} in ('donation_verified','donation_settled','donation_refunded','donation_reversed','withdrawal_reserved','withdrawal_released','payout_succeeded','payout_reversed')`,
    ),
  ],
);

/** Ledger lines; the lines of one ledger_txn sum to zero (checked by a deferred trigger). */
export const ledgerEntry = pgTable(
  'ledger_entry',
  {
    id: bigint('ledger_entry_id', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
    txnId: uuid('ledger_txn_id')
      .notNull()
      .references(() => ledgerTxn.id),
    operationId: uuid('operation_id').references(() => operation.id),
    account: varchar('account', { length: 24 }).notNull(),
    amountPaisa: bigint('amount_paisa', { mode: 'number' }).notNull(),
    createdAt: created(),
  },
  (t) => [
    index('ledger_entry_scope_idx').on(t.operationId, t.account),
    index('ledger_entry_txn_idx').on(t.txnId),
    check('ledger_entry_nonzero_ck', sql`${t.amountPaisa} <> 0`),
    check(
      'ledger_entry_account_ck',
      sql`${t.account} in ('donations_received','incoming_unsettled','available','reserved','paid_out','refunded','reversed','fees')`,
    ),
  ],
);

/** Where withdrawn money may go: an own bank account, another bank account, or an MFS wallet. */
export const payoutDestination = pgTable(
  'payout_destination',
  {
    id: uuid('destination_id').primaryKey(),
    operationId: uuid('operation_id').references(() => operation.id),
    kind: varchar('kind', { length: 12 }).notNull(),
    label: varchar('label', { length: 80 }).notNull(),
    accountHolder: varchar('account_holder', { length: 100 }).notNull(),
    /** AES-256-GCM under DATA_MASTER_KEY; never returned by the API, never logged. */
    accountNumberEnc: text('account_number_enc').notNull(),
    accountLast4: varchar('account_last4', { length: 4 }).notNull(),
    bankName: varchar('bank_name', { length: 100 }),
    branch: varchar('branch', { length: 100 }),
    routingNumber: varchar('routing_number', { length: 12 }),
    accountType: varchar('account_type', { length: 20 }),
    mfsProvider: varchar('mfs_provider', { length: 10 }),
    verificationStatus: varchar('verification_status', { length: 12 }).notNull().default('unverified'),
    status: varchar('status', { length: 10 }).notNull().default('active'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => appUser.id),
    verifiedBy: uuid('verified_by').references(() => appUser.id),
    verifiedAt: ts('verified_at'),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('payout_destination_scope_idx').on(t.operationId, t.status),
    check('payout_destination_kind_ck', sql`${t.kind} in ('own_bank','other_bank','mfs')`),
    check('payout_destination_mfs_ck', sql`(${t.kind} = 'mfs') = (${t.mfsProvider} is not null)`),
    check('payout_destination_provider_ck', sql`${t.mfsProvider} is null or ${t.mfsProvider} in ('bkash','nagad','rocket')`),
    check('payout_destination_bank_ck', sql`${t.kind} = 'mfs' or ${t.bankName} is not null`),
    check('payout_destination_verify_ck', sql`${t.verificationStatus} in ('unverified','verified','rejected')`),
    check('payout_destination_status_ck', sql`${t.status} in ('active','disabled')`),
    // A verified destination names who verified it, and that is never its creator.
    check('payout_destination_checker_ck', sql`${t.verifiedBy} is null or ${t.verifiedBy} <> ${t.createdBy}`),
  ],
);

export const WITHDRAWAL_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'processing',
  'pending_confirmation',
  'successful',
  'failed',
  'rejected',
  'cancelled',
  'reversed',
] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

export const withdrawalRequest = pgTable(
  'withdrawal_request',
  {
    id: uuid('withdrawal_id').primaryKey(),
    /** Client-supplied key: a retried submit returns the first request instead of a duplicate. */
    idempotencyKey: varchar('idempotency_key', { length: 64 }).notNull(),
    operationId: uuid('operation_id').references(() => operation.id),
    destinationId: uuid('destination_id')
      .notNull()
      .references(() => payoutDestination.id),
    amountPaisa: bigint('amount_paisa', { mode: 'number' }).notNull(),
    /** Only a fee the provider reported; 0 until then. */
    feePaisa: bigint('fee_paisa', { mode: 'number' }).notNull().default(0),
    purpose: varchar('purpose', { length: 200 }).notNull(),
    referenceNote: varchar('reference_note', { length: 200 }),
    status: varchar('status', { length: 22 }).notNull(),
    requiresApproval: boolean('requires_approval').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => appUser.id),
    approvedBy: uuid('approved_by').references(() => appUser.id),
    approvedAt: ts('approved_at'),
    rejectedBy: uuid('rejected_by').references(() => appUser.id),
    rejectionReason: varchar('rejection_reason', { length: 200 }),
    executedBy: uuid('executed_by').references(() => appUser.id),
    executedAt: ts('executed_at'),
    provider: varchar('provider', { length: 30 }),
    providerMode: varchar('provider_mode', { length: 10 }),
    providerRef: varchar('provider_ref', { length: 120 }),
    failureReason: varchar('failure_reason', { length: 200 }),
    confirmedAt: ts('confirmed_at'),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('withdrawal_idem_uq').on(t.createdBy, t.idempotencyKey),
    uniqueIndex('withdrawal_provider_ref_uq').on(t.provider, t.providerRef),
    index('withdrawal_scope_idx').on(t.operationId, t.status, t.createdAt),
    check('withdrawal_amount_ck', sql`${t.amountPaisa} > 0 and ${t.feePaisa} >= 0`),
    check(
      'withdrawal_status_ck',
      sql`${t.status} in ('draft','pending_approval','approved','processing','pending_confirmation','successful','failed','rejected','cancelled','reversed')`,
    ),
    // Maker-checker: the approver is never the person who asked for the money.
    check('withdrawal_checker_ck', sql`${t.approvedBy} is null or ${t.approvedBy} <> ${t.createdBy}`),
  ],
);

/** Every status change of a withdrawal, append-only. */
export const withdrawalEvent = pgTable(
  'withdrawal_event',
  {
    id: bigint('withdrawal_event_id', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
    withdrawalId: uuid('withdrawal_id')
      .notNull()
      .references(() => withdrawalRequest.id),
    fromStatus: varchar('from_status', { length: 22 }),
    toStatus: varchar('to_status', { length: 22 }).notNull(),
    actorUserId: uuid('actor_user_id'),
    note: varchar('note', { length: 200 }),
    createdAt: created(),
  },
  (t) => [index('withdrawal_event_idx').on(t.withdrawalId, t.createdAt)],
);

/** Each call to a payout provider: request and answer summaries, never account numbers or secrets. */
export const payoutAttempt = pgTable(
  'payout_attempt',
  {
    id: uuid('payout_attempt_id').primaryKey(),
    withdrawalId: uuid('withdrawal_id')
      .notNull()
      .references(() => withdrawalRequest.id),
    provider: varchar('provider', { length: 30 }).notNull(),
    mode: varchar('mode', { length: 10 }).notNull(),
    action: varchar('action', { length: 12 }).notNull(),
    outcome: varchar('outcome', { length: 20 }).notNull(),
    providerRef: varchar('provider_ref', { length: 120 }),
    detail: jsonb('detail'),
    createdAt: created(),
  },
  (t) => [index('payout_attempt_idx').on(t.withdrawalId, t.createdAt), check('payout_attempt_mode_ck', sql`${t.mode} in ('sandbox','live')`)],
);

// ======================================================================================
// EMERGENCY SOS & VOLUNTEER RESCUE COORDINATION. An Observer's SOS belongs to one operation;
// the responders are the volunteers and coordinators of that operation's approved member
// organisations, its administrator team, and System Administrators. Rows are never deleted:
// cancellation is a status, and retention removes personal details and media in place.
// ======================================================================================

export const emergency = pgTable(
  'emergency',
  {
    id: uuid('emergency_id').primaryKey(),
    /** Short reference read over the phone, e.g. SOS-7K2M9Q. */
    reference: varchar('reference', { length: 12 }).notNull(),
    operationId: uuid('operation_id')
      .notNull()
      .references(() => operation.id),
    areaId: uuid('area_id').references(() => area.id),
    /** Null for a report sent from the public page by someone without an account (see guestMobile). */
    reporterId: uuid('reporter_id').references(() => appUser.id),
    /** Phone the reporter gave on the form (required for a public reporter, optional for an account holder); removed by retention like the location. */
    guestName: varchar('guest_name', { length: 80 }),
    guestMobile: varchar('guest_mobile', { length: 15 }),
    /** Client-generated id; a retried submit returns the first SOS (duplicate protection). */
    clientRequestId: uuid('client_request_id').notNull(),
    category: varchar('category', { length: 20 }).notNull(),
    priority: varchar('priority', { length: 10 }).notNull(),
    status: varchar('status', { length: 12 }).notNull().default('pending'),
    description: varchar('description', { length: 1000 }),
    assistanceNeeded: varchar('assistance_needed', { length: 500 }),
    peopleAffected: integer('people_affected'),
    additionalInfo: varchar('additional_info', { length: 500 }),
    /** gps: the device fix unchanged; map: a pin the reporter placed or moved; address: no coordinates. */
    locationSource: varchar('location_source', { length: 8 }).notNull(),
    latitude: numeric('latitude', { precision: 9, scale: 6 }),
    longitude: numeric('longitude', { precision: 9, scale: 6 }),
    /** Accuracy the device reported, metres. Null unless the location is the device fix. */
    accuracyM: integer('accuracy_m'),
    locationCapturedAt: ts('location_captured_at'),
    /** The device's own reading when the reporter moved the pin away from it. */
    deviceLat: numeric('device_lat', { precision: 9, scale: 6 }),
    deviceLng: numeric('device_lng', { precision: 9, scale: 6 }),
    deviceAccuracyM: integer('device_accuracy_m'),
    addressText: varchar('address_text', { length: 300 }),
    assignedVolunteerId: uuid('assigned_volunteer_id').references(() => appUser.id),
    assignedOrganisationId: uuid('assigned_organisation_id').references(() => organisation.id),
    assignedAt: ts('assigned_at'),
    escalationLevel: integer('escalation_level').notNull().default(0),
    escalatedAt: ts('escalated_at'),
    /** Next automatic escalation check while nobody holds the SOS; null once someone does. */
    escalateDueAt: ts('escalate_due_at'),
    resolvedAt: ts('resolved_at'),
    cancelledAt: ts('cancelled_at'),
    closedBy: uuid('closed_by').references(() => appUser.id),
    closeReason: varchar('close_reason', { length: 300 }),
    /** When the reporter pressed Send (a queued offline SOS reaches the server later). */
    reportedAt: ts('reported_at').notNull(),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    /** Optimistic concurrency for status changes. */
    version: integer('version').notNull().default(1),
    redactedAt: ts('redacted_at'),
  },
  (t) => [
    uniqueIndex('emergency_reference_uq').on(t.reference),
    uniqueIndex('emergency_client_request_uq').on(t.reporterId, t.clientRequestId),
    // Public reports have no reporter, so the same request id is made unique on its own.
    uniqueIndex('emergency_guest_request_uq')
      .on(t.clientRequestId)
      .where(sql`${t.reporterId} is null`),
    index('emergency_guest_mobile_idx')
      .on(t.guestMobile, t.createdAt)
      .where(sql`${t.guestMobile} is not null`),
    check('emergency_reporter_ck', sql`${t.reporterId} is not null or ${t.guestMobile} is not null or ${t.redactedAt} is not null`),
    index('emergency_op_status_idx').on(t.operationId, t.status, t.createdAt),
    index('emergency_reporter_idx').on(t.reporterId, t.createdAt),
    index('emergency_assignee_idx').on(t.assignedVolunteerId, t.status),
    index('emergency_escalate_due_idx')
      .on(t.escalateDueAt)
      .where(sql`${t.escalateDueAt} is not null`),
    check(
      'emergency_category_ck',
      sql`${t.category} in ('trapped','flood','fire','medical','collapse','food_water','rescue','missing_person','other')`,
    ),
    check('emergency_priority_ck', sql`${t.priority} in ('critical','high','medium','low')`),
    check(
      'emergency_status_ck',
      sql`${t.status} in ('pending','assigned','accepted','responding','arrived','in_progress','resolved','cancelled','escalated')`,
    ),
    check('emergency_location_source_ck', sql`${t.locationSource} in ('gps','map','address')`),
    // Coordinates come as a pair; an address-only report has none.
    check('emergency_coords_ck', sql`(${t.latitude} is null) = (${t.longitude} is null)`),
    check(
      'emergency_location_ck',
      sql`${t.redactedAt} is not null or (${t.locationSource} = 'address') = (${t.latitude} is null)`,
    ),
    check('emergency_accuracy_ck', sql`${t.accuracyM} is null or (${t.accuracyM} >= 0 and ${t.locationSource} = 'gps')`),
    check('emergency_people_ck', sql`${t.peopleAffected} is null or ${t.peopleAffected} between 1 and 100000`),
    // Someone holds every assigned-or-later SOS; nobody holds a pending one.
    check(
      'emergency_assignee_ck',
      sql`(${t.status} in ('assigned','accepted','responding','arrived','in_progress')) <= (${t.assignedVolunteerId} is not null)
          and (${t.status} <> 'pending' or ${t.assignedVolunteerId} is null)`,
    ),
    check('emergency_version_ck', sql`${t.version} >= 1`),
  ],
);

/** Photos and videos of the surroundings. The bytes live in object storage, never in PostgreSQL. */
export const emergencyMedia = pgTable(
  'emergency_media',
  {
    id: uuid('media_id').primaryKey(),
    emergencyId: uuid('emergency_id')
      .notNull()
      .references(() => emergency.id),
    /** Null for a photo or video sent by a public (no account) reporter. */
    uploadedBy: uuid('uploaded_by').references(() => appUser.id),
    kind: varchar('kind', { length: 5 }).notNull(),
    mime: varchar('mime', { length: 40 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    durationSec: integer('duration_sec'),
    /** Which storage driver holds the object (local disk or an S3-compatible bucket). */
    storage: varchar('storage', { length: 8 }).notNull(),
    storageKey: varchar('storage_key', { length: 200 }).notNull(),
    status: varchar('status', { length: 8 }).notNull().default('pending'),
    failureReason: varchar('failure_reason', { length: 60 }),
    createdAt: created(),
    uploadedAt: ts('uploaded_at'),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    uniqueIndex('emergency_media_key_uq').on(t.storageKey),
    index('emergency_media_emergency_idx').on(t.emergencyId, t.createdAt),
    check('emergency_media_kind_ck', sql`${t.kind} in ('image','video')`),
    check('emergency_media_status_ck', sql`${t.status} in ('pending','ready','failed','deleted')`),
    check('emergency_media_storage_ck', sql`${t.storage} in ('local','s3')`),
    check('emergency_media_size_ck', sql`${t.sizeBytes} > 0 and ${t.sizeBytes} <= 20971520`),
  ],
);

/** Who held the SOS and how they got it (claimed, assigned, reassigned), with how it ended. */
export const emergencyAssignment = pgTable(
  'emergency_assignment',
  {
    id: uuid('assignment_id').primaryKey(),
    emergencyId: uuid('emergency_id')
      .notNull()
      .references(() => emergency.id),
    volunteerId: uuid('volunteer_id')
      .notNull()
      .references(() => appUser.id),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisation.id),
    assignedBy: uuid('assigned_by')
      .notNull()
      .references(() => appUser.id),
    kind: varchar('kind', { length: 10 }).notNull(),
    status: varchar('status', { length: 10 }).notNull().default('active'),
    note: varchar('note', { length: 300 }),
    createdAt: created(),
    endedAt: ts('ended_at'),
  },
  (t) => [
    // At most one volunteer holds an SOS at a time (backs up the atomic claim).
    uniqueIndex('emergency_assignment_active_uq')
      .on(t.emergencyId)
      .where(sql`${t.status} = 'active'`),
    index('emergency_assignment_volunteer_idx').on(t.volunteerId, t.status),
    check('emergency_assignment_kind_ck', sql`${t.kind} in ('claimed','assigned','reassigned')`),
    check('emergency_assignment_status_ck', sql`${t.status} in ('active','released','completed','replaced','cancelled')`),
  ],
);

/** Every status change: who, when, from what, to what. Append-only (trigger in migration 0006). */
export const emergencyStatusEvent = pgTable(
  'emergency_status_event',
  {
    id: bigint('event_id', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
    emergencyId: uuid('emergency_id')
      .notNull()
      .references(() => emergency.id),
    fromStatus: varchar('from_status', { length: 12 }),
    toStatus: varchar('to_status', { length: 12 }).notNull(),
    action: varchar('action', { length: 20 }).notNull(),
    actorUserId: uuid('actor_user_id').references(() => appUser.id),
    actorRole: varchar('actor_role', { length: 25 }),
    note: varchar('note', { length: 300 }),
    createdAt: created(),
  },
  (t) => [index('emergency_status_event_idx').on(t.emergencyId, t.createdAt)],
);

/** A volunteer's own availability for rescue requests. No row means available. */
export const volunteerAvailability = pgTable(
  'volunteer_availability',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => appUser.id),
    status: varchar('status', { length: 10 }).notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [check('volunteer_availability_ck', sql`${t.status} in ('available','busy','off_duty')`)],
);

/** One row (id = 1) of SOS configuration, managed by System Administrators. */
export const emergencySetting = pgTable(
  'emergency_setting',
  {
    id: integer('id').primaryKey(),
    sosEnabled: boolean('sos_enabled').notNull().default(true),
    /** Whether visitors without an account may send an SOS from the public page. */
    publicSosEnabled: boolean('public_sos_enabled').notNull().default(true),
    escalateAfterMinutes: integer('escalate_after_minutes').notNull().default(10),
    shareReporterPhone: boolean('share_reporter_phone').notNull().default(true),
    maxOpenPerReporter: integer('max_open_per_reporter').notNull().default(3),
    updatedBy: uuid('updated_by').references(() => appUser.id),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('emergency_setting_singleton_ck', sql`${t.id} = 1`),
    check('emergency_setting_escalate_ck', sql`${t.escalateAfterMinutes} between 2 and 1440`),
    check('emergency_setting_open_ck', sql`${t.maxOpenPerReporter} between 1 and 20`),
  ],
);
