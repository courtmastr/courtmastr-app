// Generates the CourtMastr app icon, Android adaptive icon and splash screens from the brand mark
// (src/assets/brand/courtmaster-mark.svg, "C · Scoreboard": ink ground, white strokes, scoreboard yellow).
// Renders with the repo's Playwright Chromium, so no image library is needed.
//
//   node apps/mobile/scripts/generate-icons.mjs [storeDir]
//
// storeDir (optional) also receives the Play Store 512 icon and the 1024x500 feature graphic.
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const INK = '#111318';
const YELLOW = '#FFD60A';
const WHITE = '#FFFFFF';

const here = dirname(fileURLToPath(import.meta.url));
const mobile = resolve(here, '..');
const res = join(mobile, 'android/app/src/main/res');
const ios = join(mobile, 'ios/App/App/Assets.xcassets');

// Mark geometry in its own 120x120 viewBox. Stroked bounds: x 4..116, y 10..106.
const MARK_W = 112;
const MARK_CX = 60;
const MARK_CY = 58;
const markPaths = (stroke) => `
  <g stroke="${stroke}" stroke-width="8" stroke-linecap="square" stroke-linejoin="miter" fill="none">
    <path d="M 80 26 L 48 26 L 48 58 L 80 58" />
    <path d="M 48 42 L 20 42 L 20 90 L 80 90" />
    <path d="M 20 66 L 8 66" />
    <rect x="80" y="14" width="32" height="24" rx="2" fill="${YELLOW}" />
    <rect x="80" y="46" width="32" height="24" rx="2" />
    <rect x="80" y="78" width="32" height="24" rx="2" />
  </g>`;

/** A mark of width `markW` centred at (cx, cy). */
const mark = (cx, cy, markW) => {
  const s = markW / MARK_W;
  return `<g transform="translate(${cx - MARK_CX * s} ${cy - MARK_CY * s}) scale(${s})">${markPaths(WHITE)}</g>`;
};

/** shape: 'square' (full bleed), 'rounded', 'circle' or 'none' (transparent). */
const iconSvg = (w, h, { shape = 'square', markFrac }) => {
  const ground = {
    square: `<rect width="${w}" height="${h}" fill="${INK}" />`,
    rounded: `<rect width="${w}" height="${h}" rx="${w * 0.18}" fill="${INK}" />`,
    circle: `<circle cx="${w / 2}" cy="${h / 2}" r="${w / 2}" fill="${INK}" />`,
    none: '',
  }[shape];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${ground}${mark(w / 2, h / 2, Math.min(w, h) * markFrac)}</svg>`;
};

const featureSvg = () => `
  <svg xmlns="http://www.w3.org/2000/svg" width="1024" height="500" viewBox="0 0 1024 500">
    <rect width="1024" height="500" fill="${INK}" />
    ${mark(250, 250, 230)}
    <text x="400" y="282" font-family="'Big Shoulders Display', sans-serif" font-weight="800" font-size="104" fill="${WHITE}">CourtMastr</text>
    <rect x="404" y="312" width="72" height="10" fill="${YELLOW}" />
  </svg>`;

const render = async (page, svg, w, h, out, transparent = false) => {
  mkdirSync(dirname(out), { recursive: true });
  await page.setViewportSize({ width: w, height: h });
  await page.setContent(
    `<html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@800&display=block"></head>` +
      `<body style="margin:0;background:transparent">${svg}</body></html>`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: out, omitBackground: transparent, clip: { x: 0, y: 0, width: w, height: h } });
  console.log(`wrote ${out.replace(`${mobile}/`, '')} ${w}x${h}`);
};

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
const SPLASH = {
  'drawable': [480, 320],
  'drawable-land-mdpi': [480, 320],
  'drawable-land-hdpi': [800, 480],
  'drawable-land-xhdpi': [1280, 720],
  'drawable-land-xxhdpi': [1600, 960],
  'drawable-land-xxxhdpi': [1920, 1280],
  'drawable-port-mdpi': [320, 480],
  'drawable-port-hdpi': [480, 800],
  'drawable-port-xhdpi': [720, 1280],
  'drawable-port-xxhdpi': [960, 1600],
  'drawable-port-xxxhdpi': [1280, 1920],
};

const main = async () => {
  const storeDir = process.argv[2] ? resolve(process.argv[2]) : null;
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  try {
    // iOS: one opaque 1024 icon; iOS applies its own corner mask.
    await render(page, iconSvg(1024, 1024, { markFrac: 0.6 }), 1024, 1024, join(ios, 'AppIcon.appiconset/AppIcon-512@2x.png'));

    // Android launcher icons. Adaptive foreground keeps the mark inside the 66dp safe circle of 108dp.
    for (const [d, k] of Object.entries(DENSITIES)) {
      const legacy = Math.round(48 * k);
      const fg = Math.round(108 * k);
      await render(page, iconSvg(legacy, legacy, { shape: 'rounded', markFrac: 0.6 }), legacy, legacy, join(res, `mipmap-${d}/ic_launcher.png`), true);
      await render(page, iconSvg(legacy, legacy, { shape: 'circle', markFrac: 0.56 }), legacy, legacy, join(res, `mipmap-${d}/ic_launcher_round.png`), true);
      await render(page, iconSvg(fg, fg, { shape: 'none', markFrac: 0.44 }), fg, fg, join(res, `mipmap-${d}/ic_launcher_foreground.png`), true);
    }

    // Splash screens: ink ground, mark at about a quarter of the short side.
    for (const name of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) {
      await render(page, iconSvg(2732, 2732, { markFrac: 0.22 }), 2732, 2732, join(ios, `Splash.imageset/${name}`));
    }
    for (const [dir, [w, h]] of Object.entries(SPLASH)) {
      await render(page, iconSvg(w, h, { markFrac: 0.28 }), w, h, join(res, `${dir}/splash.png`));
    }

    if (storeDir) {
      await render(page, iconSvg(512, 512, { markFrac: 0.6 }), 512, 512, join(storeDir, 'play-icon-512.png'));
      await render(page, featureSvg(), 1024, 500, join(storeDir, 'play-feature-graphic-1024x500.png'));
      await render(page, iconSvg(1024, 1024, { markFrac: 0.6 }), 1024, 1024, join(storeDir, 'app-store-icon-1024.png'));
    }
  } finally {
    await browser.close();
  }
};

main().catch((err) => {
  console.error('Error generating icons:', err);
  process.exit(1);
});
