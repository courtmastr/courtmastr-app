// @vitest-environment node
// The deployed WorkspaceConfig comes only from the environment Terraform sets (infra/terraform/aws): a missing value
// fails the cold start instead of falling back to the localhost defaults of the local runner.
import { describe, expect, it } from 'vitest';
import { workspaceConfigFromEnv } from '../src/integrations';

const deployed = {
  APP_ORIGINS: 'https://courtmastr.example, https://staging.courtmastr.example ,',
  PUBLIC_BASE_URL: 'https://courtmastr.example/v1/public/',
  ASSET_BASE_URL: 'https://courtmastr.example',
  WS_URL: 'wss://ws.courtmastr.example/v1',
};

describe('workspaceConfigFromEnv', () => {
  it('reads every value from the environment and trims trailing slashes', () => {
    expect(workspaceConfigFromEnv({ ...deployed, PUBLIC_WS_ENABLED: 'true' })).toEqual({
      appOrigins: ['https://courtmastr.example', 'https://staging.courtmastr.example'],
      publicBaseUrl: 'https://courtmastr.example/v1/public',
      assetBaseUrl: 'https://courtmastr.example',
      publicWsEnabled: true,
      wsUrl: 'wss://ws.courtmastr.example/v1',
    });
    expect(workspaceConfigFromEnv(deployed).publicWsEnabled).toBe(false);
  });

  it('fails closed when a value is missing instead of using localhost defaults', () => {
    for (const name of Object.keys(deployed)) {
      expect(() => workspaceConfigFromEnv({ ...deployed, [name]: ' ' })).toThrow(`Missing environment variable ${name}`);
    }
  });
});
