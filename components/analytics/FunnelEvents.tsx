'use client';

import { useEffect } from 'react';

import { useAnalytics } from '@/components/analytics/useAnalytics';
import { sendPurchaseOnce, type KeyStore } from '@/lib/analytics/purchase';
import { purchaseAllowed } from '@/lib/analytics/sanitise';

// Ticket funnel events fired on page load. Each takes only what the closed event schema accepts:
// the item enum, quantities and prices in rand. Never a slug, a booking reference, a name or an address.

// Every ticket type reports as one closed item id (ITEM_IDS in lib/analytics/sanitise.ts): ticket slugs
// are editor-made in the CMS, so they never reach GA. Price and quantity still tell the tiers apart.
export const TICKET_ITEM_ID = 'ticket';

export interface FunnelItem {
  quantity: number;
  price: number;
}

export const STAND_ITEM_ID = 'stand';

function toItems(items: readonly FunnelItem[], itemId: string = TICKET_ITEM_ID) {
  return items.map((item) => ({
    item_id: itemId,
    quantity: item.quantity,
    price: item.price,
  }));
}

export function TicketListView({ list }: { list: 'tickets' | 'vendors' }) {
  const analytics = useAnalytics();
  useEffect(() => {
    analytics.track('view_item_list', { item_list_id: list });
  }, [analytics, list]);
  return null;
}

export function TicketItemView({ item }: { item: FunnelItem }) {
  const analytics = useAnalytics();
  useEffect(() => {
    analytics.track('view_item', {
      currency: 'ZAR',
      value: item.price,
      items: toItems([item]),
    });
  }, [analytics, item]);
  return null;
}

export interface PurchaseFacts {
  total: number;
  items: readonly FunnelItem[];
  // The confirmation page only renders for a paid order, so this is the server's own paid fact.
  paid: boolean;
  // 'real' only for an order issued outside test mode; anything else stays out of GA.
  realness: 'real' | 'test' | 'unknown';
  testMode: boolean;
}

// sessionStorage, or null when the browser blocks it (reading the property itself can throw).
function sessionStore(): KeyStore | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

// One purchase event per paid real order per browser session. dedupeKey is the server-made per-order
// key (lib/analytics/purchase-key.ts): it is kept in sessionStorage and never sent to GA. A missing
// key means no purchase event. The key is recorded only when gtag accepted the event, so a failed send
// can still report the order on the next load.
export function PurchaseEvent({
  facts,
  dedupeKey,
  itemId = TICKET_ITEM_ID,
}: {
  facts: PurchaseFacts;
  dedupeKey: string;
  itemId?: typeof TICKET_ITEM_ID | typeof STAND_ITEM_ID;
}) {
  const analytics = useAnalytics();
  useEffect(() => {
    if (!purchaseAllowed(facts)) return;
    sendPurchaseOnce(sessionStore(), dedupeKey, () =>
      analytics.track('purchase', {
        currency: 'ZAR',
        value: facts.total,
        items: toItems(facts.items, itemId),
      })
    );
  }, [analytics, facts, dedupeKey, itemId]);
  return null;
}

// A form that was accepted. Rendered inside the form's success branch, so it fires once per success and
// carries only which form it was, never anything the visitor typed.
export function LeadEvent({
  form,
}: {
  form: 'vendor_apply' | 'vendor_register' | 'event_submit' | 'contact';
}) {
  const analytics = useAnalytics();
  useEffect(() => {
    analytics.track('generate_lead', { form_id: form });
  }, [analytics, form]);
  return null;
}
