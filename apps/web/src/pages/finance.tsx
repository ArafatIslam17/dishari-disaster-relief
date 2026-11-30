import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { ArrowDownToLine, Banknote, CircleCheck, Clock, Download, Landmark, Lock, Plus, RefreshCw, ShieldCheck, Smartphone, Undo2, Wallet, X } from 'lucide-react';
import { api, downloadFile } from '../api/client';
import { useSession } from '../auth/session';
import { formatDate, formatDateTime, formatNumber, formatPaisa } from '../i18n';
import { useOperation } from '../layouts';
import { Empty, ErrorState, Loading, Notice, PageHead, Segmented, SelectField, StatusTag, TextField, issuesOf, useApiData, useErrorText, useToast } from '../ui/kit';
import { Select } from '../ui/select';

/**
 * Relief fund financial management (/app/finance). Every figure comes from the server's ledger
 * (api/src/routes/finance.ts); this page never computes a balance or decides a permission itself:
 * it shows what `overview.can` allows, and the API enforces the same rules again.
 * Money is integer paisa end to end and is only formatted for display (formatPaisa).
 */
type Balances = Record<'receivedPaisa' | 'unsettledPaisa' | 'availablePaisa' | 'reservedPaisa' | 'withdrawnPaisa' | 'refundedPaisa' | 'reversedPaisa' | 'feesPaisa' | 'settledPaisa', number>;
type RailState = 'not_configured' | 'sandbox_only' | 'production_enabled';
interface RailInfo {
  rail: 'bank' | 'bkash' | 'nagad' | 'rocket';
  provider: string | null;
  state: RailState;
}
interface Overview {
  scope: string;
  balances: Balances;
  payments: { completed: number; pending: number; pendingPaisa: number; failed: number; failedPaisa: number; refunded: number; reversed: number };
  pendingWithdrawals: number;
  policy: { approvalThresholdPaisa: number; maxWithdrawalPaisa: number };
  gateway: { live: boolean } | null;
  rails: RailInfo[];
  can: { viewPayouts: boolean; requestWithdrawal: boolean; approve: boolean; manageDestinations: boolean; verifyDestinations: boolean; recordSettlement: boolean; reconcile: boolean };
}
interface Txn {
  id: string;
  transactionId: string;
  valId: string | null;
  bankTranId: string | null;
  donorName: string | null;
  isAnonymous: boolean;
  amountPaisa: number;
  paymentMethod: string | null;
  paymentChannel: string | null;
  status: string;
  settlement: 'settled' | 'unsettled' | 'not_applicable';
  operationName: string | null;
  createdAt: string;
  completedAt: string | null;
  settledAt: string | null;
  reversedAt: string | null;
  reversalRef: string | null;
}
interface Destination {
  id: string;
  kind: 'own_bank' | 'other_bank' | 'mfs';
  label: string;
  accountHolder: string;
  accountMasked: string;
  bankName: string | null;
  branch: string | null;
  routingNumber: string | null;
  mfsProvider: string | null;
  rail: RailInfo['rail'];
  railState: RailState;
  verificationStatus: 'unverified' | 'verified' | 'rejected';
  status: 'active' | 'disabled';
  createdBy: string;
  createdAt: string;
}
interface Person {
  id: string;
  name: string | null;
}
interface Withdrawal {
  id: string;
  amountPaisa: number;
  feePaisa: number;
  purpose: string;
  referenceNote: string | null;
  status: string;
  requiresApproval: boolean;
  destination: { id: string; label: string; kind: string; accountHolder: string; accountMasked: string; bankName: string | null; mfsProvider: string | null } | null;
  createdBy: Person | null;
  approvedBy: Person | null;
  approvedAt: string | null;
  rejectedBy: Person | null;
  rejectionReason: string | null;
  executedBy: Person | null;
  provider: string | null;
  providerMode: 'sandbox' | 'live' | null;
  providerRef: string | null;
  failureReason: string | null;
  confirmedAt: string | null;
  createdAt: string;
  events?: { from: string | null; to: string; note: string | null; at: string }[];
  attempts?: { provider: string; mode: string; action: string; outcome: string; providerRef: string | null; at: string }[];
}

type Tab = 'transactions' | 'withdrawals' | 'destinations' | 'settlements';
const TAKA = /^(\d{1,10})(?:\.(\d{1,2}))?$/;

/** "1,250.5" (or Bangla digits) → 125050 paisa, by string arithmetic only, never a float. */
export function takaToPaisa(input: string): number | null {
  const m = TAKA.exec(input.replace(/[,\s৳]/g, '').replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6)));
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// ---------- a modal sheet on the native <dialog> (the browser traps focus and handles Esc) ----------
function Sheet({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => opener?.focus();
  }, []);
  return (
    <dialog ref={ref} className={`sheet${wide ? ' sheet-wide' : ''}`} aria-labelledby="sheet-title" onCancel={onClose}>
      <header className="sheet-head">
        <h2 id="sheet-title">{title}</h2>
        <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose}>
          <X size={20} aria-hidden />
        </button>
      </header>
      <div className="sheet-body">{children}</div>
    </dialog>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="fin-detail">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

// ---------- page ----------
export function FinancePage() {
  const { t } = useTranslation();
  const { role } = useSession();
  const { current } = useOperation();
  const [params, setParams] = useSearchParams();
  const isSys = role === 'SYSTEM_ADMINISTRATOR';
  // Observers (and anyone else outside the finance roles) see the public fund summary only.
  const allowed = role === 'SYSTEM_ADMINISTRATOR' || role === 'OPERATION_ADMINISTRATOR' || role === 'GROUP_COORDINATOR';
  const sysScope = (params.get('fund') as 'all' | 'general' | 'operation' | null) ?? 'all';
  const scope = !allowed ? null : isSys ? (sysScope === 'operation' ? (current?.id ?? 'all') : sysScope) : (current?.id ?? null);
  const overview = useApiData((s) => (scope ? api.get<Overview>(`/api/finance/overview?scope=${scope}`, s) : Promise.resolve(null)), [scope]);
  const o = overview.data ?? null;
  const tabs: { value: Tab; label: string }[] = [{ value: 'transactions', label: t('finance.tabs.transactions') }];
  if (o?.can.viewPayouts) {
    tabs.push(
      { value: 'withdrawals', label: t('finance.tabs.withdrawals') },
      { value: 'destinations', label: t('finance.tabs.destinations') },
      { value: 'settlements', label: t('finance.tabs.settlements') },
    );
  }
  const requested = (params.get('tab') as Tab | null) ?? 'transactions';
  const tab = tabs.some((x) => x.value === requested) ? requested : 'transactions';
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value === null) next.delete(key);
    else next.set(key, value);
    next.delete('page');
    setParams(next, { replace: true });
  };

  if (!allowed) {
    return (
      <>
        <PageHead title={t('finance.title')} />
        <Empty title={t('finance.notAllowed')} mark="no_records" />
      </>
    );
  }

  return (
    <>
      <PageHead title={t('finance.title')} lead={t(role === 'GROUP_COORDINATOR' ? 'finance.leadReadOnly' : 'finance.lead')} />
      {isSys && (
        <div className="fin-scope">
          <Segmented
            label={t('finance.scope')}
            value={sysScope}
            onChange={(v) => setParam('fund', v === 'all' ? null : v)}
            options={[
              { value: 'all' as const, label: t('finance.scopeAll') },
              { value: 'general' as const, label: t('finance.scopeGeneral') },
              ...(current ? [{ value: 'operation' as const, label: current.name }] : []),
            ]}
          />
        </div>
      )}
      {!scope && <Empty title={t('finance.noOperation')} mark="no_records" />}
      {overview.error ? <ErrorState error={overview.error} onRetry={overview.reload} /> : null}
      {scope && !o && overview.loading && <Loading rows={4} />}
      {o && scope && (
        <>
          <OverviewCards o={o} />
          {o.can.viewPayouts && <RailStrip rails={o.rails} gatewayLive={o.gateway?.live ?? null} />}
          <div className="fin-tabs">
            <Segmented label={t('finance.sections')} value={tab} onChange={(v) => setParam('tab', v === 'transactions' ? null : v)} options={tabs} />
          </div>
          {tab === 'transactions' && <TransactionsPanel scope={scope} o={o} onChanged={overview.reload} />}
          {tab === 'withdrawals' && <WithdrawalsPanel scope={scope} o={o} onChanged={overview.reload} />}
          {tab === 'destinations' && <DestinationsPanel scope={scope} o={o} />}
          {tab === 'settlements' && <SettlementsPanel scope={scope} />}
        </>
      )}
    </>
  );
}

