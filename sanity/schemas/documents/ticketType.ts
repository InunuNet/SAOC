import { defineField, defineType } from 'sanity';

const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SHOW_QUERY_API_VERSION = '2025-01-01';
const ACTIVE_SHOW_WINDOW_QUERY = '*[_type == "show" && active == true][0]{ startDate, endDate }';
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Show days (SAST, inclusive) as computeShowDays in lib/show-window-lookup.ts derives them. */
function showDayRange(start: string | undefined, end: string | undefined): string[] | null {
  const startMs = start ? Date.parse(start) : NaN;
  const endMs = end ? Date.parse(end) : NaN;
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return null;
  const toDay = (ms: number): string => new Date(ms + SAST_OFFSET_MS).toISOString().slice(0, 10);
  const days: string[] = [];
  for (let cursor = Date.parse(toDay(startMs)); cursor <= Date.parse(toDay(endMs)); cursor += MS_PER_DAY) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

// F1 (ticketing-pages): the council's real ticket categories (adult, pensioner, child,
// SAOC member, exhibitor), replacing the hardcoded PLACEHOLDER_TICKET_PRICES map that
// used to live in app/api/tickets/checkout/route.ts. Exactly these seven fields — no
// provisional/status field invented on top; "provisional" pricing is communicated via
// the description text until the council confirms real prices (see scripts/seed-ticketing.ts).
export const ticketType = defineType({
  name: 'ticketType',
  title: 'Ticket Type',
  type: 'document',
  fields: [
    defineField({ name: 'name', title: 'Name', type: 'string' }),
    defineField({
      name: 'slug',
      title: 'Slug',
      type: 'slug',
      options: { source: 'name' },
    }),
    defineField({
      name: 'price',
      title: 'Price (ZAR)',
      type: 'number',
      // No .integer() — ZAR prices may carry cents.
      validation: (Rule) => Rule.required().min(0),
    }),
    defineField({ name: 'description', title: 'Description', type: 'text' }),
    defineField({
      name: 'capacity',
      title: 'Capacity',
      type: 'number',
      description:
        'Required. Enforced again at checkout — a ticket type with no capacity cannot be sold.',
      validation: (Rule) => Rule.required().integer().min(0),
    }),
    defineField({ name: 'active', title: 'Active', type: 'boolean', initialValue: true }),
    defineField({ name: 'order', title: 'Display Order', type: 'number' }),
    // F1 (ticketing-foundation): which sales-capable `show` this ticket type belongs
    // to. Required for new documents; the 5 pre-existing published documents predate
    // this field and are backfilled by scripts/migrate-show-sales-fields.ts. See
    // contracts/golden/ticketing-f1-show-collision/README.md.
    defineField({
      name: 'show',
      title: 'Show',
      type: 'reference',
      to: [{ type: 'show' }],
      options: { filter: 'active == true' },
      validation: (Rule) => Rule.required(),
    }),
    // F9 (ticketing-foundation): additive marker field. Optional/defaulted so the 5
    // pre-existing published ticketType documents remain valid without a migration.
    defineField({
      name: 'demo',
      title: 'Demo / Test Ticket Type',
      type: 'boolean',
      initialValue: false,
      description:
        'Marks this as test data — never real pricing. Excluded from the public /tickets ' +
        'listing and identifiable in Firestore purchase records via its reserved slug. See ' +
        'contracts/golden/ticketing-f9-demo-ticket/README.md.',
    }),
    // F4 (multi-line-item-cart, M2): machine-readable provisional flag — replaces the F1
    // prose-only "Provisional price — pending council confirmation." description string as
    // the ONLY provisional signal, so the /tickets UI can gate a real conditional on it. The
    // existing `description` field is unaffected — the two are complementary. See
    // contracts/golden/ticketing-f4-admission-products/README.md.
    defineField({
      name: 'provisional',
      title: 'Provisional',
      type: 'boolean',
      initialValue: true,
      description:
        'True while this price/capacity is a web-team estimate, not council-confirmed. ' +
        'Gates a visible "provisional" marker on the public /tickets page.',
    }),
    // F4: optional early-bird window. Null/unset means no early-bird restriction applies.
    defineField({
      name: 'earlyBirdCutoff',
      title: 'Early-Bird Cutoff',
      type: 'datetime',
      description: 'Last day this ticket type is on sale at its early-bird rate. Optional.',
    }),
    // F1 (ticketing-flow-redesign, M1): additive post-cutoff price. Ignored when
    // earlyBirdCutoff is unset; unset itself means the product simply closes at the cutoff
    // (unchanged legacy behavior). See
    // contracts/golden/ticketing-flow-redesign-f1/pricing-model.golden.md.
    defineField({
      name: 'regularPrice',
      title: 'Regular Price (post-cutoff, ZAR)',
      type: 'number',
      description:
        'Price this ticket type switches to once earlyBirdCutoff passes. Leave unset if this ' +
        'product has no post-cutoff price (sale simply closes at the cutoff). Ignored when ' +
        'earlyBirdCutoff is unset.',
      validation: (Rule) => Rule.min(0),
    }),
    // F4: staged-release lever, conceptually distinct from `capacity` (see golden README
    // "releasedQuantity: why it's a field at all"). Deliberately NOT required — most
    // products never set it — and 0 is a valid, real value (not "unset").
    defineField({
      name: 'releasedQuantity',
      title: 'Released Quantity',
      type: 'number',
      description:
        'How many of this ticket type\'s capacity are currently released for sale. Leave ' +
        'unset to release the full capacity. 0 is a valid value (not yet released).',
      validation: (Rule) => Rule.integer().min(0),
    }),
    defineField({
      name: 'requiresDaySelection',
      title: 'Requires Day Selection',
      type: 'boolean',
      initialValue: false,
      description: 'True for products (e.g. Day Visitor) where the buyer must choose a day.',
    }),
    defineField({
      name: 'requiresAttendeeNames',
      title: 'Requires Attendee Names',
      type: 'boolean',
      initialValue: false,
      description: 'True for products (e.g. VIP) that must capture a named attendee.',
    }),
    // registration-forms: the buyer completes the registration form (and may add a
    // spouse/partner) before payment. Flag-driven, never slug-driven.
    defineField({
      name: 'requiresRegistration',
      title: 'Requires Registration',
      type: 'boolean',
      initialValue: false,
      description:
        'True for the SAOC Symposium, WOSA Conference and Cocktail evening tickets: the buyer ' +
        'completes the registration form before payment.',
    }),
    // F3 (ticketing-conferences-and-events, M2): which purchase page this ticket type
    // belongs on. Required for new documents, no default `initialValue` — matching the
    // `show` field's precedent above: a silent wrong-category default is worse than a
    // Studio validation error forcing a conscious choice. The 15 pre-existing documents
    // predate this field and are backfilled by scripts/migrate-ticket-type-category.ts.
    // See contracts/golden/ticketing-purchase-pages-f3/README.md.
    defineField({
      name: 'category',
      title: 'Category',
      type: 'string',
      options: {
        list: [
          { title: 'Admission', value: 'admission' },
          { title: 'Conference', value: 'conference' },
          { title: 'Workshop / Field Trip', value: 'workshop-field-trip' },
          // F2 (ticketing-complete, M1): negotiated 2026-09-08 with the NOS session
          // (saocnosdesign-ea) — Exhibitor Entry is its own category, deliberately NOT
          // folded into 'admission' (entering plants for judging is a different
          // transaction from attending). Schema-only addition — F2 does not seed any
          // document using this value; the exhibitor purchase surface itself lives in
          // app/(nos)/national-show/**, out of scope for this mission. See
          // .agent/memory/project/specs/ticketing-complete/goldens/f2-README.md §10.
          { title: 'Plant Entry', value: 'exhibitor-entry' },
          // Hidden: sold only through the password-protected committee link, never listed.
          { title: 'Speakers Partner (hidden)', value: 'speakers-partner' },
        ],
      },
      description: 'Which purchase page this ticket type is sold on.',
      validation: (Rule) => Rule.required(),
    }),
    // F5 (ticketing-conferences-and-events, M2): additive, optional pooled-capacity fields —
    // same posture as `releasedQuantity`/`earlyBirdCutoff` above. Unset means this ticket type
    // is its own singleton pool, byte-identical to today's per-slug capacity behavior. See
    // goldens/f5-checkout.golden.md "Determination 2".
    defineField({
      name: 'capacityPool',
      title: 'Capacity Pool',
      type: 'string',
      description:
        'Optional. The shared physical pool this ticket type\'s sold units draw from (e.g. ' +
        '"sunset-cocktails"). Leave unset for a product that is its own singleton pool — ' +
        'every product sharing a pool value must declare the same capacity.',
    }),
    defineField({
      name: 'headcountPerUnit',
      title: 'Headcount Per Unit',
      type: 'number',
      description:
        'How many physical seats/heads one sold unit of this ticket type consumes against ' +
        'its capacity pool. Defaults to 1 when unset (e.g. a "couple" ticket is 2).',
      validation: (Rule) => Rule.integer().min(1),
    }),
    // F2 (ticketing-complete, M1): distinct from `provisional` — `provisional` means
    // "council hasn't formally confirmed final pricing yet"; `sourceCitation` means "this
    // number itself is not fabricated". Leave unset for a genuine web-team estimate with no
    // client source. See lib/provisional-figures.ts's ProvisionalAdmissionProduct doc-comment
    // and .agent/memory/project/specs/ticketing-complete/goldens/f2-provisional-figures-decisions.json.
    defineField({
      name: 'sourceCitation',
      title: 'Source Citation',
      type: 'string',
      description:
        'Short citation to the exact source document for this price/capacity, e.g. ' +
        '"Lee-Ann\'s 13.1 Ticketing system details.docx, line 305-314". Leave unset for a ' +
        'genuine web-team estimate with no client source.',
    }),
    // F3 (conference-workshop-tickets, M2): additive, optional — unset means no exclusion,
    // zero behavior change for every existing product that doesn't set it. Backs
    // lib/provisional-figures.ts's ProvisionalAdmissionProduct.excludedDays (day-visitor and
    // its early-bird sibling exclude Thursday, 2027-09-23, per Brad's message 6). See
    // .agent/memory/project/specs/conference-workshop-tickets/goldens/f2-sanity-schema-migration.golden.md.
    defineField({
      name: 'excludedDays',
      title: 'Excluded Days',
      type: 'array',
      of: [{ type: 'string' }],
      description:
        'ISO 8601 dates (e.g. "2027-09-23") this ticket type does NOT sell for. Leave unset ' +
        'for no exclusion. Additive to requiresDaySelection, not a replacement for it.',
      // Door plan F1: the door ignores an entry that is not a show day, which would silently
      // widen the days a ticket is valid on, so only YYYY-MM-DD show days may be saved.
      // WORDING GAP (spec F1 W3): the two messages below are placeholders pending owner copy.
      validation: (rule) =>
        rule.custom(async (value, context) => {
          if (value === undefined) return true;
          const entries = Array.isArray(value) ? value : [];
          const badFormat = entries.find(
            (entry) => typeof entry !== 'string' || !ISO_DAY_PATTERN.test(entry)
          );
          if (badFormat !== undefined) return `"${String(badFormat)}" is not a YYYY-MM-DD date`;
          const show = await context
            .getClient({ apiVersion: SHOW_QUERY_API_VERSION })
            .fetch<{ startDate?: string; endDate?: string } | null>(ACTIVE_SHOW_WINDOW_QUERY);
          const days = show ? showDayRange(show.startDate, show.endDate) : null;
          if (!days) return true; // no readable show window: the readiness script still flags it
          const outside = entries.find((entry) => !days.includes(entry as string));
          return outside === undefined ? true : `"${String(outside)}" is not a show day`;
        }),
    }),
    defineField({
      name: 'cancellationTerms',
      title: 'Cancellation Terms',
      type: 'array',
      of: [{ type: 'string' }],
      description:
        "Only if this event's cancellation terms differ from the Refund and Cancellation " +
        'Policy. Shown before purchase. One line per entry. Leave empty to show the standard ' +
        'schedule.',
    }),
  ],
});
