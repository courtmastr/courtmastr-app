// @vitest-environment node
// Issue 205: the header expectation file stays equal to the CloudFront security policy in Terraform, so a policy
// change without the check (or the other way round) fails here, with no network call.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkHeaders, loadExpected, parseCsp, run } from '../../scripts/testing/security-headers.mjs';

const root = path.resolve(__dirname, '..', '..');
const cdnTf = (): Promise<string> => readFile(path.join(root, 'infra/terraform/aws/modules/cdn/main.tf'), 'utf8');
const apisTf = (): Promise<string> => readFile(path.join(root, 'infra/terraform/aws/modules/courtmastr/apis.tf'), 'utf8');

/** The text of the first `{ ... }` block that starts after `header`. */
const block = (text: string, header: string): string => {
  const start = text.indexOf(header);
  if (start === -1) throw new Error(`not found: ${header}`);
  const open = text.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error(`unbalanced block: ${header}`);
};

const attr = (text: string, name: string): string => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|[^\\s]+)`).exec(text);
  if (!m) throw new Error(`attribute not found: ${name}`);
  return m[2] ?? m[1];
};

/** Top-level string items of the CSP join() list in apis.tf; a nested join contributes its first string. */
const cspItems = (apis: string): string[] => {
  const list = block(apis.replace('content_security_policy = join("; ", [', 'CSP_LIST {'), 'CSP_LIST');
  const items: string[] = [];
  let depth = 0;
  let nestedFirst = false;
  for (const m of list.matchAll(/"((?:[^"\\]|\\.)*)"|\[|\]/g)) {
    if (m[0] === '[') {
      depth += 1;
      nestedFirst = true;
    } else if (m[0] === ']') depth -= 1;
    else if (depth === 0 && m[1] !== ' ') items.push(m[1]);
    else if (depth === 1 && nestedFirst) {
      items.push(`${m[1]} \${nested}`);
      nestedFirst = false;
    }
  }
  return items;
};

describe('security header expectations match Terraform (issue 205)', () => {
  it('match the CloudFront "security" response headers policy', async () => {
    const tf = await cdnTf();
    const policy = block(tf, 'resource "aws_cloudfront_response_headers_policy" "security"');
    const hsts = block(policy, 'strict_transport_security');
    const hstsValue = [`max-age=${attr(hsts, 'access_control_max_age_sec')}`, ...(attr(hsts, 'include_subdomains') === 'true' ? ['includeSubDomains'] : []), ...(attr(hsts, 'preload') === 'true' ? ['preload'] : [])].join('; ');
    const permissions = /header\s*=\s*"Permissions-Policy"\s*\n\s*value\s*=\s*"([^"]*)"/.exec(policy)?.[1];
    expect(policy).toContain('content_type_options');
    const expected = await loadExpected();
    expect(expected.headers).toEqual({
      'strict-transport-security': hstsValue,
      'x-content-type-options': 'nosniff',
      'x-frame-options': attr(block(policy, 'frame_options'), 'frame_option'),
      'referrer-policy': attr(block(policy, 'referrer_policy'), 'referrer_policy'),
      'permissions-policy': permissions,
    });
    // The CSP is var.content_security_policy plus this policy's frame-ancestors.
    expect(attr(block(policy, 'content_security_policy {'), 'content_security_policy')).toBe('${var.content_security_policy}; ${local.frame_ancestors.security}');
    const frameAncestors = /\bsecurity\s*=\s*"([^"]*)"/.exec(block(tf, 'frame_ancestors = {'))?.[1];
    expect(expected.csp.directives).toContain(frameAncestors);
  });

  it('match the CSP directives in modules/courtmastr/apis.tf', async () => {
    const items = cspItems(await apisTf());
    const fixed = items.filter((i) => !i.includes('${'));
    const withValues = Object.fromEntries(items.filter((i) => i.includes('${')).map((i) => [i.split(' ')[0], i.split(' ')[1]]));
    const expected = await loadExpected();
    expect(expected.csp.directives.filter((d) => !d.startsWith('frame-ancestors'))).toEqual(fixed);
    expect(expected.csp.directivesWithEnvironmentValues).toEqual(withValues);
  });

  it('cover the surfaces served under the security policy (default behavior and /v1/*)', async () => {
    const tf = await cdnTf();
    expect(attr(block(tf, 'default_cache_behavior'), 'response_headers_policy_id')).toBe('aws_cloudfront_response_headers_policy.security.id');
    const api = tf.slice(tf.indexOf('path_pattern               = "/v1/*"'));
    expect(attr(api, 'response_headers_policy_id')).toBe('aws_cloudfront_response_headers_policy.security.id');
    const expected = await loadExpected();
    expect(expected.surfaces.api.startsWith('/v1/')).toBe(true);
    // The API surface must not fall under a read-model behavior (those use the public_read policy).
    for (const p of ['/v1/public/tournaments/', '/v1/public/orgs/', '/v1/public/tid/']) expect(expected.surfaces.api.startsWith(p)).toBe(false);
  });
});

describe('security header check (issue 205)', () => {
  const good = async (): Promise<Record<string, string>> => {
    const e = await loadExpected();
    const csp = [...e.csp.directives, "connect-src 'self' https://cognito-idp.us-east-1.amazonaws.com", "form-action 'self' https://auth.example"].join('; ');
    return { ...e.headers, 'content-security-policy': csp };
  };

  it('passes a response with every expected header', async () => {
    expect(checkHeaders(await good(), await loadExpected())).toEqual([]);
  });

  it('names each missing or different header', async () => {
    const h = await good();
    delete h['x-frame-options'];
    h['referrer-policy'] = 'unsafe-url';
    h['content-security-policy'] = h['content-security-policy'].replace("object-src 'none'", "object-src *").replace("frame-ancestors 'none'; ", '');
    const problems = checkHeaders(h, await loadExpected());
    expect(problems).toEqual(
      expect.arrayContaining(['x-frame-options: missing', 'referrer-policy: expected "strict-origin-when-cross-origin", got "unsafe-url"', expect.stringContaining('object-src'), 'content-security-policy: frame-ancestors missing']),
    );
  });

  it('parses CSP directives regardless of spacing and order', () => {
    const d = parseCsp("  script-src   'self';default-src 'self' ;; ");
    expect([...d.entries()]).toEqual([
      ['script-src', "'self'"],
      ['default-src', "'self'"],
    ]);
  });

  it('fetches the shell, a public page and an API route', async () => {
    const headers = await good();
    const urls: string[] = [];
    const result = await run({
      base: 'https://app.example/',
      slug: 'spring open',
      fetchImpl: async (url) => {
        urls.push(url);
        return { status: url.endsWith('/health') ? 200 : 200, headers };
      },
    });
    expect(result.ok).toBe(true);
    expect(urls).toEqual(['https://app.example/', 'https://app.example/t/spring%20open', 'https://app.example/v1/public/health']);
  });
});
