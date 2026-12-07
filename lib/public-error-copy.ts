// =============================================================
// lib/public-error-copy.ts
// Every visitor-facing string of the public error pages (app/(marketing), app/(nos), app/(shared)
// error.tsx and app/global-error.tsx). One block, so a wording change is a one-line edit. The voice
// is the 404's ("This orchid has left the bench."): short, warm, plain. The digest is shown as an
// opaque reference visitors can quote (Brad, 5 Dec); the error message and stack never are, so never
// add them here.
// =============================================================

export const PUBLIC_ERROR_COPY = {
  heading: 'Something wilted on our side.',
  lede: 'This page didn’t load properly. Please try again, or head back to the home page.',
  retryLabel: 'Try again',
  homeLabel: 'Home',
  homeHref: '/',
  statusCode: 500,
  codeLabel: 'Error',
  referenceLabel: 'reference',
  pageTitle: 'Something went wrong',
} as const;

// The 404 strings of both sites, moved here unchanged from SaocNotFound.tsx and
// app/(nos)/national-show/not-found.tsx. The NOS lede drops the SAOC lede's second sentence, which
// points at SAOC society links the NOS page does not carry (R63). The status line reuses
// PUBLIC_ERROR_COPY.codeLabel, so a 404 reads "Error 404" where a 500 reads "Error 500".
export const PUBLIC_NOT_FOUND_COPY = {
  heading: 'This orchid has left the bench.',
  saocLede:
    'The page you’re looking for doesn’t exist or may have moved. Start from the home page or find a society near you.',
  nosLede: 'The page you’re looking for doesn’t exist or may have moved.',
  statusCode: 404,
} as const;
