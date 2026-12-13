/**
 * SOS photos and videos in the browser: checks before upload, photo re-encoding (which drops EXIF,
 * including any GPS tag: the SOS location always comes from the form, never from a photo), and the
 * upload itself: init on the API, PUT to the returned URL with progress, then complete, where the
 * server checks the real size and content.
 */
import { EMERGENCY_MEDIA_LIMITS, mediaKindOf, mediaMaxBytes, type MediaKind } from '@relief/shared';
import { ApiError } from '../api/client';
import { sosApi, type GuestUpload, type UploadTarget } from './api';

export type MediaProblem =
  | { key: 'typeNotAllowed'; name: string }
  | { key: 'tooLarge'; name: string; mb: number }
  | { key: 'tooLong'; name: string; s: number };

export const ACCEPT = [...EMERGENCY_MEDIA_LIMITS.imageTypes, ...EMERGENCY_MEDIA_LIMITS.videoTypes].join(',');

/** A file chosen in the form, prepared for upload. */
export interface PickedMedia {
  localId: string;
  name: string;
  kind: MediaKind;
  blob: Blob;
  mime: string;
  durationSec?: number;
  previewUrl: string;
}

const MAX_EDGE = 2048;

/** Re-draws a photo on a canvas: smaller, upright, and without metadata. Falls back to the original. */
async function reencodeImage(file: File): Promise<Blob> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    for (const quality of [0.85, 0.7, 0.55]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= EMERGENCY_MEDIA_LIMITS.imageMaxBytes) return blob;
    }
  } catch {
    /* the browser cannot decode it: the original is checked as it is */
  }
  return file;
}

/** Reads a video's length from its metadata; undefined when the browser cannot tell. */
function videoDuration(file: Blob): Promise<number | undefined> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') return resolve(undefined);
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    const done = (v: number | undefined) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(v);
    };
    const timer = setTimeout(() => done(undefined), 6000);
    video.preload = 'metadata';
    video.onloadedmetadata = () => done(Number.isFinite(video.duration) ? video.duration : undefined);
    video.onerror = () => done(undefined);
    video.src = url;
  });
}

/** Checks and prepares one chosen file; returns the problem to show instead when it cannot be sent. */
export async function prepareMedia(file: File): Promise<PickedMedia | MediaProblem> {
  const kind = mediaKindOf(file.type);
  if (!kind) return { key: 'typeNotAllowed', name: file.name };
  let blob: Blob = file;
  let mime = file.type;
  let durationSec: number | undefined;
  if (kind === 'image') {
    blob = await reencodeImage(file);
    mime = blob.type || file.type;
  } else {
    durationSec = await videoDuration(file);
    if (durationSec !== undefined && durationSec > EMERGENCY_MEDIA_LIMITS.videoMaxSeconds) {
      return { key: 'tooLong', name: file.name, s: EMERGENCY_MEDIA_LIMITS.videoMaxSeconds };
    }
  }
  if (blob.size > mediaMaxBytes(kind)) return { key: 'tooLarge', name: file.name, mb: mediaMaxBytes(kind) / 1024 / 1024 };
  return {
    localId: crypto.randomUUID(),
    name: file.name,
    kind,
    blob,
    mime,
    durationSec,
    previewUrl: URL.createObjectURL(blob),
  };
}

export function isProblem(x: PickedMedia | MediaProblem): x is MediaProblem {
  return 'key' in x;
}

/** PUT with progress (fetch cannot report upload progress). Resolves on 2xx. */
function put(target: UploadTarget, blob: Blob, onProgress: (ratio: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', target.url);
    for (const [k, v] of Object.entries(target.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else {
        let code = 'media_not_uploaded';
        try {
          code = (JSON.parse(xhr.responseText) as { code?: string }).code ?? code;
        } catch {
          /* an S3 XML error: keep the generic code */
        }
        reject(new ApiError(xhr.status, code));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, 'network'));
    xhr.ontimeout = () => reject(new ApiError(0, 'network'));
    xhr.timeout = 10 * 60_000;
    xhr.send(blob);
  });
}

export interface UploadState {
  localId: string;
  name: string;
  kind: MediaKind;
  previewUrl: string;
  /** Server id once the upload was registered (a retry reuses it). */
  mediaId?: string;
  state: 'waiting' | 'uploading' | 'ready' | 'failed';
  progress: number;
  error?: unknown;
}

/**
 * Uploads one prepared file to an SOS that already exists. Each file goes on its own, so one failure
 * leaves the others (and the SOS) alone; `mediaId` lets a retry continue the same server record.
 */
export async function uploadMedia(
  emergencyId: string,
  file: PickedMedia,
  mediaId: string | undefined,
  onProgress: (ratio: number, mediaId: string) => void,
  /** Set for a public (no account) report: the token its create call returned. */
  guest?: GuestUpload,
): Promise<string> {
  let id = mediaId;
  let target: UploadTarget | null = null;
  if (id) {
    try {
      target = (guest ? await sosApi.guestMediaRetry(guest, id) : await sosApi.mediaRetry(emergencyId, id)).upload;
    } catch (err) {
      // The earlier record was rejected or removed: start a new one.
      if (!(err instanceof ApiError) || err.status !== 409) throw err;
      id = undefined;
    }
  }
  if (!id || !target) {
    const body = {
      mime: file.mime,
      sizeBytes: file.blob.size,
      ...(file.durationSec !== undefined ? { durationSec: Math.ceil(file.durationSec) } : {}),
    };
    const init = guest ? await sosApi.guestMediaInit(guest, body) : await sosApi.mediaInit(emergencyId, body);
    id = init.media.id;
    target = init.upload;
  }
  const mid = id;
  onProgress(0, mid);
  await put(target, file.blob, (r) => onProgress(r, mid));
  await (guest ? sosApi.guestMediaComplete(guest, mid) : sosApi.mediaComplete(emergencyId, mid));
  onProgress(1, mid);
  return mid;
}
