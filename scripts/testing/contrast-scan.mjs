#!/usr/bin/env node
// Contrast and accessible-name scan (UI round 2, Item 27, issue #303). A stand-in for an axe scan without adding
// axe-core: it uses the repo's Playwright and Chromium's own accessibility tree.
//
// For every visible text element it computes the WCAG 2 contrast ratio of the text colour against the effective
// background (ancestors walked up to the first opaque background, alpha composited) and reports text under 4.5:1
// (3:1 for large text: 24px+, or 18.66px+ bold). It also reports form controls and buttons without an accessible
// name (Chromium's computed name) and pages without exactly one h1.
//
// Not counted (reported separately): disabled controls (WCAG 1.4.3 exempts them), text whose background is an image
// or gradient (the probe cannot know the colour behind it), and text with an ancestor at opacity 0.
//
// Env:
//   SCAN_BASE_URL         SPA origin (default http://localhost:3000)
//   SCAN_EMAIL            staff sign-in email (organizer or admin); SCAN_PASSWORD its password
//   SCAN_PLAYER_EMAIL     optional player account for the player dashboard and Account page; SCAN_PLAYER_PASSWORD
//   SCAN_SLUG             public slug of a live tournament (its id is looked up through the public API)
//   SCAN_WIDTHS           comma list (default 1440,390)
//   SCAN_OUT              markdown report path (default: stdout only)
//   SCAN_JSON_OUT         optional raw JSON results path
//   SCAN_ONLY             optional comma list of page-name fragments to scan (for example "registrations,match")
//   SCAN_LABEL            heading for the report run (default "scan")
//   SCAN_HEIGHT           optional viewport height (default 844 under 600px wide, else 900)
//   SCAN_SHOTS_DIR        optional folder for a full-page PNG of every page view
//   SCAN_LEAGUE_ID        optional league (a tournament with kind 'league') for the league staff screens
//   SCAN_LEAGUE_SESSION   optional session id in that league for the session screen
//   PW_CHROMIUM_PATH      Chromium binary; defaults to /opt/pw-browsers/chromium when that file exists
// Credentials are read from the environment only and never written to the report.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const env = (name, fallback = '') => (process.env[name] ?? '').trim() || fallback;
const BASE = env('SCAN_BASE_URL', 'http://localhost:3000').replace(/\/$/, '');
const SLUG = env('SCAN_SLUG');
const WIDTHS = env('SCAN_WIDTHS', '1440,390').split(',').map((w) => Number(w.trim())).filter((w) => w > 0);
const DEFAULT_CHROMIUM = '/opt/pw-browsers/chromium';
const executablePath = env('PW_CHROMIUM_PATH') || (existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : undefined);

const NAMED_ROLES = new Set([
  'button', 'checkbox', 'combobox', 'listbox', 'menuitemcheckbox', 'menuitemradio', 'radio', 'searchbox',
  'slider', 'spinbutton', 'switch', 'textbox', 'tab', 'ToggleButton', 'PopUpButton',
]);

