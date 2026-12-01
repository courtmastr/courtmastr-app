// TO-07: the Playwright config must run every real spec and must not carry patterns for specs that no longer exist.
// Playwright matches a RegExp testMatch against the absolute file path, so this does the same over e2e/.
// @vitest-environment node
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import config from '../../playwright.config';

const ROOT = path.resolve(__dirname, '../..');
const TEST_DIR = path.resolve(ROOT, config.testDir ?? '.');
const TEST_FILE = /\.(spec|setup|teardown)\.ts$/;

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : walk(full);
    return TEST_FILE.test(entry.name) ? [full] : [];
  });

const testFiles = walk(TEST_DIR);
const projects = config.projects ?? [];

const patternsOf = (testMatch: unknown): unknown[] => (Array.isArray(testMatch) ? testMatch : [testMatch]);

describe('playwright.config.ts', () => {
  it('finds the e2e test files', () => {
    expect(testFiles.length).toBeGreaterThan(0);
  });

  it('uses only RegExp testMatch patterns (so this guard can evaluate them)', () => {
    for (const project of projects) {
      expect(project.testMatch, `project ${project.name} needs an explicit testMatch`).toBeDefined();
      for (const pattern of patternsOf(project.testMatch)) {
        expect(pattern, `project ${project.name}: ${String(pattern)}`).toBeInstanceOf(RegExp);
      }
    }
  });

  it('has no testMatch pattern that matches nothing', () => {
    const dead: string[] = [];
    for (const project of projects) {
      for (const pattern of patternsOf(project.testMatch)) {
        if (pattern instanceof RegExp && !testFiles.some((file) => pattern.test(file))) dead.push(`${project.name}: ${String(pattern)}`);
      }
    }
    expect(dead).toEqual([]);
  });

  it('assigns every e2e spec, setup and teardown file to at least one project', () => {
    const unmatched = testFiles
      .filter((file) =>
        !projects.some((project) => patternsOf(project.testMatch).some((pattern) => pattern instanceof RegExp && pattern.test(file))),
      )
      .map((file) => path.relative(ROOT, file));
    expect(unmatched).toEqual([]);
  });

  it('runs every non-compat spec in a feature-* project (the e2e-local CI gate)', () => {
    const feature = projects.filter((project) => project.name?.startsWith('feature-'));
    // Compat specs, the persona journeys and the mobile app (their own e2e-local steps), the deployed-environment smoke and the demo checks run elsewhere.
    const compatOnly = projects.filter((project) =>
      project.name?.startsWith('compat-') || project.name === 'personas' || project.name === 'mobile' || project.name === 'deployed-smoke' || project.name === 'demo-multiclub');
    const missing = testFiles
      .filter((file) => file.endsWith('.spec.ts'))
      .filter((file) => !compatOnly.some((project) => patternsOf(project.testMatch).some((p) => p instanceof RegExp && p.test(file))))
      .filter((file) => !feature.some((project) => patternsOf(project.testMatch).some((p) => p instanceof RegExp && p.test(file))))
      .map((file) => path.relative(ROOT, file));
    expect(missing).toEqual([]);
  });

  it('runs every persona journey in the personas project and nowhere else', () => {
    const matches = (name: string, file: string): boolean =>
      projects.filter((project) => project.name === name || (name === '*' && project.name !== 'personas'))
        .some((project) => patternsOf(project.testMatch).some((p) => p instanceof RegExp && p.test(file)));
    const journeys = testFiles.filter((file) => file.includes(`${path.sep}personas${path.sep}`));
    expect(journeys.length).toBeGreaterThanOrEqual(7);
    expect(journeys.filter((file) => !matches('personas', file)).map((file) => path.relative(ROOT, file))).toEqual([]);
    expect(journeys.filter((file) => matches('*', file)).map((file) => path.relative(ROOT, file))).toEqual([]);
  });
});
