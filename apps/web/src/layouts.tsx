import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import {
  Bell,
  LogIn,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Settings as SettingsIcon,
  Smartphone,
  UserRound,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type { Role } from '@relief/shared';
import { api } from './api/client';
import { useSession } from './auth/session';
import { formatNumber, formatShortTime } from './i18n';
import { syncManager } from './local/sync';
import { Brand, LangSwitch, StatusMark, ThemeToggle, useApiData, type MarkKind } from './ui/kit';
import { useActiveIndicator, usePresence, useScrollReveal } from './ui/motion';
import { Select } from './ui/select';
import { DASHBOARD_NAV, FIELD_NAV, NAV_GROUPS, PORTAL_NAV, navFor, type NavEntry, type QueueKey } from './nav';
import { SosFab } from './sos/fab';

// ---------- field app shell ----------
export function useSyncStatus() {
  return useSyncExternalStore(syncManager.subscribe, syncManager.getStatus);
}

/** Announces the outcome of every sync (manual or automatic) to screen readers once. */
function useSyncAnnouncement(): string {
  const { t } = useTranslation();
  const status = useSyncStatus();
  const [text, setText] = useState('');
  const last = useRef(status.lastResult);
  useEffect(() => {
    if (status.lastResult && status.lastResult !== last.current) {
      setText(status.lastResult.ok ? t('sync.completed') : t('sync.interrupted'));
    }
    last.current = status.lastResult;
  }, [status.lastResult, t]);
  return text;
}

export function FieldLayout() {
  const { t } = useTranslation();
  const status = useSyncStatus();
  const { serverSession } = useSession();
  const announcement = useSyncAnnouncement();
  const mainRef = useRef<HTMLElement>(null);
  useScrollReveal(mainRef);
  // The sync strip sticks directly under the status bar, so nothing can scroll beneath the sync chip and
  // cover its tap target. The bar's height depends on the device's safe-area inset, so it is measured.
  const barRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const root = document.documentElement.style;
    const apply = () => root.setProperty('--status-h', `${bar.getBoundingClientRect().height}px`);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(bar);
    return () => {
      ro.disconnect();
      root.removeProperty('--status-h');
    };
  }, []);
  useEffect(() => syncManager.start(() => serverSession), [serverSession]);
  const failed = !!status.lastResult && !status.lastResult.ok && status.pending > 0;
  const state: 'running' | 'failed' | 'pending' | 'synced' = status.running ? 'running' : failed ? 'failed' : status.pending > 0 ? 'pending' : 'synced';
  const mark: MarkKind = state === 'synced' ? 'synced' : state === 'failed' ? 'failed' : 'pending';
  return (
    <div className="field-shell">
      <a className="skip-link" href="#main">
        {t('app.skip')}
      </a>
      <header className="status-bar" ref={barRef}>
        <div className="status-row">
          <Link to="/field" className="brand brand-link">
            <Brand size={40} />
          </Link>
          <span className="status-actions">
            <LangSwitch compact />
            <ThemeToggle />
            <ProfileMenu pending={status.pending} />
          </span>
        </div>
      </header>
      <main id="main" className="field-main" ref={mainRef}>
        <div className="sync-strip">
          <Link to="/field/sync" className="sync-chip" data-state={state}>
            <StatusMark key={mark} kind={mark} size={12} />
            <span className="sync-chip-text">
              <span className="sync-chip-main">
                {state === 'running' ? t('status.syncing') : status.pending > 0 ? t('status.pending', { count: status.pending }) : t('status.allSynced')}
              </span>
              <span className="sync-chip-sub">{status.lastSyncAt ? t('status.lastSyncShort', { time: formatShortTime(status.lastSyncAt) }) : t('status.neverSynced')}</span>
            </span>
          </Link>
          <span className="net" data-online={status.online}>
            {status.online ? <Wifi size={16} aria-hidden /> : <WifiOff size={16} aria-hidden />}
            {status.online ? t('status.online') : t('status.offline')}
          </span>
        </div>
        {(!serverSession || status.needsLogin) && (
          <p className="status-login">
            <Link to="/login">{t('status.loginToSync')}</Link>
          </p>
        )}
        <span className="visually-hidden" role="status" aria-live="polite">
          {announcement}
        </span>
        <div className="route-stage">
          <Outlet />
        </div>
      </main>
      <FieldBottomBar pending={status.pending} />
    </div>
  );
}

