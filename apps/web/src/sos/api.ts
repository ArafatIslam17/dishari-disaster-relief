/** Typed calls for the SOS API (/api/sos/*). Shapes mirror apps/api/src/services/emergency.ts `present`. */
import type {
  CreateEmergencyInput,
  CreatePublicEmergencyInput,
  EmergencyCategory,
  EmergencyPriority,
  EmergencySettings,
  EmergencyStatus,
  ResponderStatus,
  VolunteerAvailability,
} from '@relief/shared';
import { api } from '../api/client';

export type SosRelation = 'reporter' | 'responder' | 'coordinator' | 'admin' | 'system';

export interface SosView {
  id: string;
  reference: string;
  operation: { id: string; name: string; status: string };
  area: { id: string; upazila: string; union: string; ward: string; upazilaBn: string | null; unionBn: string | null } | null;
  category: EmergencyCategory;
  priority: EmergencyPriority;
  status: EmergencyStatus;
  version: number;
  description: string | null;
  assistanceNeeded: string | null;
  peopleAffected: number | null;
  additionalInfo: string | null;
  location: {
    source: 'gps' | 'map' | 'address';
    lat: number | null;
    lng: number | null;
    accuracyM: number | null;
    capturedAt: string | null;
    addressText: string | null;
    deviceFix: { lat: number; lng: number; accuracyM: number | null } | null;
  };
  reporter: { id: string | null; name: string; mobile: string | null; mobileMasked: string };
  assignee: { id: string; name: string; organisation: string; organisationId: string; mobile: string | null; isMe: boolean } | null;
  assignedAt: string | null;
  escalationLevel: number;
  escalatedAt: string | null;
  resolvedAt: string | null;
  cancelledAt: string | null;
  closeReason: string | null;
  reportedAt: string;
  createdAt: string;
  updatedAt: string;
  redacted: boolean;
  mediaCount: number;
  viewer: SosRelation;
  can: {
    claim: boolean;
    statuses: ResponderStatus[];
    release: boolean;
    escalate: boolean;
    cancel: boolean;
    assign: boolean;
    edit: boolean;
    addMedia: boolean;
    contactReporter: boolean;
  };
}

export interface SosMedia {
  id: string;
  kind: 'image' | 'video';
  mime: string;
  sizeBytes: number;
  durationSec: number | null;
  status: 'pending' | 'ready' | 'failed';
  mine: boolean;
  byReporter: boolean;
  createdAt: string;
  url: string | null;
  canRemove: boolean;
}

export interface SosHistoryEntry {
  from: EmergencyStatus | null;
  to: EmergencyStatus;
  action: string;
  actorRole: string | null;
  actorName: string | null;
  note: string | null;
  at: string;
}

export interface SosAssignment {
  id: string;
  kind: string;
  status: string;
  note: string | null;
  createdAt: string;
  endedAt: string | null;
  volunteerName: string;
  organisationName: string;
  assignedByName: string;
}

export interface SosDetail {
  emergency: SosView;
  media: SosMedia[];
  history: SosHistoryEntry[];
  assignments: SosAssignment[];
}

export interface SosConfig {
  sosEnabled: boolean;
  escalateAfterMinutes: number;
  media: { enabled: boolean; driver: string | null; limits: { maxFiles: number; imageMaxBytes: number; videoMaxBytes: number; videoMaxSeconds: number } };
}

/** What a public (no account) reporter gets back to attach photos to the SOS it just made. */
export interface GuestUpload {
  emergencyId: string;
  token: string;
}

