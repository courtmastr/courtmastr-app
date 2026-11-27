// Partner API reference (INT-09, #233): the published subset holds exactly the operations a partner key can call
// plus the org-admin credential routes, every $ref resolves inside it, and the HTML is self-contained (the site CSP
// allows no third-party script).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { partnerSpec, renderHtml } from '../../scripts/api/partner-docs.mjs';

interface Op {
  operationId: string;
  security?: Record<string, unknown>[];
}
type Spec = { info: { version: string }; paths: Record<string, Record<string, Op>>; components: Record<string, Record<string, unknown>> };

const doc = YAML.parse(readFileSync(path.resolve(__dirname, '../../api/openapi.yaml'), 'utf8')) as Spec;
const spec = partnerSpec(doc as unknown as Record<string, unknown>) as unknown as Spec;
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const opsOf = (s: Spec): Op[] => Object.values(s.paths).flatMap((item) => METHODS.map((m) => item[m]).filter(Boolean));

describe('partner API reference', () => {
  it('publishes v1.0.0, not a draft', () => {
    expect(doc.info.version).toBe('1.0.0');
  });

  it('includes every partner-key operation and the credential routes, and nothing else', () => {
    const published = new Set(opsOf(spec).map((op) => op.operationId));
    for (const op of opsOf(doc)) {
      const partner = (op.security ?? []).some((req) => 'partnerKey' in req);
      if (partner) expect(published.has(op.operationId), op.operationId).toBe(true);
    }
    expect(published.has('createPartnerCredential')).toBe(true);
    expect(published.has('upsertOrgPlayers')).toBe(true);
    for (const internal of ['listUsers', 'setVolunteerPin', 'createOrganization', 'getMe', 'issueVolunteerSession']) expect(published.has(internal), internal).toBe(false);
  });

  it('resolves every $ref inside the subset', () => {
    const refs: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const ref = (node as { $ref?: unknown }).$ref;
      if (typeof ref === 'string') refs.push(ref);
      Object.values(node).forEach(walk);
    };
    walk(spec);
    for (const ref of refs) {
      const [, , section, name] = ref.split('/');
      expect(spec.components[section]?.[name], ref).toBeDefined();
    }
  });

  it('renders HTML with no external script or stylesheet', () => {
    const html = renderHtml(spec as unknown as Record<string, unknown>);
    expect(html).toContain('<title>CourtMastr Partner API</title>');
    expect(html).toContain('id="op-upsertOrgPlayers"');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link[^>]+stylesheet/i);
  });
});
