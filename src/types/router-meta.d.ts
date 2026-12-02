import 'vue-router';
import type { UserRole, VolunteerRole } from '@/types';

declare module 'vue-router' {
  interface RouteMeta {
    requiresAuth?: boolean;
    guestOnly?: boolean;
    requiresAdmin?: boolean;
    requiresWebAdmin?: boolean;
    requiresScorekeeper?: boolean;
    requiresCheckin?: boolean;
    requiresTournamentStaff?: boolean;
    requiresVolunteerSession?: boolean;
    volunteerAccessPage?: boolean;
    volunteerLayout?: boolean;
    volunteerRole?: VolunteerRole;
    /** The rally pad: no side nav or global search (layout only; guards do not read it). */
    scoringPad?: boolean;
    overlayPage?: boolean;
    obsOverlay?: boolean;
    roles?: readonly UserRole[];
  }
}
