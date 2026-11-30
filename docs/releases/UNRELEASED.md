# Unreleased Draft

- Status: draft
- Package version: `1.1.0`
- Draft date: 2026-03-28

## Summary

This draft captures the known work that exists after the latest recorded production deploy. It is not a release note yet because the next semantic version has not been chosen in `package.json`.

## Highlights

- `origin/master` contains post-deploy branding polish that has been pushed but is not recorded as deployed.
- Local `master` contains a large unreleased stack including:
  - global players and organization platform
  - org dashboard, org profile, and org public home
  - player directory, search, and profile flows
  - super admin platform
  - event center redesign
  - match control redesign
  - SmartBracketView redesign
  - live scoring view and release-gate hardening
- Match Control auto-assign now waits for the floor repair, so players of a match that went on court before slice 2a can no longer be put on a second court when the page opens.

## API changes (competition core slice 2a)

- `force` without a non-blank `overrideReason` on court assignment or match start is now `422 OVERRIDE_REASON_REQUIRED` (it was accepted before).
- `POST /tournaments/{t}/matches/{m}/announce` is deprecated in favour of `POST /tournaments/{t}/courts/{c}/call`; it answers with `Deprecation` and `Sunset: Sat, 29 May 2027` headers.
- Call, replace and undo of a court call require `If-Match` (`428` without it).
- New tournament setting `requireCheckIn` (default off): players must be checked in today before they are called or put on a court. Tournaments that already took attendance today get it turned on.
- Undoing a check-in is per person: the player is absent in every event that day.
- Completing, archiving or deleting a tournament is refused (`409 MATCHES_ON_FLOOR`) while a match is called, on court or in progress.

## Verification

- Repo state inspected on 2026-03-28:
  - `git status --short --branch`
  - `git rev-list --count 96ead60..origin/master`
  - `git rev-list --count origin/master..HEAD`
- Current counts at inspection time:
  - `5` commits on `origin/master` after the latest deployed commit
  - `81` additional local commits after `origin/master`

## Deployment

- Not deployed
- Next action required before release:
  - choose the next semantic version
  - create `docs/releases/v<next-version>.md`
  - run `npm run verify:release`
  - deploy from clean release state

## Risks / Follow-Ups

- The current package version is still `1.1.0`, so the next production release must bump the version before deploy.
- This draft mixes pushed and local-only work; trim it into a concrete release scope before the next production deployment.
