import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Guard for ADR-001 E4: @courtmastr/domain must stay pure (no Firebase / Vue / Pinia / AWS,
// no SPA aliases, no Node or network I/O) so it can run unchanged in the browser and Lambda.
const SRC_DIR = join(process.cwd(), 'packages', 'domain', 'src');
const FORBIDDEN = [
  /from\s+['"]firebase/,
  /from\s+['"]firebase-admin/,
  /from\s+['"]firebase-functions/,
  /from\s+['"]vue['"]/,
  /from\s+['"]pinia['"]/,
  /from\s+['"]@aws-sdk\//,
  /from\s+['"]brackets-manager['"]/,
  /from\s+['"]@\//,
  /from\s+['"]node:/,
  /\bfetch\(/,
  /\bconsole\./,
  /\blocalStorage\b/,
];

const listSourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? listSourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });

describe('@courtmastr/domain purity', () => {
  it('has no framework, SDK or I/O imports in src/', () => {
    const violations = listSourceFiles(SRC_DIR).flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return FORBIDDEN.filter((pattern) => pattern.test(text)).map((pattern) => `${file}: ${pattern}`);
    });
    expect(violations).toEqual([]);
  });
});
