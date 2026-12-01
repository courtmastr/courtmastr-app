// Vuetify Configuration
import 'vuetify/styles';
import '@mdi/font/css/materialdesignicons.css';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';

// Custom theme for CourtMastr — Stadium Energy palette
// Status colours carry white text or sit as text on a light tint. Tonal chips and alerts put the colour as text on
// a 12% tint of itself, where the 700 shades measure only 4.0-4.3:1, so the tinted ones use the 800 shade (5.6:1 or
// better on the tint) and red uses 700 (#303, design review R5; scripts/testing/contrast-scan.mjs).
const courtmasterTheme = {
  dark: false,
  colors: {
    primary: '#1D4ED8', // Royal Blue 700
    secondary: '#92400E', // Amber 800 (Amber 700 #B45309 was 4.1:1 as tonal chip text)
    accent: '#92400E',
    error: '#B91C1C', // Red 700 (Red 600 #DC2626 was 4.0:1 as tonal chip text)
    info: '#0369A1', // Sky 700 (was #0EA5E9, 2.8:1)
    success: '#166534', // Green 800 (Green 700 #15803D was 4.1-4.3:1 as tonal chip text)
    warning: '#9A3412', // Orange 800 (Orange 700 #C2410C was 4.2-4.4:1 as tonal chip text)
    background: '#F8FAFC',
    surface: '#FFFFFF',
    'on-primary': '#FFFFFF',
    'on-secondary': '#FFFFFF',
    'on-surface': '#0F172A',
    'on-background': '#0F172A',
    // Tournament status colors
    'tournament-active': '#166534',
    'tournament-draft': '#475569',
    'tournament-registration': '#1D4ED8',
    'tournament-completed': '#475569',
    // Match status colors
    'match-scheduled': '#475569',
    'match-ready': '#92400E',
    'match-in-progress': '#166534',
    'match-completed': '#0369A1',
  },
  variables: {
    // Secondary text (text-medium-emphasis) on white: 0.7 of #0F172A measures about 6:1 (0.6 was borderline).
    'medium-emphasis-opacity': 0.7,
  },
};

const courtmasterDarkTheme = {
  dark: true,
  colors: {
    // Blue 400 with dark text on it: Blue 500 was 4.2:1 as tonal button text on the dark surface (#303).
    primary: '#60A5FA',
    secondary: '#F59E0B', // Amber 500 (lighter for dark bg)
    accent: '#F59E0B',
    error: '#DC2626',
    info: '#0EA5E9',
    success: '#16A34A',
    warning: '#F97316',
    background: '#0F172A',
    surface: '#1E293B',
    'on-primary': '#0F172A',
    'on-secondary': '#FFFFFF',
    'on-surface': '#F8FAFC',
    'on-background': '#F8FAFC',
    'tournament-active': '#16A34A',
    'tournament-draft': '#64748B',
    'tournament-registration': '#3B82F6',
    'tournament-completed': '#475569',
    'match-scheduled': '#64748B',
    'match-ready': '#F59E0B',
    'match-in-progress': '#16A34A',
    'match-completed': '#0EA5E9',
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
    VBtn: {
      variant: 'flat',
      style: 'border-radius: 8px;',
      ripple: false,
    },
    VListItem: {
      ripple: false,
    },
    // Flat card with a 1px outline in the theme's border colour (see .v-card--variant-outlined in style.scss).
    VCard: {
      style: 'border-radius: 12px;',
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
