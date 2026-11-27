# README drift backlog

Open README-vs-code divergences found by the EGM drift gate. Each report under `drift/` lists every item with its
README line and code location. Fix the README (or the code) and rerun the drift report to clear an entry.

| Folder | Report | stale-not-built | missing | contract | undocumented | wording |
|--------|--------|----:|----:|----:|----:|----:|
| `.` (root) | [drift/_root.md](drift/_root.md) | 1 | 3 | 3 | 3 | 5 |
| `.opencode` | [drift/.opencode.md](drift/.opencode.md) | 1 | 7 | 1 | 2 | 1 |
| `apps/mobile` | [drift/apps__mobile.md](drift/apps__mobile.md) | 1 | 1 | 0 | 0 | 0 |
| `docs` | [drift/docs.md](drift/docs.md) | 0 | 0 | 0 | 4 | 4 |
| `docs/debug-kb` | [drift/docs__debug-kb.md](drift/docs__debug-kb.md) | 1 | 1 | 2 | 1 | 1 |
| `docs/feature-rules` | [drift/docs__feature-rules.md](drift/docs__feature-rules.md) | 1 | 1 | 1 | 0 | 1 |
| `docs/testing` | [drift/docs__testing.md](drift/docs__testing.md) | 1 | 0 | 2 | 3 | 1 |
| `infra/terraform/aws` | [drift/infra__terraform__aws.md](drift/infra__terraform__aws.md) | 0 | 0 | 4 | 3 | 2 |
| `packages/domain` | [drift/packages__domain.md](drift/packages__domain.md) | 2 | 0 | 0 | 3 | 0 |
| `scripts/seed` | [drift/scripts__seed.md](drift/scripts__seed.md) | 0 | 0 | 1 | 4 | 1 |
| `services/migrate` | [drift/services__migrate.md](drift/services__migrate.md) | 0 | 0 | 1 | 2 | 2 |

Highest-impact items: the root README still describes a Firebase backend while the SPA runs on the `/v1` REST API
with Cognito, and `infra/terraform/aws/README.md` still says `publishPublicSnapshot` answers 503 although it is wired.