/** Runs in the page: text contrast, h1 count. Kept self-contained (no closures over Node values). */
const probePage = () => {
  const parse = (value) => {
    const m = /rgba?\(([^)]+)\)/.exec(value || '');
    if (!m) return null;
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const over = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const lum = ({ r, g, b }) => {
    const c = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => {
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
  };
  const hex = ({ r, g, b }) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
  const isDisabled = (el) =>
    Boolean(el.closest('[disabled], [aria-disabled="true"], .v-btn--disabled, .v-input--disabled, .v-field--disabled, .v-list-item--disabled, .v-selection-control--disabled, .v-chip--disabled, .v-tab--disabled'));
  const describe = (el) => {
    const classes = Array.from(el.classList).filter((c) => !/^(v-theme--|router-link|data-v-)/.test(c)).slice(0, 4);
    const host = el.closest('[class*="v-"]');
    const hostClass = host && host !== el ? Array.from(host.classList).find((c) => c.startsWith('v-') && !c.startsWith('v-theme--')) : '';
    return `${el.tagName.toLowerCase()}${classes.length ? `.${classes.join('.')}` : ''}${hostClass ? ` (in .${hostClass})` : ''}`;
  };

  /**
   * Candidate backgrounds behind `el`: layers composited up to the first opaque one. A gradient contributes each of
   * its colour stops (the text is judged against the worst one); an image (url) makes the background unknown.
   */
  const backgrounds = (el) => {
    const layers = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      const image = style.backgroundImage;
      const color = parse(style.backgroundColor);
      let opaque = false;
      // Vuetify tonal/outlined variants paint their tint on an underlay child, not on the element itself.
      const underlay = node.querySelector(':scope > .v-chip__underlay, :scope > .v-btn__underlay, :scope > .v-alert__underlay, :scope > .v-card__underlay');
      if (underlay) {
        const u = getComputedStyle(underlay);
        const tint = parse(u.backgroundColor);
        const alpha = (tint?.a ?? 0) * Number(u.opacity || 0);
        if (tint && alpha > 0) layers.push({ stops: [{ ...tint, a: alpha }] });
      }
      if (image && image !== 'none') {
        if (/url\(/.test(image)) return { unknown: 'image background' };
        const stops = (image.match(/rgba?\([^)]+\)/g) ?? []).map(parse).filter(Boolean);
        if (!stops.length) return { unknown: 'image background' };
        // The gradient paints over the element's own background colour.
        layers.push({ stops });
        opaque = stops.every((s) => s.a >= 1);
      }
      if (!opaque && color && color.a > 0) {
        layers.push({ stops: [color] });
        opaque = color.a >= 1;
      }
      if (opaque) break;
    }
    let candidates = [{ r: 255, g: 255, b: 255, a: 1 }]; // the canvas
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      candidates = layers[i].stops.flatMap((stop) => candidates.map((below) => over(stop, below)));
      if (candidates.length > 64) candidates = candidates.slice(0, 64);
    }
    return { colors: candidates, gradient: layers.some((l) => l.stops.length > 1) };
  };

  const fails = [];
  const notCounted = [];
  let checked = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const el = text.parentElement;
    if (!el || seen.has(el) || !text.textContent.trim()) continue;
    seen.add(el);
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName)) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const style = getComputedStyle(el);
    if (style.clipPath !== 'none' && /inset\(50%|circle\(0/.test(style.clipPath)) continue;
    if (el.closest('.v-overlay:not(.v-overlay--active)')) continue;
    const sample = text.textContent.trim().replace(/\s+/g, ' ').slice(0, 40);
    const fg = parse(style.color);
    if (!fg) continue;
    if (isDisabled(el)) {
      notCounted.push({ reason: 'disabled control', where: describe(el), sample });
      continue;
    }
    const bg = backgrounds(el);
    if (bg.unknown) {
      notCounted.push({ reason: bg.unknown, where: describe(el), sample });
      continue;
    }
    checked += 1;
    // Worst case across the candidate backgrounds (one unless a gradient is behind the text).
    let worst = null;
    for (const color of bg.colors) {
      const fgSolid = over(fg, color);
      const value = ratio(fgSolid, color);
      if (!worst || value < worst.value) worst = { value, fgSolid, color };
    }
    const size = parseFloat(style.fontSize);
    const bold = Number(style.fontWeight) >= 700;
    const large = size >= 24 || (size >= 18.66 && bold);
    const need = large ? 3 : 4.5;
    if (worst.value + 1e-6 < need) {
      fails.push({
        where: describe(el),
        sample,
        fg: hex(worst.fgSolid),
        bg: `${hex(worst.color)}${bg.gradient ? ' (gradient stop)' : ''}`,
        ratio: Math.round(worst.value * 100) / 100,
        need,
        size: Math.round(size * 10) / 10,
        bold,
      });
    }
  }

  // Tap targets under 44px on phone widths (R4): buttons, pager buttons and field clear icons.
  const smallTargets = [];
  if (window.innerWidth < 600) {
    for (const el of document.querySelectorAll('.v-btn, .v-field__clearable > .v-icon, .v-pagination__item .v-btn')) {
      if (!el.checkVisibility({ visibilityProperty: true }) || isDisabled(el)) continue;
      if (el.closest('.v-overlay:not(.v-overlay--active)')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      if (Math.round(Math.min(rect.width, rect.height)) < 44) {
        smallTargets.push({ where: describe(el), sample: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30), size: `${Math.round(rect.width)}x${Math.round(rect.height)}` });
      }
    }
  }

  const h1s = Array.from(document.querySelectorAll('h1, [role="heading"][aria-level="1"]')).filter((h) => h.checkVisibility({ visibilityProperty: true }) || h.matches('.d-sr-only, .sr-only, .v-sr-only'));
  return {
    checked,
    fails,
    notCounted,
    smallTargets,
    h1: h1s.map((h) => h.textContent.trim().replace(/\s+/g, ' ').slice(0, 60)),
    dark: Boolean(document.querySelector('.v-theme--courtmasterDarkTheme')),
  };
};

