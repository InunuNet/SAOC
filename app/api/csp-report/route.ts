import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import {
  CSP_REPORT_GLOBAL_DAILY_MAX,
  CSP_REPORT_GLOBAL_WINDOW_MS,
  CSP_REPORT_IP_MAX_ATTEMPTS,
  CSP_REPORT_IP_WINDOW_MS,
  CSP_REPORT_MAX_BODY_BYTES,
  parseCspReports,
  recordCspViolations,
} from '@/lib/csp-report';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';

const HTTP_NO_CONTENT = 204;
const GLOBAL_KEY = 'all';

// Receives CSP violation reports from browsers (report-only phase). Always answers 204: a
// browser ignores the reply, and an error here must never loop or leak. Sends no email.
// Content-Type is not checked: browsers send application/csp-report or
// application/reports+json, and both are JSON text.
export async function POST(request: Request): Promise<Response> {
  try {
    const body = await readJsonBodyWithinLimit(request, CSP_REPORT_MAX_BODY_BYTES);
    if (!body.ok) return new Response(null, { status: HTTP_NO_CONTENT });
    const violations = parseCspReports(body.value);
    if (violations.length === 0) return new Response(null, { status: HTTP_NO_CONTENT });

    const perIp = await consumeDurableRateLimit({
      scope: 'csp-report',
      key: rateLimitKeyOrUnknown(request.headers, 'csp-report'),
      maxAttempts: CSP_REPORT_IP_MAX_ATTEMPTS,
      windowMs: CSP_REPORT_IP_WINDOW_MS,
    });
    if (perIp.state === 'denied') return new Response(null, { status: HTTP_NO_CONTENT });
    const global = await consumeDurableRateLimit({
      scope: 'csp-report-global',
      key: GLOBAL_KEY,
      maxAttempts: CSP_REPORT_GLOBAL_DAILY_MAX,
      windowMs: CSP_REPORT_GLOBAL_WINDOW_MS,
    });
    if (global.state === 'denied') return new Response(null, { status: HTTP_NO_CONTENT });

    await recordCspViolations(violations, new Date());
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'csp-report-failed',
        exceptionType: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
  return new Response(null, { status: HTTP_NO_CONTENT });
}
