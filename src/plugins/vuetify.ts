// Vuetify Configuration
import 'vuetify/styles';
import '@mdi/font/css/materialdesignicons.css';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';

// Custom theme for CourtMastr — Stadium Energy palette
// Status colours carry white text or sit as text on a light tint, so each one is the 700 shade that
// measures 4.5:1 or better against white (#303, design review R5).
const courtmasterTheme = {
  dark: false,
  colors: {
    primary: '#1D4ED8', // Royal Blue 700
    secondary: '#B45309', // Amber 700 (was Amber 600 #D97706, 3.2:1 with white)
    accent: '#B45309',
    error: '#DC2626',
    info: '#0369A1', // Sky 700 (was #0EA5E9, 2.8:1)
    success: '#15803D', // Green 700 (was #16A34A, 3.3:1)
    warning: '#C2410C', // Orange 700 (was #F97316, 2.8:1)
    background: '#F8FAFC',
    surface: '#FFFFFF',
    'on-primary': '#FFFFFF',
    'on-secondary': '#FFFFFF',
    'on-surface': '#0F172A',
    'on-background': '#0F172A',
    // Tournament status colors
    'tournament-active': '#15803D',
    'tournament-draft': '#475569',
    'tournament-registration': '#1D4ED8',
    'tournament-completed': '#475569',
    // Match status colors
    'match-scheduled': '#475569',
    'match-ready': '#B45309',
    'match-in-progress': '#15803D',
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
    primary: '#3B82F6', // Blue 500 (lighter for dark bg)
    secondary: '#F59E0B', // Amber 500 (lighter for dark bg)
    accent: '#F59E0B',
    error: '#DC2626',
    info: '#0EA5E9',
    success: '#16A34A',
    warning: '#F97316',
    background: '#0F172A',
    surface: '#1E293B',
    'on-primary': '#FFFFFF',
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
    VBtn: {
      variant: 'elevated',
      style: 'border-radius: 8px;',
      ripple: false,
    },
    VListItem: {
      ripple: false,
    },
    VCard: {
      style: 'border-radius: 12px;',
      elevation: 0,
      border: true,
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
    },
    VDialog: {
      scrim: 'black',
      scrimOpacity: 0.5,
    },
  },
});
