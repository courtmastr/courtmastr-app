// SNS mobile push (pay per publish, no fixed cost): one platform application per platform (APNs, APNs sandbox,
// FCM), created by Terraform when the owner provides the credentials. A platform without an application is off:
// createEndpoint answers null and the alert stays in the in-app inbox only.
import { CreatePlatformEndpointCommand, DeleteEndpointCommand, PublishCommand, SetEndpointAttributesCommand, SNSClient } from '@aws-sdk/client-sns';
import type { PushMessage, PushPlatform, PushSender } from './push';

export interface PushPlatformApplications {
  readonly apns?: string;
  readonly apnsSandbox?: string;
  readonly fcm?: string;
}

/** The SNSClient surface the sender needs (the real client, or a stub in tests). */
export interface SnsSender {
  send(command: object): Promise<unknown>;
}

const EXISTING_ENDPOINT = /Endpoint (arn:[^\s]+) already exists/;
const GONE_ERRORS = new Set(['EndpointDisabledException', 'EndpointDisabled', 'NotFoundException', 'NotFound']);

/** PUSH_APNS_ARN, PUSH_APNS_SANDBOX_ARN, PUSH_FCM_ARN (empty or unset = that platform is off). */
export const pushApplicationsFromEnv = (env: NodeJS.ProcessEnv): PushPlatformApplications => ({
  ...(env.PUSH_APNS_ARN ? { apns: env.PUSH_APNS_ARN } : {}),
  ...(env.PUSH_APNS_SANDBOX_ARN ? { apnsSandbox: env.PUSH_APNS_SANDBOX_ARN } : {}),
  ...(env.PUSH_FCM_ARN ? { fcm: env.PUSH_FCM_ARN } : {}),
});

/** The SNS message: one payload per platform (MessageStructure json). */
export const snsMessage = (platform: PushPlatform, apnsSandbox: boolean, message: PushMessage): string => {
  if (platform === 'android') {
    const fcm = { fcmV1Message: { message: { notification: { title: message.title, body: message.body }, data: message.data, android: { priority: 'high' } } } };
    return JSON.stringify({ default: message.body, GCM: JSON.stringify(fcm) });
  }
  const apns = { aps: { alert: { title: message.title, body: message.body }, sound: 'default' }, ...message.data };
  return JSON.stringify({ default: message.body, [apnsSandbox ? 'APNS_SANDBOX' : 'APNS']: JSON.stringify(apns) });
};

export class SnsPushSender implements PushSender {
  private readonly client: SnsSender;

  constructor(
    private readonly applications: PushPlatformApplications,
    client?: SnsSender,
    region?: string,
  ) {
    this.client = client ?? (new SNSClient({ region }) as unknown as SnsSender);
  }

  private applicationFor(platform: PushPlatform, apnsSandbox: boolean): string | undefined {
    if (platform === 'android') return this.applications.fcm;
    return apnsSandbox ? this.applications.apnsSandbox : this.applications.apns;
  }

  async createEndpoint(input: { platform: PushPlatform; apnsSandbox: boolean; token: string; userData: string }): Promise<string | null> {
    const application = this.applicationFor(input.platform, input.apnsSandbox);
    if (!application) return null;
    let endpointArn: string;
    try {
      const out = (await this.client.send(new CreatePlatformEndpointCommand({ PlatformApplicationArn: application, Token: input.token, CustomUserData: input.userData }))) as { EndpointArn?: string };
      if (!out.EndpointArn) throw new Error('CreatePlatformEndpoint returned no EndpointArn');
      endpointArn = out.EndpointArn;
    } catch (err) {
      // The token already has an endpoint with other attributes (a reinstall, another user on the same phone).
      const existing = EXISTING_ENDPOINT.exec(String((err as { message?: string }).message ?? ''))?.[1];
      if (!existing) throw err;
      endpointArn = existing;
    }
    // A reused endpoint may have been disabled by a past delivery failure; this token is current again.
    await this.client.send(new SetEndpointAttributesCommand({ EndpointArn: endpointArn, Attributes: { Enabled: 'true', Token: input.token, CustomUserData: input.userData } }));
    return endpointArn;
  }

  async publish(endpointArn: string, platform: PushPlatform, apnsSandbox: boolean, message: PushMessage): Promise<'sent' | 'gone'> {
    try {
      await this.client.send(new PublishCommand({ TargetArn: endpointArn, MessageStructure: 'json', Message: snsMessage(platform, apnsSandbox, message) }));
      return 'sent';
    } catch (err) {
      if (GONE_ERRORS.has(String((err as { name?: string }).name))) return 'gone';
      throw err;
    }
  }

  async deleteEndpoint(endpointArn: string): Promise<void> {
    // DeleteEndpoint is idempotent: deleting a gone endpoint succeeds.
    await this.client.send(new DeleteEndpointCommand({ EndpointArn: endpointArn }));
  }
}