function OverviewCards({ o }: { o: Overview }) {
  const { t } = useTranslation();
  const b = o.balances;
  const cards: { key: string; label: string; value: number; foot: string; icon: ReactNode; tone: string }[] = [
    {
      key: 'received',
      label: t('finance.kpi.received'),
      value: b.receivedPaisa,
      foot: t('finance.kpi.receivedFoot', { n: formatNumber(o.payments.completed + o.payments.refunded + o.payments.reversed) }),
      icon: <ArrowDownToLine size={20} />,
      tone: 'navy',
    },
    { key: 'unsettled', label: t('finance.kpi.unsettled'), value: b.unsettledPaisa, foot: t('finance.kpi.unsettledFoot'), icon: <Clock size={20} />, tone: 'gold' },
    { key: 'available', label: t('finance.kpi.available'), value: b.availablePaisa, foot: t('finance.kpi.availableFoot'), icon: <Wallet size={20} />, tone: 'teal' },
    { key: 'reserved', label: t('finance.kpi.reserved'), value: b.reservedPaisa, foot: t('finance.kpi.reservedFoot', { n: formatNumber(o.pendingWithdrawals) }), icon: <Lock size={20} />, tone: 'sky' },
    { key: 'withdrawn', label: t('finance.kpi.withdrawn'), value: b.withdrawnPaisa, foot: t('finance.kpi.withdrawnFoot'), icon: <Banknote size={20} />, tone: 'navy' },
    {
      key: 'returned',
      label: t('finance.kpi.returned'),
      value: b.refundedPaisa + b.reversedPaisa,
      foot: t('finance.kpi.returnedFoot', { n: formatNumber(o.payments.refunded + o.payments.reversed) }),
      icon: <Undo2 size={20} />,
      tone: 'gold',
    },
  ];
  return (
    <>
      <section className="kpi-grid fin-kpis" aria-label={t('finance.summary')}>
        {cards.map((c) => (
          <article key={c.key} className="kpi">
            <div className="kpi-head">
              <h2 className="kpi-label">{c.label}</h2>
              <span className={`kpi-icon tone-tile-${c.tone}`} aria-hidden>
                {c.icon}
              </span>
            </div>
            <p className="kpi-figure fin-figure">{formatPaisa(c.value)}</p>
            <p className="kpi-foot">{c.foot}</p>
          </article>
        ))}
      </section>
      <p className="fin-payments muted small">
        {t('finance.paymentsLine', {
          pending: formatNumber(o.payments.pending),
          pendingAmount: formatPaisa(o.payments.pendingPaisa),
          failed: formatNumber(o.payments.failed),
          failedAmount: formatPaisa(o.payments.failedPaisa),
        })}
      </p>
    </>
  );
}

const RAIL_ICON = { bank: Landmark, bkash: Smartphone, nagad: Smartphone, rocket: Smartphone } as const;

function RailStrip({ rails, gatewayLive }: { rails: RailInfo[]; gatewayLive: boolean | null }) {
  const { t } = useTranslation();
  return (
    <section className="card fin-rails" aria-labelledby="rails-title">
      <div className="card-head">
        <div>
          <h2 id="rails-title">{t('finance.rails.title')}</h2>
          <p className="card-sub">{t('finance.rails.sub')}</p>
        </div>
        {gatewayLive !== null && <StatusTag status={gatewayLive ? 'production_enabled' : 'sandbox_only'} label={t(gatewayLive ? 'finance.rails.gatewayLive' : 'finance.rails.gatewaySandbox')} />}
      </div>
      <ul className="fin-rail-list">
        {rails.map((r) => {
          const Icon = RAIL_ICON[r.rail];
          return (
            <li key={r.rail}>
              <Icon size={18} aria-hidden />
              <span className="grow">{t(`finance.rail.${r.rail}`)}</span>
              <StatusTag status={r.state} label={t(`finance.railState.${r.state}`)} />
            </li>
          );
        })}
      </ul>
      {rails.some((r) => r.state === 'sandbox_only') && <p className="muted small">{t('finance.rails.sandboxNote')}</p>}
    </section>
  );
}

// ---------- incoming transactions ----------
const PAGE_SIZE = 20;
const FILTER_KEYS = ['q', 'status', 'settlement', 'channel', 'from', 'to', 'sort', 'order'] as const;

