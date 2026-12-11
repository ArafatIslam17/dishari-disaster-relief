/**
 * Object storage for SOS photos and videos. The bytes never go into PostgreSQL; the database keeps
 * one `emergency_media` row per object (kind, type, size, key, status).
 *
 * Two drivers, same flow for the browser:
 *  1. The API creates the media row and returns a short-lived PUT target.
 *  2. The browser PUTs the file there directly (with upload progress).
 *  3. The browser asks the API to complete it; the API checks the stored object's size and first
 *     bytes (the real file type), and deletes it if it does not match.
 *  4. Authorised viewers get a short-lived read URL; nothing is public.
 *
 * - `local`: files under MEDIA_DIR, uploaded and read through signed API URLs. For development and
 *   self-hosted servers (a Vercel function's disk is temporary, so it is never used there).
 * - `s3`: any S3-compatible bucket (AWS S3, Cloudflare R2, Supabase Storage, MinIO) through
 *   SigV4-presigned URLs, implemented here with node:crypto (no SDK). The browser uploads straight
 *   to the bucket, so large videos never pass through the API (Vercel's request body limit is 4.5 MB).
 *   The bucket must stay private and allow PUT and GET from the app's origin (CORS).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { type AppConfig, REPO_ROOT } from '../config.js';

export const UPLOAD_URL_TTL_SECONDS = 15 * 60;
export const READ_URL_TTL_SECONDS = 10 * 60;
/** How much of an oversized upload is read and dropped before the connection is cut. */
const DRAIN_LIMIT_BYTES = 2 * 1024 * 1024;
/** Enough bytes to recognise every accepted image and video container. */
const SNIFF_BYTES = 16;

export interface UploadTarget {
  method: 'PUT';
  url: string;
  /** Headers the browser must send exactly (the content type is part of the signature). */
  headers: Record<string, string>;
  expiresAt: string;
}

export interface StoredObject {
  size: number;
  head: Uint8Array;
}

export interface MediaStorage {
  readonly driver: 'local' | 's3';
  /** Origins the Content Security Policy must allow for images, video and uploads. */
  readonly origins: string[];
  uploadTarget(ref: MediaRef, now: Date): UploadTarget;
  readUrl(ref: MediaRef, now: Date): string;
  /** Size and first bytes of the stored object; null when nothing was uploaded. */
  inspect(key: string): Promise<StoredObject | null>;
  remove(key: string): Promise<void>;
}

export interface MediaRef {
  mediaId: string;
  key: string;
  mime: string;
}

/** Server-generated keys only: sos/<emergency uuid>/<media uuid>. Anything else is refused (no path traversal). */
const KEY_RE = /^sos\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function mediaKey(emergencyId: string, mediaId: string): string {
  const key = `sos/${emergencyId}/${mediaId}`;
  if (!KEY_RE.test(key)) throw new Error('invalid media key');
  return key;
}

// ---------------------------------------------------------------- local disk
/**
 * Signed URL tokens for the local driver: HMAC-SHA256 over (media id, operation, expiry) with a key
 * derived from JWT_SECRET. A token works for one file, one operation, for a few minutes.
 */
export class LocalMediaStorage implements MediaStorage {
  readonly driver = 'local' as const;
  readonly origins: string[] = [];
  readonly root: string;
  private readonly key: Buffer;

  constructor(dir: string, secret: string) {
    this.root = isAbsolute(dir) ? dir : resolve(REPO_ROOT, dir);
    this.key = createHmac('sha256', Buffer.from(secret, 'base64')).update('relief:media-url:v1').digest();
  }

  private sign(mediaId: string, op: 'put' | 'get', exp: number): string {
    return createHmac('sha256', this.key).update(`${mediaId}|${op}|${exp}`).digest('base64url');
  }