/**
 * Field header profile: the volunteer's initials open a small panel with their name, role, a link
 * to Settings and Sign out. A disclosure (not a menu role), rendered only while open, so its links
 * never add to the page's link list.
 */
function ProfileMenu({ pending }: { pending: number }) {
  const { t } = useTranslation();
  const { local, user, logout } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const panel = usePresence(open, 140);
  const name = local?.fullName ?? user?.fullName ?? '';
  const role = local?.role ?? user?.role;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="profile" ref={wrap}>
      <button
        ref={trigger}
        type="button"
        className="profile-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
      >
        {/* Named by its content, not aria-label: the initials are decoration and the hidden text is the name (WCAG 2.5.3). */}
        <span aria-hidden>{initials(name) || <UserRound size={18} />}</span>
        <span className="visually-hidden">{t('profile.open', { name })}</span>
      </button>
      {panel.mounted && (
        <div id={panelId} className="profile-pop" data-state={open ? 'open' : 'closed'} inert={panel.closing || undefined}>
          <div className="profile-head">
            <span className="who-avatar" aria-hidden>
              {initials(name)}
            </span>
            <div className="profile-id">
              <p className="profile-name">{name}</p>
              {role && <span className="role-badge">{t(`roles.${role}`)}</span>}
            </div>
          </div>
          <Link to="/field/settings" className="profile-item" onClick={() => setOpen(false)}>
            <SettingsIcon size={18} aria-hidden />
            {t('field.actions.settings')}
          </Link>
          {pending > 0 && <p className="profile-warn">{t('settings.logoutPending', { n: pending })}</p>}
          <button
            type="button"
            className="profile-item is-danger"
            onClick={() => {
              setOpen(false);
              void logout().then(() => navigate('/unlock'));
            }}
          >
            <LogOut size={18} aria-hidden />
            {t('profile.signOut')}
          </button>
        </div>
      )}
    </div>
  );
}

function FieldBottomBar({ pending }: { pending: number }) {
  const { t, i18n } = useTranslation();
  const { role } = useSession();
  const { pathname } = useLocation();
  const barRef = useRef<HTMLElement>(null);
  useActiveIndicator(barRef, 'a[aria-current="page"] .nav-pill', [pathname, i18n.language]);
  return (
    <nav className="bottom-bar" aria-label={t('nav.fieldMenu')} ref={barRef}>
      <span className="bar-indicator" aria-hidden />
      {navFor(FIELD_NAV, role).map(({ to, label, icon: Icon, end, group }) => {
        const isSync = to === '/field/sync';
        const isDonate = group === 'donate';
        return (
          <NavLink
            key={to}
            to={to}
            end={end}
            viewTransition={!isDonate}
            className={isDonate ? 'bar-donate' : undefined}
            aria-label={isSync && pending > 0 ? `${t('nav.sync')}, ${t('status.pending', { count: pending })}` : undefined}
          >
            <span className="nav-pill">
              <Icon size={22} aria-hidden />
              {isSync && pending > 0 && (
                <span className="badge-count nav-badge" aria-hidden>
                  {formatNumber(pending)}
                </span>
              )}
            </span>
            {t(label)}
          </NavLink>
        );
      })}
    </nav>
  );
}

// ---------- dashboard: selected operation ----------
export interface OperationSummary {
  id: string;
  name: string;
  status: 'active' | 'closed';
  startDate: string;
  endDate: string | null;
  closedAt: string | null;
  disasterType: { en: string; bn: string };
  membershipStatus: string | null;
  relation: 'admin' | 'member' | 'observer' | 'system' | 'none';
}

interface OperationContextValue {
  operations: OperationSummary[];
  current: OperationSummary | null;
  /** True on the public observer portal: no session, public aggregated endpoints only. */
  publicView: boolean;
  select(id: string): void;
  reload(): void;
}
const OperationContext = createContext<OperationContextValue | null>(null);
export function useOperation(): OperationContextValue {
  const v = useContext(OperationContext);
  if (!v) throw new Error('OperationProvider missing');
  return v;
}

const OP_KEY = 'relief.dashboard.operation';

