'use client';

// =============================================================
// components/site-chrome/PublicErrorView.tsx
// The public error state for SAOC and the National Orchid Show. A client component (an error
// boundary must be one), so it cannot import the server-only heroes. It renders the same DOM and
// classes as their typographic variants (PageHero `data-page-hero-variant="type"`, NosHero
// `data-nos-hero-variant="type"`) and the same action classes as the 404 pages, so the visuals
// come from the approved handoff and nothing new is added.
// Shows only PUBLIC_ERROR_COPY: never the error message, stack or digest.
// =============================================================

import { useEffect, useSyncExternalStore } from 'react';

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
  'font-sans text-[14px] font-medium border border-accent bg-accent px-6 py-3 text-ink transition-colors duration-150 hover:bg-accent-soft outline-ivory focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ivory focus-visible:outline-offset-[3px]';
const SECONDARY_CLASS =
  'font-sans text-[14px] font-medium border border-ivory/40 px-6 py-3 text-ivory transition-colors duration-150 hover:bg-ivory/10 outline-ivory focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ivory focus-visible:outline-offset-[3px]';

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

function SaocErrorSection({ reset }: { reset: () => void }) {
  return (
    <section
      data-page-hero
      data-page-hero-variant="type"
      className="relative isolate flex items-center overflow-hidden bg-primary-800"
    >
      <div
        data-page-hero-copy
        className="relative z-10 flex w-full flex-col items-start px-[var(--container-pad)] text-left lg:ml-[52%] lg:w-[min(48%,max(calc(var(--container-max)/2_-_2%),calc(var(--u)*651)))] lg:pl-0"
      >
        <h1 className="max-w-3xl font-serif tracking-[-0.015em] font-light leading-[1.05] text-ivory">
          {PUBLIC_ERROR_COPY.heading}
        </h1>
        <p data-page-hero-lede className="max-w-2xl font-sans leading-[1.55] text-ivory text-pretty">
          {PUBLIC_ERROR_COPY.lede}
        </p>
        <div className="mt-10 flex flex-wrap gap-4">
          <button type="button" onClick={reset} className={PRIMARY_CLASS}>
            {PUBLIC_ERROR_COPY.retryLabel}
          </button>
          <a href={PUBLIC_ERROR_COPY.homeHref} className={SECONDARY_CLASS}>
            {PUBLIC_ERROR_COPY.homeLabel}
          </a>
        </div>
      </div>
    </section>
  );
}

function NosErrorSection({ reset }: { reset: () => void }) {
  return (
    <section
      data-nos-hero="inner"
      data-nos-hero-variant="type"
      className="nos-on-dark nos-hero nos-hero-inner nos-hero-type"
    >
      <div className="nos-hero-copy">
        <h1 className="nos-hero-title">{PUBLIC_ERROR_COPY.heading}</h1>
        <p data-nos-hero-lede="" data-nos-hero-text="lede" className="nos-hero-lede">
          {PUBLIC_ERROR_COPY.lede}
        </p>
        <div className="nos-hero-actions">
          <Button type="button" variant="on-dark" onClick={reset}>
            {PUBLIC_ERROR_COPY.retryLabel}
          </Button>
          <Button as="a" href={PUBLIC_ERROR_COPY.homeHref} variant="ghost-on-dark">
            {PUBLIC_ERROR_COPY.homeLabel}
          </Button>
        </div>
      </div>
    </section>
  );
}

export function PublicErrorView({ error, reset, site }: PublicErrorViewProps) {
  useEffect(() => {
    // Type label only, never error.message (it can carry visitor details). The server render
    // failure itself is logged by Next on the server, tagged with the same digest.
    logFailureSafely(`[public] route error digest=${error.digest ?? 'none'}`, error);
  }, [error]);

  const resolved = useResolvedSite(site);
  return resolved === 'nos' ? <NosErrorSection reset={reset} /> : <SaocErrorSection reset={reset} />;
}
