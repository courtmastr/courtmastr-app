import createClient from 'openapi-fetch';
import type { Client, ClientOptions, Middleware } from 'openapi-fetch';
import type { paths } from '@courtmastr/api-types';

export type ApiClient = Client<paths>;

/** Returns the current bearer token (Cognito or volunteer session), or nothing for anonymous calls. */
export type TokenProvider = () => string | null | undefined | Promise<string | null | undefined>;

export interface ApiClientOptions extends Omit<ClientOptions, 'baseUrl'> {
  /** Sent as `X-CourtMastr-Client` so the API can answer 426 to outdated clients (ADR-001 4.2 rule 7). */
  clientVersion?: string;
}

export const CLIENT_VERSION_HEADER = 'X-CourtMastr-Client';

const authMiddleware = (getToken: TokenProvider, clientVersion?: string): Middleware => ({
  async onRequest({ request }) {
    // A per-request Authorization header (e.g. a volunteer session token) wins over the provider's token.
    if (!request.headers.has('Authorization')) {
      const token = await getToken();
      if (token) request.headers.set('Authorization', `Bearer ${token}`);
    }
    if (clientVersion) request.headers.set(CLIENT_VERSION_HEADER, clientVersion);
    return request;
  },
});

/** Creates a typed client for the CourtMastr API. Paths, params and bodies are checked against api/openapi.yaml. */
export const createApiClient = (baseUrl: string, getToken: TokenProvider, options: ApiClientOptions = {}): ApiClient => {
  const { clientVersion, ...clientOptions } = options;
  const client = createClient<paths>({ ...clientOptions, baseUrl });
  client.use(authMiddleware(getToken, clientVersion));
  return client;
};

export * from './realtime';
export * from './outbox';
