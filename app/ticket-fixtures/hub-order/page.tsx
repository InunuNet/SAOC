import { notFound } from 'next/navigation';

import { NosThemeScope } from '@/components/nos/NosThemeScope';
import '@/components/nos-chrome/nos-chrome.css';
import { isHostedRuntime } from '@/lib/fixture-route-guard';

import { HubOrderFixture } from './HubOrderFixture';

// Render-check fixture: the hub's real order bars (in-flow and sticky) between filler of a known
// height and a footer link, so the sticky bar's scroll behaviour can be measured in a browser
// without a Sanity or Firestore dataset. Same guard as /ticket-fixtures/buy: needs
// TICKET_FIXTURES=1 and 404s on the hosted runtime.
export const dynamic = 'force-dynamic';

export default function HubOrderFixturePage() {
  if (isHostedRuntime() || process.env.TICKET_FIXTURES !== '1') notFound();
  return (
    <NosThemeScope>
      <main>
        <HubOrderFixture />
      </main>
    </NosThemeScope>
  );
}
