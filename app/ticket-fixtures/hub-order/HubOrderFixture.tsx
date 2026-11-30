'use client';

import Link from 'next/link';

import {
  HubOrderBar,
  HubOrderProvider,
  useHubOrder,
} from '@/components/tickets/keepsake/HubOrder';

const FIXTURE_PRICE = 100;
const TOP_SPACE_PX = 500;
const MID_SPACE_PX = 1500;
const END_SPACE_PX = 1500;

function AddTicket() {
  const order = useHubOrder();
  return (
    <button
      type="button"
      data-fixture-add=""
      className="nk-btn"
      onClick={() => order?.setQuantity('fixture-ticket', 1, FIXTURE_PRICE)}
    >
      Add one fixture ticket
    </button>
  );
}

/** The hub's real order bars between filler, with a right-aligned footer link. */
export function HubOrderFixture() {
  return (
    <HubOrderProvider>
      <div style={{ minHeight: TOP_SPACE_PX }}>
        <AddTicket />
        <p>
          <a href="#fixture-footer" data-fixture-jump="">
            Jump to the footer
          </a>
        </p>
      </div>
      <div style={{ height: MID_SPACE_PX }} />
      <HubOrderBar />
      <div style={{ height: END_SPACE_PX }} />
      <footer id="fixture-footer" style={{ padding: 16, textAlign: 'right' }}>
        <Link href="/privacy" data-fixture-legal="">
          Privacy
        </Link>
      </footer>
    </HubOrderProvider>
  );
}