  /** True when the token is genuine and not expired. */
  verify(mediaId: string, op: 'put' | 'get', exp: number, sig: string, now: Date): boolean {
    if (!Number.isInteger(exp) || exp * 1000 < now.getTime()) return false;
    const expected = Buffer.from(this.sign(mediaId, op, exp));
    const given = Buffer.from(sig);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private url(ref: MediaRef, op: 'put' | 'get', now: Date, ttl: number): { url: string; exp: number } {
    const exp = Math.floor(now.getTime() / 1000) + ttl;
    return { url: `/api/sos/media/${ref.mediaId}/content?exp=${exp}&sig=${this.sign(ref.mediaId, op, exp)}`, exp };
  }

  uploadTarget(ref: MediaRef, now: Date): UploadTarget {
    const { url, exp } = this.url(ref, 'put', now, UPLOAD_URL_TTL_SECONDS);
    return { method: 'PUT', url, headers: { 'Content-Type': ref.mime }, expiresAt: new Date(exp * 1000).toISOString() };
  }

  readUrl(ref: MediaRef, now: Date): string {
    return this.url(ref, 'get', now, READ_URL_TTL_SECONDS).url;
  }

  pathOf(key: string): string {
    if (!KEY_RE.test(key)) throw new Error('invalid media key');
    return resolve(this.root, ...key.split('/'));
  }

  /** Streams an upload to disk, refusing more than `maxBytes`. Returns the byte count. */
  /**
   * Streams an upload to disk, never past `maxBytes`. A body that is too large stops being written
   * and the rest is read and dropped (up to a bound), so the client gets a 400 instead of a reset.
   */
  async write(key: string, body: Readable, maxBytes: number): Promise<number> {
    const file = this.pathOf(key);
    await mkdir(dirname(file), { recursive: true });
    const part = `${file}.part`;
    const out = createWriteStream(part);
    let total = 0;
    let tooLarge = false;
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (tooLarge || total > maxBytes) {
          tooLarge = true;
          if (total > maxBytes + DRAIN_LIMIT_BYTES) {
            body.destroy();
            break;
          }
          continue;
        }
        if (!out.write(chunk)) await once(out, 'drain');
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      if (tooLarge) throw Object.assign(new Error('media_too_large'), { code: 'media_too_large' });
      await rename(part, file);
      return total;
    } catch (err) {
      out.destroy();
      await rm(part, { force: true });
      throw err;
    }
  }

  async size(key: string): Promise<number | null> {
    try {
      return (await stat(this.pathOf(key))).size;
    } catch {
      return null;
    }
  }

  read(key: string, range?: { start: number; end: number }): Readable {
    return createReadStream(this.pathOf(key), range);
  }

  async inspect(key: string): Promise<StoredObject | null> {
    const size = await this.size(key);
    if (size === null) return null;
    const handle = await open(this.pathOf(key), 'r');
    try {
      const buf = Buffer.alloc(Math.min(SNIFF_BYTES, size));
      await handle.read(buf, 0, buf.length, 0);
      return { size, head: new Uint8Array(buf) };
    } finally {
      await handle.close();
    }
  }

  async remove(key: string): Promise<void> {
    await rm(this.pathOf(key), { force: true });
  }
}