function TransactionsPanel({ scope, o, onChanged }: { scope: string; o: Overview; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState(params.get('q') ?? '');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [settling, setSettling] = useState(false);
  const filter = (k: (typeof FILTER_KEYS)[number]) => params.get(k) ?? '';
  const sort = filter('sort') || 'date';
  const order = filter('order') || 'desc';
  const page = Math.max(1, Number(params.get('page') ?? 1) || 1);
  const qs = new URLSearchParams({ scope, page: String(page), pageSize: String(PAGE_SIZE) });
  for (const k of FILTER_KEYS) if (filter(k)) qs.set(k, filter(k));
  const query = qs.toString();
  const list = useApiData((s) => api.get<{ transactions: Txn[]; total: number; totalPaisa: number }>(`/api/finance/transactions?${query}`, s), [query]);
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE));
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next, { replace: true });
  };
  const canSettle = o.can.recordSettlement;
  const rows = list.data?.transactions ?? [];
  const settleable = rows.filter((r) => r.status === 'completed' && r.settlement === 'unsettled');
  const selectedRows = rows.filter((r) => selected.has(r.id));
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };
  const exportCsv = async () => {
    const csv = new URLSearchParams(qs);
    csv.delete('page');
    csv.delete('pageSize');
    try {
      await downloadFile(`/api/finance/transactions.csv?${csv.toString()}`);
      toast(t('finance.exported'));
    } catch (err) {
      toast(errorText(err), 'error');
    }
  };
  const sortBy = (key: 'date' | 'amount' | 'status') => {
    const next = new URLSearchParams(params);
    next.set('sort', key);
    next.set('order', sort === key && order === 'desc' ? 'asc' : 'desc');
    next.delete('page');
    setParams(next, { replace: true });
  };
  const sortState = (key: string) => (sort === key ? (order === 'asc' ? 'ascending' : 'descending') : 'none');
  const hasFilters = ['q', 'status', 'settlement', 'channel', 'from', 'to'].some((k) => params.get(k));

  return (
    <section aria-labelledby="txn-title">
      <h2 id="txn-title" className="visually-hidden">
        {t('finance.tabs.transactions')}
      </h2>
      <form
        className="panel fin-filters"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          set('q', draft.trim());
        }}
      >
        <div className="form-grid">
          <TextField label={t('finance.filters.search')} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={t('finance.filters.searchHint')} autoComplete="off" spellCheck={false} />
          <SelectField label={t('common.status')} value={filter('status')} onChange={(e) => set('status', e.target.value)}>
            <option value="">{t('finance.filters.any')}</option>
            {['completed', 'pending', 'failed', 'cancelled', 'refunded', 'reversed'].map((s) => (
              <option key={s} value={s}>
                {t(`statuses.${s}`)}
              </option>
            ))}
          </SelectField>
          <SelectField label={t('finance.filters.settlement')} value={filter('settlement')} onChange={(e) => set('settlement', e.target.value)}>
            <option value="">{t('finance.filters.any')}</option>
            <option value="settled">{t('statuses.settled')}</option>
            <option value="unsettled">{t('statuses.unsettled')}</option>
          </SelectField>
          <SelectField label={t('finance.filters.channel')} value={filter('channel')} onChange={(e) => set('channel', e.target.value)}>
            <option value="">{t('finance.filters.any')}</option>
            {['bkash', 'nagad', 'rocket', 'visa', 'mastercard', 'other'].map((c) => (
              <option key={c} value={c}>
                {t(`finance.channel.${c}`)}
              </option>
            ))}
          </SelectField>
          <TextField label={t('audit.from')} type="date" value={filter('from')} onChange={(e) => set('from', e.target.value)} />
          <TextField label={t('audit.to')} type="date" value={filter('to')} onChange={(e) => set('to', e.target.value)} />
        </div>
        <div className="row">
          <button type="submit" className="btn btn-primary">
            {t('common.search')}
          </button>
          {hasFilters && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setDraft('');
                const next = new URLSearchParams();
                for (const k of ['tab', 'fund', 'sort', 'order']) {
                  const v = params.get(k);
                  if (v) next.set(k, v);
                }
                setParams(next, { replace: true });
              }}
            >
              {t('common.clear')}
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="btn btn-secondary" onClick={() => void exportCsv()}>
            <Download size={18} aria-hidden />
            {t('finance.exportCsv')}
          </button>
        </div>
      </form>

      {canSettle && settleable.length > 0 && (
        <div className="fin-bulk" role="region" aria-label={t('finance.settle.title')}>
          <span>{t('finance.settle.selected', { n: formatNumber(selectedRows.length), amount: formatPaisa(selectedRows.reduce((sum, r) => sum + r.amountPaisa, 0)) })}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelected(new Set(settleable.map((r) => r.id)))}>
            {t('finance.settle.selectAll')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={selectedRows.length === 0 || scope === 'all'} onClick={() => setSettling(true)}>
            <CircleCheck size={16} aria-hidden />
            {t('finance.settle.record')}
          </button>
          {scope === 'all' && <span className="muted small">{t('finance.settle.pickFund')}</span>}
        </div>
      )}

      {list.loading && !list.data && <Loading rows={6} />}
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {list.data && rows.length === 0 && <Empty title={t(hasFilters ? 'finance.noMatches' : 'finance.noTransactions')} mark="no_records" />}
      {rows.length > 0 && (
        <>
          <div className="table-wrap stack-table" tabIndex={0} role="region" aria-label={t('finance.tabs.transactions')}>
            <table>
              <caption className="visually-hidden">{t('finance.tabs.transactions')}</caption>
              <thead>
                <tr>
                  {canSettle && (
                    <th scope="col">
                      <span className="visually-hidden">{t('finance.settle.select')}</span>
                    </th>
                  )}
                  <th scope="col" aria-sort={sortState('date')}>
                    <button type="button" className="th-sort" onClick={() => sortBy('date')}>
                      {t('finance.cols.date')}
                    </button>
                  </th>
                  <th scope="col">{t('finance.cols.reference')}</th>
                  <th scope="col">{t('finance.cols.donor')}</th>
                  <th scope="col">{t('finance.cols.channel')}</th>
                  <th scope="col" aria-sort={sortState('amount')} className="num">
                    <button type="button" className="th-sort" onClick={() => sortBy('amount')}>
                      {t('finance.cols.amount')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={sortState('status')}>
                    <button type="button" className="th-sort" onClick={() => sortBy('status')}>
                      {t('common.status')}
                    </button>
                  </th>
                  <th scope="col">{t('finance.cols.settlement')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    {canSettle && (
                      <td data-label={t('finance.settle.select')}>
                        {r.status === 'completed' && r.settlement === 'unsettled' ? (
                          <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={t('finance.settle.selectOne', { ref: r.transactionId })} />
                        ) : null}
                      </td>
                    )}
                    <td className="stack-head nowrap">{formatDateTime(r.createdAt)}</td>
                    <td data-label={t('finance.cols.reference')}>
                      <button type="button" className="link-button mono" onClick={() => setOpen(r.id)}>
                        {r.transactionId}
                      </button>
                    </td>
                    <td data-label={t('finance.cols.donor')}>{r.donorName ?? t('common.anonymous')}</td>
                    <td data-label={t('finance.cols.channel')}>{r.paymentMethod ? t(`finance.channel.${r.paymentMethod}`) : (r.paymentChannel ?? '—')}</td>
                    <td data-label={t('finance.cols.amount')} className="num tabular">
                      {formatPaisa(r.amountPaisa)}
                    </td>
                    <td data-label={t('common.status')}>
                      <StatusTag status={r.status} />
                    </td>
                    <td data-label={t('finance.cols.settlement')}>{r.settlement === 'not_applicable' ? '—' : <StatusTag status={r.settlement} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <nav className="pager" aria-label={t('finance.pagination')}>
            <span className="muted small">
              {t('finance.pageOf', { page: formatNumber(page), pages: formatNumber(pages), total: formatNumber(list.data?.total ?? 0), amount: formatPaisa((list.data?.totalPaisa ?? 0)) })}
            </span>
            <button type="button" className="btn btn-secondary btn-sm" disabled={page <= 1} onClick={() => set('page', String(page - 1))}>
              {t('finance.prev')}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={page >= pages} onClick={() => set('page', String(page + 1))}>
              {t('finance.next')}
            </button>
          </nav>
        </>
      )}
      {open && (
        <TxnDetail
          id={open}
          canReverse={o.can.reconcile}
          onClose={() => setOpen(null)}
          onChanged={() => {
            list.reload();
            onChanged();
          }}
        />
      )}
      {settling && (
        <SettlementSheet
          scope={scope}
          rows={selectedRows}
          onClose={() => setSettling(false)}
          onDone={() => {
            setSettling(false);
            setSelected(new Set());
            list.reload();
            onChanged();
          }}
        />
      )}
    </section>
  );
}

function SettlementSheet({ scope, rows, onClose, onDone }: { scope: string; rows: Txn[]; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const [reference, setReference] = useState('');
  const [settledOn, setSettledOn] = useState(() => new Date().toISOString().slice(0, 10));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const total = rows.reduce((s, r) => s + r.amountPaisa, 0);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (reference.trim().length < 3) {
      setError(t('finance.settle.referenceRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/finance/settlements', { scope, reference: reference.trim(), settledOn, donationIds: rows.map((r) => r.id) });
      toast(t('finance.settle.done', { n: formatNumber(rows.length) }));
      onDone();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Sheet title={t('finance.settle.title')} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <p>{t('finance.settle.intro', { n: formatNumber(rows.length), amount: formatPaisa(total) })}</p>
        {error && <Notice tone="error">{error}</Notice>}
        <TextField label={t('finance.settle.reference')} help={t('finance.settle.referenceHelp')} value={reference} onChange={(e) => setReference(e.target.value)} maxLength={80} required />
        <TextField label={t('finance.settle.date')} type="date" value={settledOn} onChange={(e) => setSettledOn(e.target.value)} required />
        <div className="form-actions form-actions-end">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy} aria-busy={busy || undefined}>
            {busy && <span className="btn-spinner" aria-hidden />}
            {t('finance.settle.record')}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

interface LedgerLine {
  kind: string;
  at: string;
  account: string;
  amountPaisa: number;
  ref: string | null;
}

function TxnDetail({ id, canReverse, onClose, onChanged }: { id: string; canReverse: boolean; onClose: () => void; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const detail = useApiData((s) => api.get<{ transaction: Txn; ledger: LedgerLine[] }>(`/api/finance/transactions/${id}`, s), [id]);
  const [kind, setKind] = useState<'refund' | 'chargeback'>('refund');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const x = detail.data?.transaction;
  const reverse = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || reference.trim().length < 3) return;
    setBusy(true);
    try {
      await api.post(`/api/finance/donations/${id}/reversal`, { kind, reference: reference.trim() });
      toast(t('finance.reversal.done'));
      detail.reload();
      onChanged();
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={t('finance.txn.title')} onClose={onClose} wide>
      {detail.loading && !x && <Loading rows={4} />}
      {detail.error ? <ErrorState error={detail.error} onRetry={detail.reload} /> : null}
      {x && (
        <>
          <dl className="fin-details">
            <Detail label={t('finance.cols.reference')}>
              <span className="mono">{x.transactionId}</span>
            </Detail>
            <Detail label={t('finance.cols.amount')}>{formatPaisa(x.amountPaisa)}</Detail>
            <Detail label={t('common.status')}>
              <StatusTag status={x.status} />
            </Detail>
            <Detail label={t('finance.cols.settlement')}>{x.settlement === 'not_applicable' ? '—' : <StatusTag status={x.settlement} />}</Detail>
            <Detail label={t('finance.cols.donor')}>{x.donorName ?? t('common.anonymous')}</Detail>
            <Detail label={t('finance.cols.channel')}>{x.paymentMethod ? t(`finance.channel.${x.paymentMethod}`) : (x.paymentChannel ?? '—')}</Detail>
            <Detail label={t('finance.txn.fund')}>{x.operationName ?? t('donate.general')}</Detail>
            <Detail label={t('finance.cols.date')}>{formatDateTime(x.createdAt)}</Detail>
            {x.completedAt && <Detail label={t('finance.txn.verifiedAt')}>{formatDateTime(x.completedAt)}</Detail>}
            {x.settledAt && <Detail label={t('finance.txn.settledAt')}>{formatDateTime(x.settledAt)}</Detail>}
            {x.valId && (
              <Detail label={t('finance.txn.valId')}>
                <span className="mono">{x.valId}</span>
              </Detail>
            )}
            {x.bankTranId && (
              <Detail label={t('finance.txn.bankTranId')}>
                <span className="mono">{x.bankTranId}</span>
              </Detail>
            )}
            {x.reversalRef && (
              <Detail label={t('finance.txn.reversalRef')}>
                <span className="mono">{x.reversalRef}</span>
              </Detail>
            )}
          </dl>
          <h3 className="fin-sub">{t('finance.txn.ledger')}</h3>
          {detail.data && detail.data.ledger.length === 0 ? (
            <p className="muted small">{t('finance.txn.noLedger')}</p>
          ) : (
            <div className="table-wrap" tabIndex={0} role="region" aria-label={t('finance.txn.ledger')}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t('common.time')}</th>
                    <th scope="col">{t('finance.txn.entry')}</th>
                    <th scope="col">{t('finance.txn.account')}</th>
                    <th scope="col" className="num">
                      {t('finance.cols.amount')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {detail.data?.ledger.map((l, i) => (
                    <tr key={i}>
                      <td className="nowrap">{formatDateTime(l.at)}</td>
                      <td>{t(`finance.kind.${l.kind}`)}</td>
                      <td>{t(`finance.account.${l.account}`)}</td>
                      <td className="num tabular">{formatPaisa(l.amountPaisa)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {canReverse && x.status === 'completed' && (
            <form className="panel fin-inline-form" onSubmit={(e) => void reverse(e)}>
              <h3 className="fin-sub">{t('finance.reversal.title')}</h3>
              <p className="muted small">{t('finance.reversal.intro')}</p>
              <div className="form-grid">
                <SelectField label={t('finance.reversal.kind')} value={kind} onChange={(e) => setKind(e.target.value === 'chargeback' ? 'chargeback' : 'refund')}>
                  <option value="refund">{t('finance.reversal.refund')}</option>
                  <option value="chargeback">{t('finance.reversal.chargeback')}</option>
                </SelectField>
                <TextField label={t('finance.reversal.reference')} value={reference} onChange={(e) => setReference(e.target.value)} maxLength={80} />
              </div>
              <button type="submit" className="btn btn-danger-solid" disabled={busy || reference.trim().length < 3}>
                {t('finance.reversal.record')}
              </button>
            </form>
          )}
        </>
      )}
    </Sheet>
  );
}

// ---------- payout destinations ----------
function DestinationsPanel({ scope, o }: { scope: string; o: Overview }) {
  const { t } = useTranslation();
  const { user } = useSession();
  const toast = useToast();
  const errorText = useErrorText();
  const list = useApiData((s) => api.get<{ destinations: Destination[] }>(`/api/finance/destinations?scope=${scope}`, s), [scope]);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (d: Destination, path: string, body: unknown, done: string) => {
    if (busy) return;
    setBusy(d.id);
    try {
      await api.post(`/api/finance/destinations/${d.id}/${path}`, body);
      toast(done);
      list.reload();
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      setBusy(null);
    }
  };
  const canAdd = o.can.manageDestinations && scope !== 'all';
  return (
    <section aria-labelledby="dest-title">
      <div className="section-head">
        <h2 id="dest-title">{t('finance.tabs.destinations')}</h2>
        {canAdd && (
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
            <Plus size={18} aria-hidden />
            {t('finance.dest.add')}
          </button>
        )}
      </div>
      <p className="muted small">{t('finance.dest.intro')}</p>
      {list.loading && !list.data && <Loading rows={3} />}
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {list.data && list.data.destinations.length === 0 && <Empty title={t('finance.dest.none')} mark="no_records" />}
      <ul className="fin-cards">
        {list.data?.destinations.map((d) => {
          const mine = d.createdBy === user?.id;
          const Icon = d.kind === 'mfs' ? Smartphone : Landmark;
          return (
            <li key={d.id} className="card fin-dest" data-disabled={d.status === 'disabled' || undefined}>
              <div className="fin-dest-head">
                <span className="kpi-icon tone-tile-navy" aria-hidden>
                  <Icon size={20} />
                </span>
                <div className="grow">
                  <h3>{d.label}</h3>
                  <p className="muted small">{`${t(`finance.dest.kind.${d.kind}`)} · ${d.kind === 'mfs' ? t(`finance.rail.${d.mfsProvider ?? 'bkash'}`) : (d.bankName ?? '')}`}</p>
                </div>
                {d.status === 'disabled' ? <StatusTag status="disabled" /> : <StatusTag status={d.verificationStatus} />}
              </div>
              <dl className="fin-details">
                <Detail label={t('finance.dest.holder')}>{d.accountHolder}</Detail>
                <Detail label={t('finance.dest.account')}>
                  <span className="mono">{d.accountMasked}</span>
                </Detail>
                {d.branch && <Detail label={t('finance.dest.branch')}>{d.branch}</Detail>}
                {d.routingNumber && (
                  <Detail label={t('finance.dest.routing')}>
                    <span className="mono">{d.routingNumber}</span>
                  </Detail>
                )}
                <Detail label={t('finance.dest.rail')}>
                  <StatusTag status={d.railState} label={t(`finance.railState.${d.railState}`)} />
                </Detail>
              </dl>
              {d.status === 'active' && (
                <div className="row">
                  {o.can.verifyDestinations && d.verificationStatus !== 'verified' && !mine && (
                    <>
                      <button type="button" className="btn btn-primary btn-sm" disabled={busy === d.id} onClick={() => void act(d, 'verify', { decision: 'verified' }, t('finance.dest.verified'))}>
                        <ShieldCheck size={16} aria-hidden />
                        {t('finance.dest.verify')}
                      </button>
                      {d.verificationStatus === 'unverified' && (
                        <button type="button" className="btn btn-secondary btn-sm" disabled={busy === d.id} onClick={() => void act(d, 'verify', { decision: 'rejected' }, t('finance.dest.rejected'))}>
                          {t('common.reject')}
                        </button>
                      )}
                    </>
                  )}
                  {d.verificationStatus !== 'verified' && mine && <span className="muted small">{t('finance.dest.awaitingChecker')}</span>}
                  {o.can.manageDestinations && (
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy === d.id} onClick={() => void act(d, 'disable', {}, t('finance.dest.disabled'))}>
                      {t('finance.dest.disable')}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {adding && (
        <DestinationSheet
          scope={scope}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            list.reload();
          }}
        />
      )}
    </section>
  );
}

function DestinationSheet({ scope, onClose, onDone }: { scope: string; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const [form, setForm] = useState({ kind: 'own_bank', label: '', accountHolder: '', accountNumber: '', bankName: '', branch: '', routingNumber: '', accountType: 'current', mfsProvider: 'bkash' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mfs = form.kind === 'mfs';
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next: Record<string, string> = {};
    if (form.label.trim().length < 2) next.label = t('validation.required');
    if (form.accountHolder.trim().length < 2) next.accountHolder = t('validation.required');
    const number = form.accountNumber.replace(/[\s-]/g, '');
    if (mfs ? !/^01[3-9]\d{8}\d?$/.test(number) : !/^[0-9A-Za-z]{6,34}$/.test(number)) next.accountNumber = t(mfs ? 'errors.invalid_wallet_number' : 'errors.invalid_account_number');
    if (!mfs && form.bankName.trim().length < 2) next.bankName = t('validation.required');
    if (!mfs && form.routingNumber && !/^\d{9}$/.test(form.routingNumber)) next.routingNumber = t('finance.dest.routingHelp');
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/finance/destinations', {
        scope,
        kind: form.kind,
        label: form.label.trim(),
        accountHolder: form.accountHolder.trim(),
        accountNumber: number,
        accountType: form.accountType,
        ...(mfs ? { mfsProvider: form.mfsProvider } : { bankName: form.bankName.trim(), branch: form.branch.trim() || null, routingNumber: form.routingNumber || null }),
      });
      toast(t('finance.dest.added'));
      onDone();
    } catch (err) {
      const issues = issuesOf(err);
      if (Object.keys(issues).length) setErrors(Object.fromEntries(Object.keys(issues).map((k) => [k, t('validation.required')])));
      else setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Sheet title={t('finance.dest.add')} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        {error && <Notice tone="error">{error}</Notice>}
        <SelectField label={t('finance.dest.type')} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value, accountType: e.target.value === 'mfs' ? 'personal' : 'current' })}>
          <option value="own_bank">{t('finance.dest.kind.own_bank')}</option>
          <option value="other_bank">{t('finance.dest.kind.other_bank')}</option>
          <option value="mfs">{t('finance.dest.kind.mfs')}</option>
        </SelectField>
        <TextField label={t('finance.dest.label')} value={form.label} onChange={set('label')} error={errors.label} maxLength={80} />
        <TextField label={t('finance.dest.holder')} value={form.accountHolder} onChange={set('accountHolder')} error={errors.accountHolder} maxLength={100} />
        {mfs ? (
          <>
            <SelectField label={t('finance.dest.provider')} value={form.mfsProvider} onChange={set('mfsProvider')}>
              <option value="bkash">{t('finance.rail.bkash')}</option>
              <option value="nagad">{t('finance.rail.nagad')}</option>
              <option value="rocket">{t('finance.rail.rocket')}</option>
            </SelectField>
            <TextField label={t('finance.dest.wallet')} inputMode="numeric" autoComplete="off" value={form.accountNumber} onChange={set('accountNumber')} error={errors.accountNumber} maxLength={14} />
            <SelectField label={t('finance.dest.accountType')} value={form.accountType} onChange={set('accountType')}>
              <option value="personal">{t('finance.dest.types.personal')}</option>
              <option value="agent">{t('finance.dest.types.agent')}</option>
              <option value="merchant">{t('finance.dest.types.merchant')}</option>
            </SelectField>
          </>
        ) : (
          <>
            <TextField label={t('finance.dest.bank')} value={form.bankName} onChange={set('bankName')} error={errors.bankName} maxLength={100} />
            <TextField label={t('finance.dest.branch')} value={form.branch} onChange={set('branch')} maxLength={100} />
            <TextField label={t('finance.dest.accountNumber')} autoComplete="off" value={form.accountNumber} onChange={set('accountNumber')} error={errors.accountNumber} maxLength={40} />
            <TextField
              label={t('finance.dest.routing')}
              help={t('finance.dest.routingHelp')}
              inputMode="numeric"
              value={form.routingNumber}
              onChange={set('routingNumber')}
              error={errors.routingNumber}
              maxLength={9}
            />
            <SelectField label={t('finance.dest.accountType')} value={form.accountType} onChange={set('accountType')}>
              <option value="current">{t('finance.dest.types.current')}</option>
              <option value="savings">{t('finance.dest.types.savings')}</option>
            </SelectField>
          </>
        )}
        <Notice tone="info">{t('finance.dest.checkerNote')}</Notice>
        <div className="form-actions form-actions-end">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy} aria-busy={busy || undefined}>
            {busy && <span className="btn-spinner" aria-hidden />}
            {t('common.save')}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

// ---------- withdrawals ----------
const WITHDRAWAL_STATUSES = ['draft', 'pending_approval', 'approved', 'processing', 'pending_confirmation', 'successful', 'failed', 'rejected', 'cancelled', 'reversed'];

function WithdrawalsPanel({ scope, o, onChanged }: { scope: string; o: Overview; onChanged: () => void }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState('');
  const list = useApiData((s) => api.get<{ withdrawals: Withdrawal[] }>(`/api/finance/withdrawals?scope=${scope}${status ? `&status=${status}` : ''}`, s), [scope, status]);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const changed = () => {
    list.reload();
    onChanged();
  };
  return (
    <section aria-labelledby="wd-title">
      <div className="section-head">
        <h2 id="wd-title">{t('finance.tabs.withdrawals')}</h2>
        <div className="row">
          <Select
            variant="compact"
            className="fin-status-filter"
            aria-label={t('common.status')}
            value={status}
            onChange={setStatus}
            options={[{ value: '', label: t('finance.filters.allStatuses') }, ...WITHDRAWAL_STATUSES.map((s) => ({ value: s, label: t(`statuses.${s}`) }))]}
          />
          {o.can.requestWithdrawal && (
            <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
              <Plus size={18} aria-hidden />
              {t('finance.wd.new')}
            </button>
          )}
        </div>
      </div>
      <p className="muted small">{t('finance.wd.policy', { threshold: formatPaisa(o.policy.approvalThresholdPaisa), max: formatPaisa(o.policy.maxWithdrawalPaisa) })}</p>
      {list.loading && !list.data && <Loading rows={4} />}
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {list.data && list.data.withdrawals.length === 0 && <Empty title={t('finance.wd.none')} mark="no_records" />}
      {list.data && list.data.withdrawals.length > 0 && (
        <div className="table-wrap stack-table" tabIndex={0} role="region" aria-label={t('finance.tabs.withdrawals')}>
          <table>
            <caption className="visually-hidden">{t('finance.tabs.withdrawals')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('finance.cols.date')}</th>
                <th scope="col">{t('finance.wd.destination')}</th>
                <th scope="col">{t('finance.wd.purpose')}</th>
                <th scope="col" className="num">
                  {t('finance.cols.amount')}
                </th>
                <th scope="col">{t('common.status')}</th>
                <th scope="col">{t('finance.wd.requestedBy')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.withdrawals.map((w) => (
                <tr key={w.id}>
                  <td className="stack-head nowrap">
                    <button type="button" className="link-button" onClick={() => setOpen(w.id)}>
                      {formatDateTime(w.createdAt)}
                    </button>
                  </td>
                  <td data-label={t('finance.wd.destination')}>
                    {w.destination ? (
                      <span>
                        {w.destination.label}
                        <span className="cell-sub mono">{w.destination.accountMasked}</span>
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td data-label={t('finance.wd.purpose')}>{w.purpose}</td>
                  <td data-label={t('finance.cols.amount')} className="num tabular">
                    {formatPaisa(w.amountPaisa)}
                  </td>
                  <td data-label={t('common.status')}>
                    <StatusTag status={w.status} />
                    {w.providerMode === 'sandbox' && <span className="cell-sub">{t('finance.wd.sandbox')}</span>}
                  </td>
                  <td data-label={t('finance.wd.requestedBy')}>{w.createdBy?.name ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && (
        <WithdrawalWizard
          scope={scope}
          o={o}
          onClose={() => setCreating(false)}
          onDone={(id) => {
            setCreating(false);
            changed();
            setOpen(id);
          }}
        />
      )}
      {open && <WithdrawalDetail id={open} o={o} onClose={() => setOpen(null)} onChanged={changed} />}
    </section>
  );
}

function WithdrawalWizard({ scope, o, onClose, onDone }: { scope: string; o: Overview; onClose: () => void; onDone: (id: string) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errorText = useErrorText();
  const dests = useApiData((s) => api.get<{ destinations: Destination[] }>(`/api/finance/destinations?scope=${scope}`, s), [scope]);
  const usable = useMemo(() => (dests.data?.destinations ?? []).filter((d) => d.status === 'active' && d.verificationStatus === 'verified'), [dests.data]);
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [form, setForm] = useState({ destinationId: '', amount: '', purpose: '', referenceNote: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per wizard: a retried or double-clicked submit returns the same request, never a second one.
  const [key] = useState(newKey);
  const paisa = takaToPaisa(form.amount);
  const dest = usable.find((d) => d.id === form.destinationId);
  const review = (e: FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!dest) next.destinationId = t('finance.wd.chooseDestination');
    if (paisa === null || paisa <= 0) next.amount = t('finance.wd.amountInvalid');
    else if (paisa > o.balances.availablePaisa) next.amount = t('finance.wd.amountOverAvailable', { available: formatPaisa(o.balances.availablePaisa) });
    else if (paisa > o.policy.maxWithdrawalPaisa) next.amount = t('finance.wd.amountOverMax', { max: formatPaisa(o.policy.maxWithdrawalPaisa) });
    if (form.purpose.trim().length < 3) next.purpose = t('validation.required');
    setErrors(next);
    if (Object.keys(next).length === 0) setStep('confirm');
  };
  const submit = async () => {
    if (busy || paisa === null) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ withdrawal: Withdrawal }>('/api/finance/withdrawals', {
        scope,
        destinationId: form.destinationId,
        amount: `${Math.floor(paisa / 100)}.${String(paisa % 100).padStart(2, '0')}`,
        purpose: form.purpose.trim(),
        referenceNote: form.referenceNote.trim() || null,
        idempotencyKey: key,
      });
      toast(t(r.withdrawal.status === 'pending_approval' ? 'finance.wd.submittedForApproval' : 'finance.wd.submitted'));
      onDone(r.withdrawal.id);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Sheet title={t('finance.wd.new')} onClose={onClose}>
      <ol className="fin-steps" aria-label={t('finance.wd.steps')}>
        <li aria-current={step === 'form' ? 'step' : undefined}>{t('finance.wd.stepDetails')}</li>
        <li aria-current={step === 'confirm' ? 'step' : undefined}>{t('finance.wd.stepConfirm')}</li>
      </ol>
      {error && <Notice tone="error">{error}</Notice>}
      {step === 'form' ? (
        <form onSubmit={review} noValidate>
          <p className="fin-available">
            {t('finance.wd.available')} <strong>{formatPaisa(o.balances.availablePaisa)}</strong>
          </p>
          {dests.data && usable.length === 0 && <Notice tone="warn">{t('finance.wd.noVerified')}</Notice>}
          <SelectField
            label={t('finance.wd.destination')}
            value={form.destinationId}
            loading={dests.loading && !dests.data}
            onChange={(e) => setForm({ ...form, destinationId: e.target.value })}
            error={errors.destinationId}
            placeholder={t('finance.wd.chooseDestination')}
          >
            {usable.map((d) => (
              <option key={d.id} value={d.id}>
                {`${d.label} · ${d.accountMasked}`}
              </option>
            ))}
          </SelectField>
          <TextField
            label={t('finance.wd.amount')}
            help={t('finance.wd.amountHelp')}
            inputMode="decimal"
            autoComplete="off"
            value={form.amount}
            onChange={(e) => setForm({ ...form, amount: e.target.value })}
            error={errors.amount}
            maxLength={16}
          />
          <TextField label={t('finance.wd.purpose')} value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value })} error={errors.purpose} maxLength={200} />
          <TextField label={t('finance.wd.referenceNote')} value={form.referenceNote} onChange={(e) => setForm({ ...form, referenceNote: e.target.value })} maxLength={200} />
          <div className="form-actions form-actions-end">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary">
              {t('finance.wd.review')}
            </button>
          </div>
        </form>
      ) : (
        <div>
          <dl className="fin-details fin-confirm">
            <Detail label={t('finance.wd.amount')}>
              <strong className="fin-confirm-amount">{paisa !== null ? formatPaisa(paisa) : '—'}</strong>
            </Detail>
            <Detail label={t('finance.wd.destination')}>{dest ? `${dest.label} · ${dest.accountHolder} · ${dest.accountMasked}` : '—'}</Detail>
            <Detail label={t('finance.wd.purpose')}>{form.purpose}</Detail>
            {form.referenceNote && <Detail label={t('finance.wd.referenceNote')}>{form.referenceNote}</Detail>}
            <Detail label={t('finance.wd.approval')}>{paisa !== null && paisa >= o.policy.approvalThresholdPaisa ? t('finance.wd.needsApproval') : t('finance.wd.noApproval')}</Detail>
          </dl>
          <Notice tone="info">{t('finance.wd.confirmNote')}</Notice>
          <div className="form-actions form-actions-end">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setStep('form')}>
              {t('common.back')}
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void submit()}>
              {busy && <span className="btn-spinner" aria-hidden />}
              {t('finance.wd.submit')}
            </button>
          </div>
        </div>
      )}
    </Sheet>
  );
}

function WithdrawalDetail({ id, o, onClose, onChanged }: { id: string; o: Overview; onClose: () => void; onChanged: () => void }) {
  const { t } = useTranslation();
  const { user, role } = useSession();
  const toast = useToast();
  const errorText = useErrorText();
  const detail = useApiData((s) => api.get<{ withdrawal: Withdrawal }>(`/api/finance/withdrawals/${id}`, s), [id]);
  const [busy, setBusy] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [recon, setRecon] = useState({ outcome: '', reference: '' });
  const w = detail.data?.withdrawal;
  const mine = w?.createdBy?.id === user?.id;
  const act = async (action: string, body: unknown = {}) => {
    if (busy) return;
    setBusy(action);
    try {
      const r = await api.post<{ withdrawal: Withdrawal; changed?: boolean }>(`/api/finance/withdrawals/${id}/${action}`, body);
      toast(action === 'refresh' && r.changed === false ? t('finance.wd.stillPending') : t(`finance.wd.done.${action}`));
      onChanged();
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      detail.reload();
      setBusy(null);
    }
  };
  const btn = (action: string, label: string, cls = 'btn-secondary') => (
    <button type="button" className={`btn ${cls} btn-sm`} disabled={!!busy} aria-busy={busy === action || undefined} onClick={() => void act(action)}>
      {busy === action && <span className="btn-spinner" aria-hidden />}
      {label}
    </button>
  );
  const reconOutcomes = w?.status === 'successful' ? ['reversed'] : ['successful', 'failed'];
  const outcome = reconOutcomes.includes(recon.outcome) ? recon.outcome : (reconOutcomes[0] ?? 'successful');
  return (
    <Sheet title={t('finance.wd.detail')} onClose={onClose} wide>
      {detail.loading && !w && <Loading rows={4} />}
      {detail.error ? <ErrorState error={detail.error} onRetry={detail.reload} /> : null}
      {w && (
        <>
          <div className="fin-wd-head">
            <p className="fin-confirm-amount">{formatPaisa(w.amountPaisa)}</p>
            <StatusTag status={w.status} />
            {w.providerMode === 'sandbox' && <span className="tag tag-pending">{t('finance.wd.sandbox')}</span>}
          </div>
          {w.status === 'processing' && w.failureReason && <Notice tone="warn">{t('finance.wd.unknownOutcome')}</Notice>}
          {w.status === 'pending_confirmation' && <Notice tone="info">{t('finance.wd.awaitingProvider')}</Notice>}
          <dl className="fin-details">
            <Detail label={t('finance.wd.destination')}>{w.destination ? `${w.destination.label} · ${w.destination.accountHolder} · ${w.destination.accountMasked}` : '—'}</Detail>
            <Detail label={t('finance.wd.purpose')}>{w.purpose}</Detail>
            {w.referenceNote && <Detail label={t('finance.wd.referenceNote')}>{w.referenceNote}</Detail>}
            <Detail label={t('finance.wd.requestedBy')}>{w.createdBy?.name ?? '—'}</Detail>
            {w.approvedBy && <Detail label={t('finance.wd.approvedBy')}>{`${w.approvedBy.name ?? '—'}${w.approvedAt ? ` · ${formatDateTime(w.approvedAt)}` : ''}`}</Detail>}
            {w.rejectedBy && <Detail label={t('finance.wd.rejectedBy')}>{`${w.rejectedBy.name ?? '—'}: ${w.rejectionReason ?? ''}`}</Detail>}
            {w.executedBy && <Detail label={t('finance.wd.executedBy')}>{w.executedBy.name ?? '—'}</Detail>}
            {w.providerRef && (
              <Detail label={t('finance.wd.providerRef')}>
                <span className="mono">{w.providerRef}</span>
              </Detail>
            )}
            {w.feePaisa > 0 && <Detail label={t('finance.wd.fee')}>{formatPaisa(w.feePaisa)}</Detail>}
            {w.confirmedAt && <Detail label={t('finance.wd.confirmedAt')}>{formatDateTime(w.confirmedAt)}</Detail>}
            {w.failureReason && <Detail label={t('finance.wd.failure')}>{w.failureReason}</Detail>}
          </dl>

          <div className="row fin-actions">
            {w.status === 'draft' && mine && btn('submit', t('finance.wd.submit'), 'btn-primary')}
            {w.status === 'pending_approval' && o.can.approve && !mine && btn('approve', t('common.approve'), 'btn-primary')}
            {w.status === 'pending_approval' && mine && <span className="muted small">{t('finance.wd.awaitingChecker')}</span>}
            {w.status === 'approved' && btn('execute', t('finance.wd.execute'), 'btn-primary')}
            {w.status === 'pending_confirmation' && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void act('refresh')}>
                <RefreshCw size={16} aria-hidden />
                {t('finance.wd.refresh')}
              </button>
            )}
            {['draft', 'pending_approval', 'approved'].includes(w.status) && (mine || role === 'SYSTEM_ADMINISTRATOR') && btn('cancel', t('finance.wd.cancel'), 'btn-ghost')}
          </div>
          {w.status === 'pending_approval' && o.can.approve && !mine && (
            <form
              className="panel fin-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (reason.trim().length >= 3) void act('reject', { reason: reason.trim() });
              }}
            >
              <TextField label={t('finance.wd.rejectReason')} help={t('common.reasonHelp')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
              <button type="submit" className="btn btn-danger-solid btn-sm" disabled={!!busy || reason.trim().length < 3}>
                {t('common.reject')}
              </button>
            </form>
          )}
          {o.can.reconcile && !mine && ['processing', 'pending_confirmation', 'successful'].includes(w.status) && (
            <form
              className="panel fin-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (recon.reference.trim().length >= 3) void act('reconcile', { outcome, reference: recon.reference.trim() });
              }}
            >
              <h3 className="fin-sub">{t('finance.wd.reconcile')}</h3>
              <p className="muted small">{t('finance.wd.reconcileIntro')}</p>
              <div className="form-grid">
                <SelectField label={t('finance.wd.outcome')} value={outcome} onChange={(e) => setRecon({ ...recon, outcome: e.target.value })}>
                  {reconOutcomes.map((x) => (
                    <option key={x} value={x}>
                      {t(`statuses.${x}`)}
                    </option>
                  ))}
                </SelectField>
                <TextField label={t('finance.wd.reconcileRef')} value={recon.reference} onChange={(e) => setRecon({ ...recon, reference: e.target.value })} maxLength={120} />
              </div>
              <button type="submit" className="btn btn-secondary btn-sm" disabled={!!busy || recon.reference.trim().length < 3}>
                {t('finance.wd.reconcileRecord')}
              </button>
            </form>
          )}

          <h3 className="fin-sub">{t('finance.wd.history')}</h3>
          <ol className="fin-timeline">
            {w.events?.map((e, i) => (
              <li key={i}>
                <StatusTag status={e.to} />
                <span className="muted small">{formatDateTime(e.at)}</span>
                {e.note && <span className="small">{e.note}</span>}
              </li>
            ))}
          </ol>
          {w.attempts && w.attempts.length > 0 && (
            <>
              <h3 className="fin-sub">{t('finance.wd.attempts')}</h3>
              <ul className="fin-timeline">
                {w.attempts.map((a, i) => (
                  <li key={i}>
                    <span className="mono small">{`${a.provider} (${a.mode})`}</span>
                    <span className="small">{t(`finance.attempt.${a.action}`, { outcome: t(`finance.outcome.${a.outcome}`) })}</span>
                    <span className="muted small">{formatDateTime(a.at)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Sheet>
  );
}

// ---------- settlements ----------
interface SettlementRow {
  id: string;
  reference: string;
  settledOn: string;
  donationCount: number;
  totalPaisa: number;
  recordedBy: string | null;
  createdAt: string;
}

function SettlementsPanel({ scope }: { scope: string }) {
  const { t } = useTranslation();
  const list = useApiData((s) => api.get<{ settlements: SettlementRow[] }>(`/api/finance/settlements?scope=${scope}`, s), [scope]);
  return (
    <section aria-labelledby="stl-title">
      <h2 id="stl-title" className="section-title">
        {t('finance.tabs.settlements')}
      </h2>
      <p className="muted small">{t('finance.settle.listIntro')}</p>
      {list.loading && !list.data && <Loading rows={3} />}
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {list.data && list.data.settlements.length === 0 && <Empty title={t('finance.settle.none')} mark="no_records" />}
      {list.data && list.data.settlements.length > 0 && (
        <div className="table-wrap stack-table" tabIndex={0} role="region" aria-label={t('finance.tabs.settlements')}>
          <table>
            <caption className="visually-hidden">{t('finance.tabs.settlements')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('finance.settle.date')}</th>
                <th scope="col">{t('finance.settle.reference')}</th>
                <th scope="col" className="num">
                  {t('finance.settle.count')}
                </th>
                <th scope="col" className="num">
                  {t('finance.cols.amount')}
                </th>
                <th scope="col">{t('finance.settle.recordedBy')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.settlements.map((s) => (
                <tr key={s.id}>
                  <td className="stack-head nowrap">{formatDate(s.settledOn)}</td>
                  <td data-label={t('finance.settle.reference')} className="mono">
                    {s.reference}
                  </td>
                  <td data-label={t('finance.settle.count')} className="num tabular">
                    {formatNumber(s.donationCount)}
                  </td>
                  <td data-label={t('finance.cols.amount')} className="num tabular">
                    {formatPaisa(s.totalPaisa)}
                  </td>
                  <td data-label={t('finance.settle.recordedBy')}>{s.recordedBy ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
