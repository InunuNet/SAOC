/**
 * ticket-email-samples (F1) — Lee-Ann's per-ticket-type confirmation emails, from her Drive doc
 * "Ticket information for purchasers.docx". A pure table: no imports of anything that sends,
 * reads data or takes payment, so the sample generator and the live send path share it.
 *
 * Her wording is verbatim. Her soft line breaks (VIP date and time, the sign-off) are one
 * `text` block with two `lines`. A part of an email she left out is listed in `pendingRows` and
 * renders as the visible text "[To be confirmed]", never as invented copy. The joint ticket slug
 * `saoc-wosa-joint` is provisional: no joint ticket type exists yet.
 *
 * `{tokens}` in a string are filled from the order at render time (see lib/ticket-type-email.ts).
 */

import { REFUND_POLICY_URL } from '@/content/legal/refunds';

export const PENDING_MARKER = '[To be confirmed]';

export type TicketEmailKey =
  | 'early-bird'
  | 'day-visitor'
  | 'weekend-pass'
  | 'vip'
  | 'sunset-cocktails'
  | 'saoc-symposium'
  | 'wosa-conference'
  | 'saoc-wosa-joint';

export interface CopyDetailRow {
  label: string;
  value: string;
}

export type CopyBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'text'; lines: string[] }
  | { kind: 'list'; items: string[] }
  | { kind: 'details'; rows: CopyDetailRow[] };

export interface TicketEmailCopy {
  /** null: Lee-Ann gave no subject line, so it renders as "[To be confirmed]". */
  subject: string | null;
  /** Labels of parts missing from her copy; each renders as "<label>: [To be confirmed]". */
  pendingRows: string[];
  blocks: CopyBlock[];
}

const VENUE_PARKING: readonly CopyBlock[] = [
  { kind: 'heading', text: 'Venue and parking' },
  { kind: 'text', lines: ['Stellenbosch Aerodrome, Stellenbosch, Western Cape (R44).'] },
  { kind: 'text', lines: ['Parking will be available at the venue. Further parking and access instructions will be provided closer to the event.'] },
];

// Lee-Ann's "Copy Updates" doc, 30/11/2026, item 1 "Terms and conditions on Tickets Update"
// (Drive 1dPWeem5GXBMQH6915A_Ss7y7LIi8Q_E0vHuHzZ5Nxw8). Her wording is verbatim. Her ## and ###
// headings both map to the email's single heading level. Her text omits the earlier "Each QR code
// is valid for one ticket entitlement only..." sentence, so it is removed.
const TICKET_TRANSFERS: readonly CopyBlock[] = [
  { kind: 'heading', text: 'Ticket transfers' },
  { kind: 'text', lines: ['As an alternative to cancelling, you may transfer your ticket to another person, free of charge, up to 7 days before the event.'] },
  { kind: 'text', lines: ['To arrange a transfer, contact SAOC with your booking reference and the full name and email address of the new ticket holder.'] },
  { kind: 'text', lines: ['SAOC will cancel the original ticket and its QR code and issue a new ticket to the new holder. Please do not give the new holder a copy of the original ticket, because its QR code will no longer work.'] },
  { kind: 'text', lines: ['A ticket for Sunset Cocktails may be transferred only to a person aged 18 or older.'] },
  { kind: 'text', lines: ['Conference tickets are issued to named registrants. The full name of the new registrant is required for a transfer.'] },
];

