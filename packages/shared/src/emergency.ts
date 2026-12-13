/**
 * Emergency SOS & volunteer rescue coordination: the one contract shared by the API and the PWA.
 * The server enforces every rule here again; the client copy only shapes the interface.
 */
import { z } from 'zod';
import { isoDateTime, phoneSchema, uuidSchema } from './schemas.js';

export const EMERGENCY_CATEGORIES = [
  'trapped',
  'flood',
  'fire',
  'medical',
  'collapse',
  'food_water',
  'rescue',
  'missing_person',
  'other',
] as const;
export type EmergencyCategory = (typeof EMERGENCY_CATEGORIES)[number];

/**
 * Lifecycle: pending → assigned → accepted → responding → arrived → in_progress → resolved,
 * plus cancelled (terminal) and escalated (an unresolved SOS raised to coordinators and administrators).
 */
export const EMERGENCY_STATUSES = [
  'pending',
  'assigned',
  'accepted',
  'responding',
  'arrived',
  'in_progress',
  'resolved',
  'cancelled',
  'escalated',
] as const;
export type EmergencyStatus = (typeof EMERGENCY_STATUSES)[number];

export const EMERGENCY_TERMINAL_STATUSES: readonly EmergencyStatus[] = ['resolved', 'cancelled'];
export const EMERGENCY_OPEN_STATUSES: readonly EmergencyStatus[] = EMERGENCY_STATUSES.filter((s) => !EMERGENCY_TERMINAL_STATUSES.includes(s));
/** A volunteer is on the way or on site: the SOS is being worked. */
export const EMERGENCY_ACTIVE_STATUSES: readonly EmergencyStatus[] = ['accepted', 'responding', 'arrived', 'in_progress'];

/**
 * Allowed status changes. Assigning, releasing and reassigning a volunteer are separate actions
 * (they change who holds the SOS); this table covers the status itself.
 */
export const EMERGENCY_TRANSITIONS: Readonly<Record<EmergencyStatus, readonly EmergencyStatus[]>> = {
  pending: ['assigned', 'accepted', 'cancelled', 'escalated'],
  assigned: ['accepted', 'cancelled', 'escalated'],
  accepted: ['responding', 'arrived', 'cancelled', 'escalated'],
  responding: ['arrived', 'cancelled', 'escalated'],
  arrived: ['in_progress', 'resolved', 'escalated'],
  in_progress: ['resolved', 'escalated'],
  escalated: ['assigned', 'accepted', 'responding', 'arrived', 'in_progress', 'resolved', 'cancelled'],
  resolved: [],
  cancelled: [],
};

export function canTransition(from: EmergencyStatus, to: EmergencyStatus): boolean {
  return EMERGENCY_TRANSITIONS[from].includes(to);
}

/** Statuses the assigned volunteer reports from the field. */
export const RESPONDER_STATUSES = ['accepted', 'responding', 'arrived', 'in_progress', 'resolved'] as const;
export type ResponderStatus = (typeof RESPONDER_STATUSES)[number];

export const EMERGENCY_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;
export type EmergencyPriority = (typeof EMERGENCY_PRIORITIES)[number];

const CATEGORY_PRIORITY: Record<EmergencyCategory, EmergencyPriority> = {
  trapped: 'critical',
  fire: 'critical',
  medical: 'critical',
  collapse: 'critical',
  flood: 'high',
  rescue: 'high',
  missing_person: 'high',
  food_water: 'medium',
  other: 'medium',
};

/**
 * Starting priority from the category, one step higher when ten or more people are affected.
 * Coordinators and administrators can change it; the reporter never has to choose one.
 */
export function defaultPriority(category: EmergencyCategory, peopleAffected?: number | null): EmergencyPriority {
  const base = CATEGORY_PRIORITY[category];
  if (peopleAffected && peopleAffected >= 10) {
    const i = EMERGENCY_PRIORITIES.indexOf(base);
    return EMERGENCY_PRIORITIES[Math.max(0, i - 1)] as EmergencyPriority;
  }
  return base;
}

export const VOLUNTEER_AVAILABILITY = ['available', 'busy', 'off_duty'] as const;
export type VolunteerAvailability = (typeof VOLUNTEER_AVAILABILITY)[number];

/** Location as the reporter confirmed it. `gps`: the device fix, unchanged. `map`: a pin the reporter placed or moved. */
export const LOCATION_SOURCES = ['gps', 'map', 'address'] as const;
export type LocationSource = (typeof LOCATION_SOURCES)[number];

// ---------- media ----------
export const EMERGENCY_MEDIA_LIMITS = {
  maxFiles: 6,
  imageMaxBytes: 5 * 1024 * 1024,
  videoMaxBytes: 20 * 1024 * 1024,
  videoMaxSeconds: 90,
  imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
  videoTypes: ['video/mp4', 'video/webm', 'video/quicktime'],
} as const;
export type MediaKind = 'image' | 'video';

export function mediaKindOf(mime: string): MediaKind | null {
  if ((EMERGENCY_MEDIA_LIMITS.imageTypes as readonly string[]).includes(mime)) return 'image';
  if ((EMERGENCY_MEDIA_LIMITS.videoTypes as readonly string[]).includes(mime)) return 'video';
  return null;
}

