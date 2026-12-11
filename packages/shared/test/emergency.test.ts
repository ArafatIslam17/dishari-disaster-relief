import { describe, expect, it } from 'vitest';
import {
  EMERGENCY_STATUSES,
  EMERGENCY_TRANSITIONS,
  canTransition,
  createEmergencySchema,
  defaultPriority,
  haversineMeters,
  mediaKindOf,
  mediaMaxBytes,
  sniffMatches,
  sniffMediaType,
} from '../src/index.js';

const bytes = (...b: number[]) => new Uint8Array([...b, ...new Array(16).fill(0)]);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

describe('SOS lifecycle', () => {
  it('follows the documented path from pending to resolved', () => {
    const path = ['pending', 'assigned', 'accepted', 'responding', 'arrived', 'in_progress', 'resolved'] as const;
    for (let i = 1; i < path.length; i++) expect(canTransition(path[i - 1]!, path[i]!)).toBe(true);
  });

  it('never leaves a terminal status and never goes back to pending', () => {
    for (const to of EMERGENCY_STATUSES) {
      expect(canTransition('resolved', to)).toBe(false);
      expect(canTransition('cancelled', to)).toBe(false);
    }
    for (const from of EMERGENCY_STATUSES) expect(EMERGENCY_TRANSITIONS[from]).not.toContain('pending');
  });

  it('cannot be resolved before help arrives, nor cancelled once help is there', () => {
    expect(canTransition('accepted', 'resolved')).toBe(false);
    expect(canTransition('responding', 'resolved')).toBe(false);
    expect(canTransition('arrived', 'cancelled')).toBe(false);
    expect(canTransition('in_progress', 'cancelled')).toBe(false);
  });

  it('can be escalated from any open status', () => {
    for (const s of ['pending', 'assigned', 'accepted', 'responding', 'arrived', 'in_progress'] as const) expect(canTransition(s, 'escalated')).toBe(true);
  });
});

describe('SOS priority', () => {
  it('starts life-threatening categories as critical', () => {
    expect(defaultPriority('trapped')).toBe('critical');
    expect(defaultPriority('fire')).toBe('critical');
    expect(defaultPriority('flood')).toBe('high');
    expect(defaultPriority('food_water')).toBe('medium');
  });
  it('raises the priority one step for ten or more people', () => {
    expect(defaultPriority('flood', 10)).toBe('critical');
    expect(defaultPriority('other', 25)).toBe('high');
    expect(defaultPriority('other', 9)).toBe('medium');
  });
});

describe('SOS media checks', () => {
  it('knows the allowed types and their limits', () => {
    expect(mediaKindOf('image/jpeg')).toBe('image');
    expect(mediaKindOf('video/quicktime')).toBe('video');
    expect(mediaKindOf('image/gif')).toBeNull();
    expect(mediaKindOf('application/pdf')).toBeNull();
    expect(mediaMaxBytes('image')).toBe(5 * 1024 * 1024);
    expect(mediaMaxBytes('video')).toBe(20 * 1024 * 1024);
  });

  it('identifies content by its first bytes, not by its name or declared type', () => {
    expect(sniffMediaType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffMediaType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png');
    expect(sniffMediaType(bytes(...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP')))).toBe('image/webp');
    expect(sniffMediaType(bytes(0, 0, 0, 0x18, ...ascii('ftypmp42')))).toBe('video/mp4');
    expect(sniffMediaType(bytes(0x1a, 0x45, 0xdf, 0xa3))).toBe('video/webm');
    expect(sniffMediaType(bytes(...ascii('<html>')))).toBeNull();
  });

  it('accepts a declared type only when the content matches it', () => {
    expect(sniffMatches('image/jpeg', 'image/jpeg')).toBe(true);
    expect(sniffMatches('image/png', 'image/jpeg')).toBe(false);
    expect(sniffMatches('image/jpeg', null)).toBe(false);
    // MP4 and QuickTime share the ISO container.
    expect(sniffMatches('video/quicktime', 'video/mp4')).toBe(true);
  });
});

describe('SOS form', () => {
  const base = { clientRequestId: '0190a000-0000-7000-8000-000000000001', operationId: '0190a000-0000-7000-8000-000000000002', category: 'flood' };

  it('needs a location or an address, and nothing else beyond the category', () => {
    expect(createEmergencySchema.safeParse(base).success).toBe(false);
    expect(createEmergencySchema.safeParse({ ...base, addressText: 'Dharmapur bazar' }).success).toBe(true);
    expect(createEmergencySchema.safeParse({ ...base, location: { lat: 23.01, lng: 91.39, source: 'map' } }).success).toBe(true);
    const issue = createEmergencySchema.safeParse(base).error?.issues[0];
    expect(issue?.message).toBe('location_required');
  });

  it('rejects coordinates outside the globe and unknown categories', () => {
    expect(createEmergencySchema.safeParse({ ...base, location: { lat: 123, lng: 91, source: 'gps' } }).success).toBe(false);
    expect(createEmergencySchema.safeParse({ ...base, category: 'earthquake', addressText: 'Feni' }).success).toBe(false);
  });
});

describe('distance', () => {
  it('measures great-circle distance (Dhaka to Chattogram is about 215 km)', () => {
    const m = haversineMeters({ lat: 23.8103, lng: 90.4125 }, { lat: 22.3569, lng: 91.7832 });
    expect(m).toBeGreaterThan(205_000);
    expect(m).toBeLessThan(225_000);
    expect(haversineMeters({ lat: 23, lng: 90 }, { lat: 23, lng: 90 })).toBe(0);
  });
});
