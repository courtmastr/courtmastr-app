// The SPA's realtime connection (ADR-001 4.5, ARCH-07): one RealtimeClient over the API's /ws endpoint, shared by
// every store. Stores subscribe `tournament/{id}` or `match/{tournamentId}/{matchId}` and refetch over REST when the
// client asks them to resync. Nothing here talks to Firestore.
import { RealtimeClient, type RealtimeStatus } from '@courtmastr/api-client';
import { ref, type Ref } from 'vue';
import { getAccessToken } from '@/services/api';
import { logger } from '@/utils/logger';

export { matchChannel, tournamentChannel, type RealtimeEvent, type MatchUpdated, type CourtUpdated } from '@courtmastr/api-client';

/** `VITE_WS_URL` in deployed builds; in local dev the Vite server proxies `/ws` to `npm run api:dev`. */
const resolveWsUrl = (): string => {
  const configured = (import.meta.env.VITE_WS_URL as string | undefined)?.trim();
  if (configured) return configured;
  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost';
  return `${origin.replace(/^http/, 'ws')}/ws`;
};

type TokenSource = () => string | null | Promise<string | null>;
let tokenOverride: TokenSource | null = null;

/** A volunteer (PIN) device connects with its session token instead of a staff JWT. */
export const setRealtimeTokenOverride = (source: TokenSource | null): void => {
  tokenOverride = source;
};

export const realtimeStatus: Ref<RealtimeStatus> = ref('idle');

let client: RealtimeClient | null = null;

export const getRealtimeClient = (): RealtimeClient => {
  if (client) return client;
  client = new RealtimeClient({
    url: resolveWsUrl,
    getToken: async () => (tokenOverride ? await tokenOverride() : null) ?? (await getAccessToken()),
    onStatus: (status) => {
      realtimeStatus.value = status;
    },
    logger: { warn: (message, details) => logger.warn(message, details) },
  });
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => client?.wake());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') client?.wake();
    });
  }
  return client;
};

/** For tests: drop the shared client. */
export const resetRealtimeClient = (): void => {
  client?.close();
  client = null;
};