const REFUND_POLICY: readonly CopyBlock[] = [
  { kind: 'heading', text: 'Cancellation and refund policy' },
  { kind: 'text', lines: ['If you need to cancel a ticket, send SAOC a written request quoting your booking reference. You may do so by email or through the contact page on the website. The date on which SAOC receives your request will be treated as the date of cancellation.'] },
  { kind: 'text', lines: ['The following cancellation schedule applies, unless a different schedule was clearly stated in the relevant event listing before you purchased your ticket.'] },
  { kind: 'text', lines: ['For a multi-day event, the event start date means the first day of the event.'] },
  { kind: 'list', items: [
      '30 days or more before the event: A refund of 90% of the ticket price, less the administration fee.',
      'Less than 30 days but 14 days or more before the event: A refund of 50% of the ticket price, less the administration fee.',
      'Less than 14 days before the event: No refund, unless your place is resold or the provisions relating to death or hospitalisation apply.',
  ] },
  { kind: 'heading', text: 'Administration fee' },
  { kind: 'text', lines: ['Where you cancel a ticket under the cancellation schedule above, SAOC deducts an administration fee of 5% of the ticket price. This covers payment gateway and bank charges and the cost of processing your cancellation.'] },
  { kind: 'text', lines: ['No administration fee will be charged where:'] },
  { kind: 'list', items: [
      'SAOC cancels an event or activity.',
      'SAOC cannot provide your confirmed place.',
      'The provisions relating to death or hospitalisation apply.',
  ] },
  { kind: 'heading', text: 'Resale of your place' },
  { kind: 'text', lines: ['Some activities, including workshops, field trips and Sunset Cocktails, have limited places.'] },
  { kind: 'text', lines: ['If you cancel one of these tickets, SAOC will take reasonable steps to resell your place, including offering it to anyone on a waiting list.'] },
  { kind: 'text', lines: ['If SAOC successfully resells your place before the event, you will receive a refund of the full ticket price, less the 5% administration fee, regardless of how much notice you gave.'] },
  { kind: 'heading', text: 'Death or hospitalisation' },
  { kind: 'text', lines: ['If you are unable to attend because the person for whom the ticket was purchased has died or has been admitted to hospital, you will receive a full refund of the ticket price, with no administration fee.'] },
  { kind: 'text', lines: ['SAOC may request reasonable supporting documentation, such as a death certificate or a letter from the hospital.'] },
  { kind: 'text', lines: ['Requests relating to other medical emergencies, bereavement or exceptional circumstances will be considered individually, and SAOC may waive cancellation charges at its discretion.'] },
  { kind: 'heading', text: 'Event cancellation, postponement or material changes' },
  { kind: 'text', lines: ['If SAOC cancels an event, workshop, field trip or other activity outright, you will receive a full refund of everything paid for that ticket, including any booking fee. No administration fee or other deduction will apply.'] },
  { kind: 'text', lines: ['If SAOC postpones an event, or changes its date, venue or programme in a way that materially affects your ticket, you will be notified as soon as reasonably possible.'] },
  { kind: 'text', lines: ['You may choose to:'] },
  { kind: 'list', items: [
      'Keep your ticket for the changed event; or',
      'Cancel your ticket and receive a full refund.',
  ] },
  { kind: 'text', lines: ['You must advise SAOC of your choice within 14 days of receiving notification of the change.'] },
  { kind: 'text', lines: ['If SAOC cannot provide a confirmed place that you have paid for, you will receive a full refund, together with interest at the rate set by law and reasonable costs directly resulting from SAOC\'s failure to provide your place. SAOC may offer a comparable alternative, which you are free to accept or refuse.'] },
  { kind: 'heading', text: 'Online purchases and the seven-day cooling-off right' },
  { kind: 'text', lines: ['The Electronic Communications and Transactions Act provides a seven-day cooling-off right for certain online purchases.'] },
  { kind: 'text', lines: ['However, this right does not apply to tickets for events, workshops, field trips and other leisure services that SAOC provides on a specific date or within a specific period, such as admission to the National Orchid Show.'] },
  { kind: 'text', lines: ['Where the seven-day cooling-off right does apply to a purchase, SAOC will process the full refund within 30 days of cancellation.'] },
  { kind: 'heading', text: 'How refunds are processed' },
  { kind: 'text', lines: ['Where a refund is due, it will be paid back to the original payment method used at checkout, through the payment gateway that processed the purchase.'] },
  { kind: 'text', lines: ['SAOC will process the refund within 14 business days of the date on which it becomes due. Your bank or card issuer may take longer to reflect the refund in your account.'] },
  { kind: 'text', lines: ['A business day is any day other than a Saturday, Sunday or public holiday in South Africa.'] },
  { kind: 'text', lines: ['SAOC will not deduct payment gateway fees from refunds. The 5% administration fee will only be deducted where the Refund and Cancellation Policy specifically allows it.'] },
  { kind: 'text', lines: ['The full Refund and Cancellation Policy is available at:', REFUND_POLICY_URL] },
  { kind: 'heading', text: 'Important information' },
  { kind: 'text', lines: ['Your booking is subject to the SAOC Website Terms and Conditions and the Refund and Cancellation Policy applicable at the time of purchase.'] },
  { kind: 'text', lines: ['Nothing in these policies limits any rights you may have under the Consumer Protection Act 68 of 2008, the Electronic Communications and Transactions Act 25 of 2002 or any other applicable South African law.'] },
];

