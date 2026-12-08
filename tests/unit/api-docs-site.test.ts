// API reference site (scripts/api/docs-site.mjs). The public variant holds exactly the partner operations, every
// $ref resolves inside it, no maintainer notes or x-courtmastr extensions leak, every field and operation is
// documented, and the page loads only same-origin scripts (the site CSP is script-src 'self').
import { describe, expect, it } from 'vitest';
import { cleanText, coverage, loadSources, publishSpec, renderIndex, renderInit, type Sources } from '../../scripts/api/docs-site.mjs';

interface Op {
  operationId: string;
  security?: Record<string, unknown>[];
  description?: string;
}
type Spec = {
  info: { version: string; title: string; description: string };
  paths: Record<string, Record<string, Op>>;
  components: Record<string, Record<string, unknown>>;
  servers: { url: string }[];
};

const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const opsOf = (s: Spec): Op[] => Object.values(s.paths).flatMap((item) => METHODS.map((m) => item[m]).filter(Boolean));

const sources: Sources = await loadSources();
const full = sources.spec as unknown as Spec;
const pub = publishSpec(sources, 'public');
const internal = publishSpec(sources, 'internal');
const spec = pub.spec as unknown as Spec;

describe('API reference site', () => {
  it('builds both variants with no problems', () => {
    expect(pub.problems).toEqual([]);
    expect(internal.problems).toEqual([]);
  });

  it('publishes v1.0.0 with real server URLs', () => {
    expect(full.info.version).toBe('1.0.0');
    expect(spec.info.version).toBe('1.0.0');
    const urls = spec.servers.map((s) => s.url);
    expect(urls).toContain('https://courtmastr.com/v1');
    expect(urls.some((u) => u.includes('api.courtmastr.app'))).toBe(false);
  });

  it('public holds every partner-key operation and the credential routes, and nothing internal', () => {
    const published = new Set(opsOf(spec).map((op) => op.operationId));
    for (const op of opsOf(full)) {
      const partner = (op.security ?? []).some((req) => 'partnerKey' in req);
      if (partner) expect(published.has(op.operationId), op.operationId).toBe(true);
    }
    expect(published.has('createPartnerCredential')).toBe(true);
    expect(published.has('upsertOrgPlayers')).toBe(true);
    for (const op of ['listUsers', 'setVolunteerPin', 'createOrganization', 'getMe', 'issueVolunteerSession']) expect(published.has(op), op).toBe(false);
  });

  it('internal holds every operation', () => {
    expect(opsOf(internal.spec as unknown as Spec).length).toBe(opsOf(full).length);
  });

  it('resolves every $ref inside the public subset', () => {
    const refs: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const ref = (node as { $ref?: unknown }).$ref;
      if (typeof ref === 'string') refs.push(ref);
      Object.values(node).forEach(walk);
    };
    walk(spec);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const [, , section, name] = ref.split('/');
      expect(spec.components[section]?.[name], ref).toBeDefined();
    }
  });

  it('strips every x-courtmastr extension and internal wording', () => {
    for (const variant of [pub.spec, internal.spec]) {
      expect(JSON.stringify(variant)).not.toMatch(/x-courtmastr|x-websocket/);
      expect(coverage(variant).internalTerms).toEqual([]);
    }
  });

  it('documents every field and operation, and gives every public request an example', () => {
    for (const variant of [pub.spec, internal.spec]) {
      const cov = coverage(variant);
      expect(cov.undocumented).toEqual([]);
      expect(cov.thinOps).toEqual([]);
    }
    expect(coverage(pub.spec).noRequestExample).toEqual([]);
  });

  it('says who can call each operation in plain words', () => {
    const op = opsOf(spec).find((o) => o.operationId === 'upsertOrgPlayers');
    expect(op?.description).toMatch(/\*\*Who can call:\*\*.*Partner key/);
    expect(JSON.stringify(spec)).not.toContain('CourtMastr platform admin');
  });

  it('lists the error codes the API raises', () => {
    const codes = new Set(sources.errors.map((e) => e.code));
    for (const code of ['VALIDATION_FAILED', 'VERSION_CONFLICT', 'IDEMPOTENCY_KEY_REUSED', 'COURT_BUSY']) expect(codes.has(code), code).toBe(true);
    expect(spec.info.description).toContain('## Error codes');
    expect(spec.info.description).toContain('`IDEMPOTENCY_KEY_REUSED`');
  });

  it('drops ticket IDs and design-doc references from published text', () => {
    expect(cleanText('Locks the bracket (SEC-08, SEC-13).')).toBe('Locks the bracket.');
    expect(cleanText('SEC-04: never echoes the token.')).toBe('never echoes the token.');
    expect(cleanText('Bibs off for leagues (spec 05).')).toBe('Bibs off for leagues.');
    expect(cleanText('Day boundary (O17); null falls back.')).toBe('Day boundary; null falls back.');
    expect(cleanText('Enforced by the x-courtmastr-authz requirement.')).toBe("Enforced by the operation's access rule.");
  });

  it('loads only same-origin scripts and keeps the internal variant out of search engines', () => {
    const html = renderIndex({ title: 'CourtMastr API', description: 'd', variant: 'public' });
    const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) expect(src.startsWith('./'), src).toBe(true);
    expect(html).not.toMatch(/<script>(?!<\/script>)/);
    expect(html).not.toContain('noindex');
    expect(renderIndex({ title: 't', description: 'd', variant: 'internal' })).toContain('noindex');
    const init = renderInit({ servers: [{ url: 'https://courtmastr.com/v1' }], variant: 'public' });
    expect(init).toContain("window.location.origin + '/v1'");
    expect(init).not.toMatch(/https?:\/\/(?!courtmastr\.com)/);
  });
});
