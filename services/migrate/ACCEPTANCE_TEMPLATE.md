# Acceptance report template (spec 07 section 7)

Copy to the project files folder as `courtmastr-ga/acceptance/acceptance-<commit>.md`. Never commit a filled-in
report: the repository is public. Quote counts, never names.

## Run
- Commit:
- Date:
- Staging table:
- Run by:

## Transform report totals
- Mapped / merged / rejected by reason / warnings:
- `possible_duplicate` pairs:
- Calendar breaks (past, future):

## Parity (per check, with counts)
| Check | Checks | Mismatches |
|---|---|---|

- Past-day attendance: checked on the item set, not read back (validator `attendance_*` findings: count).

## Hand reconciliations
1.
2.
3.

## Rehearsals A and B (fresh and migrated)
| Step or race case | Fresh | Migrated | Time vs gate |
|---|---|---|---|

Gates: live scores p95 under 2 s, none over 5 s; calendar staff delay; public page within 5 s.

## Idle cost
- Staging at zero when idle:

## Open gaps (each with an owner)
-

## Go-live reminders
- Reset the admin and organizer passwords.
