## services/migrate/README.md

- [undocumented] README.md:17-28 (command table) lists only some flags. Flags the code accepts that the README never mentions:
  - extract: `--firestore-host`, `--project`, `--token`, `--auth-emulator`, `--storage-host`, `--bucket`, `--no-auth`, `--no-storage` (cli/main.ts:42-64).
  - transform: `--asset-base-url`, `--pin-secret`, `--pin-pepper`, `--approved-admins`, `--timezone` (cli/main.ts:99-107). The README never says how to pass the PIN pepper or the asset base URL.
  - load: `--fake`, `--region`, and the `DDB_ENDPOINT` env fallback (cli/load-command.ts:35-43). `load` also creates the table only when an endpoint or `--fake` is given (cli/load-command.ts:43).
  - import-files: `--per-part` (cli/load-command.ts:53).
  - storage-copy: `--source-host`, `--token`, `--region`, `--s3-endpoint` (cli/storage-command.ts:13-19).
  - parity: `--tournaments` and `--out` (cli/parity-command.ts:26,31). The `--out` file holds the player names, which the console hides.
  - reverse-delta: `--firestore-host`, `--project`, `--token`, `--endpoint` (cli/reverse-delta-command.ts:30,39-45).
- [undocumented] README.md:73-81 (blocking findings) leaves out checks the validator also blocks on: `missing_key`, `missing_type`, `enabled_volunteer_without_hash`, `registration_status_checked_in` and `platform_counters_missing` (src/validate.ts:71-77,96,99).
- [wording] README.md:79 says the validator blocks on "a participant without a registration". `match_participant_without_registration` is blocking (src/validate.ts:85). `bracket_participant_without_registration`, for BracketRecord participant rows, is non-blocking (src/validate.ts:91, `blocking=false`).
- [wording] README.md:27 says reverse-delta turns "every item changed after the cutover" into Firestore writes. The code writes back only Tournament, Category, Registration, TournamentPlayer, CheckIn, Court and MatchState items, plus whole bracket records for changed scopes. Every other item type is counted in `skipped` and not carried back (src/reverse-delta.ts:~95-100, `default:` branch). The "72 h" window is not enforced anywhere. `--cutover` is the only bound.
- [contract] README.md:26 shows `parity ... --api URL (--dev-token | --token REF)` as the only form, but the `USAGE` text in cli/main.ts:36 advertises "`--table NAME --endpoint URL` for in-process". `runParity` requires `--api` and has no `--table` path (cli/parity-command.ts:24). The usage string and the code disagree, and the README follows the code.