// ---------------------------------------------------------------- S3-compatible (SigV4)
export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  pathStyle: boolean;
}

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const sha256Hex = (data: string) => createHash('sha256').update(data).digest('hex');
/** RFC 3986 encoding as SigV4 requires (encodeURIComponent leaves !'()* alone). */
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export class S3MediaStorage implements MediaStorage {
  readonly driver = 's3' as const;
  readonly origins: string[];
  private readonly host: string;
  private readonly basePath: string;
  private readonly protocol: string;

  constructor(
    private readonly s3: S3Settings,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    const endpoint = new URL(s3.endpoint);
    this.protocol = endpoint.protocol;
    this.host = s3.pathStyle ? endpoint.host : `${s3.bucket}.${endpoint.host}`;
    this.basePath = endpoint.pathname.replace(/\/+$/, '');
    this.origins = [`${this.protocol}//${this.host}`];
  }

  /** A SigV4 query-string presigned URL (AWS "Authenticating Requests: Using Query Parameters"). */
  presign(method: 'GET' | 'PUT' | 'HEAD' | 'DELETE', key: string, opts: { now: Date; expiresSec: number; contentType?: string }): string {
    const encodedKey = key.split('/').map(rfc3986).join('/');
    const path = this.s3.pathStyle ? `${this.basePath}/${rfc3986(this.s3.bucket)}/${encodedKey}` : `${this.basePath}/${encodedKey}`;
    const stamp = amzDate(opts.now);
    const day = stamp.slice(0, 8);
    const scope = `${day}/${this.s3.region}/s3/aws4_request`;
    const headers: [string, string][] = [['host', this.host]];
    if (opts.contentType) headers.push(['content-type', opts.contentType]);
    headers.sort(([a], [b]) => a.localeCompare(b));
    const signedHeaders = headers.map(([k]) => k).join(';');
    const query = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${this.s3.accessKeyId}/${scope}`],
      ['X-Amz-Date', stamp],
      ['X-Amz-Expires', String(opts.expiresSec)],
      ['X-Amz-SignedHeaders', signedHeaders],
    ]
      .map(([k, v]) => [rfc3986(k as string), rfc3986(v as string)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const canonical = [method, path, query, headers.map(([k, v]) => `${k}:${v.trim()}\n`).join(''), signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonical)].join('\n');
    const kDate = hmac(`AWS4${this.s3.secretAccessKey}`, day);
    const kSigning = hmac(hmac(hmac(kDate, this.s3.region), 's3'), 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
    return `${this.protocol}//${this.host}${path}?${query}&X-Amz-Signature=${signature}`;
  }

  uploadTarget(ref: MediaRef, now: Date): UploadTarget {
    return {
      method: 'PUT',
      url: this.presign('PUT', ref.key, { now, expiresSec: UPLOAD_URL_TTL_SECONDS, contentType: ref.mime }),
      headers: { 'Content-Type': ref.mime },
      expiresAt: new Date(now.getTime() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString(),
    };
  }

  readUrl(ref: MediaRef, now: Date): string {
    return this.presign('GET', ref.key, { now, expiresSec: READ_URL_TTL_SECONDS });
  }

  async inspect(key: string): Promise<StoredObject | null> {
    const now = new Date();
    const head = await this.fetchImpl(this.presign('HEAD', key, { now, expiresSec: 60 }), { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
    if (head.status === 404) return null;
    if (!head.ok) throw new Error(`storage HEAD failed: ${head.status}`);
    const size = Number(head.headers.get('content-length') ?? '0');
    if (size <= 0) return { size: 0, head: new Uint8Array() };
    const part = await this.fetchImpl(this.presign('GET', key, { now, expiresSec: 60 }), {
      headers: { Range: `bytes=0-${SNIFF_BYTES - 1}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!part.ok) throw new Error(`storage GET failed: ${part.status}`);
    const bytes = new Uint8Array(await part.arrayBuffer()).subarray(0, SNIFF_BYTES);
    return { size, head: bytes };
  }

  async remove(key: string): Promise<void> {
    const res = await this.fetchImpl(this.presign('DELETE', key, { now: new Date(), expiresSec: 60 }), {
      method: 'DELETE',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok && res.status !== 404) throw new Error(`storage DELETE failed: ${res.status}`);
  }
}

export function createMediaStorage(config: AppConfig): MediaStorage | null {
  if (config.MEDIA_STORAGE === 'none') return null;
  if (config.MEDIA_STORAGE === 's3') {
    return new S3MediaStorage({
      endpoint: config.S3_ENDPOINT as string,
      region: config.S3_REGION,
      bucket: config.S3_BUCKET as string,
      accessKeyId: config.S3_ACCESS_KEY_ID as string,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY as string,
      pathStyle: config.S3_FORCE_PATH_STYLE,
    });
  }
  return new LocalMediaStorage(config.MEDIA_DIR, config.JWT_SECRET);
}
