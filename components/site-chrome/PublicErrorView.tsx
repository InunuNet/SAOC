'use client';

// =============================================================
// components/site-chrome/PublicErrorView.tsx
// The public error state (500) for SAOC and the National Orchid Show. It renders PublicErrorHero, the
// layout every public error page shares with the 404s, so a 500 and a 404 on one site differ only in
// their copy and actions. A client component (an error boundary must be one).
// Shows PUBLIC_ERROR_COPY plus one quotable line, "Error 500 (reference <digest>)", where the digest
// must pass PUBLIC_ERROR_DIGEST_PATTERN. Never the error message or stack.
// =============================================================

import { useEffect } from 'react';

import { Button } from '@/components/nos/Button';
import {
  NOS_ERROR_ACTION_CLASS,
  PublicErrorHero,
  SAOC_ERROR_PRIMARY_CLASS,
  SAOC_ERROR_SECONDARY_CLASS,
  type ErrorSite,
} from '@/components/site-chrome/PublicErrorHero';
import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';
import { useBrowserErrorSite } from '@/lib/public-error-site';

export type { ErrorSite };

export interface PublicErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

// The view takes the digest only, never the Error: its message and stack cannot reach the page.
interface PublicErrorViewProps {
  digest?: string;
  reset: () => void;
  /** `auto` reads the host in the browser: for app/(shared), which serves both sites. */
  site: ErrorSite | 'auto';
}

// Next emits a numeric hash string (or hex) as `error.digest`; anything else is not shown.
export const PUBLIC_ERROR_DIGEST_PATTERN = /^[0-9a-f]{1,64}$/i;

// null until the browser host is read (`auto` only): the first paint is then brand-neutral.
function useResolvedSite(site: ErrorSite | 'auto'): ErrorSite | null {
  const detected = useBrowserErrorSite();
  return site === 'auto' ? detected : site;
}

/** The digest if it has Next's shape, else undefined. Every boundary filters through this. */
export function safeDigest(value: unknown): string | undefined {
  return typeof value === 'string' && PUBLIC_ERROR_DIGEST_PATTERN.test(value) ? value : undefined;
}

function safeReference(digest: unknown): string | null {
  return safeDigest(digest) ?? null;
}

function SaocActions({ reset }: { reset: () => void }) {
  return (
    <>
      <button type="button" onClick={reset} className={SAOC_ERROR_PRIMARY_CLASS}>
        {PUBLIC_ERROR_COPY.retryLabel}
      </button>
      <a href={PUBLIC_ERROR_COPY.homeHref} className={SAOC_ERROR_SECONDARY_CLASS}>
        {PUBLIC_ERROR_COPY.homeLabel}
      </a>
    </>
  );
}

function NosActions({ reset }: { reset: () => void }) {
  return (
    <>
      <Button type="button" variant="primary" onClick={reset} className={NOS_ERROR_ACTION_CLASS}>
        {PUBLIC_ERROR_COPY.retryLabel}
      </Button>
      <Button
        as="a"
        href={PUBLIC_ERROR_COPY.homeHref}
        variant="ghost"
        className={NOS_ERROR_ACTION_CLASS}
      >
        {PUBLIC_ERROR_COPY.homeLabel}
      </Button>
    </>
  );
}

// What an unresolved site renders (server and first client render, or JS blocked): the approved
// heading and lede and a plain link home, in neutral system styling, with no site chrome or colours.
// "/" is the home page on every host. It is swapped for the branded page once the host is read.
function NeutralErrorFallback() {
  return (
    <div
      data-public-error={PUBLIC_ERROR_COPY.statusCode}
      data-public-error-neutral=""
      style={{ fontFamily: 'system-ui, sans-serif', padding: '3rem 1.5rem', maxWidth: '40rem' }}
    >
      <h1 style={{ fontSize: '2rem', fontWeight: 400, margin: '0 0 1rem' }}>
        {PUBLIC_ERROR_COPY.heading}
      </h1>
      <p style={{ margin: '0 0 1.5rem', lineHeight: 1.55 }}>{PUBLIC_ERROR_COPY.lede}</p>
      <a href={PUBLIC_ERROR_COPY.homeHref}>{PUBLIC_ERROR_COPY.homeLabel}</a>
    </div>
  );
}

/** Logs the digest only if it passes the filter; nothing else of the error is ever passed in. */
export function reportPublicError(digest: unknown): void {
  console.error(`[public] route error digest=${safeReference(digest) ?? 'none'}`);
}

export function PublicErrorView({ digest, reset, site }: PublicErrorViewProps) {
  useEffect(() => {
    // The server render failure itself is logged by Next on the server, tagged with the digest.
    reportPublicError(digest);
  }, [digest]);

  const resolved = useResolvedSite(site);
  if (resolved === null) return <NeutralErrorFallback />;
  return (
    <PublicErrorHero
      site={resolved}
      heading={PUBLIC_ERROR_COPY.heading}
      lede={PUBLIC_ERROR_COPY.lede}
      status={PUBLIC_ERROR_COPY.statusCode}
      reference={safeReference(digest)}
      actions={resolved === 'nos' ? <NosActions reset={reset} /> : <SaocActions reset={reset} />}
    />
  );
}