/** Controls Chromium exposes with an empty accessible name (the same tree screen readers read). */
const unnamedControls = async (page) => {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const out = [];
    for (const node of nodes) {
      if (node.ignored) continue;
      const role = node.role?.value ?? '';
      if (!NAMED_ROLES.has(role)) continue;
      const name = (node.name?.value ?? '').trim();
      if (name) continue;
      const disabled = (node.properties ?? []).some((p) => p.name === 'disabled' && p.value?.value === true);
      let where = '';
      let html = '';
      if (node.backendDOMNodeId) {
        try {
          const { node: dom } = await cdp.send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId });
          const attrs = dom.attributes ?? [];
          const attr = (n) => {
            const i = attrs.indexOf(n);
            return i >= 0 ? attrs[i + 1] : '';
          };
          const cls = attr('class').split(/\s+/).filter((c) => c && !c.startsWith('v-theme--')).slice(0, 3).join('.');
          where = `${dom.localName}${attr('type') ? `[type=${attr('type')}]` : ''}${cls ? `.${cls}` : ''}`;
          // Nearest ancestor with a component-specific class, so the row says which control it is.
          const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId });
          const { result } = await cdp.send('Runtime.callFunctionOn', {
            objectId: object.objectId,
            returnByValue: true,
            functionDeclaration: `function () {
              const generic = /^(v-(input|field|btn|selection-control|checkbox-btn|col|row|sheet|card|slider|locale)|d-|pa-|ma-|m[trblxy]?-|p[trblxy]?-|flex|align|justify|text-|v-theme)/;
              let near = '';
              for (let n = this.parentElement, depth = 0; n && depth < 8; n = n.parentElement, depth += 1) {
                near = Array.from(n.classList).find((x) => !generic.test(x)) || '';
                if (near) break;
              }
              const box = this.closest('.v-input, .v-btn, .v-slider') || this;
              return { near, html: box.outerHTML.replace(/\\s+/g, ' ').slice(0, 400) };
            }`,
          });
          if (result?.value?.near) where += ` (in .${result.value.near})`;
          html = result?.value?.html ?? '';
        } catch {
          where = '(node detached)';
        }
      }
      out.push({ role, where, disabled, html });
    }
    return out;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
};

const settle = async (page) => {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
  await page.waitForTimeout(800);
};

const signIn = async (page, email, password) => {
  await page.goto(`${BASE}/login`);
  await page.getByTestId('login-email').locator('input').fill(email);
  await page.getByTestId('login-password').locator('input').fill(password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 20_000 });
  await settle(page);
};

const tournamentId = async () => {
  if (!SLUG) return '';
  const response = await fetch(`${BASE}/v1/public/tournaments/${encodeURIComponent(SLUG)}`);
  if (!response.ok) throw new Error(`Could not look up tournament ${SLUG}: ${response.status}`);
  return (await response.json()).id;
};

const pageList = (id) => {
  const pub = SLUG
    ? ['schedule', 'pools', 'standings', 'bracket'].map((tab) => ({ name: `Public page (${tab})`, path: `/t/${SLUG}${tab === 'schedule' ? '' : `?tab=${tab}`}`, as: 'anon' }))
    : [];
  const staff = id
    ? [
        { name: 'Tournament dashboard', path: `/tournaments/${id}` },
        { name: 'Categories', path: `/tournaments/${id}/categories` },
        { name: 'Registrations', path: `/tournaments/${id}/registrations` },
        { name: 'Match Control', path: `/tournaments/${id}/match-control` },
        { name: 'Check-in', path: `/tournaments/${id}/checkin` },
        { name: 'Leaderboard', path: `/tournaments/${id}/leaderboard` },
        { name: 'Brackets', path: `/tournaments/${id}/brackets` },
        // The only screens on the dark theme (TournamentPublicShell); the app has no dark mode switch.
        { name: 'Public player view (dark shell)', path: `/tournaments/${id}/player`, as: 'anon' },
        { name: 'Hall of champions (dark shell)', path: `/tournaments/${id}/champions`, as: 'anon' },
      ]
    : [];
  const leagueId = env('SCAN_LEAGUE_ID');
  const session = env('SCAN_LEAGUE_SESSION');
  const league = leagueId
    ? [
        { name: 'League home', path: `/tournaments/${leagueId}/league` },
        ...(session ? [{ name: 'League session', path: `/tournaments/${leagueId}/league/sessions/${session}` }] : []),
      ]
    : [];
  return [
    { name: 'Login', path: '/login', as: 'anon' },
    ...pub,
    { name: 'Tournament list', path: '/tournaments' },
    ...staff,
    ...league,
    { name: 'Players', path: '/players' },
    { name: 'Organization staff', path: '/org/profile', tab: 'org-tab-staff' },
    { name: 'Account (staff)', path: '/profile' },
    { name: 'Player dashboard', path: '/dashboard', as: 'player' },
    { name: 'Account (player)', path: '/profile', as: 'player' },
  ];
};

