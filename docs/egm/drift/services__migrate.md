## services/migrate/README.md

- [undocumented] README.md:17-28 (command table) lists only some flags. Flags the code accepts that the README never mentions:
  - extract: `--firestore-host`, `--project`, `--token`, `--auth-emulator`, `--storage-host`, `--bucket`, `--no-auth`, `--no-storage` (cli/main.ts:50-70).
  - transform: `--asset-base-url`, `--pin-secret`, `--pin-pepper`, `--approved-admins`, `--timezone` (cli/main.ts:99-108). The README never says how to pass the PIN pepper or the asset base URL.
  - load: `--fake`, `--region`, and the `DDB_ENDPOINT` env fallback (cli/load-command.ts:35-37). `load` creates the table only when an endpoint or `--fake` is given (cli/load-command.ts:43).
  - import-files: `--per-part` (cli/load-command.ts:53).
  - storage-copy: `--source-host`, `--token`, `--region`, `--s3-endpoint` (cli/storage-command.ts:13-19).
  - parity: `--tournaments`, `--out`, and an in-process mode `--table NAME --endpoint URL` (or `DDB_ENDPOINT`) used when `--api` is absent (cli/parity-command.ts:65-67,78,86). The `--out` file holds the player names, which the console hides.
  - reverse-delta: `--firestore-host`, `--project`, `--token`, `--endpoint` (cli/reverse-delta-command.ts:30,39-45).
- [undocumented] README.md:73-81 (blocking findings) leaves out checks the validator also blocks on: `missing_key`, `missing_type`, `enabled_volunteer_without_hash`, `registration_status_checked_in` and `platform_counters_missing` (src/validate.ts:73-74,86,99,101).
- [wording] README.md:79 says the validator blocks on "a participant without a registration". Only `match_participant_without_registration` (MatchState) is blocking (src/validate.ts:88). `bracket_participant_without_registration`, for BracketRecord participant rows, is non-blocking (src/validate.ts:94, `blocking=false`).
- [wording] README.md:27 says reverse-delta turns "every item changed after the cutover" into Firestore writes. The code writes back only Tournament, Category, Registration, TournamentPlayer, CheckIn, Court and MatchState items, plus whole bracket records for changed scopes (BracketScope). Every other item type is counted in `skipped` and not carried back (src/reverse-delta.ts:127-128, `default:` branch). The "72 h" window is not enforced anywhere. `--cutover` is the only bound.
