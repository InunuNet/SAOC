'use client';

// =============================================================
// SAOC - components/ui/hero-carousel.tsx
// The hero carousel's behaviour, shared by the SAOC home hero (components/home/Hero.tsx) and the NOS hub hero
// (components/nos/NosHero.tsx): the 7s interval, the crossfade, the pause button, the slide buttons and the
// reduced-motion rule (WCAG 2.2.2: autoplay stops under prefers-reduced-motion, and follows live changes).
// `useHeroCarousel` holds the state; `HeroCarouselControls` is the control row. The NOS hub, whose copy is a
// Server Component, reaches the state through `HeroCarouselRoot` (the <section>) and its context.
// =============================================================

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Pause, Play } from 'lucide-react';

import { StudioHeroPicture } from '@/components/ui/StudioHeroPicture';
import { darkZoneVar } from '@/lib/hero-dark-zone';
import type { StudioHomeSlide } from '@/lib/hero-studio';

export const CAROUSEL_INTERVAL_MS = 7000;
export const CAROUSEL_FADE_MS = 1400;
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const CONTROL_FOCUS =
  'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ivory focus-visible:outline-offset-[3px]';

function subscribeReducedMotion(onChange: () => void): () => void {
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

export function slideLabel(index: number, total: number, subject: string): string {
  return `${index + 1} of ${total}${subject ? `: ${subject}` : ''}`;
}

export interface HeroCarouselState {
  activeIdx: number;
  leavingIdx: number | null;
  userPaused: boolean;
  setUserPaused: (update: (paused: boolean) => boolean) => void;
  activationCounts: readonly number[];
  reduceMotion: boolean;
  /** The first slide never fades in: an animated LCP element counts from the end of its animation. */
  fades: boolean;
  goTo: (next: number) => void;
  advance: () => void;
}

export function useHeroCarousel(count: number): HeroCarouselState {
  const [activeIdx, setActiveIdx] = useState(0);
  const [leavingIdx, setLeavingIdx] = useState<number | null>(null);
  const [userPaused, setUserPaused] = useState(false);
  const [activationCounts, setActivationCounts] = useState(() =>
    Array.from({ length: count }, () => 0),
  );
  const leaveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const reduceMotion = useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_MOTION_QUERY).matches,
    () => false,
  );
  useEffect(
    () => () => {
      clearTimeout(leaveTimer.current);
    },
    [],
  );

  // Keep the outgoing zoom running through its fade; remount an image on reactivation so it starts wide.
  const goTo = (next: number) => {
    if (next === activeIdx) return;
    clearTimeout(leaveTimer.current);
    setLeavingIdx(activeIdx);
    setActivationCounts((counts) => counts.map((n, i) => (i === next ? n + 1 : n)));
    setActiveIdx(next);
    leaveTimer.current = setTimeout(() => setLeavingIdx(null), CAROUSEL_FADE_MS);
  };
  return {
    activeIdx,
    leavingIdx,
    userPaused,
    setUserPaused,
    activationCounts,
    reduceMotion,
    fades: activeIdx !== 0 || leavingIdx !== null,
    goTo,
    advance: () => goTo((activeIdx + 1) % count),
  };
}

interface ControlSlide {
  key: string;
  alt: string;
}

