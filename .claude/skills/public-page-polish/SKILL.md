---
name: public-page-polish
description: Impeccable design rules for the CourtMastr public tournament page. Use for any work under src/features/public/ or on /t/:slug (critique, polish, typography, color, layout, hard design bans).
---

# Impeccable Design Skills: Public Tournament Page (`/t/:slug`)

The `pbakaus/impeccable` skill package (24 skills) is installed and governs all UI polish work on the public page. These skills are **mandatory** for any work touching `src/features/public/`.

### 1 One-Time Setup (Required Before First Polish Pass)

```bash
# Run once per project to create .impeccable.md design context
/impeccable teach
```

Without `.impeccable.md`, impeccable works blind on brand voice, audience intent, and aesthetic direction. Run this first.

### 2 Running a Full Critique on `/t/tnf`

```bash
# Start dev server (must be running)
npm run dev

# Run automated scanner on public feature files
npx impeccable --json src/features/public/

# Start live visual overlay server
npx impeccable live &
# Note the port printed (e.g., http://localhost:8400)
```

Then in Claude Code, use Playwright to inject the overlay:
```javascript
// Navigate to the page, then inject:
const s = document.createElement('script');
s.src = 'http://localhost:PORT/detect.js';
document.head.appendChild(s);
// Read console for [impeccable] prefixed findings
```

Invoke the critique skill: `/critique` (loads impeccable automatically, runs two independent assessments, synthesizes findings).

### 3 Known Active Issues on `/t/tnf` (as of 2026-11-27)

Issues confirmed by: `npx impeccable --json` + live detector + LLM review. Rows already fixed in the code have been removed.

| Issue | File | Severity | Skill to Fix |
|-------|------|----------|-------------|
| Inter font — 99% of text (banned for premium contexts) | `src/features/public/**/*.vue` | P2 | `/typeset` |
| Date group headers (11px) same size as match timestamps | `src/features/public/components/snapshot/ScheduleTab.vue` | P2 | `/layout` |
| Match cards show 4–6 badges — cognitive overload | `src/features/public/components/snapshot/ScheduleTab.vue` | P3 | `/distill` |

### 4 Skill Command Reference for This Page

| Command | When to Use on `/t/tnf` |
|---------|------------------------|
| `/impeccable teach` | One-time setup — creates `.impeccable.md` |
| `/critique` | Full design health check (runs scanner + LLM review) |
| `/polish` | Full pass after context exists — fixes everything in priority order |
| `/colorize` | Rethink the header gradient; derive tournament-specific color |
| `/typeset` | Replace Inter; fix title size; tighten type scale |
| `/shape` | Fix side-stripe on StandingsTab leader row; audit glow effects |
| `/layout` | Date group headers; card spacing; mobile density |
| `/distill` | Reduce badge count per match card; remove decorative animations |
| `/access` | Fix contrast failures; verify WCAG AA across dark theme |
| `/bolder` | Make tournament name and date more impactful on mobile |
| `/delight` | Add purposeful micro-interactions after core polish is done |
| `/overdrive` | Full aesthetic rethink if gradient header is replaced entirely |

### 5 Hard Rules for Public Page Work

**MUST NOT (impeccable BAN 1):** No `border-left` or `border-right` wider than 1px as a colored accent stripe on any card, list item, or callout. Replace with background tints, full borders, or status dots.

**MUST NOT (impeccable BAN 2):** No `background-clip: text` with a gradient fill on any text element.

**MUST NOT:** Use the purple-to-blue gradient (`#1d4ed8 → #7c3aed`) as a decorative background — it is the canonical AI design tell. Any redesign of the header must use a non-default palette.

**MUST NOT:** Use Inter as the only font for a premium public-facing page. Either push Barlow Condensed (already declared) into active use, or use `/typeset` to select a replacement.
