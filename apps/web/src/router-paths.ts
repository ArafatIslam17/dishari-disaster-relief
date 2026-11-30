import type { Role } from '@relief/shared';

/**
 * Where each role lands after log-in: the live coverage view for every dashboard role. Field
 * Volunteers work offline in the field app and have no dashboard access, so they land on its home.
 * Only the landing changes; navigation inside the app never redirects back here.
 */
export function homePath(role: Role): string {
  switch (role) {
    case 'FIELD_VOLUNTEER':
      return '/field';
    case 'GROUP_COORDINATOR':
      return '/app/coverage';
    case 'OPERATION_ADMINISTRATOR':
      return '/app/coverage';
    case 'SYSTEM_ADMINISTRATOR':
      return '/app/coverage';
    case 'OBSERVER':
      return '/app/coverage';
  }
}
