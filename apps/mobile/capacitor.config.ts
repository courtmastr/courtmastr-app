import type { CapacitorConfig } from '@capacitor/cli';

// One app for players and scorers. Native projects (ios/, android/) are created with `npx cap add ios|android`
// on a machine with Xcode or Android Studio; `npm run cap:sync` copies the web build into them.
const config: CapacitorConfig = {
  appId: 'com.courtmastr.app',
  appName: 'CourtMastr',
  webDir: 'dist',
  backgroundColor: '#0b0f14',
  ios: { contentInset: 'never' },
  android: { allowMixedContent: false },
  plugins: {
    PushNotifications: { presentationOptions: ['badge', 'sound', 'alert'] },
  },
};

export default config;
