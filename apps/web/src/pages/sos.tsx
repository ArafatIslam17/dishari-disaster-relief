/**
 * Emergency SOS pages (one lazy chunk): the Observer's SOS form and tracking, the Field Volunteer's
 * SOS list and actions, and the coordinator / administrator board. Every action is checked again on
 * the server; the `can` flags only decide which buttons to show.
 */
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useParams } from 'react-router';
import {
  ArrowUpRight,
  Building2,
  Camera,
  CircleHelp,
  Clock,
  Droplets,
  Flame,
  HeartPulse,
  ImagePlus,
  LifeBuoy,
  LocateFixed,
  MapPin,
  Navigation,
  Phone,
  RotateCcw,
  Siren,
  Trash2,
  UserSearch,
  Users,
  Waves,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  EMERGENCY_CATEGORIES,
  EMERGENCY_MEDIA_LIMITS,
  EMERGENCY_PRIORITIES,
  haversineMeters,
  normalisePhone,
  type CreateEmergencyInput,
  type CreatePublicEmergencyInput,
  type EmergencyCategory,
  type EmergencyPriority,
  type EmergencySettings,
  type EmergencyStatus,
  type ResponderStatus,
  type VolunteerAvailability,
} from '@relief/shared';
import { ApiError } from '../api/client';
import { useSession } from '../auth/session';
import { formatDateTime, formatNumber, formatShortTime } from '../i18n';
import { useOperation } from '../layouts';
import { Empty, ErrorState, LangSwitch, Loading, Notice, PageHead, Segmented, SelectField, TextField, issuesOf, useApiData, useConfirm, useErrorText, useToast } from '../ui/kit';
import { mapsUrl, sosApi, type GuestUpload, type SosDetail, type SosListView, type SosMedia, type SosView, type VolunteerRow } from '../sos/api';
import { OPEN_SOS_EVENT } from '../sos/fab';
import { isProblem, prepareMedia, uploadMedia, type MediaProblem, type PickedMedia, type UploadState } from '../sos/media';
import { discard, pendingFiles, sendSos, useSosQueue, type QueuedSos } from '../sos/queue';

const LocationMap = lazy(() => import('../sos/location-map'));

const CATEGORY_ICON: Record<EmergencyCategory, LucideIcon> = {
  trapped: Users,
  flood: Waves,
  fire: Flame,
  medical: HeartPulse,
  collapse: Building2,
  food_water: Droplets,
  rescue: LifeBuoy,
  missing_person: UserSearch,
  other: CircleHelp,
};

/** A device position worse than this is called poor, and the reporter is asked to check the pin. */
const POOR_ACCURACY_M = 150;

// ---------------------------------------------------------------- small shared pieces
function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function useElapsedText() {
  const { t } = useTranslation();
  return (iso: string, now: number) => {
    const minutes = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));
    if (minutes < 1) return t('sos.time.justNow');
    if (minutes < 60) return t('sos.time.minutes', { n: formatNumber(minutes) });
    if (minutes < 48 * 60) return t('sos.time.hours', { n: formatNumber(Math.floor(minutes / 60)) });
    return t('sos.time.days', { n: formatNumber(Math.floor(minutes / 1440)) });
  };
}

function distanceText(m: number): string {
  return m < 1000 ? `${formatNumber(Math.round(m))} m` : `${formatNumber(Math.round(m / 100) / 10)} km`;
}

function SosStatus({ status }: { status: EmergencyStatus }) {
  const { t } = useTranslation();
  return <span className={`sos-status sos-status-${status}`}>{t(`sos.statuses.${status}`)}</span>;
}

function SosPriority({ priority }: { priority: EmergencyPriority }) {
  const { t } = useTranslation();
  return <span className={`sos-priority sos-priority-${priority}`}>{t(`sos.priorities.${priority}`)}</span>;
}

function CategoryIcon({ category, size = 20 }: { category: EmergencyCategory; size?: number }) {
  const Icon = CATEGORY_ICON[category];
  return <Icon size={size} aria-hidden />;
}

function usePlaceText() {
  const { i18n } = useTranslation();
  return (e: SosView) => {
    const parts: string[] = [];
    if (e.area) {
      const bn = i18n.language === 'bn';
      parts.push([bn && e.area.unionBn ? e.area.unionBn : e.area.union, e.area.ward, bn && e.area.upazilaBn ? e.area.upazilaBn : e.area.upazila].filter(Boolean).join(', '));
    }
    if (e.location.addressText) parts.push(e.location.addressText);
    return parts.join(' · ');
  };
}

// One-off position of the person viewing (distance to an SOS). Asked only on a button press and
// never watched: the app does not track anyone.
interface MyPosition {
  state: 'idle' | 'locating' | 'ok' | 'error';
  lat?: number;
  lng?: number;
  error?: 'denied' | 'timeout' | 'unavailable' | 'unsupported';
}
let myPosition: MyPosition = { state: 'idle' };
const positionListeners = new Set<() => void>();
function setMyPosition(p: MyPosition) {
  myPosition = p;
  positionListeners.forEach((fn) => fn());
}
function subscribePosition(fn: () => void) {
  positionListeners.add(fn);
  return () => {
    positionListeners.delete(fn);
  };
}
function useMyPosition(): MyPosition {
  return useSyncExternalStore(subscribePosition, () => myPosition);
}
function measureOnce() {
  if (!('geolocation' in navigator)) return setMyPosition({ state: 'error', error: 'unsupported' });
  setMyPosition({ ...myPosition, state: 'locating' });
  navigator.geolocation.getCurrentPosition(
    (p) => setMyPosition({ state: 'ok', lat: p.coords.latitude, lng: p.coords.longitude }),
    (err) => setMyPosition({ state: 'error', error: err.code === 1 ? 'denied' : err.code === 3 ? 'timeout' : 'unavailable' }),
    { enableHighAccuracy: true, timeout: 15_000, maximumAge: 60_000 },
  );
}

function DistanceButton() {
  const { t } = useTranslation();
  const pos = useMyPosition();
  return (
    <div className="sos-distance-tool">
      <button type="button" className="btn btn-secondary btn-sm" onClick={measureOnce} disabled={pos.state === 'locating'}>
        <LocateFixed size={16} aria-hidden />
        {pos.state === 'locating' ? t('sos.detail.measuring') : t('sos.detail.measure')}
      </button>
      {pos.state === 'ok' && <span className="muted small">{t('sos.detail.distanceFrom')}</span>}
      {pos.state === 'error' && pos.error && <span className="muted small">{t(`sos.location.${pos.error}`)}</span>}
    </div>
  );
}

function distanceTo(e: SosView, pos: MyPosition): number | null {
  if (pos.state !== 'ok' || pos.lat === undefined || pos.lng === undefined || e.location.lat === null || e.location.lng === null) return null;
  return haversineMeters({ lat: pos.lat, lng: pos.lng }, { lat: e.location.lat, lng: e.location.lng });
}

/** Polls a loader while the page is visible (there is no push channel). */
function usePolling(reload: () => void, ms: number) {
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') reload();
    }, ms);
    return () => clearInterval(id);
  }, [reload, ms]);
}

/** Where SOS links point in this shell: the field app, the Observer pages, or the staff board. */
function useSosBase(): string {
  const { pathname } = useLocation();
  if (pathname.startsWith('/field')) return '/field/sos';
  if (pathname.startsWith('/app/sos')) return '/app/sos';
  return '/app/emergencies';
}

// ---------------------------------------------------------------- SOS card (lists)
function SosCard({ e, now, actions, onChanged }: { e: SosView; now: number; actions?: ReactNode; onChanged?: () => void }) {
  const { t } = useTranslation();
  const base = useSosBase();
  const elapsed = useElapsedText();
  const place = usePlaceText();
  const pos = useMyPosition();
  const d = distanceTo(e, pos);
  const where = place(e);
  return (
    <article className={`sos-card sos-card-${e.priority}`} aria-labelledby={`sos-${e.id}`}>
      <header className="sos-card-head">
        <span className={`sos-cat-icon sos-cat-${e.category}`}>
          <CategoryIcon category={e.category} />
        </span>
        <div className="sos-card-title">
          <h3 id={`sos-${e.id}`}>
            <Link to={`${base}/${e.id}`}>{t(`sos.categories.${e.category}`)}</Link>
          </h3>
          <p className="sos-card-ref" translate="no">
            {e.reference}
          </p>
        </div>
        <div className="sos-card-tags">
          <SosPriority priority={e.priority} />
          <SosStatus status={e.status} />
        </div>
      </header>
      {e.description && <p className="sos-card-desc">{e.description}</p>}
      <ul className="sos-card-facts">
        <li>
          <Clock size={14} aria-hidden />
          <time dateTime={e.reportedAt} title={formatDateTime(e.reportedAt)}>
            {elapsed(e.reportedAt, now)}
          </time>
        </li>
        {where && (
          <li>
            <MapPin size={14} aria-hidden />
            {where}
          </li>
        )}
        {d !== null && (
          <li>
            <Navigation size={14} aria-hidden />
            {t('sos.detail.distance', { d: distanceText(d) })}
          </li>
        )}
        {e.peopleAffected !== null && (
          <li>
            <Users size={14} aria-hidden />
            {t('sos.detail.people')}: {formatNumber(e.peopleAffected)}
          </li>
        )}
        {e.mediaCount > 0 && (
          <li>
            <Camera size={14} aria-hidden />
            {formatNumber(e.mediaCount)}
          </li>
        )}
        {e.viewer !== 'reporter' && (
          <li>
            {t('sos.detail.reporter')}: {e.reporter.name}
          </li>
        )}
        {e.assignee && (
          <li>
            {t('sos.detail.assignee')}: {e.assignee.name} ({e.assignee.organisation})
          </li>
        )}
      </ul>
      {e.mediaCount > 0 && e.viewer !== 'reporter' && <CardMedia e={e} />}
      <div className="sos-card-actions">
        <Link className="btn btn-secondary btn-sm" to={`${base}/${e.id}`}>
          {t('sos.actions.view')}
        </Link>
        {actions}
        {onChanged && <QuickStatus e={e} onChanged={onChanged} />}
      </div>
    </article>
  );
}