const run = async () => {
  const staffEmail = env('SCAN_EMAIL');
  const staffPassword = env('SCAN_PASSWORD');
  const playerEmail = env('SCAN_PLAYER_EMAIL');
  const playerPassword = env('SCAN_PLAYER_PASSWORD', staffPassword);
  const id = await tournamentId();
  const shots = env('SCAN_SHOTS_DIR');
  if (shots) mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch({ executablePath });
  const results = [];
  try {
    for (const width of WIDTHS) {
      const contexts = {};
      const contextFor = async (as) => {
        if (contexts[as]) return contexts[as];
        const context = await browser.newContext({ viewport: { width, height: Number(env('SCAN_HEIGHT')) || (width < 600 ? 844 : 900) }, colorScheme: 'light' });
        const page = await context.newPage();
        if (as === 'staff' && staffEmail) await signIn(page, staffEmail, staffPassword);
        if (as === 'player' && playerEmail) await signIn(page, playerEmail, playerPassword);
        contexts[as] = page;
        return page;
      };
      const only = env('SCAN_ONLY').toLowerCase();
      for (const entry of pageList(id).filter((e) => !only || only.split(',').some((o) => e.name.toLowerCase().includes(o.trim())))) {
        const as = entry.as ?? 'staff';
        if (as === 'staff' && !staffEmail) continue;
        if (as === 'player' && !playerEmail) continue;
        const page = await contextFor(as);
        await page.goto(`${BASE}${entry.path}`);
        await settle(page);
        if (entry.tab) {
          await page.getByTestId(entry.tab).click();
          await settle(page);
        }
        const landed = new URL(page.url()).pathname;
        if (landed.startsWith('/login') && !entry.path.startsWith('/login')) {
          // A scan of the sign-in screen in place of the page would report the wrong page as clean.
          throw new Error(`${entry.name} redirected to the sign-in page; check SCAN_EMAIL / SCAN_PASSWORD and the local stack`);
        }
        const probe = await page.evaluate(probePage);
        const unnamed = await unnamedControls(page);
        if (shots) {
          const file = `${entry.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${width}.png`;
          await page.screenshot({ path: `${shots}/${file}`, fullPage: true });
        }
        results.push({ page: entry.name, path: [[id, '<id>'], [env('SCAN_LEAGUE_ID'), '<league>'], [env('SCAN_LEAGUE_SESSION'), '<session>']].reduce((p, [v, k]) => (v ? p.split(v).join(k) : p), entry.path), width, theme: probe.dark ? 'dark' : 'light', ...probe, unnamed });
        process.stderr.write(`${entry.name} @${width}: ${probe.fails.length} contrast, ${unnamed.filter((u) => !u.disabled).length} unnamed, h1=${probe.h1.length}\n`);
      }
      await Promise.all(Object.values(contexts).map((p) => p.context().close()));
    }
  } finally {
    await browser.close();
  }
  return results;
};

const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

