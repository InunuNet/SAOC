import type { CSSProperties, ReactNode } from 'react';
import { Head, Html, Img, Preview } from '@react-email/components';

import { FOOTER_REG } from '@/components/chrome/footer-data';
import { SHOW_TITLE_EXPANDED } from '@/lib/show-title';
import { useEmailOrigins } from '@/emails/_shared/email-origins';

/**
 * Shared email chrome (mission email-shell). Design source: Codi's final ruling, see
 * .agent/memory/project/specs/email-shell/goldens/design-ruling.md. Table layout, inline CSS,
 * one <style> (the <=620px stack and the Outlook.com dark guard).
 *
 *   A  Show transactional   NOS    royal header + footer with the reversed-gold logos
 *   B  Show message         NOS    same chrome as A
 *   C  Admin notice         NOS-light   4px royal top rule, no logo band, no <img>; used by the
 *                           SAOC-side and ticket admin notices (contact, event, sponsor, plant
 *                           entry, ticket sale, reconciliation). The vendor admin notices use B.
 *   D  Council              SAOC   held for a follow-up (contract-f2); not themed here yet
 */
export type EmailShellFamily = 'A' | 'B' | 'C';

// Palette: every value is a named NOS token. Royal, gold, gold-100, ink-700 and the rule colour
// come from Codi's ruling (.agent/memory/project/specs/email-shell/goldens/design-ruling.md).
export const ROYAL = '#211a57';
export const GOLD = '#f3f2d6';
const GOLD_100 = '#fbfaf0';
const INK_700 = '#3a3654';
const NOS_RULE = '#e3e1c9';
// --nos-ink-muted: derived token, 6.52:1 on gold-100, see
// .agent/memory/project/specs/nos-design-system/goldens/nos-contrast.golden.md (design-ruling "ink-muted").
const NOS_INK_MUTED = '#55507e';
// QR tile ground: Codi's final ruling (white tile keeps the QR scannable in dark mode).
const QR_TILE_WHITE = '#ffffff';

interface ShellTheme {
  outer: string;
  card: string;
  /** Header band fill (A/B royal, D parchment). C has no header band, only a top rule. */
  header: string;
  accent: string;
  onAccent: string;
  ink: string;
  rule: string;
  radius: string;
  buttonRadius: string;
  headingFont: string;
  headingWeight: number;
  bodyFont: string;
  // Muted body copy for secondary text such as the footer (--nos-ink-muted, derived).
  muted: string;
}

const NOS_THEME: ShellTheme = {
  outer: GOLD,
  card: GOLD_100,
  header: ROYAL,
  accent: ROYAL,
  onAccent: GOLD,
  ink: INK_700,
  rule: NOS_RULE,
  radius: '16px',
  buttonRadius: '10px',
  headingFont: 'Fraunces, Georgia, serif',
  headingWeight: 400,
  bodyFont: 'Karla, Arial, Helvetica, sans-serif',
  muted: NOS_INK_MUTED,
};

// Helpers read NOS_THEME directly: emails render in the server graph, where React context is
// unavailable. Reintroduce a theme prop (not context) if family D brings a second theme.
const CONTAINER_WIDTH = 600;
const STACK_BREAKPOINT = 620;
const GUTTER = 40;
const NARROW_GUTTER = 20;
/** Transparent left inset baked into the 1120px NOS header PNG, as displayed at 560px (measured:
 *  192 of 4108 of its width, 26px at 560). The header cell's left padding is cut by exactly this
 *  so the artwork, not the PNG edge, lines up with the text edge. The asset is never cropped.
 *  The 560px lockup shows the "WESTERN CAPE · 2027" line at about a 12px type size. */
// Header cell padding after the inset cut: 40 - 26 = 14 on desktop (right 26 so the 560 logo fits
// the 600 card exactly). At <=620 the horizontal logo is swapped for the stacked one (see below).
const HEADER_PAD_LEFT = '14px';
const HEADER_PAD_RIGHT = '26px';
const HEADER_LOGO_WIDTH = 560;
const HEADER_LOGO_HEIGHT = 137;
// Phones: the stacked lockup (1200px asset, 1200x1029) at up to 360px wide, so the subtext stays
// readable. It is hidden inline (Outlook desktop and clients that drop the <style> keep the
// horizontal logo) and revealed by the <=620 media query, which hides the horizontal one.
const STACK_LOGO_MAX_WIDTH = 360;
const STACK_LOGO_WIDTH = STACK_LOGO_MAX_WIDTH;
const STACK_LOGO_HEIGHT = 309; // 360 * 1029 / 1200, rounded
const NARROW_HEADER_PAD = '24px 16px';
const FOOTER_MARK_HEIGHT = 48;
// 48px tall at the vertical mark's 109:96 aspect; an explicit width keeps Outlook from guessing.
const FOOTER_MARK_WIDTH = 55;
const FOOTER_MARK_GAP = 12;
const NOS_LOGO_ALT = SHOW_TITLE_EXPANDED;
// The two registration numbers come from FOOTER_REG; only the separator changes.
const FOOTER_REG_LINE = FOOTER_REG.replace(/\s{2,}/, ' · ');
const FOOTER_NAME = 'South African Orchid Council';

