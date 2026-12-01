// Server messages: the spec's WsEnvelope {type, channel?, sentAt, requestId?, data}. Ordering is by the match
// `version` inside each event (clients drop versions they already hold); `seq` is not sent (ADR-001 R8 leaves it
// optional), so a reconnect always means refetch over REST, then resume.
export type EnvelopeType = 'subscribed' | 'unsubscribed' | 'matchUpdated' | 'courtUpdated' | 'standingsUpdated' | 'scheduleUpdated' | 'resync' | 'error' | 'pong';

export interface Envelope {
  readonly type: EnvelopeType;
  readonly channel?: string;
  readonly sentAt: string;
  readonly requestId?: string;
  readonly data?: unknown;
}

export const envelope = (type: EnvelopeType, now: Date, extra: { channel?: string; requestId?: string; data?: unknown } = {}): Envelope => ({
  type,
  ...(extra.channel ? { channel: extra.channel } : {}),
  sentAt: now.toISOString(),
  ...(extra.requestId ? { requestId: extra.requestId } : {}),
  ...(extra.data !== undefined ? { data: extra.data } : {}),
});

export type WsErrorCode = 'FORBIDDEN_CHANNEL' | 'INVALID_MESSAGE' | 'TOO_MANY_SUBSCRIPTIONS' | 'TOKEN_EXPIRED' | 'RATE_LIMITED';

export const errorEnvelope = (code: WsErrorCode, detail: string, now: Date, extra: { channel?: string; requestId?: string } = {}): Envelope =>
  envelope('error', now, { ...extra, data: { code, detail } });
