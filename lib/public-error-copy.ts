// =============================================================
// lib/public-error-copy.ts
// Every visitor-facing string of the public error pages (app/(marketing), app/(nos), app/(shared)
// error.tsx and app/global-error.tsx). One block, so a wording change is a one-line edit. The voice
// is the 404's ("This orchid has left the bench."): short, warm, plain. Never add the error message,
// stack or digest here: those stay out of the visitor's sight.
// =============================================================

export const PUBLIC_ERROR_COPY = {
  heading: 'Something wilted on our side.',
  lede: 'This page didn’t load properly. Please try again, or head back to the home page.',
  retryLabel: 'Try again',
  homeLabel: 'Home',
  homeHref: '/',
  pageTitle: 'Something went wrong',
} as const;