/** Photos and playable videos from the reporter, opened in place so a responder can recognise the surroundings. */
function CardMedia({ e }: { e: SosView }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="sos-card-media">
      <button type="button" className="btn btn-ghost btn-sm" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Camera size={16} aria-hidden />
        {open ? t('sos.media.hideCard') : t('sos.media.showCard', { n: formatNumber(e.mediaCount) })}
      </button>
      {open && <CardMediaBody id={e.id} />}
    </div>
  );
}

function CardMediaBody({ id }: { id: string }) {
  const { t } = useTranslation();
  const detail = useApiData((signal) => sosApi.detail(id, signal), [id]);
  if (detail.error) return <ErrorState error={detail.error} onRetry={detail.reload} />;
  if (!detail.data) return <Loading rows={1} />;
  const ready = detail.data.media.filter((m) => m.status === 'ready' && m.url);
  if (ready.length === 0) return <p className="muted small">{t('sos.media.none')}</p>;
  return (
    <ul className="sos-gallery sos-gallery-card">
      {ready.map((m) => (
        <li key={m.id}>
          {m.kind === 'image' ? (
            <a href={m.url ?? undefined} target="_blank" rel="noopener noreferrer" aria-label={t('sos.media.openFull')}>
              <img src={m.url ?? undefined} alt={t('sos.media.gallery')} loading="lazy" />
            </a>
          ) : (
            <video src={m.url ?? undefined} controls playsInline preload="metadata" />
          )}
        </li>
      ))}
    </ul>
  );
}

