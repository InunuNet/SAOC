# Ticket PDF: laptop view, venue, footer and opening hours

The ticket PDF is judged on a MacBook screen. This change fixes what read badly there, using only
sources that already exist. Code: `lib/ticket-pdf.ts`, `lib/ticket-pdf-data.ts`,
`lib/ticket-pdf-schedule.ts`, `lib/show-contact.ts`, `emails/OrderConfirmation.tsx`.

## Rules now in force

1. **Header right block.** "ADMIT ONE" prints at 10 pt and "Ticket n of N" at 12 pt, right-aligned
   at 196 mm (the PR 341 values). The band (44 mm here; 40.9 mm since G1) and lockup (150 mm) are unchanged.
2. **The venue never prints a pending pill**, on the PDF or in the order email. Sanity's confirmed
   venue wins. With no venue name, `resolveVenueLines()` prints `SHOW_ADDRESS_LINES`
   (Stellenbosch Aerodrome, Stellenbosch, Western Cape.). When Sanity names the venue but gives no
   address, the address row is left out. Covers the Sanity load failure, an un-set venue flag and
   the door-test mail (`visit: null`). If the show ever moves, change `SHOW_ADDRESS_LINES` at the
   same time.
3. **No show office phone.** The footer "Show office" row, `showOffice` on `TicketPdfVisit` and
   `SHOW_OFFICE_PHONE` are gone; the footer is three rows. The NOS contact page dropped the number
   in #219.
4. **Long titles wrap to two balanced lines** instead of shrinking. The title takes the largest
   size from 29 pt (0.25 pt steps, floor 12.25 pt) at which it fits one line or two balanced lines
   (a parenthesised group is never split). The last baseline stays at 63.5 mm; leading is 1.15.
   No title is smaller than before.
5. **Opening hours by weekday.** A buyer-chosen day takes its hours from the first Sanity
   opening-hours row whose label names that weekday (`openingHoursForDay()`): full name or a
   3-letter prefix, lists with `&`, `and`, `,`, `/`, ranges with `to`, `-`, `–`, `—` (also glued to
   dates or day names, as in "Fri 24-Sun 26 September" or "Fri24-Sat25"), dates, years and clock times (9.00, 9:00, 09h00, 9am) ignored, so only a leftover word restricts a row.
   A row naming anyone else ("Thursday VIP Ticket Holders") never applies. No hours keeps the pill.
6. **Slug aliases.** `SCHEDULE_SLUG_ALIASES` makes early-bird and variant slugs print their base
   product's date and time (`saoc-symposium-early-bird`, `wosa-conference-early-bird`,
   `weekend-pass-early-bird`, `early-bird-weekend-pass`, `sunset-cocktails-couple`).
   `TICKET_PRODUCTS` is untouched, so site pages do not change.
7. **Joint tickets.** The Speakers Partner ticket and the retired joint types print
   "Friday 24 and Saturday 25 September" over "9am to 5pm" (lead ruling D-J).

## Gaps left for a ruling (not built)

- **G1** Header band height against the laptop first screen (Brad's size decision of 5 Dec).
  Done, option A: the 150 mm lockup stays and the band is trimmed to 40.9 mm (9 mm padding).
- **G2** The card is taller than a laptop screen; the QR and booking reference sit below the first
  screen at 1440 px. A layout decision for the designer.
- **G3** 7 pt pills and caps are 12.9 px at the 1280 view, 0.1 px under the 13 px floor. No change.
- On-site first aid contact still prints the pill (no sourced contact); the stub prints "16h30"
  while the Opening times column prints "16.30" (needs a source ruling).
