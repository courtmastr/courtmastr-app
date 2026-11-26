// Which tournaments have public read models and public live views (ADR-001 4.6, DDB section 8). There is no
// separate publicVisibility flag yet: a tournament is public once it leaves draft, until it is cancelled or archived.
import type { TournamentRecord } from '../data/repositories';

const PUBLIC_STATUSES: ReadonlySet<string> = new Set(['registration', 'active', 'completed']);

export const isPubliclyVisible = (t: Pick<TournamentRecord, 'status' | 'archived'>): boolean => PUBLIC_STATUSES.has(t.status) && t.archived !== true;
