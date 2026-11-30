import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams, useSearchParams } from 'react-router';
import { ArrowLeft, ArrowRight, Ban, BadgeCheck, CircleX, HandCoins, LockKeyhole, Printer, RotateCcw } from 'lucide-react';
import { normalisePhone } from '@relief/shared';
import { ApiError, api } from '../api/client';
import { formatDateTime, formatNumber, formatTaka } from '../i18n';
import { RecentDonations, useDonorName, useFundSummary, type DonationReceipt } from '../ui/fund';
import { Brand, ErrorState, LangSwitch, Loading, Notice, SelectField, TextField, ThemeToggle, issuesOf, useApiData, useErrorText, useIssueText } from '../ui/kit';

/**
 * Relief fund: a public donation form that hands the donor to SSLCommerz's hosted checkout
 * (bKash, Nagad, Rocket, cards). Card numbers, wallet PINs and OTPs are entered on SSLCommerz's page
 * and never reach Dishari. SSLCommerz returns the donor to /api/payment/*, which validates the payment
 * and redirects to /donate/receipt/:id.
 */
const PRESETS = [500, 1000, 2500, 5000];
const MIN = 10;
const MAX = 1_000_000;
/** While a returned payment is still being confirmed (IPN pending), the receipt re-checks this often. */
const POLL_MS = 3000;
const POLL_TRIES = 10;

interface Campaign {
  id: string;
  name: string;
  startDate: string;
}

/** Bangla digits and grouping commas to a plain integer string. */
function toAsciiDigits(input: string): string {
  return input.replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6)).replace(/[,\s৳]/g, '');
}

function DonateShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="donate-page">
      <a className="skip-link" href="#main">
        {t('app.skip')}
      </a>
      <header className="donate-top no-print">
        <Link to="/" className="brand brand-link">
          <Brand size={40} />
        </Link>
        <div className="public-tools">
          <LangSwitch />
          <ThemeToggle />
        </div>
      </header>
      <main id="main" className="donate-main">
        {children}
      </main>
    </div>
  );
}

