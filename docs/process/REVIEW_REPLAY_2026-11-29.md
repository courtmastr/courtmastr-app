# Review style replay, 2026-11-29

Four merged PRs were re-reviewed two ways, blind to later history, all on the same model.

- **Panel:** four persona reviewers per PR (backend correctness, security and authz, SPA and tests, integration architect). 16 agents.
- **Single:** one reviewer applying all four checklists, then one fresh verifier that tries to refute each finding. 8 agents.

| PR | Known later fix | Panel caught it | Single caught it | Panel distinct findings | Single findings (confirmed) | Panel tokens | Single + verifier tokens |
|---|---|---|---|---|---|---|---|
| #77 | #80 singles reassign crash | 3 of 4 personas | yes | 7 | 7 (5) | 472k | 233k |
| #94 | #96 stats read from wrong store | 3 of 4 personas | yes | about 12 | 5 (5) | 559k | about 263k |
| #314 | none known | n/a | n/a | about 8 | 4 (4) | 547k | 254k |
| #315 | none known | n/a | n/a | 6 | 2 (2) | 512k | 235k |
| Total | | | | about 33 | 18 (16) | 2.09M | about 0.99M |

## What it shows

- Both styles caught both defects that later needed a follow-up fix.
- The single reviewer found about half as many distinct issues at about half the tokens.
- The gap is mostly the security lens. On #94 the security persona alone raised four issues nobody else did.
- The backend, SPA and integration personas overlapped heavily. On #77 their three reports were near duplicates.
- The verifier refuted 2 of 18 single-reviewer findings (a dead code path). Three panel personas reported that same refuted issue unchecked.

## Limits

- Four PRs, one run each. Panel findings were not verified, so the panel count includes unknown false positives.
- Token counts include a fixed start-up cost of roughly 105k per agent.

## Decision basis

Merge the three overlapping personas into one general reviewer, keep security as a separate lens for risky changes, and add a verifier. See AGENTS.md section 15.
