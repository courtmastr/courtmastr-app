// Vuetify Configuration
import 'vuetify/styles';
import '@mdi/font/css/materialdesignicons.css';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';

import { DARK, LIGHT } from '@/styles/tokens.gen';

// Direction C "Scoreboard" (redesign PR 1). Values come from src/styles/tokens.json (generated into tokens.gen.ts). The twelve status keys stay (screens
// reference them) but collapse to four tones: live, ready, problem, neutral. Tonal chips and alerts put the colour as
// text on a 12% tint of itself; every tone measures 4.5:1 or better there (scripts/testing/contrast-scan.mjs).
const courtmasterTheme = {
  dark: false,
  colors: {
    primary: LIGHT.primary,
    secondary: LIGHT.ready,
    accent: LIGHT.ready,
    error: LIGHT.problem,
    info: LIGHT.neutral,
    success: LIGHT.live,
    warning: LIGHT.ready,
    background: LIGHT.bg,
    surface: LIGHT.surface,
    'on-primary': LIGHT.onPrimary,
    'on-secondary': LIGHT.onPrimary,
    'on-surface': LIGHT.ink,
    'on-background': LIGHT.ink,
    'tournament-active': LIGHT.live,
    'tournament-draft': LIGHT.neutral,
    'tournament-registration': LIGHT.primary,
    'tournament-completed': LIGHT.neutral,
    'match-scheduled': LIGHT.neutral,
    'match-ready': LIGHT.ready,
    'match-in-progress': LIGHT.live,
    'match-completed': LIGHT.neutral,
  },
  variables: {
    'border-color': LIGHT.line,
    'border-opacity': 1,
    // Secondary text (text-medium-emphasis): 0.7 of the ink on white measures about 6:1.
    'medium-emphasis-opacity': 0.7,
  },
};

const courtmasterDarkTheme = {
  dark: true,
  colors: {
    primary: DARK.primary,
    secondary: DARK.primary,
    accent: DARK.primary,
    error: DARK.problem,
    info: DARK.muted,
    success: DARK.live,
    warning: DARK.primary,
    background: DARK.bg,
    surface: DARK.surface,
    'on-primary': DARK.onPrimary,
    'on-secondary': DARK.onPrimary,
    'on-surface': DARK.ink,
    'on-background': DARK.ink,
    'tournament-active': DARK.live,
    'tournament-draft': DARK.muted,
    'tournament-registration': DARK.primary,
    'tournament-completed': DARK.muted,
    'match-scheduled': DARK.muted,
    'match-ready': DARK.primary,
    'match-in-progress': DARK.live,
    'match-completed': DARK.muted,
  },
  variables: {
    'border-color': DARK.line,
    'border-opacity': 1,
  },
};

export default createVuetify({
  components,
  directives,
  theme: {
    defaultTheme: 'courtmasterTheme',
    themes: {
      courtmasterTheme,
      courtmasterDarkTheme,
    },
  },
  defaults: {
    global: {
      ripple: false,
    },
    // Spec 06 6a: flat surfaces. Buttons are filled without a shadow; screens mark secondary actions variant="text".
    // Radius and the disabled look come from tokens (.v-btn rules in style.scss).
    VBtn: {
      variant: 'flat',
      ripple: false,
    },
    VListItem: {
      ripple: false,
    },
    // Flat card with a 1px outline in the theme's border colour; radius from --cm-radius-card (style.scss).
    VCard: {
      variant: 'flat',
      elevation: 0,
      border: true,
    },
    VChip: {
      variant: 'tonal',
      size: 'small',
    },
    VTabs: {
      color: 'primary',
    },
    VTextField: {
      variant: 'outlined',
      density: 'comfortable',
    },
    VSelect: {
      variant: 'outlined',
      density: 'comfortable',
    },
    VDataTable: {
      hover: true,
      density: 'comfortable',
      fixedHeader: true,
    },
    VDialog: {
      scrim: 'black',
      scrimOpacity: 0.5,
    },
  },
});
