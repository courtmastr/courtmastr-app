// Picks the sign-in provider for this build (E8).
//   VITE_BACKEND=local (default in dev): LocalDevAuthProvider against `npm run api:dev`'s dev token issuer.
//   VITE_BACKEND=aws   (default in prod): CognitoAuthProvider from VITE_COGNITO_* settings.
import type { AuthProvider } from './AuthProvider';
import { LocalDevAuthProvider } from './LocalDevAuthProvider';

export * from './AuthProvider';

export type BackendKind = 'local' | 'aws';

export const backendKind = (): BackendKind => {
  const configured = (import.meta.env.VITE_BACKEND as string | undefined)?.trim().toLowerCase();
  if (configured === 'local' || configured === 'aws') return configured;
  return import.meta.env.PROD ? 'aws' : 'local';
};

let provider: AuthProvider | null = null;
let loading: Promise<AuthProvider> | null = null;

/** The provider for this build. The Cognito SDK is loaded only when the build uses it. */
export const getAuthProvider = (): Promise<AuthProvider> => {
  if (provider) return Promise.resolve(provider);
  if (loading) return loading;
  loading = (async () => {
    if (backendKind() === 'local') {
      if (import.meta.env.PROD && import.meta.env.VITE_ALLOW_DEV_AUTH !== 'true') {
        throw new Error('The local dev auth provider is disabled in production builds (set VITE_BACKEND=aws).');
      }
      provider = new LocalDevAuthProvider({ baseUrl: (import.meta.env.VITE_DEV_AUTH_BASE_URL as string | undefined) ?? '' });
      return provider;
    }
    const { CognitoAuthProvider } = await import('./CognitoAuthProvider');
    provider = new CognitoAuthProvider({
      userPoolId: (import.meta.env.VITE_COGNITO_USER_POOL_ID as string | undefined) ?? '',
      clientId: (import.meta.env.VITE_COGNITO_CLIENT_ID as string | undefined) ?? '',
      domain: import.meta.env.VITE_COGNITO_DOMAIN as string | undefined,
      redirectUri: import.meta.env.VITE_COGNITO_REDIRECT_URI as string | undefined,
    });
    return provider;
  })().finally(() => {
    loading = null;
  });
  return loading;
};

/** Tests: install a provider (or reset with null). */
export const setAuthProvider = (next: AuthProvider | null): void => {
  provider = next;
  loading = null;
};