// The displayed host is the SAOC origin of the environment that sends the mail (live shows
// saoc.co.za, beta shows beta.saoc.co.za), never a literal.
function footerLine(saocOrigin: string): string {
  return `${FOOTER_NAME} — ${new URL(saocOrigin).host}`;
}

// Static assets are served on every host (proxy.ts passes file paths through); the SAOC origin of
// the environment that sends the mail hosts them (split F5: never the build-time live origin).
function logoUrl(saocOrigin: string, file: string): string {
  return `${saocOrigin}/images/email/${file}`;
}

function shellCss(t: ShellTheme): string {
  return `
  :root { color-scheme: light; supported-color-schemes: light; }
  @media only screen and (max-width: ${STACK_BREAKPOINT}px) {
    .shell-container { width: 100% !important; }
    .shell-gutter { padding-left: 20px !important; padding-right: 20px !important; }
    .shell-header-nos { padding: ${NARROW_HEADER_PAD} !important; }
    .shell-logo-wide { display: none !important; }
    .shell-logo-stack { display: block !important; width: 100% !important; max-width: ${STACK_LOGO_MAX_WIDTH}px !important; max-height: none !important; height: auto !important; margin: 0 auto !important; overflow: visible !important; }
    .shell-label { display: block !important; width: 100% !important; padding: 12px 0 4px 0 !important; }
    .shell-value { display: block !important; width: 100% !important; padding: 0 !important; }
  }
  [data-ogsc] .shell-header { background-color: ${t.header} !important; }
  [data-ogsc] .shell-accent { background-color: ${t.accent} !important; }
  [data-ogsc] .shell-card { background-color: ${t.card} !important; }
  [data-ogsc] .shell-outer { background-color: ${t.outer} !important; }
  [data-ogsc] .shell-ink { color: ${t.ink} !important; }
`;
}

/** Legacy `bgcolor` attribute (Outlook/dark-mode clients), absent from React's HTML typings. */
const bgAttr = (hex: string): { bgcolor: string } => ({ bgcolor: hex });

const resetCell: CSSProperties = { margin: 0, padding: 0 };

interface EmailShellProps {
  family: EmailShellFamily;
  /** Hidden inbox preheader. Each template passes its existing <Preview> text unchanged. */
  preview: string;
  children: ReactNode;
}

function Header({ theme: t }: { theme: ShellTheme }) {
  const { saoc } = useEmailOrigins();
  return (
    <tr>
      <td
        className="shell-header shell-header-nos"
        {...bgAttr(t.header)}
        align="left"
        style={{
          backgroundColor: t.header,
          padding: `28px ${HEADER_PAD_RIGHT} 28px ${HEADER_PAD_LEFT}`,
        }}
      >
        <Img
          src={logoUrl(saoc, 'nos-full-colour-reversed-horizontal-1120.png')}
          alt={NOS_LOGO_ALT}
          className="shell-logo-wide"
          width={HEADER_LOGO_WIDTH}
          height={HEADER_LOGO_HEIGHT}
          style={{
            display: 'block',
            border: 0,
            width: `${HEADER_LOGO_WIDTH}px`,
            maxWidth: '100%',
            height: 'auto',
          }}
        />
        <Img
          src={logoUrl(saoc, 'nos-full-colour-reversed-vertical-1200.png')}
          alt={NOS_LOGO_ALT}
          className="shell-logo-stack"
          width={STACK_LOGO_WIDTH}
          height={STACK_LOGO_HEIGHT}
          style={{
            display: 'none',
            maxHeight: 0,
            overflow: 'hidden',
            border: 0,
            width: `${STACK_LOGO_MAX_WIDTH}px`,
            maxWidth: '100%',
            height: 'auto',
            // React hyphenates this to `mso-hide:all`, which CSSProperties does not list.
            ...({ msoHide: 'all' } as CSSProperties),
          }}
        />
      </td>
    </tr>
  );
}