export function OperationProvider({ children, publicView = false }: { children: ReactNode; publicView?: boolean }) {
  const list = useApiData(
    (signal) => api.get<{ operations: OperationSummary[] }>(publicView ? '/api/public/operations' : '/api/operations', signal),
    [publicView],
  );
  const [selected, setSelected] = useState<string | null>(() => {
    try {
      return localStorage.getItem(OP_KEY);
    } catch {
      return null;
    }
  });
  const usable = useMemo(() => (list.data?.operations ?? []).filter((o) => o.relation !== 'none'), [list.data]);
  const current = usable.find((o) => o.id === selected) ?? usable[0] ?? null;
  const value = useMemo<OperationContextValue>(
    () => ({
      operations: list.data?.operations ?? [],
      current,
      publicView,
      select: (id) => {
        setSelected(id);
        try {
          localStorage.setItem(OP_KEY, id);
        } catch {
          /* storage unavailable */
        }
      },
      reload: list.reload,
    }),
    [list.data, current, list.reload, publicView],
  );
  return <OperationContext.Provider value={value}>{children}</OperationContext.Provider>;
}

// ---------- dashboard shell ----------
/** Two-letter avatar from a full name (Latin or Bangla). */
function initials(name: string | undefined): string {
  if (!name) return '';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return parts
    .slice(0, 2)
    .map((p) => Array.from(p)[0] ?? '')
    .join('')
    .toUpperCase();
}


/** Open review items per queue, so the rail shows where decisions wait (UI audit F41). */
const GC: Role = 'GROUP_COORDINATOR';
const OA: Role = 'OPERATION_ADMINISTRATOR';

export function useQueueCounts(role: Role | null, operationId: string | undefined, path: string) {
  return useApiData(
    async (signal): Promise<Partial<Record<QueueKey, number>>> => {
      if (!operationId || (role !== GC && role !== OA)) return {};
      const q = `operationId=${operationId}`;
      const flags = api
        .get<{ flags: unknown[] }>(`/api/flags?${q}&status=pending`, signal)
        .then((r) => r.flags.length)
        .catch(() => 0);
      if (role === OA) return { flags: await flags };
      const [conflicts, duplicates, f] = await Promise.all([
        api
          .get<{ conflicts: unknown[] }>(`/api/conflicts?${q}&status=open`, signal)
          .then((r) => r.conflicts.length)
          .catch(() => 0),
        api
          .get<{ pairs: unknown[] }>(`/api/duplicates?${q}&status=pending_review`, signal)
          .then((r) => r.pairs.length)
          .catch(() => 0),
        flags,
      ]);
      return { conflicts, duplicates, flags: f };
    },
    [role, operationId, path],
  );
}

/** Mobile drawer state for the dashboard sidebar: closes on navigation and on Escape, focuses the first link. */
function useDrawer() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const navRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => {
    if (!open) return;
    navRef.current?.querySelector<HTMLElement>('a, button')?.focus();
    // the drawer is modal: keep the page behind it from scrolling
    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        toggleRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.documentElement.style.overflow = prevOverflow;
    };
  }, [open]);
  return { open, setOpen, navRef, toggleRef };
}

const RAIL_KEY = 'relief.rail';

/** Desktop only: the sidebar folds to an icon rail. The choice is remembered on this device. */
function useRailCollapse() {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(RAIL_KEY) === 'collapsed';
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setCollapsed((v) => {
      try {
        localStorage.setItem(RAIL_KEY, v ? 'expanded' : 'collapsed');
      } catch {
        /* private mode: the fold still works for this visit */
      }
      return !v;
    });
  return { collapsed, toggle };
}

function RailToggle({ collapsed, toggle }: { collapsed: boolean; toggle: () => void }) {
  const { t } = useTranslation();
  const label = collapsed ? t('nav.expandRail') : t('nav.collapseRail');
  return (
    <button type="button" className="icon-btn rail-toggle" aria-expanded={!collapsed} aria-controls="dash-nav" aria-label={label} title={label} onClick={toggle}>
      {collapsed ? <PanelLeftOpen size={20} aria-hidden /> : <PanelLeftClose size={20} aria-hidden />}
    </button>
  );
}

function MenuToggle({ open, setOpen, toggleRef }: Pick<ReturnType<typeof useDrawer>, 'open' | 'setOpen' | 'toggleRef'>) {
  const { t } = useTranslation();
  return (
    <button
      ref={toggleRef}
      type="button"
      className="icon-btn menu-toggle"
      aria-expanded={open}
      aria-controls="dash-nav"
      aria-label={open ? t('nav.closeMenu') : t('nav.openMenu')}
      onClick={() => setOpen((v) => !v)}
    >
      <span className="toggle-icons" aria-hidden>
        <Menu size={20} className="ti-menu" />
        <X size={20} className="ti-close" />
      </span>
    </button>
  );
}

