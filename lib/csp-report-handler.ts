import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import {
  CSP_REPORT_GLOBAL_DAILY_MAX,
  CSP_REPORT_GLOBAL_WINDOW_MS,
  CSP_REPORT_CLIENT_MAX_KEYS,
  CSP_REPORT_CLIENT_MAX_REPORTS,
  CSP_REPORT_CLIENT_WINDOW_MS,
  CSP_REPORT_MAX_BODY_BYTES,
  parseCspReports,
  recordCspViolations,
  type CspCountStore,
} from '@/lib/csp-report';
import { consumeDurableRateLimit, type DurableLimitDecision } from '@/lib/durable-rate-limit';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';

const HTTP_NO_CONTENT = 204;
const GLOBAL_KEY = 'all';
const GLOBAL_SCOPE = 'csp-report-global';

export interface ClientReportGate {
  /** Charges `weight` reports to the client; false (and nothing charged) when over budget. */
  allows(clientKey: string, weight: number, now?: Date): boolean;
}

/**
 * Per-client fixed-window budget counted in reports, in memory. A request that would pass the
 * budget is refused whole and charges nothing. Past `maxKeys` clients the least recently active
 * is evicted, so a flood of throwaway addresses cannot grow memory; the cost of that eviction is
 * that the evicted client's budget resets.
 */
export function createClientReportGate(
  maxReports = CSP_REPORT_CLIENT_MAX_REPORTS,
  windowMs = CSP_REPORT_CLIENT_WINDOW_MS,
  maxKeys = CSP_REPORT_CLIENT_MAX_KEYS,
): ClientReportGate {
  const budgets = new Map<string, { windowStart: number; used: number }>();
  return {
    allows: (clientKey, weight, now = new Date()) => {
      const at = now.getTime();
      const current = budgets.get(clientKey);
      const fresh = current === undefined || at - current.windowStart >= windowMs;
      const used = fresh ? 0 : current.used;
      if (used + weight > maxReports) return false;
      budgets.delete(clientKey);
      budgets.set(clientKey, { windowStart: fresh ? at : current.windowStart, used: used + weight });
      while (budgets.size > maxKeys) {
        const oldest = budgets.keys().next();
        if (oldest.done) break;
        budgets.delete(oldest.value);
      }
      return true;
    },
  };
}

const clientGate = createClientReportGate();

export interface CspHandlerDeps {
  /** In-memory per-instance gate for one client key, charged by report count; true lets it through. */
  instanceAllows?: (clientKey: string, weight: number) => boolean;
  /** Durable global counter; `weight` is the number of reports in the request. */
  consumeGlobal?: (weight: number) => Promise<DurableLimitDecision>;
  store?: CspCountStore;
  now?: () => Date;
}

function defaultInstanceAllows(clientKey: string, weight: number): boolean {
  return clientGate.allows(clientKey, weight);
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
    if (!instanceAllows(rateLimitKeyOrUnknown(request.headers, 'csp-report'), violations.length)) {
      return noContent();
    }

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
