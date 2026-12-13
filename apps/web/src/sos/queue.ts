/**
 * Unsent SOS reports, kept in this browser's localStorage so a report made without a connection is
 * not lost. Three states, never confused with "sent":
 *  - waiting: saved here only; it is sent when the connection returns while the app is open.
 *  - sending: a request is in flight.
 *  - failed:  the server refused it (for example the operation closed); it needs the reporter.
 * An entry leaves the queue only when the server has saved the SOS. Each entry carries the same
 * client request id on every attempt, so a retry after a lost response never creates a second SOS.
 * Photos and videos are not stored here (localStorage cannot hold them); they stay in memory while
 * the page is open and upload after the SOS is saved.
 */
import { useSyncExternalStore } from 'react';
import type { CreateEmergencyInput, CreatePublicEmergencyInput } from '@relief/shared';
import { ApiError } from '../api/client';
import { sosApi, type GuestUpload, type SosView } from './api';
import type { PickedMedia } from './media';

export interface QueuedSos {
  clientRequestId: string;
  /** A public report (no account) carries the reporter's phone number; it is sent without a session. */
  input: CreateEmergencyInput | CreatePublicEmergencyInput;
  queuedAt: string;
  state: 'waiting' | 'sending' | 'failed';
  attempts: number;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
}

const KEY = 'relief.sos.queue';
const listeners = new Set<() => void>();
let cache: QueuedSos[] | null = null;
/** Files picked for a queued SOS, by client request id (memory only). */
export const pendingFiles = new Map<string, PickedMedia[]>();

function read(): QueuedSos[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as QueuedSos[]) : [];
    // A page closed mid-request left "sending": it is waiting again.
    cache = list.map((q) => (q.state === 'sending' ? { ...q, state: 'waiting' as const } : q));
  } catch {
    cache = [];
  }
  return cache;
}

function write(list: QueuedSos[]): void {
  cache = list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage full or blocked: the entry still lives in memory for this page */
  }
  listeners.forEach((fn) => fn());
}

function update(id: string, patch: Partial<QueuedSos>): void {
  write(read().map((q) => (q.clientRequestId === id ? { ...q, ...patch } : q)));
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Queued reports for one operation (or all), oldest first. */
export function useSosQueue(): QueuedSos[] {
  return useSyncExternalStore(subscribe, read, () => []);
}

export function discard(clientRequestId: string): void {
  pendingFiles.delete(clientRequestId);
  write(read().filter((q) => q.clientRequestId !== clientRequestId));
}

/** Whether a failure means "try again later" (no connection, server busy) rather than "refused". */
export function isTransient(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500) && err.code !== 'sos_disabled';
}

const isPublic = (input: QueuedSos['input']): input is CreatePublicEmergencyInput => 'contactMobile' in input;

export type SendOutcome =
  | { kind: 'sent'; emergency: SosView; created: boolean }
  /** A public report was saved; there is no account to track it with, so only its reference comes back. */
  | { kind: 'receipt'; reference: string; created: boolean; upload: GuestUpload | null }
  | { kind: 'queued' }
  | { kind: 'failed'; error: unknown };

/**
 * Sends one SOS. On a transient failure the report is kept as "waiting"; on a refusal it is
 * "failed". Only a server answer with the saved SOS counts as sent.
 */
export async function sendSos(input: CreateEmergencyInput | CreatePublicEmergencyInput): Promise<SendOutcome> {
  const id = input.clientRequestId;
  if (read().some((q) => q.clientRequestId === id)) update(id, { input });
  else write([...read(), { clientRequestId: id, input, queuedAt: new Date().toISOString(), state: 'waiting', attempts: 0 }]);
  const entry = read().find((q) => q.clientRequestId === id);
  update(id, { state: 'sending', attempts: (entry?.attempts ?? 0) + 1, errorCode: undefined });
  try {
    if (isPublic(input)) {
      const res = await sosApi.createPublic(input);
      write(read().filter((q) => q.clientRequestId !== id));
      return { kind: 'receipt', reference: res.reference, created: res.created, upload: res.upload };
    }
    const res = await sosApi.create(input);
    write(read().filter((q) => q.clientRequestId !== id));
    return { kind: 'sent', emergency: res.emergency, created: res.created };
  } catch (err) {
    if (isTransient(err)) {
      update(id, { state: 'waiting' });
      return { kind: 'queued' };
    }
    update(id, {
      state: 'failed',
      errorCode: err instanceof ApiError ? err.code : 'unexpected',
      errorDetails: err instanceof ApiError ? err.details : undefined,
    });
    return { kind: 'failed', error: err };
  }
}

let flushing = false;
/** Sends every waiting report, one at a time. Returns what was sent (for follow-up media uploads). */
export async function flushQueue(
  onSent?: (clientRequestId: string, emergency: SosView) => void,
  onReceipt?: (reference: string, upload: GuestUpload | null, clientRequestId: string) => void,
): Promise<void> {
  if (flushing || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  flushing = true;
  try {
    for (const q of read().filter((x) => x.state === 'waiting')) {
      const outcome = await sendSos(q.input);
      if (outcome.kind === 'sent') onSent?.(q.clientRequestId, outcome.emergency);
      if (outcome.kind === 'receipt') onReceipt?.(outcome.reference, outcome.upload, q.clientRequestId);
      if (outcome.kind === 'queued') break; // still offline: stop until the next attempt
    }
  } finally {
    flushing = false;
  }
}
