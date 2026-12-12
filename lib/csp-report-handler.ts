import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import {
  CSP_REPORT_GLOBAL_DAILY_MAX,
  CSP_REPORT_GLOBAL_WINDOW_MS,
  CSP_REPORT_INSTANCE_MAX_REQUESTS,
  CSP_REPORT_INSTANCE_WINDOW_MS,
  CSP_REPORT_MAX_BODY_BYTES,
  parseCspReports,
  recordCspViolations,
  type CspCountStore,
} from '@/lib/csp-report';
import { consumeDurableRateLimit, type DurableLimitDecision } from '@/lib/durable-rate-limit';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';

const HTTP_NO_CONTENT = 204;
const GLOBAL_KEY = 'all';
const GLOBAL_SCOPE = 'csp-report-global';

const instanceAttempts = createAttemptStore(CSP_REPORT_INSTANCE_WINDOW_MS);

export interface CspHandlerDeps {
  /** In-memory per-instance gate for one client key; true lets the request through. */
  instanceAllows?: (clientKey: string) => boolean;
  /** Durable global counter; `weight` is the number of reports in the request. */
  consumeGlobal?: (weight: number) => Promise<DurableLimitDecision>;
  store?: CspCountStore;
  now?: () => Date;
}

function defaultInstanceAllows(clientKey: string): boolean {
  const decision = consumeRateLimit(
    { now: new Date(), ...scopeAttemptsToRequest(instanceAttempts) },
    `csp-report:${clientKey}`,
    CSP_REPORT_INSTANCE_MAX_REQUESTS,
    CSP_REPORT_INSTANCE_WINDOW_MS,
  );
  return decision.allowed;
}

function defaultConsumeGlobal(weight: number): Promise<DurableLimitDecision> {
  return consumeDurableRateLimit({
    scope: GLOBAL_SCOPE,
    key: GLOBAL_KEY,
    maxAttempts: CSP_REPORT_GLOBAL_DAILY_MAX,
    windowMs: CSP_REPORT_GLOBAL_WINDOW_MS,
    weight,
  });
}

const noContent = (): Response => new Response(null, { status: HTTP_NO_CONTENT });

/**
 * Receives CSP violation reports (report-only phase). Always answers 204: a browser ignores the
 * reply, and an error here must never loop or leak. Sends no email. Order, cheapest first:
 * body and parse, the in-memory per-instance gate (no Firestore), then one durable global
 * counter charged per report. Anything but `allowed` from the counter (denied, or the store
 * unavailable) drops the reports: this is telemetry, so a limiter outage never turns into
 * uncounted writes. A denied counter call is read-only. Content-Type is not checked: browsers
 * send application/csp-report or application/reports+json, and both are JSON text.
 */
export async function handleCspReport(request: Request, deps: CspHandlerDeps = {}): Promise<Response> {
  try {
    const body = await readJsonBodyWithinLimit(request, CSP_REPORT_MAX_BODY_BYTES);
    if (!body.ok) return noContent();
    const violations = parseCspReports(body.value);
    if (violations.length === 0) return noContent();

    const instanceAllows = deps.instanceAllows ?? defaultInstanceAllows;
    if (!instanceAllows(rateLimitKeyOrUnknown(request.headers, 'csp-report'))) return noContent();

    const consumeGlobal = deps.consumeGlobal ?? defaultConsumeGlobal;
    const global = await consumeGlobal(violations.length);
    if (global.state !== 'allowed') return noContent();

    await recordCspViolations(violations, (deps.now ?? (() => new Date()))(), deps.store);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'csp-report-failed',
        exceptionType: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
  return noContent();
}
