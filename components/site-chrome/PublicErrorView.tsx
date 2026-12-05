'use client';

// =============================================================
// components/site-chrome/PublicErrorView.tsx
// The public error state (500) for SAOC and the National Orchid Show. It renders PublicErrorHero, the
// layout every public error page shares with the 404s, so a 500 and a 404 on one site differ only in
// their copy and actions. A client component (an error boundary must be one).
// Shows PUBLIC_ERROR_COPY plus one quotable line, "Error 500 (reference <digest>)", where the digest
// must pass PUBLIC_ERROR_DIGEST_PATTERN. Never the error message or stack.
// =============================================================

import { useEffect, useSyncExternalStore } from 'react';

import { Button } from '@/components/nos/Button';
import {
  NOS_ERROR_ACTION_CLASS,
  PublicErrorHero,
  SAOC_ERROR_PRIMARY_CLASS,
  SAOC_ERROR_SECONDARY_CLASS,
  type ErrorSite,
} from '@/components/site-chrome/PublicErrorHero';
import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';
import { logFailureSafely } from '@/lib/safe-log';

export type { ErrorSite };

export interface PublicErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

interface PublicErrorViewProps extends PublicErrorProps {
  /** `auto` reads the host in the browser: for app/(shared), which serves both sites. */
  site: ErrorSite | 'auto';
}

export const PUBLIC_ERROR_DIGEST_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const NOS_HOST_ENV = process.env.NEXT_PUBLIC_NOS_SITE_URL;

function nosHostname(): string | null {
  if (!NOS_HOST_ENV) return null;
  try {
    return new URL(NOS_HOST_ENV).hostname;
  } catch {
    return null;
  }
}

function noopSubscribe(): () => void {
  return () => undefined;
}

function browserSite(): ErrorSite {
  const nos = nosHostname();
  return nos !== null && window.location.hostname === nos ? 'nos' : 'saoc';
}

function useResolvedSite(site: ErrorSite | 'auto'): ErrorSite {
  const detected = useSyncExternalStore(noopSubscribe, browserSite, () => 'saoc' as const);
  return site === 'auto' ? detected : site;
}

function safeReference(digest: unknown): string | null {
  return typeof digest === 'string' && PUBLIC_ERROR_DIGEST_PATTERN.test(digest) ? digest : null;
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
      <Button type="button" variant="on-dark" onClick={reset} className={NOS_ERROR_ACTION_CLASS}>
        {PUBLIC_ERROR_COPY.retryLabel}
      </Button>
      <Button
        as="a"
        href={PUBLIC_ERROR_COPY.homeHref}
        variant="ghost-on-dark"
        className={NOS_ERROR_ACTION_CLASS}
      >
        {PUBLIC_ERROR_COPY.homeLabel}
      </Button>
    </>
  );
}

export function PublicErrorView({ error, reset, site }: PublicErrorViewProps) {
  useEffect(() => {
    // Type label only, never error.message (it can carry visitor details). The server render
    // failure itself is logged by Next on the server, tagged with the same digest.
    logFailureSafely(`[public] route error digest=${error.digest ?? 'none'}`, error);
  }, [error]);

  const resolved = useResolvedSite(site);
  return (
    <PublicErrorHero
      site={resolved}
      heading={PUBLIC_ERROR_COPY.heading}
      lede={PUBLIC_ERROR_COPY.lede}
      status={PUBLIC_ERROR_COPY.statusCode}
      reference={safeReference(error.digest)}
      actions={resolved === 'nos' ? <NosActions reset={reset} /> : <SaocActions reset={reset} />}
    />
  );
}
