import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger, REDACTED, redactText, setLogSink, toLogEntry, type LogEntry } from '@/utils/logger';
import { createClientErrorReporter, MAX_BATCH, MAX_PER_SESSION, toClientErrorEvent } from '@/services/clientErrors';

const NOW = new Date('2026-11-27T10:00:00.000Z');

describe('structured client logger', () => {
  afterEach(() => {
    setLogSink(null);
    vi.restoreAllMocks();
  });

  it('builds one entry: message from strings, objects merged into a redacted context, errors as fields', () => {
    const err = new TypeError('lookup failed for ann@example.com');
    const entry = toLogEntry('error', ['Save failed', 42, { tournamentId: 't1', email: 'ann@example.com', player: { firstName: 'Ann' } }, err], NOW);
    expect(entry).toMatchObject({
      level: 'error',
      message: 'Save failed 42',
      time: NOW.toISOString(),
      context: { tournamentId: 't1', email: REDACTED, player: { firstName: REDACTED }, error: { name: 'TypeError', message: 'lookup failed for [email]' } },
    });
  });

  it('masks tokens and emails in text', () => {
    expect(redactText('Bearer abc.def ann@x.io eyJa.eyJb.c cmv1~a~b')).toBe('Bearer [REDACTED] [email] [jwt] [volunteer-token]');
  });

  it('prints structured console output and sends only error entries to the sink', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const entries: LogEntry[] = [];
    setLogSink((entry) => entries.push(entry));
    logger.warn('Slow', { ms: 900 });
    logger.error('Broken', { code: 'X' });
    expect(warnSpy).toHaveBeenCalledWith('[warn] Slow', { ms: 900 });
    expect(errorSpy).toHaveBeenCalledWith('[error] Broken', { code: 'X' });
    expect(entries.map((e) => e.message)).toEqual(['Broken']);
  });
});

describe('client error reporter', () => {
  const entry = (message: string, context: Record<string, unknown> = {}): LogEntry => ({ level: 'error', message, context, time: NOW.toISOString() });

  it('maps API failure fields and keeps only the route pattern', () => {
    const event = toClientErrorEvent(
      entry('API call failed (500 INTERNAL_ERROR)', { status: 500, code: 'INTERNAL_ERROR', correlationId: 'abc-123', error: { name: 'ApiError', stack: 'at x' } }),
      '/tournaments/:tournamentId?tab=1#x',
    );
    expect(event).toEqual({
      level: 'error',
      message: 'API call failed (500 INTERNAL_ERROR)',
      occurredAt: NOW.toISOString(),
      errorName: 'ApiError',
      stack: 'at x',
      route: '/tournaments/:tournamentId',
      status: 500,
      code: 'INTERNAL_ERROR',
      correlationId: 'abc-123',
    });
    expect(toClientErrorEvent(entry('x', { status: 'bad', code: 'lower', correlationId: 'has space' }))).toEqual({ level: 'error', message: 'x', occurredAt: NOW.toISOString() });
  });

  it('batches entries into one request per flush, at most MAX_BATCH each', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const scheduled: (() => void)[] = [];
    const reporter = createClientErrorReporter({ send, release: '2.18.1', route: () => '/live', schedule: (flush) => scheduled.push(flush) });
    for (let i = 0; i < MAX_BATCH + 5; i += 1) reporter.report(entry(`e${i}`));
    expect(scheduled).toHaveLength(1);
    await reporter.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].events).toHaveLength(MAX_BATCH);
    expect(send.mock.calls[0][0].release).toBe('2.18.1');
    expect(send.mock.calls[0][0].events[0]).toMatchObject({ message: 'e0', route: '/live' });
    expect(send.mock.calls[1][0].events).toHaveLength(5);
  });

  it('stops after MAX_PER_SESSION entries and does not report its own failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi.fn().mockRejectedValue(new Error('offline'));
    const reporter = createClientErrorReporter({ send, schedule: () => undefined });
    for (let i = 0; i < MAX_PER_SESSION + 10; i += 1) reporter.report(entry(`e${i}`));
    await reporter.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    reporter.report(entry('late'));
    await reporter.flush();
    expect(send).toHaveBeenCalledTimes(1);
  });
});
