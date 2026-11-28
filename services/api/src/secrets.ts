// Secret material for volunteer access (ADR-001 4.4, SEC-04/05): the PIN pepper and the session signing key.
// Production reads SSM SecureString parameters (cached in the warm container); the local runner and the tests use
// static or environment values. Handlers never see where a secret comes from.
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import type { Clock } from './ids';
import { systemClock } from './ids';

export type SecretName = 'volunteerPinPepper' | 'volunteerSessionKey' | 'githubBugReportToken';

export interface SecretProvider {
  /** Resolves the secret value; rejects when it is missing (a missing secret must never degrade to an empty key). */
  get(name: SecretName): Promise<string>;
}

const MIN_SECRET_LENGTH = 32;

const assertStrong = (name: SecretName, value: string | undefined): string => {
  if (!value || value.length < MIN_SECRET_LENGTH) throw new Error(`Secret ${name} is missing or shorter than ${MIN_SECRET_LENGTH} characters`);
  return value;
};

/** Fixed values (tests, local runner). */
export const staticSecretProvider = (values: Partial<Record<SecretName, string>>): SecretProvider => ({
  get: async (name) => assertStrong(name, values[name]),
});

export const SECRET_ENV: Record<SecretName, string> = {
  volunteerPinPepper: 'VOLUNTEER_PIN_PEPPER',
  volunteerSessionKey: 'VOLUNTEER_SESSION_SECRET',
  githubBugReportToken: 'GITHUB_BUG_REPORT_TOKEN',
};

/** Plain environment variables (VOLUNTEER_PIN_PEPPER, VOLUNTEER_SESSION_SECRET). */
export const envSecretProvider = (env: NodeJS.ProcessEnv = process.env): SecretProvider => ({
  get: async (name) => assertStrong(name, env[SECRET_ENV[name]]),
});

/** The SSM GetParameter surface the provider needs (the real SSMClient, or a stub in tests). */
export interface ParameterSender {
  send(command: GetParameterCommand): Promise<{ Parameter?: { Value?: string } }>;
}

export interface SsmSecretOptions {
  /** SSM parameter name per secret, e.g. /courtmastr/prod/volunteer-pin-pepper (SecureString). */
  readonly parameterNames: Partial<Record<SecretName, string>>;
  readonly client?: ParameterSender;
  readonly region?: string;
  /** How long a fetched value is reused in the warm container. Default 5 minutes. */
  readonly cacheTtlMs?: number;
  readonly clock?: Clock;
}

/** SSM SecureString parameters, decrypted with the function role's KMS grant, cached per container. */
export const ssmSecretProvider = (options: SsmSecretOptions): SecretProvider => {
  const client: ParameterSender = options.client ?? (new SSMClient({ region: options.region }) as unknown as ParameterSender);
  const ttl = options.cacheTtlMs ?? 5 * 60_000;
  const clock = options.clock ?? systemClock;
  const cache = new Map<SecretName, { value: Promise<string>; expiresAt: number }>();
  return {
    get: (name) => {
      const now = clock.now().getTime();
      const hit = cache.get(name);
      if (hit && hit.expiresAt > now) return hit.value;
      const parameterName = options.parameterNames[name];
      if (!parameterName) return Promise.reject(new Error(`Secret ${name} is not configured`));
      const value = client
        .send(new GetParameterCommand({ Name: parameterName, WithDecryption: true }))
        .then((out) => assertStrong(name, out.Parameter?.Value));
      // A failed fetch is not cached, so the next request retries.
      value.catch(() => cache.delete(name));
      cache.set(name, { value, expiresAt: now + ttl });
      return value;
    },
  };
};

/** Lambda wiring: SSM when *_PARAM names are configured, otherwise plain environment variables. */
export const secretProviderFromEnv = (env: NodeJS.ProcessEnv = process.env): SecretProvider => {
  const pepperParam = env.VOLUNTEER_PIN_PEPPER_PARAM;
  const sessionParam = env.VOLUNTEER_SESSION_SECRET_PARAM;
  if (pepperParam && sessionParam) {
    const githubParam = env.GITHUB_BUG_REPORT_TOKEN_PARAM;
    return ssmSecretProvider({
      parameterNames: { volunteerPinPepper: pepperParam, volunteerSessionKey: sessionParam, ...(githubParam ? { githubBugReportToken: githubParam } : {}) },
      region: env.AWS_REGION,
    });
  }
  return envSecretProvider(env);
};

/** Local-only defaults for the dev runner and tests. Never used by the Lambda entry point. */
export const LOCAL_DEV_SECRETS: Record<SecretName, string> = {
  volunteerPinPepper: 'local-dev-volunteer-pin-pepper-not-a-secret-0001',
  volunteerSessionKey: 'local-dev-volunteer-session-key-not-a-secret-0001',
  githubBugReportToken: 'local-dev-github-token-never-sent-anywhere-0001',
};