const footerLineStyle = (t: ShellTheme): CSSProperties => ({
  margin: 0,
  fontFamily: t.bodyFont,
  fontSize: '12px',
  lineHeight: '18px',
  color: t.muted,
});

// Condensed footer on the card: one rule, a 48px monotone mark at the left, two 12px lines.
function BrandedFooter({ theme: t }: { theme: ShellTheme }) {
  const { saoc } = useEmailOrigins();
  return (
    <tr>
      <td
        className="shell-card shell-gutter"
        {...bgAttr(t.card)}
        style={{ backgroundColor: t.card, padding: `0 ${GUTTER}px 32px` }}
      >
        <table
          role="presentation"
          width="100%"
          cellPadding={0}
          cellSpacing={0}
          border={0}
          style={{ width: '100%', borderTop: `1px solid ${t.rule}` }}
        >
          <tbody>
            <tr>
              <td
                valign="middle"
                width={FOOTER_MARK_HEIGHT + FOOTER_MARK_GAP}
                style={{ padding: '16px 0 0', width: `${FOOTER_MARK_HEIGHT + FOOTER_MARK_GAP}px` }}
              >
                <Img
                  src={logoUrl(saoc, 'nos-ink-purple-vertical-96h.png')}
                  alt=""
                  width={FOOTER_MARK_WIDTH}
                  height={FOOTER_MARK_HEIGHT}
                  style={{ display: 'block', border: 0, height: `${FOOTER_MARK_HEIGHT}px`, width: `${FOOTER_MARK_WIDTH}px` }}
                />
              </td>
              <td valign="middle" style={{ padding: '16px 0 0' }}>
                <p className="shell-ink" style={footerLineStyle(t)}>{footerLine(saoc)}</p>
                <p className="shell-ink" style={footerLineStyle(t)}>{FOOTER_REG_LINE}</p>
              </td>
            </tr>
          </tbody>
        </table>
      </td>
    </tr>
  );
}

function PlainFooter({ theme: t }: { theme: ShellTheme }) {
  const { saoc } = useEmailOrigins();
  return (
    <tr>
      <td
        className="shell-card shell-gutter"
        {...bgAttr(t.card)}
        style={{ backgroundColor: t.card, padding: `0 ${GUTTER}px 32px` }}
      >
        <p
          className="shell-ink"
          style={{
            margin: 0,
            fontFamily: t.bodyFont,
            fontSize: '13px',
            lineHeight: '18px',
            color: t.ink,
          }}
        >
          {footerLine(saoc)}
        </p>
      </td>
    </tr>
  );
}

export default function EmailShell({ family, preview, children }: EmailShellProps) {
  const t = NOS_THEME;
  const branded = family !== 'C';

  return (
    <Html lang="en">
      <Head>
        <meta name="color-scheme" content="light" />
        <meta name="supported-color-schemes" content="light" />
        <style>{shellCss(t)}</style>
      </Head>
      <Preview>{preview}</Preview>
      <body
        {...bgAttr(t.outer)}
        style={{ ...resetCell, backgroundColor: t.outer, fontFamily: t.bodyFont, color: t.ink }}
      >
        <table
          data-email-shell={family}
          role="presentation"
          width="100%"
          cellPadding={0}
          cellSpacing={0}
          border={0}
          className="shell-outer"
          {...bgAttr(t.outer)}
          style={{ backgroundColor: t.outer, width: '100%' }}
        >
          <tbody>
            <tr>
              <td
                align="center"
                className="shell-outer"
                {...bgAttr(t.outer)}
                style={{ backgroundColor: t.outer, padding: '24px 12px' }}
              >
                <table
                  role="presentation"
                  className="shell-container"
                  width={CONTAINER_WIDTH}
                  cellPadding={0}
                  cellSpacing={0}
                  border={0}
                  style={{
                    width: `${CONTAINER_WIDTH}px`,
                    maxWidth: `${CONTAINER_WIDTH}px`,
                    borderCollapse: 'separate',
                    borderRadius: branded ? t.radius : `0 0 ${t.radius} ${t.radius}`,
                    overflow: 'hidden',
                  }}
                >
                  <tbody>
                    {branded ? (
                      <Header theme={t} />
                    ) : (
                      <tr>
                        <td
                          className="shell-header"
                          {...bgAttr(t.header)}
                          height={4}
                          style={{
                            backgroundColor: t.header,
                            height: '4px',
                            fontSize: '0',
                            lineHeight: '0',
                          }}
                        >
                          &nbsp;
                        </td>
                      </tr>
                    )}
                    <tr>
                      <td
                        className="shell-card shell-gutter"
                        {...bgAttr(t.card)}
                        align="left"
                        style={{
                          backgroundColor: t.card,
                          padding: `${GUTTER}px`,
                          fontFamily: t.bodyFont,
                          color: t.ink,
                        }}
                      >
                        {children}
                      </td>
                    </tr>
                    {branded ? (
                      <BrandedFooter theme={t} />
                    ) : (
                      <PlainFooter theme={t} />
                    )}
                  </tbody>
                </table>
              </td>
            </tr>
          </tbody>
        </table>
      </body>
    </Html>
  );
}