// ---------- /donate ----------
export function DonatePage() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const errorText = useErrorText();
  const issueText = useIssueText();
  const campaigns = useApiData((s) => api.get<{ campaigns: Campaign[]; gateway: { live: boolean } | null }>('/api/donations/campaigns', s), []);
  const fund = useFundSummary();

  const start = Number(params.get('amount')) || 1000;
  const [operationId, setOperationId] = useState<string | null>(params.get('op'));
  const [preset, setPreset] = useState<number | null>(PRESETS.includes(start) ? start : null);
  const [custom, setCustom] = useState(PRESETS.includes(start) ? '' : String(start));
  const [anonymous, setAnonymous] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Synchronous guard: a double click or Enter+click must never start two checkouts.
  const inFlight = useRef(false);

  // Coming back from the gateway with the browser's Back button restores this page from the
  // back/forward cache, still busy and with an old fund total; make the form usable again and
  // fetch the fund afresh so a donation that just settled shows in "Recent donations".
  const reloadFund = fund.reload;
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      inFlight.current = false;
      setBusy(false);
      reloadFund();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [reloadFund]);

  const list = campaigns.data?.campaigns ?? [];
  // Default to the Feni flood appeal when it is running, otherwise the newest active operation.
  const chosen = operationId ?? (list.find((c) => /feni/i.test(c.name)) ?? list[0])?.id ?? '';
  const amount = preset ?? (custom ? Number(toAsciiDigits(custom)) : NaN);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (inFlight.current) return;
    setError(null);
    const next: Record<string, string | undefined> = {};
    if (!Number.isInteger(amount)) next.amount = t('validation.amount_whole');
    else if (amount < MIN) next.amount = t('validation.amount_min');
    else if (amount > MAX) next.amount = t('validation.amount_max');
    if (!anonymous && !name.trim()) next.name = t('errors.donor_name_required');
    if (phone.trim() && !normalisePhone(phone)) next.phone = t('validation.invalid_phone');
    if (email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) next.email = t('errors.invalid_email');
    setErrors(next);
    const first = Object.keys(next)[0];
    if (first) {
      document.querySelector<HTMLInputElement>(`[data-field="${first}"]`)?.focus();
      return;
    }
    inFlight.current = true;
    setBusy(true);
    try {
      const res = await api.post<{ donationId: string; transactionId: string; gatewayUrl: string }>('/api/donations/initiate', {
        operationId: chosen || null,
        amountBdt: amount,
        donorName: anonymous ? null : name.trim(),
        donorPhone: phone.trim() || null,
        donorEmail: email.trim() || null,
        isAnonymous: anonymous,
      });
      // SSLCommerz's hosted checkout (GatewayPageURL). The form stays busy while the browser leaves.
      window.location.assign(res.gatewayUrl);
    } catch (err) {
      const issues = issuesOf(err);
      if (issues.amountBdt) setErrors({ amount: issueText(issues.amountBdt) });
      else setError(errorText(err));
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <DonateShell>
      <div className="donate-hero">
        <p className="eyebrow">
          <HandCoins size={16} aria-hidden />
          {t('donate.eyebrow')}
        </p>
        <h1>{t('donate.title')}</h1>
        <p className="lead">{t('donate.lead')}</p>
      </div>
      <div className="donate-grid">
        <form className="card donate-form" onSubmit={submit} noValidate aria-busy={busy}>
          {error && <Notice tone="error">{error}</Notice>}
          {campaigns.error ? (
            <ErrorState error={campaigns.error} onRetry={campaigns.reload} />
          ) : (
            <SelectField label={t('donate.campaign')} value={chosen} onChange={(e) => setOperationId(e.target.value)} disabled={campaigns.loading}>
              {list.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              <option value="">{t('donate.general')}</option>
            </SelectField>
          )}

          <fieldset className="amount-group">
            <legend>{t('donate.presets')}</legend>
            <div className="amount-pills">
              {PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className="amount-pill"
                  aria-pressed={preset === p}
                  onClick={() => {
                    setPreset(p);
                    setCustom('');
                    setErrors((x) => ({ ...x, amount: undefined }));
                  }}
                >
                  {formatTaka(p)}
                </button>
              ))}
            </div>
            <TextField
              className="amount-custom"
              label={t('donate.custom')}
              help={t('donate.customHelp')}
              inputMode="numeric"
              autoComplete="off"
              data-field="amount"
              placeholder="৳"
              value={custom}
              onChange={(e) => {
                setCustom(e.target.value);
                setPreset(e.target.value ? null : 1000);
              }}
              error={errors.amount}
            />
          </fieldset>

          <h2 className="form-section">{t('donate.you')}</h2>
          <label className="check anon-toggle">
            <input type="checkbox" role="switch" checked={anonymous} onChange={(e) => setAnonymous(e.target.checked)} />
            <span className="check-text">
              <strong>{t('donate.anonymous')}</strong>
              <span className="muted small">{t('donate.anonymousHelp')}</span>
            </span>
          </label>
          {!anonymous && (
            <TextField label={t('donate.name')} autoComplete="name" data-field="name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} error={errors.name} />
          )}
          <div className="field-pair">
            <TextField
              label={t('donate.phone')}
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              data-field="phone"
              placeholder="01XXXXXXXXX"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              error={errors.phone}
            />
            <TextField
              label={t('donate.email')}
              type="email"
              autoComplete="email"
              data-field="email"
              maxLength={120}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              error={errors.email}
            />
          </div>
          <p className="muted small">{t('donate.contactHelp')}</p>

          <div className="donate-total" aria-live="polite">
            <span>{t('donate.amount')}</span>
            <strong>{Number.isInteger(amount) && amount > 0 ? formatTaka(amount) : '৳—'}</strong>
          </div>
          <button type="submit" className="btn btn-donate btn-block btn-lg" disabled={busy} aria-busy={busy || undefined}>
            {busy && <span className="btn-spinner" aria-hidden />}
            {busy ? t('donate.starting') : t('donate.proceed')}
            {!busy && <ArrowRight size={20} aria-hidden />}
          </button>
        </form>

        <aside className="donate-side" aria-labelledby="fund-raised">
          <section className="card fund-hero">
            <p className="eyebrow" id="fund-raised">
              {t('donate.raised')}
            </p>
            {fund.loading && !fund.data ? (
              <Loading rows={2} />
            ) : fund.error ? (
              <ErrorState error={fund.error} onRetry={fund.reload} />
            ) : (
              <>
                <p className="fund-figure">{formatTaka(fund.data?.totalBdt ?? 0)}</p>
                <p className="fund-count">
                  {t('donate.donations', { count: fund.data?.completedCount ?? 0, n: formatNumber(fund.data?.completedCount ?? 0) })}
                </p>
              </>
            )}
          </section>
          <section className="card" aria-labelledby="recent-title">
            <div className="card-head">
              <h2 id="recent-title">{t('donate.recent')}</h2>
            </div>
            {fund.data && <RecentDonations items={fund.data.latest} />}
          </section>
        </aside>
      </div>
      <p className="secure-pill secure-pill-wide">
        <LockKeyhole size={16} aria-hidden />
        <span>{t('donate.secure')}</span>
      </p>
    </DonateShell>
  );
}

