#!/usr/bin/env node

import fs from 'node:fs';
import {
  LAST_DEPLOY_RECORD_PATH,
  assertCleanGitState,
  buildReleasePlan,
  getCurrentGitState,
  parseLatestProductionDeploy,
  readCurrentVersion,
  restorePreReleaseGeneratedFiles,
} from './release-utils.mjs';

const readLastDeploy = () => {
  const content = fs.readFileSync(LAST_DEPLOY_RECORD_PATH, 'utf8');
  const metadata = parseLatestProductionDeploy(content);

  if (!metadata.packageVersion || !metadata.commit || !metadata.releaseId) {
    throw new Error(`Unable to parse latest deploy metadata from ${LAST_DEPLOY_RECORD_PATH}.`);
  }

  return {
    content,
    metadata,
  };
};

const printPlan = (plan, latestDeploy) => {
  console.log(`Latest deployed release: ${latestDeploy.releaseId} (${latestDeploy.packageVersion})`);
  console.log(`Unreleased range: ${latestDeploy.commitShort}..${plan.gitState.headCommitShort}`);
  console.log(`Current package version: ${plan.currentVersion}`);
  console.log(`Recommended release type: ${plan.releaseType}`);
  console.log(`Recommended next version: ${plan.targetVersion}`);
  console.log(`Draft release note: ${plan.releaseNotesPath}`);
  console.log(`Changed files: ${plan.changedFiles.length}`);
  console.log(`Touched areas: ${plan.touchedAreas.join(', ') || 'release orchestration'}`);
  console.log('Reasons:');
  for (const reason of plan.reasons) {
    console.log(`- ${reason}`);
  }
};

const runPlanMode = () => {
  const { metadata } = readLastDeploy();
  restorePreReleaseGeneratedFiles();
  const gitState = getCurrentGitState();
  assertCleanGitState('release:plan', gitState);
  const currentVersion = readCurrentVersion();
  const plan = buildReleasePlan({
    lastDeploy: metadata,
    currentVersion,
    gitState,
  });

  printPlan(plan, metadata);
};

const mode = process.argv[2];

if (mode === 'plan') {
  runPlanMode();
} else {
  console.error('Usage: node scripts/release/release-cli.mjs plan');
  process.exit(1);
}
