import {
  Archive,
  Building2,
  ClipboardList,
  Copy,
  FileText,
  GitCompareArrows,
  HandCoins,
  Home,
  LayoutDashboard,
  ListChecks,
  Map as MapIcon,
  RefreshCw,
  Search,
  ShieldAlert,
  Siren,
  Tags,
  UserCheck,
  UserCog,
  UserPlus,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import type { Role } from '@relief/shared';

/**
 * The one navigation config for every role and every shell (dashboard sidebar, public portal and
 * the field app's bottom bar). Layouts render it as given. Order is data, not CSS, so "Donate now"
 * is always the last real item: it sits in the final `donate` group for every role.
 * Visibility here mirrors the server's checks; it never grants access (the API refuses anyway).
 */
export type QueueKey = 'conflicts' | 'duplicates' | 'flags';
export type NavGroup = 'main' | 'review' | 'setup' | 'finance' | 'admin' | 'donate';

export interface NavEntry {
  to: string;
  /** i18n key of the label. */
  label: string;
  icon: LucideIcon;
  roles: readonly Role[];
  group: NavGroup;
  queue?: QueueKey;
  end?: boolean;
}

const GC: Role = 'GROUP_COORDINATOR';
const OA: Role = 'OPERATION_ADMINISTRATOR';
const SA: Role = 'SYSTEM_ADMINISTRATOR';
const OB: Role = 'OBSERVER';
const FV: Role = 'FIELD_VOLUNTEER';

const DONATE = { to: '/donate', label: 'nav.donateNow', icon: HandCoins, group: 'donate' } as const;

/** Group order in the sidebar, with each group's heading key (null: no heading). */
export const NAV_GROUPS: readonly (readonly [NavGroup, string | null])[] = [
  ['main', 'nav.groupMain'],
  ['review', 'nav.groupReview'],
  ['setup', 'nav.groupSetup'],
  ['finance', 'nav.groupFinance'],
  ['admin', 'nav.groupAdmin'],
  ['donate', null],
];

export const DASHBOARD_NAV: readonly NavEntry[] = [
  { to: '/app/coverage', label: 'nav.coverage', icon: MapIcon, roles: [GC, OA, OB, SA], group: 'main' },
  { to: '/app/sos', label: 'nav.sos', icon: Siren, roles: [OB], group: 'main' },
  { to: '/app/emergencies', label: 'nav.emergencies', icon: Siren, roles: [GC, OA, SA], group: 'main' },
  { to: '/app/households', label: 'nav.households', icon: Users, roles: [GC, OA, SA], group: 'main' },
  { to: '/app/reports', label: 'nav.reports', icon: FileText, roles: [GC, OA, OB], group: 'main' },
  { to: '/app/conflicts', label: 'nav.conflicts', icon: GitCompareArrows, roles: [GC], group: 'review', queue: 'conflicts' },
  { to: '/app/duplicates', label: 'nav.duplicates', icon: Copy, roles: [GC], group: 'review', queue: 'duplicates' },
  { to: '/app/flags', label: 'nav.flags', icon: ShieldAlert, roles: [GC, OA], group: 'review', queue: 'flags' },
  { to: '/app/members', label: 'nav.members', icon: UserCog, roles: [GC], group: 'setup' },
  { to: '/app/approvals', label: 'nav.approvals', icon: UserCheck, roles: [OA], group: 'setup' },
  { to: '/app/operations', label: 'nav.operations', icon: LayoutDashboard, roles: [OA], group: 'setup' },
  { to: '/app/join', label: 'nav.join', icon: ListChecks, roles: [GC], group: 'setup' },
  { to: '/app/finance', label: 'nav.finance', icon: Wallet, roles: [GC, OA, SA], group: 'finance' },
  { to: '/app/audit', label: 'nav.audit', icon: ClipboardList, roles: [OA, SA], group: 'admin' },
  { to: '/app/admin/organisations', label: 'nav.organisations', icon: Building2, roles: [SA], group: 'admin' },
  { to: '/app/admin/users', label: 'nav.users', icon: Users, roles: [SA], group: 'admin' },
  { to: '/app/admin/disaster-types', label: 'nav.disasterTypes', icon: Tags, roles: [SA], group: 'admin' },
  { to: '/app/admin/system', label: 'nav.system', icon: Archive, roles: [SA], group: 'admin' },
  { ...DONATE, roles: [GC, OA, OB, SA] },
];

/** Public observer portal (no log-in): `roles: []` means everyone. */
export const PORTAL_NAV: readonly NavEntry[] = [
  { to: '/', label: 'nav.coverage', icon: MapIcon, roles: [], group: 'main', end: true },
  { to: '/public/reports', label: 'nav.reports', icon: FileText, roles: [], group: 'main' },
  { ...DONATE, roles: [] },
];

/** Field app bottom bar (Field Volunteers, and Group Coordinators working in the field). */
export const FIELD_NAV: readonly NavEntry[] = [
  { to: '/field', label: 'nav.home', icon: Home, roles: [FV, GC], group: 'main', end: true },
  { to: '/field/search', label: 'nav.search', icon: Search, roles: [FV, GC], group: 'main' },
  { to: '/field/households/new', label: 'nav.newHousehold', icon: UserPlus, roles: [FV, GC], group: 'main' },
  { to: '/field/sync', label: 'nav.sync', icon: RefreshCw, roles: [FV, GC], group: 'main' },
  { ...DONATE, label: 'donate.nav', roles: [FV, GC] },
];

export function navFor(entries: readonly NavEntry[], role: Role | null | undefined): NavEntry[] {
  return entries.filter((e) => e.roles.length === 0 || (!!role && e.roles.includes(role)));
}
