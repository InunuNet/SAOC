'use client';

// =============================================================
// components/site-chrome/PublicErrorView.tsx
// The public error state for SAOC and the National Orchid Show: one layout (standard body
// background, h2 heading size, left-aligned in the page container) with per-site buttons. Colours
// and fonts switch by the `.nos-theme` scope, so the same tokens re-skin on NOS. A client component
// (an error boundary must be one), so it cannot import the server-only heroes.
// Shows only PUBLIC_ERROR_COPY: never the error message, stack or digest.
// =============================================================

import { useEffect, useSyncExternalStore, type ReactNode } from 'react';

import { Button } from '@/components/nos/Button';
import { PUBLIC_ERROR_COPY } from '@/lib/public-error-copy';
import { logFailureSafely } from '@/lib/safe-log';

export type ErrorSite = 'saoc' | 'nos';

export interface PublicErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

interface PublicErrorViewProps extends PublicErrorProps {
  /** `auto` reads the host in the browser: for app/(shared), which serves both sites. */
  site: ErrorSite | 'auto';
}

const NOS_HOST_ENV = process.env.NEXT_PUBLIC_NOS_SITE_URL;

const PRIMARY_CLASS =
  'font-sans text-[14px] font-medium border border-primary bg-primary inline-flex min-h-11 items-center justify-center rounded-[2px] px-[22px] py-[14px] tracking-[0.01em] text-ivory transition-colors duration-150 hover:bg-primary-800 outline-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ink focus-visible:outline-offset-[3px]';
const SECONDARY_CLASS =
  'font-sans text-[14px] font-medium border border-primary inline-flex min-h-11 items-center justify-center rounded-[2px] px-[22px] py-[14px] tracking-[0.01em] text-ink transition-colors duration-150 hover:bg-primary/10 outline-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ink focus-visible:outline-offset-[3px]';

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

function ErrorLayout({ children }: { children: ReactNode }) {
  return (
    <section data-public-error className="bg-parchment">
      <div className="mx-auto flex max-w-[var(--container-max)] flex-col items-start px-[var(--container-pad)] py-16 text-left lg:py-24">
        <h1 className="doc-h2 font-light! max-w-3xl">{PUBLIC_ERROR_COPY.heading}</h1>
        <p className="max-w-2xl font-sans text-[16px] leading-[1.55] text-ink text-pretty">
          {PUBLIC_ERROR_COPY.lede}
        </p>
        <div className="mt-8 flex flex-wrap gap-4">{children}</div>
      </div>
    </section>
  );
}

function SaocActions({ reset }: { reset: () => void }) {
  return (
    <>
      <button type="button" onClick={reset} className={PRIMARY_CLASS}>
        {PUBLIC_ERROR_COPY.retryLabel}
      </button>
      <a href={PUBLIC_ERROR_COPY.homeHref} className={SECONDARY_CLASS}>
        {PUBLIC_ERROR_COPY.homeLabel}
      </a>
    </>
  );
}

function NosActions({ reset }: { reset: () => void }) {
  return (
    <>
      <Button type="button" variant="primary" onClick={reset}>
        {PUBLIC_ERROR_COPY.retryLabel}
      </Button>
      <Button as="a" href={PUBLIC_ERROR_COPY.homeHref} variant="ghost">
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
    <ErrorLayout>
      {resolved === 'nos' ? <NosActions reset={reset} /> : <SaocActions reset={reset} />}
    </ErrorLayout>
  );
}
