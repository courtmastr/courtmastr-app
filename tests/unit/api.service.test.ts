import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, call, collectPages, isApiErrorWith, onUnauthorized, setApiToaster, toDate, toIso } from '@/services/api';
import { apiFail, apiOk } from '../setup/mockApi';

describe('api service', () => {
  afterEach(() => {
    setApiToaster(null);
  });

  it('returns data for a 2xx answer', async () => {
    await expect(call(Promise.resolve(apiOk({ id: 'x' })))).resolves.toEqual({ id: 'x' });
  });

  it('throws a typed ApiError from a problem document and toasts with the caller prefix', async () => {
    const toaster = vi.fn();
    setApiToaster(toaster);
    const failing = call(Promise.resolve(apiFail(409, { code: 'COURT_IN_USE', detail: 'Court 2 is in use' })), { toast: 'Failed to delete court' });

    const error = await failing.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: 'conflict', status: 409, code: 'COURT_IN_USE' });
    expect(isApiErrorWith(error, { code: 'COURT_IN_USE' })).toBe(true);
    expect(toaster).toHaveBeenCalledWith('error', 'Failed to delete court: Court 2 is in use');
  });

  it('stays quiet for expected statuses and when toasts are off', async () => {
    const toaster = vi.fn();
    setApiToaster(toaster);
    await expect(call(Promise.resolve(apiFail(404)), { quietStatuses: [404] })).rejects.toMatchObject({ kind: 'not_found' });
    await expect(call(Promise.resolve(apiFail(400)), { toast: false })).rejects.toMatchObject({ kind: 'bad_request' });
    expect(toaster).not.toHaveBeenCalled();
  });

  it('turns a thrown fetch into a network error and notifies 401 listeners', async () => {
    await expect(call(Promise.reject(new TypeError('fetch failed')), { toast: false })).rejects.toMatchObject({ kind: 'network', status: 0 });

    const listener = vi.fn();
    const off = onUnauthorized(listener);
    await expect(call(Promise.resolve(apiFail(401)), { toast: false })).rejects.toMatchObject({ kind: 'unauthorized' });
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('uses plain messages for server and upgrade errors', () => {
    expect(new ApiError(500, { detail: 'stack trace' }).userMessage).toBe('The server had a problem. Please try again.');
    expect(new ApiError(426).userMessage).toMatch(/new version of CourtMastr/);
    expect(new ApiError(422, { errors: [{ pointer: '/name', detail: 'Name is required' }] }).userMessage).toBe('Name is required');
  });

  it('collects every page of a cursor list', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ items: [1, 2], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [3], nextCursor: null });
    await expect(collectPages(fetchPage)).resolves.toEqual([1, 2, 3]);
    expect(fetchPage).toHaveBeenNthCalledWith(2, 'c1');
  });

  it('converts dates both ways', () => {
    expect(toDate('2026-01-02T03:04:05.000Z')?.toISOString()).toBe('2026-01-02T03:04:05.000Z');
    expect(toDate('nope')).toBeUndefined();
    expect(toIso(new Date('2026-01-02T00:00:00.000Z'))).toBe('2026-01-02T00:00:00.000Z');
    expect(toIso(null)).toBeUndefined();
  });
});
