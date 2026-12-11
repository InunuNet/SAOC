import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';

import { resolveAuthDomain } from '@/lib/firebase-auth-domain';

// In the browser the auth domain is the host the page is on (when it is one of ours), so the
// sign-in popup and iframe load from our own origin; server-side and on any other host it is the
// configured Firebase domain.
function firebaseConfig() {
  return {
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
    authDomain: resolveAuthDomain(
      typeof window === 'undefined' ? null : window.location.hostname,
      process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
    ),
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
  };
}

let app: FirebaseApp;

export function getFirebaseApp(): FirebaseApp {
  if (!getApps().length) {
    app = initializeApp(firebaseConfig());
  } else {
    app = getApps()[0];
  }
  return app;
}
