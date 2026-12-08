// The hero fan (goldens/f18b HANDOFF section 3.5): the four headline tickets, VIP, Sunset
// Cocktails, Weekend Pass and Day Pass, fanned on one arc from 701px up and a 2x2 deck below. A
// product with no card (its ticket type is not in the CMS) is left out, never invented.

import { TICKET_FAN_ORDER, type TicketProductId } from '@/lib/data/ticket-presentation';

import { FanLink } from './FanLink';
import { TicketMini, fanLinkLabel } from './TicketMini';
import type { KeepsakeCardVm } from './types';

// The fan ticket whose photograph is the tickets page's LCP element (measured on a 412px phone, Lighthouse).
const LCP_FAN_PRODUCT: TicketProductId = 'sunset';

export interface TicketFanProps {
  cards: Partial<Record<TicketProductId, KeepsakeCardVm>>;
  // CMS ticket-type names by product; they win over the card's own name.
  names?: Partial<Record<TicketProductId, string | null>>;
}

export function TicketFan({ cards, names }: TicketFanProps) {
  return (
    <div data-nos-ticket-fan="" className="nk-fan">
      {TICKET_FAN_ORDER.map((id) => {
        const vm = cards[id];
        if (!vm) return null;
        return (
          <div key={id} className="nk-wrap">
            <FanLink targetId={`ticket-${id}`} label={fanLinkLabel(id, vm, names?.[id])}>
              <TicketMini
                productId={id}
                vm={vm}
                name={names?.[id]}
                photoPriority={id === LCP_FAN_PRODUCT ? 'high' : 'normal'}
              />
            </FanLink>
          </div>
        );
      })}
    </div>
  );
}