/** Operation picker in the dashboard header (staff and public portal). */
function OperationSelect() {
  const { t } = useTranslation();
  const { operations, current, select } = useOperation();
  const usable = operations.filter((o) => o.relation !== 'none');
  return (
    <div className="op-select" data-status={current?.status ?? 'none'}>
      <span className="op-dot" aria-hidden />
      {usable.length > 0 ? (
        <Select
          id="op-select"
          variant="pill"
          aria-label={t('nav.operation')}
          value={current?.id ?? ''}
          onChange={select}
          options={usable.map((o) => ({ value: o.id, label: `${o.name}${o.status === 'closed' ? ` (${t('statuses.closed')})` : ''}` }))}
        />
      ) : (
        <span className="muted small">{t('nav.noOperation')}</span>
      )}
    </div>
  );
}

/**
 * Public observer portal (no log-in): live area-level coverage, the operation report, the live map
 * and the relief fund for donors and citizens. No account block, no notifications, no log-out;
 * staff reach their workspace through "Staff login".
 */
/** Sidebar motion shared by both dashboards: the travelling active pill and below-the-fold reveals. */
function useDashMotion() {
  const { i18n } = useTranslation();
  const { pathname } = useLocation();
  const sectionsRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  useActiveIndicator(sectionsRef, 'a[aria-current="page"]', [pathname, i18n.language]);
  useScrollReveal(mainRef);
  return { sectionsRef, mainRef };
}

/** The last sidebar group: "Donate now" as the premium CTA, separated from the working sections. */
function DonateNavGroup({ entries, caption }: { entries: readonly NavEntry[]; caption?: string }) {
  const { t } = useTranslation();
  const donate = entries.filter((e) => e.group === 'donate');
  if (donate.length === 0) return null;
  return (
    <div className="nav-donate-group">
      {caption && <p className="nav-donate-caption">{caption}</p>}
      {donate.map(({ to, label, icon: Icon }) => (
        <Link key={to} to={to} className="btn btn-donate nav-donate" title={t(label)}>
          <Icon size={18} aria-hidden />
          <span className="nav-label">{t(label)}</span>
        </Link>
      ))}
    </div>
  );
}

export function PublicDashboardLayout() {
  const { t } = useTranslation();
  const { open, setOpen, navRef, toggleRef } = useDrawer();
  const { sectionsRef, mainRef } = useDashMotion();
  const { current } = useOperation();
  const { collapsed, toggle } = useRailCollapse();
  const items = navFor(PORTAL_NAV, null);
  return (
    <div className="dash dash-public" data-rail={collapsed ? 'collapsed' : 'expanded'}>
      <a className="skip-link" href="#main">
        {t('app.skip')}
      </a>
      <aside id="dash-nav" className="dash-nav" data-open={open} aria-label={t('nav.menu')} ref={navRef}>
        <div className="dash-nav-inner">
          <div className="rail-head">
            <Link to="/" className="brand">
              <Brand size={40} />
            </Link>
            <RailToggle collapsed={collapsed} toggle={toggle} />
          </div>
          <nav aria-label={t('nav.sections')} className="nav-sections" ref={sectionsRef}>
            <span className="nav-indicator" aria-hidden />
            <div>
              <p className="group-title">{t('portal.group')}</p>
              {items
                .filter((i) => i.group !== 'donate')
                .map(({ to, label, icon: Icon, end }) => (
                  <NavLink key={to} to={to} end={end} viewTransition title={collapsed ? t(label) : undefined}>
                    <Icon size={18} aria-hidden />
                    <span className="nav-label">{t(label)}</span>
                  </NavLink>
                ))}
            </div>
            <DonateNavGroup entries={items} caption={t('portal.donatePitch')} />
          </nav>
        </div>
      </aside>
      <button type="button" className="drawer-scrim" data-open={open} aria-hidden={!open} aria-label={t('nav.closeMenu')} tabIndex={-1} onClick={() => {
          setOpen(false);
          toggleRef.current?.focus();
        }} />
      <div className="dash-body">
        <header className="dash-top">
          <MenuToggle open={open} setOpen={setOpen} toggleRef={toggleRef} />
          <OperationSelect />
          <span className="portal-chip">{t('portal.badge')}</span>
          <span className="spacer" />
          <ThemeToggle />
          <LangSwitch />
          <Link to="/login" className="btn btn-secondary btn-sm portal-login">
            <LogIn size={16} aria-hidden />
            <span>{t('portal.staffLogin')}</span>
          </Link>
        </header>
        <main id="main" className="dash-main" ref={mainRef}>
          <div className="route-stage">
            <Outlet />
          </div>
        </main>
      </div>
      {/* Anyone on the public page can reach help: an SOS needs no account here (phone number instead). */}
      <SosFab operation={current} />
    </div>
  );
}