export function ShellHeading({ children }: { children: ReactNode }) {
  const t = NOS_THEME;
  return (
    <h1
      style={{
        margin: '0 0 20px',
        fontFamily: t.headingFont,
        fontSize: '28px',
        lineHeight: '34px',
        fontWeight: t.headingWeight,
        color: t.accent,
      }}
    >
      {children}
    </h1>
  );
}

export function ShellSubheading({ children }: { children: ReactNode }) {
  const t = NOS_THEME;
  return (
    <h2
      style={{
        margin: '0 0 20px',
        fontFamily: t.headingFont,
        fontSize: '20px',
        lineHeight: '26px',
        fontWeight: t.headingWeight,
        color: t.accent,
      }}
    >
      {children}
    </h2>
  );
}

const BODY_SIZE = { lead: '16px', small: '14px' } as const;

export function ShellText({
  children,
  size = 'lead',
}: {
  children: ReactNode;
  size?: keyof typeof BODY_SIZE;
}) {
  const t = NOS_THEME;
  return (
    <p
      className="shell-ink"
      style={{
        margin: '0 0 16px',
        fontFamily: t.bodyFont,
        fontSize: BODY_SIZE[size],
        lineHeight: size === 'lead' ? '24px' : '21px',
        color: t.ink,
      }}
    >
      {children}
    </p>
  );
}

const LABEL_COLUMN_WIDTH = 150;

/** One label/value detail row with a 1px rule beneath it. Put the colon in the label. */
export function ShellDetailRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  const t = NOS_THEME;
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding={0}
      cellSpacing={0}
      border={0}
      style={{ width: '100%', borderBottom: `1px solid ${t.rule}` }}
    >
      <tbody>
        <tr>
          <td
            className="shell-label"
            width={LABEL_COLUMN_WIDTH}
            valign="top"
            style={{
              width: `${LABEL_COLUMN_WIDTH}px`,
              padding: '10px 12px 10px 0',
              fontFamily: t.bodyFont,
              fontSize: '14px',
              lineHeight: '20px',
              fontWeight: 700,
              color: t.accent,
            }}
          >
            {label}{' '}
          </td>
          <td
            className="shell-value shell-ink"
            valign="top"
            style={{
              padding: '10px 0',
              fontFamily: t.bodyFont,
              fontSize: '14px',
              lineHeight: '20px',
              color: t.ink,
            }}
          >
            {children}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

export function ShellRule() {
  const t = NOS_THEME;
  return <hr style={{ margin: '24px 0', border: 0, borderTop: `1px solid ${t.rule}`, height: 0 }} />;
}

/** Reference card: optional label then a heading-font 28px value with .08em tracking. */
export function ShellCodeBlock({ label, children }: { label?: ReactNode; children: ReactNode }) {
  const t = NOS_THEME;
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding={0}
      cellSpacing={0}
      border={0}
      style={{ width: '100%', margin: '0 0 16px' }}
    >
      <tbody>
        <tr>
          <td
            {...bgAttr(t.outer)}
            style={{
              backgroundColor: t.outer,
              padding: '16px 20px',
              borderRadius: '12px',
              textAlign: 'left',
            }}
          >
            {label !== undefined && (
              <div
                style={{
                  fontFamily: t.bodyFont,
                  fontSize: '14px',
                  lineHeight: '20px',
                  fontWeight: 700,
                  color: t.accent,
                }}
              >
                {label}
              </div>
            )}
            <div
              style={{
                fontFamily: t.headingFont,
                fontSize: '28px',
                lineHeight: '36px',
                letterSpacing: '0.08em',
                color: t.accent,
                wordBreak: 'break-all',
              }}
            >
              {children}
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  );
}