export function mediaMaxBytes(kind: MediaKind): number {
  return kind === 'image' ? EMERGENCY_MEDIA_LIMITS.imageMaxBytes : EMERGENCY_MEDIA_LIMITS.videoMaxBytes;
}

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

/**
 * The media type the file's first bytes actually show (never the name or the declared type).
 * Returns null for anything that is not an accepted image or video.
 */
export function sniffMediaType(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(bytes, 1, 4) === 'PNG' && bytes[4] === 0x0d && bytes[5] === 0x0a) return 'image/png';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (brand === 'qt  ') return 'video/quicktime';
    // HEIC/AVIF stills share the container; they are not accepted.
    if (/^(heic|heix|hevc|mif1|msf1|avif)$/.test(brand)) return null;
    return 'video/mp4';
  }
  return null;
}

/** Same family is enough: a phone may label an MP4 recording video/quicktime or the reverse. */
export function sniffMatches(declared: string, sniffed: string | null): boolean {
  if (!sniffed) return false;
  if (declared === sniffed) return true;
  const mp4Family = ['video/mp4', 'video/quicktime'];
  return mp4Family.includes(declared) && mp4Family.includes(sniffed);
}

// ---------- geography ----------
export interface LatLng {
  lat: number;
  lng: number;
}

/** Great-circle distance in metres. */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// ---------- contracts ----------
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

const latLngSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export const emergencyLocationSchema = latLngSchema.extend({
  source: z.enum(['gps', 'map']),
  /** Only a device fix has an accuracy; a placed pin does not claim one. */
  accuracyM: z.number().finite().min(0).max(100_000).optional(),
  capturedAt: isoDateTime.optional(),
});

/** The device's own GPS reading, kept when the reporter moved the pin (volunteers see both). */
export const deviceFixSchema = latLngSchema.extend({
  accuracyM: z.number().finite().min(0).max(100_000),
  capturedAt: isoDateTime,
});

const emergencyFields = {
    /** Client-generated id: a retried or queued submit returns the first SOS instead of a second one. */
    clientRequestId: uuidSchema,
    operationId: uuidSchema,
    category: z.enum(EMERGENCY_CATEGORIES),
    description: optionalText(1000),
    assistanceNeeded: optionalText(500),
    peopleAffected: z.number().int().min(1).max(100_000).optional(),
    additionalInfo: optionalText(500),
    areaId: uuidSchema.optional(),
    location: emergencyLocationSchema.optional(),
    deviceFix: deviceFixSchema.optional(),
    addressText: optionalText(300),
    /** When the reporter pressed Send (a queued SOS is submitted later). */
    reportedAt: isoDateTime.optional(),
};

const needsLocation = (v: { location?: unknown; addressText?: string }) => !!v.location || (v.addressText?.length ?? 0) >= 3;

export const createEmergencySchema = z
  .object({
    ...emergencyFields,
    /** Optional for a signed-in reporter: the number responders should call (defaults to the account's). */
    contactMobile: phoneSchema.optional(),
  })
  .refine(needsLocation, { path: ['location'], message: 'location_required' });
export type CreateEmergencyInput = z.input<typeof createEmergencySchema>;

/**
 * An SOS from the public page, by someone without an account. A phone number is required (it is the
 * only way responders can reach them). `website` is a honeypot: real people never see or fill it.
 */
export const createPublicEmergencySchema = z
  .object({
    ...emergencyFields,
    contactMobile: phoneSchema,
    contactName: optionalText(80),
    website: z.string().max(200).optional(),
  })
  .refine(needsLocation, { path: ['location'], message: 'location_required' });
export type CreatePublicEmergencyInput = z.input<typeof createPublicEmergencySchema>;

export const emergencyListQuerySchema = z.object({
  operationId: uuidSchema.optional(),
  view: z.enum(['open', 'unassigned', 'active', 'mine', 'closed', 'all']).default('open'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const emergencyStatusSchema = z.object({
  status: z.enum(RESPONDER_STATUSES),
  note: optionalText(300),
  /** Optimistic concurrency: the version the caller saw. */
  version: z.number().int().min(1).optional(),
});

export const emergencyAssignSchema = z.object({
  volunteerId: uuidSchema,
  note: optionalText(300),
  version: z.number().int().min(1).optional(),
});

export const emergencyReasonSchema = z.object({
  reason: optionalText(300),
  version: z.number().int().min(1).optional(),
});

export const emergencyPatchSchema = z
  .object({
    priority: z.enum(EMERGENCY_PRIORITIES).optional(),
    areaId: uuidSchema.nullable().optional(),
  })
  .refine((v) => v.priority !== undefined || v.areaId !== undefined, { message: 'nothing_to_change' });

export const emergencyMediaInitSchema = z.object({
  mime: z.string().trim().max(60),
  sizeBytes: z.number().int().min(1),
  durationSec: z.number().finite().min(0).max(36_000).optional(),
});

export const emergencySettingsSchema = z.object({
  sosEnabled: z.boolean(),
  /** Visitors without an account may send an SOS from the public page. */
  publicSosEnabled: z.boolean(),
  escalateAfterMinutes: z.number().int().min(2).max(24 * 60),
  shareReporterPhone: z.boolean(),
  maxOpenPerReporter: z.number().int().min(1).max(20),
});
export type EmergencySettings = z.infer<typeof emergencySettingsSchema>;

export const availabilitySchema = z.object({ status: z.enum(VOLUNTEER_AVAILABILITY) });