// ---------- /donate/receipt/:id (where SSLCommerz's success, fail and cancel returns land) ----------
/** :id is the donation id, or its DSH-… transaction id. */
export function DonationStatusPage() {
  const { t } = useTranslation();
  const { id = '' } = useParams();
  const ref = encodeURIComponent(id);
  const [tries, setTries] = useState(0);
  // First load reads the receipt; each later pass asks the server to re-check the payment with
  // SSLCommerz (POST …/verify), so a payment whose return or IPN went missing still turns Paid.
  const loaded = useApiData(
    (s) => (tries === 0 ? api.get<{ donation: DonationReceipt }>(`/api/donations/${ref}`, s) : api.post<{ donation: DonationReceipt }>(`/api/donations/${ref}/verify`)),
    [ref, tries],
  );
  const [last, setLast] = useState<DonationReceipt | null>(null);
  const donation = loaded.data?.donation ?? last;
  useEffect(() => {
    if (loaded.data?.donation) setLast(loaded.data.donation);
  }, [loaded.data]);
  const pending = donation?.status === 'pending';
  const waiting = pending && tries < POLL_TRIES;

  useEffect(() => {
    if (!waiting || loaded.loading) return;
    const timer = window.setTimeout(() => setTries((n) => n + 1), tries === 0 ? 800 : POLL_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, loaded.loading, tries]);

  let body: ReactNode;
  if (!donation && loaded.error) {
    const missing = loaded.error instanceof ApiError && (loaded.error.code === 'donation_not_found' || loaded.error.code === 'validation_failed');
    body = missing ? (
      <section className="card receipt receipt-bad" aria-labelledby="receipt-title">
        <div className="receipt-head">
          <span className="receipt-icon is-cancelled" aria-hidden>
            <CircleX size={32} />
          </span>
          <div>
            <h1 id="receipt-title">{t('donate.receipt.unknownTitle')}</h1>
            <p className="lead">{t('donate.receipt.unknownText', { ref: id })}</p>
          </div>
        </div>
        <div className="receipt-actions">
          <Link to="/donate" className="btn btn-signal btn-lg">
            <HandCoins size={18} aria-hidden />
            {t('donate.receipt.again')}
          </Link>
        </div>
      </section>
    ) : (
      <ErrorState error={loaded.error} onRetry={loaded.reload} />
    );
  } else if (!donation) body = <Loading rows={6} />;
  else body = <Receipt donation={donation} waiting={waiting} />;
  return <DonateShell>{body}</DonateShell>;
}

function Receipt({ donation: d, waiting }: { donation: DonationReceipt; waiting: boolean }) {
  const { t } = useTranslation();
  const donor = useDonorName();
  const retry = `/donate?amount=${d.amountBdt}${d.operationId ? `&op=${d.operationId}` : ''}`;
  const method = d.paymentMethod ? t(`donate.methods.${d.paymentMethod}`) : (d.paymentChannel ?? '—');

  if (d.status !== 'completed') {
    const failed = d.status === 'failed';
    const pending = d.status === 'pending';
    const title = pending ? t('donate.receipt.pendingTitle') : failed ? t('donate.receipt.failedTitle') : t('donate.receipt.cancelledTitle');
    const text = pending
      ? waiting
        ? t('donate.receipt.pendingText')
        : t('donate.receipt.pendingStill')
      : failed
        ? t('donate.receipt.failedText')
        : t('donate.receipt.cancelledText');
    return (
      <section className="card receipt receipt-bad" aria-labelledby="receipt-title" aria-busy={waiting}>
        <div className="receipt-head">
          {pending ? (
            <span className="receipt-icon is-pending" aria-hidden>
              {waiting ? <span className="spinner" /> : <LockKeyhole size={32} />}
            </span>
          ) : (
            <span className={`receipt-icon ${failed ? 'is-failed' : 'is-cancelled'}`} aria-hidden>
              {failed ? <CircleX size={32} /> : <Ban size={32} />}
            </span>
          )}
          <div>
            <h1 id="receipt-title">{title}</h1>
            <p className="lead" role="status">
              {text}
            </p>
          </div>
        </div>
        <dl className="receipt-list">
          <div>
            <dt>{t('donate.receipt.txn')}</dt>
            <dd>
              <code>{d.transactionId}</code>
            </dd>
          </div>
          <div>
            <dt>{t('donate.receipt.amount')}</dt>
            <dd>{formatTaka(d.amountBdt)}</dd>
          </div>
          <div>
            <dt>{t('donate.receipt.status')}</dt>
            <dd>{t(`donate.statuses.${d.status}`)}</dd>
          </div>
        </dl>
        {!waiting && (
          <div className="receipt-actions">
            <Link to={retry} className="btn btn-signal btn-lg">
              <RotateCcw size={18} aria-hidden />
              {t('donate.receipt.retry')}
            </Link>
            <Link to="/" className="btn btn-ghost btn-lg">
              <ArrowLeft size={18} aria-hidden />
              {t('donate.receipt.home')}
            </Link>
          </div>
        )}
      </section>
    );
  }

  return (
    <article className="card receipt" aria-labelledby="receipt-title">
      <div className="receipt-head">
        <span className="receipt-icon is-ok" aria-hidden>
          <BadgeCheck size={32} />
        </span>
        <div>
          <p className="eyebrow">{t('donate.statuses.completed')}</p>
          <h1 id="receipt-title">{t('donate.receipt.title')}</h1>
          <p className="lead">{t('donate.receipt.thanks')}</p>
        </div>
        <img className="receipt-logo" src="/icon.svg" alt="" width={48} height={48} />
      </div>
      <p className="receipt-amount">{formatTaka(d.amountBdt)}</p>
      <dl className="receipt-list">
        <div>
          <dt>{t('donate.receipt.txn')}</dt>
          <dd>
            <code>{d.transactionId}</code>
          </dd>
        </div>
        <div>
          <dt>{t('donate.receipt.date')}</dt>
          <dd>{formatDateTime(d.completedAt ?? d.createdAt)}</dd>
        </div>
        <div>
          <dt>{t('donate.receipt.amount')}</dt>
          <dd>{formatTaka(d.amountBdt)}</dd>
        </div>
        <div>
          <dt>{t('donate.receipt.method')}</dt>
          <dd>{method}</dd>
        </div>
        <div>
          <dt>{t('donate.receipt.operation')}</dt>
          <dd>{d.operationName ?? t('donate.general')}</dd>
        </div>
        <div>
          <dt>{t('donate.receipt.donor')}</dt>
          <dd>{donor(d)}</dd>
        </div>
      </dl>
      <p className="receipt-note">{t('donate.receipt.note')}</p>
      <div className="receipt-actions no-print">
        <button type="button" className="btn btn-primary btn-lg" onClick={() => window.print()}>
          <Printer size={18} aria-hidden />
          {t('donate.receipt.print')}
        </button>
        <Link to="/donate" className="btn btn-secondary btn-lg">
          <HandCoins size={18} aria-hidden />
          {t('donate.receipt.again')}
        </Link>
        <Link to="/" className="btn btn-ghost btn-lg">
          {t('donate.receipt.home')}
        </Link>
      </div>
    </article>
  );
}