const BUTTON_HEIGHT = 48;

/**
 * Bulletproof button: accent fill, on-accent text, 48px tall. `skipInText` drops the button from
 * the plain-text version (react-email's data-skip-in-text), for an email that already prints the
 * same URL as a plain link right below it.
 */
export function ShellButton({
  href,
  children,
  skipInText = false,
}: {
  href: string;
  children: ReactNode;
  skipInText?: boolean;
}) {
  const t = NOS_THEME;
  return (
    <table
      role="presentation"
      {...(skipInText ? { 'data-skip-in-text': 'true' } : {})}
      cellPadding={0}
      cellSpacing={0}
      border={0}
      style={{ margin: '0 0 16px' }}
    >
      <tbody>
        <tr>
          <td
            className="shell-accent"
            {...bgAttr(t.accent)}
            height={BUTTON_HEIGHT}
            align="center"
            style={{
              backgroundColor: t.accent,
              borderRadius: t.buttonRadius,
              height: `${BUTTON_HEIGHT}px`,
            }}
          >
            <a
              href={href}
              style={{
                display: 'inline-block',
                padding: '0 28px',
                lineHeight: `${BUTTON_HEIGHT}px`,
                fontFamily: t.bodyFont,
                fontSize: '16px',
                fontWeight: 700,
                color: t.onAccent,
                textDecoration: 'none',
              }}
            >
              {children}
            </a>
          </td>
        </tr>
      </tbody>
    </table>
  );
}

/** `breakLong` lets a long unbroken URL wrap inside the card (same pattern as ShellCodeBlock). */
export function ShellLink({
  href,
  children,
  breakLong = false,
}: {
  href: string;
  children: ReactNode;
  breakLong?: boolean;
}) {
  const t = NOS_THEME;
  return (
    <a
      href={href}
      style={{
        color: t.accent,
        textDecoration: 'underline',
        ...(breakLong ? { wordBreak: 'break-all', overflowWrap: 'anywhere' } : {}),
      }}
    >
      {children}
    </a>
  );
}

// One-line 12px secondary note above the footer, e.g. the order email's emergency numbers.
export function ShellFootnote({ children }: { children: ReactNode }) {
  const t = NOS_THEME;
  return <p style={{ ...footerLineStyle(t), margin: '8px 0 0' }}>{children}</p>;
}

// Small outlined status pill for an unknown value, e.g. "To be confirmed". It wraps inside its
// outline when the label is long (Sanity pendingLabel); it never clips.
export function ShellPill({ children }: { children: ReactNode }) {
  const t = NOS_THEME;
  return (
    <span
      style={{
        border: `1px solid ${t.muted}`,
        borderRadius: '12px',
        padding: '1px 8px',
        display: 'inline-block',
        maxWidth: '100%',
        boxSizing: 'border-box',
        lineHeight: '1.35',
      }}
    >
      {children}
    </span>
  );
}

// A bordered card on the card ground, used to group one ticket's rows.
export function ShellCard({ children }: { children: ReactNode }) {
  const t = NOS_THEME;
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding={0}
      cellSpacing={0}
      border={0}
      style={{ width: '100%', margin: '0 0 16px' }}
    >
      <tbody>
        <tr>
          <td
            {...bgAttr(t.card)}
            style={{
              backgroundColor: t.card,
              border: `1px solid ${t.rule}`,
              borderRadius: '12px',
              padding: '8px 20px 20px',
            }}
          >
            {children}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

const QR_TILE_PADDING = 12;
// 200px QR plus the tile padding on both sides; the tile shrinks below this on narrow cards.
const QR_TILE_MAX_WIDTH = 200 + 2 * QR_TILE_PADDING;

// White tile behind a QR code: keeps it scannable when a client darkens the card.
export function ShellQrTile({ children }: { children: ReactNode }) {
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding={0}
      cellSpacing={0}
      border={0}
      style={{ width: '100%', maxWidth: `${QR_TILE_MAX_WIDTH}px`, tableLayout: 'fixed', margin: '16px 0 0' }}
    >
      <tbody>
        <tr>
          <td
            {...bgAttr(QR_TILE_WHITE)}
            style={{
              backgroundColor: QR_TILE_WHITE,
              padding: `${QR_TILE_PADDING}px`,
              borderRadius: '8px',
              lineHeight: 0,
            }}
          >
            {children}
          </td>
        </tr>
      </tbody>
    </table>
  );
}
