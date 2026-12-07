'use client';

import { useEffect } from 'react';

import { useAnalytics } from '@/components/analytics/useAnalytics';
import { purchaseAllowed } from '@/lib/analytics/sanitise';

// Ticket funnel events fired on page load. Each takes only what the closed event schema accepts:
// public ticket slugs, quantities and prices in rand. Never a booking reference, a name or an address.

const PURCHASE_SENT_KEY = 'saoc-ga-purchase-sent';

export interface FunnelItem {
  slug: string;
  quantity: number;
  price: number;
}

function toItems(items: readonly FunnelItem[]) {
  return items.map((item) => ({
    item_id: item.slug,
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

function alreadySent(marker: string): boolean {
  try {
    return window.sessionStorage.getItem(PURCHASE_SENT_KEY) === marker;
  } catch {
    return false;
  }
}

function rememberSent(marker: string): void {
  try {
    window.sessionStorage.setItem(PURCHASE_SENT_KEY, marker);
  } catch {
    // Storage blocked: the worst case is a repeat purchase event on a reload.
  }
}

// One purchase event per paid real order per browser session. The dedupe marker is a fingerprint of
// the amounts and slugs, so the booking reference itself never reaches storage keys or events.
export function PurchaseEvent({ facts }: { facts: PurchaseFacts }) {
  const analytics = useAnalytics();
  useEffect(() => {
    if (!purchaseAllowed(facts)) return;
    const marker = JSON.stringify([facts.total, facts.items]);
    if (alreadySent(marker)) return;
    const sent = analytics.track('purchase', {
      currency: 'ZAR',
      value: facts.total,
      items: toItems(facts.items),
    });
    if (sent) rememberSent(marker);
  }, [analytics, facts]);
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