/** Pause/Play precedes the indicators in DOM order. Under reduced motion there is no autoplay, so no controls. */
export function HeroCarouselControls({
  slides,
  state,
}: {
  slides: readonly ControlSlide[];
  state: HeroCarouselState;
}) {
  const { activeIdx, userPaused, setUserPaused, reduceMotion, goTo, advance } = state;
  if (reduceMotion) return null;
  return (
    <div data-hero-controls className="flex items-center gap-1">
      <button
        type="button"
        aria-label={userPaused ? 'Play' : 'Pause'}
        onClick={() => setUserPaused((paused) => !paused)}
        className={`inline-flex items-center justify-center rounded-full border border-ivory/40 text-ivory transition-colors duration-150 hover:bg-ivory/10 ${CONTROL_FOCUS}`}
      >
        {userPaused ? (
          <Play size={16} strokeWidth={1.5} aria-hidden="true" />
        ) : (
          <Pause size={16} strokeWidth={1.5} aria-hidden="true" />
        )}
      </button>

      <div className="flex" role="group" aria-label="Carousel navigation">
        {slides.map((slide, i) => (
          <button
            key={slide.key}
            type="button"
            aria-label={`Show slide ${i + 1}${slide.alt ? `: ${slide.alt}` : ''}`}
            aria-current={activeIdx === i ? 'true' : undefined}
            onClick={() => goTo(i)}
            className={`flex items-center justify-center ${CONTROL_FOCUS}`}
          >
            {/* The hit area is the 44px button; the painted track is 28 by 2. The active one fills
                brass over the interval, and its end advances the carousel, so Pause holds both. */}
            <span aria-hidden="true" className="relative block overflow-hidden bg-ivory/40">
              {activeIdx === i ? (
                <span
                  key={`${activeIdx}-fill`}
                  data-hero-fill
                  className="home-hero-fill absolute inset-0 bg-accent"
                  onAnimationEnd={(event) => {
                    if (event.target === event.currentTarget) advance();
                  }}
                />
              ) : null}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ---- The NOS hub hero: the section, its slides and its controls share one carousel through context. ----

const CarouselContext = createContext<HeroCarouselState | null>(null);

function useCarouselContext(): HeroCarouselState {
  const state = useContext(CarouselContext);
  if (!state) throw new Error('hero carousel parts must sit inside HeroCarouselRoot');
  return state;
}

/** Custom properties that give the hero its height and alignment: they stay on slide 1 so it never resizes. */
const LAYOUT_VAR = /^--hs-(h|align)-[dtp]$/;

interface HeroCarouselRootProps {
  slides: readonly StudioHomeSlide[];
  className: string;
  children: ReactNode;
  'data-nos-hero': string;
  'data-nos-hero-variant': string;
}

/**
 * The hero <section> of a carousel whose copy is rendered on the server. Its style is the active slide's
 * (scrim, bottom scrim, button tint) with the first slide's height and alignment, so the hero holds one size.
 */
export function HeroCarouselRoot({ slides, className, children, ...data }: HeroCarouselRootProps) {
  const state = useHeroCarousel(slides.length);
  const first = slides[0].style as Record<string, string>;
  const active = slides[state.activeIdx].style as Record<string, string>;
  const style: Record<string, string> = { ...active };
  for (const key of Object.keys(first)) if (LAYOUT_VAR.test(key)) style[key] = first[key];
  // The copy's cap is the tightest dark zone of all the slides, not the active one's, so it never reflows.
  delete style['--hs-dark-d'];
  Object.assign(style, darkZoneVar(slides.map((slide) => slide.darkZonePct)));
  return (
    <CarouselContext.Provider value={state}>
      <section
        {...data}
        aria-roledescription="carousel"
        data-hero-studio=""
        data-paused={state.userPaused ? '' : undefined}
        className={className}
        style={{ ...style, '--hero-interval': `${CAROUSEL_INTERVAL_MS}ms` } as CSSProperties}
      >
        {children}
      </section>
    </CarouselContext.Provider>
  );
}

/** The crossfading photographs, each with its own scrim and drift (the SAOC home hero's, reused). */
export function HeroCarouselSlides({ slides }: { slides: readonly StudioHomeSlide[] }) {
  const { activeIdx, leavingIdx, activationCounts, reduceMotion, fades } = useCarouselContext();
  return (
    <div data-hero-studio-media="" className="hs-media">
      {slides.map((slide, i) => {
        const isActive = activeIdx === i;
        const zooming = !reduceMotion && (isActive || leavingIdx === i);
        return (
          <div
            key={slide.key}
            role="group"
            aria-roledescription="slide"
            aria-label={slideLabel(i, slides.length, '')}
            aria-hidden={isActive ? undefined : true}
            data-hero-slide={slide.key}
            data-hs-vars=""
            style={slide.style}
            className={[
              'absolute inset-0',
              fades ? 'transition-opacity duration-[1400ms] ease-(--ease)' : '',
              isActive ? 'opacity-100' : 'opacity-0',
            ].join(' ')}
          >
            <div
              key={`${slide.key}-${activationCounts[i]}`}
              className={['absolute inset-0', zooming ? 'home-hero-drift' : ''].join(' ')}
              style={{ '--hero-pos': slide.driftOrigin } as CSSProperties}
            >
              <StudioHeroPicture
                desktop={slide.pictures.desktop}
                tablet={slide.pictures.tablet}
                phone={slide.pictures.phone}
                priority={i === 0}
              />
            </div>
            <div aria-hidden="true" data-hero-scrim="studio" className="hs-scrim" />
          </div>
        );
      })}
    </div>
  );
}

export function HeroCarouselNav({ slides }: { slides: readonly StudioHomeSlide[] }) {
  const state = useCarouselContext();
  return (
    <HeroCarouselControls
      slides={slides.map((slide) => ({ key: slide.key, alt: '' }))}
      state={state}
    />
  );
}