export interface UploadTarget {
  method: 'PUT';
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export interface VolunteerRow {
  id: string;
  name: string;
  role: string;
  organisation: string;
  availability: VolunteerAvailability;
  availabilitySet: boolean;
  availabilityAt: string | null;
  activeSos: number;
}

export type SosListView = 'open' | 'unassigned' | 'active' | 'mine' | 'closed' | 'all';

const enc = encodeURIComponent;

export const sosApi = {
  config: (signal?: AbortSignal) => api.get<SosConfig>('/api/sos/config', signal),
  areas: (operationId: string, signal?: AbortSignal) =>
    api.get<{ areas: { id: string; upazila: string; union: string; ward: string; upazilaBn: string | null; unionBn: string | null }[] }>(
      `/api/sos/areas?operationId=${enc(operationId)}`,
      signal,
    ),
  create: (input: CreateEmergencyInput) => api.post<{ created: boolean; emergency: SosView }>('/api/sos', input),
  /** From the public page, without an account: answers with the reference only. */
  createPublic: (input: CreatePublicEmergencyInput) =>
    api.post<{ created: boolean; reference: string; status: string; upload: GuestUpload | null }>('/api/sos/public', input),
  publicConfig: (signal?: AbortSignal) => api.get<{ enabled: boolean; mediaEnabled: boolean }>('/api/sos/public-config', signal),
  list: (view: SosListView, operationId?: string, signal?: AbortSignal) =>
    api.get<{ emergencies: SosView[]; serverTime: string }>(`/api/sos?view=${view}${operationId ? `&operationId=${enc(operationId)}` : ''}`, signal),
  stats: (operationId?: string, signal?: AbortSignal) =>
    api.get<{ counts: Record<string, number>; medianMinutesToAccept: number | null; acceptedSample: number }>(
      `/api/sos/stats${operationId ? `?operationId=${enc(operationId)}` : ''}`,
      signal,
    ),
  detail: (id: string, signal?: AbortSignal) => api.get<SosDetail>(`/api/sos/${enc(id)}`, signal),
  claim: (id: string) => api.post<{ emergency: SosView }>(`/api/sos/${enc(id)}/claim`, {}),
  status: (id: string, status: ResponderStatus, version: number, note?: string) =>
    api.post<{ emergency: SosView }>(`/api/sos/${enc(id)}/status`, { status, version, ...(note ? { note } : {}) }),
  release: (id: string, version: number, reason?: string) => api.post<{ emergency: SosView }>(`/api/sos/${enc(id)}/release`, { version, ...(reason ? { reason } : {}) }),
  escalate: (id: string, version: number, reason?: string) => api.post<{ emergency: SosView }>(`/api/sos/${enc(id)}/escalate`, { version, ...(reason ? { reason } : {}) }),
  cancel: (id: string, version: number, reason?: string) => api.post<{ emergency: SosView }>(`/api/sos/${enc(id)}/cancel`, { version, ...(reason ? { reason } : {}) }),
  candidates: (id: string, signal?: AbortSignal) => api.get<{ volunteers: VolunteerRow[] }>(`/api/sos/${enc(id)}/candidates`, signal),
  assign: (id: string, volunteerId: string, version: number, note?: string) =>
    api.post<{ emergency: SosView }>(`/api/sos/${enc(id)}/assign`, { volunteerId, version, ...(note ? { note } : {}) }),
  patch: (id: string, body: { priority?: EmergencyPriority; areaId?: string | null }) => api.patch<{ emergency: SosView }>(`/api/sos/${enc(id)}`, body),
  mediaInit: (id: string, body: { mime: string; sizeBytes: number; durationSec?: number }) =>
    api.post<{ media: { id: string }; upload: UploadTarget }>(`/api/sos/${enc(id)}/media`, body),
  mediaRetry: (id: string, mediaId: string) => api.post<{ upload: UploadTarget }>(`/api/sos/${enc(id)}/media/${enc(mediaId)}/retry`, {}),
  mediaComplete: (id: string, mediaId: string) => api.post<{ media: { id: string; status: string } }>(`/api/sos/${enc(id)}/media/${enc(mediaId)}/complete`, {}),
  guestMediaInit: (g: GuestUpload, body: { mime: string; sizeBytes: number; durationSec?: number }) =>
    api.post<{ media: { id: string }; upload: UploadTarget }>(`/api/sos/public/${enc(g.emergencyId)}/media`, { ...body, token: g.token }),
  guestMediaRetry: (g: GuestUpload, mediaId: string) =>
    api.post<{ upload: UploadTarget }>(`/api/sos/public/${enc(g.emergencyId)}/media/${enc(mediaId)}/retry`, { token: g.token }),
  guestMediaComplete: (g: GuestUpload, mediaId: string) =>
    api.post<{ media: { id: string; status: string } }>(`/api/sos/public/${enc(g.emergencyId)}/media/${enc(mediaId)}/complete`, { token: g.token }),
  mediaRemove: (id: string, mediaId: string) => api.post<{ ok: true }>(`/api/sos/${enc(id)}/media/${enc(mediaId)}/remove`, {}),
  availability: (signal?: AbortSignal) => api.get<{ status: VolunteerAvailability; updatedAt: string | null }>('/api/sos/availability', signal),
  setAvailability: (status: VolunteerAvailability) => api.request<{ status: VolunteerAvailability; updatedAt: string }>('/api/sos/availability', { method: 'PUT', body: { status } }),
  volunteers: (operationId?: string, signal?: AbortSignal) =>
    api.get<{ volunteers: VolunteerRow[] }>(`/api/sos/volunteers${operationId ? `?operationId=${enc(operationId)}` : ''}`, signal),
  settings: (signal?: AbortSignal) => api.get<{ settings: EmergencySettings }>('/api/sos/settings', signal),
  saveSettings: (settings: EmergencySettings) => api.request<{ settings: EmergencySettings }>('/api/sos/settings', { method: 'PUT', body: settings }),
  notificationStats: (signal?: AbortSignal) =>
    api.get<{
      channel: string;
      windowDays: number;
      types: { type: string; sent: number; read: number; recipients: number; oldestUnread: string | null; medianReadMinutes: number | null }[];
    }>('/api/sos/notification-stats', signal),
};

/** Google Maps directions to the SOS (coordinates), or a search for the address when there are none. */
export function mapsUrl(e: Pick<SosView, 'location'>): string | null {
  const { lat, lng, addressText } = e.location;
  if (lat !== null && lng !== null) return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
  if (addressText) return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addressText)}`;
  return null;
}