export function DashboardLayout() {
  const { t } = useTranslation();
  const { role, user, logout, isFieldUser } = useSession();
  const { current } = useOperation();
  const { open, setOpen, navRef, toggleRef } = useDrawer();
  const { sectionsRef, mainRef } = useDashMotion();
  const location = useLocation();
  const unread = useApiData((signal) => api.get<{ unread: number }>('/api/notifications', signal), [location.pathname]);
  const queues = useQueueCounts(role ?? null, current?.id, location.pathname);

  const visible = navFor(DASHBOARD_NAV, role);
  const unreadCount = unread.data?.unread ?? 0;

  return (
    <div className="dash">
      <a className="skip-link" href="#main">
        {t('app.skip')}
      </a>
      <aside id="dash-nav" className="dash-nav" data-open={open} aria-label={t('nav.menu')} ref={navRef}>
        <div className="dash-nav-inner">
        <Link to="/app/coverage" className="brand">
          <Brand size={40} />
        </Link>
        <nav aria-label={t('nav.sections')} className="nav-sections" ref={sectionsRef}>
          <span className="nav-indicator" aria-hidden />
          {NAV_GROUPS.map(([g, title]) => {
            const entries = visible.filter((i) => i.group === g);
            if (entries.length === 0) return null;
            if (g === 'donate') return <DonateNavGroup key={g} entries={entries} />;
            return (
              <div key={g}>
                {title && <p className="group-title">{t(title)}</p>}
                {entries.map(({ to, label, icon: Icon, queue }) => {
                  const n = queue ? (queues.data?.[queue] ?? 0) : 0;
                  return (
                    <NavLink key={to} to={to} viewTransition>
                      <Icon size={18} aria-hidden />
                      <span className="nav-label">{t(label)}</span>
                      {n > 0 && (
                        <span className="nav-count">
                          {formatNumber(n)}
                          <span className="visually-hidden"> {t('nav.waiting')}</span>
                        </span>
                      )}
                    </NavLink>
                  );
                })}
              </div>
            );
          })}
        </nav>
        <div className="nav-foot">
          <div className="who">
            <span className="who-avatar" aria-hidden>
              {initials(user?.fullName)}
            </span>
            <p className="who-text">
              {user?.fullName}
              <span>
                {role ? t(`roles.${role}`) : ''}
                {user?.organisationName ? `, ${user.organisationName}` : ''}
              </span>
            </p>
          </div>
          <nav aria-label={t('nav.you')}>
            <NavLink to="/app/account" viewTransition>
              <UserRound size={18} aria-hidden />
              <span className="nav-label">{t('nav.account')}</span>
            </NavLink>
            {isFieldUser && (
              <NavLink to="/field">
                <Smartphone size={18} aria-hidden />
                <span className="nav-label">{t('nav.fieldApp')}</span>
              </NavLink>
            )}
          </nav>
        </div>
        </div>
      </aside>
      <button type="button" className="drawer-scrim" data-open={open} aria-hidden={!open} aria-label={t('nav.closeMenu')} tabIndex={-1} onClick={() => {
          setOpen(false);
          toggleRef.current?.focus();
        }} />
      <div className="dash-body">
        <header className="dash-top">
          <MenuToggle open={open} setOpen={setOpen} toggleRef={toggleRef} />
          <OperationSelect />
          <span className="spacer" />
          <ThemeToggle />
          <Link to="/app/notifications" viewTransition className="icon-btn" aria-label={t('nav.notificationsCount', { count: unreadCount })}>
            <Bell size={20} aria-hidden />
            {unreadCount > 0 && (
              <span key={unreadCount} className="badge-count">
                {formatNumber(unreadCount)}
              </span>
            )}
          </Link>
          <LangSwitch />
          <button type="button" className="btn btn-secondary btn-sm btn-logout" onClick={() => void logout()}>
            <LogOut size={16} aria-hidden />
            <span className="logout-label">{t('auth.logout')}</span>
          </button>
        </header>
        <main id="main" className="dash-main" ref={mainRef}>
          <div className="route-stage">
            <Outlet />
          </div>
        </main>
      </div>
      {role === 'OBSERVER' && <SosFab operation={current} />}
    </div>
  );
}

