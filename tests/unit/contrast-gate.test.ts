import { describe, expect, it } from 'vitest';

import { evaluateGate, nextBaseline } from '../../scripts/testing/contrast-gate.mjs';

const view = (over: Record<string, unknown> = {}) => ({ page: 'Login', width: 1440, fails: [], nonText: [], notCounted: [], ...over });
const textFail = { where: 'div', sample: 'x', fg: '#777777', bg: '#FFFFFF', ratio: 4.48, need: 4.5 };
const focusFail = { check: 'focus', where: 'button', sample: 'Save', fg: '#D5D8DE', bg: '#FFFFFF', ratio: 1.43 };

describe('contrast gate', () => {
  it('passes a clean run inside its baseline', () => {
    expect(evaluateGate([view({ notCounted: [1] })], { 'Login @1440': 1 })).toEqual({ ok: true, failures: [], unbaselined: [] });
  });

  it('fails on a text pair, a non-text pair, or more not-counted elements than the baseline', () => {
    const gate = evaluateGate([view({ fails: [textFail], nonText: [focusFail], notCounted: [1, 2] })], { 'Login @1440': 1 });
    expect(gate.ok).toBe(false);
    expect(gate.failures).toHaveLength(3);
    expect(gate.failures[1]).toContain('focus #D5D8DE on #FFFFFF is 1.43:1');
  });

  it('reports a page view with no baseline instead of failing it', () => {
    expect(evaluateGate([view({ page: 'New' })], {})).toEqual({ ok: true, failures: [], unbaselined: ['New @1440'] });
  });

  it('records new views and only lowers existing counts', () => {
    expect(nextBaseline([view({ notCounted: [1, 2, 3] }), view({ page: 'New', notCounted: [1] })], { 'Login @1440': 2 })).toEqual({ 'Login @1440': 2, 'New @1440': 1 });
    expect(nextBaseline([view({ notCounted: [] })], { 'Login @1440': 2 })).toEqual({ 'Login @1440': 0 });
  });
});