/** "On my way", "Arrived", "Mark resolved": the volunteer's next step, straight from the list. */
function QuickStatus({ e, onChanged }: { e: SosView; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const { ask, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const steps = e.can.statuses.filter((s) => s !== 'accepted');
  if (steps.length === 0) return null;
  return (
    <>
      {steps.map((s) => (
        <button
          key={s}
          type="button"
          className={`btn btn-sm ${s === 'resolved' ? 'btn-secondary' : 'btn-primary'}`}
          disabled={busy}
          onClick={async () => {
            if (s === 'resolved' && (await ask(t('sos.actions.resolveConfirm'), false, { danger: false, confirmLabel: t('sos.actions.resolve') })) === false) return;
            setBusy(true);
            try {
              await sosApi.status(e.id, s, e.version);
              toast(t('sos.actions.updated', { status: t(`sos.statuses.${s}`) }));
            } catch (err) {
              toast(err instanceof ApiError && err.code === 'sos_changed' ? t('sos.detail.changed') : errorText(err), 'error');
            } finally {
              setBusy(false);
              onChanged();
            }
          }}
        >
          {t(NEXT_LABEL[s])}
        </button>
      ))}
      {dialog}
    </>
  );
}

function MapsLink({ e }: { e: SosView }) {
  const { t } = useTranslation();
  const url = mapsUrl(e);
  if (!url) return null;
  return (
    <a className="btn btn-secondary btn-sm" href={url} target="_blank" rel="noopener noreferrer">
      <ArrowUpRight size={16} aria-hidden />
      {t('sos.detail.openMaps')}
    </a>
  );
}

// ---------------------------------------------------------------- SOS form (Observer)
type GeoState = 'idle' | 'locating' | 'ok' | 'poor' | 'denied' | 'unavailable' | 'timeout' | 'unsupported' | 'insecure';
interface DeviceFix {
  lat: number;
  lng: number;
  accuracyM: number;
  capturedAt: string;
}
const GEO_PROBLEMS: readonly GeoState[] = ['denied', 'unavailable', 'timeout', 'unsupported', 'insecure'];

export function SosDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { current, publicView: guest } = useOperation();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const { user } = useSession();
  // On the public page there is no session: a visitor's report needs a phone number, may carry photos
  // or a short video (sent with a one-time upload token), and is answered with a reference instead of
  // a tracking page.
  const config = useApiData(async (signal) => {
    if (guest) {
      const c = await sosApi.publicConfig(signal);
      return { sosEnabled: c.enabled, mediaEnabled: c.mediaEnabled };
    }
    const c = await sosApi.config(signal);
    return { sosEnabled: c.sosEnabled, mediaEnabled: c.media.enabled };
  }, [guest]);
  const operationId = current?.id;
  const areas = useApiData(
    (signal) => (operationId && !guest ? sosApi.areas(operationId, signal) : Promise.resolve({ areas: [] })),
    [operationId, guest],
  );

  // One id for this report, kept through every retry, so the server never stores it twice.
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const reportedAt = useRef<string | null>(null);
  const [category, setCategory] = useState<EmergencyCategory | null>(null);
  const [description, setDescription] = useState('');
  const [assistance, setAssistance] = useState('');
  const [people, setPeople] = useState('');
  const [additional, setAdditional] = useState('');
  const [areaId, setAreaId] = useState('');
  const [address, setAddress] = useState('');
  // A signed-in reporter's own number is filled in; they may change it to one that reaches them now.
  const [contactMobile, setContactMobile] = useState(() => (guest ? '' : (user?.mobile ?? '')));
  const [contactName, setContactName] = useState('');
  const [website, setWebsite] = useState(''); // honeypot: hidden from people
  const [geo, setGeo] = useState<GeoState>('idle');
  const [fix, setFix] = useState<DeviceFix | null>(null);
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(null);
  const [showMap, setShowMap] = useState(false);
  const [files, setFiles] = useState<PickedMedia[]>([]);
  const [problems, setProblems] = useState<MediaProblem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<
    { kind: 'sent'; emergency: SosView; created: boolean } | { kind: 'receipt'; reference: string; created: boolean; upload: GuestUpload | null } | { kind: 'queued' } | null
  >(null);
  const [submitError, setSubmitError] = useState<unknown>(null);

  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);

  const locate = useCallback(() => {
    if (!window.isSecureContext) return setGeo('insecure');
    if (!('geolocation' in navigator)) return setGeo('unsupported');
    setGeo('locating');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        // Exactly what the device reported: position, its own accuracy estimate and its timestamp.
        const f: DeviceFix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy, capturedAt: new Date(p.timestamp).toISOString() };
        setFix(f);
        setPin(null);
        setGeo(f.accuracyM > POOR_ACCURACY_M ? 'poor' : 'ok');
        setShowMap(true);
      },
      (err) => {
        setGeo(err.code === 1 ? 'denied' : err.code === 3 ? 'timeout' : 'unavailable');
        setShowMap(true);
      },
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 30_000 },
    );
  }, []);
  // The person just pressed SOS: ask for the position straight away (once; never watched).
  useEffect(() => locate(), [locate]);

  const close = () => {
    ref.current?.close();
    onClose();
  };

  const onFiles = async (list: FileList | null) => {
    if (!list) return;
    const room = EMERGENCY_MEDIA_LIMITS.maxFiles - files.length;
    const chosen = Array.from(list);
    const found: MediaProblem[] = [];
    const ok: PickedMedia[] = [];
    if (chosen.length > room) found.push({ key: 'typeNotAllowed', name: '' });
    for (const file of chosen.slice(0, Math.max(0, room))) {
      const r = await prepareMedia(file);
      if (isProblem(r)) found.push(r);
      else ok.push(r);
    }
    setProblems(found);
    setFiles((fs) => [...fs, ...ok]);
  };

  // A moved pin is the location the reporter confirmed (no accuracy claimed); the device's own
  // reading goes along as `deviceFix` so responders can see both.
  const location: CreateEmergencyInput['location'] = pin
    ? { lat: pin.lat, lng: pin.lng, source: 'map' }
    : fix
      ? { lat: fix.lat, lng: fix.lng, source: 'gps', accuracyM: fix.accuracyM, capturedAt: fix.capturedAt }
      : undefined;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !current) return;
    const found: Record<string, string> = {};
    if (!category) found.category = t('sos.form.required');
    if (!location && address.trim().length < 3) found.location = t('sos.form.locationRequired');
    const phone = normalisePhone(contactMobile);
    if ((guest || contactMobile.trim()) && !phone) found.contact = t('sos.guest.phoneInvalid');
    setErrors(found);
    if (Object.keys(found).length > 0 || !category) return;
    reportedAt.current ??= new Date().toISOString();
    const n = Number.parseInt(people, 10);
    const base: CreateEmergencyInput = {
      clientRequestId,
      operationId: current.id,
      category,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(assistance.trim() ? { assistanceNeeded: assistance.trim() } : {}),
      ...(Number.isFinite(n) && n >= 1 ? { peopleAffected: Math.min(n, 100_000) } : {}),
      ...(additional.trim() ? { additionalInfo: additional.trim() } : {}),
      ...(areaId ? { areaId } : {}),
      ...(location ? { location } : {}),
      ...(pin && fix ? { deviceFix: { lat: fix.lat, lng: fix.lng, accuracyM: fix.accuracyM, capturedAt: fix.capturedAt } } : {}),
      ...(address.trim() ? { addressText: address.trim() } : {}),
      reportedAt: reportedAt.current,
    };
    const input: CreateEmergencyInput | CreatePublicEmergencyInput =
      guest && phone
        ? { ...base, contactMobile: phone, ...(contactName.trim() ? { contactName: contactName.trim() } : {}), ...(website ? { website } : {}) }
        : phone
          ? { ...base, contactMobile: phone }
          : base;
    setBusy(true);
    setSubmitError(null);
    try {
      const result = await sendSos(input);
      if (result.kind === 'sent' || result.kind === 'receipt') setOutcome(result);
      else if (result.kind === 'queued') {
        if (files.length > 0) pendingFiles.set(clientRequestId, files);
        setOutcome({ kind: 'queued' });
      } else {
        // Refused: the reporter sees why here and can correct the form, so nothing stays queued.
        discard(clientRequestId);
        if (issuesOf(result.error).location) setErrors({ location: t('sos.form.locationRequired') });
        setSubmitError(result.error);
      }
    } finally {
      setBusy(false);
    }
  };

  const mediaEnabled = config.data?.mediaEnabled ?? false;
  const mapPoint = pin ?? (fix ? { lat: fix.lat, lng: fix.lng } : null);

  return (
    <dialog ref={ref} className="sos-dialog" aria-labelledby={titleId} onCancel={(e) => (busy ? e.preventDefault() : onClose())}>
      <div className="sos-dialog-head">
        <h2 id={titleId}>
          <Siren size={22} aria-hidden />
          {t('sos.title')}
        </h2>
        <div className="sos-dialog-tools">
          <LangSwitch />
          <button type="button" className="icon-btn" onClick={close} aria-label={t('sos.form.close')} disabled={busy}>
            <X size={20} aria-hidden />
          </button>
        </div>
      </div>
      <div className="sos-dialog-body">
        {outcome?.kind === 'sent' ? (
          <SentPanel emergency={outcome.emergency} created={outcome.created} files={files} onClose={close} />
        ) : outcome?.kind === 'receipt' ? (
          <ReceiptPanel reference={outcome.reference} created={outcome.created} upload={outcome.upload} files={files} onClose={close} />
        ) : outcome?.kind === 'queued' ? (
          <div className="sos-result">
            <Notice tone="offline">
              <p>
                <strong>{t('sos.queue.waiting')}</strong>
              </p>
              <p>{t('sos.queue.waitingHelp')}</p>
            </Notice>
            <div className="form-actions form-actions-end">
              <button type="button" className="btn btn-primary" onClick={close}>
                {t('common.close')}
              </button>
            </div>
          </div>
        ) : !current || current.relation !== 'observer' ? (
          <Notice tone="warn">{t('sos.noOperation')}</Notice>
        ) : current.status === 'closed' ? (
          <Notice tone="warn">{t('sos.operationClosed')}</Notice>
        ) : config.data && !config.data.sosEnabled ? (
          <Notice tone="error">{t('sos.disabled')}</Notice>
        ) : (
          <form className="sos-form" onSubmit={(e) => void submit(e)} noValidate>
            <Notice tone="warn">{t('sos.disclaimer')}</Notice>
            {guest && <p className="muted small">{t('sos.guest.notice')}</p>}
            {typeof navigator !== 'undefined' && navigator.onLine === false && <Notice tone="offline">{t('sos.queue.offline')}</Notice>}

            <section className="sos-contact" aria-labelledby={`${titleId}-contact`}>
              <h3 id={`${titleId}-contact`}>{t('sos.guest.contactTitle')}</h3>
              <TextField
                label={t('sos.guest.phone')}
                help={t('sos.guest.phoneHelp')}
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder="01XXXXXXXXX"
                maxLength={20}
                value={contactMobile}
                onChange={(e) => setContactMobile(e.target.value)}
                error={errors.contact}
                required={guest}
              />
              {guest && (
                <>
                  <TextField label={t('sos.guest.name')} value={contactName} maxLength={80} autoComplete="name" onChange={(e) => setContactName(e.target.value)} />
                  <p className="muted small">{t('sos.guest.privacy')}</p>
                  <div className="sos-hp" aria-hidden="true">
                    <label>
                      Website
                      <input type="text" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
                    </label>
                  </div>
                </>
              )}
            </section>

            <fieldset className="sos-categories" aria-describedby={errors.category ? `${titleId}-cat-err` : undefined}>
              <legend>{t('sos.categoryLabel')}</legend>
              <div className="sos-category-grid">
                {EMERGENCY_CATEGORIES.map((c) => (
                  <label key={c} className={`sos-category sos-cat-${c}`} data-checked={category === c || undefined}>
                    <input type="radio" name="category" value={c} checked={category === c} onChange={() => setCategory(c)} />
                    <CategoryIcon category={c} size={22} />
                    <span>{t(`sos.categories.${c}`)}</span>
                  </label>
                ))}
              </div>
              {errors.category && (
                <p id={`${titleId}-cat-err`} className="error" role="alert">
                  {errors.category}
                </p>
              )}
            </fieldset>

            <section className="sos-location" aria-labelledby={`${titleId}-loc`}>
              <h3 id={`${titleId}-loc`}>{t('sos.location.title')}</h3>
              <div className="sos-location-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={locate} disabled={geo === 'locating'}>
                  <LocateFixed size={16} aria-hidden />
                  {geo === 'locating' ? t('sos.location.locating') : t('sos.location.use')}
                </button>
                {!showMap && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowMap(true)}>
                    <MapPin size={16} aria-hidden />
                    {t('sos.location.placePin')}
                  </button>
                )}
                {pin && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPin(null)}>
                    {t('sos.location.clear')}
                  </button>
                )}
              </div>
              <p className="sos-geo-status" role="status">
                {pin
                  ? t('sos.location.pinPlaced')
                  : geo === 'ok' && fix
                    ? t('sos.location.gotFix', { m: formatNumber(Math.round(fix.accuracyM)) })
                    : geo === 'poor' && fix
                      ? t('sos.location.poor', { m: formatNumber(Math.round(fix.accuracyM)) })
                      : GEO_PROBLEMS.includes(geo)
                        ? t(`sos.location.${geo}`)
                        : ''}
              </p>
              {showMap && (
                <>
                  <p className="help">{t('sos.location.pinHelp')}</p>
                  <Suspense fallback={<Loading rows={2} />}>
                    <LocationMap
                      point={mapPoint}
                      accuracyM={pin ? null : fix?.accuracyM}
                      device={pin && fix ? { lat: fix.lat, lng: fix.lng } : null}
                      editable
                      onPick={(p) => setPin(p)}
                      label={t('sos.location.mapLabel')}
                    />
                  </Suspense>
                </>
              )}
              <TextField
                label={t('sos.location.address')}
                help={t('sos.location.addressHelp')}
                value={address}
                maxLength={300}
                onChange={(e) => setAddress(e.target.value)}
                error={errors.location}
                autoComplete="street-address"
              />
              {(areas.data?.areas.length ?? 0) > 0 && (
                <SelectField label={t('sos.form.area')} value={areaId} onChange={(e) => setAreaId(e.target.value)} searchable="auto">
                  <option value="">{t('sos.form.areaNone')}</option>
                  {areas.data?.areas.map((a) => (
                    <option key={a.id} value={a.id}>
                      {[a.union, a.ward, a.upazila].filter(Boolean).join(', ')}
                    </option>
                  ))}
                </SelectField>
              )}
            </section>

            <details className="sos-details">
              <summary>{t('sos.form.details')}</summary>
              <div className="field">
                <label htmlFor={`${titleId}-desc`}>{t('sos.form.description')}</label>
                <span className="help">{t('sos.form.descriptionHelp')}</span>
                <textarea id={`${titleId}-desc`} rows={3} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
              <TextField label={t('sos.form.assistance')} help={t('sos.form.assistanceHelp')} value={assistance} maxLength={500} onChange={(e) => setAssistance(e.target.value)} />
              <TextField label={t('sos.form.people')} type="number" inputMode="numeric" min={1} max={100000} value={people} onChange={(e) => setPeople(e.target.value)} />
              <TextField label={t('sos.form.additional')} value={additional} maxLength={500} onChange={(e) => setAdditional(e.target.value)} />
            </details>

            <section className="sos-media" aria-labelledby={`${titleId}-media`}>
              <h3 id={`${titleId}-media`}>{t('sos.media.title')}</h3>
              {config.data && !mediaEnabled ? (
                <p className="muted small">{t('sos.media.disabled')}</p>
              ) : (
                <>
                  <p className="help">
                    {t('sos.media.help', { max: formatNumber(EMERGENCY_MEDIA_LIMITS.maxFiles) })} {t('sos.media.later')}
                  </p>
                  <MediaPickers disabled={files.length >= EMERGENCY_MEDIA_LIMITS.maxFiles} onFiles={(l) => void onFiles(l)} />
                  <ProblemList problems={problems} />
                  {files.length > 0 && (
                    <ul className="sos-thumbs">
                      {files.map((f) => (
                        <li key={f.localId}>
                          <Thumb kind={f.kind} url={f.previewUrl} name={f.name} />
                          <button
                            type="button"
                            className="icon-btn sos-thumb-remove"
                            aria-label={t('sos.media.remove', { name: f.name })}
                            onClick={() => {
                              URL.revokeObjectURL(f.previewUrl);
                              setFiles((fs) => fs.filter((x) => x.localId !== f.localId));
                            }}
                          >
                            <X size={16} aria-hidden />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="muted small">{t('sos.media.stripped')}</p>
                </>
              )}
            </section>

            <p className="muted small">{t('sos.privacy')}</p>

            {submitError ? <ErrorState error={submitError} /> : null}
            {config.error ? <ErrorState error={config.error} onRetry={config.reload} /> : null}
            <div className="sos-submit-row">
              <button type="submit" className="btn sos-submit" disabled={busy} aria-busy={busy || undefined}>
                <Siren size={20} aria-hidden />
                {busy ? t('sos.form.submitting') : t('sos.form.submit')}
              </button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}

function MediaPickers({ disabled, onFiles }: { disabled: boolean; onFiles: (l: FileList | null) => void }) {
  const { t } = useTranslation();
  const camera = useRef<HTMLInputElement>(null);
  const device = useRef<HTMLInputElement>(null);
  const change = (e: ChangeEvent<HTMLInputElement>) => {
    onFiles(e.target.files);
    e.target.value = '';
  };
  // Two ways in: the camera (photo or video, the phone decides) and the gallery or files.
  return (
    <div className="sos-pickers">
      <button type="button" className="btn btn-secondary" disabled={disabled} onClick={() => camera.current?.click()}>
        <Camera size={18} aria-hidden />
        {t('sos.media.camera')}
      </button>
      <button type="button" className="btn btn-secondary" disabled={disabled} onClick={() => device.current?.click()}>
        <ImagePlus size={18} aria-hidden />
        {t('sos.media.upload')}
      </button>
      <input ref={camera} type="file" accept="image/*,video/*" capture="environment" hidden onChange={change} />
      <input ref={device} type="file" accept="image/*,video/*" multiple hidden onChange={change} />
    </div>
  );
}

function ProblemList({ problems }: { problems: MediaProblem[] }) {
  const { t } = useTranslation();
  if (problems.length === 0) return null;
  return (
    <ul className="sos-problems" role="alert">
      {problems.map((p, i) => (
        <li key={i} className="error">
          {p.name === ''
            ? t('sos.media.tooMany', { max: formatNumber(EMERGENCY_MEDIA_LIMITS.maxFiles) })
            : p.key === 'tooLarge'
              ? t('sos.media.tooLarge', { name: p.name, mb: formatNumber(p.mb) })
              : p.key === 'tooLong'
                ? t('sos.media.tooLong', { name: p.name, s: formatNumber(p.s) })
                : t('sos.media.typeNotAllowed', { name: p.name })}
        </li>
      ))}
    </ul>
  );
}

function Thumb({ kind, url, name }: { kind: 'image' | 'video'; url: string; name: string }) {
  return kind === 'image' ? <img src={url} alt={name} className="sos-thumb" /> : <video src={url} className="sos-thumb" muted playsInline preload="metadata" aria-label={name} />;
}

/** After the SOS is saved: the confirmation first, then each file uploads on its own with progress and retry. */
/** What a visitor without an account sees after sending: the reference, and honest next steps. */
function ReceiptPanel({
  reference,
  created,
  upload,
  files,
  onClose,
}: {
  reference: string;
  created: boolean;
  upload: GuestUpload | null;
  files: PickedMedia[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const uploads = useUploads(upload?.emergencyId ?? '', upload ? files : [], upload ?? undefined);
  const failed = uploads.items.filter((u) => u.state === 'failed').length;
  const running = uploads.items.some((u) => u.state === 'uploading' || u.state === 'waiting');
  return (
    <div className="sos-result">
      <Notice tone="ok">
        <p>
          <strong>{t('sos.result.sentTitle')}</strong>
        </p>
        <p>{created ? t('sos.result.sentBody', { ref: reference }) : t('sos.result.duplicate', { ref: reference })}</p>
        <p>{t('sos.guest.receiptHelp')}</p>
        <p className="muted small">{t('sos.disclaimer')}</p>
      </Notice>
      {uploads.items.length > 0 && (
        <>
          {running && <p role="status">{t('sos.result.uploadingMedia')}</p>}
          {!running && failed > 0 && <Notice tone="warn">{t('sos.result.mediaFailed', { n: formatNumber(failed) })}</Notice>}
          <UploadList items={uploads.items} onRetry={uploads.retry} />
        </>
      )}
      <div className="form-actions form-actions-end">
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
    </div>
  );
}

function SentPanel({ emergency, created, files, onClose }: { emergency: SosView; created: boolean; files: PickedMedia[]; onClose: () => void }) {
  const { t } = useTranslation();
  const uploads = useUploads(emergency.id, files);
  const failed = uploads.items.filter((u) => u.state === 'failed').length;
  const running = uploads.items.some((u) => u.state === 'uploading' || u.state === 'waiting');
  return (
    <div className="sos-result">
      <Notice tone="ok">
        <p>
          <strong>{t('sos.result.sentTitle')}</strong>
        </p>
        <p>{created ? t('sos.result.sentBody', { ref: emergency.reference }) : t('sos.result.duplicate', { ref: emergency.reference })}</p>
        <p className="muted small">{t('sos.disclaimer')}</p>
      </Notice>
      {uploads.items.length > 0 && (
        <>
          {running && <p role="status">{t('sos.result.uploadingMedia')}</p>}
          {!running && failed > 0 && <Notice tone="warn">{t('sos.result.mediaFailed', { n: formatNumber(failed) })}</Notice>}
          <UploadList items={uploads.items} onRetry={uploads.retry} />
        </>
      )}
      <div className="form-actions form-actions-end">
        <Link className="btn btn-secondary" to={`/app/sos/${emergency.id}`} onClick={onClose}>
          {t('sos.result.track')}
        </Link>
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
    </div>
  );
}

function useUploads(emergencyId: string, files: PickedMedia[], guest?: GuestUpload) {
  const [items, setItems] = useState<UploadState[]>(() =>
    files.map((f) => ({ localId: f.localId, name: f.name, kind: f.kind, previewUrl: f.previewUrl, state: 'waiting', progress: 0 })),
  );
  const byId = useMemo(() => new Map(files.map((f) => [f.localId, f])), [files]);
  const run = useCallback(
    async (localId: string, mediaId: string | undefined) => {
      const patch = (p: Partial<UploadState>) => setItems((xs) => xs.map((x) => (x.localId === localId ? { ...x, ...p } : x)));
      const file = byId.get(localId);
      if (!file) return;
      patch({ state: 'uploading', progress: 0, error: undefined });
      try {
        const id = await uploadMedia(emergencyId, file, mediaId, (r, mid) => patch({ progress: r, mediaId: mid }), guest);
        patch({ state: 'ready', progress: 1, mediaId: id });
      } catch (error) {
        patch({ state: 'failed', error });
      }
    },
    [byId, emergencyId, guest],
  );
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      for (const f of files) await run(f.localId, undefined);
    })();
  }, [files, run]);
  const retry = (localId: string) => {
    const item = items.find((x) => x.localId === localId);
    void run(localId, item?.mediaId);
  };
  return { items, retry };
}

function UploadList({ items, onRetry }: { items: UploadState[]; onRetry: (localId: string) => void }) {
  const { t } = useTranslation();
  const errorText = useErrorText();
  return (
    <ul className="sos-uploads">
      {items.map((u) => {
        const pct = t('sos.media.uploading', { pct: formatNumber(Math.round(u.progress * 100)) });
        return (
          <li key={u.localId} className={`sos-upload is-${u.state}`}>
            <Thumb kind={u.kind} url={u.previewUrl} name={u.name} />
            <div className="sos-upload-body">
              <span className="sos-upload-name">{u.name}</span>
              {u.state === 'uploading' && (
                <>
                  <progress max={1} value={u.progress} aria-label={pct} />
                  <span className="small">{pct}</span>
                </>
              )}
              {u.state === 'waiting' && <span className="small muted">{t('sos.media.waiting')}</span>}
              {u.state === 'ready' && <span className="small">{t('sos.media.ready')}</span>}
              {u.state === 'failed' && (
                <span className="small error">
                  {t('sos.media.failed')}: {errorText(u.error)}
                </span>
              )}
            </div>
            {u.state === 'failed' && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onRetry(u.localId)}>
                <RotateCcw size={16} aria-hidden />
                {t('sos.media.retry')}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- Observer: my SOS
function QueuePanel({ queue }: { queue: QueuedSos[] }) {
  const { t } = useTranslation();
  const errorText = useErrorText();
  const { ask, dialog } = useConfirm();
  if (queue.length === 0) return null;
  return (
    <section className="sos-queue" aria-labelledby="sos-queue-title">
      <h2 id="sos-queue-title">{t('sos.queue.title')}</h2>
      <ul>
        {queue.map((q) => (
          <li key={q.clientRequestId} className={`sos-queue-item is-${q.state}`}>
            <div>
              <p>
                <strong>{t(`sos.categories.${q.input.category}`)}</strong> · {formatDateTime(q.queuedAt)}
              </p>
              <p className="small">
                {q.state === 'failed'
                  ? t('sos.queue.failedHelp', { reason: errorText(new ApiError(400, q.errorCode ?? 'unexpected', q.errorDetails)) })
                  : q.state === 'sending'
                    ? t('sos.queue.sending')
                    : t('sos.queue.waitingHelp')}
              </p>
            </div>
            <span className={`sos-queue-state is-${q.state}`}>{t(`sos.queue.${q.state}`)}</span>
            <div className="sos-queue-actions">
              {q.state !== 'sending' && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void sendSos(q.input)}>
                  {t('sos.queue.retry')}
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={async () => {
                  if (await ask(t('sos.queue.discardConfirm'))) discard(q.clientRequestId);
                }}
              >
                {t('sos.queue.discard')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {dialog}
    </section>
  );
}

export function ObserverSosPage() {
  const { t } = useTranslation();
  const queue = useSosQueue();
  const now = useNow();
  const list = useApiData((signal) => sosApi.list('all', undefined, signal), []);
  usePolling(list.reload, 30_000);
  return (
    <>
      <PageHead
        title={t('sos.observer.title')}
        lead={t('sos.observer.lead')}
        actions={
          <button type="button" className="btn sos-submit btn-sm" onClick={() => window.dispatchEvent(new Event(OPEN_SOS_EVENT))}>
            <Siren size={16} aria-hidden />
            {t('sos.observer.newSos')}
          </button>
        }
      />
      <Notice tone="info">{t('sos.disclaimer')}</Notice>
      <QueuePanel queue={queue} />
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {!list.data && list.loading && <Loading rows={4} />}
      {list.data && list.data.emergencies.length === 0 && (
        <Empty title={t('sos.observer.none')} mark="neutral">
          {t('sos.observer.noneBody')}
        </Empty>
      )}
      {list.data && list.data.emergencies.length > 0 && (
        <div className="sos-list">
          {list.data.emergencies.map((e) => (
            <SosCard key={e.id} e={e} now={now} actions={<span className="small muted">{t(`sos.statusHelp.${e.status}`)}</span>} />
          ))}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Field volunteer: SOS list
function AvailabilityControl() {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const current = useApiData((signal) => sosApi.availability(signal), []);
  const [value, setValue] = useState<VolunteerAvailability | null>(null);
  const shown = value ?? current.data?.status ?? 'available';
  const change = async (v: VolunteerAvailability) => {
    const before = shown;
    setValue(v);
    try {
      await sosApi.setAvailability(v);
      toast(t('sos.availability.saved'));
    } catch (err) {
      setValue(before);
      toast(errorText(err), 'error');
    }
  };
  return (
    <div className="sos-availability">
      <Segmented
        label={t('sos.availability.label')}
        value={shown}
        options={(['available', 'busy', 'off_duty'] as const).map((v) => ({ value: v, label: t(`sos.availability.${v}`) }))}
        onChange={(v) => void change(v)}
      />
      <p className="help">{t('sos.availability.help')}</p>
    </div>
  );
}

function ClaimButton({ e, onDone }: { e: SosView; onDone: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  if (!e.can.claim) return null;
  return (
    <button
      type="button"
      className="btn btn-primary btn-sm"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await sosApi.claim(e.id);
          toast(t('sos.actions.accepted', { ref: r.emergency.reference }));
        } catch (err) {
          toast(errorText(err), 'error');
        } finally {
          setBusy(false);
          onDone();
        }
      }}
    >
      {t('sos.actions.accept')}
    </button>
  );
}

export function FieldSosPage() {
  const { t } = useTranslation();
  const now = useNow();
  const [view, setView] = useState<'unassigned' | 'mine' | 'open'>('unassigned');
  const list = useApiData((signal) => sosApi.list(view, undefined, signal), [view]);
  usePolling(list.reload, 30_000);
  const offline = list.error instanceof ApiError && list.error.status === 0;
  return (
    <>
      <PageHead title={t('sos.field.title')} lead={t('sos.field.lead')} back={{ to: '/field' }} />
      <AvailabilityControl />
      <div className="sos-toolbar">
        <Segmented
          label={t('sos.board.viewLabel')}
          value={view}
          options={[
            { value: 'unassigned', label: t('sos.field.open') },
            { value: 'mine', label: t('sos.field.mine') },
            { value: 'open', label: t('sos.field.all') },
          ]}
          onChange={setView}
        />
        <DistanceButton />
      </div>
      {offline ? <Notice tone="offline">{t('sos.field.online')}</Notice> : list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {!list.data && list.loading && <Loading rows={4} />}
      {list.data && list.data.emergencies.length === 0 && (
        <Empty title={t('sos.field.none')} mark="synced">
          {t('sos.field.noneBody')}
        </Empty>
      )}
      {list.data && list.data.emergencies.length > 0 && (
        <div className="sos-list">
          {list.data.emergencies.map((e) => (
            <SosCard
              key={e.id}
              e={e}
              now={now}
              onChanged={list.reload}
              actions={
                <>
                  <ClaimButton e={e} onDone={list.reload} />
                  <MapsLink e={e} />
                </>
              }
            />
          ))}
        </div>
      )}
      <p className="muted small">{t('sos.board.polling')}</p>
    </>
  );
}

// ---------------------------------------------------------------- detail (every role)
export function SosDetailPage() {
  const { id = '' } = useParams();
  const base = useSosBase();
  const now = useNow();
  const data = useApiData((signal) => sosApi.detail(id, signal), [id]);
  usePolling(data.reload, 20_000);
  if (data.error && !data.data) return <ErrorState error={data.error} onRetry={data.reload} />;
  if (!data.data) return <Loading rows={6} />;
  return <SosDetailView detail={data.data} reload={data.reload} base={base} now={now} />;
}

function SosDetailView({ detail, reload, base, now }: { detail: SosDetail; reload: () => void; base: string; now: number }) {
  const { t } = useTranslation();
  const e = detail.emergency;
  const elapsed = useElapsedText();
  const place = usePlaceText()(e);
  const staff = e.viewer === 'coordinator' || e.viewer === 'admin' || e.viewer === 'system';
  const backLabel = base === '/field/sos' ? t('sos.field.title') : base === '/app/sos' ? t('sos.observer.title') : t('sos.board.title');
  const point = e.location.lat !== null && e.location.lng !== null ? { lat: e.location.lat, lng: e.location.lng } : null;
  const fixAccuracy = e.location.deviceFix?.accuracyM ?? null;
  return (
    <>
      <PageHead
        back={{ to: base, label: backLabel }}
        title={
          <span className="sos-detail-title">
            <span className={`sos-cat-icon sos-cat-${e.category}`}>
              <CategoryIcon category={e.category} size={22} />
            </span>
            {t(`sos.categories.${e.category}`)}
          </span>
        }
        meta={
          <span className="sos-detail-meta">
            <span translate="no" className="sos-card-ref">
              {e.reference}
            </span>
            <SosPriority priority={e.priority} />
            <SosStatus status={e.status} />
            <span className="muted small">
              {t('sos.detail.reported', { time: elapsed(e.reportedAt, now) })} ({formatDateTime(e.reportedAt)})
            </span>
            {e.escalationLevel > 0 && <span className="small">{t('sos.detail.escalationLevel', { n: formatNumber(e.escalationLevel) })}</span>}
          </span>
        }
      />
      <Notice tone={e.status === 'resolved' ? 'ok' : e.status === 'escalated' ? 'warn' : 'info'}>
        <p>{t(`sos.statusHelp.${e.status}`)}</p>
        {e.closeReason && <p className="small">{t('sos.detail.closedReason', { reason: e.closeReason })}</p>}
        {e.viewer === 'reporter' && <p className="small muted">{t('sos.disclaimer')}</p>}
      </Notice>
      {e.redacted && <Notice tone="info">{t('sos.detail.redacted')}</Notice>}

      <SosActions e={e} onChanged={reload} />

      <div className="sos-detail-grid">
        <section className="card sos-detail-location" aria-labelledby="sos-loc">
          <h2 id="sos-loc">{t('sos.detail.location')}</h2>
          {point ? (
            <Suspense fallback={<Loading rows={2} />}>
              <LocationMap
                point={point}
                accuracyM={e.location.source === 'gps' ? e.location.accuracyM : null}
                device={e.location.deviceFix}
                label={t('sos.detail.location')}
              />
            </Suspense>
          ) : (
            <p className="muted">{t('sos.location.noCoordinates')}</p>
          )}
          <dl className="sos-facts">
            <div>
              <dt>{t('sos.detail.location')}</dt>
              <dd>
                {t(`sos.location.source.${e.location.source}`)}
                {e.location.source === 'gps' && e.location.accuracyM !== null ? ` · ${t('sos.location.accuracy', { m: formatNumber(Math.round(e.location.accuracyM)) })}` : ''}
                {e.location.capturedAt && <span className="small muted"> · {t('sos.location.capturedAt', { time: formatDateTime(e.location.capturedAt) })}</span>}
                {fixAccuracy !== null && <span className="small muted sos-block">{t('sos.location.deviceFix', { m: formatNumber(Math.round(fixAccuracy)) })}</span>}
              </dd>
            </div>
            {place && (
              <div>
                <dt>{t('sos.location.address')}</dt>
                <dd>{place}</dd>
              </div>
            )}
          </dl>
          {e.viewer !== 'reporter' && (
            <div className="sos-location-actions">
              <MapsLink e={e} />
              {point && <DistanceButton />}
              <DistanceLine e={e} />
            </div>
          )}
        </section>

        <section className="card" aria-labelledby="sos-info">
          <h2 id="sos-info">{t('sos.form.details')}</h2>
          <dl className="sos-facts">
            {e.description && (
              <div>
                <dt>{t('sos.detail.description')}</dt>
                <dd className="sos-text">{e.description}</dd>
              </div>
            )}
            {e.assistanceNeeded && (
              <div>
                <dt>{t('sos.detail.assistance')}</dt>
                <dd className="sos-text">{e.assistanceNeeded}</dd>
              </div>
            )}
            {e.peopleAffected !== null && (
              <div>
                <dt>{t('sos.detail.people')}</dt>
                <dd>{formatNumber(e.peopleAffected)}</dd>
              </div>
            )}
            {e.additionalInfo && (
              <div>
                <dt>{t('sos.detail.additional')}</dt>
                <dd className="sos-text">{e.additionalInfo}</dd>
              </div>
            )}
            <div>
              <dt>{t('sos.detail.operation')}</dt>
              <dd>{e.operation.name}</dd>
            </div>
            {e.viewer !== 'reporter' && (
              <div>
                <dt>{t('sos.detail.reporter')}</dt>
                <dd>
                  {e.reporter.name}
                  {e.reporter.mobile ? (
                    <a className="btn btn-secondary btn-sm sos-call" href={`tel:${e.reporter.mobile}`}>
                      <Phone size={16} aria-hidden />
                      {t('sos.detail.callReporter')}
                    </a>
                  ) : (
                    <span className="muted small" translate="no">
                      {' '}
                      {e.reporter.mobileMasked}
                    </span>
                  )}
                </dd>
              </div>
            )}
            <div>
              <dt>{t('sos.detail.assignee')}</dt>
              <dd>
                {e.assignee ? (
                  <>
                    {e.assignee.name} ({e.assignee.organisation})
                    {e.assignee.mobile && (
                      <a className="btn btn-secondary btn-sm sos-call" href={`tel:${e.assignee.mobile}`}>
                        <Phone size={16} aria-hidden />
                        {t('sos.detail.callVolunteer')}
                      </a>
                    )}
                  </>
                ) : (
                  <span className="muted">{t('sos.detail.notAssigned')}</span>
                )}
              </dd>
            </div>
          </dl>
          {e.can.edit && <PriorityControl e={e} onChanged={reload} />}
        </section>
      </div>

      {staff && e.can.assign && <AssignPanel e={e} onChanged={reload} />}

      <MediaSection detail={detail} onChanged={reload} />

      <section className="card" aria-labelledby="sos-history">
        <h2 id="sos-history">{t('sos.detail.history')}</h2>
        <ol className="sos-timeline">
          {detail.history.map((h, i) => (
            <li key={i}>
              <span className="sos-timeline-dot" aria-hidden />
              <div>
                <p>
                  <strong>{t(`sos.history.${h.action}`, { defaultValue: h.action })}</strong> · {t(`sos.statuses.${h.to}`)}
                </p>
                <p className="small muted">
                  <time dateTime={h.at}>{formatDateTime(h.at)}</time>
                  {' · '}
                  {h.actorName ? t('sos.detail.by', { who: h.actorName }) : h.actorRole === 'SYSTEM' ? t('sos.history.system') : h.actorRole === 'PUBLIC' ? t('sos.history.public') : h.actorRole ? t(`roles.${h.actorRole}`) : ''}
                </p>
                {h.note && <p className="small sos-text">{h.note}</p>}
              </div>
            </li>
          ))}
        </ol>
      </section>

      {staff && detail.assignments.length > 0 && (
        <section className="card" aria-labelledby="sos-assignments">
          <h2 id="sos-assignments">{t('sos.detail.assignments')}</h2>
          <ul className="sos-assignments">
            {detail.assignments.map((a) => (
              <li key={a.id}>
                <strong>{a.volunteerName}</strong> ({a.organisationName}) · {t(`sos.history.${a.kind}`, { defaultValue: a.kind })} · {a.status}
                <span className="small muted">
                  {' '}
                  {formatDateTime(a.createdAt)}
                  {a.endedAt ? ` – ${formatDateTime(a.endedAt)}` : ''} · {t('sos.detail.by', { who: a.assignedByName })}
                </span>
                {a.note && <p className="small sos-text">{a.note}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function DistanceLine({ e }: { e: SosView }) {
  const { t } = useTranslation();
  const pos = useMyPosition();
  const d = distanceTo(e, pos);
  if (d === null) return null;
  return <span className="sos-distance">{t('sos.detail.distance', { d: distanceText(d) })}</span>;
}

const NEXT_LABEL: Record<ResponderStatus, string> = {
  accepted: 'sos.actions.accept',
  responding: 'sos.actions.onMyWay',
  arrived: 'sos.actions.arrived',
  in_progress: 'sos.actions.inProgress',
  resolved: 'sos.actions.resolve',
};

function SosActions({ e, onChanged }: { e: SosView; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const { ask, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast(ok);
    } catch (err) {
      toast(err instanceof ApiError && err.code === 'sos_changed' ? t('sos.detail.changed') : errorText(err), 'error');
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const { can } = e;
  if (!can.claim && can.statuses.length === 0 && !can.release && !can.escalate && !can.cancel) return null;
  const mine = e.viewer === 'reporter';
  return (
    <div className="sos-actions" role="group" aria-label={t('sos.title')}>
      {can.claim && (
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(() => sosApi.claim(e.id), t('sos.actions.accepted', { ref: e.reference }))}>
          {t('sos.actions.accept')}
        </button>
      )}
      {can.statuses.map((s) => (
        <button
          key={s}
          type="button"
          className={`btn ${s === 'resolved' ? 'btn-secondary' : 'btn-primary'}`}
          disabled={busy}
          onClick={async () => {
            if (s === 'resolved' && (await ask(t('sos.actions.resolveConfirm'), false, { danger: false, confirmLabel: t('sos.actions.resolve') })) === false) return;
            void run(() => sosApi.status(e.id, s, e.version), t('sos.actions.updated', { status: t(`sos.statuses.${s}`) }));
          }}
        >
          {t(NEXT_LABEL[s])}
        </button>
      ))}
      {can.release && (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={async () => {
            const reason = await ask(t('sos.actions.releaseConfirm'), true, { danger: false, confirmLabel: t('sos.actions.release') });
            if (reason !== false) void run(() => sosApi.release(e.id, e.version, reason), t('sos.actions.released'));
          }}
        >
          {t('sos.actions.release')}
        </button>
      )}
      {can.escalate && (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={async () => {
            const reason = await ask(t('sos.actions.escalateConfirm'), true, { danger: false, confirmLabel: t('sos.actions.escalate') });
            if (reason !== false) void run(() => sosApi.escalate(e.id, e.version, reason), t('sos.actions.escalated'));
          }}
        >
          {t('sos.actions.escalate')}
        </button>
      )}
      {can.cancel && (
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={async () => {
            const reason = await ask(mine ? t('sos.actions.withdrawConfirm') : t('sos.actions.cancelConfirm'), !mine, {
              confirmLabel: mine ? t('sos.actions.withdraw') : t('sos.actions.cancel'),
            });
            if (reason !== false) void run(() => sosApi.cancel(e.id, e.version, mine ? undefined : reason), t('sos.actions.cancelled'));
          }}
        >
          {mine ? t('sos.actions.withdraw') : t('sos.actions.cancel')}
        </button>
      )}
      {dialog}
    </div>
  );
}

function PriorityControl({ e, onChanged }: { e: SosView; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const change = async (priority: EmergencyPriority) => {
    try {
      await sosApi.patch(e.id, { priority });
      toast(t('sos.detail.saved'));
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      onChanged();
    }
  };
  return (
    <SelectField label={t('sos.detail.changePriority')} value={e.priority} onChange={(ev) => void change(ev.target.value as EmergencyPriority)}>
      {EMERGENCY_PRIORITIES.map((p) => (
        <option key={p} value={p}>
          {t(`sos.priorities.${p}`)}
        </option>
      ))}
    </SelectField>
  );
}

function AssignPanel({ e, onChanged }: { e: SosView; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const candidates = useApiData((signal) => sosApi.candidates(e.id, signal), [e.id, e.version]);
  const [volunteerId, setVolunteerId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const list = (candidates.data?.volunteers ?? []).filter((v) => v.id !== e.assignee?.id);
  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const v = list.find((x) => x.id === volunteerId);
    if (!v) return;
    setBusy(true);
    try {
      await sosApi.assign(e.id, v.id, e.version, note.trim() || undefined);
      toast(t('sos.actions.assigned', { name: v.name }));
      setVolunteerId('');
      setNote('');
    } catch (err) {
      toast(err instanceof ApiError && err.code === 'sos_changed' ? t('sos.detail.changed') : errorText(err), 'error');
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <section className="card" aria-labelledby="sos-assign">
      <h2 id="sos-assign">{e.assignee ? t('sos.actions.reassign') : t('sos.actions.assign')}</h2>
      {candidates.error ? <ErrorState error={candidates.error} onRetry={candidates.reload} /> : null}
      {candidates.data && list.length === 0 ? (
        <p className="muted">{t('sos.actions.noCandidates')}</p>
      ) : (
        <form className="sos-assign-form" onSubmit={(ev) => void submit(ev)}>
          <SelectField label={t('sos.actions.chooseVolunteer')} value={volunteerId} onChange={(ev) => setVolunteerId(ev.target.value)} loading={candidates.loading} searchable="auto">
            <option value="">{t('select.placeholder')}</option>
            {list.map((v) => (
              <option key={v.id} value={v.id}>
                {`${v.name} · ${v.organisation} · ${t(`sos.availability.${v.availability}`)}${v.activeSos > 0 ? ` · ${t('sos.actions.activeCount', { n: formatNumber(v.activeSos) })}` : ''}`}
              </option>
            ))}
          </SelectField>
          <TextField label={t('sos.actions.assignNote')} value={note} maxLength={300} onChange={(ev) => setNote(ev.target.value)} />
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={busy || !volunteerId}>
              {t('sos.actions.assignSubmit')}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function MediaSection({ detail, onChanged }: { detail: SosDetail; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const e = detail.emergency;
  const [picked, setPicked] = useState<PickedMedia[]>([]);
  const [problems, setProblems] = useState<MediaProblem[]>([]);
  const [batch, setBatch] = useState(0);
  const counted = detail.media.filter((m) => m.status !== 'failed').length;
  const room = EMERGENCY_MEDIA_LIMITS.maxFiles - counted;
  const onFiles = async (list: FileList | null) => {
    if (!list) return;
    const found: MediaProblem[] = [];
    const ok: PickedMedia[] = [];
    const chosen = Array.from(list);
    if (chosen.length > room) found.push({ key: 'typeNotAllowed', name: '' });
    for (const f of chosen.slice(0, Math.max(0, room))) {
      const r = await prepareMedia(f);
      if (isProblem(r)) found.push(r);
      else ok.push(r);
    }
    setProblems(found);
    if (ok.length > 0) {
      setPicked(ok);
      setBatch((b) => b + 1);
    }
  };
  const remove = async (m: SosMedia) => {
    try {
      await sosApi.mediaRemove(e.id, m.id);
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      onChanged();
    }
  };
  const visible = detail.media.filter((m) => m.status === 'ready');
  const unfinished = detail.media.filter((m) => m.status !== 'ready' && m.mine);
  return (
    <section className="card" aria-labelledby="sos-media">
      <h2 id="sos-media">{t('sos.media.gallery')}</h2>
      {visible.length === 0 && unfinished.length === 0 && <p className="muted">{t('sos.media.none')}</p>}
      {visible.length > 0 && (
        <ul className="sos-gallery">
          {visible.map((m) => (
            <li key={m.id}>
              {m.url ? (
                m.kind === 'image' ? (
                  <a href={m.url} target="_blank" rel="noopener noreferrer" aria-label={t('sos.media.openFull')}>
                    <img src={m.url} alt={t('sos.media.gallery')} loading="lazy" />
                  </a>
                ) : (
                  <video src={m.url} controls playsInline preload="metadata" />
                )
              ) : (
                <span className="muted small">{t('errors.media_unavailable')}</span>
              )}
              <span className="small muted">
                {m.byReporter && e.viewer !== 'reporter' ? `${t('sos.media.byReporter')} · ` : ''}
                {formatShortTime(m.createdAt)}
              </span>
              {m.canRemove && (
                <button type="button" className="icon-btn" aria-label={t('sos.media.remove', { name: formatShortTime(m.createdAt) })} onClick={() => void remove(m)}>
                  <Trash2 size={16} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {unfinished.length > 0 && (
        <ul className="sos-uploads">
          {unfinished.map((m) => (
            <li key={m.id} className={`sos-upload is-${m.status === 'failed' ? 'failed' : 'waiting'}`}>
              <div className="sos-upload-body">
                <span className="small">{m.status === 'failed' ? t('sos.media.failed') : t('sos.media.pendingServer')}</span>
              </div>
              {m.canRemove && (
                <button type="button" className="icon-btn" aria-label={t('sos.media.remove', { name: formatShortTime(m.createdAt) })} onClick={() => void remove(m)}>
                  <Trash2 size={16} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {e.can.addMedia && (
        <>
          <p className="help">{t('sos.media.help', { max: formatNumber(EMERGENCY_MEDIA_LIMITS.maxFiles) })}</p>
          <MediaPickers disabled={room <= 0} onFiles={(l) => void onFiles(l)} />
          <ProblemList problems={problems} />
          {picked.length > 0 && <BatchUpload key={batch} emergencyId={e.id} files={picked} onDone={onChanged} />}
        </>
      )}
    </section>
  );
}

function BatchUpload({ emergencyId, files, onDone }: { emergencyId: string; files: PickedMedia[]; onDone: () => void }) {
  const uploads = useUploads(emergencyId, files);
  const settled = uploads.items.every((u) => u.state === 'ready' || u.state === 'failed');
  const doneRef = useRef(false);
  useEffect(() => {
    if (settled && !doneRef.current) {
      doneRef.current = true;
      onDone();
    }
  }, [settled, onDone]);
  return <UploadList items={uploads.items} onRetry={uploads.retry} />;
}

// ---------------------------------------------------------------- coordinator / administrator board
export function EmergencyBoardPage() {
  const { t } = useTranslation();
  const { role } = useSession();
  const { current } = useOperation();
  const now = useNow();
  const operationId = current?.id;
  const [view, setView] = useState<SosListView>('open');
  const list = useApiData((signal) => sosApi.list(view, operationId, signal), [view, operationId]);
  const stats = useApiData((signal) => sosApi.stats(operationId, signal), [operationId]);
  const reloadList = list.reload;
  const reloadStats = stats.reload;
  const reloadAll = useCallback(() => {
    reloadList();
    reloadStats();
  }, [reloadList, reloadStats]);
  usePolling(reloadAll, 30_000);
  const c = stats.data?.counts;
  const median = stats.data?.medianMinutesToAccept ?? null;
  const kpis: { key: string; value: string; tone?: 'warn' | 'danger' }[] = c
    ? [
        { key: 'open', value: formatNumber(c.open ?? 0) },
        { key: 'unassigned', value: formatNumber(c.unassigned ?? 0), tone: (c.unassigned ?? 0) > 0 ? 'warn' : undefined },
        { key: 'escalated', value: formatNumber(c.escalated ?? 0), tone: (c.escalated ?? 0) > 0 ? 'danger' : undefined },
        { key: 'active', value: formatNumber(c.active ?? 0) },
        { key: 'critical', value: formatNumber(c.critical ?? 0), tone: (c.critical ?? 0) > 0 ? 'danger' : undefined },
        { key: 'resolved24h', value: formatNumber(c.resolved24h ?? 0) },
        { key: 'median', value: median !== null ? t('sos.board.kpi.medianValue', { n: formatNumber(median) }) : t('sos.board.kpi.none') },
      ]
    : [];
  return (
    <>
      <PageHead
        title={t('sos.board.title')}
        lead={t('sos.board.lead')}
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={reloadAll}>
              <RotateCcw size={16} aria-hidden />
              {t('sos.board.refresh')}
            </button>
            {(role === 'OPERATION_ADMINISTRATOR' || role === 'SYSTEM_ADMINISTRATOR') && (
              <Link className="btn btn-ghost btn-sm" to="/app/audit?action=sos.">
                {t('sos.board.auditLink')}
              </Link>
            )}
          </>
        }
      />
      {stats.error ? <ErrorState error={stats.error} onRetry={stats.reload} /> : null}
      {kpis.length > 0 && (
        <dl className="sos-kpis">
          {kpis.map((k) => (
            <div key={k.key} className={k.tone ? `is-${k.tone}` : undefined}>
              <dt>{t(`sos.board.kpi.${k.key}`)}</dt>
              <dd>{k.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="sos-toolbar">
        <Segmented
          label={t('sos.board.viewLabel')}
          value={view}
          options={(['open', 'unassigned', 'active', 'closed', 'all'] as const).map((v) => ({ value: v, label: t(`sos.board.views.${v}`) }))}
          onChange={setView}
        />
        <span className="muted small">{list.data ? t('sos.board.refreshed', { time: formatShortTime(list.data.serverTime) }) : ''}</span>
      </div>
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {!list.data && list.loading && <Loading rows={5} />}
      {list.data && list.data.emergencies.length === 0 && (
        <Empty title={t('sos.board.empty')} mark="synced">
          {t('sos.board.emptyBody')}
        </Empty>
      )}
      {list.data && list.data.emergencies.length > 0 && (
        <div className="sos-list">
          {list.data.emergencies.map((e) => (
            <SosCard key={e.id} e={e} now={now} onChanged={list.reload} actions={<MapsLink e={e} />} />
          ))}
        </div>
      )}
      <p className="muted small">{t('sos.board.polling')}</p>
      {(role !== 'OPERATION_ADMINISTRATOR' || operationId) && <VolunteerBoard operationId={role === 'GROUP_COORDINATOR' ? undefined : operationId} />}
      {role === 'SYSTEM_ADMINISTRATOR' && (
        <>
          <SosSettingsCard />
          <DeliveryCard />
        </>
      )}
    </>
  );
}

function VolunteerBoard({ operationId }: { operationId?: string }) {
  const { t } = useTranslation();
  const data = useApiData((signal) => sosApi.volunteers(operationId, signal), [operationId]);
  const rows: VolunteerRow[] = data.data?.volunteers ?? [];
  return (
    <section className="card" aria-labelledby="sos-volunteers">
      <h2 id="sos-volunteers">{t('sos.board.volunteers')}</h2>
      <p className="muted small">{t('sos.board.volunteersLead')}</p>
      {data.error ? <ErrorState error={data.error} onRetry={data.reload} /> : null}
      {data.loading && !data.data && <Loading rows={3} />}
      {data.data && rows.length === 0 && <p className="muted">{t('sos.board.noVolunteers')}</p>}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">{t('sos.actions.chooseVolunteer')}</th>
                <th scope="col">{t('sos.availability.label')}</th>
                <th scope="col">{t('sos.field.mine')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((v) => (
                <tr key={v.id}>
                  <td data-label={t('sos.actions.chooseVolunteer')}>
                    {v.name}
                    <span className="small muted"> · {v.organisation}</span>
                  </td>
                  <td data-label={t('sos.availability.label')}>
                    <span className={`sos-avail sos-avail-${v.availability}`}>{t(`sos.availability.${v.availability}`)}</span>
                    {!v.availabilitySet && <span className="small muted"> ({t('sos.availability.notSet')})</span>}
                    {v.availabilityAt && <span className="small muted"> · {formatShortTime(v.availabilityAt)}</span>}
                  </td>
                  <td data-label={t('sos.field.mine')}>{formatNumber(v.activeSos)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function SosSettingsCard() {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const data = useApiData((signal) => sosApi.settings(signal), []);
  const [draft, setDraft] = useState<EmergencySettings | null>(null);
  const [busy, setBusy] = useState(false);
  const s = draft ?? data.data?.settings ?? null;
  if (data.error) return <ErrorState error={data.error} onRetry={data.reload} />;
  if (!s) return null;
  const set = (p: Partial<EmergencySettings>) => setDraft({ ...s, ...p });
  const save = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy(true);
    try {
      await sosApi.saveSettings(s);
      toast(t('sos.settings.saved'));
      setDraft(null);
      data.reload();
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card" aria-labelledby="sos-settings">
      <h2 id="sos-settings">{t('sos.settings.title')}</h2>
      <form className="sos-settings" onSubmit={(ev) => void save(ev)}>
        <label className="check">
          <input type="checkbox" checked={s.sosEnabled} onChange={(ev) => set({ sosEnabled: ev.target.checked })} />
          {t('sos.settings.enabled')}
        </label>
        <label className="check">
          <input type="checkbox" checked={s.publicSosEnabled} onChange={(ev) => set({ publicSosEnabled: ev.target.checked })} />
          {t('sos.settings.publicEnabled')}
        </label>
        <TextField
          label={t('sos.settings.escalateAfter')}
          type="number"
          min={2}
          max={1440}
          value={String(s.escalateAfterMinutes)}
          onChange={(ev) => set({ escalateAfterMinutes: Number(ev.target.value) })}
        />
        <TextField label={t('sos.settings.maxOpen')} type="number" min={1} max={20} value={String(s.maxOpenPerReporter)} onChange={(ev) => set({ maxOpenPerReporter: Number(ev.target.value) })} />
        <label className="check">
          <input type="checkbox" checked={s.shareReporterPhone} onChange={(ev) => set({ shareReporterPhone: ev.target.checked })} />
          {t('sos.settings.sharePhone')}
        </label>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !draft}>
            {t('sos.settings.save')}
          </button>
        </div>
      </form>
    </section>
  );
}

function DeliveryCard() {
  const { t } = useTranslation();
  const data = useApiData((signal) => sosApi.notificationStats(signal), []);
  return (
    <section className="card" aria-labelledby="sos-delivery">
      <h2 id="sos-delivery">{t('sos.delivery.title')}</h2>
      <p className="muted small">{t('sos.delivery.lead')}</p>
      {data.error ? <ErrorState error={data.error} onRetry={data.reload} /> : null}
      {data.data && data.data.types.length === 0 && <p className="muted">{t('sos.delivery.none')}</p>}
      {data.data && data.data.types.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">{t('sos.delivery.type')}</th>
                <th scope="col">{t('sos.delivery.sent')}</th>
                <th scope="col">{t('sos.delivery.read')}</th>
                <th scope="col">{t('sos.delivery.recipients')}</th>
                <th scope="col">{t('sos.delivery.medianRead')}</th>
                <th scope="col">{t('sos.delivery.oldestUnread')}</th>
              </tr>
            </thead>
            <tbody>
              {data.data.types.map((r) => (
                <tr key={r.type}>
                  <td data-label={t('sos.delivery.type')} translate="no">
                    {r.type}
                  </td>
                  <td data-label={t('sos.delivery.sent')}>{formatNumber(r.sent)}</td>
                  <td data-label={t('sos.delivery.read')}>{formatNumber(r.read)}</td>
                  <td data-label={t('sos.delivery.recipients')}>{formatNumber(r.recipients)}</td>
                  <td data-label={t('sos.delivery.medianRead')}>{r.medianReadMinutes !== null ? t('sos.board.kpi.medianValue', { n: formatNumber(r.medianReadMinutes) }) : '–'}</td>
                  <td data-label={t('sos.delivery.oldestUnread')}>{r.oldestUnread ? formatDateTime(r.oldestUnread) : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Field home card: how many SOS wait for a responder (needs a connection; quiet when offline). */
export function FieldSosHomeCard() {
  const { t } = useTranslation();
  const data = useApiData((signal) => sosApi.list('unassigned', undefined, signal), []);
  const n = data.data?.emergencies.length ?? 0;
  return (
    <Link to="/field/sos" className={`sos-home-card${n > 0 ? ' has-waiting' : ''}`}>
      <span className="sos-home-icon" aria-hidden>
        <Siren size={24} />
      </span>
      <span className="sos-home-text">
        <strong>{t('sos.field.homeTitle')}</strong>
        <span className="small">{t('sos.field.homeSub')}</span>
      </span>
      {n > 0 && <span className="badge-count">{t('sos.field.waitingCount', { n: formatNumber(n) })}</span>}
    </Link>
  );
}
