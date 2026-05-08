# CourtMastr Evidence Preservation Checklist

Use this checklist when collecting proof of CourtMastr authorship, release history, and public brand use. Store dated source files and exports outside the repo if they include private account, billing, or production secrets.

## Snapshot Naming

Use stable filenames that sort by date:

```text
YYYY-MM-DD_courtmastr_<area>_<description>.<ext>
```

Examples:

```text
2026-05-08_courtmastr_public_terms_page.png
2026-05-08_courtmastr_admin_match_control.png
2026-05-08_courtmastr_github_release_v2.18.1.pdf
```

## Website and UI Captures

- Home page
- About page
- Pricing page
- Terms page
- Privacy page
- Public tournament landing page
- Public schedule page
- Public scoring page
- Public bracket/results page
- Organizer dashboard
- Tournament setup workflow
- Registration workflow
- Check-in workflow
- Match Control workflow
- Live scoring workflow
- Overlay/OBS pages if used publicly

## Development and Release Records

- Git remote URL and current branch list
- Commit log covering first creation through current release
- Annotated release tags
- Pull request list and key PR pages
- CI run pages for production releases
- `docs/releases/` release notes
- `docs/deployment/LAST_DEPLOY.md`
- Firebase Hosting deployment history
- Domain registration record for public domains

## Brand Records

- Source logo files
- Exported logo files
- Brand color/type notes
- Social profile screenshots
- App store or PWA install screenshots if applicable
- Marketing copy drafts and publication dates
- Examples where `CourtMastr` appears near the SaaS offering

## Chain of Custody

For each evidence package, record:

- Collection date and time
- Collector name
- Source URL or file path
- Tool used to capture it
- SHA-256 hash for exported archives
- Notes about any redactions

## Hash Command

```bash
shasum -a 256 path/to/evidence-file.zip
```

Record the output next to the evidence package and keep a copy in a read-only location.
