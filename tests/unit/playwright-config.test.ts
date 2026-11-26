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
    const compatOnly = projects.filter((project) => project.name?.startsWith('compat-'));
    const missing = testFiles
      .filter((file) => file.endsWith('.spec.ts'))
      .filter((file) => !compatOnly.some((project) => patternsOf(project.testMatch).some((p) => p instanceof RegExp && p.test(file))))
      .filter((file) => !feature.some((project) => patternsOf(project.testMatch).some((p) => p instanceof RegExp && p.test(file))))
      .map((file) => path.relative(ROOT, file));
    expect(missing).toEqual([]);
  });
});
