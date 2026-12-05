import { notFound } from 'next/navigation';

/**
 * Dev-only trigger for the public error pages: throws a render error outside production so the
 * route group's error.tsx shows, and answers 404 on a production build so it can never be reached
 * on live. The thrown message is a marker the preview must never show to the visitor.
 */
export function throwUnlessProduction(label: string): never {
  if (process.env.NODE_ENV === 'production') notFound();
  throw new Error(`SECRET-PREVIEW-MARKER ${label}: this text must never appear on the page`);
}

/** The 404 preview. Identical in every environment: a production visitor just sees the real 404. */
export function previewNotFound(): never {
  notFound();
}