const report = (results) => {
  const lines = [];
  const label = env('SCAN_LABEL', 'scan');
  lines.push(`## ${label}`, '');
  lines.push(`Widths: ${WIDTHS.join(', ')}. Generated by \`node scripts/testing/contrast-scan.mjs\`.`, '');
  lines.push('| Page | Width | Theme | Text checked | Contrast fails | Not counted | Unnamed controls | h1 count | Tap targets < 44px |', '|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const unnamed = r.unnamed.filter((u) => !u.disabled).length;
    lines.push(`| ${esc(r.page)} | ${r.width} | ${r.theme} | ${r.checked} | ${r.fails.length} | ${r.notCounted.length} | ${unnamed} | ${r.h1.length}${r.h1.length === 1 ? '' : ' (needs 1)'} | ${r.width < 600 ? (r.smallTargets ?? []).length : '-'} |`);
  }
  const totals = results.reduce((t, r) => ({ fails: t.fails + r.fails.length, unnamed: t.unnamed + r.unnamed.filter((u) => !u.disabled).length, h1: t.h1 + (r.h1.length === 1 ? 0 : 1) }), { fails: 0, unnamed: 0, h1: 0 });

  // Distinct failing styles: same element shape, colours and size, across pages and widths.
  const styles = new Map();
  for (const r of results) {
    for (const f of r.fails) {
      const key = `${f.where}|${f.fg}|${f.bg}|${f.size}`;
      const entry = styles.get(key) ?? { ...f, pages: new Set(), count: 0 };
      entry.pages.add(`${r.page} @${r.width}`);
      entry.count += 1;
      styles.set(key, entry);
    }
  }
  lines.push('', `Totals: ${totals.fails} contrast failures in ${styles.size} distinct styles, ${totals.unnamed} unnamed controls, ${totals.h1} page views without exactly one h1.`, '');
  if (styles.size) {
    lines.push('### Contrast failures by style', '', '| Element | Text | Colour on background | Ratio (needs) | Size | Seen on |', '|---|---|---|---|---|---|');
    for (const s of [...styles.values()].sort((a, b) => b.count - a.count)) {
      lines.push(`| \`${esc(s.where)}\` | ${esc(s.sample)} | ${s.fg} on ${s.bg} | ${s.ratio} (${s.need}) | ${s.size}px${s.bold ? ' bold' : ''} | ${esc([...s.pages].slice(0, 4).join(', '))}${s.pages.size > 4 ? ` +${s.pages.size - 4}` : ''} (${s.count}x) |`);
    }
    lines.push('');
  }
  const unnamed = new Map();
  for (const r of results) {
    for (const u of r.unnamed.filter((x) => !x.disabled)) {
      const key = `${u.role}|${u.where}`;
      const entry = unnamed.get(key) ?? { ...u, pages: new Set() };
      entry.pages.add(`${r.page} @${r.width}`);
      unnamed.set(key, entry);
    }
  }
  if (unnamed.size) {
    lines.push('### Controls without an accessible name', '', '| Role | Element | Seen on |', '|---|---|---|');
    for (const u of unnamed.values()) lines.push(`| ${u.role} | \`${esc(u.where)}\` | ${esc([...u.pages].join(', '))} |`);
    lines.push('');
  }
  const h1 = results.filter((r) => r.h1.length !== 1);
  if (h1.length) {
    lines.push('### Pages without exactly one h1', '', '| Page | Width | h1 found |', '|---|---|---|');
    for (const r of h1) lines.push(`| ${esc(r.page)} | ${r.width} | ${r.h1.length ? esc(r.h1.join(' / ')) : 'none'} |`);
    lines.push('');
  }
  const targets = new Map();
  for (const r of results) {
    for (const t of r.smallTargets ?? []) {
      const key = `${t.where}|${t.size}`;
      const entry = targets.get(key) ?? { ...t, pages: new Set() };
      entry.pages.add(`${r.page} @${r.width}`);
      targets.set(key, entry);
    }
  }
  if (targets.size) {
    lines.push('### Tap targets under 44px (phone widths)', '', '| Element | Label | Size | Seen on |', '|---|---|---|---|');
    for (const t of targets.values()) lines.push(`| \`${esc(t.where)}\` | ${esc(t.sample)} | ${t.size} | ${esc([...t.pages].join(', '))} |`);
    lines.push('');
  }
  const skipped = new Map();
  for (const r of results) {
    for (const n of r.notCounted) {
      const key = `${n.reason}|${n.where}`;
      const entry = skipped.get(key) ?? { ...n, count: 0 };
      entry.count += 1;
      skipped.set(key, entry);
    }
  }
  if (skipped.size) {
    lines.push('### Not counted', '', '| Reason | Element | Example text | Times |', '|---|---|---|---|');
    for (const n of [...skipped.values()].sort((a, b) => b.count - a.count).slice(0, 40)) lines.push(`| ${n.reason} | \`${esc(n.where)}\` | ${esc(n.sample)} | ${n.count} |`);
    if (skipped.size > 40) lines.push(`| ... | ${skipped.size - 40} more element shapes | | |`);
    lines.push('');
  }
  return lines.join('\n');
};

const results = await run();
const markdown = report(results);
const out = env('SCAN_OUT');
if (out) writeFileSync(out, `${markdown}\n`);
const jsonOut = env('SCAN_JSON_OUT');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2));
process.stdout.write(`${markdown}\n`);
