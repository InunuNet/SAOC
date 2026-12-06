import type { Site } from '@/lib/site-hosts';

/**
 * Header-safe env reads and the reply-to address. Kept apart from lib/email.ts because that file
 * pulls in the React mail-origins context, which a Server Component page must not import.
 */
// An env value that is blank, or that contains a CR or LF (header injection), is ignored and the
// default applies. Only the variable name is logged, never the value.
const HEADER_BREAK = /[\r\n]/;

export function readHeaderEnv(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (HEADER_BREAK.test(raw)) {
    console.error('[email] ignoring env value containing a line break', { variable: name });
    return undefined;
  }
  return raw.trim() || undefined;
}

// "Enable Receiving" is deliberately OFF on both sending subdomains (send-only by design), so
// FROM is a dead end for anyone who hits Reply. reply_to gives replies a real inbox to land in.
// Resolved at CALL time (not module-load time like the *_FROM_ADDRESS constants above) so a
// blank/unset env var always falls back safely instead of baking a stale value in at import.
const DEFAULT_REPLY_TO = 'info@saoc.co.za';
const DEFAULT_REPLY_TO_NOS = 'show@saoc.co.za';

export function resolveReplyTo(site: Site = 'saoc'): string {
  const raw = readHeaderEnv(site === 'nos' ? 'RESEND_REPLY_TO_NOS' : 'RESEND_REPLY_TO');
  if (raw) return raw;
  return site === 'nos' ? DEFAULT_REPLY_TO_NOS : DEFAULT_REPLY_TO;
}