export const TICKET_EMAIL_COPY: Record<TicketEmailKey, TicketEmailCopy> = {
  'early-bird': {
    subject: 'Your Early Bird Ticket – National Orchid Show – Western Cape 2027',
    pendingRows: [],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your Early Bird Exhibition Ticket for the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['We look forward to welcoming you to Stellenbosch Aerodrome for an exceptional celebration of orchids.'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'Early Bird Exhibition Ticket' },
          { label: 'Ticket holder:', value: '{visitor_name}' },
          { label: 'Number of tickets:', value: '{ticket_quantity}' },
          { label: 'Valid for:', value: '{selected_visit_date}' },
          { label: 'Amount paid:', value: '{amount_paid}' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your ticket and entry' },
      { kind: 'text', lines: ['Your ticket is valid for one day only, on the date selected when making your booking.'] },
      { kind: 'text', lines: ['Please bring your ticket, either printed or displayed on your mobile device, so that the QR code can be scanned at the entrance.'] },
      { kind: 'heading', text: 'Exhibition opening hours' },
      { kind: 'list', items: [
          'Friday, 24 September 2027: 09:00–17:00',
          'Saturday, 25 September 2027: 09:00–17:00',
          'Sunday, 26 September 2027: 09:00–16:00',
      ] },
      ...VENUE_PARKING,
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['We look forward to seeing you!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact us at info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
  'day-visitor': {
    subject: 'Your Day Visitor Ticket – National Orchid Show – Western Cape 2027',
    pendingRows: [],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your Day Visitor Ticket for the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['We look forward to welcoming you to Stellenbosch Aerodrome.'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'Day Visitor Ticket' },
          { label: 'Ticket holder:', value: '{visitor_name}' },
          { label: 'Number of tickets:', value: '{ticket_quantity}' },
          { label: 'Valid for:', value: '{selected_visit_date}' },
          { label: 'Amount paid:', value: '{amount_paid}' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your ticket and entry' },
      { kind: 'text', lines: ['Your ticket is valid for one selected day only. It does not provide access on the other exhibition days.'] },
      { kind: 'text', lines: ['Please bring your ticket, either printed or displayed on your mobile device, so that the QR code can be scanned at the entrance.'] },
      { kind: 'heading', text: 'Exhibition opening hours' },
      { kind: 'list', items: [
          'Friday, 24 September 2027: 09:00–17:00',
          'Saturday, 25 September 2027: 09:00–17:00',
          'Sunday, 26 September 2027: 09:00–16:00',
      ] },
      ...VENUE_PARKING,
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['We look forward to welcoming you!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact us at info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
  'weekend-pass': {
    subject: 'Your Weekend Pass – National Orchid Show – Western Cape 2027',
    pendingRows: [],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your Weekend Pass for the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['Your Weekend Pass gives you the opportunity to enjoy the exhibition over all three public show days. We look forward to welcoming you!'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'Weekend Pass' },
          { label: 'Ticket holder:', value: '{visitor_name}' },
          { label: 'Number of tickets:', value: '{ticket_quantity}' },
          { label: 'Valid for:', value: 'Friday 24, Saturday 25 and Sunday 26 September 2027' },
          { label: 'Amount paid:', value: '{amount_paid}' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your ticket and entry' },
      { kind: 'text', lines: ['Your Weekend Pass is valid for all three public exhibition days:'] },
      { kind: 'list', items: [
          'Friday, 24 September 2027: 09:00–17:00',
          'Saturday, 25 September 2027: 09:00–17:00',
          'Sunday, 26 September 2027: 09:00–16:00',
      ] },
      { kind: 'text', lines: ['Please bring your ticket, either printed or displayed on your mobile device, each time you visit. Your QR code will be validated for each permitted day of entry. It is not necessary to obtain a separate ticket for each day.'] },
      ...VENUE_PARKING,
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['Enjoy the show!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact us at info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
  'vip': {
    subject: 'Your VIP Ticket – National Orchid Show – Western Cape 2027',
    pendingRows: [],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your VIP Ticket for the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['We are delighted that you will be joining us for this special opening event. Your VIP experience offers an opportunity to enjoy the show ahead of the public exhibition.'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'VIP Ticket' },
          { label: 'Ticket holder:', value: '{visitor_name}' },
          { label: 'Number of tickets:', value: '{ticket_quantity}' },
          { label: 'Date:', value: 'Thursday, 23 September 2027' },
          { label: 'Time:', value: '16:30–19:00' },
          { label: 'Amount paid:', value: '{amount_paid}' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your VIP experience' },
      { kind: 'text', lines: ['Your VIP ticket provides access to the National Orchid Show during the exclusive VIP session:'] },
      { kind: 'text', lines: ['Thursday, 23 September 2027', '16:30–19:00'] },
      { kind: 'text', lines: ['Please arrive in good time to allow for ticket scanning and entry.'] },
      { kind: 'text', lines: ['Further details regarding the VIP programme and any confirmed inclusions will be communicated closer to the event.'] },
      ...VENUE_PARKING,
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['We look forward to welcoming you!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact us at info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
  'sunset-cocktails': {
    subject: 'Your Sunset Cocktails Ticket – National Orchid Show – Western Cape 2027',
    pendingRows: ['Venue'],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your tickets for Sunset Cocktails at the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['We are delighted that you will be joining us for an enjoyable evening as part of the National Orchid Show celebrations.'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'Sunset Cocktails' },
          { label: 'Booking name:', value: '{visitor_name}' },
          { label: 'Number of people attending:', value: '{ticket_quantity}' },
          { label: 'Date:', value: 'Thursday, 23 September 2027' },
          { label: 'Time:', value: '18:30–21:00' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your ticket and entry' },
      { kind: 'text', lines: ['Please bring your ticket, either printed or displayed on your mobile device, so that the QR code can be scanned on arrival.'] },
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['We look forward to sharing a wonderful evening with you!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact us at info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
  'saoc-symposium': {
    subject: 'Your SAOC Symposium Booking – National Orchid Show – Western Cape 2027',
    pendingRows: ['Venue', 'Time'],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your ticket for the SAOC Symposium, presented as part of the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['We look forward to welcoming you for a day of learning, discussion and knowledge-sharing focused on orchids.'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'SAOC Symposium' },
          { label: 'Booking name:', value: '{visitor_name}' },
          { label: 'Number of attendees:', value: '{ticket_quantity}' },
          { label: 'Event date:', value: 'Friday, 24 September 2027' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your ticket and entry' },
      { kind: 'text', lines: ['Your ticket provides access to the SAOC Symposium on Friday, 24 September 2027.'] },
      { kind: 'text', lines: ['Please bring your ticket, either printed or displayed on your mobile device, so that the QR code can be scanned on arrival.'] },
      { kind: 'text', lines: ['Further programme and venue information will be communicated to registered attendees closer to the event.'] },
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['We look forward to welcoming you to the symposium!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
  'wosa-conference': {
    subject: 'Your WOSA Conference Booking – National Orchid Show – Western Cape 2027',
    pendingRows: ['Venue', 'Time'],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your ticket for the 7th WOSA Conference, presented as part of the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['The conference brings together people with an interest in wild orchids and provides an opportunity to share knowledge, research and conservation experiences.'] },
      { kind: 'text', lines: ['We look forward to welcoming you for this special event.'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'WOSA Conference' },
          { label: 'Booking name:', value: '{visitor_name}' },
          { label: 'Number of attendees:', value: '{ticket_quantity}' },
          { label: 'Event date:', value: 'Saturday, 25 September 2027' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your ticket and entry' },
      { kind: 'text', lines: ['Your ticket provides access to the WOSA Conference on Saturday, 25 September 2027.'] },
      { kind: 'text', lines: ['Please bring your ticket, either printed or displayed on your mobile device, so that the QR code can be scanned on arrival.'] },
      { kind: 'text', lines: ['Further programme and venue information will be communicated to registered attendees closer to the event.'] },
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['We look forward to welcoming you to the WOSA Conference!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
  'saoc-wosa-joint': {
    subject: 'Your SAOC Symposium and WOSA Conference Booking – National Orchid Show – Western Cape 2027',
    pendingRows: ['Venue', 'Time'],
    blocks: [
      { kind: 'text', lines: ['Dear {first_name},'] },
      { kind: 'text', lines: ['Thank you for booking your SAOC/WOSA Joint Ticket for the National Orchid Show – Western Cape 2027.'] },
      { kind: 'text', lines: ['We are delighted that you will be joining us for both the SAOC Symposium and the 7th WOSA Conference.'] },
      { kind: 'text', lines: ['Your joint ticket provides access to both events, offering two days of presentations, knowledge-sharing and discussion about orchids.'] },
      { kind: 'heading', text: 'Your booking details' },
      {
        kind: 'details',
        rows: [
          { label: 'Booking reference:', value: '{booking_reference}' },
          { label: 'Ticket type:', value: 'SAOC/WOSA Joint Ticket' },
          { label: 'Booking name:', value: '{visitor_name}' },
          { label: 'Number of attendees:', value: '{ticket_quantity}' },
          { label: 'Payment status:', value: '{payment_status}' },
        ],
      },
      { kind: 'heading', text: 'Your event access' },
      { kind: 'text', lines: ['Your joint ticket includes access to both of the following events:'] },
      { kind: 'text', lines: ['SAOC Symposium'] },
      { kind: 'list', items: [
          'Friday, 24 September 2027',
      ] },
      { kind: 'text', lines: ['7th WOSA Conference'] },
      { kind: 'list', items: [
          'Saturday, 25 September 2027',
      ] },
      { kind: 'text', lines: ['Please bring your ticket, either printed or displayed on your mobile device, on both days. Your QR code will be validated for each event included in your booking.'] },
      { kind: 'text', lines: ['Further programme and venue information will be communicated to registered attendees closer to the events.'] },
      ...TICKET_TRANSFERS,
      ...REFUND_POLICY,
      { kind: 'text', lines: ['We look forward to welcoming you to both events!'] },
      { kind: 'text', lines: ['For further information, please visit nos.saoc.co.za or contact info@saoc.co.za.'] },
      { kind: 'text', lines: ['Kind regards,', 'The National Orchid Show – Western Cape 2027 Organising Committee'] },
    ],
  },
};

const SLUG_TO_KEY: Readonly<Record<string, TicketEmailKey>> = {
  'early-bird': 'early-bird',
  'day-visitor': 'day-visitor',
  'weekend-pass': 'weekend-pass',
  'weekend-pass-early-bird': 'weekend-pass',
  vip: 'vip',
  'sunset-cocktails-single': 'sunset-cocktails',
  'saoc-symposium': 'saoc-symposium',
  'wosa-conference': 'wosa-conference',
  'saoc-wosa-joint': 'saoc-wosa-joint',
  // The hidden Speakers Partner ticket covers both events: Lee-Ann's joint email fits it.
  'speakers-partner': 'saoc-wosa-joint',
};

/** The email for a stored ticket type slug, or null when none is mapped (generic email is sent). */
export function ticketEmailKeyForSlug(slug: string): TicketEmailKey | null {
  return Object.prototype.hasOwnProperty.call(SLUG_TO_KEY, slug) ? SLUG_TO_KEY[slug] : null;
}

/** The order values the `{tokens}` in the copy stand for; null renders as "[To be confirmed]". */
export interface TicketEmailValues {
  firstName: string | null;
  visitorName: string | null;
  quantity: string | null;
  bookingReference: string | null;
  amountPaid: string | null;
  paymentStatus: string | null;
  visitDate: string | null;
  /** A comp: the payment rows are replaced by one "Complimentary ticket" line (collapsePaymentRows). */
  complimentary?: boolean;
}

export const COMPLIMENTARY_LABEL = 'Complimentary ticket';

/**
 * A complimentary ticket was not paid for, so a row reading "Amount paid" or "Payment status" would
 * misstate it. The first payment row becomes one "Complimentary ticket" line and any further payment
 * row is dropped; every other row keeps its place. Pure.
 */
export function collapsePaymentRows(rows: readonly CopyDetailRow[]): CopyDetailRow[] {
  const isPayment = (row: CopyDetailRow): boolean =>
    row.value === '{amount_paid}' || row.value === '{payment_status}';
  const firstPayment = rows.findIndex(isPayment);
  const kept: CopyDetailRow[] = [];
  rows.forEach((row, index) => {
    if (index === firstPayment) kept.push({ label: COMPLIMENTARY_LABEL, value: '' });
    else if (!isPayment(row)) kept.push(row);
  });
  return kept;
}

const TOKEN_PATTERN = /\{(\w+)\}/g;

const TOKEN_VALUE: Readonly<Record<string, (values: TicketEmailValues) => string | null>> = {
  first_name: (v) => v.firstName,
  visitor_name: (v) => v.visitorName,
  ticket_quantity: (v) => v.quantity,
  booking_reference: (v) => v.bookingReference,
  amount_paid: (v) => v.amountPaid,
  payment_status: (v) => v.paymentStatus,
  selected_visit_date: (v) => v.visitDate,
};

/** Fills the `{tokens}` of one copy string. An unknown token is a copy bug and fails loudly. */
export function fillTokens(text: string, values: TicketEmailValues): string {
  return text.replace(TOKEN_PATTERN, (_match, name: string) => {
    const pick = TOKEN_VALUE[name];
    if (!pick) throw new Error(`ticket-email-copy: unknown token {${name}}`);
    return pick(values) || PENDING_MARKER;
  });
}
