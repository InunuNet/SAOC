'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { decideStandRecheck, STAND_RECHECK_INTERVAL_MS } from '@/lib/vendor-stand-recheck';

/**
 * Renders nothing. Mounted only while the stand payment is pending: re-runs the server page on a
 * timer so the vendor sees the result without reloading. Unmounts once the server renders a
 * settled state.
 */
export function VendorStandStatusRefresher() {
  const router = useRouter();

  useEffect(() => {
    let triesDone = 0;
    const timer = window.setInterval(() => {
      const decision = decideStandRecheck({
        triesDone,
        tabVisible: document.visibilityState === 'visible',
      });
      if (decision === 'stop') {
        window.clearInterval(timer);
      } else if (decision === 'refresh') {
        triesDone += 1;
        router.refresh();
      }
    }, STAND_RECHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [router]);

  return null;
}
