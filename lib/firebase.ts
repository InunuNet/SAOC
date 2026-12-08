import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';

import { resolveAuthDomain } from '@/lib/firebase-auth-domain';

const DEFAULT_AUTH_DOMAIN = process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN;

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: DEFAULT_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

let app: FirebaseApp;

export function getFirebaseApp(): FirebaseApp {
  if (!getApps().length) {
    // Browser only: on our own hosts the handler is served from the page's host (see
    // lib/firebase-auth-domain.ts); on the server there is no window, so the default stays.
    const hostname = typeof window === 'undefined' ? undefined : window.location.hostname;
    app = initializeApp({
      ...firebaseConfig,
      authDomain: resolveAuthDomain(hostname, DEFAULT_AUTH_DOMAIN),
    });
  } else {
    app = getApps()[0];
  }
  return app;
}
