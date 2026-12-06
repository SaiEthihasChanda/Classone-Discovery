import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Two Android apps from one codebase: Discovery (default) and Conferences (CAP_APP=conferences),
 * each with its own app id, web build and Android project folder.
 */
const shared: CapacitorConfig['plugins'] = {"FirebaseAuthentication":{"skipNativeAuth":true,"providers":["google.com"]}};

const conferences = process.env.CAP_APP === 'conferences';

const config: CapacitorConfig = conferences
  ? {
      appId: 'in.classonesystems.conferences',
      appName: 'ClassOne Conferences',
      webDir: 'dist-conferences',
      android: { path: 'android-conferences', allowMixedContent: false },
      plugins: shared,
    }
  : {
      appId: 'in.classonesystems.discovery',
      appName: 'ClassOne Discovery',
      webDir: 'dist',
      android: { allowMixedContent: false },
      plugins: shared,
    };

export default config;
